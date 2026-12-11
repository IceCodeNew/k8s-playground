import { useState } from 'react';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { Badge, Button, Callout, Card, Expectation, Field, FieldList, Note, Page, Points, PresetPicker, Related, Section, Select, Step, inputBase, inputClass } from '../components/ui';
import { listOf, useCluster } from '../lib/cluster';
import { responseJson } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { ACCEPT_TABLE, kpath, kubeSpec, RES, type Identity } from '../lib/kube';
import type { TraceEntry } from '../lib/trace';
import { useRun } from '../lib/trace';

const ACCEPT_DISCOVERY = 'application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList';
const KUBECTL_ACCEPT = 'application/json;as=Table;v=v1;g=meta.k8s.io,application/json;as=Table;v=v1beta1;g=meta.k8s.io,application/json';

// ---- aggregated discovery の形 (使う部分だけ) ----
type DiscoveryResource = { resource: string; scope?: string; verbs?: string[]; responseKind?: { group?: string; version?: string; kind?: string } };
type DiscoveryList = { items?: Array<{ metadata?: { name?: string }; versions?: Array<{ version: string; resources?: DiscoveryResource[] }> }> };
type KindRow = { group: string; version: string; resource: string; kind: string; namespaced: boolean; verbs: string[] };

function kindRows(list: DiscoveryList | undefined): KindRow[] {
  const rows: KindRow[] = [];
  for (const g of list?.items ?? []) {
    const v = g.versions?.[0];
    if (!v) continue;
    for (const r of v.resources ?? []) {
      rows.push({ group: g.metadata?.name ?? '', version: v.version, resource: r.resource, kind: r.responseKind?.kind ?? '', namespaced: r.scope === 'Namespaced', verbs: r.verbs ?? [] });
    }
  }
  return rows;
}

// ---- Step 2: いろいろな種類を GET する ----
type Sample = { id: string; title: Text; path: () => string | null };
const TOP_KEYS = ['apiVersion', 'kind', 'metadata', 'spec', 'status', 'data'] as const;

// ---- Step 3: パスの組み立て ----
type PathForm = { group: string; version: string; namespaced: boolean; namespace: string; resource: string; name: string; sub: string };

// ---- Step 5: 失敗の実験 ----
type Preset = { id: string; ok: boolean; title: Text; explain: Text; path: string; identity?: Identity };
const PRESETS: Preset[] = [
  {
    id: 'ok',
    ok: true,
    title: { ja: '存在する Node を GET', en: 'GET an existing Node', 'zh-CN': '用 GET 读取已有的 Node' },
    explain: { ja: '200。Node worker-1 がそのまま JSON で返る', en: '200. Node worker-1 comes back as JSON', 'zh-CN': '200。以 JSON 返回 Node worker-1。' },
    path: kpath(RES.nodes, 'worker-1'),
  },
  {
    id: 'missing',
    ok: false,
    title: { ja: '無い Pod', en: 'A missing Pod', 'zh-CN': '不存在的 Pod' },
    explain: {
      ja: '404 NotFound "pods \\"nope\\" not found"。details に {name: "nope", kind: "pods"} が入る。パスは正しいが、その名前のオブジェクトが無い',
      en: '404 NotFound "pods \\"nope\\" not found". details holds {name: "nope", kind: "pods"}. The path is valid, but no object has that name',
      'zh-CN': '404 NotFound "pods \\"nope\\" not found"。details 中包含 {name: "nope", kind: "pods"}。路径有效，但没有该名称的对象。',
    },
    path: kpath(RES.pods, 'nope'),
  },
  {
    id: 'podz',
    ok: false,
    title: { ja: '無いリソース (podz)', en: 'Unknown resource (podz)', 'zh-CN': '未知资源（podz）' },
    explain: {
      ja: '404 Status "the server could not find the requested resource"。グループ・バージョンは知っているが、その中に podz というリソースが無い',
      en: '404 Status "the server could not find the requested resource". The group/version is known, but it has no resource called podz',
      'zh-CN': '404 Status "the server could not find the requested resource"。API 组及版本有效，但其中没有名为 podz 的资源。',
    },
    path: '/api/v1/namespaces/demo/podz',
  },
  {
    id: 'v9',
    ok: false,
    title: { ja: '無いバージョン (apps/v9)', en: 'Unknown version (apps/v9)', 'zh-CN': '未知版本（apps/v9）' },
    explain: { ja: '404 Status "the server could not find the requested resource"。apps グループに v9 は無い', en: '404 Status "the server could not find the requested resource". The apps group has no v9', 'zh-CN': '404 Status "the server could not find the requested resource"。apps 组没有 v9 版本。' },
    path: '/apis/apps/v9/namespaces/demo/deployments',
  },
  {
    id: 'group',
    ok: false,
    title: { ja: '無いグループ (example.org)', en: 'Unknown group (example.org)', 'zh-CN': '未知 API 组（example.org）' },
    explain: {
      ja: '404 で、ボディは Status ではなくプレーンテキストの "404 page not found"。グループごと知らないので、API のルーティングにすら乗らない',
      en: '404 with a plain-text body "404 page not found", not a Status. The whole group is unknown, so the request never reaches the API routing',
      'zh-CN': '返回 404，响应正文为纯文本 "404 page not found"，格式不是 Status。API 组未注册，请求未进入 API 路由。',
    },
    path: '/apis/example.org/v1/namespaces/demo/things',
  },
  {
    id: 'notoken',
    ok: false,
    title: { ja: 'トークンなし (/version)', en: 'No token (/version)', 'zh-CN': '缺少令牌（/version）' },
    explain: {
      ja: '401 "Unauthorized"。k3s は匿名アクセスを切っているので /version でさえ 401。間違ったトークンでも同じ 401',
      en: '401 "Unauthorized". k3s turns anonymous access off, so even /version returns 401. A wrong token gives the same 401',
      'zh-CN': '401 "Unauthorized"。k3s 禁用了匿名访问，因此 /version 也会返回 401。令牌错误时同样返回 401。',
    },
    path: '/version',
    identity: 'none',
  },
];

/** エラー表の「対処」欄 */
function fixMeta(fix: string) {
  return (
    <>
      {t('対処', 'Fix', '处理方法')}{t(': ', ': ', '：')}{fix}
    </>
  );
}

export function Resources() {
  const cluster = useCluster();

  // Step 1
  const disc = useRun();
  const [groups, setGroups] = useState<string[]>([]);
  const [apisKinds, setApisKinds] = useState<KindRow[] | null>(null);
  const [coreKinds, setCoreKinds] = useState<KindRow[] | null>(null);
  const [filter, setFilter] = useState('');

  // Step 2
  const shape = useRun();
  const pods = listOf(cluster, 'Pod');
  const events = listOf(cluster, 'Event');
  const samples: Sample[] = [
    { id: 'node', title: { ja: 'Node worker-1', en: 'Node worker-1', 'zh-CN': 'Node worker-1' }, path: () => kpath(RES.nodes, 'worker-1') },
    { id: 'pod', title: { ja: `Pod ${pods[0]?.metadata.name ?? '(なし)'}`, en: `Pod ${pods[0]?.metadata.name ?? '(none)'}`, 'zh-CN': `Pod ${pods[0]?.metadata.name ?? '（无）'}` }, path: () => (pods[0] ? kpath(RES.pods, pods[0].metadata.name) : null) },
    { id: 'svc', title: { ja: 'Service web', en: 'Service web', 'zh-CN': 'Service web' }, path: () => kpath(RES.services, 'web') },
    { id: 'cm', title: { ja: 'ConfigMap kube-root-ca.crt', en: 'ConfigMap kube-root-ca.crt', 'zh-CN': 'ConfigMap kube-root-ca.crt' }, path: () => kpath(RES.configmaps, 'kube-root-ca.crt') },
    { id: 'lease', title: { ja: 'Lease worker-1 (kube-node-lease)', en: 'Lease worker-1 (kube-node-lease)', 'zh-CN': 'Lease worker-1（kube-node-lease）' }, path: () => kpath(RES.leases, 'worker-1', undefined, 'kube-node-lease') },
    {
      id: 'event',
      title: { ja: `Event ${events[0]?.metadata.name ?? '(なし)'}`, en: `Event ${events[0]?.metadata.name ?? '(none)'}`, 'zh-CN': `Event ${events[0]?.metadata.name ?? '（无）'}` },
      path: () => (events[0] ? kpath(RES.events, events[0].metadata.name, undefined, events[0].metadata.namespace ?? 'default') : null),
    },
  ];
  const [sampleId, setSampleId] = useState('node');
  const sample = samples.find((s) => s.id === sampleId) ?? samples[0];
  const samplePath = sample.path();
  const [shapes, setShapes] = useState<Record<string, { kind: string; name: string; keys: string[] }>>({});

  // Step 3
  const [form, setForm] = useState<PathForm>({ group: 'apps', version: 'v1', namespaced: true, namespace: 'demo', resource: 'deployments', name: 'web', sub: '' });
  const builtPath = `${form.group ? `/apis/${form.group}/${form.version}` : `/api/${form.version}`}${form.namespaced ? `/namespaces/${form.namespace}` : ''}/${form.resource}${form.name ? `/${form.name}` : ''}${form.name && form.sub ? `/${form.sub}` : ''}`;
  const pathRun = useRun();

  // Step 4
  const table = useRun();
  const [tableRes, setTableRes] = useState<'pods' | 'nodes'>('nodes');
  const tableJson = responseJson<{ kind?: string; columnDefinitions?: Array<{ name: string; priority?: number }>; rows?: Array<{ cells: unknown[] }> }>(table.last?.entry);

  // Step 5
  const fail = useRun();
  const [presetId, setPresetId] = useState('missing');
  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
  const [sentOk, setSentOk] = useState(true);

  const allKinds = [...(coreKinds ?? []), ...(apisKinds ?? [])];
  const q = filter.trim().toLowerCase();
  const shown = q ? allKinds.filter((k) => `${k.group} ${k.resource} ${k.kind} ${k.verbs.join(' ')}`.toLowerCase().includes(q)) : allKinds;

  const recordShape = (e: TraceEntry) => {
    shape.finish(e);
    const json = responseJson<Record<string, unknown> & { kind?: string; metadata?: { name?: string } }>(e);
    if (!json || json.kind === 'Status' || !json.kind) return;
    setShapes((s) => ({ ...s, [sample.id]: { kind: json.kind ?? '', name: json.metadata?.name ?? '', keys: Object.keys(json) } }));
  };

  return (
    <Page
      title={t('すべては API オブジェクト', 'Everything is an API object', '一切都是 API 对象')}
      lead={t(
        <>
          <p>
            Kubernetes にはリソースの種類がたくさんあります。でも、どれも <strong>同じ形</strong> (apiVersion / kind / metadata / spec / status) をしていて、<strong>同じ REST の規則</strong>で読み書きします。
          </p>
          <p>このページでは、API サーバーに「何を知っているか」を聞き、いろいろな種類のオブジェクトを並べて見比べ、kubectl がただの HTTP クライアントであることを確かめます。</p>
        </>,
        <>
          <p>
            Kubernetes has many resource kinds. Yet they all share <strong>one shape</strong> (apiVersion / kind / metadata / spec / status) and are read and written with <strong>one REST pattern</strong>.
          </p>
          <p>On this page you ask the API server what it knows, put objects of different kinds side by side, and confirm that kubectl is just an HTTP client.</p>
        </>,
        <>
          <p>
            Kubernetes 有多种资源，它们遵循<strong>统一的结构</strong>（apiVersion / kind / metadata / spec / status），并使用<strong>统一的 REST 规则</strong>读写。
          </p>
          <p>向 API 服务器查询它提供的资源，并排比较不同种类的对象，再查看 HTTP 客户端 kubectl 实际发送了哪些请求。</p>
        </>,
      )}
    >
      <Step n={1} title={t('API サーバーに何があるか聞く (discovery)', 'Ask the API server what it has (discovery)', '向 API 服务器查询可用资源（发现）')} done={!!apisKinds && !!coreKinds}>
        <p className="text-sm text-slate-600">
          {t(
            'core グループ (Pod・Service・ConfigMap など) は /api の下、それ以外のグループは /apis/<group> の下にあります。まずはグループの一覧を見ます。',
            'The core group (Pods, Services, ConfigMaps, …) lives under /api; every other group lives under /apis/<group>. First, list the groups.',
            '核心组包含 Pod、Service、ConfigMap 等资源，位于 /api 下。其他组位于 /apis/<group> 下。先查看 API 组列表。',
          )}
        </p>
        <Expectation ok>{t('/api は {versions: ["v1"]}。/apis は 24 グループ (apps・batch・rbac.authorization.k8s.io … k3s 独自の helm.cattle.io・k3s.cattle.io も)', '/api returns {versions: ["v1"]}. /apis lists 24 groups (apps, batch, rbac.authorization.k8s.io … plus k3s’s own helm.cattle.io and k3s.cattle.io)', '/api 返回 {versions: ["v1"]}。/apis 列出 24 个组，包括 apps、batch、rbac.authorization.k8s.io，以及 k3s 特有的 helm.cattle.io 和 k3s.cattle.io。')}</Expectation>
        <div className="space-y-3">
          <HttpExchange spec={kubeSpec({ label: 'GET /api', path: '/api' })} runId={disc.runId} onResponse={disc.finish} />
          <HttpExchange
            spec={kubeSpec({ label: 'GET /apis', path: '/apis' })}
            runId={disc.runId}
            onResponse={(e) => {
              disc.finish(e);
              const json = responseJson<{ groups?: Array<{ name: string }> }>(e);
              if (json?.groups) setGroups(json.groups.map((g) => g.name));
            }}
          />
        </div>
        {groups.length > 0 && (
          <Card>
            <div className="mb-1 text-xs font-semibold">
              {t('グループ', 'Groups', 'API 组')}{t(': ', ': ', '：')}{groups.length}
            </div>
            <div className="flex flex-wrap gap-1">
              {groups.map((g) => (
                <Badge key={g} color={g.endsWith('cattle.io') ? 'amber' : 'indigo'}>
                  {g}
                </Badge>
              ))}
            </div>
          </Card>
        )}

        <h3 className="mt-2 text-sm font-semibold">{t('どの種類 (kind) があるか: aggregated discovery', 'Which kinds exist: aggregated discovery', '通过聚合发现查看可用种类')}</h3>
        <p className="text-sm text-slate-600">
          {t(
            <>
              同じ URL でも <code>Accept</code> を変えると、全グループの全リソース (動詞・スコープ付き) が 1 回で返ります。kubectl はこれをキャッシュして <code>kubectl get deploy</code> の「deploy が何か」を解決します。
            </>,
            <>
              The same URL with a different <code>Accept</code> returns every resource of every group (with verbs and scope) in one go. kubectl caches this to resolve what “deploy” means in <code>kubectl get deploy</code>.
            </>,
            <>
              请求同一个 URL 时，更改 <code>Accept</code> 即可一次获取所有组的资源及其操作动词和作用域。kubectl 缓存这份结果，用来解析 <code>kubectl get deploy</code> 中的“deploy”。
            </>,
          )}
        </p>
        <Expectation ok>{t('/apis で 68 種類、/api で 17 種類、合わせて 85 種類 (CRD を足す前の数)', '68 resource types from /apis and 17 from /api: 85 in total (before adding CRDs)', '添加 CRD 前，/apis 返回 68 种资源，/api 返回 17 种，共 85 种。')}</Expectation>
        <div className="space-y-3">
          <HttpExchange
            spec={kubeSpec({ label: t('aggregated discovery (/api)', 'Aggregated discovery (/api)', '聚合发现（/api）'), path: '/api', accept: ACCEPT_DISCOVERY, headers: [] })}
            runId={disc.runId}
            onResponse={(e) => {
              disc.finish(e);
              setCoreKinds(kindRows(responseJson<DiscoveryList>(e)));
            }}
          />
          <HttpExchange
            spec={kubeSpec({ label: t('aggregated discovery (/apis)', 'Aggregated discovery (/apis)', '聚合发现（/apis）'), path: '/apis', accept: ACCEPT_DISCOVERY })}
            runId={disc.runId}
            onResponse={(e) => {
              disc.finish(e);
              setApisKinds(kindRows(responseJson<DiscoveryList>(e)));
            }}
          />
        </div>
        {allKinds.length > 0 && (
          <Card>
            <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
              <Badge color="indigo">/api: {coreKinds?.length ?? '—'}</Badge>
              <Badge color="indigo">/apis: {apisKinds?.length ?? '—'}</Badge>
              <Badge color="green">
                {t('合計', 'Total', '总计')}{t(': ', ': ', '：')}{allKinds.length}
              </Badge>
              <span className="text-slate-500">{t('(各グループの先頭バージョンのリソースを数えた。サブリソースは含まない)', '(resources of each group’s first version; subresources not counted)', '（按各组的首个版本统计，不计子资源）')}</span>
            </div>
            <Field label={t('絞り込み', 'Filter', '筛选')}>
              <input className={inputClass} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="apps / Lease / watch …" />
            </Field>
            <div className="mt-2 max-h-80 overflow-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-white">
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-1 pr-2">{t('グループ', 'Group', 'API 组')}</th>
                    <th className="py-1 pr-2">{t('リソース', 'Resource', '资源')}</th>
                    <th className="py-1 pr-2">kind</th>
                    <th className="py-1 pr-2">{t('スコープ', 'Scope', '作用域')}</th>
                    <th className="py-1">verbs</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {shown.map((k) => (
                    <tr key={`${k.group}/${k.resource}`} className="border-b border-slate-100 align-top">
                      <td className="py-0.5 pr-2 text-slate-500">{k.group ? `${k.group}/${k.version}` : `(core)/${k.version}`}</td>
                      <td className="py-0.5 pr-2">{k.resource}</td>
                      <td className="py-0.5 pr-2 font-semibold">{k.kind}</td>
                      <td className="py-0.5 pr-2">{k.namespaced ? 'Namespaced' : 'Cluster'}</td>
                      <td className="py-0.5 break-all text-slate-600">{k.verbs.join(' ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}
      </Step>

      <Step n={2} title={t('どの種類も同じ形', 'Every kind has the same shape', '各种资源遵循统一的结构')} done={Object.keys(shapes).length >= 3}>
        <p className="text-sm text-slate-600">
          {t(
            'いくつかの種類を GET して、トップレベルのキーを並べます。3 つ以上取ると見比べやすくなります。',
            'GET a few kinds and line up their top-level keys. With three or more it becomes easy to compare.',
            '用 GET 读取几种资源，并排列出顶层键。至少读取 3 种，便于比较。',
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          {samples.map((s) => (
            <Button key={s.id} small variant={s.id === sampleId ? 'primary' : 'secondary'} onClick={() => setSampleId(s.id)}>
              {shapes[s.id] ? '✓ ' : ''}
              {tr(s.title)}
            </Button>
          ))}
        </div>
        {sample.id === 'svc' && !cluster.objects['Service/demo/web'] && (
          <Callout kind="info">{t('Service web はまだありません。送ると 404 NotFound になります。', 'Service web does not exist yet; sending returns 404 NotFound.', 'Service web 尚未创建。发送请求会返回 404 NotFound。')}</Callout>
        )}
        {samplePath ? (
          <HttpExchange spec={kubeSpec({ label: `GET ${tr(sample.title)}`, path: samplePath })} runId={shape.runId} onResponse={recordShape} />
        ) : (
          <Callout kind="info">{t('ライブのストアに該当するオブジェクトがありません。', 'The live store has no such object.', '实时存储中没有此对象。')}</Callout>
        )}
        {Object.keys(shapes).length > 0 && (
          <Card>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <th className="py-1 pr-2">kind / name</th>
                  {TOP_KEYS.map((k) => (
                    <th key={k} className="py-1 pr-2 font-mono">
                      {k}
                    </th>
                  ))}
                  <th className="py-1">{t('その他', 'Other', '其他')}</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(shapes).map(([id, s]) => (
                  <tr key={id} className="border-b border-slate-100">
                    <td className="py-1 pr-2 font-mono">
                      <span className="font-semibold">{s.kind}</span> {s.name}
                    </td>
                    {TOP_KEYS.map((k) => (
                      <td key={k} className="py-1 pr-2">
                        {s.keys.includes(k) ? '●' : <span className="text-slate-300">—</span>}
                      </td>
                    ))}
                    <td className="py-1 font-mono text-slate-500">{s.keys.filter((k) => !(TOP_KEYS as readonly string[]).includes(k)).join(' ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}
        <div className="grid gap-3 md:grid-cols-2">
          <Card>
            <h3 className="mb-1 text-sm font-semibold">spec = {t('あるべき姿', 'desired', '期望状态')}</h3>
            <p className="text-xs text-slate-600">
              {t('あなた (や上位のコントローラ) が書く。「replicas は 3」「このイメージで」など。', 'You (or a higher-level controller) write it: “replicas is 3”, “use this image”.', '由用户或上层控制器写入，例如“将 replicas 设为 3”或“使用此镜像”。')}
            </p>
          </Card>
          <Card>
            <h3 className="mb-1 text-sm font-semibold">status = {t('実際の姿', 'actual', '实际状态')}</h3>
            <p className="text-xs text-slate-600">
              {t('コントローラや kubelet が観測して書く。Pod の phase・Node の conditions・Deployment の readyReplicas など。', 'Controllers and kubelets observe and write it: a Pod’s phase, a Node’s conditions, a Deployment’s readyReplicas.', '控制器和 kubelet 根据观测结果写入，例如 Pod 的 phase、Node 的 conditions 和 Deployment 的 readyReplicas。')}
            </p>
          </Card>
        </div>
        <Note>
          {t(
            'すべての種類が spec / status を持つわけではありません。ConfigMap は data を持ち (設定値そのもので、閉じるべき差が無い)、Event は spec を持ちません (起きたことの記録)。それでも apiVersion / kind / metadata は必ずあります。',
            'Not every kind has spec / status. A ConfigMap has data (it is the settings themselves, with no gap to close) and an Event has no spec (it is a record of what happened). apiVersion / kind / metadata are always there.',
            '并非所有类别（Kind）的对象都有 spec 和 status。ConfigMap 的 data 直接存储配置值，无需调谐。Event 记录已发生的事件，因此没有 spec。所有类别的对象都有 apiVersion、kind 和 metadata。',
          )}
        </Note>
      </Step>

      <Step n={3} title={t('パスの規則', 'Path rules', '路径规则')}>
        <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-4">
          <Field label={t('グループ (空 = core)', 'Group (empty = core)', 'API 组（留空表示核心组）')}>
            <input className={inputClass} value={form.group} onChange={(e) => setForm({ ...form, group: e.target.value.trim() })} />
          </Field>
          <Field label={t('バージョン', 'Version', '版本')}>
            <input className={inputClass} value={form.version} onChange={(e) => setForm({ ...form, version: e.target.value.trim() })} />
          </Field>
          <Field label={t('リソース (複数形)', 'Resource (plural)', '资源（复数形式）')}>
            <input className={inputClass} value={form.resource} onChange={(e) => setForm({ ...form, resource: e.target.value.trim() })} />
          </Field>
          <Field label={t('名前空間付き?', 'Namespaced?', '属于命名空间？')}>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.namespaced} onChange={(e) => setForm({ ...form, namespaced: e.target.checked })} />
              <input className={`${inputBase} w-28`} disabled={!form.namespaced} value={form.namespace} onChange={(e) => setForm({ ...form, namespace: e.target.value.trim() })} />
            </label>
          </Field>
          <Field label={t('名前 (空 = 一覧)', 'Name (empty = list)', '名称（留空则列出对象）')}>
            <input className={inputClass} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value.trim() })} />
          </Field>
          <Field label={t('サブリソース', 'Subresource', '子资源')}>
            <Select
              value={form.sub}
              onChange={(v) => setForm({ ...form, sub: v })}
              options={[
                { value: '', label: t('(なし)', '(none)', '（无）') },
                { value: 'status', label: 'status' },
                { value: 'scale', label: 'scale' },
                { value: 'log', label: 'log' },
              ]}
            />
          </Field>
        </div>
        <div className="flex flex-wrap gap-2">
          {[
            { label: 'Deployment web', f: { group: 'apps', version: 'v1', namespaced: true, namespace: 'demo', resource: 'deployments', name: 'web', sub: '' } },
            { label: 'web/scale', f: { group: 'apps', version: 'v1', namespaced: true, namespace: 'demo', resource: 'deployments', name: 'web', sub: 'scale' } },
            { label: t('Pod 一覧', 'Pod list', 'Pod 列表'), f: { group: '', version: 'v1', namespaced: true, namespace: 'demo', resource: 'pods', name: '', sub: '' } },
            { label: 'Node worker-2', f: { group: '', version: 'v1', namespaced: false, namespace: 'demo', resource: 'nodes', name: 'worker-2', sub: '' } },
            { label: 'ClusterRole view', f: { group: 'rbac.authorization.k8s.io', version: 'v1', namespaced: false, namespace: 'demo', resource: 'clusterroles', name: 'view', sub: '' } },
          ].map((p) => (
            <Button key={p.label} small variant="ghost" onClick={() => setForm(p.f)}>
              {p.label}
            </Button>
          ))}
        </div>
        <Card>
          <div className="font-mono text-sm break-all">
            <span className={form.group ? 'text-violet-700' : 'text-emerald-700'}>{form.group ? `/apis/${form.group}/${form.version}` : `/api/${form.version}`}</span>
            {form.namespaced && <span className="text-sky-700">/namespaces/{form.namespace}</span>}
            <span className="font-semibold">/{form.resource}</span>
            {form.name && <span className="text-amber-700">/{form.name}</span>}
            {form.name && form.sub && <span className="text-rose-700">/{form.sub}</span>}
          </div>
          <Points
            className="mt-2"
            items={[
              t('core は /api/v1、それ以外は /apis/<group>/<version>', 'core is /api/v1, everything else /apis/<group>/<version>', '核心组使用 /api/v1，其他组使用 /apis/<group>/<version>'),
              t('名前空間付きなら /namespaces/<ns>', 'Namespaced kinds add /namespaces/<ns>', '作用域为命名空间的资源，其路径包含 /namespaces/<ns>'),
              t('名前を付けると 1 件、付けないと一覧', 'With a name you get one object, without it a list', '指定名称则获取单个对象，留空则获取列表'),
              t('サブリソースは名前のあと', 'Subresources come after the name', '子资源写在名称后面'),
            ]}
          />
        </Card>
        <HttpExchange spec={kubeSpec({ label: `GET ${builtPath}`, path: builtPath })} runId={pathRun.runId} onResponse={pathRun.finish} />
        {pathRun.last && <ResultSummary entry={pathRun.last.entry} expectOk />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">kubectl ⇔ REST</h3>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="py-1 pr-2">kubectl</th>
                <th className="py-1">HTTP</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {[
                ['kubectl get deploy web', 'GET /apis/apps/v1/namespaces/demo/deployments/web'],
                ['kubectl get pods', 'GET /api/v1/namespaces/demo/pods'],
                ['kubectl get pods -l app=web', 'GET …/pods?labelSelector=app%3Dweb'],
                ['kubectl get pods --field-selector spec.nodeName=worker-1', 'GET …/pods?fieldSelector=spec.nodeName%3Dworker-1'],
                ['kubectl get pods -w', 'GET …/pods?watch=1'],
                ['kubectl create -f web.yaml', 'POST …/deployments'],
                ['kubectl apply --server-side -f web.yaml', 'PATCH …/deployments/web  (Content-Type: application/apply-patch+yaml)'],
                ['kubectl scale deploy web --replicas=3', 'PATCH …/deployments/web/scale  {"spec":{"replicas":3}}'],
                ['kubectl delete pod web-…', 'DELETE …/pods/web-…'],
                ['kubectl logs web-…', 'GET …/pods/web-…/log'],
              ].map(([k, h]) => (
                <tr key={k} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2">{k}</td>
                  <td className="py-1 break-all text-slate-700">{h}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-2">
            <Note>
            {t(
              'kubectl scale は -v=8 で見ると、Deployment を GET したあと …/deployments/web/scale に PATCH {"spec":{"replicas":3}} を送っている (実測)。',
              'With -v=8, kubectl scale GETs the Deployment and then sends PATCH {"spec":{"replicas":3}} to …/deployments/web/scale (measured).',
              '用 -v=8 可看到实际请求。kubectl scale 先用 GET 读取 Deployment，再向 …/deployments/web/scale 发送 PATCH {"spec":{"replicas":3}}。',
            )}
            </Note>
          </div>
        </Card>
      </Step>

      <Step n={4} title={t('kubectl get の表はサーバーが作る', 'kubectl get’s table is built by the server', 'kubectl get 的表格由服务器生成')} done={tableJson?.kind === 'Table'}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              <code>Accept: {ACCEPT_TABLE}</code> を付けると、API サーバーは JSON の代わりに列定義 (columnDefinitions) と行 (rows) の <strong>Table</strong> を返します。kubectl get が出す列は、この表そのものです。
            </>,
            <>
              With <code>Accept: {ACCEPT_TABLE}</code>, the API server returns a <strong>Table</strong> of columnDefinitions and rows instead of the objects. The columns kubectl get prints are exactly this table.
            </>,
            <>
              加上 <code>Accept: {ACCEPT_TABLE}</code> 后，API 服务器返回由 columnDefinitions 和 rows 组成的 <strong>Table</strong>，代替原始对象。kubectl get 直接使用这张表的列。
            </>,
          )}
        </p>
        <div className="flex gap-2">
          {(['nodes', 'pods'] as const).map((r) => (
            <Button key={r} small variant={r === tableRes ? 'primary' : 'secondary'} onClick={() => setTableRes(r)}>
              {r}
            </Button>
          ))}
        </div>
        <Expectation ok>
          {t('200 kind Table。Nodes の列は Name, Status, Roles, Age, Version, Internal-IP, External-IP, OS-Image, Kernel-Version, Container-Runtime', '200 kind Table. The Node columns are Name, Status, Roles, Age, Version, Internal-IP, External-IP, OS-Image, Kernel-Version, Container-Runtime', '返回 200，kind 为 Table。Node 的列为 Name、Status、Roles、Age、Version、Internal-IP、External-IP、OS-Image、Kernel-Version、Container-Runtime。')}
        </Expectation>
        <HttpExchange spec={kubeSpec({ label: `GET ${tableRes} (Table)`, path: tableRes === 'nodes' ? kpath(RES.nodes) : kpath(RES.pods), accept: ACCEPT_TABLE })} runId={table.runId} onResponse={table.finish} />
        {tableJson?.columnDefinitions && (
          <Card>
            <div className="overflow-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    {tableJson.columnDefinitions.map((c) => (
                      <th key={c.name} className={`py-1 pr-3 uppercase ${c.priority ? 'text-slate-400' : ''}`} title={c.priority ? t('priority > 0: kubectl では -o wide で出る列', 'priority > 0: shown by kubectl only with -o wide', 'priority > 0 的列只在 kubectl 使用 -o wide 时显示') : undefined}>
                        {c.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {(tableJson.rows ?? []).map((r, i) => (
                    <tr key={i} className="border-b border-slate-100">
                      {r.cells.map((c, j) => (
                        <td key={j} className="py-1 pr-3 whitespace-nowrap">
                          {typeof c === 'object' ? JSON.stringify(c) : String(c)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}
        <Callout kind="tip" title={t('kubectl が実際に送るもの (実測)', 'What kubectl actually sends (measured)', 'kubectl 实际发送的请求头')}>
          <ul>
            <li>
              Accept: <code className="break-all">{KUBECTL_ACCEPT}</code>
            </li>
            <li>
              User-Agent: <code>kubectl/v1.37.2 (darwin/arm64) kubernetes/c50e539</code>
            </li>
            <li>
              {t(
                <>
                  書き込みで <code>?fieldManager=</code> を省くと、managedFields の manager には User-Agent の製品名が入ります (curl なら "curl")。このサイトは <code>fieldManager=playground</code> を付けています。
                </>,
                <>
                  When a write omits <code>?fieldManager=</code>, the managedFields manager defaults to the User-Agent product (curl → "curl"). This site sends <code>fieldManager=playground</code>.
                </>,
                <>
                  写入时省略 <code>?fieldManager=</code>，managedFields 中的 manager 默认取 User-Agent 中的产品名，例如 curl 对应 "curl"。本实验发送 <code>fieldManager=playground</code>。
                </>,
              )}
            </li>
          </ul>
        </Callout>
      </Step>

      <Step n={5} title={t('失敗から規則を知る', 'Learn the rules from failures', '通过失败的请求了解规则')}>
        <PresetPicker presets={PRESETS} value={presetId} onChange={setPresetId} />
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: `GET ${preset.path}`, path: preset.path, identity: preset.identity })}
          runId={fail.runId}
          onResponse={(e) => {
            setSentOk(preset.ok);
            fail.finish(e);
          }}
        />
        {fail.last && <ResultSummary entry={fail.last.entry} expectOk={sentOk} />}
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <FieldList
            rows={[
              { term: '404 NotFound pods "nope" not found', desc: t('パスは正しいが、その名前のオブジェクトが無い', 'The path is valid, but no object has that name', '路径有效，但没有该名称的对象'), meta: fixMeta(t('名前・名前空間を確かめる (一覧を GET)', 'Check the name and namespace (GET the list)', '核对名称和命名空间（用 GET 读取列表）')) },
              {
                term: '404 the server could not find the requested resource',
                desc: t('グループ/バージョンは知っているが、リソース名かバージョンが無い', 'The group is known, but the resource name or version is not', 'API 组已注册，但资源名或版本不存在'),
                meta: fixMeta(t('discovery で正しいリソース名 (複数形) とバージョンを調べる', 'Look up the right (plural) resource name and version via discovery', '通过发现查询正确的资源名（复数形式）和版本')),
              },
              { term: '404 page not found (text/plain)', desc: t('グループそのものが登録されていない (CRD が無い等)', 'The group itself is not registered (e.g. no CRD)', 'API 组本身尚未注册，例如尚未创建 CRD'), meta: fixMeta(t('/apis でグループを確かめる。CRD なら先に作る', 'Check /apis for the group; create the CRD first if it is one', '在 /apis 中核对 API 组。如果该组来自 CRD，先创建 CRD')) },
              { term: '401 Unauthorized', desc: t('トークンが無い・間違っている (匿名アクセスは無効)', 'No token or a wrong token (anonymous access is off)', '令牌缺失或错误（匿名访问已禁用）'), meta: fixMeta(t('Authorization: Bearer <token> を付ける', 'Send Authorization: Bearer <token>', '发送 Authorization: Bearer <token>')) },
            ]}
          />
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 验证')}>
        <ul>
          <li>
            <code>kubectl api-resources</code> / <code>kubectl api-versions</code> — {t('Step 1 の discovery', 'the discovery of Step 1', '查看第 1 步的发现结果')}
          </li>
          <li>
            <code>kubectl get --raw /apis/apps/v1/namespaces/demo/deployments/web</code> — {t('パスを直接たたく', 'hit a path directly', '直接请求指定路径')}
          </li>
          <li>
            <code>kubectl get nodes -v=8</code> — {t('送った URL・Accept・レスポンスが見える', 'shows the URL, Accept and response', '显示请求的 URL、Accept 及响应')}
          </li>
          <li>
            <code>kubectl explain deployment.spec</code> — {t('spec に何が書けるか', 'what spec can contain', '查看 spec 支持的字段')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/basics/control-loop', label: t('宣言と制御ループ', 'Desired state and control loops', '期望状态与控制回路'), why: t('spec を書くと、誰が status を埋めるか', 'who fills status after you write spec', '写入 spec 后，由谁填写 status') },
          { to: '/basics/watch', label: t('Watch と resourceVersion', 'Watch and resourceVersion', 'Watch 与 resourceVersion'), why: t('?watch=1 で変化を受け取る', 'receive changes with ?watch=1', '通过 ?watch=1 接收变更') },
          { to: '/basics/writes', label: t('更新の衝突と Server-Side Apply', 'Conflicts and Server-Side Apply', '更新冲突与服务器端应用'), why: t('PUT / PATCH / apply の違い', 'PUT vs PATCH vs apply', 'PUT、PATCH 和 apply 的区别') },
          { to: '/inspect/explorer', label: t('エクスプローラ', 'Explorer', '资源浏览器'), why: t('どの種類も同じ画面で見られる', 'every kind in one viewer', '在同一界面查看各种资源') },
        ]}
      />
    </Page>
  );
}
