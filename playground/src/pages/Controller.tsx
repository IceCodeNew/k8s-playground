import { useEffect, useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, ExternalLink, Field, Note, Page, Points, Related, Section, Step, inputBase, useNow } from '../components/ui';
import { adminApi } from '../lib/admin';
import { getObject, listOf, useCluster } from '../lib/cluster';
import { send } from '../lib/http';
import { t } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, serviceProxyUrl, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun, useTrace } from '../lib/trace';

const SA = 'website-controller';
const CRD_NAME = 'websites.example.com';
const FM = { key: 'fieldManager', value: 'playground' };
const LANE = 'website-controller';

type ControllerStatus = {
  running: boolean;
  startedAt?: number;
  reconciles: number;
  lastError?: string;
  lastReconcile?: { name: string; at: number; result: string };
  serviceAccount: string;
  queue: string[];
};

type Rule = { apiGroups: string[]; resources: string[]; verbs: string[] };

/** Role website-controller の「seed の値」。Step 6 で 1 行消し、「元に戻す」でこれに戻す */
const ROLE_RULES: Rule[] = [
  { apiGroups: ['example.com'], resources: ['websites'], verbs: ['get', 'list', 'watch'] },
  { apiGroups: ['example.com'], resources: ['websites/status'], verbs: ['get', 'patch', 'update'] },
  { apiGroups: ['apps'], resources: ['deployments'], verbs: ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete'] },
  { apiGroups: [''], resources: ['services'], verbs: ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete'] },
];

/** CRD ページと同じ CRD (このページだけで完結させるために複製している) */
function websiteCrdManifest(): Manifest {
  return {
    apiVersion: 'apiextensions.k8s.io/v1',
    kind: 'CustomResourceDefinition',
    metadata: { name: CRD_NAME },
    spec: {
      group: 'example.com',
      scope: 'Namespaced',
      names: { kind: 'Website', plural: 'websites', singular: 'website', shortNames: ['ws'] },
      versions: [
        {
          name: 'v1',
          served: true,
          storage: true,
          subresources: { status: {} },
          additionalPrinterColumns: [
            { name: 'Replicas', type: 'integer', jsonPath: '.spec.replicas' },
            { name: 'Ready', type: 'integer', jsonPath: '.status.readyReplicas' },
            { name: 'Phase', type: 'string', jsonPath: '.status.phase' },
          ],
          schema: {
            openAPIV3Schema: {
              type: 'object',
              properties: {
                spec: {
                  type: 'object',
                  required: ['message'],
                  properties: {
                    message: { type: 'string', maxLength: 40 },
                    replicas: { type: 'integer', minimum: 1, maximum: 5, default: 2 },
                  },
                },
                status: {
                  type: 'object',
                  properties: {
                    readyReplicas: { type: 'integer' },
                    phase: { type: 'string' },
                    url: { type: 'string' },
                    observedGeneration: { type: 'integer' },
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      ],
    },
  };
}

function reconcileCode(): string {
  return `// server/controller.ts (${t('要約', 'summary')})
watch(websites)                      → enqueue(name)   // ${t('generation が同じ (status だけ) なら無視', 'same generation (status only) → ignored')}
watch(deployments?labelSelector=app.kubernetes.io/managed-by=website-controller)
                                     → enqueue(labels.website)
queue: Set<string>                   // ${t('同じ名前は 1 回にまとまる (de-dup)', 'the same name is queued once (de-dup)')}

async function reconcile(name) {
  w = GET websites/{name}            // ${t('404 → 何もしない (子は GC が消す)', '404 → do nothing (GC removes the children)')}
  SSA PATCH deployments/website-{name}?fieldManager=website-controller&force=true
      { replicas: w.spec.replicas, labels: { website: name, ... },
        ownerReferences: [{ kind: Website, name, uid: w.uid, controller: true }] }
  SSA PATCH services/website-{name}  (${t('同じ ownerReferences', 'same ownerReferences')})
  PATCH websites/{name}/status       { observedGeneration, phase, readyReplicas, url, message }
}`;
}

export function Controller() {
  const cluster = useCluster();
  const trace = useTrace();
  const now = useNow(1000);
  const [status, setStatus] = useState<ControllerStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [since, setSince] = useState(0);
  const setup = useRun();
  const create = useRun();
  const [message, setMessage] = useState('hello from a controller');
  const [replicas, setReplicas] = useState(2);
  const drift = useRun();
  const [scaleTo, setScaleTo] = useState(3);
  const stopped = useRun();
  const rbac = useRun();
  const gc = useRun();

  useEffect(() => {
    let alive = true;
    const poll = () =>
      adminApi<ControllerStatus>('controller')
        .then((s) => {
          if (!alive) return;
          setStatus(s);
          setStatusError(null);
        })
        .catch((e: unknown) => alive && setStatusError(e instanceof Error ? e.message : String(e)));
    void poll();
    const timer = setInterval(() => void poll(), 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  const crd = getObject(cluster, 'CustomResourceDefinition', CRD_NAME);
  const sa = getObject(cluster, 'ServiceAccount', SA);
  const role = getObject(cluster, 'Role', SA);
  const binding = getObject(cluster, 'RoleBinding', SA);
  const website = getObject(cluster, 'Website', 'hello');
  const websites = listOf(cluster, 'Website');
  const childDeploy = getObject(cluster, 'Deployment', 'website-hello');
  const childSvc = getObject(cluster, 'Service', 'website-hello');
  const childPods = listOf(cluster, 'Pod').filter((p) => p.metadata.labels?.website === 'hello');
  const statusIdx = (role?.rules ?? []).findIndex((r) => r.resources?.includes('websites/status'));
  const ruleMissing = !!role && statusIdx < 0;
  const ctrlEntries = since ? trace.filter((e) => e.from === LANE && e.ts >= since).slice(-40) : [];
  const running = !!status?.running;
  const wStatus = website?.status;
  const statusUrl = typeof wStatus?.url === 'string' ? wStatus.url : undefined;

  async function control(action: 'start' | 'stop') {
    setBusy(true);
    try {
      if (action === 'start') setSince(Date.now());
      setStatus(await adminApi<ControllerStatus>(`controller/${action}`, 'POST'));
      setStatusError(null);
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function restoreRole() {
    setBusy(true);
    try {
      await send(kubeSpec({ label: t('Role website-controller のルールを元に戻す', 'Restore the rules of Role website-controller'), method: 'PATCH', path: kpath(RES.roles, SA), contentType: CT.merge, params: [FM], body: { rules: ROLE_RULES } }));
    } finally {
      setBusy(false);
    }
  }

  async function createCrd() {
    setBusy(true);
    try {
      await send(kubeSpec({ label: t(`CRD ${CRD_NAME} を作成`, `Create CRD ${CRD_NAME}`), method: 'POST', path: kpath(RES.crds), params: [FM], body: websiteCrdManifest() }));
    } finally {
      setBusy(false);
    }
  }

  async function cleanup() {
    setBusy(true);
    try {
      await adminApi<ControllerStatus>('controller/stop', 'POST').catch(() => undefined);
      for (const w of websites) await send(kubeSpec({ label: t(`Website ${w.metadata.name} を削除`, `Delete Website ${w.metadata.name}`), method: 'DELETE', path: kpath(RES.websites, w.metadata.name) }));
      await send(kubeSpec({ label: t(`RoleBinding ${SA} を削除`, `Delete RoleBinding ${SA}`), method: 'DELETE', path: kpath(RES.rolebindings, SA) }));
      await send(kubeSpec({ label: t(`Role ${SA} を削除`, `Delete Role ${SA}`), method: 'DELETE', path: kpath(RES.roles, SA) }));
      await send(kubeSpec({ label: t(`ServiceAccount ${SA} を削除`, `Delete ServiceAccount ${SA}`), method: 'DELETE', path: kpath(RES.serviceaccounts, SA) }));
    } finally {
      setBusy(false);
    }
  }

  const deleteChild = (label: string) =>
    kubeSpec({ label, method: 'DELETE', path: kpath(RES.deployments, 'website-hello') });

  const controllerCard = (
    <Card className={running ? 'border-emerald-300' : ''}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-semibold">website-controller</span>
        <Badge color={running ? 'green' : 'slate'}>{running ? t('動いている', 'running') : t('止まっている', 'stopped')}</Badge>
        <Badge color="indigo">reconciles {status?.reconciles ?? 0}</Badge>
        {status?.queue && status.queue.length > 0 && <Badge color="amber">queue: {status.queue.join(', ')}</Badge>}
        <span className="flex-1" />
        <Button small disabled={busy || running} onClick={() => void control('start')}>
          {t('起動', 'Start')}
        </Button>
        <Button small variant="secondary" disabled={busy || !running} onClick={() => void control('stop')}>
          {t('停止', 'Stop')}
        </Button>
      </div>
      <div className="mt-2 space-y-0.5 text-xs text-slate-600">
        <div>
          serviceAccount: <code>{status?.serviceAccount ?? `system:serviceaccount:demo:${SA}`}</code>
          {status?.startedAt && <> · {t('起動', 'started')} {new Date(status.startedAt).toLocaleString(t('ja-JP', 'en-US'))}</>}
        </div>
        {status?.lastReconcile && (
          <div>
            {t('最後の reconcile', 'Last reconcile')}: <code>{status.lastReconcile.name}</code> → <code>{status.lastReconcile.result}</code> ({Math.max(0, Math.round((now - status.lastReconcile.at) / 1000))}s {t('前', 'ago')})
          </div>
        )}
        {status?.lastError && <div className="font-mono break-all text-rose-700">lastError: {status.lastError}</div>}
        {statusError && <div className="text-rose-700">{statusError}</div>}
      </div>
    </Card>
  );

  const websiteView = (
    <div className="grid gap-3 md:grid-cols-2">
      <Card>
        <h3 className="mb-2 text-sm font-semibold">{t('Website hello (ライブ)', 'Website hello (live)')}</h3>
        {website ? (
          <table className="w-full text-xs">
            <tbody className="font-mono">
              {[
                ['spec.replicas', String(website.spec?.replicas ?? '—')],
                ['metadata.generation', String(website.metadata.generation ?? '—')],
                ['status.observedGeneration', String(wStatus?.observedGeneration ?? '—')],
                ['status.phase', String(wStatus?.phase ?? '—')],
                ['status.readyReplicas', String(wStatus?.readyReplicas ?? '—')],
                ['status.message', String(wStatus?.message ?? '—')],
              ].map(([k, v]) => (
                <tr key={k} className="border-b border-slate-100">
                  <td className="py-1 pr-2 text-slate-500">{k}</td>
                  <td className="py-1">{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-xs text-slate-500">{t('まだありません。', 'Not there yet.')}</p>
        )}
        {statusUrl && (
          <div className="mt-2 text-xs">
            <ExternalLink href={serviceProxyUrl('website-hello', 'http')}>{t('status.url を開く (Service プロキシ)', 'Open status.url (service proxy)')}</ExternalLink>
          </div>
        )}
      </Card>
      <Card>
        <h3 className="mb-2 text-sm font-semibold">{t('子 (ownerReferences → Website hello)', 'Children (ownerReferences → Website hello)')}</h3>
        <div className="space-y-1 text-xs">
          <div className="flex items-center gap-2">
            <Badge color={childDeploy ? 'green' : 'slate'}>Deployment website-hello</Badge>
            {childDeploy ? `${childDeploy.status?.readyReplicas ?? 0}/${childDeploy.spec?.replicas ?? 0} ready` : t('なし', 'none')}
          </div>
          <div className="flex items-center gap-2">
            <Badge color={childSvc ? 'green' : 'slate'}>Service website-hello</Badge>
            {childSvc ? childSvc.spec?.clusterIP : t('なし', 'none')}
          </div>
          <div className="flex items-center gap-2">
            <Badge color={childPods.length ? 'green' : 'slate'}>Pods website=hello</Badge>
            {childPods.length}
          </div>
        </div>
      </Card>
    </div>
  );

  return (
    <Page
      title={t('自作コントローラ', 'A home-made controller')}
      lead={t(
        <>
          <p>
            Kubernetes が強いのは、「あるべき姿と現実を比べて、差を埋める」制御ループが<strong>利用者にも開かれている</strong>からです。前のページで作った Website 型に、それを動かすコントローラを付けます。中身は 300 行ほどの TypeScript で、playground サーバーの中で ServiceAccount のトークンを使って API を呼ぶだけです。
          </p>
          <p>動かし、子のオブジェクトを壊し、止め、権限を 1 行削ると何が起きるかを、本物のトレースで見ます。</p>
        </>,
        <>
          <p>
            What makes Kubernetes strong is that the control loop — compare desired with actual, close the gap — is <strong>open to you</strong>. Here you attach a controller to the Website type from the previous page. It is about 300 lines of TypeScript inside the playground server that simply calls the API with a ServiceAccount token.
          </p>
          <p>Run it, break its children, stop it and remove one line of its permissions, and watch what happens in the real trace.</p>
        </>,
      )}
    >
      <Section title={t('コントローラの中身', 'What the controller does')}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              コードはリポジトリの <code>playground/server/controller.ts</code> にあります。要点は 3 つ:
            </>,
            <>
              The code is <code>playground/server/controller.ts</code> in the repository. Three points:
            </>,
          )}
        </p>
        <ul className="space-y-1 pl-1 text-sm leading-relaxed text-slate-700">
          <li>
            {t(
              <>
                (1) Website と、自分が作った Deployment (ラベル <code>app.kubernetes.io/managed-by=website-controller</code>) を watch し、名前をキューに積む (同じ名前は 1 回にまとまる)。
              </>,
              <>
                (1) It watches Websites and the Deployments it made (label <code>app.kubernetes.io/managed-by=website-controller</code>) and queues names (the same name collapses into one).
              </>,
            )}
          </li>
          <li>
            {t(
              '(2) reconcile は「いまの Website を読み、あるべき子を Server-Side Apply で宣言し、status を書く」だけで、何が変わったかは気にしない。',
              '(2) reconcile only “reads the current Website, declares the desired children with Server-Side Apply, writes status”; it does not care what changed.',
            )}
          </li>
          <li>
            {t(
              '(3) status だけの変化 (generation が同じ) は無視する。自分の status 更新で無限に回らないためです。',
              '(3) status-only changes (same generation) are ignored, so its own status writes do not loop forever.',
            )}
          </li>
        </ul>
        <pre className="overflow-x-auto rounded-md bg-slate-900 p-3 text-[11px] leading-relaxed text-slate-100">{reconcileCode()}</pre>
      </Section>

      {!crd && (
        <Callout kind="warn" title={t('CRD がありません', 'The CRD is missing')}>
          <p>
            {t(
              <>
                Website 型がないとコントローラは LIST すらできません。<Link to="/extend/crd">CRD のページ</Link>と同じ CRD をここで作れます。
              </>,
              <>
                Without the Website type the controller cannot even LIST. You can create the same CRD as on <Link to="/extend/crd">the CRD page</Link> here.
              </>,
            )}
          </p>
          <div className="mt-2">
            <Button small disabled={busy} onClick={() => void createCrd()}>
              {t(`CRD ${CRD_NAME} を作る`, `Create CRD ${CRD_NAME}`)}
            </Button>
          </div>
        </Callout>
      )}

      <Step n={1} title={t('コントローラの ID と権限', 'The controller’s identity and permissions')} done={!!sa && !!role && !!binding}>
        <p className="text-sm text-slate-600">
          {t(
            'コントローラも API の利用者の 1 人です。ServiceAccount を作り、必要な動詞だけを Role に書き、RoleBinding で結びます。最小限の権限:',
            'A controller is just another API client. Create a ServiceAccount, write only the needed verbs into a Role and bind them with a RoleBinding — the minimum:',
          )}
        </p>
        <Points
          items={[
            t('Website 本体は読むだけ', 'read-only on Websites'),
            t('status は書ける', 'write on their status'),
            t('子の Deployment と Service は全部', 'full control over the child Deployments and Services'),
          ]}
        />
        <Expectation ok>{t('それぞれ 201。もうあれば 409 AlreadyExists で、それでかまわない', '201 each. 409 AlreadyExists if they already exist, which is fine')}</Expectation>
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge color={sa ? 'green' : 'slate'}>ServiceAccount {SA}</Badge>
          <Badge color={role ? (ruleMissing ? 'amber' : 'green') : 'slate'}>Role {SA}</Badge>
          <Badge color={binding ? 'green' : 'slate'}>RoleBinding {SA}</Badge>
        </div>
        <HttpExchange
          spec={kubeSpec({ label: t(`ServiceAccount ${SA} を作成`, `Create ServiceAccount ${SA}`), method: 'POST', path: kpath(RES.serviceaccounts), params: [FM], body: { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: SA } } })}
          runId={setup.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={setup.finish}
        />
        <HttpExchange
          spec={kubeSpec({ label: t(`Role ${SA} を作成`, `Create Role ${SA}`), method: 'POST', path: kpath(RES.roles), params: [FM], body: { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: SA }, rules: ROLE_RULES } })}
          runId={setup.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={setup.finish}
        />
        <HttpExchange
          spec={kubeSpec({
            label: t(`RoleBinding ${SA} を作成`, `Create RoleBinding ${SA}`),
            method: 'POST',
            path: kpath(RES.rolebindings),
            params: [FM],
            body: {
              apiVersion: 'rbac.authorization.k8s.io/v1',
              kind: 'RoleBinding',
              metadata: { name: SA },
              subjects: [{ kind: 'ServiceAccount', name: SA, namespace: 'demo' }],
              roleRef: { kind: 'Role', apiGroup: 'rbac.authorization.k8s.io', name: SA },
            },
          })}
          runId={setup.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={setup.finish}
        />
        {setup.last && <ResultSummary entry={setup.last.entry} expectOk={(setup.last.entry.response?.status ?? 0) !== 409}>{t('409 なら作成済みです。', '409 means it already exists.')}</ResultSummary>}
      </Step>

      <Step n={2} title={t('起動する', 'Start it')} done={running}>
        <Expectation ok>
          {t(
            '起動すると、トレースに順に: playground (admin) による ServiceAccount のトークン発行 (TokenRequest 201) → website-controller が Website を LIST → Website の WATCH と、子 Deployment の WATCH (labelSelector=app.kubernetes.io/managed-by=website-controller) の 2 本がストリーミングで開いたままになる',
            'On start the trace shows, in order: playground (admin) issues a ServiceAccount token (TokenRequest 201) → website-controller LISTs Websites → two streaming WATCHes stay open: Websites, and child Deployments (labelSelector=app.kubernetes.io/managed-by=website-controller)',
          )}
        </Expectation>
        {controllerCard}
        <Note>{t('この状態は 2 秒ごとに /api/admin/controller から読んでいます。', 'This status is read from /api/admin/controller every 2 seconds.')}</Note>
      </Step>

      {ctrlEntries.length > 0 && (
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('website-controller のリクエスト (最後の操作から、ライブ)', 'Requests by website-controller (since your last action, live)')}</h3>
          <p className="mb-2 text-xs text-slate-500">
            {t('コントローラ自身のリクエストは自分の runId で記録されるので、下のシーケンス図には出ません。ここでは from = website-controller のトレースを直接並べています。', 'The controller records its own requests under its own runIds, so they are not in the sequence diagrams below. This lists trace entries with from = website-controller directly.')}
          </p>
          <table className="w-full text-xs">
            <tbody className="font-mono">
              {ctrlEntries.map((e) => (
                <tr key={e.id} className="border-b border-slate-100 align-top">
                  <td className="w-20 py-1 pr-2 text-slate-500">{new Date(e.ts).toLocaleTimeString(t('ja-JP', 'en-US'))}</td>
                  <td className="w-16 py-1 pr-2">{e.request?.method}</td>
                  <td className="w-20 py-1 pr-2">
                    {e.error ? <Badge color="red">{t('エラー', 'error')}</Badge> : <Badge color={(e.response?.status ?? 0) < 300 ? 'green' : 'amber'}>{e.response?.status ?? '…'}</Badge>}
                    {e.streaming && <Badge color="sky">stream</Badge>}
                  </td>
                  <td className="py-1 break-all">{e.label}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <Step n={3} title={t('Website を作る → コントローラが子を作る', 'Create a Website → the controller creates children')} done={!!childDeploy}>
        <div className="flex flex-wrap gap-3">
          <Field label="spec.message">
            <input className={`${inputBase} w-72`} maxLength={40} value={message} onChange={(e) => setMessage(e.target.value)} />
          </Field>
          <Field label="spec.replicas">
            <input type="number" min={1} max={5} className={`${inputBase} w-20`} value={replicas} onChange={(e) => setReplicas(Number(e.target.value))} />
          </Field>
        </div>
        <Expectation ok>
          {t(
            '201。コントローラが watch で受け取り reconcile: GET website → SSA PATCH deployments/website-hello (初回 201) → SSA PATCH services/website-hello (201) → PATCH websites/hello/status (200)。約 7 秒で Deployment 2/2、status は phase Ready, readyReplicas 2, url …/services/website-hello:http/proxy/。reconcile は合計 2 回 (status だけの変化は無視)',
            '201. The controller receives it via watch and reconciles: GET website → SSA PATCH deployments/website-hello (201 the first time) → SSA PATCH services/website-hello (201) → PATCH websites/hello/status (200). Deployment 2/2 in about 7 s; status phase Ready, readyReplicas 2, url …/services/website-hello:http/proxy/. 2 reconciles in total (status-only changes are ignored)',
          )}
        </Expectation>
        {!running && <Callout kind="info">{t('コントローラが止まっていると、Website は保存されるだけで何も起きません (CRD のページと同じ)。', 'With the controller stopped, the Website is only stored and nothing happens (as on the CRD page).')}</Callout>}
        {website && !create.last && (
          <Callout kind="info">
            {t(
              'Website hello はもうあります (CRD のページで作った場合など)。このまま送ると 409 AlreadyExists。コントローラは起動時の LIST で既存の Website も reconcile するので、子はもう作られているはずです。作り直すなら Step 7 で削除してから。',
              'Website hello already exists (for example from the CRD page). Sending now returns 409 AlreadyExists. The controller reconciles existing Websites from its startup LIST, so the children should already be there. To start over, delete it in Step 7 first.',
            )}
          </Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t('Website hello を作成', 'Create Website hello'), method: 'POST', path: kpath(RES.websites), params: [FM], body: { apiVersion: 'example.com/v1', kind: 'Website', metadata: { name: 'hello' }, spec: { message, replicas } } })}
          runId={create.runId}
          disabled={!crd}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={(e) => {
            setSince(e.ts);
            create.finish(e);
          }}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk />}
        {websiteView}
        {create.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action')}>
            <SequenceDiagram entries={create.entries} />
          </Section>
        )}
        <ClusterBoard filter={(p) => p.metadata.labels?.website === 'hello'} title={t('website=hello の Pod (ライブ)', 'Pods with website=hello (live)')} />
        {create.last && <ChangeFeed since={create.last.since} kinds={['Website', 'Deployment', 'ReplicaSet', 'Service', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
      </Step>

      <Step n={4} title={t('ずれを作る (drift)', 'Create drift')}>
        <Expectation ok>
          {t(
            '200。子の Deployment を消すと、コントローラは子の watch で DELETED を受け取り reconcile し、4 秒以内に同じ名前で作り直す。人が子を直接いじっても、あるべき姿 (Website) に戻される',
            '200. Delete the child Deployment and the controller sees DELETED on its child watch, reconciles and recreates it under the same name within 4 s. Editing a child by hand gets reverted to the desired state (the Website)',
          )}
        </Expectation>
        <HttpExchange
          spec={deleteChild(t('子の Deployment website-hello を削除', 'Delete the child Deployment website-hello'))}
          runId={drift.runId}
          disabled={!childDeploy}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)')}
          onResponse={(e) => {
            setSince(e.ts);
            drift.finish(e);
          }}
        />
        <Expectation ok>
          {t('200。spec が変わると generation が増え、コントローラが Deployment の replicas を合わせる', '200. Changing spec bumps generation and the controller sets the Deployment’s replicas to match')}
        </Expectation>
        <Field label="spec.replicas">
          <input type="number" min={1} max={5} className={`${inputBase} w-20`} value={scaleTo} onChange={(e) => setScaleTo(Number(e.target.value))} />
        </Field>
        <HttpExchange
          spec={kubeSpec({ label: t(`Website hello を ${scaleTo} レプリカに`, `Set Website hello to ${scaleTo} replicas`), method: 'PATCH', path: kpath(RES.websites, 'hello'), contentType: CT.merge, params: [FM], body: { spec: { replicas: scaleTo } } })}
          runId={drift.runId}
          disabled={!website}
          sendLabel="PATCH"
          onResponse={(e) => {
            setSince(e.ts);
            drift.finish(e);
          }}
        />
        {drift.last && <ResultSummary entry={drift.last.entry} expectOk />}
        {drift.last && <ChangeFeed since={drift.last.since} kinds={['Website', 'Deployment', 'ReplicaSet', 'Pod']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
      </Step>

      <Step n={5} title={t('止めてから壊す', 'Stop it, then break things')}>
        <Expectation ok>
          {t(
            'コントローラを止めて子の Deployment を消すと、消えたまま。Website の status は phase Ready, readyReplicas 2 のまま (古い)。status は「最後に見たときの現実」で、見る係がいなければ更新されない。起動し直すと LIST → reconcile で Deployment が作り直され、status も追いつく',
            'Stop the controller and delete the child Deployment: it stays deleted, and the Website status still says phase Ready, readyReplicas 2 (stale). Status is “reality as last observed”; with nobody observing, it is not updated. Start again → LIST → reconcile recreates the Deployment and status catches up',
          )}
        </Expectation>
        {controllerCard}
        <HttpExchange
          spec={deleteChild(t('(停止中に) 子の Deployment を削除', 'Delete the child Deployment (while stopped)'))}
          runId={stopped.runId}
          disabled={!childDeploy}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)')}
          onResponse={(e) => {
            setSince(e.ts);
            stopped.finish(e);
          }}
        />
        {stopped.last && <ResultSummary entry={stopped.last.entry} expectOk />}
        {websiteView}
        <Note>
          {t(
            'LIST から始めるのは、止まっている間の watch イベントは受け取れないからです。コントローラは「何が起きたか」ではなく「いまどうなっているか」から動くので、取りこぼしても追いつけます。',
            'It starts with a LIST because watch events during the downtime are never delivered. A controller acts on “what is the state now”, not “what happened”, so it can catch up after missing events.',
          )}
        </Note>
      </Step>

      <Step n={6} title={t('権限のミス: status を書けない', 'An RBAC mistake: cannot write status')} done={!!role && !ruleMissing && !!rbac.last}>
        <Expectation ok>
          {t(
            'Role から websites/status のルールを消す (JSON Patch: test → remove) と 200。その後 Website の spec を変えると、Deployment は合わせられるが status の PATCH が 403 "websites.example.com \"hello\" is forbidden: User \"system:serviceaccount:demo:website-controller\" cannot patch resource \"websites/status\" in API group \"example.com\" in the namespace \"demo\""。トレースと lastError に出る',
            'Removing the websites/status rule from the Role (JSON Patch: test → remove) gives 200. Then change the Website spec: the Deployment still converges, but the status PATCH gets 403 "websites.example.com \"hello\" is forbidden: User \"system:serviceaccount:demo:website-controller\" cannot patch resource \"websites/status\" in API group \"example.com\" in the namespace \"demo\"", visible in the trace and in lastError',
          )}
        </Expectation>
        <Card className={ruleMissing ? 'border-amber-300 bg-amber-50' : ''}>
          <div className="mb-1 flex items-center gap-2 text-sm">
            <span className="font-semibold">Role {SA}</span>
            {ruleMissing ? <Badge color="amber">{t('seed と違う (websites/status がない)', 'differs from seed (no websites/status)')}</Badge> : role ? <Badge color="green">seed</Badge> : <Badge>{t('なし', 'none')}</Badge>}
            <span className="flex-1" />
            <Button small variant="secondary" disabled={busy || !role || !ruleMissing} onClick={() => void restoreRole()}>
              {t('Role のルールを元に戻す', 'Restore the Role rules')}
            </Button>
          </div>
          <table className="w-full text-xs">
            <tbody className="font-mono">
              {(role?.rules ?? []).map((r, i) => (
                <tr key={i} className="border-b border-slate-100">
                  <td className="w-8 py-1 pr-2 text-slate-400">{i}</td>
                  <td className="w-28 py-1 pr-2">{(r.apiGroups ?? []).map((g) => (g === '' ? '""' : g)).join(', ')}</td>
                  <td className="w-36 py-1 pr-2">{(r.resources ?? []).join(', ')}</td>
                  <td className="py-1">{(r.verbs ?? []).join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <HttpExchange
          spec={kubeSpec({
            label: t(`Role ${SA} から websites/status のルールを消す`, `Remove the websites/status rule from Role ${SA}`),
            method: 'PATCH',
            path: kpath(RES.roles, SA),
            contentType: CT.jsonPatch,
            params: [FM],
            body: [
              { op: 'test', path: `/rules/${Math.max(statusIdx, 0)}/resources/0`, value: 'websites/status' },
              { op: 'remove', path: `/rules/${Math.max(statusIdx, 0)}` },
            ],
          })}
          runId={rbac.runId}
          disabled={!role || statusIdx < 0}
          sendLabel="PATCH"
          onResponse={(e) => {
            setSince(e.ts);
            rbac.finish(e);
          }}
        >
          <p className="text-xs text-slate-500">{t(`添字 ${statusIdx} はライブの Role から求めています。test 操作で、違う行を消してしまうのを防ぎます。`, `Index ${statusIdx} comes from the live Role. The test op prevents removing the wrong rule.`)}</p>
        </HttpExchange>
        {rbac.last && <ResultSummary entry={rbac.last.entry} expectOk>{t('次に Step 4 で replicas を変えて reconcile を起こし、上のコントローラのカードと lastError を見てください。', 'Next, change replicas in Step 4 to trigger a reconcile, and watch the controller card and lastError above.')}</ResultSummary>}
        {status?.lastError && controllerCard}
      </Step>

      <Step n={7} title={t('Website を消す → ガベージコレクタ', 'Delete the Website → the garbage collector')} done={!!gc.last && !childDeploy}>
        <Expectation ok>
          {t(
            '200。コントローラは何もしない (GET が 404 なら終わり)。子の Deployment と Service は ownerReferences で Website を指しているので、ガベージコレクタが消す。片付けのコードを書かなくてよいのは、所有関係を宣言したから',
            '200. The controller does nothing (a 404 on GET ends it). The child Deployment and Service point at the Website via ownerReferences, so the garbage collector deletes them. No cleanup code needed, because ownership was declared',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t('Website hello を削除', 'Delete Website hello'), method: 'DELETE', path: kpath(RES.websites, 'hello') })}
          runId={gc.runId}
          disabled={!website}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)')}
          onResponse={(e) => {
            setSince(e.ts);
            gc.finish(e);
          }}
        />
        {gc.last && <ResultSummary entry={gc.last.entry} expectOk />}
        {gc.entries.length > 0 && <SequenceDiagram entries={gc.entries} />}
        {gc.last && <ChangeFeed since={gc.last.since} kinds={['Website', 'Deployment', 'ReplicaSet', 'Service', 'Pod']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="danger" small disabled={busy} onClick={() => void cleanup()}>
            {t('片付け: 停止 + Website・SA・Role・RoleBinding を削除', 'Clean up: stop + delete Websites, SA, Role, RoleBinding')}
          </Button>
          <span className="text-xs text-slate-500">{t('CRD は残します (CRD のページで消せます)。', 'The CRD is kept (delete it on the CRD page).')}</span>
        </div>
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-48 py-1 pr-2">{t('エラー', 'Error')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">403 cannot patch resource "websites/status"</td>
                <td className="py-1.5 pr-2">{t('Role に websites/status のルールがない。status は本体とは別のリソースとして認可される', 'The Role lacks the websites/status rule. status is authorized as a resource separate from the main one')}</td>
                <td className="py-1.5">{t('Role のルールを元に戻す', 'Restore the Role rules')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">409 AlreadyExists</td>
                <td className="py-1.5 pr-2">{t('SA / Role / RoleBinding / Website がもうある', 'The SA / Role / RoleBinding / Website already exists')}</td>
                <td className="py-1.5">{t('そのまま使う。作り直すなら片付けボタン', 'Use it as is, or use the cleanup button to start over')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">404 page not found</td>
                <td className="py-1.5 pr-2">{t('CRD がない (example.com グループを API サーバーが知らない)', 'No CRD (the API server does not know the example.com group)')}</td>
                <td className="py-1.5">{t('上の「CRD を作る」', 'Use “Create CRD” above')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="tip" title={t('このページのいちばん大事なこと', 'The point of this page')}>
        {t(
          <>
            ここで動かしたループ (見る → あるべき姿と比べる → 差を埋める → status に書く) は、deployment-controller も replicaset-controller も同じ形です。Kubernetes は「コンテナを動かす道具」というより、<strong>この形のループを誰でも足せる API サーバー</strong>です。「うちのデータベースとは何か」「うちのサイトとは何か」を CRD で宣言し、コントローラで差を埋めれば、組み込みの型と同じ道具 (kubectl・RBAC・watch・GC) がそのまま使えます。
          </>,
          <>
            The loop you ran here (observe → compare with the desired state → close the gap → write status) has the same shape as deployment-controller and replicaset-controller. Kubernetes is less a “container runner” than <strong>an API server anyone can add loops of this shape to</strong>. Declare “what our database is” or “what our site is” as a CRD, close the gap with a controller, and you get the same tools as the built-in types: kubectl, RBAC, watch, GC.
          </>,
        )}
      </Callout>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo get ws,deploy,svc,pods -l website=hello</code>
          </li>
          <li>
            <code>kubectl -n demo get deploy website-hello -o jsonpath='{'{.metadata.ownerReferences}'}'</code> — {t('持ち主は Website', 'the owner is the Website')}
          </li>
          <li>
            <code>kubectl -n demo auth can-i patch websites/status --as=system:serviceaccount:demo:website-controller</code>
          </li>
          <li>
            <code>kubectl -n demo get deploy website-hello --show-managed-fields -o yaml</code> — {t('manager website-controller (Apply)', 'manager website-controller (Apply)')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/extend/crd', label: t('CRD: 自分のリソース型', 'CRDs: your own resource type'), why: t('Website 型とスキーマ', 'The Website type and its schema') },
          { to: '/basics/control-loop', label: t('宣言と制御ループ', 'Desired state and control loops'), why: t('組み込みのコントローラの連鎖', 'The chain of built-in controllers') },
          { to: '/access/rbac', label: t('認証と認可 (RBAC)', 'Authentication and RBAC'), why: t('ServiceAccount と Role', 'ServiceAccounts and Roles') },
          { to: '/labels/ownership', label: t('所有と養子縁組', 'Ownership and adoption'), why: t('ownerReferences とガベージコレクタ', 'ownerReferences and the garbage collector') },
        ]}
      />
    </Page>
  );
}
