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
  return `// server/controller.ts (${t('要約', 'summary', '摘要')})
watch(websites)                      → enqueue(name)   // ${t('generation が同じ (status だけ) なら無視', 'same generation (status only) → ignored', 'generation 相同（仅 status）则忽略')}
watch(deployments?labelSelector=app.kubernetes.io/managed-by=website-controller)
                                     → enqueue(labels.website)
queue: Set<string>                   // ${t('同じ名前は 1 回にまとまる (de-dup)', 'the same name is queued once (de-dup)', '相同名称只入队一次（去重）')}

async function reconcile(name) {
  w = GET websites/{name}            // ${t('404 → 何もしない (子は GC が消す)', '404 → do nothing (GC removes the children)', '404 → 不执行任何操作（子对象由 GC 删除）')}
  SSA PATCH deployments/website-{name}?fieldManager=website-controller&force=true
      { replicas: w.spec.replicas, labels: { website: name, ... },
        ownerReferences: [{ kind: Website, name, uid: w.uid, controller: true }] }
  SSA PATCH services/website-{name}  (${t('同じ ownerReferences', 'same ownerReferences', '相同的 ownerReferences')})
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
  const lastReconcile = status?.lastReconcile;
  const secondsSinceReconcile = lastReconcile ? Math.max(0, Math.round((now - lastReconcile.at) / 1000)) : 0;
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
      await send(kubeSpec({ label: t('Role website-controller のルールを元に戻す', 'Restore the rules of Role website-controller', '将 Role website-controller 的规则恢复为初始值'), method: 'PATCH', path: kpath(RES.roles, SA), contentType: CT.merge, params: [FM], body: { rules: ROLE_RULES } }));
    } finally {
      setBusy(false);
    }
  }

  async function createCrd() {
    setBusy(true);
    try {
      await send(kubeSpec({ label: t(`CRD ${CRD_NAME} を作成`, `Create CRD ${CRD_NAME}`, `创建 CRD ${CRD_NAME}`), method: 'POST', path: kpath(RES.crds), params: [FM], body: websiteCrdManifest() }));
    } finally {
      setBusy(false);
    }
  }

  async function cleanup() {
    setBusy(true);
    try {
      await adminApi<ControllerStatus>('controller/stop', 'POST').catch(() => undefined);
      for (const w of websites) await send(kubeSpec({ label: t(`Website ${w.metadata.name} を削除`, `Delete Website ${w.metadata.name}`, `删除 Website ${w.metadata.name}`), method: 'DELETE', path: kpath(RES.websites, w.metadata.name) }));
      await send(kubeSpec({ label: t(`RoleBinding ${SA} を削除`, `Delete RoleBinding ${SA}`, `删除 RoleBinding ${SA}`), method: 'DELETE', path: kpath(RES.rolebindings, SA) }));
      await send(kubeSpec({ label: t(`Role ${SA} を削除`, `Delete Role ${SA}`, `删除 Role ${SA}`), method: 'DELETE', path: kpath(RES.roles, SA) }));
      await send(kubeSpec({ label: t(`ServiceAccount ${SA} を削除`, `Delete ServiceAccount ${SA}`, `删除 ServiceAccount ${SA}`), method: 'DELETE', path: kpath(RES.serviceaccounts, SA) }));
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
        <Badge color={running ? 'green' : 'slate'}>{running ? t('動いている', 'running', '运行中') : t('止まっている', 'stopped', '已停止')}</Badge>
        <Badge color="indigo">{t('reconciles', 'reconciles', '协调次数')} {status?.reconciles ?? 0}</Badge>
        {status?.queue && status.queue.length > 0 && <Badge color="amber">{t('queue:', 'queue:', '队列：')} {status.queue.join(', ')}</Badge>}
        <span className="flex-1" />
        <Button small disabled={busy || running} onClick={() => void control('start')}>
          {t('起動', 'Start', '启动')}
        </Button>
        <Button small variant="secondary" disabled={busy || !running} onClick={() => void control('stop')}>
          {t('停止', 'Stop', '停止')}
        </Button>
      </div>
      <div className="mt-2 space-y-0.5 text-xs text-slate-600">
        <div>
          serviceAccount: <code>{status?.serviceAccount ?? `system:serviceaccount:demo:${SA}`}</code>
          {status?.startedAt && <> · {t('起動', 'started', '启动于')} {new Date(status.startedAt).toLocaleString(t('ja-JP', 'en-US', 'zh-CN'))}</>}
        </div>
        {lastReconcile && (
          <div>
            {t('最後の reconcile:', 'Last reconcile:', '上次协调：')} <code>{lastReconcile.name}</code> → <code>{lastReconcile.result}</code> {t(`(${secondsSinceReconcile}s 前)`, `(${secondsSinceReconcile}s ago)`, `（${secondsSinceReconcile} 秒前）`)}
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
        <h3 className="mb-2 text-sm font-semibold">{t('Website hello (ライブ)', 'Website hello (live)', 'Website hello（实时）')}</h3>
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
          <p className="text-xs text-slate-500">{t('まだありません。', 'Not there yet.', '尚未创建。')}</p>
        )}
        {statusUrl && (
          <div className="mt-2 text-xs">
            <ExternalLink href={serviceProxyUrl('website-hello', 'http')}>{t('status.url を開く (Service プロキシ)', 'Open status.url (service proxy)', '打开 status.url（Service 代理）')}</ExternalLink>
          </div>
        )}
      </Card>
      <Card>
        <h3 className="mb-2 text-sm font-semibold">{t('子 (ownerReferences → Website hello)', 'Children (ownerReferences → Website hello)', '子对象（ownerReferences → Website hello）')}</h3>
        <div className="space-y-1 text-xs">
          <div className="flex items-center gap-2">
            <Badge color={childDeploy ? 'green' : 'slate'}>Deployment website-hello</Badge>
            {childDeploy ? <>{childDeploy.status?.readyReplicas ?? 0}/{childDeploy.spec?.replicas ?? 0} {t('ready', 'ready', '就绪')}</> : t('なし', 'none', '无')}
          </div>
          <div className="flex items-center gap-2">
            <Badge color={childSvc ? 'green' : 'slate'}>Service website-hello</Badge>
            {childSvc ? childSvc.spec?.clusterIP : t('なし', 'none', '无')}
          </div>
          <div className="flex items-center gap-2">
            <Badge color={childPods.length ? 'green' : 'slate'}>{t('Pods website=hello', 'Pods website=hello', '带有 website=hello 标签的 Pod')}</Badge>
            {childPods.length}
          </div>
        </div>
      </Card>
    </div>
  );

  return (
    <Page
      title={t('自作コントローラ', 'A home-made controller', '编写控制器')}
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
        <>
          <p>Kubernetes <strong>允许用户为自己的资源添加控制器</strong>。控制器持续比较实际状态与期望状态，再调整资源使两者一致。本实验为前一页创建的 Website 类型添加控制器。控制器约有 300 行 TypeScript 代码，在 playground 服务器中使用 ServiceAccount 令牌调用 API。</p>
          <p>运行控制器，删除子对象，停止控制器，再移除一条权限规则。每一步都可查看实际请求的跟踪记录。</p>
        </>,
      )}
    >
      <Section title={t('コントローラの中身', 'What the controller does', '控制器的实现')}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              コードはリポジトリの <code>playground/server/controller.ts</code> にあります。要点は 3 つ:
            </>,
            <>
              The code is <code>playground/server/controller.ts</code> in the repository. Three points:
            </>,
            <>
              控制器实现在仓库的 <code>playground/server/controller.ts</code> 中。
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
              <>
                （1）监视 Website 和带有 <code>app.kubernetes.io/managed-by=website-controller</code> 标签的 Deployment。收到变更时，将对应的 Website 名称加入队列，同一名称只入队一次。
              </>,
            )}
          </li>
          <li>
            {t(
              '(2) reconcile は「いまの Website を読み、あるべき子を Server-Side Apply で宣言し、status を書く」だけで、何が変わったかは気にしない。',
              '(2) reconcile only “reads the current Website, declares the desired children with Server-Side Apply, writes status”; it does not care what changed.',
              '（2）每次协调都读取当前 Website，用服务器端应用（Server-Side Apply）声明子对象的期望状态，再写入 status。无论收到哪种变更，步骤都相同。',
            )}
          </li>
          <li>
            {t(
              '(3) status だけの変化 (generation が同じ) は無視する。自分の status 更新で無限に回らないためです。',
              '(3) status-only changes (same generation) are ignored, so its own status writes do not loop forever.',
              '（3）generation 未变时，控制器跳过仅修改 status 的事件，避免自己的写入反复触发协调。',
            )}
          </li>
        </ul>
        <pre className="overflow-x-auto rounded-md bg-slate-900 p-3 text-[11px] leading-relaxed text-slate-100">{reconcileCode()}</pre>
      </Section>

      {!crd && (
        <Callout kind="warn" title={t('CRD がありません', 'The CRD is missing', '缺少 CRD')}>
          <p>
            {t(
              <>
                Website 型がないとコントローラは LIST すらできません。<Link to="/extend/crd">CRD のページ</Link>と同じ CRD をここで作れます。
              </>,
              <>
                Without the Website type the controller cannot even LIST. You can create the same CRD as on <Link to="/extend/crd">the CRD page</Link> here.
              </>,
              <>
                注册 Website 类型后，控制器才能执行 LIST。可在这里创建与 <Link to="/extend/crd">CRD 页面</Link>相同的 CRD。
              </>,
            )}
          </p>
          <div className="mt-2">
            <Button small disabled={busy} onClick={() => void createCrd()}>
              {t(`CRD ${CRD_NAME} を作る`, `Create CRD ${CRD_NAME}`, `创建 CRD ${CRD_NAME}`)}
            </Button>
          </div>
        </Callout>
      )}

      <Step n={1} title={t('コントローラの ID と権限', 'The controller’s identity and permissions', '控制器的身份与权限')} done={!!sa && !!role && !!binding}>
        <p className="text-sm text-slate-600">
          {t(
            'コントローラも API の利用者の 1 人です。ServiceAccount を作り、必要な動詞だけを Role に書き、RoleBinding で結びます。最小限の権限:',
            'A controller is just another API client. Create a ServiceAccount, write only the needed verbs into a Role and bind them with a RoleBinding — the minimum:',
            '控制器通过 ServiceAccount 调用 API。创建 ServiceAccount，在 Role 中定义所需的最小权限，再用 RoleBinding 将两者绑定。',
          )}
        </p>
        <Points
          items={[
            t('Website 本体は読むだけ', 'read-only on Websites', '对 Website 本身只读'),
            t('status は書ける', 'write on their status', '可写入其 status'),
            t('子の Deployment と Service は全部', 'full control over the child Deployments and Services', '对子 Deployment 和 Service 拥有全部权限'),
          ]}
        />
        <Expectation ok>{t('それぞれ 201。もうあれば 409 AlreadyExists で、それでかまわない', '201 each. 409 AlreadyExists if they already exist, which is fine', '分别返回 201。若已存在则返回 409 AlreadyExists，不影响后续操作。')}</Expectation>
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge color={sa ? 'green' : 'slate'}>ServiceAccount {SA}</Badge>
          <Badge color={role ? (ruleMissing ? 'amber' : 'green') : 'slate'}>Role {SA}</Badge>
          <Badge color={binding ? 'green' : 'slate'}>RoleBinding {SA}</Badge>
        </div>
        <HttpExchange
          spec={kubeSpec({ label: t(`ServiceAccount ${SA} を作成`, `Create ServiceAccount ${SA}`, `创建 ServiceAccount ${SA}`), method: 'POST', path: kpath(RES.serviceaccounts), params: [FM], body: { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: SA } } })}
          runId={setup.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={setup.finish}
        />
        <HttpExchange
          spec={kubeSpec({ label: t(`Role ${SA} を作成`, `Create Role ${SA}`, `创建 Role ${SA}`), method: 'POST', path: kpath(RES.roles), params: [FM], body: { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: SA }, rules: ROLE_RULES } })}
          runId={setup.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={setup.finish}
        />
        <HttpExchange
          spec={kubeSpec({
            label: t(`RoleBinding ${SA} を作成`, `Create RoleBinding ${SA}`, `创建 RoleBinding ${SA}`),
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
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={setup.finish}
        />
        {setup.last && <ResultSummary entry={setup.last.entry} expectOk={(setup.last.entry.response?.status ?? 0) !== 409}>{t('409 なら作成済みです。', '409 means it already exists.', '返回 409 表示对象已存在。')}</ResultSummary>}
      </Step>

      <Step n={2} title={t('起動する', 'Start it', '启动控制器')} done={running}>
        <Expectation ok>
          {t(
            '起動すると、トレースに順に: playground (admin) による ServiceAccount のトークン発行 (TokenRequest 201) → website-controller が Website を LIST → Website の WATCH と、子 Deployment の WATCH (labelSelector=app.kubernetes.io/managed-by=website-controller) の 2 本がストリーミングで開いたままになる',
            'On start the trace shows, in order: playground (admin) issues a ServiceAccount token (TokenRequest 201) → website-controller LISTs Websites → two streaming WATCHes stay open: Websites, and child Deployments (labelSelector=app.kubernetes.io/managed-by=website-controller)',
            '启动后，playground（admin）先为 ServiceAccount 签发令牌（TokenRequest 201）。website-controller 随后列出 Website，并保持两个流式监视连接，分别监视 Website 和通过标签选择算符匹配的子 Deployment（labelSelector=app.kubernetes.io/managed-by=website-controller）。',
          )}
        </Expectation>
        {controllerCard}
        <Note>{t('この状態は 2 秒ごとに /api/admin/controller から読んでいます。', 'This status is read from /api/admin/controller every 2 seconds.', '该状态每 2 秒从 /api/admin/controller 读取一次。')}</Note>
      </Step>

      {ctrlEntries.length > 0 && (
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('website-controller のリクエスト (最後の操作から、ライブ)', 'Requests by website-controller (since your last action, live)', 'website-controller 的请求（自上次操作起，实时）')}</h3>
          <p className="mb-2 text-xs text-slate-500">
            {t('コントローラ自身のリクエストは自分の runId で記録されるので、下のシーケンス図には出ません。ここでは from = website-controller のトレースを直接並べています。', 'The controller records its own requests under its own runIds, so they are not in the sequence diagrams below. This lists trace entries with from = website-controller directly.', '控制器使用独立的 runId 记录请求。此表列出 from = website-controller 的跟踪记录，下方的时序图显示本页操作发出的请求。')}
          </p>
          <table className="w-full text-xs">
            <tbody className="font-mono">
              {ctrlEntries.map((e) => (
                <tr key={e.id} className="border-b border-slate-100 align-top">
                  <td className="w-20 py-1 pr-2 text-slate-500">{new Date(e.ts).toLocaleTimeString(t('ja-JP', 'en-US', 'zh-CN'))}</td>
                  <td className="w-16 py-1 pr-2">{e.request?.method}</td>
                  <td className="w-20 py-1 pr-2">
                    {e.error ? <Badge color="red">{t('エラー', 'error', '错误')}</Badge> : <Badge color={(e.response?.status ?? 0) < 300 ? 'green' : 'amber'}>{e.response?.status ?? '…'}</Badge>}
                    {e.streaming && <Badge color="sky">{t('stream', 'stream', '流式连接')}</Badge>}
                  </td>
                  <td className="py-1 break-all">{e.label}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <Step n={3} title={t('Website を作る → コントローラが子を作る', 'Create a Website → the controller creates children', '创建 Website → 控制器创建子对象')} done={!!childDeploy}>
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
            '201。控制器通过监视收到事件后，依次发出 GET website → SSA PATCH deployments/website-hello（首次返回 201）→ SSA PATCH services/website-hello（201）→ PATCH websites/hello/status（200）。约 7 秒后，Deployment 的 2 个副本均已就绪。status 显示 phase Ready、readyReplicas 2 和 url …/services/website-hello:http/proxy/。控制器共协调 2 次，跳过只修改 status 的事件。',
          )}
        </Expectation>
        {!running && <Callout kind="info">{t('コントローラが止まっていると、Website は保存されるだけで何も起きません (CRD のページと同じ)。', 'With the controller stopped, the Website is only stored and nothing happens (as on the CRD page).', '控制器停止时，API 服务器会保存 Website，子对象暂不创建。这与 CRD 页面的行为相同。')}</Callout>}
        {website && !create.last && (
          <Callout kind="info">
            {t(
              'Website hello はもうあります (CRD のページで作った場合など)。このまま送ると 409 AlreadyExists。コントローラは起動時の LIST で既存の Website も reconcile するので、子はもう作られているはずです。作り直すなら Step 7 で削除してから。',
              'Website hello already exists (for example from the CRD page). Sending now returns 409 AlreadyExists. The controller reconciles existing Websites from its startup LIST, so the children should already be there. To start over, delete it in Step 7 first.',
              'Website hello 已存在，例如之前在 CRD 页面创建过。此时发送请求会返回 409 AlreadyExists。控制器启动时会执行 LIST 并逐个协调已存在的 Website，因此子对象应已创建。如需重新创建，请先在第 7 步删除。',
            )}
          </Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t('Website hello を作成', 'Create Website hello', '创建 Website hello'), method: 'POST', path: kpath(RES.websites), params: [FM], body: { apiVersion: 'example.com/v1', kind: 'Website', metadata: { name: 'hello' }, spec: { message, replicas } } })}
          runId={create.runId}
          disabled={!crd}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={(e) => {
            setSince(e.ts);
            create.finish(e);
          }}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk />}
        {websiteView}
        {create.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action', '本次操作的时序图')}>
            <SequenceDiagram entries={create.entries} />
          </Section>
        )}
        <ClusterBoard filter={(p) => p.metadata.labels?.website === 'hello'} title={t('website=hello の Pod (ライブ)', 'Pods with website=hello (live)', '带有 website=hello 标签的 Pod（实时）')} />
        {create.last && <ChangeFeed since={create.last.since} kinds={['Website', 'Deployment', 'ReplicaSet', 'Service', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '请求发出后通过监视观察到的变化')} />}
      </Step>

      <Step n={4} title={t('ずれを作る (drift)', 'Create drift', '制造偏差（drift）')}>
        <Expectation ok>
          {t(
            '200。子の Deployment を消すと、コントローラは子の watch で DELETED を受け取り reconcile し、4 秒以内に同じ名前で作り直す。人が子を直接いじっても、あるべき姿 (Website) に戻される',
            '200. Delete the child Deployment and the controller sees DELETED on its child watch, reconciles and recreates it under the same name within 4 s. Editing a child by hand gets reverted to the desired state (the Website)',
            '200。删除子 Deployment 后，控制器在监视子对象时会收到 DELETED 事件，随即开始协调，在 4 秒内用原来的名称重建 Deployment。手动修改子对象时，控制器也会根据 Website 恢复期望状态。',
          )}
        </Expectation>
        <HttpExchange
          spec={deleteChild(t('子の Deployment website-hello を削除', 'Delete the child Deployment website-hello', '删除子 Deployment website-hello'))}
          runId={drift.runId}
          disabled={!childDeploy}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)', '删除（DELETE）')}
          onResponse={(e) => {
            setSince(e.ts);
            drift.finish(e);
          }}
        />
        <Expectation ok>
          {t('200。spec が変わると generation が増え、コントローラが Deployment の replicas を合わせる', '200. Changing spec bumps generation and the controller sets the Deployment’s replicas to match', '200。spec 变化后 generation 增加，控制器将 Deployment 的 replicas 调整到 Website 指定的数量。')}
        </Expectation>
        <Field label="spec.replicas">
          <input type="number" min={1} max={5} className={`${inputBase} w-20`} value={scaleTo} onChange={(e) => setScaleTo(Number(e.target.value))} />
        </Field>
        <HttpExchange
          spec={kubeSpec({ label: t(`Website hello を ${scaleTo} レプリカに`, `Set Website hello to ${scaleTo} replicas`, `将 Website hello 的副本数设为 ${scaleTo}`), method: 'PATCH', path: kpath(RES.websites, 'hello'), contentType: CT.merge, params: [FM], body: { spec: { replicas: scaleTo } } })}
          runId={drift.runId}
          disabled={!website}
          sendLabel="PATCH"
          onResponse={(e) => {
            setSince(e.ts);
            drift.finish(e);
          }}
        />
        {drift.last && <ResultSummary entry={drift.last.entry} expectOk />}
        {drift.last && <ChangeFeed since={drift.last.since} kinds={['Website', 'Deployment', 'ReplicaSet', 'Pod']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '请求发出后通过监视观察到的变化')} />}
      </Step>

      <Step n={5} title={t('止めてから壊す', 'Stop it, then break things', '先停止控制器，再制造故障')}>
        <Expectation ok>
          {t(
            'コントローラを止めて子の Deployment を消すと、消えたまま。Website の status は phase Ready, readyReplicas 2 のまま (古い)。status は「最後に見たときの現実」で、見る係がいなければ更新されない。起動し直すと LIST → reconcile で Deployment が作り直され、status も追いつく',
            'Stop the controller and delete the child Deployment: it stays deleted, and the Website status still says phase Ready, readyReplicas 2 (stale). Status is “reality as last observed”; with nobody observing, it is not updated. Start again → LIST → reconcile recreates the Deployment and status catches up',
            '停止控制器后删除子 Deployment，控制器暂停期间不会重建它。Website 的 status 继续显示上次观测到的值，即 phase Ready 和 readyReplicas 2。重启控制器后，它先执行 LIST，再通过协调重建 Deployment，并更新 status。',
          )}
        </Expectation>
        {controllerCard}
        <HttpExchange
          spec={deleteChild(t('(停止中に) 子の Deployment を削除', 'Delete the child Deployment (while stopped)', '（控制器停止期间）删除子 Deployment'))}
          runId={stopped.runId}
          disabled={!childDeploy}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)', '删除（DELETE）')}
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
            '控制器停机期间无法接收监视事件，因此启动时先执行 LIST。控制器从当前状态开始协调，漏掉事件后也能恢复到期望状态。',
          )}
        </Note>
      </Step>

      <Step n={6} title={t('権限のミス: status を書けない', 'An RBAC mistake: cannot write status', '权限不足，无法写入 status')} done={!!role && !ruleMissing && !!rbac.last}>
        <Expectation ok>
          {t(
            'Role から websites/status のルールを消す (JSON Patch: test → remove) と 200。その後 Website の spec を変えると、Deployment は合わせられるが status の PATCH が 403 "websites.example.com \"hello\" is forbidden: User \"system:serviceaccount:demo:website-controller\" cannot patch resource \"websites/status\" in API group \"example.com\" in the namespace \"demo\""。トレースと lastError に出る',
            'Removing the websites/status rule from the Role (JSON Patch: test → remove) gives 200. Then change the Website spec: the Deployment still converges, but the status PATCH gets 403 "websites.example.com \"hello\" is forbidden: User \"system:serviceaccount:demo:website-controller\" cannot patch resource \"websites/status\" in API group \"example.com\" in the namespace \"demo\"", visible in the trace and in lastError',
            '从 Role 中删除 websites/status 规则（JSON Patch：test → remove）会返回 200。随后修改 Website 的 spec，Deployment 仍会调整，但写入 status 的 PATCH 会返回 403 "websites.example.com \"hello\" is forbidden: User \"system:serviceaccount:demo:website-controller\" cannot patch resource \"websites/status\" in API group \"example.com\" in the namespace \"demo\""，并出现在跟踪记录和 lastError 中。',
          )}
        </Expectation>
        <Card className={ruleMissing ? 'border-amber-300 bg-amber-50' : ''}>
          <div className="mb-1 flex items-center gap-2 text-sm">
            <span className="font-semibold">Role {SA}</span>
            {ruleMissing ? <Badge color="amber">{t('seed と違う (websites/status がない)', 'differs from seed (no websites/status)', '与初始值不同（缺少 websites/status）')}</Badge> : role ? <Badge color="green">{t('seed', 'seed', '初始规则')}</Badge> : <Badge>{t('なし', 'none', '无')}</Badge>}
            <span className="flex-1" />
            <Button small variant="secondary" disabled={busy || !role || !ruleMissing} onClick={() => void restoreRole()}>
              {t('Role のルールを元に戻す', 'Restore the Role rules', '恢复 Role 的规则')}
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
            label: t(`Role ${SA} から websites/status のルールを消す`, `Remove the websites/status rule from Role ${SA}`, `从 Role ${SA} 中删除 websites/status 规则`),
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
          <p className="text-xs text-slate-500">{t(`添字 ${statusIdx} はライブの Role から求めています。test 操作で、違う行を消してしまうのを防ぎます。`, `Index ${statusIdx} comes from the live Role. The test op prevents removing the wrong rule.`, `索引 ${statusIdx} 从当前 Role 获取。test 操作可防止删除错误的规则。`)}</p>
        </HttpExchange>
        {rbac.last && <ResultSummary entry={rbac.last.entry} expectOk>{t('次に Step 4 で replicas を変えて reconcile を起こし、上のコントローラのカードと lastError を見てください。', 'Next, change replicas in Step 4 to trigger a reconcile, and watch the controller card and lastError above.', '在第 4 步修改 replicas 触发协调，然后查看上方控制器卡片中的 lastError。')}</ResultSummary>}
        {status?.lastError && controllerCard}
      </Step>

      <Step n={7} title={t('Website を消す → ガベージコレクタ', 'Delete the Website → the garbage collector', '删除 Website → 垃圾回收器')} done={!!gc.last && !childDeploy}>
        <Expectation ok>
          {t(
            '200。コントローラは何もしない (GET が 404 なら終わり)。子の Deployment と Service は ownerReferences で Website を指しているので、ガベージコレクタが消す。片付けのコードを書かなくてよいのは、所有関係を宣言したから',
            '200. The controller does nothing (a 404 on GET ends it). The child Deployment and Service point at the Website via ownerReferences, so the garbage collector deletes them. No cleanup code needed, because ownership was declared',
            '200。控制器收到 GET 的 404 响应后结束本次协调。子 Deployment 和 Service 的 ownerReferences 指向 Website，因此垃圾回收器会自动删除它们。',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t('Website hello を削除', 'Delete Website hello', '删除 Website hello'), method: 'DELETE', path: kpath(RES.websites, 'hello') })}
          runId={gc.runId}
          disabled={!website}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)', '删除（DELETE）')}
          onResponse={(e) => {
            setSince(e.ts);
            gc.finish(e);
          }}
        />
        {gc.last && <ResultSummary entry={gc.last.entry} expectOk />}
        {gc.entries.length > 0 && <SequenceDiagram entries={gc.entries} />}
        {gc.last && <ChangeFeed since={gc.last.since} kinds={['Website', 'Deployment', 'ReplicaSet', 'Service', 'Pod']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '请求发出后通过监视观察到的变化')} />}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="danger" small disabled={busy} onClick={() => void cleanup()}>
            {t('片付け: 停止 + Website・SA・Role・RoleBinding を削除', 'Clean up: stop + delete Websites, SA, Role, RoleBinding', '停止控制器并删除 Website、ServiceAccount、Role 和 RoleBinding')}
          </Button>
          <span className="text-xs text-slate-500">{t('CRD は残します (CRD のページで消せます)。', 'The CRD is kept (delete it on the CRD page).', 'CRD 会保留，可在 CRD 页面删除。')}</span>
        </div>
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-48 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '处理方法')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">403 cannot patch resource "websites/status"</td>
                <td className="py-1.5 pr-2">{t('Role に websites/status のルールがない。status は本体とは別のリソースとして認可される', 'The Role lacks the websites/status rule. status is authorized as a resource separate from the main one', 'Role 中缺少 websites/status 规则。status 作为独立于主资源的资源进行鉴权。')}</td>
                <td className="py-1.5">{t('Role のルールを元に戻す', 'Restore the Role rules', '恢复 Role 的规则')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">409 AlreadyExists</td>
                <td className="py-1.5 pr-2">{t('SA / Role / RoleBinding / Website がもうある', 'The SA / Role / RoleBinding / Website already exists', 'ServiceAccount、Role、RoleBinding 或 Website 已存在')}</td>
                <td className="py-1.5">{t('そのまま使う。作り直すなら片付けボタン', 'Use it as is, or use the cleanup button to start over', '直接使用，或通过清理按钮重新开始')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">404 page not found</td>
                <td className="py-1.5 pr-2">{t('CRD がない (example.com グループを API サーバーが知らない)', 'No CRD (the API server does not know the example.com group)', '缺少 CRD，因为 API 服务器不认识 example.com 组。')}</td>
                <td className="py-1.5">{t('上の「CRD を作る」', 'Use “Create CRD” above', '单击上方以“创建 CRD”开头的按钮。')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="tip" title={t('このページのいちばん大事なこと', 'The point of this page', '自定义控制器与内置控制器')}>
        {t(
          <>
            ここで動かしたループ (見る → あるべき姿と比べる → 差を埋める → status に書く) は、deployment-controller も replicaset-controller も同じ形です。Kubernetes は「コンテナを動かす道具」というより、<strong>この形のループを誰でも足せる API サーバー</strong>です。「うちのデータベースとは何か」「うちのサイトとは何か」を CRD で宣言し、コントローラで差を埋めれば、組み込みの型と同じ道具 (kubectl・RBAC・watch・GC) がそのまま使えます。
          </>,
          <>
            The loop you ran here (observe → compare with the desired state → close the gap → write status) has the same shape as deployment-controller and replicaset-controller. Kubernetes is less a “container runner” than <strong>an API server anyone can add loops of this shape to</strong>. Declare “what our database is” or “what our site is” as a CRD, close the gap with a controller, and you get the same tools as the built-in types: kubectl, RBAC, watch, GC.
          </>,
          <>
            deployment-controller 和 replicaset-controller 采用同样的控制回路。它们读取实际状态，与期望状态比较，调整资源，再写入 status。<strong>自定义控制器通过同一个 API 服务器工作</strong>。用 CRD 定义数据库或网站，再由控制器协调，即可像操作内置资源一样使用 kubectl、RBAC、监视和垃圾回收。
          </>,
        )}
      </Callout>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 查看相同的结果')}>
        <ul>
          <li>
            <code>kubectl -n demo get ws,deploy,svc,pods -l website=hello</code>
          </li>
          <li>
            <code>kubectl -n demo get deploy website-hello -o jsonpath='{'{.metadata.ownerReferences}'}'</code> — {t('持ち主は Website', 'the owner is the Website', '所有者是 Website')}
          </li>
          <li>
            <code>kubectl -n demo auth can-i patch websites/status --as=system:serviceaccount:demo:website-controller</code>
          </li>
          <li>
            <code>kubectl -n demo get deploy website-hello --show-managed-fields -o yaml</code> — {t('manager website-controller (Apply)', 'manager website-controller (Apply)', 'manager 为 website-controller（Apply）')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/extend/crd', label: t('CRD: 自分のリソース型', 'CRDs: your own resource type', '自定义资源定义（CRD）'), why: t('Website 型とスキーマ', 'The Website type and its schema', 'Website 类型及其模式') },
          { to: '/basics/control-loop', label: t('宣言と制御ループ', 'Desired state and control loops', '期望状态与控制回路'), why: t('組み込みのコントローラの連鎖', 'The chain of built-in controllers', '内置控制器的调用链') },
          { to: '/access/rbac', label: t('認証と認可 (RBAC)', 'Authentication and RBAC', '身份验证与鉴权（RBAC）'), why: t('ServiceAccount と Role', 'ServiceAccounts and Roles', 'ServiceAccount 与 Role') },
          { to: '/labels/ownership', label: t('所有と養子縁組', 'Ownership and adoption', '所有权与收养'), why: t('ownerReferences とガベージコレクタ', 'ownerReferences and the garbage collector', 'ownerReferences 与垃圾回收器') },
        ]}
      />
    </Page>
  );
}
