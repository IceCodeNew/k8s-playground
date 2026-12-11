import { useState, type ReactNode } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { NodeSeedDiff } from '../components/NodeSeedDiff';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, FieldList, Note, Page, Points, PresetPicker, Related, Section, Select, Step, useNow } from '../components/ui';
import { KIND_INFO } from '../lib/catalog';
import { age, getObject, listOf, nodeReady, taintText, useCluster, type K8sObject } from '../lib/cluster';
import { send, type RequestSpec } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { ACCEPT_TABLE, CT, kpath, kubeSpec, RES } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun, type Run, type TraceEntry } from '../lib/trace';

const NODES = ['control-plane', 'worker-1', 'worker-2'];
const LABEL_MSG =
  "metadata.labels: Invalid value: \"fast ssd\": a valid label must be an empty string or consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character";

type Preset = { id: string; ok: boolean; title: Text; explain: Text };

/** プリセット → 予想 → HttpExchange → 結果。実験ごとに useRun を持つ */
function Lab({
  presets,
  value,
  onChange,
  spec,
  sendLabel,
  disabled,
  onResult,
  children,
  after,
}: {
  presets: Preset[];
  value: string;
  onChange: (id: string) => void;
  spec: RequestSpec;
  sendLabel: string;
  disabled?: boolean;
  onResult?: (entry: TraceEntry, json: Record<string, unknown> | undefined) => void;
  children?: ReactNode;
  after?: (last: Run, entries: TraceEntry[]) => ReactNode;
}) {
  const run = useRun();
  const [sentOk, setSentOk] = useState(true);
  const preset = presets.find((p) => p.id === value) ?? presets[0];
  return (
    <>
      <PresetPicker presets={presets} value={preset.id} onChange={onChange} />
      <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
      {children}
      <HttpExchange
        spec={spec}
        runId={run.runId}
        sendLabel={sendLabel}
        disabled={disabled}
        onResponse={(e, json) => {
          setSentOk(preset.ok);
          run.finish(e);
          onResult?.(e, json);
        }}
      />
      {run.last && <ResultSummary entry={run.last.entry} expectOk={sentOk} />}
      {run.last && after?.(run.last, run.entries)}
    </>
  );
}

function NodeSelect({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <Field label={label}>
      <Select value={value} onChange={onChange} options={NODES.map((n) => ({ value: n, label: n }))} />
    </Field>
  );
}

// ---------- 数量 (Quantity) ----------
const MEM_UNIT: Record<string, number> = { '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4 };
function milliCpu(q: string | undefined): number {
  if (!q) return 0;
  const m = /^([\d.]+)(m?)$/.exec(q);
  if (!m) return 0;
  return m[2] === 'm' ? Number(m[1]) : Number(m[1]) * 1000;
}
function bytes(q: string | undefined): number {
  if (!q) return 0;
  const m = /^([\d.]+)([kMGT]i?|Ki)?$/.exec(q);
  if (!m) return 0;
  return Number(m[1]) * (MEM_UNIT[m[2] ?? ''] ?? 1);
}
const cpuText = (mc: number) => (mc % 1000 === 0 ? `${mc / 1000}` : `${mc}m`);
const memText = (b: number) => (b === 0 ? '0' : `${Math.round(b / 1024 ** 2)}Mi`);
/** kubectl describe node と同じく、パーセントは切り捨て */
const pct = (used: number, total: number) => (total > 0 ? `${Math.trunc((used / total) * 100)}%` : '—');

// ---------- Step 1: Node の解剖 ----------
type NodeExtra = {
  nodeInfo?: Record<string, unknown>;
  addresses?: Array<{ type: string; address: string }>;
  daemonEndpoints?: { kubeletEndpoint?: { Port?: number } };
  images?: Array<{ names?: string[]; sizeBytes?: number }>;
};
type FieldRow = { path: string; value: (n: K8sObject) => string; meaning: Text; writer: Text };
const extra = (n: K8sObject) => (n.status ?? {}) as NodeExtra;
const label = (k: string) => (n: K8sObject) => n.metadata.labels?.[k] ?? '—';

const FIELDS: FieldRow[] = [
  { path: 'metadata.labels["kubernetes.io/hostname"]', value: label('kubernetes.io/hostname'), meaning: { ja: 'ノード名。Pod の分散 (topologyKey) にもよく使う', en: 'The node name; a common topologyKey for spreading', 'zh-CN': '节点名称，常用作分散 Pod 的 topologyKey' }, writer: { ja: 'kubelet (登録時)', en: 'kubelet (at registration)', 'zh-CN': 'kubelet（注册时）' } },
  { path: 'metadata.labels["kubernetes.io/arch" / "kubernetes.io/os"]', value: (n) => `${label('kubernetes.io/arch')(n)} / ${label('kubernetes.io/os')(n)}`, meaning: { ja: 'CPU アーキテクチャと OS。マルチアーキのクラスタで nodeSelector に使う', en: 'CPU architecture and OS; used in nodeSelector on mixed clusters', 'zh-CN': 'CPU 架构和操作系统。混合架构或操作系统的集群可用这两个标签设置 nodeSelector' }, writer: { ja: 'kubelet (登録時)', en: 'kubelet (at registration)', 'zh-CN': 'kubelet（注册时）' } },
  { path: 'metadata.labels["node.kubernetes.io/instance-type"]', value: label('node.kubernetes.io/instance-type'), meaning: { ja: 'マシンの種類。クラウドなら m5.large など。k3s では "k3s"', en: 'Machine type (m5.large on a cloud); "k3s" here', 'zh-CN': '机器类型（云环境中如 m5.large），此处为 "k3s"' }, writer: { ja: 'クラウドコントローラ (k3s では内蔵の cloud-node-controller)', en: 'Cloud controller (k3s’s built-in cloud-node-controller)', 'zh-CN': '云控制器（k3s 内置的 cloud-node-controller）' } },
  { path: 'metadata.labels["topology.kubernetes.io/zone"]', value: label('topology.kubernetes.io/zone'), meaning: { ja: 'ゾーン。Pod にも割り当て時にコピーされる', en: 'Zone; copied onto Pods when they are bound', 'zh-CN': '可用区。绑定 Pod 时会把这个标签复制到 Pod 上' }, writer: { ja: 'この環境では k3s の --node-label (annotation k3s.io/node-args に残る)。クラウドではクラウドコントローラ', en: 'Here the k3s --node-label flag (kept in annotation k3s.io/node-args); on a cloud, the cloud controller', 'zh-CN': '此处由 k3s 的 --node-label 参数设置（记录在注解 k3s.io/node-args 中）。云环境中由云控制器设置' } },
  { path: 'metadata.labels["node-role.kubernetes.io/…"]', value: (n) => Object.keys(n.metadata.labels ?? {}).find((k) => k.startsWith('node-role.kubernetes.io/'))?.replace('node-role.kubernetes.io/', '') ?? t('(なし)', '(none)', '（无）'), meaning: { ja: 'kubectl get nodes の ROLES 列はこのラベルから作られる。ワーカーには無いので <none>', en: 'kubectl get nodes builds ROLES from this label; workers have none, so <none>', 'zh-CN': 'kubectl get nodes 根据该标签生成 ROLES 列。工作节点没有该标签，因此显示 <none>' }, writer: { ja: 'k3s (サーバーノードだけ)', en: 'k3s (server nodes only)', 'zh-CN': 'k3s（仅服务端节点）' } },
  { path: 'spec.podCIDR(s)', value: (n) => String((n.spec?.podCIDRs as string[] | undefined)?.join(', ') ?? n.spec?.podCIDR ?? '—'), meaning: { ja: 'このノードの Pod に配る IP の範囲', en: 'The IP range handed to Pods on this node', 'zh-CN': '分配给此节点上 Pod 的 IP 地址范围' }, writer: { ja: 'kube-controller-manager (node-ipam)', en: 'kube-controller-manager (node-ipam)', 'zh-CN': 'kube-controller-manager (node-ipam)' } },
  { path: 'spec.providerID', value: (n) => String(n.spec?.providerID ?? '—'), meaning: { ja: 'クラウド側のマシン ID', en: 'The machine ID on the provider side', 'zh-CN': '云提供商分配的机器 ID' }, writer: { ja: 'クラウドコントローラ', en: 'Cloud controller', 'zh-CN': '云控制器' } },
  { path: 'spec.taints', value: (n) => (n.spec?.taints ?? []).map(taintText).join(', ') || '—', meaning: { ja: '「この条件を許容しない Pod は来るな」という印', en: '“Pods that do not tolerate this, stay away”', 'zh-CN': '用污点限制调度或触发驱逐，具体取决于污点的 effect 和 Pod 的容忍度' }, writer: { ja: 'あなた / node-lifecycle-controller (unreachable・cordon)', en: 'You / node-lifecycle-controller (unreachable, cordon)', 'zh-CN': '管理员或 node-lifecycle-controller（unreachable、cordon）' } },
  { path: 'spec.unschedulable', value: (n) => String(n.spec?.unschedulable ?? t('(無し = false)', '(absent = false)', '（未设置，等同于 false）')), meaning: { ja: 'cordon。新しい Pod を置かない (今いる Pod はそのまま)', en: 'Cordon: no new Pods (existing ones stay)', 'zh-CN': 'cordon 会禁止调度新的 Pod，已在节点上运行的 Pod 会保留' }, writer: { ja: 'あなた (kubectl cordon / drain)', en: 'You (kubectl cordon / drain)', 'zh-CN': '管理员（kubectl cordon / drain）' } },
  { path: 'status.capacity / allocatable', value: (n) => `cpu ${n.status?.capacity?.cpu ?? '—'}/${n.status?.allocatable?.cpu ?? '—'} · pods ${n.status?.allocatable?.pods ?? '—'}`, meaning: { ja: 'マシンの総量 / そのうち Pod に使ってよい量。スケジューラは allocatable を見る', en: 'Machine total / the part Pods may use. The scheduler looks at allocatable', 'zh-CN': '机器的资源总量和可供 Pod 使用的资源量。调度器依据 allocatable 判断可用资源' }, writer: { ja: 'kubelet', en: 'kubelet', 'zh-CN': 'kubelet' } },
  { path: 'status.conditions', value: (n) => (n.status?.conditions ?? []).map((c) => `${c.type}=${c.status}`).join(' '), meaning: { ja: 'Ready と各種 Pressure。下の表を参照', en: 'Ready and the pressures; see the table below', 'zh-CN': 'Ready 和各类资源压力条件，见下表' }, writer: { ja: 'kubelet (Unknown にするのは node-lifecycle-controller)', en: 'kubelet (node-lifecycle-controller sets Unknown)', 'zh-CN': 'kubelet（node-lifecycle-controller 可将条件置为 Unknown）' } },
  { path: 'status.addresses', value: (n) => (extra(n).addresses ?? []).map((a) => `${a.type} ${a.address}`).join(', '), meaning: { ja: 'ノードの IP とホスト名 (ExternalIP はこの環境には無い)', en: 'Node IPs and hostname (no ExternalIP here)', 'zh-CN': '节点的 IP 地址和主机名（此集群没有 ExternalIP）' }, writer: { ja: 'kubelet', en: 'kubelet', 'zh-CN': 'kubelet' } },
  { path: 'status.daemonEndpoints', value: (n) => `kubelet :${extra(n).daemonEndpoints?.kubeletEndpoint?.Port ?? '—'}`, meaning: { ja: 'kubelet の HTTPS ポート。Step 3 の node proxy はここに中継される', en: 'The kubelet’s HTTPS port; Step 3’s node proxy goes here', 'zh-CN': 'kubelet 的 HTTPS 端口。第 3 步的节点代理请求将转发到此端口' }, writer: { ja: 'kubelet', en: 'kubelet', 'zh-CN': 'kubelet' } },
  { path: 'status.nodeInfo', value: (n) => { const i = extra(n).nodeInfo ?? {}; return `${String(i.kubeletVersion ?? '—')} · ${String(i.containerRuntimeVersion ?? '—')} · ${String(i.osImage ?? '—')} · ${String(i.kernelVersion ?? '—')} · ${String(i.architecture ?? '—')}`; }, meaning: { ja: 'kubelet・コンテナランタイム・OS・カーネルのバージョン', en: 'Versions of kubelet, container runtime, OS and kernel', 'zh-CN': 'kubelet、容器运行时、操作系统和内核的版本' }, writer: { ja: 'kubelet', en: 'kubelet', 'zh-CN': 'kubelet' } },
  { path: 'status.images', value: (n) => t(`${extra(n).images?.length ?? '—'} 個`, `${extra(n).images?.length ?? '—'} images`, `${extra(n).images?.length ?? '—'} 个镜像`), meaning: { ja: 'ノードに置いてあるイメージ (名前とサイズ)', en: 'Images present on the node (names and sizes)', 'zh-CN': '节点上的镜像（名称和大小）' }, writer: { ja: 'kubelet', en: 'kubelet', 'zh-CN': 'kubelet' } },
];

const GET_PRESETS: Preset[] = [
  { id: 'get', ok: true, title: { ja: 'admin で Node を 1 つ GET', en: 'GET one Node as admin', 'zh-CN': '以 admin 身份 GET 单个 Node' }, explain: { ja: '200 で Node が返る。ラベル・spec・status (capacity / allocatable / conditions / addresses / nodeInfo / images) が全部入っている', en: '200 with the Node: labels, spec and status (capacity / allocatable / conditions / addresses / nodeInfo / images)', 'zh-CN': '返回 200，响应体为 Node，包含标签、spec 和 status（capacity、allocatable、conditions、addresses、nodeInfo、images）' } },
  { id: 'alice', ok: false, title: { ja: 'alice で GET', en: 'GET as alice', 'zh-CN': '以 alice 身份 GET Node' }, explain: { ja: '403 Forbidden "nodes \\"worker-1\\" is forbidden: User \\"alice\\" cannot get resource \\"nodes\\" in API group \\"\\" at the cluster scope"。Node はクラスタ全体のオブジェクトで、demo の RoleBinding (edit) では読めない', en: '403 Forbidden "nodes \\"worker-1\\" is forbidden: User \\"alice\\" cannot get resource \\"nodes\\" in API group \\"\\" at the cluster scope". Nodes are cluster-scoped; the edit RoleBinding in demo does not cover them', 'zh-CN': '403 Forbidden "nodes "worker-1" is forbidden: User "alice" cannot get resource "nodes" in API group "" at the cluster scope"。Node 的作用域是整个集群，demo 命名空间中的 edit RoleBinding 无法授予访问权限' } },
  { id: 'missing', ok: false, title: { ja: '無いノード worker-9', en: 'Missing node worker-9', 'zh-CN': '不存在的节点 worker-9' }, explain: { ja: '404 NotFound "nodes \\"worker-9\\" not found"', en: '404 NotFound "nodes \\"worker-9\\" not found"', 'zh-CN': '404 NotFound "nodes \\"worker-9\\" not found"' } },
];

const LIST_PRESETS: Preset[] = [
  { id: 'table', ok: true, title: { ja: '表 (Table) で一覧', en: 'List as a Table', 'zh-CN': '以 Table 格式列出节点' }, explain: { ja: '200 で kind: Table。列は Name / Status / Roles / Age / Version (+ -o wide で Internal-IP / External-IP / OS-Image / Kernel-Version / Container-Runtime)。列も中身もサーバーが決める', en: '200 with kind: Table. Columns Name / Status / Roles / Age / Version (+ with -o wide: Internal-IP / External-IP / OS-Image / Kernel-Version / Container-Runtime). The server decides columns and cells', 'zh-CN': '返回 200，kind: Table。包含 Name、Status、Roles、Age、Version 列。使用 -o wide 时还会显示 Internal-IP、External-IP、OS-Image、Kernel-Version、Container-Runtime。列和单元格由服务端生成' } },
  { id: 'workers', ok: true, title: { ja: 'ワーカーだけ (labelSelector)', en: 'Workers only (labelSelector)', 'zh-CN': '仅列出工作节点（labelSelector）' }, explain: { ja: '200。!node-role.kubernetes.io/control-plane (このラベルが無いもの) → worker-1, worker-2', en: '200. !node-role.kubernetes.io/control-plane (label absent) → worker-1, worker-2', 'zh-CN': '200。!node-role.kubernetes.io/control-plane 匹配缺少该标签的节点，即 worker-1 和 worker-2' } },
  { id: 'alice', ok: false, title: { ja: 'alice で一覧', en: 'List as alice', 'zh-CN': '以 alice 身份列出节点' }, explain: { ja: '403 "nodes is forbidden: User \\"alice\\" cannot list resource \\"nodes\\" in API group \\"\\" at the cluster scope"', en: '403 "nodes is forbidden: User \\"alice\\" cannot list resource \\"nodes\\" in API group \\"\\" at the cluster scope"', 'zh-CN': '403 "nodes is forbidden: User \\"alice\\" cannot list resource \\"nodes\\" in API group \\"\\" at the cluster scope"' } },
];

type KubeletPreset = Preset & { path: string; alice?: boolean };
const KUBELET_PRESETS: KubeletPreset[] = [
  { id: 'healthz', path: 'healthz', ok: true, title: { ja: 'healthz', en: 'healthz', 'zh-CN': 'healthz' }, explain: { ja: '200 text/plain "ok"。?verbose を付けると ping / log / syncloop / device-plugin の各チェックが並ぶ', en: '200 text/plain "ok". Add ?verbose to see the ping / log / syncloop / device-plugin checks', 'zh-CN': '返回 200 text/plain "ok"。加上 ?verbose 可查看 ping、log、syncloop 和 device-plugin 检查结果' } },
  { id: 'configz', path: 'configz', ok: true, title: { ja: 'configz (kubelet の設定)', en: 'configz (kubelet config)', 'zh-CN': 'configz（kubelet 配置）' }, explain: { ja: '200 で {"kubeletconfig": {kind: KubeletConfiguration, …}}。maxPods 110、nodeStatusUpdateFrequency 10s、nodeStatusReportFrequency 5m0s、nodeLeaseDurationSeconds 40 など', en: '200 with {"kubeletconfig": {kind: KubeletConfiguration, …}}: maxPods 110, nodeStatusUpdateFrequency 10s, nodeStatusReportFrequency 5m0s, nodeLeaseDurationSeconds 40, …', 'zh-CN': '返回 200，响应体为 {"kubeletconfig": {kind: KubeletConfiguration, …}}，其中包括 maxPods 110、nodeStatusUpdateFrequency 10s、nodeStatusReportFrequency 5m0s、nodeLeaseDurationSeconds 40 等' } },
  { id: 'pods', path: 'pods', ok: true, title: { ja: 'pods (kubelet が持つ Pod)', en: 'pods (the kubelet’s Pods)', 'zh-CN': 'pods（此 kubelet 上的 Pod）' }, explain: { ja: '200 で PodList。このノードの kubelet が動かしている Pod だけ、全 namespace 分 (kube-system も)', en: '200 with a PodList: only the Pods this kubelet runs, from every namespace (kube-system too)', 'zh-CN': '返回 200，响应体为 PodList，仅包含此 kubelet 运行的 Pod，覆盖所有命名空间（包括 kube-system）' } },
  { id: 'stats', path: 'stats/summary', ok: true, title: { ja: 'stats/summary (使用量)', en: 'stats/summary (usage)', 'zh-CN': 'stats/summary（资源用量）' }, explain: { ja: '200 で JSON。node.cpu.usageNanoCores・memory.workingSetBytes・fs・rlimit と、pods[] ごとの使用量。requests ではなく「実際に使っている量」', en: '200 with JSON: node.cpu.usageNanoCores, memory.workingSetBytes, fs, rlimit, and usage per pods[]. Actual usage, not requests', 'zh-CN': '返回 200 和 JSON，包含 node.cpu.usageNanoCores、memory.workingSetBytes、fs、rlimit 和 pods[] 中各 Pod 的实际用量。requests 不计入此处的用量' } },
  { id: 'resource', path: 'metrics/resource', ok: true, title: { ja: 'metrics/resource', en: 'metrics/resource', 'zh-CN': 'metrics/resource' }, explain: { ja: '200 で Prometheus 形式のテキスト (node_cpu_usage_seconds_total, pod_memory_working_set_bytes …)。metrics-server が集める元 (この環境では metrics-server は無効)', en: '200 with Prometheus text (node_cpu_usage_seconds_total, pod_memory_working_set_bytes …): what metrics-server scrapes (metrics-server is disabled here)', 'zh-CN': '返回 200 和 Prometheus 文本（node_cpu_usage_seconds_total、pod_memory_working_set_bytes 等）。metrics-server 会抓取此端点的数据（此集群已禁用 metrics-server）' } },
  { id: 'spec', path: 'spec', ok: false, title: { ja: 'spec (無いパス)', en: 'spec (no such path)', 'zh-CN': 'spec（路径不存在）' }, explain: { ja: '404 text/plain "404 page not found"。kube の Status ではなく kubelet 自身の 404 がそのまま返る', en: '404 text/plain "404 page not found": not a kube Status but the kubelet’s own 404, passed through', 'zh-CN': '返回 404 text/plain "404 page not found"。API 服务器直接转发 kubelet 的 404 响应，响应体是纯文本' } },
  { id: 'alice', path: 'healthz', alice: true, ok: false, title: { ja: 'alice で healthz', en: 'healthz as alice', 'zh-CN': '以 alice 身份访问 healthz' }, explain: { ja: '403 "nodes \\"worker-1\\" is forbidden: User \\"alice\\" cannot get resource \\"nodes/proxy\\" …"。node proxy は nodes/proxy というサブリソースの権限', en: '403 "nodes \\"worker-1\\" is forbidden: User \\"alice\\" cannot get resource \\"nodes/proxy\\" …". The node proxy is the nodes/proxy subresource', 'zh-CN': '403 "nodes "worker-1" is forbidden: User "alice" cannot get resource "nodes/proxy" …"。节点代理对应 nodes/proxy 子资源' } },
];

const LABEL_PRESETS: Preset[] = [
  { id: 'set', ok: true, title: { ja: 'worker-2 を disktype=ssd に', en: 'Set worker-2 disktype=ssd', 'zh-CN': '将 worker-2 的标签设为 disktype=ssd' }, explain: { ja: '200 でラベルが変わった Node 全体が返る。ボード上の worker-2 の disktype が ssd になり、下の「seed との差分」が黄色になる。disktype=ssd で選ぶ GET は 2 台を返すようになる', en: '200 with the whole updated Node. worker-2’s disktype on the board turns ssd and the seed diff below turns yellow. A GET selecting disktype=ssd now returns 2 nodes', 'zh-CN': '返回 200 和更新后的完整 Node。集群面板上 worker-2 的 disktype 变为 ssd，下方与初始配置的差异会以黄色标出。此后用 disktype=ssd 筛选的 GET 请求会返回 2 个节点' } },
  { id: 'bad', ok: false, title: { ja: '値に空白 ("fast ssd")', en: 'Space in the value ("fast ssd")', 'zh-CN': '标签值含空格（"fast ssd"）' }, explain: { ja: `422 Invalid "… ${LABEL_MSG} …"。ラベルの値は英数字と - _ . だけ`, en: `422 Invalid "… ${LABEL_MSG} …". Label values allow only alphanumerics and - _ .`, 'zh-CN': `422 Invalid "… ${LABEL_MSG} …"。标签值仅允许使用字母、数字及连字符（-）、下划线（_）和英文句点（.）` } },
];

type PodItem = { metadata: { name: string; namespace?: string }; spec?: { containers?: Array<{ resources?: { requests?: Record<string, string>; limits?: Record<string, string> } }> } };
type Usage = { name: string; cpuReq: number; cpuLim: number; memReq: number; memLim: number };
function usageOf(items: PodItem[]): Usage[] {
  return items.map((p) => {
    const cs = p.spec?.containers ?? [];
    const sum = (f: (r: { requests?: Record<string, string>; limits?: Record<string, string> }) => number) => cs.reduce((a, c) => a + f(c.resources ?? {}), 0);
    return {
      name: `${p.metadata.namespace ?? ''}/${p.metadata.name}`,
      cpuReq: sum((r) => milliCpu(r.requests?.cpu)),
      cpuLim: sum((r) => milliCpu(r.limits?.cpu)),
      memReq: sum((r) => bytes(r.requests?.memory)),
      memLim: sum((r) => bytes(r.limits?.memory)),
    };
  });
}

function Th({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <th className={`py-1 pr-2 ${className}`}>{children}</th>;
}

export function NodeBasics() {
  const cluster = useCluster();
  const now = useNow(1000);
  const [getId, setGetId] = useState('get');
  const [getNode, setGetNode] = useState('worker-1');
  const [fetched, setFetched] = useState<K8sObject | null>(null);
  const [listId, setListId] = useState('table');
  const [table, setTable] = useState<{ columns: Array<{ name: string; priority?: number }>; rows: Array<{ cells: unknown[] }> } | null>(null);
  const [kubeletId, setKubeletId] = useState('healthz');
  const [kubeletNode, setKubeletNode] = useState('worker-1');
  const [allocNode, setAllocNode] = useState('worker-1');
  const [allocPods, setAllocPods] = useState<{ node: string; items: PodItem[] } | null>(null);
  const [leaseNode, setLeaseNode] = useState('worker-1');
  const [labelId, setLabelId] = useState('set');
  const check = useRun();
  const [msg, setMsg] = useState<string | null>(null);

  const nodeName = getId === 'missing' ? 'worker-9' : getNode;
  const shown = fetched ?? getObject(cluster, 'Node', getNode) ?? null;
  const leases = listOf(cluster, 'Lease');

  const getSpec = kubeSpec({ label: t(`Node ${nodeName} を GET`, `GET Node ${nodeName}`, `GET Node ${nodeName}`), path: kpath(RES.nodes, nodeName), identity: getId === 'alice' ? 'alice' : 'admin' });
  const listSpec = kubeSpec({
    label: t('Node の一覧 (Table)', 'List Nodes (Table)', '列出 Node（Table）'),
    path: kpath(RES.nodes),
    identity: listId === 'alice' ? 'alice' : 'admin',
    accept: listId === 'alice' ? undefined : ACCEPT_TABLE,
    params: listId === 'workers' ? [{ key: 'labelSelector', value: '!node-role.kubernetes.io/control-plane', hint: t('このラベルを持たないノード', 'Nodes without this label', '查找没有此标签的节点') }] : undefined,
  });
  const kp = KUBELET_PRESETS.find((p) => p.id === kubeletId) ?? KUBELET_PRESETS[0];
  const kubeletSpec = kubeSpec({ label: t(`${kubeletNode} の kubelet に ${kp.path}`, `${kp.path} on ${kubeletNode}’s kubelet`, `访问 ${kubeletNode} 上 kubelet 的 ${kp.path}`), path: kpath(RES.nodes, kubeletNode, `proxy/${kp.path}`), identity: kp.alice ? 'alice' : 'admin', to: `kubelet/${kubeletNode}` });
  const allocSpec = kubeSpec({
    label: t(`${allocNode} 上の Pod (全 namespace)`, `Pods on ${allocNode} (all namespaces)`, `列出 ${allocNode} 上的 Pod（所有命名空间）`),
    path: '/api/v1/pods',
    params: [{ key: 'fieldSelector', value: `spec.nodeName=${allocNode},status.phase!=Succeeded,status.phase!=Failed`, hint: t('kubectl describe node が送るのと同じ条件 (終わった Pod は数えない)', 'The same filter kubectl describe node sends (finished Pods do not count)', '使用与 kubectl describe node 相同的筛选条件，排除已结束的 Pod') }],
  });
  const labelSpec = kubeSpec({
    label: t('worker-2 のラベル disktype を変更', 'Change label disktype on worker-2', '修改 worker-2 的 disktype 标签'),
    method: 'PATCH',
    path: kpath(RES.nodes, 'worker-2'),
    contentType: CT.merge,
    params: [{ key: 'fieldManager', value: 'playground' }],
    body: { metadata: { labels: { disktype: labelId === 'bad' ? 'fast ssd' : 'ssd' } } },
  });

  const allocNodeObj = getObject(cluster, 'Node', allocNode);
  const usage = allocPods ? usageOf(allocPods.items) : [];
  const total = usage.reduce((a, u) => ({ cpuReq: a.cpuReq + u.cpuReq, cpuLim: a.cpuLim + u.cpuLim, memReq: a.memReq + u.memReq, memLim: a.memLim + u.memLim }), { cpuReq: 0, cpuLim: 0, memReq: 0, memLim: 0 });
  const allocCpu = milliCpu(allocNodeObj?.status?.allocatable?.cpu);
  const allocMem = bytes(allocNodeObj?.status?.allocatable?.memory);

  const restoreDisktype = async () => {
    setMsg(null);
    try {
      await send(kubeSpec({ label: t('worker-2 の disktype を hdd (seed) に戻す', 'Restore worker-2 disktype to hdd (seed)', '将 worker-2 的 disktype 恢复为初始值 hdd'), method: 'PATCH', path: kpath(RES.nodes, 'worker-2'), contentType: CT.merge, params: [{ key: 'fieldManager', value: 'playground' }], body: { metadata: { labels: { disktype: 'hdd' } } } }));
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Page
      title={t('Node (ノード)', 'Node', 'Node（节点）')}
      lead={t(
        <>
          <p>
            Node は「Pod を動かすマシン」を表す API オブジェクトです。マシンそのものではなく、各マシンの <strong>kubelet</strong> (ノード上のエージェント) が自分を登録し、空き容量や健康状態を書き込み続ける<strong>報告書</strong>です。
          </p>
          <p>このページでやること:</p>
          <ul>
            <li>本物の worker-1 を GET して、各フィールドを誰が書いたかを読む</li>
            <li>kubelet にも HTTP で話しかける</li>
            <li>kubectl describe node の「Allocated resources」を自分で計算する</li>
            <li>ハートビートを眺める</li>
            <li>最後にノードのラベルを 1 つ書き換える</li>
          </ul>
        </>,
        <>
          <p>
            A Node is the API object for “a machine that runs Pods”. It is not the machine itself but a <strong>report</strong>: each machine’s <strong>kubelet</strong> (the agent on the node) registers itself and keeps writing its capacity and health.
          </p>
          <p>On this page you:</p>
          <ul>
            <li>GET the real worker-1 and read who wrote each field</li>
            <li>talk HTTP to the kubelet itself</li>
            <li>compute kubectl describe node’s “Allocated resources” yourself</li>
            <li>watch the heartbeats</li>
            <li>change one node label at the end</li>
          </ul>
        </>,
        <>
          <p>
            Node 是表示“运行 Pod 的机器”的 API 对象。每台机器上的 <strong>kubelet</strong>（节点代理）会注册自己，并持续更新 Node，<strong>报告</strong>机器的资源容量和健康状态。
          </p>
          <p>本页练习包括以下操作。</p>
          <ul>
            <li>通过 GET 读取真实的 worker-1，查看各字段由谁写入</li>
            <li>向 kubelet 发送 HTTP 请求</li>
            <li>计算 kubectl describe node 中的“Allocated resources”（已分配资源）</li>
            <li>观察心跳</li>
            <li>修改一个节点标签</li>
          </ul>
        </>,
      )}
    >
      <Card>
        <table className="w-full text-xs">
          <tbody>
            {(['Node', 'Lease'] as const).map((k) => (
              <tr key={k} className="border-b border-slate-100 align-top last:border-0">
                <td className="w-20 py-1 pr-2 font-mono font-semibold">{k}</td>
                <td className="py-1 pr-2">{tr(KIND_INFO[k].what)}</td>
                <td className="py-1 text-slate-600">{tr(KIND_INFO[k].actor)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Step n={1} title={t('本物の Node を読む (GET)', 'Read a real Node (GET)', '读取真实的 Node（GET）')} done={!!fetched}>
        <Lab
          presets={GET_PRESETS}
          value={getId}
          onChange={setGetId}
          spec={getSpec}
          sendLabel={t('GET', 'GET', 'GET')}
          onResult={(_e, json) => setFetched(json?.kind === 'Node' ? (json as unknown as K8sObject) : null)}
        >
          {getId === 'get' && <NodeSelect label={t('ノード', 'Node', 'Node')} value={getNode} onChange={(v) => { setGetNode(v); setFetched(null); }} />}
        </Lab>
        {shown && (
          <Card>
            <h3 className="mb-2 text-sm font-semibold">
              {t(`${shown.metadata.name} の解剖`, `Anatomy of ${shown.metadata.name}`, `查看 ${shown.metadata.name} 的字段`)}{' '}
              <Badge color={fetched ? 'green' : 'slate'}>{fetched ? t('GET の結果', 'from your GET', '来自本次 GET 响应') : t('ライブストアの値 (GET すると置き換わる)', 'live store (replaced by your GET)', '来自实时状态（发送 GET 后显示响应数据）')}</Badge>
            </h3>
            <FieldList
              rows={FIELDS.map((f) => ({
                term: <span className="break-all">{f.path}</span>,
                desc: (
                  <>
                    <span className="block font-mono break-all text-slate-700">{f.value(shown)}</span>
                    {tr(f.meaning)}
                  </>
                ),
                meta: <>{t('書く人: ', 'Written by: ', '写入方：')}{tr(f.writer)}</>,
              }))}
            />
            <div className="mt-3 grid gap-3">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <Th>{t('資源', 'Resource', '资源')}</Th>
                    <Th>capacity</Th>
                    <Th>allocatable</Th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {['cpu', 'memory', 'pods', 'ephemeral-storage'].map((r) => (
                    <tr key={r} className="border-b border-slate-100">
                      <td className="py-1 pr-2">{r}</td>
                      <td className="py-1 pr-2">{shown.status?.capacity?.[r] ?? '—'}</td>
                      <td className={`py-1 pr-2 ${shown.status?.capacity?.[r] !== shown.status?.allocatable?.[r] ? 'text-amber-700' : ''}`}>{shown.status?.allocatable?.[r] ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <Th>type</Th>
                    <Th>status</Th>
                    <Th>reason</Th>
                    <Th>lastHeartbeat</Th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {(shown.status?.conditions ?? []).map((c) => (
                    <tr key={c.type} className="border-b border-slate-100">
                      <td className="py-1 pr-2">{c.type}</td>
                      <td className={`py-1 pr-2 ${(c.type === 'Ready') === (c.status === 'True') ? 'text-emerald-700' : 'text-rose-700'}`}>{c.status}</td>
                      <td className="py-1 pr-2">{c.reason}</td>
                      <td className="py-1 pr-2">{age(c.lastHeartbeatTime, now)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Points
              className="mt-2 text-xs text-slate-600"
              items={[
                t('この環境では cpu・memory・pods は capacity = allocatable (予約なし)。ephemeral-storage だけ allocatable が小さい。3 台とも Docker VM を見ているので cpu 18 / memory 8122268Ki / pods 110', 'Here cpu, memory and pods have capacity = allocatable (nothing reserved); only ephemeral-storage is smaller. All three nodes see the Docker VM: cpu 18 / memory 8122268Ki / pods 110', '此处 cpu、memory 和 pods 的 capacity 与 allocatable 相等（没有预留），只有 ephemeral-storage 的 allocatable 较小。3 个节点都使用同一台 Docker 虚拟机的资源（cpu 18 / memory 8122268Ki / pods 110）'),
                t('conditions は MemoryPressure / DiskPressure / PIDPressure / Ready の 4 つ。Pressure は False が健康、Ready は True が健康。NetworkUnavailable はこのクラスタのノードには無い', 'The conditions are MemoryPressure / DiskPressure / PIDPressure / Ready. Pressures are healthy when False, Ready when True. NetworkUnavailable does not exist on this cluster’s nodes', '此处的节点状况包括 MemoryPressure、DiskPressure、PIDPressure 和 Ready。健康时，压力条件为 False，Ready 为 True。此集群的节点没有 NetworkUnavailable 条件'),
                t('managedFields (GET の応答で見える) は k3s では manager "k3s" (labels・podCIDR・status) と "playground" (あなたが変えた taints など) だけ。k3s は controller-manager と kubelet が 1 プロセスなので、上の「書く人」は Kubernetes の役割で書いている', 'managedFields (visible in the GET response) show only manager "k3s" (labels, podCIDR, status) and "playground" (taints etc. you changed). k3s runs controller-manager and kubelet in one process, so “Written by” above names the Kubernetes roles', 'GET 响应的 managedFields 只显示 "k3s"（标签、podCIDR、status）和 "playground"（本实验中修改的污点等）两个管理器。k3s 在同一个进程中运行 controller-manager 和 kubelet，因此上方的写入方按 Kubernetes 组件列出'),
              ]}
            />
          </Card>
        )}
      </Step>

      <Step n={2} title={t('一覧を kubectl get nodes の形で (Table)', 'List like kubectl get nodes (Table)', '按 kubectl get nodes 的方式列出节点（Table）')} done={!!table}>
        <Lab
          presets={LIST_PRESETS}
          value={listId}
          onChange={setListId}
          spec={listSpec}
          sendLabel={t('一覧 (GET)', 'List (GET)', '列出节点（GET）')}
          onResult={(_e, json) => setTable(json?.kind === 'Table' ? { columns: (json.columnDefinitions as Array<{ name: string; priority?: number }>) ?? [], rows: (json.rows as Array<{ cells: unknown[] }>) ?? [] } : null)}
        />
        {table && (
          <Card>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  {table.columns.map((c) => (
                    <Th key={c.name} className={c.priority ? 'text-slate-400' : ''}>
                      {c.name.toUpperCase()}
                    </Th>
                  ))}
                </tr>
              </thead>
              <tbody className="font-mono">
                {table.rows.map((r, i) => (
                  <tr key={i} className="border-b border-slate-100">
                    {r.cells.map((c, j) => (
                      <td key={j} className={`py-1 pr-2 ${table.columns[j]?.priority ? 'text-slate-400' : ''}`}>
                        {String(c)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <Note>{t('薄い列は priority 1 = kubectl get nodes -o wide のときだけ表示される列。ROLES は node-role.kubernetes.io/<role> ラベルから作られる', 'Faded columns have priority 1 = shown only with kubectl get nodes -o wide. ROLES comes from node-role.kubernetes.io/<role> labels', '浅色列的优先级为 1，仅在 kubectl get nodes -o wide 的输出中显示。ROLES 取自 node-role.kubernetes.io/<role> 标签')}</Note>
          </Card>
        )}
      </Step>

      <Step n={3} title={t('kubelet も HTTP サーバー (node proxy)', 'The kubelet is an HTTP server too (node proxy)', '通过节点代理访问 kubelet 的 HTTP 服务')}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              各ノードの kubelet は <code>:10250</code> で HTTPS を待ち受けています (status.daemonEndpoints)。ブラウザから直接は届かないので、API サーバーの <code>/api/v1/nodes/&lt;node&gt;/proxy/&lt;path&gt;</code> に中継してもらいます。kubelet
              は匿名アクセスを拒否し (authentication.anonymous false)、権限の確認を API サーバーに任せています (authorization Webhook)。
            </>,
            <>
              Each node’s kubelet listens for HTTPS on <code>:10250</code> (status.daemonEndpoints). The browser cannot reach it directly, so the API server relays via <code>/api/v1/nodes/&lt;node&gt;/proxy/&lt;path&gt;</code>. The kubelet refuses
              anonymous access (authentication.anonymous false) and leaves authorization to the API server (authorization Webhook).
            </>,
            <>
              每个节点上的 kubelet 在 <code>:10250</code> 端口监听 HTTPS 请求（status.daemonEndpoints）。浏览器无法直接连接该端口，因此 API 服务器通过 <code>/api/v1/nodes/&lt;node&gt;/proxy/&lt;path&gt;</code> 转发请求。kubelet 拒绝匿名访问（authentication.anonymous false），并把鉴权交给 API 服务器（authorization Webhook）。
            </>,
          )}
        </p>
        <Lab presets={KUBELET_PRESETS} value={kubeletId} onChange={setKubeletId} spec={kubeletSpec} sendLabel={t('GET', 'GET', 'GET')}>
          <NodeSelect label={t('ノード', 'Node', 'Node')} value={kubeletNode} onChange={setKubeletNode} />
        </Lab>
        <Points
          className="text-xs text-slate-600"
          items={[
            t('/proxy/pods は API サーバーの Pod 一覧ではなく、kubelet が手元で持っている Pod の一覧。/proxy/runningpods/ はランタイムで実際に動いているもの (名前・uid・イメージだけ)', '/proxy/pods is not the API server’s Pod list but the Pods the kubelet holds locally. /proxy/runningpods/ is what actually runs in the runtime (names, uid, images only)', '/proxy/pods 返回 kubelet 本地记录的 Pod。/proxy/runningpods/ 返回容器运行时中实际运行的 Pod，只包含名称、uid 和镜像'),
            t('/proxy/metrics も 200 で返るが、k3s では 1 プロセスなので kubelet_* のほかに apiserver_* などの指標も混ざる (約 300 KB)', '/proxy/metrics also returns 200, but in k3s (one process) it mixes apiserver_* and other metrics in with kubelet_* (about 300 KB)', '/proxy/metrics 也返回 200。由于 k3s 在同一个进程中运行多个组件，响应除了 kubelet_* 指标，还包含 apiserver_* 等指标（约 300 KB）'),
          ]}
        />
      </Step>

      <Step n={4} title={t('Allocated resources を自分で計算する', 'Compute “Allocated resources” yourself', '计算“Allocated resources”（已分配资源）')} done={!!allocPods}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              <code>kubectl describe node</code> は Node を GET したあと、そのノードの Pod を<strong>全 namespace</strong> から <code>fieldSelector</code> で取り、コンテナの <strong>requests</strong> を足して allocatable と比べています。スケジューラが「置けるか」を決めるのも、この requests の合計です (実際の使用量ではありません)。
            </>,
            <>
              <code>kubectl describe node</code> GETs the Node, then fetches that node’s Pods from <strong>every namespace</strong> with a <code>fieldSelector</code>, sums the containers’ <strong>requests</strong> and compares them with allocatable. The scheduler also decides “does it fit” from these summed requests (not actual usage).
            </>,
            <>
              <code>kubectl describe node</code> 先用 GET 读取 Node，再用 <code>fieldSelector</code> 从<strong>所有命名空间</strong>查询该节点上的 Pod。它汇总容器的 <strong>requests</strong>，再与 allocatable 对比。调度器也根据 requests 的总和判断可用资源是否足够。
            </>,
          )}
        </p>
        <Expectation ok>{t('200 で PodList。demo 以外 (kube-system など) の Pod も入る。requests の無い Pod は 0 として数える', '200 with a PodList that includes Pods outside demo (kube-system …). Pods without requests count as 0', '返回 200 和 PodList，其中也包含 demo 之外的 Pod（例如 kube-system 中的 Pod）。未设置 requests 的 Pod 按 0 计算')}</Expectation>
        <NodeSelect label={t('ノード', 'Node', 'Node')} value={allocNode} onChange={(v) => { setAllocNode(v); setAllocPods(null); }} />
        <HttpExchange spec={allocSpec} sendLabel={t('GET', 'GET', 'GET')} onResponse={(_e, json) => setAllocPods(json?.kind === 'PodList' ? { node: allocNode, items: (json.items as PodItem[]) ?? [] } : null)} />
        {allocPods && (
          <Card>
            <h3 className="mb-2 text-sm font-semibold">{t(`${allocPods.node} の Allocated resources (allocatable cpu ${allocNodeObj?.status?.allocatable?.cpu ?? '—'} / memory ${allocNodeObj?.status?.allocatable?.memory ?? '—'})`, `Allocated resources of ${allocPods.node} (allocatable cpu ${allocNodeObj?.status?.allocatable?.cpu ?? '—'} / memory ${allocNodeObj?.status?.allocatable?.memory ?? '—'})`, `${allocPods.node} 的已分配资源（allocatable cpu ${allocNodeObj?.status?.allocatable?.cpu ?? '—'} / memory ${allocNodeObj?.status?.allocatable?.memory ?? '—'}）`)}</h3>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <Th>Pod</Th>
                  <Th>{t('CPU Requests', 'CPU Requests', 'CPU 请求量')}</Th>
                  <Th>{t('CPU Limits', 'CPU Limits', 'CPU 限制值')}</Th>
                  <Th>{t('Memory Requests', 'Memory Requests', '内存请求量')}</Th>
                  <Th>{t('Memory Limits', 'Memory Limits', '内存限制值')}</Th>
                </tr>
              </thead>
              <tbody className="font-mono">
                {usage.map((u) => (
                  <tr key={u.name} className={`border-b border-slate-100 ${u.name.startsWith('demo/') ? '' : 'text-slate-500'}`}>
                    <td className="py-1 pr-2">{u.name}</td>
                    <td className="py-1 pr-2">{cpuText(u.cpuReq)}</td>
                    <td className="py-1 pr-2">{cpuText(u.cpuLim)}</td>
                    <td className="py-1 pr-2">{memText(u.memReq)}</td>
                    <td className="py-1 pr-2">{memText(u.memLim)}</td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <td className="py-1 pr-2">{t('合計', 'Total', '总计')}</td>
                  <td className="py-1 pr-2">{cpuText(total.cpuReq)} ({pct(total.cpuReq, allocCpu)})</td>
                  <td className="py-1 pr-2">{cpuText(total.cpuLim)} ({pct(total.cpuLim, allocCpu)})</td>
                  <td className="py-1 pr-2">{memText(total.memReq)} ({pct(total.memReq, allocMem)})</td>
                  <td className="py-1 pr-2">{memText(total.memLim)} ({pct(total.memLim, allocMem)})</td>
                </tr>
              </tbody>
            </table>
            <Note>
              {t(
                <>
                  パーセントは allocatable に対する割合で、kubectl と同じく切り捨て (160m / 18 → 0%)。limits の合計は 100% を超えてもよい (kubectl は "Total limits may be over 100 percent, i.e., overcommitted." と書く)。requests が allocatable の残りを超える Pod は <Link to="/nodes/scheduling">スケジューリング</Link> の「2 Insufficient cpu」のように Pending になる。
                </>,
                <>
                  Percentages are of allocatable, truncated like kubectl (160m / 18 → 0%). Summed limits may exceed 100% (kubectl writes "Total limits may be over 100 percent, i.e., overcommitted."). A Pod whose requests exceed what is left stays Pending, like “2 Insufficient cpu” on <Link to="/nodes/scheduling">Scheduling</Link>.
                </>,
                <>
                  百分比以 allocatable 为分母，和 kubectl 一样舍去小数部分（160m / 18 → 0%）。limits 的总和可以超过 100%（kubectl 会输出 "Total limits may be over 100 percent, i.e., overcommitted."）。如果 Pod 的 requests 超出剩余资源，Pod 会停在 Pending，例如<Link to="/nodes/scheduling">调度</Link>页面中的 "2 Insufficient cpu"。
                </>,
              )}
            </Note>
          </Card>
        )}
      </Step>

      <Step n={5} title={t('ハートビート: Lease と Ready', 'Heartbeats: Lease and Ready', '心跳与 Lease、Ready')}>
        <p className="text-sm text-slate-600">
          {t(
            'kubelet は 2 つの方法で「生きている」と伝えます。kube-node-lease namespace の Lease (ノードと同じ名前) の renewTime を約 10 秒ごとに更新し、Node の status は変化があったとき、何も無ければ約 5 分ごと (nodeStatusReportFrequency 5m0s) にだけ書きます。Node を毎回書き直すより小さな Lease の方が API サーバーに優しいからです。',
            'The kubelet says “alive” in two ways: it renews renewTime on a Lease (same name as the node) in the kube-node-lease namespace about every 10 s, and writes Node status only when something changes or otherwise about every 5 min (nodeStatusReportFrequency 5m0s). A small Lease is cheaper for the API server than rewriting the Node each time.',
            'kubelet 约每 10 秒更新一次 kube-node-lease 命名空间中同名 Lease 的 renewTime。当节点状态有变化时，kubelet 会写入 Node 的 status，否则约每 5 分钟写入一次（nodeStatusReportFrequency 5m0s）。更新小型 Lease 比每次重写 Node 更节省 API 服务器的资源。',
          )}
        </p>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <Th>{t('ノード', 'Node', 'Node')}</Th>
                <Th>Ready</Th>
                <Th>{t('Lease 更新から', 'Lease renewed', 'Lease 续约时间')}</Th>
                <Th>leaseDurationSeconds</Th>
                <Th>{t('Ready の lastHeartbeatTime から', 'Ready lastHeartbeatTime', 'Ready 的 lastHeartbeatTime')}</Th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {listOf(cluster, 'Node').map((n) => {
                const lease = leases.find((l) => l.spec?.holderIdentity === n.metadata.name || l.metadata.name === n.metadata.name);
                const ready = n.status?.conditions?.find((c) => c.type === 'Ready');
                return (
                  <tr key={n.metadata.name} className="border-b border-slate-100">
                    <td className="py-1 pr-2 font-semibold">{n.metadata.name}</td>
                    <td className={`py-1 pr-2 ${nodeReady(n) === 'True' ? 'text-emerald-700' : 'text-rose-700'}`}>{nodeReady(n)}</td>
                    <td className="py-1 pr-2">{age(lease?.spec?.renewTime, now)}</td>
                    <td className="py-1 pr-2">{lease?.spec?.leaseDurationSeconds ?? '—'}</td>
                    <td className="py-1 pr-2">{age(ready?.lastHeartbeatTime, now)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
        <Expectation ok>{t('200 で Lease。holderIdentity = ノード名、leaseDurationSeconds 40、ownerReferences は Node。何度か送ると renewTime が約 10 秒ずつ進む', '200 with the Lease: holderIdentity = node name, leaseDurationSeconds 40, ownerReferences the Node. Send a few times and renewTime moves by about 10 s', '返回 200 和 Lease，其中 holderIdentity 为节点名称，leaseDurationSeconds 为 40，ownerReferences 指向 Node。多发送几次请求，可看到 renewTime 约每 10 秒更新一次')}</Expectation>
        <NodeSelect label={t('ノード', 'Node', 'Node')} value={leaseNode} onChange={setLeaseNode} />
        <HttpExchange spec={kubeSpec({ label: t(`Lease ${leaseNode} を GET`, `GET Lease ${leaseNode}`, `GET Lease ${leaseNode}`), path: kpath(RES.leases, leaseNode, undefined, 'kube-node-lease') })} sendLabel={t('GET', 'GET', 'GET')} />
        <Callout kind="info">
          {t(
            <>
              Lease の更新が止まると、node-lifecycle-controller が約 50 秒後に Ready を Unknown にし、unreachable の taint を付けます。実際にノードを止める実験は <Link to="/nodes/failure">ノード障害</Link> で。
            </>,
            <>
              When the Lease stops being renewed, node-lifecycle-controller sets Ready to Unknown after about 50 s and adds the unreachable taints. Pause a node for real on <Link to="/nodes/failure">Node failure</Link>.
            </>,
            <>
              Lease 停止续约约 50 秒后，node-lifecycle-controller 会将 Ready 设为 Unknown，并添加 unreachable 污点。可在<Link to="/nodes/failure">节点故障</Link>页面实际暂停一个节点。
            </>,
          )}
        </Callout>
      </Step>

      <Step n={6} title={t('ノードにラベルを付ける (PATCH)', 'Label a node (PATCH)', '修改节点标签（PATCH）')} done={getObject(cluster, 'Node', 'worker-2')?.metadata.labels?.disktype === 'ssd'}>
        <p className="text-sm text-slate-600">
          {t(
            'ノードのラベルは nodeSelector・affinity・DaemonSet の対象選びに使われます。ラベルはあなたが書いてよいフィールドです。ここでは worker-2 の disktype を hdd から ssd に変えます (変えるのはこのラベル 1 つだけ)。',
            'Node labels feed nodeSelector, affinity and which nodes a DaemonSet targets, and they are yours to write. Here you change worker-2’s disktype from hdd to ssd (only this one label).',
            '节点标签用于匹配 nodeSelector 和亲和性规则，也影响 DaemonSet 选择哪些节点。此步骤只修改 worker-2 的 disktype 标签，将其从 hdd 改为 ssd。',
          )}
        </p>
        <NodeSeedDiff />
        <Lab
          presets={LABEL_PRESETS}
          value={labelId}
          onChange={setLabelId}
          spec={labelSpec}
          sendLabel={t('PATCH', 'PATCH', 'PATCH')}
          after={(last, entries) => (
            <>
              {entries.length > 0 && <SequenceDiagram entries={entries} />}
              <ChangeFeed since={last.since} kinds={['Node', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送请求后 通过 Watch 观察到的变更')} />
            </>
          )}
        />
        <Field label={t('確かめる: disktype=ssd のノードを選ぶ', 'Check: select nodes with disktype=ssd', '验证是否能选中带有 disktype=ssd 标签的节点')}>
          <HttpExchange
            spec={kubeSpec({ label: t('disktype=ssd のノード', 'Nodes with disktype=ssd', '带有 disktype=ssd 标签的节点'), path: kpath(RES.nodes), accept: ACCEPT_TABLE, params: [{ key: 'labelSelector', value: 'disktype=ssd' }] })}
            runId={check.runId}
            sendLabel={t('GET', 'GET', 'GET')}
            onResponse={check.finish}
          />
        </Field>
        <ClusterBoard filter={() => false} title={t('ノードのラベル (ライブ)', 'Node labels (live)', '节点标签（实时）')} />
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" small onClick={() => void restoreDisktype()}>
            {t('片付け: worker-2 の disktype を hdd に戻す', 'Clean up: set worker-2 disktype back to hdd', '清理并将 worker-2 的 disktype 恢复为 hdd')}
          </Button>
          <span className="text-xs text-slate-500">{t('このページが変えるのは worker-2 のラベル disktype だけ。ほかのノード・ラベル・taint には触らない', 'This page changes only label disktype on worker-2; other nodes, labels and taints are untouched', '此处只修改 worker-2 的 disktype 标签，其他节点、标签和污点均保持原样')}</span>
          {msg && <span className="text-xs text-rose-700">{msg}</span>}
        </div>
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean', '错误原因与处理方法')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <Th className="w-56">{t('エラー', 'Error', '错误')}</Th>
                <Th>{t('原因', 'Cause', '原因')}</Th>
                <Th className="w-64">{t('対処', 'Fix', '处理方法')}</Th>
              </tr>
            </thead>
            <tbody>
              {[
                ['403 cannot list resource "nodes" … at the cluster scope', t('Node はクラスタ全体のオブジェクト。namespace の RoleBinding では権限が届かない', 'Nodes are cluster-scoped; a namespace RoleBinding does not reach them', 'Node 的作用域是整个集群，命名空间内的 RoleBinding 无法授予对 Node 的访问权限'), t('ClusterRole + ClusterRoleBinding で nodes の get/list を与える', 'Grant get/list on nodes with a ClusterRole + ClusterRoleBinding', '使用 ClusterRole 和 ClusterRoleBinding 授予 nodes 的 get 和 list 权限')],
                ['403 cannot get resource "nodes/proxy"', t('kubelet への中継は nodes/proxy サブリソースの権限', 'Relaying to the kubelet needs the nodes/proxy subresource', '转发请求到 kubelet 需要 nodes/proxy 子资源的访问权限'), t('本当に必要な人にだけ与える (kubelet の全 API に届く)', 'Grant it only to those who really need it (it reaches the whole kubelet API)', '仅向确实需要的用户授予此权限，因为它可以访问 kubelet 的整个 API')],
                ['404 nodes "worker-9" not found', t('そのノードは登録されていない (proxy でも同じ)', 'No such node is registered (same via proxy)', '未注册对应的节点（通过代理访问时也会报错）'), t('kubectl get nodes で名前を確かめる', 'Check names with kubectl get nodes', '用 kubectl get nodes 核对名称')],
                ['404 page not found (text/plain)', t('kubelet にそのパスが無い。kubelet 自身の 404 がそのまま返る', 'The kubelet has no such path; its own 404 passes through', 'kubelet 没有该路径，API 服务器会直接转发 kubelet 的 404 响应'), t('healthz / configz / pods / stats/summary / metrics/resource を使う', 'Use healthz / configz / pods / stats/summary / metrics/resource', '使用 healthz、configz、pods、stats/summary 或 metrics/resource')],
                ['422 metadata.labels: Invalid value', t('ラベルの値・キーに使えない文字 (空白など)', 'Characters not allowed in a label value or key (spaces …)', '标签值或键含有不允许的字符（例如空格）'), t('英数字と - _ . にする', 'Use alphanumerics and - _ .', '使用字母、数字及连字符（-）、下划线（_）和英文句点（.）')],
              ].map(([err, cause, fix]) => (
                <tr key={err} className="border-b border-slate-100 align-top last:border-0">
                  <td className="py-1.5 pr-2 font-mono">{err}</td>
                  <td className="py-1.5 pr-2">{cause}</td>
                  <td className="py-1.5">{fix}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 查看相同的数据')}>
        <ul>
          <li>
            <code>kubectl get nodes -o wide -L topology.kubernetes.io/zone,disktype</code>
          </li>
          <li>
            <code>kubectl get node worker-1 -o yaml</code> — {t('Step 1 と同じ GET', 'the same GET as Step 1', '对应第 1 步的 GET 请求')}
          </li>
          <li>
            <code>kubectl describe node worker-1</code> — {t('Node・その上の Pod (全 namespace)・Event・Lease を GET して Allocated resources を出す', 'GETs the Node, its Pods (all namespaces), Events and Lease, and prints Allocated resources', '通过 GET 获取 Node、该节点上所有命名空间的 Pod、Event 和 Lease，并输出 Allocated resources')}
          </li>
          <li>
            <code>kubectl get --raw /api/v1/nodes/worker-1/proxy/stats/summary</code> — {t('Step 3 と同じ node proxy', 'the same node proxy as Step 3', '对应第 3 步的节点代理请求')}
          </li>
          <li>
            <code>kubectl -n kube-node-lease get lease</code>
          </li>
          <li>
            <code>kubectl label node worker-2 disktype=ssd --overwrite</code> — {t('Step 6 と同じ PATCH', 'the same PATCH as Step 6', '对应第 6 步的 PATCH 请求')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/nodes/taints', label: t('Taint と Toleration', 'Taints and tolerations', '污点和容忍度'), why: t('spec.taints で Pod を遠ざける', 'Keep Pods away with spec.taints', '通过 spec.taints 限制 Pod 在节点上运行') },
          { to: '/nodes/scheduling', label: t('スケジューリング', 'Scheduling', '调度'), why: t('ラベル・requests・taint からノードが決まる', 'Labels, requests and taints decide the node', '根据标签、资源请求和污点选择节点') },
          { to: '/nodes/maintenance', label: t('メンテナンス', 'Maintenance', '节点维护'), why: t('cordon と drain', 'cordon and drain', '禁止调度与腾空节点（cordon 和 drain）') },
          { to: '/nodes/failure', label: t('ノード障害', 'Node failure', '节点故障'), why: t('Lease が止まると何が起きるか', 'What happens when the Lease stops', '观察 Lease 停止续约后的变化') },
          { to: '/workloads/daemonsets', label: 'DaemonSet', why: t('ノードごとに 1 つ。ラベルで対象ノードが変わる', 'One per node; labels change which nodes', '每个目标节点上运行一个 Pod，节点标签决定哪些节点符合条件') },
        ]}
      />
    </Page>
  );
}
