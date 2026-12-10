import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Page, Section, Select, Step, inputBase } from '../components/ui';
import { getObject, listOf, useCluster, type K8sObject } from '../lib/cluster';
import { config } from '../lib/config';
import { responseJson, send, type RequestSpec } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { kpath, kubeSpec, RES, serviceProxyUrl, webDeployment, webService, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
import { matchesSelector } from '../lib/selector';
import { useRun, type TraceEntry } from '../lib/trace';

const FM = [{ key: 'fieldManager', value: 'playground' }];
const CANARY = () => webDeployment({ name: 'web-canary', replicas: 1, version: 'v2', selector: { app: 'web', track: 'canary' } });
const CANARY_SVC = () => webService({ name: 'web-canary', type: 'ClusterIP', selector: { app: 'web', track: 'canary' } });
const TYPO_SVC = () => webService({ name: 'typo', type: 'ClusterIP', selector: { app: 'wbe' } });

type Slice = K8sObject & { ports?: Array<{ name?: string; port?: number }> };

/** Step 4: 多対多の実験 */
const M2M: Array<{ id: string; title: Text; explain: Text; manifest: () => Manifest; path: string }> = [
  {
    id: 'deploy',
    title: { ja: 'Deployment web-canary を作る', en: 'Create Deployment web-canary' },
    explain: {
      ja: '201。Pod のラベルは app=web,track=canary,version=v2。Service web の selector app=web にも合うので、endpointslice-controller が web の EndpointSlice にこの Pod を足す',
      en: '201. Its Pod is labeled app=web,track=canary,version=v2. That also matches Service web’s selector app=web, so endpointslice-controller adds this Pod to web’s EndpointSlice',
    },
    manifest: CANARY,
    path: kpath(RES.deployments),
  },
  {
    id: 'svc',
    title: { ja: 'Service web-canary を作る', en: 'Create Service web-canary' },
    explain: {
      ja: '201。selector app=web,track=canary (ClusterIP)。canary の Pod は Service web と web-canary の両方から選ばれる',
      en: '201. Selector app=web,track=canary (ClusterIP). The canary Pod is now selected by both Service web and web-canary',
    },
    manifest: CANARY_SVC,
    path: kpath(RES.services),
  },
];

/** Step 5: 失敗の実験 (メッセージは実測) */
const FAILS: Array<{ id: string; ok: boolean; title: Text; explain: Text; spec: () => RequestSpec }> = [
  {
    id: 'typo',
    ok: true,
    title: { ja: 'selector を打ち間違えた Service typo を作る', en: 'Create Service typo with a misspelled selector' },
    explain: {
      ja: '201 で保存される。selector app=wbe に合う Pod が無いことは誰もエラーにしない。EndpointSlice typo-xxxxx はできるが endpoints は null',
      en: '201, stored. Nobody treats “no Pod matches app=wbe” as an error. EndpointSlice typo-xxxxx is created but its endpoints are null',
    },
    spec: () => kubeSpec({ label: 'Create Service typo', method: 'POST', path: kpath(RES.services), params: FM, body: TYPO_SVC() }),
  },
  {
    id: 'proxy-typo',
    ok: false,
    title: { ja: 'typo にプロキシで送る', en: 'Proxy to typo' },
    explain: { ja: '503 ServiceUnavailable "no endpoints available for service \"typo\""', en: '503 ServiceUnavailable "no endpoints available for service \"typo\""' },
    spec: () => ({ ...kubeSpec({ label: 'GET services/typo:http/proxy/api', path: '/' }), url: serviceProxyUrl('typo', 'http', 'api') }),
  },
  {
    id: 'nosuch',
    ok: false,
    title: { ja: '存在しない Service nosuch', en: 'Non-existent Service nosuch' },
    explain: { ja: '503 "no endpoints available for service \"nosuch\""。404 ではなく、typo と同じ 503 になる', en: '503 "no endpoints available for service \"nosuch\"". Not 404: the same 503 as typo' },
    spec: () => ({ ...kubeSpec({ label: 'GET services/nosuch:http/proxy/api', path: '/' }), url: serviceProxyUrl('nosuch', 'http', 'api') }),
  },
  {
    id: 'badport',
    ok: false,
    title: { ja: 'ポート名を間違える (web:nope)', en: 'Wrong port name (web:nope)' },
    explain: { ja: '503 "no endpoints available for service \"web\""。メッセージだけでは原因 (セレクタ / 名前 / ポート) を区別できない', en: '503 "no endpoints available for service \"web\"". The message alone cannot tell selector / name / port apart' },
    spec: () => ({ ...kubeSpec({ label: 'GET services/web:nope/proxy/api', path: '/' }), url: serviceProxyUrl('web', 'nope', 'api') }),
  },
];

type Hit = { via: 'proxy' | 'nodeport'; hostname?: string; remoteAddr?: string; name?: string; error?: string; status?: number };

function parseHit(via: Hit['via'], e: TraceEntry): Hit {
  const j = responseJson<{ hostname?: string; remoteAddr?: string; name?: string }>(e);
  return { via, hostname: j?.hostname, remoteAddr: j?.remoteAddr, name: j?.name, error: e.error, status: e.response?.status };
}

function clientPod(): Manifest {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: 'client', labels: { app: 'client' } },
    spec: {
      restartPolicy: 'Never',
      containers: [
        {
          name: 'busybox',
          image: 'busybox:1.37',
          command: ['sh', '-c', 'nslookup web.demo.svc.cluster.local; cat /etc/resolv.conf; for i in 1 2 3 4 5 6; do wget -T 3 -qO- http://web/ | grep Hostname; done'],
        },
      ],
    },
  };
}

export function Services() {
  const cluster = useCluster();
  const services = listOf(cluster, 'Service');
  const svcWeb = getObject(cluster, 'Service', 'web');
  const canary = getObject(cluster, 'Deployment', 'web-canary');
  const canarySvc = getObject(cluster, 'Service', 'web-canary');
  const typo = getObject(cluster, 'Service', 'typo');
  const client = getObject(cluster, 'Pod', 'client');

  const create = useRun();
  const slices = useRun();
  const [sliceItems, setSliceItems] = useState<Slice[] | null>(null);
  const traffic = useRun();
  const [count, setCount] = useState(8);
  /** NodePort に同じ TCP 接続を使い回すか (kube-proxy は接続ごとに振り分けるので、使い回すと 1 つの Pod に偏る) */
  const [keepAlive, setKeepAlive] = useState(false);
  const [hits, setHits] = useState<Hit[]>([]);
  const [busy, setBusy] = useState(false);
  const one = useRun();
  const m2m = useRun();
  const [m2mId, setM2mId] = useState('deploy');
  const m2mPreset = M2M.find((p) => p.id === m2mId) ?? M2M[0];
  const [svcPick, setSvcPick] = useState('web');
  const fail = useRun();
  const [failId, setFailId] = useState('typo');
  const failPreset = FAILS.find((p) => p.id === failId) ?? FAILS[0];
  const [failOk, setFailOk] = useState(true);
  const dns = useRun();
  const cleanup = useRun();

  const pickedSvc = services.find((s) => s.metadata.name === svcPick) ?? svcWeb;
  const pickedSel = pickedSvc?.spec?.selector;

  const blast = async (via: Hit['via']) => {
    setBusy(true);
    setHits([]);
    const runId = traffic.runId;
    let last: TraceEntry | null = null;
    try {
      for (let i = 0; i < count; i++) {
        const spec: RequestSpec =
          via === 'proxy'
            ? { ...kubeSpec({ label: `#${i + 1} service proxy web:http/api`, path: '/' }), url: serviceProxyUrl('web', 'http', 'api') }
            : {
                from: 'browser',
                to: 'nodeport',
                label: `#${i + 1} NodePort /api${keepAlive ? ' (keep-alive)' : ''}`,
                method: 'GET',
                url: `${config.nodePortUrl}/api`,
                headers: keepAlive ? [] : [{ key: 'Connection', value: 'close', hint: t('毎回新しい TCP 接続にする', 'Use a new TCP connection every time') }],
              };
        const e = await send(spec, runId);
        last = e;
        setHits((h) => [...h, parseHit(via, e)]);
      }
    } finally {
      if (last) traffic.finish(last);
      setBusy(false);
    }
  };

  const del = async (label: string, path: string) => {
    cleanup.finish(await send(kubeSpec({ label, method: 'DELETE', path }), cleanup.runId));
  };

  const histogram = new Map<string, number>();
  for (const h of hits) {
    const key = h.hostname ?? (h.error ? `error: ${h.error}` : `HTTP ${h.status}`);
    histogram.set(key, (histogram.get(key) ?? 0) + 1);
  }
  const remoteAddrs = [...new Set(hits.map((h) => h.remoteAddr).filter((x): x is string => !!x))];

  return (
    <Page
      title={t('Service と EndpointSlice', 'Services and EndpointSlices')}
      lead={t(
        <>
          <p>
            Service は「app=web のどれかに届けて」という<strong>問い合わせの宣言</strong>で、Pod のリストを持っていません。endpointslice-controller がセレクタを評価し続け、その答え (Pod の IP) を EndpointSlice に書きます。転送する側 (API サーバーのプロキシ、ノードの NodePort) はその EndpointSlice を読むだけです。
          </p>
          <p>このページでは、Service を作って EndpointSlice を読み、実際に通信して、セレクタを変えたときに通信先がどう変わるか (多対多) を確かめます。</p>
        </>,
        <>
          <p>
            A Service is a <strong>declared query</strong> — “deliver to any Pod labeled app=web” — and holds no list of Pods. endpointslice-controller keeps evaluating the selector and writes the answer (Pod IPs) into EndpointSlices. Whoever forwards traffic (the API server proxy, the node’s NodePort) only reads those EndpointSlices.
          </p>
          <p>Here you create a Service, read its EndpointSlice, send real traffic, and see how the targets change when selectors overlap (many-to-many).</p>
        </>,
      )}
    >
      <RequireWeb why={t('Service が選ぶ相手として Deployment web (app=web の Pod × 3) が要ります。', 'The Service needs Deployment web (3 Pods labeled app=web) to select.')} />

      <Step n={1} title={t('Service web を作る', 'Create Service web')} done={!!svcWeb}>
        <Expectation ok={!svcWeb}>
          {svcWeb
            ? t('Service web はもうある → 409 AlreadyExists (それも 1 つの実験)。Service も他のオブジェクトと同じく、POST は作成だけ', 'Service web already exists → 409 AlreadyExists (also an experiment). Like any object, POST only creates')
            : t('201。clusterIP 10.43.x.x が割り当てられ、ipFamilies [IPv4]。NodePort 30080、port 80 → targetPort http (コンテナのポート名)', '201. A clusterIP 10.43.x.x is assigned, ipFamilies [IPv4]. NodePort 30080, port 80 → targetPort http (the container port name)')}
        </Expectation>
        <HttpExchange spec={kubeSpec({ label: t('Service web を作成', 'Create Service web'), method: 'POST', path: kpath(RES.services), params: FM, body: webService() })} runId={create.runId} sendLabel={t('作成 (POST)', 'Create (POST)')} onResponse={create.finish} />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={!svcWeb || (create.last.entry.response?.status ?? 0) < 300} />}
        {create.entries.length > 0 && <SequenceDiagram entries={create.entries} />}
      </Step>

      <Step n={2} title={t('EndpointSlice を読む: セレクタの「答え」', 'Read the EndpointSlice: the selector’s “answer”')} done={!!sliceItems?.length}>
        <Expectation ok>
          {t(
            '200。EndpointSlice web-xxxxx のラベルは endpointslice.kubernetes.io/managed-by=endpointslice-controller.k8s.io と kubernetes.io/service-name=web、ownerReferences は Service web。ports は [{name: http, port: 8080}] (targetPort の名前がコンテナのポート番号に解決される)',
            '200. EndpointSlice web-xxxxx is labeled endpointslice.kubernetes.io/managed-by=endpointslice-controller.k8s.io and kubernetes.io/service-name=web, its ownerReferences point to Service web, and ports are [{name: http, port: 8080}] (the targetPort name resolved to the container port)',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('web の EndpointSlice を LIST', 'LIST web’s EndpointSlices'),
            path: kpath(RES.endpointslices),
            params: [{ key: 'labelSelector', value: 'kubernetes.io/service-name=web', hint: t('Service と EndpointSlice の結び付きもラベル', 'The Service ↔ EndpointSlice link is a label too') }],
          })}
          runId={slices.runId}
          sendLabel={t('LIST (GET)', 'LIST (GET)')}
          onResponse={(e) => {
            setSliceItems(responseJson<{ items?: Slice[] }>(e)?.items ?? []);
            slices.finish(e);
          }}
        />
        {slices.last && <ResultSummary entry={slices.last.entry} expectOk />}
        {sliceItems?.map((s) => (
          <Card key={s.metadata.name}>
            <div className="mb-1 flex flex-wrap items-center gap-2 text-xs">
              <span className="font-mono font-semibold">{s.metadata.name}</span>
              {Object.entries(s.metadata.labels ?? {}).map(([k, v]) => (
                <Badge key={k}>
                  {k}={v}
                </Badge>
              ))}
              {s.metadata.ownerReferences?.map((o) => (
                <Badge key={o.uid} color="indigo">
                  owner: {o.kind}/{o.name}
                </Badge>
              ))}
              {s.ports?.map((p) => (
                <Badge key={p.name} color="green">
                  port {p.name}: {p.port}
                </Badge>
              ))}
            </div>
            {s.endpoints?.length ? (
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-1 pr-2">Pod (targetRef)</th>
                    <th className="py-1 pr-2">IP</th>
                    <th className="py-1 pr-2">node</th>
                    <th className="py-1">ready / serving / terminating</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {s.endpoints.map((ep) => (
                    <tr key={(ep.addresses ?? []).join()} className="border-b border-slate-100">
                      <td className="py-1 pr-2">{ep.targetRef?.name}</td>
                      <td className="py-1 pr-2">{ep.addresses?.join(', ')}</td>
                      <td className="py-1 pr-2">{ep.nodeName}</td>
                      <td className="py-1">
                        {String(ep.conditions?.ready)} / {String(ep.conditions?.serving)} / {String(ep.conditions?.terminating)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-xs text-rose-700">endpoints: null</p>
            )}
          </Card>
        ))}
        <p className="text-xs text-slate-600">
          {t(
            'Pod が Ready でなくなると、その endpoint は ready:false / serving:false になり、転送先から外れます (Pod は消えずに残る)。',
            'When a Pod stops being Ready its endpoint becomes ready:false / serving:false and is no longer a target (the Pod itself stays).',
          )}{' '}
          <Link to="/workloads/probes">{t('プローブ', 'Probes')}</Link>
        </p>
      </Step>

      <Step n={3} title={t('通信する: どの Pod に届くか', 'Send traffic: which Pod answers')} done={hits.length > 0}>
        <Expectation ok>
          {t(
            'whoami の /api は自分の Pod 名を hostname で返す。API サーバーのプロキシはリクエストごとに ready な endpoint を選び直す (playground → API サーバーの接続を使い回していても散らばる)。NodePort は kube-proxy が「接続ごと」に振り分けるので、毎回新しい接続 (Connection: close) なら散らばり、同じ接続を使い回す (keep-alive) と 8 回とも同じ Pod になる (どちらも実測)。Pod から見た remoteAddr は 10.42.0.0:<port> (ノードでの SNAT)',
            'whoami’s /api returns its Pod name as hostname. The API server proxy picks a ready endpoint per request (it spreads even though the playground reuses its connection to the API server). kube-proxy behind the NodePort balances per connection: with a new connection each time (Connection: close) the answers spread, and when one connection is reused (keep-alive) all 8 land on the same Pod (both measured). The Pod sees remoteAddr 10.42.0.0:<port> (SNAT on the node)',
          )}
        </Expectation>
        <div className="flex flex-wrap items-end gap-2">
          <Field label={t('回数', 'Count')}>
            <input type="number" min={6} max={12} className={`${inputBase} w-20`} value={count} onChange={(e) => setCount(Math.min(12, Math.max(6, Number(e.target.value))))} />
          </Field>
          <Button disabled={busy || !svcWeb} onClick={() => void blast('proxy')}>
            {t('API サーバーのプロキシ経由', 'Via API server proxy')}
          </Button>
          <Button variant="secondary" disabled={busy || !svcWeb} onClick={() => void blast('nodeport')}>
            {t(`NodePort (${config.nodePortUrl}) 経由`, `Via NodePort (${config.nodePortUrl})`)}
          </Button>
          <label className="flex items-center gap-1.5 pb-1.5 text-xs text-slate-700">
            <input type="checkbox" checked={keepAlive} onChange={(e) => setKeepAlive(e.target.checked)} />
            {t('NodePort で同じ TCP 接続を使い回す (keep-alive)', 'Reuse one TCP connection for the NodePort (keep-alive)')}
          </label>
        </div>
        {hits.length > 0 && (
          <Card>
            <h3 className="mb-2 text-sm font-semibold">
              {t('届いた Pod', 'Pods that answered')} ({hits[0].via === 'proxy' ? 'service proxy' : 'NodePort'}, {hits.length}/{count})
            </h3>
            <div className="space-y-1">
              {[...histogram.entries()].map(([k, n]) => (
                <div key={k} className="flex items-center gap-2 text-xs">
                  <span className="w-72 truncate font-mono">{k}</span>
                  <div className="h-3 rounded bg-indigo-500" style={{ width: `${n * 24}px` }} />
                  <span>{n}</span>
                </div>
              ))}
            </div>
            {remoteAddrs.length > 0 && (
              <p className="mt-2 text-xs text-slate-600">
                remoteAddr: <code>{remoteAddrs.join(', ')}</code>
              </p>
            )}
          </Card>
        )}
        {traffic.entries.length > 0 && <SequenceDiagram entries={traffic.entries} />}
        <p className="text-sm text-slate-600">{t('1 回分を中身を見ながら送る (ヘッダーを書き換えてもよい):', 'Send one request with its contents visible (edit headers if you like):')}</p>
        <HttpExchange spec={{ ...kubeSpec({ label: t('service proxy で /api', '/api via service proxy'), path: '/' }), url: serviceProxyUrl('web', 'http', 'api') }} runId={one.runId} disabled={!svcWeb} onResponse={one.finish} />
        {one.last && <ResultSummary entry={one.last.entry} expectOk />}
        <ul className="list-disc space-y-1 pl-5 text-xs text-slate-600">
          <li>{t('プロキシ経由で Pod に届くヘッダー: X-Forwarded-For 172.19.0.1、X-Forwarded-Uri …/services/web:http/proxy/api、User-Agent はそのまま', 'Headers the Pod sees via the proxy: X-Forwarded-For 172.19.0.1, X-Forwarded-Uri …/services/web:http/proxy/api, User-Agent passed through')}</li>
          <li>{t('Authorization ヘッダーは Pod に転送されない (API サーバーが自分の認証に使って止める)', 'The Authorization header is NOT forwarded to the Pod (the API server consumes it for its own auth)')}</li>
          <li>{t('ポート番号でも指定できる: services/web:80/proxy/api', 'A port number works too: services/web:80/proxy/api')}</li>
        </ul>
      </Step>

      <Step n={4} title={t('多対多: セレクタが重なる', 'Many-to-many: overlapping selectors')} done={!!canary && !!canarySvc}>
        <div className="flex flex-wrap gap-2">
          {M2M.map((p) => (
            <Button key={p.id} small variant={p.id === m2mId ? 'primary' : 'secondary'} onClick={() => setM2mId(p.id)}>
              ✅ {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok>{tr(m2mPreset.explain)}</Expectation>
        <HttpExchange spec={kubeSpec({ label: tr(m2mPreset.title), method: 'POST', path: m2mPreset.path, params: FM, body: m2mPreset.manifest() })} runId={m2m.runId} sendLabel={t('作成 (POST)', 'Create (POST)')} onResponse={m2m.finish} />
        {m2m.last && <ResultSummary entry={m2m.last.entry} expectOk />}
        <Field label={t('ハイライトする Service のセレクタ', 'Highlight by this Service’s selector')} hint={pickedSel ? <code>{Object.entries(pickedSel).map(([k, v]) => `${k}=${String(v)}`).join(',')}</code> : undefined}>
          <Select value={pickedSvc?.metadata.name ?? ''} onChange={setSvcPick} options={services.map((s) => ({ value: s.metadata.name, label: s.metadata.name }))} />
        </Field>
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'web'} highlight={pickedSel ? (p) => matchesSelector(p.metadata.labels, pickedSel) : undefined} title={t('app=web の Pod (ハイライト = 選んだ Service が選ぶ Pod)', 'Pods with app=web (highlight = selected by the chosen Service)')} />
        {m2m.last && <ChangeFeed since={m2m.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod', 'EndpointSlice', 'Service']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        <p className="text-sm text-slate-600">
          {t(
            'web-canary を作ったあとで Step 3 の通信をもう一度送ると、hostname に web-canary-… も混ざります (v1 と v2 の両方が答える)。Service web-canary の EndpointSlice には canary の Pod だけが入ります。どちらの Service も、相手の存在を知りません。',
            'After creating web-canary, resend the Step 3 traffic: web-canary-… shows up among the hostnames (both v1 and v2 answer). Service web-canary’s EndpointSlice holds only the canary Pod. Neither Service knows the other exists.',
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          {canary && (
            <Button small variant="danger" onClick={() => void del(t('Deployment web-canary を削除', 'Delete Deployment web-canary'), kpath(RES.deployments, 'web-canary'))}>
              {t('Deployment web-canary を削除', 'Delete Deployment web-canary')}
            </Button>
          )}
          {canarySvc && (
            <Button small variant="danger" onClick={() => void del(t('Service web-canary を削除', 'Delete Service web-canary'), kpath(RES.services, 'web-canary'))}>
              {t('Service web-canary を削除', 'Delete Service web-canary')}
            </Button>
          )}
        </div>
      </Step>

      <Step n={5} title={t('失敗: 選ばれない Service', 'Failures: a Service that selects nothing')} done={!!fail.last}>
        <div className="flex flex-wrap gap-2">
          {FAILS.map((p) => (
            <Button key={p.id} small variant={p.id === failId ? 'primary' : 'secondary'} onClick={() => setFailId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={failPreset.ok}>{tr(failPreset.explain)}</Expectation>
        <HttpExchange
          spec={failPreset.spec()}
          runId={fail.runId}
          onResponse={(e) => {
            setFailOk(failPreset.ok);
            fail.finish(e);
          }}
        />
        {fail.last && <ResultSummary entry={fail.last.entry} expectOk={failOk} />}
        <Callout kind="warn" title={t('NodePort でエンドポイントが無いとき', 'NodePort with no endpoints')}>
          {t(
            <>
              Service web のエンドポイントが無い状態 (例: web を 0 レプリカにした) で NodePort に送ると、ホストの curl では <code>(52) Empty reply from server</code>、playground の中継経由ではトレースのエントリに <code>socket hang up</code> が残ります (HTTP ステータスなし)。API サーバーのプロキシなら 503 <code>no endpoints available for service &quot;web&quot;</code> です。
            </>,
            <>
              With no endpoints behind Service web (e.g. web scaled to 0), the NodePort gives <code>(52) Empty reply from server</code> from curl on the host, and through the playground relay the trace entry shows <code>socket hang up</code> (no HTTP status). The API server proxy returns 503 <code>no endpoints available for service &quot;web&quot;</code>.
            </>,
          )}
        </Callout>
        {typo && (
          <Button small variant="danger" onClick={() => void del(t('Service typo を削除', 'Delete Service typo'), kpath(RES.services, 'typo'))}>
            {t('Service typo を削除', 'Delete Service typo')}
          </Button>
        )}
      </Step>

      <Step n={6} title={t('クラスタの中から: DNS で Service を引く', 'From inside: resolve the Service by DNS')} done={!!client}>
        <Expectation ok>
          {t(
            '201。busybox:1.37 の Pod client が nslookup と wget を実行して終わる (restartPolicy Never)。ログには Server 10.43.0.10 (CoreDNS)、Address = Service web の ClusterIP、resolv.conf の search demo.svc.cluster.local svc.cluster.local cluster.local と options ndots:5 が出る',
            '201. The busybox:1.37 Pod client runs nslookup and wget then exits (restartPolicy Never). Its log shows Server 10.43.0.10 (CoreDNS), Address = Service web’s ClusterIP, and resolv.conf with search demo.svc.cluster.local svc.cluster.local cluster.local and options ndots:5',
          )}
        </Expectation>
        <HttpExchange spec={kubeSpec({ label: t('Pod client を作成', 'Create Pod client'), method: 'POST', path: kpath(RES.pods), params: FM, body: clientPod() })} runId={dns.runId} sendLabel={t('作成 (POST)', 'Create (POST)')} onResponse={dns.finish} />
        {client && <Badge color={client.status?.phase === 'Succeeded' ? 'green' : 'amber'}>client: {client.status?.phase ?? 'Pending'}</Badge>}
        <HttpExchange spec={kubeSpec({ label: t('Pod client のログ', 'Logs of Pod client'), path: kpath(RES.pods, 'client', 'log') })} runId={dns.runId} disabled={!client} sendLabel={t('ログ (GET)', 'Logs (GET)')} onResponse={dns.finish} />
        {dns.last && <ResultSummary entry={dns.last.entry} expectOk />}
        <p className="text-xs text-slate-600">
          {t(
            '短い名前 web は search の demo.svc.cluster.local を足して引かれます。DNS の答えは Service の ClusterIP で、Pod の IP ではありません。どの Pod に届くかはノード側で EndpointSlice から決まります。',
            'The short name web is resolved by appending demo.svc.cluster.local from search. DNS answers with the Service’s ClusterIP, not a Pod IP; which Pod gets it is decided on the node from the EndpointSlice.',
          )}
        </p>
        {client && (
          <Button small variant="danger" onClick={() => void del(t('Pod client を削除', 'Delete Pod client'), kpath(RES.pods, 'client'))}>
            {t('Pod client を削除', 'Delete Pod client')}
          </Button>
        )}
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-72 py-1 pr-2">{t('エラー', 'Error')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">409 AlreadyExists</td>
                <td className="py-1.5 pr-2">{t('同じ名前の Service がある', 'A Service with that name exists')}</td>
                <td className="py-1.5">{t('PATCH で変えるか、消してから作る', 'PATCH it, or delete then create')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">503 no endpoints available for service &quot;…&quot;</td>
                <td className="py-1.5 pr-2">{t('セレクタに合う Ready な Pod が無い / Service が無い / ポート名が違う (どれも同じ文)', 'No Ready Pod matches the selector / no such Service / wrong port name (all the same text)')}</td>
                <td className="py-1.5">{t('EndpointSlice の endpoints を見る。null ならセレクタと Pod のラベルを比べる', 'Check the EndpointSlice’s endpoints. If null, compare the selector with Pod labels')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono break-all">(52) Empty reply from server / socket hang up</td>
                <td className="py-1.5 pr-2">{t('NodePort の先にエンドポイントが無い', 'No endpoints behind the NodePort')}</td>
                <td className="py-1.5">{t('同上。Pod の数と Ready を確かめる', 'Same as above. Check Pod count and readiness')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'Do the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo get endpointslices -l kubernetes.io/service-name=web -o wide</code>
          </li>
          <li>
            <code>kubectl get --raw /api/v1/namespaces/demo/services/web:http/proxy/api</code>
          </li>
          <li>
            <code>kubectl -n demo run client --image=busybox:1.37 --restart=Never -- nslookup web</code> → <code>kubectl -n demo logs client</code>
          </li>
          <li>
            <code>kubectl -n demo describe svc web</code> — {t('Endpoints 行は EndpointSlice から読んだもの', 'the Endpoints line is read from EndpointSlices')}
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/labels/selectors">{t('ラベルセレクタで絞り込む', 'Querying with label selectors')}</Link>
          </li>
          <li>
            <Link to="/labels/ownership">{t('所有と養子縁組', 'Ownership and adoption')}</Link> — {t('EndpointSlice の ownerReferences も同じしくみ', 'EndpointSlice ownerReferences work the same way')}
          </li>
          <li>
            <Link to="/workloads/probes">{t('プローブ', 'Probes')}</Link> — {t('Ready でない Pod は転送先から外れる', 'Pods that are not Ready stop receiving traffic')}
          </li>
          <li>
            <Link to="/labels/map">{t('関係マップ', 'Relation map')}</Link>
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
