import { useState, type ReactNode } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { NodeSeedDiff } from '../components/NodeSeedDiff';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Page, Section, Select, Step, useNow } from '../components/ui';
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

/** ✅/❌ ボタン → 予想 → HttpExchange → 結果。実験ごとに useRun を持つ */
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
      <div className="flex flex-wrap gap-2">
        {presets.map((p) => (
          <Button key={p.id} small variant={p.id === preset.id ? 'primary' : 'secondary'} onClick={() => onChange(p.id)}>
            {p.ok ? '✅' : '❌'} {tr(p.title)}
          </Button>
        ))}
      </div>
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
  { path: 'metadata.labels["kubernetes.io/hostname"]', value: label('kubernetes.io/hostname'), meaning: { ja: 'ノード名。Pod の分散 (topologyKey) にもよく使う', en: 'The node name; a common topologyKey for spreading' }, writer: { ja: 'kubelet (登録時)', en: 'kubelet (at registration)' } },
  { path: 'metadata.labels["kubernetes.io/arch" / "kubernetes.io/os"]', value: (n) => `${label('kubernetes.io/arch')(n)} / ${label('kubernetes.io/os')(n)}`, meaning: { ja: 'CPU アーキテクチャと OS。マルチアーキのクラスタで nodeSelector に使う', en: 'CPU architecture and OS; used in nodeSelector on mixed clusters' }, writer: { ja: 'kubelet (登録時)', en: 'kubelet (at registration)' } },
  { path: 'metadata.labels["node.kubernetes.io/instance-type"]', value: label('node.kubernetes.io/instance-type'), meaning: { ja: 'マシンの種類。クラウドなら m5.large など。k3s では "k3s"', en: 'Machine type (m5.large on a cloud); "k3s" here' }, writer: { ja: 'クラウドコントローラ (k3s では内蔵の cloud-node-controller)', en: 'Cloud controller (k3s’s built-in cloud-node-controller)' } },
  { path: 'metadata.labels["topology.kubernetes.io/zone"]', value: label('topology.kubernetes.io/zone'), meaning: { ja: 'ゾーン。Pod にも割り当て時にコピーされる', en: 'Zone; copied onto Pods when they are bound' }, writer: { ja: 'この環境では k3s の --node-label (annotation k3s.io/node-args に残る)。クラウドではクラウドコントローラ', en: 'Here the k3s --node-label flag (kept in annotation k3s.io/node-args); on a cloud, the cloud controller' } },
  { path: 'metadata.labels["node-role.kubernetes.io/…"]', value: (n) => Object.keys(n.metadata.labels ?? {}).find((k) => k.startsWith('node-role.kubernetes.io/'))?.replace('node-role.kubernetes.io/', '') ?? t('(なし)', '(none)'), meaning: { ja: 'kubectl get nodes の ROLES 列はこのラベルから作られる。ワーカーには無いので <none>', en: 'kubectl get nodes builds ROLES from this label; workers have none, so <none>' }, writer: { ja: 'k3s (サーバーノードだけ)', en: 'k3s (server nodes only)' } },
  { path: 'spec.podCIDR(s)', value: (n) => String((n.spec?.podCIDRs as string[] | undefined)?.join(', ') ?? n.spec?.podCIDR ?? '—'), meaning: { ja: 'このノードの Pod に配る IP の範囲', en: 'The IP range handed to Pods on this node' }, writer: { ja: 'kube-controller-manager (node-ipam)', en: 'kube-controller-manager (node-ipam)' } },
  { path: 'spec.providerID', value: (n) => String(n.spec?.providerID ?? '—'), meaning: { ja: 'クラウド側のマシン ID', en: 'The machine ID on the provider side' }, writer: { ja: 'クラウドコントローラ', en: 'Cloud controller' } },
  { path: 'spec.taints', value: (n) => (n.spec?.taints ?? []).map(taintText).join(', ') || '—', meaning: { ja: '「この条件を許容しない Pod は来るな」という印', en: '“Pods that do not tolerate this, stay away”' }, writer: { ja: 'あなた / node-lifecycle-controller (unreachable・cordon)', en: 'You / node-lifecycle-controller (unreachable, cordon)' } },
  { path: 'spec.unschedulable', value: (n) => String(n.spec?.unschedulable ?? t('(無し = false)', '(absent = false)')), meaning: { ja: 'cordon。新しい Pod を置かない (今いる Pod はそのまま)', en: 'Cordon: no new Pods (existing ones stay)' }, writer: { ja: 'あなた (kubectl cordon / drain)', en: 'You (kubectl cordon / drain)' } },
  { path: 'status.capacity / allocatable', value: (n) => `cpu ${n.status?.capacity?.cpu ?? '—'}/${n.status?.allocatable?.cpu ?? '—'} · pods ${n.status?.allocatable?.pods ?? '—'}`, meaning: { ja: 'マシンの総量 / そのうち Pod に使ってよい量。スケジューラは allocatable を見る', en: 'Machine total / the part Pods may use. The scheduler looks at allocatable' }, writer: { ja: 'kubelet', en: 'kubelet' } },
  { path: 'status.conditions', value: (n) => (n.status?.conditions ?? []).map((c) => `${c.type}=${c.status}`).join(' '), meaning: { ja: 'Ready と各種 Pressure。下の表を参照', en: 'Ready and the pressures; see the table below' }, writer: { ja: 'kubelet (Unknown にするのは node-lifecycle-controller)', en: 'kubelet (node-lifecycle-controller sets Unknown)' } },
  { path: 'status.addresses', value: (n) => (extra(n).addresses ?? []).map((a) => `${a.type} ${a.address}`).join(', '), meaning: { ja: 'ノードの IP とホスト名 (ExternalIP はこの環境には無い)', en: 'Node IPs and hostname (no ExternalIP here)' }, writer: { ja: 'kubelet', en: 'kubelet' } },
  { path: 'status.daemonEndpoints', value: (n) => `kubelet :${extra(n).daemonEndpoints?.kubeletEndpoint?.Port ?? '—'}`, meaning: { ja: 'kubelet の HTTPS ポート。Step 3 の node proxy はここに中継される', en: 'The kubelet’s HTTPS port; Step 3’s node proxy goes here' }, writer: { ja: 'kubelet', en: 'kubelet' } },
  { path: 'status.nodeInfo', value: (n) => { const i = extra(n).nodeInfo ?? {}; return `${String(i.kubeletVersion ?? '—')} · ${String(i.containerRuntimeVersion ?? '—')} · ${String(i.osImage ?? '—')} · ${String(i.kernelVersion ?? '—')} · ${String(i.architecture ?? '—')}`; }, meaning: { ja: 'kubelet・コンテナランタイム・OS・カーネルのバージョン', en: 'Versions of kubelet, container runtime, OS and kernel' }, writer: { ja: 'kubelet', en: 'kubelet' } },
  { path: 'status.images', value: (n) => t(`${extra(n).images?.length ?? '—'} 個`, `${extra(n).images?.length ?? '—'} images`), meaning: { ja: 'ノードに置いてあるイメージ (名前とサイズ)', en: 'Images present on the node (names and sizes)' }, writer: { ja: 'kubelet', en: 'kubelet' } },
];

const GET_PRESETS: Preset[] = [
  { id: 'get', ok: true, title: { ja: 'admin で Node を 1 つ GET', en: 'GET one Node as admin' }, explain: { ja: '200 で Node が返る。ラベル・spec・status (capacity / allocatable / conditions / addresses / nodeInfo / images) が全部入っている', en: '200 with the Node: labels, spec and status (capacity / allocatable / conditions / addresses / nodeInfo / images)' } },
  { id: 'alice', ok: false, title: { ja: 'alice で GET', en: 'GET as alice' }, explain: { ja: '403 Forbidden "nodes \\"worker-1\\" is forbidden: User \\"alice\\" cannot get resource \\"nodes\\" in API group \\"\\" at the cluster scope"。Node はクラスタ全体のオブジェクトで、demo の RoleBinding (edit) では読めない', en: '403 Forbidden "nodes \\"worker-1\\" is forbidden: User \\"alice\\" cannot get resource \\"nodes\\" in API group \\"\\" at the cluster scope". Nodes are cluster-scoped; the edit RoleBinding in demo does not cover them' } },
  { id: 'missing', ok: false, title: { ja: '無いノード worker-9', en: 'Missing node worker-9' }, explain: { ja: '404 NotFound "nodes \\"worker-9\\" not found"', en: '404 NotFound "nodes \\"worker-9\\" not found"' } },
];

const LIST_PRESETS: Preset[] = [
  { id: 'table', ok: true, title: { ja: '表 (Table) で一覧', en: 'List as a Table' }, explain: { ja: '200 で kind: Table。列は Name / Status / Roles / Age / Version (+ -o wide で Internal-IP / External-IP / OS-Image / Kernel-Version / Container-Runtime)。列も中身もサーバーが決める', en: '200 with kind: Table. Columns Name / Status / Roles / Age / Version (+ with -o wide: Internal-IP / External-IP / OS-Image / Kernel-Version / Container-Runtime). The server decides columns and cells' } },
  { id: 'workers', ok: true, title: { ja: 'ワーカーだけ (labelSelector)', en: 'Workers only (labelSelector)' }, explain: { ja: '200。!node-role.kubernetes.io/control-plane (このラベルが無いもの) → worker-1, worker-2', en: '200. !node-role.kubernetes.io/control-plane (label absent) → worker-1, worker-2' } },
  { id: 'alice', ok: false, title: { ja: 'alice で一覧', en: 'List as alice' }, explain: { ja: '403 "nodes is forbidden: User \\"alice\\" cannot list resource \\"nodes\\" in API group \\"\\" at the cluster scope"', en: '403 "nodes is forbidden: User \\"alice\\" cannot list resource \\"nodes\\" in API group \\"\\" at the cluster scope"' } },
];

type KubeletPreset = Preset & { path: string; alice?: boolean };
const KUBELET_PRESETS: KubeletPreset[] = [
  { id: 'healthz', path: 'healthz', ok: true, title: { ja: 'healthz', en: 'healthz' }, explain: { ja: '200 text/plain "ok"。?verbose を付けると ping / log / syncloop / device-plugin の各チェックが並ぶ', en: '200 text/plain "ok". Add ?verbose to see the ping / log / syncloop / device-plugin checks' } },
  { id: 'configz', path: 'configz', ok: true, title: { ja: 'configz (kubelet の設定)', en: 'configz (kubelet config)' }, explain: { ja: '200 で {"kubeletconfig": {kind: KubeletConfiguration, …}}。maxPods 110、nodeStatusUpdateFrequency 10s、nodeStatusReportFrequency 5m0s、nodeLeaseDurationSeconds 40 など', en: '200 with {"kubeletconfig": {kind: KubeletConfiguration, …}}: maxPods 110, nodeStatusUpdateFrequency 10s, nodeStatusReportFrequency 5m0s, nodeLeaseDurationSeconds 40, …' } },
  { id: 'pods', path: 'pods', ok: true, title: { ja: 'pods (kubelet が持つ Pod)', en: 'pods (the kubelet’s Pods)' }, explain: { ja: '200 で PodList。このノードの kubelet が動かしている Pod だけ、全 namespace 分 (kube-system も)', en: '200 with a PodList: only the Pods this kubelet runs, from every namespace (kube-system too)' } },
  { id: 'stats', path: 'stats/summary', ok: true, title: { ja: 'stats/summary (使用量)', en: 'stats/summary (usage)' }, explain: { ja: '200 で JSON。node.cpu.usageNanoCores・memory.workingSetBytes・fs・rlimit と、pods[] ごとの使用量。requests ではなく「実際に使っている量」', en: '200 with JSON: node.cpu.usageNanoCores, memory.workingSetBytes, fs, rlimit, and usage per pods[]. Actual usage, not requests' } },
  { id: 'resource', path: 'metrics/resource', ok: true, title: { ja: 'metrics/resource', en: 'metrics/resource' }, explain: { ja: '200 で Prometheus 形式のテキスト (node_cpu_usage_seconds_total, pod_memory_working_set_bytes …)。metrics-server が集める元 (この環境では metrics-server は無効)', en: '200 with Prometheus text (node_cpu_usage_seconds_total, pod_memory_working_set_bytes …): what metrics-server scrapes (metrics-server is disabled here)' } },
  { id: 'spec', path: 'spec', ok: false, title: { ja: 'spec (無いパス)', en: 'spec (no such path)' }, explain: { ja: '404 text/plain "404 page not found"。kube の Status ではなく kubelet 自身の 404 がそのまま返る', en: '404 text/plain "404 page not found": not a kube Status but the kubelet’s own 404, passed through' } },
  { id: 'alice', path: 'healthz', alice: true, ok: false, title: { ja: 'alice で healthz', en: 'healthz as alice' }, explain: { ja: '403 "nodes \\"worker-1\\" is forbidden: User \\"alice\\" cannot get resource \\"nodes/proxy\\" …"。node proxy は nodes/proxy というサブリソースの権限', en: '403 "nodes \\"worker-1\\" is forbidden: User \\"alice\\" cannot get resource \\"nodes/proxy\\" …". The node proxy is the nodes/proxy subresource' } },
];

const LABEL_PRESETS: Preset[] = [
  { id: 'set', ok: true, title: { ja: 'worker-2 を disktype=ssd に', en: 'Set worker-2 disktype=ssd' }, explain: { ja: '200 でラベルが変わった Node 全体が返る。ボード上の worker-2 の disktype が ssd になり、下の「seed との差分」が黄色になる。disktype=ssd で選ぶ GET は 2 台を返すようになる', en: '200 with the whole updated Node. worker-2’s disktype on the board turns ssd and the seed diff below turns yellow. A GET selecting disktype=ssd now returns 2 nodes' } },
  { id: 'bad', ok: false, title: { ja: '値に空白 ("fast ssd")', en: 'Space in the value ("fast ssd")' }, explain: { ja: `422 Invalid "… ${LABEL_MSG} …"。ラベルの値は英数字と - _ . だけ`, en: `422 Invalid "… ${LABEL_MSG} …". Label values allow only alphanumerics and - _ .` } },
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

  const getSpec = kubeSpec({ label: t(`Node ${nodeName} を GET`, `GET Node ${nodeName}`), path: kpath(RES.nodes, nodeName), identity: getId === 'alice' ? 'alice' : 'admin' });
  const listSpec = kubeSpec({
    label: t('Node の一覧 (Table)', 'List Nodes (Table)'),
    path: kpath(RES.nodes),
    identity: listId === 'alice' ? 'alice' : 'admin',
    accept: listId === 'alice' ? undefined : ACCEPT_TABLE,
    params: listId === 'workers' ? [{ key: 'labelSelector', value: '!node-role.kubernetes.io/control-plane', hint: t('このラベルを持たないノード', 'Nodes without this label') }] : undefined,
  });
  const kp = KUBELET_PRESETS.find((p) => p.id === kubeletId) ?? KUBELET_PRESETS[0];
  const kubeletSpec = kubeSpec({ label: t(`${kubeletNode} の kubelet に ${kp.path}`, `${kp.path} on ${kubeletNode}’s kubelet`), path: kpath(RES.nodes, kubeletNode, `proxy/${kp.path}`), identity: kp.alice ? 'alice' : 'admin', to: `kubelet/${kubeletNode}` });
  const allocSpec = kubeSpec({
    label: t(`${allocNode} 上の Pod (全 namespace)`, `Pods on ${allocNode} (all namespaces)`),
    path: '/api/v1/pods',
    params: [{ key: 'fieldSelector', value: `spec.nodeName=${allocNode},status.phase!=Succeeded,status.phase!=Failed`, hint: t('kubectl describe node が送るのと同じ条件 (終わった Pod は数えない)', 'The same filter kubectl describe node sends (finished Pods do not count)') }],
  });
  const labelSpec = kubeSpec({
    label: t('worker-2 のラベル disktype を変更', 'Change label disktype on worker-2'),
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
      await send(kubeSpec({ label: t('worker-2 の disktype を hdd (seed) に戻す', 'Restore worker-2 disktype to hdd (seed)'), method: 'PATCH', path: kpath(RES.nodes, 'worker-2'), contentType: CT.merge, params: [{ key: 'fieldManager', value: 'playground' }], body: { metadata: { labels: { disktype: 'hdd' } } } }));
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Page
      title={t('Node (ノード)', 'Node')}
      lead={t(
        <>
          <p>
            Node は「Pod を動かすマシン」を表す API オブジェクトです。マシンそのものではなく、各マシンの <strong>kubelet</strong> (ノード上のエージェント) が自分を登録し、空き容量や健康状態を書き込み続ける<strong>報告書</strong>です。
          </p>
          <p>
            このページでは、本物の worker-1 を GET して各フィールドを誰が書いたかを読み、kubelet にも HTTP で話しかけ、kubectl describe node の「Allocated resources」を自分で計算し、ハートビートを眺めます。最後にノードのラベルを 1 つ書き換えます。
          </p>
        </>,
        <>
          <p>
            A Node is the API object for “a machine that runs Pods”. It is not the machine itself but a <strong>report</strong>: each machine’s <strong>kubelet</strong> (the agent on the node) registers itself and keeps writing its capacity and health.
          </p>
          <p>
            On this page you GET the real worker-1 and read who wrote each field, talk HTTP to the kubelet itself, compute kubectl describe node’s “Allocated resources” yourself and watch the heartbeats. At the end you change one node label.
          </p>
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

      <Step n={1} title={t('本物の Node を読む (GET)', 'Read a real Node (GET)')} done={!!fetched}>
        <Lab
          presets={GET_PRESETS}
          value={getId}
          onChange={setGetId}
          spec={getSpec}
          sendLabel={t('GET', 'GET')}
          onResult={(_e, json) => setFetched(json?.kind === 'Node' ? (json as unknown as K8sObject) : null)}
        >
          {getId === 'get' && <NodeSelect label={t('ノード', 'Node')} value={getNode} onChange={(v) => { setGetNode(v); setFetched(null); }} />}
        </Lab>
        {shown && (
          <Card>
            <h3 className="mb-2 text-sm font-semibold">
              {t(`${shown.metadata.name} の解剖`, `Anatomy of ${shown.metadata.name}`)}{' '}
              <Badge color={fetched ? 'green' : 'slate'}>{fetched ? t('GET の結果', 'from your GET') : t('ライブストアの値 (GET すると置き換わる)', 'live store (replaced by your GET)')}</Badge>
            </h3>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <Th className="w-64">{t('フィールド', 'Field')}</Th>
                  <Th>{t('いまの値', 'Value now')}</Th>
                  <Th>{t('意味', 'Meaning')}</Th>
                  <Th className="w-48">{t('書く人', 'Written by')}</Th>
                </tr>
              </thead>
              <tbody>
                {FIELDS.map((f) => (
                  <tr key={f.path} className="border-b border-slate-100 align-top">
                    <td className="py-1 pr-2 font-mono break-all">{f.path}</td>
                    <td className="py-1 pr-2 font-mono break-all text-slate-700">{f.value(shown)}</td>
                    <td className="py-1 pr-2">{tr(f.meaning)}</td>
                    <td className="py-1 pr-2 text-slate-600">{tr(f.writer)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <Th>{t('資源', 'Resource')}</Th>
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
            <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
              <li>{t('この環境では cpu・memory・pods は capacity = allocatable (予約なし)。ephemeral-storage だけ allocatable が小さい。3 台とも Docker VM を見ているので cpu 18 / memory 8122268Ki / pods 110', 'Here cpu, memory and pods have capacity = allocatable (nothing reserved); only ephemeral-storage is smaller. All three nodes see the Docker VM: cpu 18 / memory 8122268Ki / pods 110')}</li>
              <li>{t('conditions は MemoryPressure / DiskPressure / PIDPressure / Ready の 4 つ。Pressure は False が健康、Ready は True が健康。NetworkUnavailable はこのクラスタのノードには無い', 'The conditions are MemoryPressure / DiskPressure / PIDPressure / Ready. Pressures are healthy when False, Ready when True. NetworkUnavailable does not exist on this cluster’s nodes')}</li>
              <li>{t('managedFields (GET の応答で見える) は k3s では manager "k3s" (labels・podCIDR・status) と "playground" (あなたが変えた taints など) だけ。k3s は controller-manager と kubelet が 1 プロセスなので、上の「書く人」は Kubernetes の役割で書いている', 'managedFields (visible in the GET response) show only manager "k3s" (labels, podCIDR, status) and "playground" (taints etc. you changed). k3s runs controller-manager and kubelet in one process, so the “Written by” column names the Kubernetes roles')}</li>
            </ul>
          </Card>
        )}
      </Step>

      <Step n={2} title={t('一覧を kubectl get nodes の形で (Table)', 'List like kubectl get nodes (Table)')} done={!!table}>
        <Lab
          presets={LIST_PRESETS}
          value={listId}
          onChange={setListId}
          spec={listSpec}
          sendLabel={t('一覧 (GET)', 'List (GET)')}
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
            <p className="mt-2 text-xs text-slate-500">{t('薄い列は priority 1 = kubectl get nodes -o wide のときだけ表示される列。ROLES は node-role.kubernetes.io/<role> ラベルから作られる', 'Faded columns have priority 1 = shown only with kubectl get nodes -o wide. ROLES comes from node-role.kubernetes.io/<role> labels')}</p>
          </Card>
        )}
      </Step>

      <Step n={3} title={t('kubelet も HTTP サーバー (node proxy)', 'The kubelet is an HTTP server too (node proxy)')}>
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
          )}
        </p>
        <Lab presets={KUBELET_PRESETS} value={kubeletId} onChange={setKubeletId} spec={kubeletSpec} sendLabel={t('GET', 'GET')}>
          <NodeSelect label={t('ノード', 'Node')} value={kubeletNode} onChange={setKubeletNode} />
        </Lab>
        <ul className="list-disc space-y-1 pl-5 text-xs text-slate-600">
          <li>{t('/proxy/pods は API サーバーの Pod 一覧ではなく、kubelet が手元で持っている Pod の一覧。/proxy/runningpods/ はランタイムで実際に動いているもの (名前・uid・イメージだけ)', '/proxy/pods is not the API server’s Pod list but the Pods the kubelet holds locally. /proxy/runningpods/ is what actually runs in the runtime (names, uid, images only)')}</li>
          <li>{t('/proxy/metrics も 200 で返るが、k3s では 1 プロセスなので kubelet_* のほかに apiserver_* などの指標も混ざる (約 300 KB)', '/proxy/metrics also returns 200, but in k3s (one process) it mixes apiserver_* and other metrics in with kubelet_* (about 300 KB)')}</li>
        </ul>
      </Step>

      <Step n={4} title={t('Allocated resources を自分で計算する', 'Compute “Allocated resources” yourself')} done={!!allocPods}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              <code>kubectl describe node</code> は Node を GET したあと、そのノードの Pod を<strong>全 namespace</strong> から <code>fieldSelector</code> で取り、コンテナの <strong>requests</strong> を足して allocatable と比べています。スケジューラが「置けるか」を決めるのも、この requests の合計です (実際の使用量ではありません)。
            </>,
            <>
              <code>kubectl describe node</code> GETs the Node, then fetches that node’s Pods from <strong>every namespace</strong> with a <code>fieldSelector</code>, sums the containers’ <strong>requests</strong> and compares them with allocatable. The scheduler also decides “does it fit” from these summed requests (not actual usage).
            </>,
          )}
        </p>
        <Expectation ok>{t('200 で PodList。demo 以外 (kube-system など) の Pod も入る。requests の無い Pod は 0 として数える', '200 with a PodList that includes Pods outside demo (kube-system …). Pods without requests count as 0')}</Expectation>
        <NodeSelect label={t('ノード', 'Node')} value={allocNode} onChange={(v) => { setAllocNode(v); setAllocPods(null); }} />
        <HttpExchange spec={allocSpec} sendLabel={t('GET', 'GET')} onResponse={(_e, json) => setAllocPods(json?.kind === 'PodList' ? { node: allocNode, items: (json.items as PodItem[]) ?? [] } : null)} />
        {allocPods && (
          <Card>
            <h3 className="mb-2 text-sm font-semibold">{t(`${allocPods.node} の Allocated resources (allocatable cpu ${allocNodeObj?.status?.allocatable?.cpu ?? '—'} / memory ${allocNodeObj?.status?.allocatable?.memory ?? '—'})`, `Allocated resources of ${allocPods.node} (allocatable cpu ${allocNodeObj?.status?.allocatable?.cpu ?? '—'} / memory ${allocNodeObj?.status?.allocatable?.memory ?? '—'})`)}</h3>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <Th>Pod</Th>
                  <Th>CPU Requests</Th>
                  <Th>CPU Limits</Th>
                  <Th>Memory Requests</Th>
                  <Th>Memory Limits</Th>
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
                  <td className="py-1 pr-2">{t('合計', 'Total')}</td>
                  <td className="py-1 pr-2">{cpuText(total.cpuReq)} ({pct(total.cpuReq, allocCpu)})</td>
                  <td className="py-1 pr-2">{cpuText(total.cpuLim)} ({pct(total.cpuLim, allocCpu)})</td>
                  <td className="py-1 pr-2">{memText(total.memReq)} ({pct(total.memReq, allocMem)})</td>
                  <td className="py-1 pr-2">{memText(total.memLim)} ({pct(total.memLim, allocMem)})</td>
                </tr>
              </tbody>
            </table>
            <p className="mt-2 text-xs text-slate-500">
              {t(
                <>
                  パーセントは allocatable に対する割合で、kubectl と同じく切り捨て (160m / 18 → 0%)。limits の合計は 100% を超えてもよい (kubectl は "Total limits may be over 100 percent, i.e., overcommitted." と書く)。requests が allocatable の残りを超える Pod は <Link to="/nodes/scheduling">スケジューリング</Link> の「2 Insufficient cpu」のように Pending になる。
                </>,
                <>
                  Percentages are of allocatable, truncated like kubectl (160m / 18 → 0%). Summed limits may exceed 100% (kubectl writes "Total limits may be over 100 percent, i.e., overcommitted."). A Pod whose requests exceed what is left stays Pending, like “2 Insufficient cpu” on <Link to="/nodes/scheduling">Scheduling</Link>.
                </>,
              )}
            </p>
          </Card>
        )}
      </Step>

      <Step n={5} title={t('ハートビート: Lease と Ready', 'Heartbeats: Lease and Ready')}>
        <p className="text-sm text-slate-600">
          {t(
            'kubelet は 2 つの方法で「生きている」と伝えます。kube-node-lease namespace の Lease (ノードと同じ名前) の renewTime を約 10 秒ごとに更新し、Node の status は変化があったとき、何も無ければ約 5 分ごと (nodeStatusReportFrequency 5m0s) にだけ書きます。Node を毎回書き直すより小さな Lease の方が API サーバーに優しいからです。',
            'The kubelet says “alive” in two ways: it renews renewTime on a Lease (same name as the node) in the kube-node-lease namespace about every 10 s, and writes Node status only when something changes or otherwise about every 5 min (nodeStatusReportFrequency 5m0s). A small Lease is cheaper for the API server than rewriting the Node each time.',
          )}
        </p>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <Th>{t('ノード', 'Node')}</Th>
                <Th>Ready</Th>
                <Th>{t('Lease 更新から', 'Lease renewed')}</Th>
                <Th>leaseDurationSeconds</Th>
                <Th>{t('Ready の lastHeartbeatTime から', 'Ready lastHeartbeatTime')}</Th>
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
        <Expectation ok>{t('200 で Lease。holderIdentity = ノード名、leaseDurationSeconds 40、ownerReferences は Node。何度か送ると renewTime が約 10 秒ずつ進む', '200 with the Lease: holderIdentity = node name, leaseDurationSeconds 40, ownerReferences the Node. Send a few times and renewTime moves by about 10 s')}</Expectation>
        <NodeSelect label={t('ノード', 'Node')} value={leaseNode} onChange={setLeaseNode} />
        <HttpExchange spec={kubeSpec({ label: t(`Lease ${leaseNode} を GET`, `GET Lease ${leaseNode}`), path: kpath(RES.leases, leaseNode, undefined, 'kube-node-lease') })} sendLabel={t('GET', 'GET')} />
        <Callout kind="info">
          {t(
            <>
              Lease の更新が止まると、node-lifecycle-controller が約 50 秒後に Ready を Unknown にし、unreachable の taint を付けます。実際にノードを止める実験は <Link to="/nodes/failure">ノード障害</Link> で。
            </>,
            <>
              When the Lease stops being renewed, node-lifecycle-controller sets Ready to Unknown after about 50 s and adds the unreachable taints. Pause a node for real on <Link to="/nodes/failure">Node failure</Link>.
            </>,
          )}
        </Callout>
      </Step>

      <Step n={6} title={t('ノードにラベルを付ける (PATCH)', 'Label a node (PATCH)')} done={getObject(cluster, 'Node', 'worker-2')?.metadata.labels?.disktype === 'ssd'}>
        <p className="text-sm text-slate-600">
          {t(
            'ノードのラベルは nodeSelector・affinity・DaemonSet の対象選びに使われます。ラベルはあなたが書いてよいフィールドです。ここでは worker-2 の disktype を hdd から ssd に変えます (変えるのはこのラベル 1 つだけ)。',
            'Node labels feed nodeSelector, affinity and which nodes a DaemonSet targets, and they are yours to write. Here you change worker-2’s disktype from hdd to ssd (only this one label).',
          )}
        </p>
        <NodeSeedDiff />
        <Lab
          presets={LABEL_PRESETS}
          value={labelId}
          onChange={setLabelId}
          spec={labelSpec}
          sendLabel={t('PATCH', 'PATCH')}
          after={(last, entries) => (
            <>
              {entries.length > 0 && <SequenceDiagram entries={entries} />}
              <ChangeFeed since={last.since} kinds={['Node', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />
            </>
          )}
        />
        <Field label={t('確かめる: disktype=ssd のノードを選ぶ', 'Check: select nodes with disktype=ssd')}>
          <HttpExchange
            spec={kubeSpec({ label: t('disktype=ssd のノード', 'Nodes with disktype=ssd'), path: kpath(RES.nodes), accept: ACCEPT_TABLE, params: [{ key: 'labelSelector', value: 'disktype=ssd' }] })}
            runId={check.runId}
            sendLabel={t('GET', 'GET')}
            onResponse={check.finish}
          />
        </Field>
        <ClusterBoard filter={() => false} title={t('ノードのラベル (ライブ)', 'Node labels (live)')} />
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" small onClick={() => void restoreDisktype()}>
            {t('片付け: worker-2 の disktype を hdd に戻す', 'Clean up: set worker-2 disktype back to hdd')}
          </Button>
          <span className="text-xs text-slate-500">{t('このページが変えるのは worker-2 のラベル disktype だけ。ほかのノード・ラベル・taint には触らない', 'This page changes only label disktype on worker-2; other nodes, labels and taints are untouched')}</span>
          {msg && <span className="text-xs text-rose-700">{msg}</span>}
        </div>
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <Th className="w-56">{t('エラー', 'Error')}</Th>
                <Th>{t('原因', 'Cause')}</Th>
                <Th className="w-64">{t('対処', 'Fix')}</Th>
              </tr>
            </thead>
            <tbody>
              {[
                ['403 cannot list resource "nodes" … at the cluster scope', t('Node はクラスタ全体のオブジェクト。namespace の RoleBinding では権限が届かない', 'Nodes are cluster-scoped; a namespace RoleBinding does not reach them'), t('ClusterRole + ClusterRoleBinding で nodes の get/list を与える', 'Grant get/list on nodes with a ClusterRole + ClusterRoleBinding')],
                ['403 cannot get resource "nodes/proxy"', t('kubelet への中継は nodes/proxy サブリソースの権限', 'Relaying to the kubelet needs the nodes/proxy subresource'), t('本当に必要な人にだけ与える (kubelet の全 API に届く)', 'Grant it only to those who really need it (it reaches the whole kubelet API)')],
                ['404 nodes "worker-9" not found', t('そのノードは登録されていない (proxy でも同じ)', 'No such node is registered (same via proxy)'), t('kubectl get nodes で名前を確かめる', 'Check names with kubectl get nodes')],
                ['404 page not found (text/plain)', t('kubelet にそのパスが無い。kubelet 自身の 404 がそのまま返る', 'The kubelet has no such path; its own 404 passes through'), t('healthz / configz / pods / stats/summary / metrics/resource を使う', 'Use healthz / configz / pods / stats/summary / metrics/resource')],
                ['422 metadata.labels: Invalid value', t('ラベルの値・キーに使えない文字 (空白など)', 'Characters not allowed in a label value or key (spaces …)'), t('英数字と - _ . にする', 'Use alphanumerics and - _ .')],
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

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl get nodes -o wide -L topology.kubernetes.io/zone,disktype</code>
          </li>
          <li>
            <code>kubectl get node worker-1 -o yaml</code> — {t('Step 1 と同じ GET', 'the same GET as Step 1')}
          </li>
          <li>
            <code>kubectl describe node worker-1</code> — {t('Node・その上の Pod (全 namespace)・Event・Lease を GET して Allocated resources を出す', 'GETs the Node, its Pods (all namespaces), Events and Lease, and prints Allocated resources')}
          </li>
          <li>
            <code>kubectl get --raw /api/v1/nodes/worker-1/proxy/stats/summary</code> — {t('Step 3 と同じ node proxy', 'the same node proxy as Step 3')}
          </li>
          <li>
            <code>kubectl -n kube-node-lease get lease</code>
          </li>
          <li>
            <code>kubectl label node worker-2 disktype=ssd --overwrite</code> — {t('Step 6 と同じ PATCH', 'the same PATCH as Step 6')}
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/nodes/taints">{t('Taint と Toleration', 'Taints and tolerations')}</Link> — {t('spec.taints で Pod を遠ざける', 'Keep Pods away with spec.taints')}
          </li>
          <li>
            <Link to="/nodes/scheduling">{t('スケジューリング', 'Scheduling')}</Link> — {t('ラベル・requests・taint からノードが決まる', 'Labels, requests and taints decide the node')}
          </li>
          <li>
            <Link to="/nodes/maintenance">{t('メンテナンス', 'Maintenance')}</Link> — {t('cordon と drain', 'cordon and drain')}
          </li>
          <li>
            <Link to="/nodes/failure">{t('ノード障害', 'Node failure')}</Link> — {t('Lease が止まると何が起きるか', 'What happens when the Lease stops')}
          </li>
          <li>
            <Link to="/workloads/daemonsets">DaemonSet</Link> — {t('ノードごとに 1 つ。ラベルで対象ノードが変わる', 'One per node; labels change which nodes')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
