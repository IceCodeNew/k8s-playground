import { useEffect, useState } from 'react';
import { HttpExchange, rawHttp, ResponseView } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { Badge, Button, Callout, Card, Expectation, Field, inputBase, inputClass, Note, Page, Points, PresetPicker, Related, Section, Select, StatusBadge, Step } from '../components/ui';
import { IDENTITIES, type IdentityId } from '../lib/catalog';
import { age } from '../lib/cluster';
import { config } from '../lib/config';
import { buildRequest, responseJson, send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { ACCEPT_TABLE, kpath, kubeSpec, type ResourceRef } from '../lib/kube';
import { Link } from '../lib/router';
import type { TraceEntry } from '../lib/trace';
import { toYaml } from '../lib/yaml';

// ---------------------------------------------------------------------------
// 集約ディスカバリ (APIGroupDiscoveryList)
// ---------------------------------------------------------------------------

const DISCOVERY_ACCEPT = 'application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList';

type DiscoveryResource = {
  resource: string;
  responseKind?: { kind?: string };
  scope?: string;
  verbs?: string[];
  shortNames?: string[];
  categories?: string[];
  subresources?: Array<{ subresource: string }>;
};
type DiscoveryList = { kind?: string; items?: Array<{ metadata?: { name?: string }; versions?: Array<{ version: string; resources?: DiscoveryResource[] }> }> };

type ResourceType = {
  id: string;
  group: string;
  version: string;
  resource: string;
  kind: string;
  namespaced: boolean;
  verbs: string[];
  shortNames: string[];
  categories: string[];
  subresources: string[];
  /** グループの中で最初に並ぶ版 (= 優先される版) */
  preferred: boolean;
};

function parseDiscovery(entry: TraceEntry | undefined): ResourceType[] {
  const list = responseJson<DiscoveryList>(entry);
  if (list?.kind !== 'APIGroupDiscoveryList') return [];
  const out: ResourceType[] = [];
  for (const g of list.items ?? []) {
    const group = g.metadata?.name ?? '';
    (g.versions ?? []).forEach((v, i) => {
      for (const r of v.resources ?? []) {
        out.push({
          id: `${group}/${v.version}/${r.resource}`,
          group,
          version: v.version,
          resource: r.resource,
          kind: r.responseKind?.kind ?? '',
          namespaced: r.scope === 'Namespaced',
          verbs: r.verbs ?? [],
          shortNames: r.shortNames ?? [],
          categories: r.categories ?? [],
          subresources: (r.subresources ?? []).map((s) => s.subresource),
          preferred: i === 0,
        });
      }
    });
  }
  return out;
}

const gv = (r: ResourceType) => (r.group ? `${r.group}/${r.version}` : r.version);
const refOf = (r: ResourceType): ResourceRef => ({ group: r.group || undefined, version: r.version, resource: r.resource, namespaced: r.namespaced });

// ---------------------------------------------------------------------------
// 一覧の実験
// ---------------------------------------------------------------------------

type Preset = { id: string; ok: boolean; title: Text; explain: Text; group: string; resource: string; identity: IdentityId; table: boolean };

const PRESETS: Preset[] = [
  {
    id: 'pods-table',
    ok: true,
    title: { ja: 'demo の Pod を表で (admin)', en: 'Pods in demo as a Table (admin)', 'zh-CN': '以表格列出 demo 中的 Pod（admin）' },
    explain: {
      ja: '200。`kind: Table` が返る。列 (columnDefinitions) と行 (rows) はサーバーが決める。kubectl get も同じ Accept (as=Table) を送っている',
      en: '200. Returns `kind: Table`. The server decides the columns (columnDefinitions) and rows. kubectl get sends the same Accept (as=Table)',
      'zh-CN': '200。返回 `kind: Table`。列（columnDefinitions）和行（rows）由服务器决定。kubectl get 发送的也是同样的 Accept（as=Table）',
    },
    group: '',
    resource: 'pods',
    identity: 'admin',
    table: true,
  },
  {
    id: 'nodes-table',
    ok: true,
    title: { ja: 'Node を表で (クラスタスコープ)', en: 'Nodes as a Table (cluster-scoped)', 'zh-CN': '以表格列出 Node（集群作用域）' },
    explain: {
      ja: '200。Node は名前空間を持たないので URL に /namespaces/… が無い。列は Name, Status, Roles, Age, Version, Internal-IP, External-IP, OS-Image, Kernel-Version, Container-Runtime',
      en: '200. Nodes have no namespace, so the URL has no /namespaces/…. Columns: Name, Status, Roles, Age, Version, Internal-IP, External-IP, OS-Image, Kernel-Version, Container-Runtime',
      'zh-CN': '200。Node 没有命名空间，因此 URL 中没有 /namespaces/…。列为 Name、Status、Roles、Age、Version、Internal-IP、External-IP、OS-Image、Kernel-Version、Container-Runtime',
    },
    group: '',
    resource: 'nodes',
    identity: 'admin',
    table: true,
  },
  {
    id: 'alice-secrets',
    ok: true,
    title: { ja: 'alice が Secret を一覧', en: 'alice lists Secrets', 'zh-CN': 'alice 列出 Secret' },
    explain: { ja: '200。ClusterRole edit には Secret が含まれる', en: '200. ClusterRole edit includes Secrets', 'zh-CN': '200。ClusterRole edit 包含 Secret' },
    group: '',
    resource: 'secrets',
    identity: 'alice',
    table: false,
  },
  {
    id: 'bob-secrets',
    ok: false,
    title: { ja: 'bob が Secret を一覧', en: 'bob lists Secrets', 'zh-CN': 'bob 列出 Secret' },
    explain: {
      ja: '403 Forbidden "secrets is forbidden: User \\"bob\\" cannot list resource \\"secrets\\" in API group \\"\\" in the namespace \\"demo\\""。view は Secret を含まない (Pod の一覧なら 200)',
      en: '403 Forbidden "secrets is forbidden: User \\"bob\\" cannot list resource \\"secrets\\" in API group \\"\\" in the namespace \\"demo\\"". view excludes Secrets (listing Pods returns 200)',
      'zh-CN': '403 Forbidden "secrets is forbidden: User \\"bob\\" cannot list resource \\"secrets\\" in API group \\"\\" in the namespace \\"demo\\""。view 不包含 Secret（列出 Pod 会返回 200）',
    },
    group: '',
    resource: 'secrets',
    identity: 'bob',
    table: false,
  },
  {
    id: 'alice-nodes',
    ok: false,
    title: { ja: 'alice が Node を一覧', en: 'alice lists Nodes', 'zh-CN': 'alice 列出 Node' },
    explain: {
      ja: '403 "nodes is forbidden: User \\"alice\\" cannot list resource \\"nodes\\" in API group \\"\\" at the cluster scope"。alice の権限は demo の RoleBinding だけ',
      en: '403 "nodes is forbidden: User \\"alice\\" cannot list resource \\"nodes\\" in API group \\"\\" at the cluster scope". alice’s rights come only from a RoleBinding in demo',
      'zh-CN': '403 "nodes is forbidden: User \\"alice\\" cannot list resource \\"nodes\\" in API group \\"\\" at the cluster scope"。alice 的权限只来自 demo 中的 RoleBinding',
    },
    group: '',
    resource: 'nodes',
    identity: 'alice',
    table: false,
  },
];

type TableResponse = {
  kind?: string;
  columnDefinitions?: Array<{ name: string; type?: string; priority?: number; description?: string }>;
  rows?: Array<{ cells?: unknown[]; object?: { metadata?: { name?: string; namespace?: string } } }>;
};
type ListResponse = { kind?: string; items?: Array<{ metadata?: { name?: string; namespace?: string; creationTimestamp?: string; labels?: Record<string, string> } }>; metadata?: { resourceVersion?: string; continue?: string } };

type ManagedField = { manager?: string; operation?: string; apiVersion?: string; time?: string; subresource?: string; fieldsV1?: Record<string, unknown> };
type OwnerRef = { apiVersion?: string; kind: string; name: string; uid?: string; controller?: boolean; blockOwnerDeletion?: boolean };
type FullObject = {
  apiVersion?: string;
  kind?: string;
  metadata?: {
    name?: string;
    namespace?: string;
    uid?: string;
    resourceVersion?: string;
    generation?: number;
    creationTimestamp?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    ownerReferences?: OwnerRef[];
    finalizers?: string[];
    managedFields?: ManagedField[];
  };
  [k: string]: unknown;
};

const TOP_LEVEL: Record<string, Text> = {
  apiVersion: { ja: 'グループ/版。URL の /api/v1 や /apis/apps/v1 と対応する', en: 'Group/version, matching /api/v1 or /apis/apps/v1 in the URL', 'zh-CN': 'API 组和版本，与 URL 中的 /api/v1 或 /apis/apps/v1 对应' },
  kind: { ja: '種類。ディスカバリの responseKind と同じ', en: 'The kind, same as responseKind in discovery', 'zh-CN': '类型，与发现中的 responseKind 相同' },
  metadata: { ja: 'どの種類でも同じ形: name・namespace・uid・resourceVersion・labels・ownerReferences・managedFields …', en: 'Same shape for every kind: name, namespace, uid, resourceVersion, labels, ownerReferences, managedFields …', 'zh-CN': '所有类型都是相同的形式：name、namespace、uid、resourceVersion、labels、ownerReferences、managedFields …' },
  spec: { ja: 'あるべき姿 (あなたが書く)', en: 'The desired state (you write it)', 'zh-CN': '用户声明的期望状态' },
  status: { ja: '観測した現実 (コントローラや kubelet が status サブリソースに書く)', en: 'The observed reality (controllers and kubelets write it through the status subresource)', 'zh-CN': '观测到的状态（控制器和 kubelet 通过 status 子资源写入）' },
};

/** fieldsV1 の f:spec → { f:replicas, f:template } を "spec.replicas, spec.template" にする */
function ownedFields(fv: Record<string, unknown> | undefined): string[] {
  if (!fv) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(fv)) {
    const top = k.replace(/^f:/, '');
    const subs = v && typeof v === 'object' ? Object.keys(v as Record<string, unknown>).filter((s) => s.startsWith('f:')) : [];
    if (!subs.length) out.push(top);
    for (const s of subs) out.push(`${top}.${s.replace(/^f:/, '')}`);
  }
  return out;
}

function describeValue(v: unknown): string {
  if (Array.isArray(v)) return `array[${v.length}]`;
  if (v && typeof v === 'object') return `object {${Object.keys(v).length}}`;
  if (typeof v === 'string') return v.length > 40 ? `"${v.slice(0, 40)}…"` : `"${v}"`;
  return String(v);
}

export function Explorer() {
  // ディスカバリ
  const [disc, setDisc] = useState<{ core?: TraceEntry; apis?: TraceEntry }>({});
  const [loading, setLoading] = useState(false);
  const [discError, setDiscError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState('*');
  const [preferredOnly, setPreferredOnly] = useState(true);
  // 一覧
  const [typeId, setTypeId] = useState('/v1/pods');
  const [namespace, setNamespace] = useState(config.namespace);
  const [identity, setIdentity] = useState<IdentityId>('admin');
  const [asTable, setAsTable] = useState(true);
  const [presetId, setPresetId] = useState<string | null>('pods-table');
  const [listResult, setListResult] = useState<{ entry: TraceEntry; expect: boolean | null; typeId: string } | null>(null);
  // 1 件
  const [objName, setObjName] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const [objResult, setObjResult] = useState<TraceEntry | null>(null);
  const [view, setView] = useState<'yaml' | 'json'>('yaml');
  const [showManaged, setShowManaged] = useState(false);

  const discoverySpec = (path: '/api' | '/apis') =>
    kubeSpec({
      label: t(`集約ディスカバリ ${path}`, `Aggregated discovery ${path}`, `聚合发现 ${path}`),
      path,
      headers: [{ key: 'Accept', value: DISCOVERY_ACCEPT, hint: t('グループ・版・リソースの一覧を 1 回で返してもらう', 'Ask for every group, version and resource in one response', '一次返回所有组、版本和资源') }],
    });

  async function loadDiscovery() {
    setLoading(true);
    setDiscError(null);
    try {
      const [core, apis] = await Promise.all([send(discoverySpec('/api')), send(discoverySpec('/apis'))]);
      setDisc({ core, apis });
    } catch (err) {
      setDiscError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  // ページを開いたときに 1 回だけ送る (トレースに残る)
  useEffect(() => {
    void loadDiscovery();
  }, []);

  const coreTypes = parseDiscovery(disc.core);
  const apisTypes = parseDiscovery(disc.apis);
  const allTypes = [...coreTypes, ...apisTypes];
  const groups = [...new Set(allTypes.map((r) => r.group))];
  const q = search.trim().toLowerCase();
  const filtered = allTypes.filter(
    (r) =>
      (!preferredOnly || r.preferred) &&
      (groupFilter === '*' || r.group === groupFilter) &&
      (!q || r.resource.includes(q) || r.kind.toLowerCase().includes(q) || r.group.includes(q) || r.shortNames.some((s) => s.includes(q))),
  );
  const selected = allTypes.find((r) => r.id === typeId);
  const listable = !!selected?.verbs.includes('list');
  const ns = namespace.trim() || config.namespace;

  const preset = PRESETS.find((p) => p.id === presetId);
  const presetActive = !!preset && !!selected && selected.group === preset.group && selected.resource === preset.resource && identity === preset.identity && asTable === preset.table && ns === config.namespace;

  const applyPreset = (p: Preset) => {
    const target = allTypes.find((r) => r.group === p.group && r.resource === p.resource && r.preferred);
    if (target) setTypeId(target.id);
    setIdentity(p.identity);
    setAsTable(p.table);
    setNamespace(config.namespace);
    setPresetId(p.id);
    setObjName(null);
  };

  const listSpec = selected
    ? kubeSpec({
        label: t(`${selected.resource} を一覧 (${identity}${asTable ? '、表' : ''})`, `List ${selected.resource} (${identity}${asTable ? ', Table' : ''})`, `列出 ${selected.resource}（${identity}${asTable ? '，表格' : ''}）`),
        path: kpath(refOf(selected), undefined, undefined, ns),
        identity,
        accept: asTable ? ACCEPT_TABLE : undefined,
        params: [{ key: 'limit', value: '100', hint: t('1 回に返す最大件数。続きがあれば metadata.continue のトークンで次を取る', 'Max items per response; if there are more, fetch the rest with the metadata.continue token', '单次响应返回的最大条目数。如果还有更多，用 metadata.continue 令牌获取后续内容') }],
      })
    : null;

  // 一覧の結果 (今の種類に対するものだけ)
  const listEntry = listResult && listResult.typeId === typeId ? listResult.entry : null;
  const table = responseJson<TableResponse>(listEntry);
  const list = responseJson<ListResponse>(listEntry);
  const rowNames: string[] =
    table?.kind === 'Table'
      ? (table.rows ?? []).map((r) => r.object?.metadata?.name ?? String(r.cells?.[0] ?? '')).filter(Boolean)
      : (list?.items ?? []).map((i) => i.metadata?.name ?? '').filter(Boolean);
  const name = objName ?? rowNames[0] ?? '';

  const getSpec = selected
    ? kubeSpec({
        label: t(`${selected.kind} ${name || '(名前)'} を取得`, `Get ${selected.kind} ${name || '(name)'}`, `获取 ${selected.kind} ${name || '（名称）'}`),
        path: kpath(refOf(selected), name || '(name)', undefined, ns),
        identity,
      })
    : null;

  const obj = responseJson<FullObject>(objResult);
  const isObject = !!obj && obj.kind !== 'Status' && !!obj.metadata;
  const managed = obj?.metadata?.managedFields ?? [];
  const viewObj = isObject && obj && !showManaged ? { ...obj, metadata: { ...obj.metadata, managedFields: undefined } } : obj;
  const cleanView = viewObj ? (JSON.parse(JSON.stringify(viewObj)) as unknown) : undefined;

  return (
    <Page
      title={t('リソースエクスプローラー', 'Resource explorer', '资源浏览器')}
      lead={t(
        <>
          <p>
            kube-apiserver は、自分が扱えるリソースの種類を<strong>ディスカバリ</strong>として返します。kubectl もまずこれを読んでから、<code>get pods</code> を <code>/api/v1/namespaces/…/pods</code> に変換しています。
          </p>
          <p>このページは自由に歩き回るための道具です。種類を選んで一覧 (表 / JSON) を取り、1 件を開くと、次のことが見えます。</p>
          <ul>
            <li>どの種類も同じ apiVersion・kind・metadata の形をしていること</li>
            <li>managedFields に「どのフィールドを誰が書いたか」が残っていること</li>
          </ul>
        </>,
        <>
          <p>
            kube-apiserver tells clients which resource types it serves through <strong>discovery</strong>. kubectl reads it first, then turns <code>get pods</code> into <code>/api/v1/namespaces/…/pods</code>.
          </p>
          <p>This page is a tool for wandering around. Pick a type, list it (as a Table or JSON) and open one object to see that:</p>
          <ul>
            <li>every kind has the same apiVersion, kind and metadata shape</li>
            <li>managedFields records who wrote which fields</li>
          </ul>
        </>,
        <>
          <p>
            kube-apiserver 通过<strong>发现</strong>告知客户端它支持哪些资源类型。kubectl 先读取发现结果，再把 <code>get pods</code> 转换成 <code>/api/v1/namespaces/…/pods</code>。
          </p>
          <p>选择一个资源类型，以表格或 JSON 查看列表，再打开其中一个对象。</p>
          <ul>
            <li>所有资源类型都使用相同的 apiVersion、kind 和 metadata 结构</li>
            <li>managedFields 记录了每个字段由谁写入</li>
          </ul>
        </>,
      )}
    >
      <Step n={1} title={t('API が扱う種類を聞く (集約ディスカバリ)', 'Ask what the API serves (aggregated discovery)', '查询 API 提供哪些类型（聚合发现）')} done={allTypes.length > 0}>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {(['core', 'apis'] as const).map((k) => {
            const e = disc[k];
            return (
              <span key={k} className="flex items-center gap-1.5">
                <code className="rounded bg-sky-100 px-1.5 py-0.5 font-bold text-sky-800">GET</code>
                <code>{k === 'core' ? '/api' : '/apis'}</code>
                {e ? <StatusBadge status={e.response?.status} error={e.error} /> : <Badge>—</Badge>}
                {e && (
                  <span className="text-slate-500">
                    {t(`${(k === 'core' ? coreTypes : apisTypes).filter((r) => r.preferred).length} 種類 (優先される版)`, `${(k === 'core' ? coreTypes : apisTypes).filter((r) => r.preferred).length} types (preferred versions)`, `${(k === 'core' ? coreTypes : apisTypes).filter((r) => r.preferred).length} 种类型（首选版本）`)}
                  </span>
                )}
              </span>
            );
          })}
          <span className="flex-1" />
          <Button small variant="secondary" disabled={loading} onClick={() => void loadDiscovery()}>
            {loading ? t('読み込み中…', 'Loading…', '加载中…') : t('再読み込み (トレースに残る)', 'Reload (traced)', '重新加载（会记录到 HTTP 跟踪中）')}
          </Button>
        </div>
        {discError && <Callout kind="danger">{discError}</Callout>}
        <Note>
          {t(
            <>
              ページを開いたときに 2 本の GET を送っています (右上のトレースに出ます)。Accept に <code>as=APIGroupDiscoveryList</code> を付けると、グループごとの版・リソース・動詞 (verbs)・短縮名・サブリソースがまとめて返ります。実測では
              /api が 17、/apis が 68、合わせて 85 種類 (CRD websites を足す前)。CRD を足すとここに増えます。
            </>,
            <>
              Two GETs were sent when the page opened (see the trace). With <code>as=APIGroupDiscoveryList</code> in the Accept header, every group’s versions, resources, verbs, short names and subresources come back
              at once. Measured: 17 under /api and 68 under /apis, 85 in total (before adding the websites CRD). Adding a CRD adds rows here.
            </>,
            <>
              打开页面时会发送 2 个 GET 请求，右上角的跟踪面板会记录这两个请求。在 Accept 请求头中加上 <code>as=APIGroupDiscoveryList</code>，即可一次获取各组的版本、资源、动词（verbs）、短名称和子资源。添加 websites CRD 前，实测 /api 返回 17 种类型，/apis 返回 68 种，共 85 种。添加 CRD 后，列表中会显示新增的资源类型。
            </>,
          )}
        </Note>
        <details className="text-xs" onToggle={(e) => setShowRaw(e.currentTarget.open)}>
          <summary className="cursor-pointer font-semibold text-slate-600">{t('送ったリクエストとレスポンス', 'The requests and responses', '查看请求和响应')}</summary>
          <div className="mt-2 space-y-3">
            {(['/api', '/apis'] as const).map((path) => {
              const e = path === '/api' ? disc.core : disc.apis;
              return (
                <div key={path} className="space-y-2">
                  <pre className="overflow-auto rounded-md bg-slate-100 p-2 font-mono text-[11px] break-all whitespace-pre-wrap text-slate-700">{rawHttp(buildRequest(discoverySpec(path)))}</pre>
                  {e && showRaw && <ResponseView entry={e} />}
                </div>
              );
            })}
          </div>
        </details>

        <div className="flex flex-wrap items-end gap-3">
          <Field label={t('検索 (resource / kind / グループ / 短縮名)', 'Search (resource / kind / group / short name)', '搜索（resource、kind、组或短名称）')}>
            <input className={`${inputBase} w-64`} value={search} placeholder="deploy, Pod, rbac, po …" onChange={(e) => setSearch(e.target.value)} />
          </Field>
          <Field label={t('グループ', 'Group', '组')}>
            <select className={`${inputBase} font-sans`} value={groupFilter} onChange={(e) => setGroupFilter(e.target.value)}>
              <option value="*">{t('すべて', 'All', '全部')}</option>
              {groups.map((g) => (
                <option key={g || 'core'} value={g}>
                  {g || t('(core)', '(core)', '（核心组）')}
                </option>
              ))}
            </select>
          </Field>
          <label className="flex items-center gap-1.5 pb-1.5 text-xs text-slate-600">
            <input type="checkbox" checked={preferredOnly} onChange={(e) => setPreferredOnly(e.target.checked)} />
            {t('優先される版だけ', 'Preferred version only', '仅首选版本')}
          </label>
          <span className="pb-1.5 text-xs text-slate-500">
            {filtered.length} / {allTypes.length}
          </span>
        </div>
        <div className="max-h-[420px] overflow-auto rounded-md border border-slate-200">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-slate-50">
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="px-2 py-1">resource</th>
                <th className="px-2 py-1">kind</th>
                <th className="px-2 py-1">{t('group/version', 'group/version', '组和版本')}</th>
                <th className="px-2 py-1">scope</th>
                <th className="px-2 py-1">verbs</th>
                <th className="px-2 py-1">{t('サブリソース', 'subresources', '子资源')}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => (
                <tr
                  key={r.id}
                  onClick={() => {
                    setTypeId(r.id);
                    setPresetId(null);
                    setObjName(null);
                  }}
                  className={`cursor-pointer border-b border-slate-100 align-top hover:bg-indigo-50 ${r.id === typeId ? 'bg-indigo-100' : ''}`}
                >
                  <td className="px-2 py-1 font-mono font-semibold">
                    {r.resource}
                    {r.shortNames.length > 0 && <span className="ml-1 font-normal text-slate-400">({r.shortNames.join(', ')})</span>}
                  </td>
                  <td className="px-2 py-1">{r.kind}</td>
                  <td className="px-2 py-1 font-mono text-slate-600">
                    {gv(r)}
                    {!r.preferred && <span className="ml-1 text-[10px] text-amber-700">{t('(非優先)', '(not preferred)', '（非首选）')}</span>}
                  </td>
                  <td className="px-2 py-1">{r.namespaced ? <Badge color="sky">Namespaced</Badge> : <Badge color="violet">Cluster</Badge>}</td>
                  <td className="px-2 py-1 font-mono text-[10px] text-slate-600">{r.verbs.join(' ')}</td>
                  <td className="px-2 py-1 font-mono text-[10px] text-slate-600">{r.subresources.join(' ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {allTypes.length === 0 && <div className="p-3 text-xs text-slate-400">{loading ? t('読み込み中…', 'Loading…', '加载中…') : t('(まだありません)', '(nothing yet)', '（暂无内容）')}</div>}
        </div>
      </Step>

      <Step n={2} title={t('種類を選んで一覧する (GET コレクション)', 'List a type (GET the collection)', '选择类型并列出（GET 集合）')} done={!!listEntry && (listEntry.response?.status ?? 0) < 300}>
        <PresetPicker
          presets={PRESETS}
          value={presetActive && presetId ? presetId : ''}
          onChange={(id) => {
            const p = PRESETS.find((x) => x.id === id);
            if (p && allTypes.length) applyPreset(p);
          }}
        />
        {selected ? (
          <>
            <div className="grid gap-3 sm:grid-cols-4">
              <Field label={t('種類', 'Type', '类别（Kind）')}>
                <div className="py-1.5 font-mono text-xs">
                  {selected.kind} <span className="text-slate-400">({gv(selected)})</span>
                </div>
              </Field>
              <Field label={t('名前空間', 'Namespace', '命名空间')} hint={selected.namespaced ? undefined : t('クラスタスコープなので使わない', 'Cluster-scoped: not used', '此资源属于集群作用域，无需填写命名空间')}>
                <input
                  className={inputClass}
                  value={namespace}
                  disabled={!selected.namespaced}
                  onChange={(e) => {
                    setNamespace(e.target.value);
                    setObjName(null);
                  }}
                />
              </Field>
              <Field label={t('誰として', 'As whom', '请求身份')}>
                <Select value={identity} onChange={(v) => setIdentity(v as IdentityId)} options={IDENTITIES.map((i) => ({ value: i.id, label: `${i.user} (${i.groups.join(', ')})` }))} />
              </Field>
              <Field label={t('形式', 'Format', '格式')}>
                <label className="flex items-center gap-1.5 py-1.5 text-xs">
                  <input type="checkbox" checked={asTable} onChange={(e) => setAsTable(e.target.checked)} />
                  {t('表で (as=Table)', 'As a Table (as=Table)', '以表格形式（as=Table）')}
                </label>
              </Field>
            </div>
            <Note>{tr(IDENTITIES.find((i) => i.id === identity)?.summary ?? { ja: '', en: '', 'zh-CN': '' })}</Note>
            {presetActive && preset ? (
              <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
            ) : (
              <Note>{t('自由に選んだ組み合わせなので予想は出しません。何が返るかは、送って確かめてください。', 'A free-form combination, so no prediction here. Send it and see what comes back.', '当前组合没有预设结果。发送请求后查看服务器响应。')}</Note>
            )}
            {!listable && (
              <Callout kind="warn">
                {t(
                  <>
                    ディスカバリによると、この種類の verbs に <code>list</code> がありません ({selected.verbs.join(', ') || '—'})。送ることはできますが、一覧はできないはずです。
                  </>,
                  <>
                    Discovery says this type has no <code>list</code> verb ({selected.verbs.join(', ') || '—'}). You can still send it, but listing is not offered.
                  </>,
                  <>
                    发现结果显示该类型不支持 <code>list</code>（支持的动词：{selected.verbs.join(', ') || '—'}）。仍可发送请求，预计无法列出对象。
                  </>,
                )}
              </Callout>
            )}
            {listSpec && (
              <HttpExchange
                spec={listSpec}
                sendLabel={t('一覧 (GET)', 'List (GET)', '列出（GET）')}
                onResponse={(e) => {
                  setListResult({ entry: e, expect: presetActive && preset ? preset.ok : null, typeId });
                  setObjName(null);
                  setObjResult(null);
                }}
              />
            )}
            {listResult && listResult.typeId === typeId && listResult.expect !== null && <ResultSummary entry={listResult.entry} expectOk={listResult.expect} />}
            {listEntry && table?.kind === 'Table' && (
              <Card className="overflow-x-auto">
                <div className="mb-1 text-xs text-slate-500">
                  {t('サーバーが作った表 (行をクリックで Step 3 へ)。灰色の列は priority > 0 (補助的な列)', 'The server-built Table (click a row for Step 3). Grey columns have priority > 0 (secondary columns)', '服务器生成的表格。点击行可在第 3 步查看对象。灰色列为辅助列（priority > 0）')}
                </div>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-left">
                      {(table.columnDefinitions ?? []).map((c) => (
                        <th key={c.name} title={c.description} className={`py-1 pr-3 whitespace-nowrap ${c.priority ? 'text-slate-400' : 'text-slate-600'}`}>
                          {c.name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {(table.rows ?? []).map((r, i) => {
                      const rn = r.object?.metadata?.name ?? String(r.cells?.[0] ?? '');
                      return (
                        <tr key={rn + i} onClick={() => setObjName(rn)} className={`cursor-pointer border-b border-slate-100 hover:bg-indigo-50 ${rn === name ? 'bg-indigo-50' : ''}`}>
                          {(r.cells ?? []).map((c, j) => (
                            <td key={j} className={`py-1 pr-3 font-mono whitespace-nowrap ${table.columnDefinitions?.[j]?.priority ? 'text-slate-400' : 'text-slate-800'}`}>
                              {typeof c === 'object' ? JSON.stringify(c) : String(c)}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {(table.rows ?? []).length === 0 && <div className="py-2 text-xs text-slate-400">{t('(0 件)', '(no rows)', '（0 条）')}</div>}
              </Card>
            )}
            {listEntry && table?.kind !== 'Table' && list?.items && (
              <Card className="overflow-x-auto">
                <div className="mb-1 text-xs text-slate-500">
                  {t(
                    `kind: ${list.kind ?? '?'}、items ${list.items.length} 件 (行をクリックで Step 3 へ)。JSON の一覧は完全なオブジェクトの配列で、列はこちらで選んでいる`,
                    `kind: ${list.kind ?? '?'}, ${list.items.length} items (click a row for Step 3). A JSON list is an array of full objects; the columns here are chosen by this page`,
                    `kind: ${list.kind ?? '?'}，${list.items.length} 条（点击行可在第 3 步查看对象）。JSON 列表是完整对象的数组，本页只展示部分字段`,
                  )}
                </div>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-left text-slate-500">
                      <th className="py-1 pr-3">{t('name', 'name', '名称')}</th>
                      {selected.namespaced && <th className="py-1 pr-3">{t('namespace', 'namespace', '命名空间')}</th>}
                      <th className="py-1 pr-3">{t('age', 'age', '创建时长')}</th>
                      <th className="py-1">{t('labels', 'labels', '标签')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.items.map((it, i) => {
                      const rn = it.metadata?.name ?? '';
                      return (
                        <tr key={rn + i} onClick={() => setObjName(rn)} className={`cursor-pointer border-b border-slate-100 align-top hover:bg-indigo-50 ${rn === name ? 'bg-indigo-50' : ''}`}>
                          <td className="py-1 pr-3 font-mono">{rn}</td>
                          {selected.namespaced && <td className="py-1 pr-3 font-mono text-slate-500">{it.metadata?.namespace}</td>}
                          <td className="py-1 pr-3 font-mono text-slate-500">{age(it.metadata?.creationTimestamp)}</td>
                          <td className="py-1 font-mono text-[10px] break-all text-slate-600">
                            {Object.entries(it.metadata?.labels ?? {})
                              .map(([k, v]) => `${k}=${v}`)
                              .join(', ')}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {list.metadata?.continue && <div className="mt-1 text-xs text-amber-700">{t('続きがあります (metadata.continue)', 'There is more (metadata.continue)', '还有更多（metadata.continue）')}</div>}
              </Card>
            )}
          </>
        ) : (
          <Callout kind="info">{t('Step 1 の表から種類を選んでください。', 'Pick a type from the table in Step 1.', '请从第 1 步的表格中选择一种类型。')}</Callout>
        )}
      </Step>

      <Step n={3} title={t('1 件を開く (GET オブジェクト)', 'Open one object (GET the object)', '打开一个对象（GET 对象）')} done={isObject}>
        {selected && (
          <>
            <Field label={t('名前', 'Name', '名称')} hint={t('Step 2 の行をクリックしても選べます', 'Or click a row in Step 2', '也可以点击第 2 步中的行来选择')}>
              <input className={`${inputBase} w-80`} value={name} onChange={(e) => setObjName(e.target.value)} />
            </Field>
            {getSpec && (
              <HttpExchange spec={getSpec} disabled={!name || !selected.verbs.includes('get')} sendLabel={t('取得 (GET)', 'Get (GET)', '获取（GET）')} onResponse={(e) => setObjResult(e)}>
                <p className="text-xs text-slate-500">
                  {t(
                    'ライブ表示用のストアは managedFields を落としていますが、ここでは API から直接取るので全部入っています。',
                    'The live store strips managedFields, but this GET comes straight from the API, so everything is there.',
                    '实时显示用的存储会丢弃 managedFields，但这里直接从 API 获取，因此内容完整。',
                  )}
                </p>
              </HttpExchange>
            )}
          </>
        )}
        {objResult && isObject && obj && (
          <div className="space-y-3">
            <Card>
              <h3 className="mb-2 text-sm font-semibold">{t('一番上の形', 'Top-level shape', '顶层结构')}</h3>
              <table className="w-full text-xs">
                <tbody>
                  {Object.entries(obj).map(([k, v]) => (
                    <tr key={k} className="border-b border-slate-100 align-top">
                      <td className="w-28 py-1 pr-2 font-mono font-semibold">{k}</td>
                      <td className="w-48 py-1 pr-2 font-mono text-slate-500">{describeValue(v)}</td>
                      <td className="py-1 text-slate-600">{TOP_LEVEL[k] ? tr(TOP_LEVEL[k]) : t('この種類に固有のフィールド', 'A field specific to this kind', '该类型特有的字段')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="mt-2 grid gap-1 font-mono text-[11px] text-slate-600 sm:grid-cols-2">
                <div>uid: {obj.metadata?.uid}</div>
                <div>resourceVersion: {obj.metadata?.resourceVersion}</div>
                {obj.metadata?.generation !== undefined && <div>generation: {obj.metadata.generation}</div>}
                <div>creationTimestamp: {obj.metadata?.creationTimestamp}</div>
              </div>
            </Card>

            <Card className="overflow-x-auto">
              <h3 className="mb-2 text-sm font-semibold">managedFields — {t('どのフィールドを誰が書いたか', 'who wrote which fields', '哪个字段由谁写入')}</h3>
              {managed.length ? (
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-left text-slate-500">
                      <th className="py-1 pr-2">manager</th>
                      <th className="py-1 pr-2">operation</th>
                      <th className="py-1 pr-2">subresource</th>
                      <th className="py-1 pr-2">time</th>
                      <th className="py-1">{t('持っているフィールド', 'Fields owned', '拥有的字段')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {managed.map((m, i) => {
                      const fields = ownedFields(m.fieldsV1);
                      return (
                        <tr key={i} className="border-b border-slate-100 align-top">
                          <td className="py-1 pr-2 font-mono font-semibold">{m.manager}</td>
                          <td className="py-1 pr-2">
                            <Badge color={m.operation === 'Apply' ? 'violet' : 'slate'}>{m.operation}</Badge>
                          </td>
                          <td className="py-1 pr-2 font-mono">{m.subresource ?? '—'}</td>
                          <td className="py-1 pr-2 font-mono whitespace-nowrap text-slate-500">{m.time ? new Date(m.time).toLocaleString(t('ja-JP', 'en-US', 'zh-CN')) : '—'}</td>
                          <td className="py-1 font-mono text-[10px] break-all text-slate-600">
                            {fields.slice(0, 8).join(', ')}
                            {fields.length > 8 ? ` … (+${fields.length - 8})` : ''}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                <p className="text-xs text-slate-500">{t('(managedFields はありません)', '(no managedFields)', '（没有 managedFields）')}</p>
              )}
              <Points
                className="mt-2"
                items={[
                  t(
                    'k3s では controller-manager・scheduler・全ノードの kubelet が 1 つのプロセスなので、どれも manager "k3s" に見える (status を書いたものは subresource: status)。本家の Kubernetes なら kube-controller-manager / kube-scheduler / kubelet と分かれる',
                    'In k3s, controller-manager, scheduler and every node’s kubelet run in one process, so all of them appear as manager "k3s" (status writes show subresource: status). Upstream Kubernetes would show kube-controller-manager / kube-scheduler / kubelet',
                    '在 k3s 中，controller-manager、scheduler 和所有节点的 kubelet 都在一个进程中运行，因此它们都显示为 manager "k3s"（写入 status 时显示 subresource: status）。上游 Kubernetes 会分别显示为 kube-controller-manager / kube-scheduler / kubelet',
                  ),
                  t(
                    'この playground の実験は ?fieldManager=playground を付けて書くので "playground"。付けないと User-Agent の製品名になる (curl なら "curl")',
                    'This playground’s experiments write with ?fieldManager=playground, hence "playground". Without it the User-Agent product is used ("curl" for curl)',
                    '此 playground 的实验在写入时附加 ?fieldManager=playground，因此管理者显示为 "playground"。省略该参数时，管理者取自 User-Agent 中的产品名，例如 curl 对应 "curl"',
                  ),
                  <>
                    {t('Server-Side Apply で書いたものは operation: Apply。', 'Writes made with Server-Side Apply show operation: Apply.', '用 Server-Side Apply 写入的内容会显示 operation: Apply。')} <Link to="/basics/writes">{t('書き方の違い', 'Ways to write', '写入方式')}</Link>
                  </>,
                ]}
              />
            </Card>

            <div className="grid gap-3 md:grid-cols-2">
              <Card>
                <h3 className="mb-2 text-sm font-semibold">{t('ownerReferences', 'ownerReferences', '所有者引用（ownerReferences）')}</h3>
                {obj.metadata?.ownerReferences?.length ? (
                  <ul className="space-y-1 text-xs">
                    {obj.metadata.ownerReferences.map((o) => (
                      <li key={o.uid ?? o.name} className="font-mono">
                        {o.kind}/{o.name} {o.controller && <Badge color="indigo">controller</Badge>} {o.blockOwnerDeletion && <Badge>blockOwnerDeletion</Badge>}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-slate-500">{t('持ち主なし (誰かが直接作ったもの)', 'No owner (created directly by someone)', '无所有者引用（对象由用户直接创建）')}</p>
                )}
                <p className="mt-2 text-xs text-slate-500">
                  <Link to="/labels/map">{t('関係マップ', 'Relationship map', '关系图')}</Link> {t('で、このつながりを図で見られます。', 'draws these links as a graph.', '显示对象之间的所有者引用。')}
                </p>
              </Card>
              <Card>
                <h3 className="mb-2 text-sm font-semibold">{t('labels', 'labels', '标签（labels）')}</h3>
                <div className="flex flex-wrap gap-1">
                  {Object.entries(obj.metadata?.labels ?? {}).map(([k, v]) => (
                    <span key={k} className="rounded bg-slate-100 px-1 font-mono text-[10px] text-slate-700">
                      {k}={v}
                    </span>
                  ))}
                  {!Object.keys(obj.metadata?.labels ?? {}).length && <span className="text-xs text-slate-500">{t('(なし)', '(none)', '（无）')}</span>}
                </div>
                {obj.metadata?.finalizers?.length ? <div className="mt-2 font-mono text-xs">finalizers: {obj.metadata.finalizers.join(', ')}</div> : null}
                <div className="mt-2 text-xs text-slate-500">annotations: {Object.keys(obj.metadata?.annotations ?? {}).length}</div>
              </Card>
            </div>

            <Card>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold">{t('オブジェクト全体', 'The whole object', '完整对象')}</h3>
                <span className="flex-1" />
                <label className="flex items-center gap-1 text-xs text-slate-600">
                  <input type="checkbox" checked={showManaged} onChange={(e) => setShowManaged(e.target.checked)} />
                  {t('managedFields も出す', 'Include managedFields', '也显示 managedFields')}
                </label>
                <Button small variant={view === 'yaml' ? 'primary' : 'secondary'} onClick={() => setView('yaml')}>
                  YAML
                </Button>
                <Button small variant={view === 'json' ? 'primary' : 'secondary'} onClick={() => setView('json')}>
                  JSON
                </Button>
              </div>
              <pre className="max-h-[520px] overflow-auto rounded-md border border-slate-200 bg-slate-50 p-2 font-mono text-[11px] leading-relaxed text-slate-800">
                {view === 'yaml' ? toYaml(cleanView) : JSON.stringify(cleanView, null, 2)}
              </pre>
            </Card>
          </div>
        )}
        {objResult && !isObject && (
          <ResultSummary entry={objResult} expectOk>
            {t('オブジェクトは返ってきませんでした。上のレスポンスの Status を見てください。', 'No object came back; see the Status in the response above.', '没有返回对象。请查看上方响应中的 Status。')}
          </ResultSummary>
        )}
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean', '错误的含义')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-64 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-56 py-1">{t('対処', 'Fix', '处理方法')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">401 Unauthorized</td>
                <td className="py-1.5 pr-2">{t('トークンが無い / 間違っている (このクラスタは匿名アクセスが無効で、/version でも 401)', 'No token or a wrong one (anonymous access is off here; even /version returns 401)', '没有令牌或令牌错误（此集群未启用匿名访问，/version 也会返回 401）')}</td>
                <td className="py-1.5">{t('Authorization ヘッダーを確かめる', 'Check the Authorization header', '检查 Authorization 请求头')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">403 secrets is forbidden: User "bob" cannot list resource "secrets" …</td>
                <td className="py-1.5 pr-2">{t('認証は通ったが RBAC が許していない (view は Secret を含まない)', 'Authenticated, but RBAC does not allow it (view excludes Secrets)', '认证通过，但 RBAC 不允许（view 不包含 Secret）')}</td>
                <td className="py-1.5">
                  <Link to="/access/rbac">RBAC</Link>
                </td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">403 … at the cluster scope</td>
                <td className="py-1.5 pr-2">{t('名前空間の RoleBinding しか持たない人がクラスタスコープの種類 (Node など) を読もうとした', 'Someone with only a namespaced RoleBinding tried to read a cluster-scoped type (such as Nodes)', '只拥有命名空间范围 RoleBinding 的人尝试读取集群作用域的类型（如 Node）')}</td>
                <td className="py-1.5">{t('ClusterRoleBinding が要る', 'Needs a ClusterRoleBinding', '需要 ClusterRoleBinding')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">404 pods "nope" not found</td>
                <td className="py-1.5 pr-2">{t('種類は正しいが、その名前のオブジェクトが無い (Status の details に name と kind)', 'The type is right but no object has that name (details carry name and kind)', '类型正确，但不存在该名称的对象（Status 的 details 中包含 name 和 kind）')}</td>
                <td className="py-1.5">{t('名前と名前空間を確かめる', 'Check the name and namespace', '检查名称和命名空间')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">404 the server could not find the requested resource</td>
                <td className="py-1.5 pr-2">{t('グループは知っているが、リソース名か版が違う (podz、apps/v9 など)', 'Known group, but the resource name or version is wrong (podz, apps/v9, …)', '组已知，但资源名或版本有误（podz、apps/v9 等）')}</td>
                <td className="py-1.5">{t('Step 1 のディスカバリで正しい名前を探す', 'Look up the right name in the Step 1 discovery', '在第 1 步的发现结果中查找正确的名称')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">404 page not found{t(' (プレーンテキスト)', ' (plain text)', '（纯文本）')}</td>
                <td className="py-1.5 pr-2">{t('グループ自体が無い (/apis/example.org/v1/…)。JSON の Status ですらない', 'The group does not exist at all (/apis/example.org/v1/…). Not even a JSON Status', '组本身不存在（/apis/example.org/v1/…）。甚至不是 JSON 格式的 Status')}</td>
                <td className="py-1.5">{t('CRD が入っているか確かめる', 'Check that the CRD is installed', '检查 CRD 是否已安装')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 查看相同内容')}>
        <ul>
          <li>
            <code>kubectl api-resources -o wide</code> — {t('Step 1 の表 (ディスカバリ)', 'the Step 1 table (discovery)', '第 1 步的表格（发现）')}
          </li>
          <li>
            <code>kubectl get --raw /apis</code> — {t('ディスカバリをそのまま', 'raw discovery', '发现结果本身')}
          </li>
          <li>
            <code>kubectl -n demo get pods -v=8</code> — {t('送る Accept (as=Table) と URL が見える', 'shows the Accept (as=Table) and URL it sends', '可以看到发送的 Accept（as=Table）和 URL')}
          </li>
          <li>
            <code>kubectl -n demo get deploy web -o yaml --show-managed-fields</code> — {t('Step 3 と同じ 1 件', 'the same object as Step 3', '与第 3 步相同的对象')}
          </li>
          <li>
            <code>kubectl --user=bob -n demo get secrets</code> — {t('Error from server (Forbidden): secrets is forbidden: …', 'Error from server (Forbidden): secrets is forbidden: …', 'Error from server (Forbidden): secrets is forbidden: …')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/basics/resources', label: t('API オブジェクトの形', 'The shape of API objects', 'API 对象的结构'), why: t('URL・apiVersion・kind・metadata の決まり', 'the rules for URL, apiVersion, kind and metadata', 'URL、apiVersion、kind 和 metadata 的规则') },
          { to: '/basics/writes', label: t('書き方の違い', 'Ways to write', '写入方式'), why: t('managedFields と Server-Side Apply の衝突', 'managedFields and Server-Side Apply conflicts', 'managedFields 与 Server-Side Apply 的冲突') },
          { to: '/access/rbac', label: 'RBAC', why: t('403 になる理由と、許可を足す方法', 'why you get 403 and how to grant access', '出现 403 的原因以及授予权限的方法') },
          { to: '/extend/crd', label: 'CRD', why: t('ディスカバリに種類を足す', 'add a type to discovery', '向发现结果中添加类型') },
        ]}
      />
    </Page>
  );
}
