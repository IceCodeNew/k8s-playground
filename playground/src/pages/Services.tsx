import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Note, Page, Points, PresetPicker, Related, Section, Select, Step, inputBase } from '../components/ui';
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
    title: { ja: 'Deployment web-canary を作る', en: 'Create Deployment web-canary', 'zh-CN': '创建 Deployment web-canary' },
    explain: {
      ja: '201。Pod のラベルは app=web,track=canary,version=v2。Service web の selector app=web にも合うので、endpointslice-controller が web の EndpointSlice にこの Pod を足す',
      en: '201. Its Pod is labeled app=web,track=canary,version=v2. That also matches Service web’s selector app=web, so endpointslice-controller adds this Pod to web’s EndpointSlice',
      'zh-CN': '201。Pod 带有 app=web,track=canary,version=v2 标签，也匹配 Service web 的选择算符 app=web，因此 endpointslice-controller 会将它加入 web 的 EndpointSlice。',
    },
    manifest: CANARY,
    path: kpath(RES.deployments),
  },
  {
    id: 'svc',
    title: { ja: 'Service web-canary を作る', en: 'Create Service web-canary', 'zh-CN': '创建 Service web-canary' },
    explain: {
      ja: '201。selector app=web,track=canary (ClusterIP)。canary の Pod は Service web と web-canary の両方から選ばれる',
      en: '201. Selector app=web,track=canary (ClusterIP). The canary Pod is now selected by both Service web and web-canary',
      'zh-CN': '201。选择算符为 app=web,track=canary（ClusterIP）。现在 Service web 和 Service web-canary 都会选中这个金丝雀 Pod。',
    },
    manifest: CANARY_SVC,
    path: kpath(RES.services),
  },
];
const M2M_PICKER = M2M.map((p) => ({ id: p.id, ok: true, title: p.title }));

/** Step 5: 失敗の実験 (メッセージは実測) */
const FAILS: Array<{ id: string; ok: boolean; title: Text; explain: Text; spec: () => RequestSpec }> = [
  {
    id: 'typo',
    ok: true,
    title: { ja: 'selector を打ち間違えた Service typo を作る', en: 'Create Service typo with a misspelled selector', 'zh-CN': '创建选择算符有拼写错误的 Service typo' },
    explain: {
      ja: '201 で保存される。selector app=wbe に合う Pod が無いことは誰もエラーにしない。EndpointSlice typo-xxxxx はできるが endpoints は null',
      en: '201, stored. Nobody treats “no Pod matches app=wbe” as an error. EndpointSlice typo-xxxxx is created but its endpoints are null',
      'zh-CN': '201，已保存。没有 Pod 匹配 app=wbe 并不构成错误。控制器会创建 EndpointSlice typo-xxxxx，其 endpoints 为 null。',
    },
    spec: () => kubeSpec({ label: t('Create Service typo', 'Create Service typo', '创建 Service typo'), method: 'POST', path: kpath(RES.services), params: FM, body: TYPO_SVC() }),
  },
  {
    id: 'proxy-typo',
    ok: false,
    title: { ja: 'typo にプロキシで送る', en: 'Proxy to typo', 'zh-CN': '通过代理访问 typo' },
    explain: { ja: '503 ServiceUnavailable "no endpoints available for service \\"typo\\""', en: '503 ServiceUnavailable "no endpoints available for service \\"typo\\""', 'zh-CN': '503 ServiceUnavailable "no endpoints available for service \\"typo\\""' },
    spec: () => ({ ...kubeSpec({ label: 'GET services/typo:http/proxy/api', path: '/' }), url: serviceProxyUrl('typo', 'http', 'api') }),
  },
  {
    id: 'nosuch',
    ok: false,
    title: { ja: '存在しない Service nosuch', en: 'Non-existent Service nosuch', 'zh-CN': '不存在的 Service nosuch' },
    explain: { ja: '503 "no endpoints available for service \\"nosuch\\""。404 ではなく、typo と同じ 503 になる', en: '503 "no endpoints available for service \\"nosuch\\"". Not 404: the same 503 as typo', 'zh-CN': '503 "no endpoints available for service \\"nosuch\\""。这里返回的状态码与 typo 相同，都是 503。' },
    spec: () => ({ ...kubeSpec({ label: 'GET services/nosuch:http/proxy/api', path: '/' }), url: serviceProxyUrl('nosuch', 'http', 'api') }),
  },
  {
    id: 'badport',
    ok: false,
    title: { ja: 'ポート名を間違える (web:nope)', en: 'Wrong port name (web:nope)', 'zh-CN': '端口名错误（web:nope）' },
    explain: { ja: '503 "no endpoints available for service \\"web\\""。メッセージだけでは原因 (セレクタ / 名前 / ポート) を区別できない', en: '503 "no endpoints available for service \\"web\\"". The message alone cannot tell selector / name / port apart', 'zh-CN': '503 "no endpoints available for service \\"web\\""。单凭这条消息无法确定问题出在选择算符、名称还是端口。' },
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
            ? { ...kubeSpec({ label: t(`#${i + 1} service proxy web:http/api`, `#${i + 1} service proxy web:http/api`, `#${i + 1} 通过 Service 代理访问 web:http/api`), path: '/' }), url: serviceProxyUrl('web', 'http', 'api') }
            : {
                from: 'browser',
                to: 'nodeport',
                label: `#${i + 1} NodePort /api${keepAlive ? t(' (keep-alive)', ' (keep-alive)', '（keep-alive）') : ''}`,
                method: 'GET',
                url: `${config.nodePortUrl}/api`,
                headers: keepAlive ? [] : [{ key: 'Connection', value: 'close', hint: t('毎回新しい TCP 接続にする', 'Use a new TCP connection every time', '每次使用新的 TCP 连接') }],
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
    const key = h.hostname ?? (h.error ? t(`error: ${h.error}`, `error: ${h.error}`, `错误：${h.error}`) : `HTTP ${h.status}`);
    histogram.set(key, (histogram.get(key) ?? 0) + 1);
  }
  const remoteAddrs = [...new Set(hits.map((h) => h.remoteAddr).filter((x): x is string => !!x))];

  return (
    <Page
      title={t('Service と EndpointSlice', 'Services and EndpointSlices', 'Service 和 EndpointSlice')}
      lead={t(
        <>
          <p>
            Service は「app=web のどれかに届けて」という<strong>問い合わせの宣言</strong>で、Pod のリストを持っていません。endpointslice-controller がセレクタを評価し続け、その答え (Pod の IP) を EndpointSlice に書きます。転送する側 (API サーバーのプロキシ、ノードの NodePort) はその EndpointSlice を読むだけです。
          </p>
          <p>このページでは次を確かめます。</p>
          <ul>
            <li>Service を作って EndpointSlice を読む</li>
            <li>実際に通信する</li>
            <li>セレクタを変えたときに通信先がどう変わるか (多対多)</li>
          </ul>
        </>,
        <>
          <p>
            A Service is a <strong>declared query</strong> — “deliver to any Pod labeled app=web” — and holds no list of Pods. endpointslice-controller keeps evaluating the selector and writes the answer (Pod IPs) into EndpointSlices. Whoever forwards traffic (the API server proxy, the node’s NodePort) only reads those EndpointSlices.
          </p>
          <p>On this page you:</p>
          <ul>
            <li>create a Service and read its EndpointSlice</li>
            <li>send real traffic</li>
            <li>see how the targets change when selectors overlap (many-to-many)</li>
          </ul>
        </>,
        <>
          <p>
            Service 用<strong>声明式查询</strong>指定流量目标，例如“将流量发给带 app=web 标签的任意 Pod”，自身不保存 Pod 列表。endpointslice-controller 持续计算选择算符，将匹配的 Pod IP 地址写入 EndpointSlice。API 服务器代理和节点上的 NodePort 都根据 EndpointSlice 转发流量。
          </p>
          <p>按顺序完成以下操作。</p>
          <ul>
            <li>创建 Service 并读取它的 EndpointSlice</li>
            <li>发送实际流量</li>
            <li>观察选择算符重叠时目标如何变化（多对多）</li>
          </ul>
        </>,
      )}
    >
      <RequireWeb why={t('Service が選ぶ相手として Deployment web (app=web の Pod × 3) が要ります。', 'The Service needs Deployment web (3 Pods labeled app=web) to select.', 'Service 需要 Deployment web 提供 3 个带 app=web 标签的 Pod。')} />

      <Step n={1} title={t('Service web を作る', 'Create Service web', '创建 Service web')} done={!!svcWeb}>
        <Expectation ok={!svcWeb}>
          {svcWeb
            ? t('Service web はもうある → 409 AlreadyExists (それも 1 つの実験)。Service も他のオブジェクトと同じく、POST は作成だけ', 'Service web already exists → 409 AlreadyExists (also an experiment). Like any object, POST only creates', 'Service web 已存在。再次发送会返回 409 AlreadyExists，也可以用来验证。POST 和处理其他对象一样，只用于创建。')
            : t('201。clusterIP 10.43.x.x が割り当てられ、ipFamilies [IPv4]。NodePort 30080、port 80 → targetPort http (コンテナのポート名)', '201. A clusterIP 10.43.x.x is assigned, ipFamilies [IPv4]. NodePort 30080, port 80 → targetPort http (the container port name)', '201。服务器分配 clusterIP 10.43.x.x，ipFamilies 为 [IPv4]。NodePort 为 30080，port 80 转发到 targetPort http（容器端口名）。')}
        </Expectation>
        <HttpExchange spec={kubeSpec({ label: t('Service web を作成', 'Create Service web', '创建 Service web'), method: 'POST', path: kpath(RES.services), params: FM, body: webService() })} runId={create.runId} sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')} onResponse={create.finish} />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={!svcWeb || (create.last.entry.response?.status ?? 0) < 300} />}
        {create.entries.length > 0 && <SequenceDiagram entries={create.entries} />}
      </Step>

      <Step n={2} title={t('EndpointSlice を読む: セレクタの「答え」', 'Read the EndpointSlice: the selector’s “answer”', '读取 EndpointSlice 查看选择结果')} done={!!sliceItems?.length}>
        <Expectation ok>
          {t(
            '200。EndpointSlice web-xxxxx のラベルは endpointslice.kubernetes.io/managed-by=endpointslice-controller.k8s.io と kubernetes.io/service-name=web、ownerReferences は Service web。ports は [{name: http, port: 8080}] (targetPort の名前がコンテナのポート番号に解決される)',
            '200. EndpointSlice web-xxxxx is labeled endpointslice.kubernetes.io/managed-by=endpointslice-controller.k8s.io and kubernetes.io/service-name=web, its ownerReferences point to Service web, and ports are [{name: http, port: 8080}] (the targetPort name resolved to the container port)',
            '200。EndpointSlice web-xxxxx 带有 endpointslice.kubernetes.io/managed-by=endpointslice-controller.k8s.io 和 kubernetes.io/service-name=web 标签。ownerReferences 指向 Service web，ports 为 [{name: http, port: 8080}]，因为 targetPort 中的名称解析为容器端口。',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('web の EndpointSlice を LIST', 'LIST web’s EndpointSlices', '列出 web 的 EndpointSlice'),
            path: kpath(RES.endpointslices),
            params: [{ key: 'labelSelector', value: 'kubernetes.io/service-name=web', hint: t('Service と EndpointSlice の結び付きもラベル', 'The Service ↔ EndpointSlice link is a label too', 'Service 和 EndpointSlice 也通过标签关联') }],
          })}
          runId={slices.runId}
          sendLabel={t('LIST (GET)', 'LIST (GET)', '列出（GET）')}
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
                  {t('owner: ', 'owner: ', '所有者：')}{o.kind}/{o.name}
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
                    <th className="py-1 pr-2">{t('Pod (targetRef)', 'Pod (targetRef)', 'Pod（targetRef）')}</th>
                    <th className="py-1 pr-2">IP</th>
                    <th className="py-1 pr-2">{t('node', 'node', '节点')}</th>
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
        <Note>
          {t(
            'Pod が Ready でなくなると、その endpoint は ready:false / serving:false になり、転送先から外れます (Pod は消えずに残る)。',
            'When a Pod stops being Ready its endpoint becomes ready:false / serving:false and is no longer a target (the Pod itself stays).',
            'Pod 不再 Ready 时，对应端点变为 ready:false / serving:false，不再接收流量。Pod 本身仍然存在。',
          )}{' '}
          <Link to="/workloads/probes">{t('プローブ', 'Probes', '探针')}</Link>
        </Note>
      </Step>

      <Step n={3} title={t('通信する: どの Pod に届くか', 'Send traffic: which Pod answers', '发送流量，查看由哪个 Pod 响应')} done={hits.length > 0}>
        <Expectation ok>
          {t(
            'whoami の /api は自分の Pod 名を hostname で返す。API サーバーのプロキシはリクエストごとに ready な endpoint を選び直す (playground → API サーバーの接続を使い回していても散らばる)。NodePort は kube-proxy が「接続ごと」に振り分けるので、毎回新しい接続 (Connection: close) なら散らばり、同じ接続を使い回す (keep-alive) と 8 回とも同じ Pod になる (どちらも実測)。Pod から見た remoteAddr は 10.42.0.0:<port> (ノードでの SNAT)',
            'whoami’s /api returns its Pod name as hostname. The API server proxy picks a ready endpoint per request (it spreads even though the playground reuses its connection to the API server). Behind the NodePort, kube-proxy balances per connection: with a new connection each time (Connection: close) the answers spread, and when one connection is reused (keep-alive) all 8 land on the same Pod (both measured). The Pod sees remoteAddr 10.42.0.0:<port> (SNAT on the node)',
            'whoami 的 /api 将 Pod 名称作为 hostname 返回。API 服务器的代理为每个请求选择一个就绪端点，即使本实验复用到 API 服务器的连接，流量也会分散。NodePort 由 kube-proxy 按连接做负载均衡。实测每次建立新连接（Connection: close）时，响应来自不同的 Pod。复用一条连接（keep-alive）时，8 个请求都到达同一个 Pod。由于节点执行了 SNAT，Pod 看到的 remoteAddr 为 10.42.0.0:<port>。',
          )}
        </Expectation>
        <div className="flex flex-wrap items-end gap-2">
          <Field label={t('回数', 'Count', '请求次数')}>
            <input type="number" min={6} max={12} className={`${inputBase} w-20`} value={count} onChange={(e) => setCount(Math.min(12, Math.max(6, Number(e.target.value))))} />
          </Field>
          <Button disabled={busy || !svcWeb} onClick={() => void blast('proxy')}>
            {t('API サーバーのプロキシ経由', 'Via API server proxy', '经 API 服务器代理发送')}
          </Button>
          <Button variant="secondary" disabled={busy || !svcWeb} onClick={() => void blast('nodeport')}>
            {t(`NodePort (${config.nodePortUrl}) 経由`, `Via NodePort (${config.nodePortUrl})`, `经 NodePort 发送（${config.nodePortUrl}）`)}
          </Button>
          <label className="flex items-center gap-1.5 pb-1.5 text-xs text-slate-700">
            <input type="checkbox" checked={keepAlive} onChange={(e) => setKeepAlive(e.target.checked)} />
            {t('NodePort で同じ TCP 接続を使い回す (keep-alive)', 'Reuse one TCP connection for the NodePort (keep-alive)', '为 NodePort 复用一条 TCP 连接（keep-alive）')}
          </label>
        </div>
        {hits.length > 0 && (
          <Card>
            <h3 className="mb-2 text-sm font-semibold">
              {t('届いた Pod', 'Pods that answered', '作出响应的 Pod')}{t(' (', ' (', '（')}{hits[0].via === 'proxy' ? t('service proxy', 'service proxy', 'Service 代理') : 'NodePort'}{t(', ', ', ', '，')}{hits.length}/{count}{t(')', ')', '）')}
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
        <p className="text-sm text-slate-600">{t('1 回分を中身を見ながら送る (ヘッダーを書き換えてもよい):', 'Send one request with its contents visible (edit headers if you like):', '发送一个可查看内容的请求，可按需编辑请求头。')}</p>
        <HttpExchange spec={{ ...kubeSpec({ label: t('service proxy で /api', '/api via service proxy', '通过 Service 代理请求 /api'), path: '/' }), url: serviceProxyUrl('web', 'http', 'api') }} runId={one.runId} disabled={!svcWeb} onResponse={one.finish} />
        {one.last && <ResultSummary entry={one.last.entry} expectOk />}
        <Points
          items={[
            t('プロキシ経由で Pod に届くヘッダー: X-Forwarded-For 172.19.0.1、X-Forwarded-Uri …/services/web:http/proxy/api、User-Agent はそのまま', 'Headers the Pod sees via the proxy: X-Forwarded-For 172.19.0.1, X-Forwarded-Uri …/services/web:http/proxy/api, User-Agent passed through', 'Pod 经代理看到的请求头：X-Forwarded-For 172.19.0.1，X-Forwarded-Uri …/services/web:http/proxy/api，User-Agent 原样传递'),
            t('Authorization ヘッダーは Pod に転送されない (API サーバーが自分の認証に使って止める)', 'The Authorization header is NOT forwarded to the Pod (the API server consumes it for its own auth)', 'API 服务器用 Authorization 请求头做身份验证，不会将它转发给 Pod。'),
            t('ポート番号でも指定できる: services/web:80/proxy/api', 'A port number works too: services/web:80/proxy/api', '也可使用端口号：services/web:80/proxy/api'),
          ]}
        />
      </Step>

      <Step n={4} title={t('多対多: セレクタが重なる', 'Many-to-many: overlapping selectors', '多对多：选择算符重叠')} done={!!canary && !!canarySvc}>
        <PresetPicker presets={M2M_PICKER} value={m2mId} onChange={setM2mId} />
        <Expectation ok>{tr(m2mPreset.explain)}</Expectation>
        <HttpExchange spec={kubeSpec({ label: tr(m2mPreset.title), method: 'POST', path: m2mPreset.path, params: FM, body: m2mPreset.manifest() })} runId={m2m.runId} sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')} onResponse={m2m.finish} />
        {m2m.last && <ResultSummary entry={m2m.last.entry} expectOk />}
        <Field label={t('ハイライトする Service のセレクタ', 'Highlight by this Service’s selector', '按此 Service 的选择算符高亮')} hint={pickedSel ? <code>{Object.entries(pickedSel).map(([k, v]) => `${k}=${String(v)}`).join(',')}</code> : undefined}>
          <Select value={pickedSvc?.metadata.name ?? ''} onChange={setSvcPick} options={services.map((s) => ({ value: s.metadata.name, label: s.metadata.name }))} />
        </Field>
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'web'} highlight={pickedSel ? (p) => matchesSelector(p.metadata.labels, pickedSel) : undefined} title={t('app=web の Pod (ハイライト = 選んだ Service が選ぶ Pod)', 'Pods with app=web (highlight = selected by the chosen Service)', 'app=web 的 Pod（高亮项由所选 Service 选中）')} />
        {m2m.last && <ChangeFeed since={m2m.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod', 'EndpointSlice', 'Service']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送后通过监视看到的变更')} />}
        <p className="text-sm text-slate-600">
          {t(
            'web-canary を作ったあとで Step 3 の通信をもう一度送ると、hostname に web-canary-… も混ざります (v1 と v2 の両方が答える)。Service web-canary の EndpointSlice には canary の Pod だけが入ります。どちらの Service も、相手の存在を知りません。',
            'After creating web-canary, resend the Step 3 traffic: web-canary-… shows up among the hostnames (both v1 and v2 answer). Service web-canary’s EndpointSlice holds only the canary Pod. Neither Service knows the other exists.',
            '创建 web-canary 后，再次发送第 3 步的流量。hostname 中会出现 web-canary-…，说明 v1 和 v2 都会响应。Service web-canary 的 EndpointSlice 只包含金丝雀 Pod。两个 Service 独立选择各自的目标。',
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          {canary && (
            <Button small variant="danger" onClick={() => void del(t('Deployment web-canary を削除', 'Delete Deployment web-canary', '删除 Deployment web-canary'), kpath(RES.deployments, 'web-canary'))}>
              {t('Deployment web-canary を削除', 'Delete Deployment web-canary', '删除 Deployment web-canary')}
            </Button>
          )}
          {canarySvc && (
            <Button small variant="danger" onClick={() => void del(t('Service web-canary を削除', 'Delete Service web-canary', '删除 Service web-canary'), kpath(RES.services, 'web-canary'))}>
              {t('Service web-canary を削除', 'Delete Service web-canary', '删除 Service web-canary')}
            </Button>
          )}
        </div>
      </Step>

      <Step n={5} title={t('失敗: 選ばれない Service', 'Failures: a Service that selects nothing', '失败场景：Service 未选中任何 Pod')} done={!!fail.last}>
        <PresetPicker presets={FAILS} value={failId} onChange={setFailId} />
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
        <Callout kind="warn" title={t('NodePort でエンドポイントが無いとき', 'NodePort with no endpoints', '没有端点的 NodePort')}>
          {t(
            <>
              Service web のエンドポイントが無い状態 (例: web を 0 レプリカにした) で NodePort に送ると、ホストの curl では <code>(52) Empty reply from server</code>、playground の中継経由ではトレースのエントリに <code>socket hang up</code> が残ります (HTTP ステータスなし)。API サーバーのプロキシなら 503 <code>no endpoints available for service &quot;web&quot;</code> です。
            </>,
            <>
              With no endpoints behind Service web (e.g. web scaled to 0), the NodePort gives <code>(52) Empty reply from server</code> from curl on the host, and through the playground relay the trace entry shows <code>socket hang up</code> (no HTTP status). The API server proxy returns 503 <code>no endpoints available for service &quot;web&quot;</code>.
            </>,
            <>
              如果 Service web 没有端点，例如 web 缩容到 0，在宿主机上用 curl 请求 NodePort 会得到 <code>(52) Empty reply from server</code>。请求经本实验中转时，跟踪记录显示 <code>socket hang up</code>，没有 HTTP 状态码。API 服务器代理则返回 503 <code>no endpoints available for service &quot;web&quot;</code>。
            </>,
          )}
        </Callout>
        {typo && (
          <Button small variant="danger" onClick={() => void del(t('Service typo を削除', 'Delete Service typo', '删除 Service typo'), kpath(RES.services, 'typo'))}>
            {t('Service typo を削除', 'Delete Service typo', '删除 Service typo')}
          </Button>
        )}
      </Step>

      <Step n={6} title={t('クラスタの中から: DNS で Service を引く', 'From inside: resolve the Service by DNS', '在集群内通过 DNS 解析 Service')} done={!!client}>
        <Expectation ok>
          {t(
            '201。busybox:1.37 の Pod client が nslookup と wget を実行して終わる (restartPolicy Never)。ログには Server 10.43.0.10 (CoreDNS)、Address = Service web の ClusterIP、resolv.conf の search demo.svc.cluster.local svc.cluster.local cluster.local と options ndots:5 が出る',
            '201. The busybox:1.37 Pod client runs nslookup and wget then exits (restartPolicy Never). Its log shows Server 10.43.0.10 (CoreDNS), Address = Service web’s ClusterIP, and resolv.conf with search demo.svc.cluster.local svc.cluster.local cluster.local and options ndots:5',
            '201。使用 busybox:1.37 镜像的 Pod client 运行 nslookup 和 wget 后退出（restartPolicy 为 Never）。日志显示 Server 10.43.0.10（CoreDNS），Address 为 Service web 的 ClusterIP，resolv.conf 包含 search demo.svc.cluster.local svc.cluster.local cluster.local 和 options ndots:5。',
          )}
        </Expectation>
        <HttpExchange spec={kubeSpec({ label: t('Pod client を作成', 'Create Pod client', '创建 Pod client'), method: 'POST', path: kpath(RES.pods), params: FM, body: clientPod() })} runId={dns.runId} sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')} onResponse={dns.finish} />
        {client && <Badge color={client.status?.phase === 'Succeeded' ? 'green' : 'amber'}>client: {client.status?.phase ?? 'Pending'}</Badge>}
        <HttpExchange spec={kubeSpec({ label: t('Pod client のログ', 'Logs of Pod client', 'Pod client 的日志'), path: kpath(RES.pods, 'client', 'log') })} runId={dns.runId} disabled={!client} sendLabel={t('ログ (GET)', 'Logs (GET)', '读取日志（GET）')} onResponse={dns.finish} />
        {dns.last && <ResultSummary entry={dns.last.entry} expectOk />}
        <Note>
          {t(
            '短い名前 web は search の demo.svc.cluster.local を足して引かれます。DNS の答えは Service の ClusterIP で、Pod の IP ではありません。どの Pod に届くかはノード側で EndpointSlice から決まります。',
            'The short name web is resolved by appending demo.svc.cluster.local from search. DNS answers with the Service’s ClusterIP, not a Pod IP; which Pod gets it is decided on the node from the EndpointSlice.',
            '解析短名称 web 时，DNS 解析器会追加 search 列表中的 demo.svc.cluster.local。DNS 返回 Service 的 ClusterIP，节点根据 EndpointSlice 决定将流量发给哪个 Pod。',
          )}
        </Note>
        {client && (
          <Button small variant="danger" onClick={() => void del(t('Pod client を削除', 'Delete Pod client', '删除 Pod client'), kpath(RES.pods, 'client'))}>
            {t('Pod client を削除', 'Delete Pod client', '删除 Pod client')}
          </Button>
        )}
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-72 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '处理方法')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">409 AlreadyExists</td>
                <td className="py-1.5 pr-2">{t('同じ名前の Service がある', 'A Service with that name exists', '同名 Service 已存在')}</td>
                <td className="py-1.5">{t('PATCH で変えるか、消してから作る', 'PATCH it, or delete then create', '发送 PATCH 修改，或先删除再创建')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">503 no endpoints available for service &quot;…&quot;</td>
                <td className="py-1.5 pr-2">{t('セレクタに合う Ready な Pod が無い / Service が無い / ポート名が違う (どれも同じ文)', 'No Ready Pod matches the selector / no such Service / wrong port name (all the same text)', '没有就绪 Pod 匹配选择算符、Service 不存在或端口名错误（消息相同）')}</td>
                <td className="py-1.5">{t('EndpointSlice の endpoints を見る。null ならセレクタと Pod のラベルを比べる', 'Check the EndpointSlice’s endpoints. If null, compare the selector with Pod labels', '检查 EndpointSlice 的 endpoints。如果为 null，对照选择算符和 Pod 标签。')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono break-all">(52) Empty reply from server / socket hang up</td>
                <td className="py-1.5 pr-2">{t('NodePort の先にエンドポイントが無い', 'No endpoints behind the NodePort', 'NodePort 没有可用的端点')}</td>
                <td className="py-1.5">{t('同上。Pod の数と Ready を確かめる', 'Same as above. Check Pod count and readiness', '参照上一项，并检查 Pod 的数量及就绪状态。')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'Do the same with kubectl', '用 kubectl 执行相同操作')}>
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
            <code>kubectl -n demo describe svc web</code> — {t('Endpoints 行は EndpointSlice から読んだもの', 'the Endpoints line is read from EndpointSlices', 'Endpoints 一行的内容来自 EndpointSlice')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/labels/selectors', label: t('ラベルセレクタで絞り込む', 'Querying with label selectors', '用标签选择算符查询') },
          { to: '/labels/ownership', label: t('所有と養子縁組', 'Ownership and adoption', '所有权与收养'), why: t('EndpointSlice の ownerReferences も同じしくみ', 'EndpointSlice ownerReferences work the same way', 'EndpointSlice 的 ownerReferences 也使用同样的机制') },
          { to: '/workloads/probes', label: t('プローブ', 'Probes', '探针'), why: t('Ready でない Pod は転送先から外れる', 'Pods that are not Ready stop receiving traffic', '未就绪的 Pod 会停止接收流量') },
          { to: '/labels/map', label: t('関係マップ', 'Relation map', '关系图') },
        ]}
      />
    </Page>
  );
}
