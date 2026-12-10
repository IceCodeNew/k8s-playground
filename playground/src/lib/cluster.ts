// playground サーバーの informer (LIST + WATCH) が持つクラスタの状態を SSE で受け取り、画面のライブ表示に使う。
// 名前空間 demo のオブジェクトと、ノード・ノードの Lease・ノードについての Event・CRD websites.example.com が入る。
import { useSyncExternalStore } from 'react';

type OwnerRef = { apiVersion?: string; kind: string; name: string; uid: string; controller?: boolean };
export type Condition = { type: string; status: string; reason?: string; message?: string; lastTransitionTime?: string; lastHeartbeatTime?: string };
export type Taint = { key: string; value?: string; effect: string; timeAdded?: string };
type ContainerState = { waiting?: { reason?: string; message?: string }; running?: { startedAt?: string }; terminated?: { reason?: string; exitCode?: number; message?: string } };
export type ContainerStatus = { name: string; ready?: boolean; started?: boolean; restartCount?: number; image?: string; state?: ContainerState; lastState?: ContainerState };
export type Toleration = { key?: string; operator?: string; value?: string; effect?: string; tolerationSeconds?: number };

export type K8sObject = {
  apiVersion?: string;
  kind: string;
  metadata: {
    name: string;
    namespace?: string;
    uid?: string;
    resourceVersion?: string;
    generation?: number;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    ownerReferences?: OwnerRef[];
    creationTimestamp?: string;
    deletionTimestamp?: string;
    finalizers?: string[];
  };
  spec?: {
    nodeName?: string;
    replicas?: number;
    unschedulable?: boolean;
    taints?: Taint[];
    selector?: Record<string, string> | { matchLabels?: Record<string, string>; matchExpressions?: Array<{ key: string; operator: string; values?: string[] }> };
    nodeSelector?: Record<string, string>;
    holderIdentity?: string;
    renewTime?: string;
    leaseDurationSeconds?: number;
    type?: string;
    clusterIP?: string;
    ports?: Array<{ name?: string; port?: number; targetPort?: number | string; nodePort?: number }>;
    containers?: Array<{ name: string; image?: string; args?: string[]; command?: string[]; resources?: { requests?: Record<string, string>; limits?: Record<string, string> } }>;
    /** restartPolicy: 'Always' の init コンテナはサイドカー */
    initContainers?: Array<{ name: string; image?: string; restartPolicy?: string }>;
    tolerations?: Toleration[];
    serviceAccountName?: string;
    /** StatefulSet: Pod ごとの DNS 名に使う headless Service */
    serviceName?: string;
    podManagementPolicy?: string;
    /** PersistentVolume: 結ばれている PVC / PersistentVolumeClaim: 結ばれている PV */
    claimRef?: { namespace?: string; name?: string };
    volumeName?: string;
    storageClassName?: string;
    /** CronJob */
    schedule?: string;
    suspend?: boolean;
    /** PodDisruptionBudget */
    minAvailable?: number | string;
    maxUnavailable?: number | string;
    [k: string]: unknown;
  };
  status?: {
    phase?: string;
    conditions?: Condition[];
    containerStatuses?: ContainerStatus[];
    initContainerStatuses?: ContainerStatus[];
    qosClass?: string;
    hostIP?: string;
    /** Node */
    capacity?: Record<string, string>;
    allocatable?: Record<string, string>;
    podIP?: string;
    replicas?: number;
    readyReplicas?: number;
    updatedReplicas?: number;
    availableReplicas?: number;
    observedGeneration?: number;
    [k: string]: unknown;
  };
  // events.k8s.io/v1 Event
  reason?: string;
  note?: string;
  type?: string;
  eventTime?: string;
  regarding?: { kind?: string; name?: string; namespace?: string };
  reportingController?: string;
  reportingInstance?: string;
  series?: { count?: number; lastObservedTime?: string };
  deprecatedCount?: number;
  deprecatedLastTimestamp?: string;
  // discovery.k8s.io/v1 EndpointSlice
  endpoints?: Array<{ addresses?: string[]; conditions?: { ready?: boolean; serving?: boolean; terminating?: boolean }; nodeName?: string; targetRef?: { kind?: string; name?: string } }> | null;
  // ConfigMap / Secret
  data?: Record<string, string>;
  // RBAC
  rules?: Array<{ apiGroups?: string[]; resources?: string[]; verbs?: string[]; resourceNames?: string[] }>;
  subjects?: Array<{ kind: string; name: string; namespace?: string }>;
  roleRef?: { kind: string; name: string };
  [k: string]: unknown;
};

export type ChangeDetail =
  | { what: 'created'; owner?: { kind: string; name: string } }
  | { what: 'deleted' }
  | { what: 'bound'; node: string }
  | { what: 'ready'; ready: boolean }
  | { what: 'phase'; from?: string; to?: string }
  | { what: 'restarts'; count: number }
  | { what: 'terminating' }
  | { what: 'labels'; added: Record<string, string>; removed: string[] }
  | { what: 'owner'; from?: string; to?: string }
  | { what: 'replicas'; from?: number; to?: number }
  | { what: 'rsStatus'; ready: number; replicas: number }
  | { what: 'deployStatus'; updated: number; ready: number; available: number; replicas: number }
  | { what: 'generation'; from?: number; to?: number }
  | { what: 'endpoints'; ready: string[]; notReady: string[] }
  | { what: 'event'; reason: string; note: string; type: string; regarding: { kind: string; name: string } }
  | { what: 'nodeReady'; status: string; reason?: string }
  | { what: 'taints'; taints: string[] }
  | { what: 'unschedulable'; value: boolean }
  | { what: 'finalizers'; finalizers: string[] }
  | { what: 'status' }
  /** ワークロードの status を 1 行にしたもの (フィールド名は API のまま) */
  | { what: 'counts'; text: string }
  /** WaitForFirstConsumer の PVC に、スケジューラが選んだノードを書いた */
  | { what: 'selectedNode'; node: string }
  | { what: 'modified' };

/** watch で見えた 1 つの変化 (サーバーの informer.ts と同じ形) */
export type Change = {
  id: string;
  ts: number;
  type: 'ADDED' | 'MODIFIED' | 'DELETED';
  kind: string;
  namespace?: string;
  name: string;
  /** 書き込んだと推定されるコンポーネント (レーン名) */
  actor: string;
  /** managedFields の manager */
  manager?: string;
  details: ChangeDetail[];
};

export type ClusterState = {
  /** key: "<Kind>/<namespace>/<name>" */
  objects: Record<string, K8sObject>;
  changes: Change[];
  sync: Record<string, { synced: boolean; error?: string }>;
  connected: boolean;
};

let state: ClusterState = { objects: {}, changes: [], sync: {}, connected: false };
const listeners = new Set<() => void>();
let started = false;
let pending = false;

function emit() {
  // watch のイベントはまとめて来るので、描画は 1 フレームに 1 回
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    listeners.forEach((l) => l());
  });
}

function start() {
  if (started) return;
  started = true;
  const es = new EventSource('/api/cluster/stream');
  es.addEventListener('snapshot', (ev) => {
    const snap = JSON.parse((ev as MessageEvent<string>).data) as Omit<ClusterState, 'connected'>;
    state = { objects: snap.objects, changes: snap.changes, sync: snap.sync, connected: true };
    emit();
  });
  es.addEventListener('upsert', (ev) => {
    const { key, obj } = JSON.parse((ev as MessageEvent<string>).data) as { key: string; obj: K8sObject };
    state = { ...state, objects: { ...state.objects, [key]: obj } };
    emit();
  });
  es.addEventListener('delete', (ev) => {
    const { key } = JSON.parse((ev as MessageEvent<string>).data) as { key: string };
    const { [key]: _gone, ...rest } = state.objects;
    state = { ...state, objects: rest };
    emit();
  });
  es.addEventListener('change', (ev) => {
    const c = JSON.parse((ev as MessageEvent<string>).data) as Change;
    state = { ...state, changes: [...state.changes.slice(-399), c] };
    emit();
  });
  es.addEventListener('sync', (ev) => {
    const { kind, ...s } = JSON.parse((ev as MessageEvent<string>).data) as { kind: string; synced: boolean; error?: string };
    state = { ...state, sync: { ...state.sync, [kind]: s } };
    emit();
  });
  es.onerror = () => {
    state = { ...state, connected: false };
    emit();
  };
}

function subscribe(cb: () => void) {
  start();
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** クラスタの状態 (ライブ)。変化があると再描画される */
export function useCluster(): ClusterState {
  return useSyncExternalStore(subscribe, () => state);
}

/** 種類ごとの一覧 (名前順) */
export function listOf(s: ClusterState, kind: string): K8sObject[] {
  return Object.entries(s.objects)
    .filter(([k]) => k.startsWith(kind + '/'))
    .map(([, o]) => o)
    .sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
}

export function getObject(s: ClusterState, kind: string, name: string, namespace?: string): K8sObject | undefined {
  const ns = namespace ?? (kind === 'Node' || kind === 'CustomResourceDefinition' ? '' : 'demo');
  return s.objects[`${kind}/${ns}/${name}`];
}

/** 持ち主 (controller: true の ownerReference) */
export function ownerOf(o: K8sObject): OwnerRef | undefined {
  return o.metadata.ownerReferences?.find((r) => r.controller) ?? o.metadata.ownerReferences?.[0];
}

export function podReady(pod: K8sObject): boolean {
  return !!pod.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True');
}

export function podRestarts(pod: K8sObject): number {
  return (pod.status?.containerStatuses ?? []).reduce((n, c) => n + (c.restartCount ?? 0), 0);
}

/** kubectl get pods の STATUS 列に近いもの */
export function podStatusText(pod: K8sObject): string {
  if (pod.metadata.deletionTimestamp) return 'Terminating';
  // init コンテナ: kubectl と同じく、まだ終わっていない最初のものを見る (起動済みのサイドカーは済んだものとして数える)
  const initSpecs = pod.spec?.initContainers ?? [];
  const inits = pod.status?.initContainerStatuses ?? [];
  for (let i = 0; i < inits.length; i++) {
    const c = inits[i];
    const sidecar = initSpecs.find((s) => s.name === c.name)?.restartPolicy === 'Always';
    if (c.state?.terminated?.exitCode === 0 || (sidecar && c.started)) continue;
    if (c.state?.terminated) return c.state.terminated.reason ? `Init:${c.state.terminated.reason}` : `Init:ExitCode:${c.state.terminated.exitCode ?? '?'}`;
    if (c.state?.waiting?.reason && c.state.waiting.reason !== 'PodInitializing') return `Init:${c.state.waiting.reason}`;
    return `Init:${i}/${initSpecs.length}`;
  }
  for (const c of pod.status?.containerStatuses ?? []) {
    if (c.state?.waiting?.reason) return c.state.waiting.reason;
    if (c.state?.terminated?.reason) return c.state.terminated.reason;
  }
  const unschedulable = pod.status?.conditions?.find((c) => c.type === 'PodScheduled' && c.status === 'False');
  if (unschedulable) return 'Pending';
  return pod.status?.phase ?? 'Unknown';
}

export function nodeReady(node: K8sObject): 'True' | 'False' | 'Unknown' {
  const c = node.status?.conditions?.find((x) => x.type === 'Ready');
  return c?.status === 'True' ? 'True' : c?.status === 'False' ? 'False' : 'Unknown';
}

export function taintText(x: Taint): string {
  return `${x.key}${x.value ? `=${x.value}` : ''}:${x.effect}`;
}

/** 経過時間 (5s / 3m / 2h) */
export function age(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 120) return `${s}s`;
  if (s < 7200) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h`;
}
