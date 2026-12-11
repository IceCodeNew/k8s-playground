import type { ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { config, TOKENS } from './config.ts';
import { traceLabel, type Text } from './i18n.ts';
import { kubeJson, KubeError, streamLines, withDefaults } from './kube.ts';
import { addEntry, currentRun } from './trace.ts';

// playground の informer。コントローラと同じように「LIST してから WATCH」でクラスタの状態を手元に持ち、
// 画面のライブ表示 (ノードと Pod のボード・関係マップ・変化のフィード) に SSE で配る。
// ここで張る LIST / WATCH は内部の配線なので HTTP トレースには出さない。代わりに、watch で見えた
// 「クラスタ内のコンポーネントが API に書いたこと」(Event オブジェクト、Pod の Ready の変化、EndpointSlice の更新) を
// kind: 'watch' のエントリとしてトレースに残し、シーケンス図にコントローラのレーンとして描く。

type OwnerRef = { apiVersion?: string; kind: string; name: string; uid: string; controller?: boolean };
type Condition = { type: string; status: string; reason?: string; message?: string };
type Taint = { key: string; value?: string; effect: string };

export type K8sObject = {
  apiVersion?: string;
  kind?: string;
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
    managedFields?: Array<{ manager?: string; operation?: string; time?: string; subresource?: string }>;
  };
  spec?: {
    nodeName?: string;
    /** PersistentVolume: 結ばれている PVC */
    claimRef?: { namespace?: string; name?: string };
    replicas?: number;
    unschedulable?: boolean;
    taints?: Taint[];
    group?: string;
    names?: unknown;
    scope?: string;
    versions?: Array<{ name: string; served?: boolean; storage?: boolean }>;
    [k: string]: unknown;
  };
  status?: {
    phase?: string;
    conditions?: Condition[];
    containerStatuses?: Array<{ restartCount?: number }>;
    replicas?: number;
    readyReplicas?: number;
    updatedReplicas?: number;
    availableReplicas?: number;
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
  deprecatedSource?: { component?: string; host?: string };
  // discovery.k8s.io/v1 EndpointSlice
  endpoints?: Array<{ addresses?: string[]; conditions?: { ready?: boolean; serving?: boolean; terminating?: boolean }; nodeName?: string; targetRef?: { kind?: string; name?: string } }> | null;
  // watch の ERROR イベントの Status
  code?: number;
  [k: string]: unknown;
};

type Source = { kind: string; path: string; optional?: boolean; keep?: (o: K8sObject) => boolean };

const ns = config.namespace;

const SOURCES: Source[] = [
  { kind: 'Node', path: '/api/v1/nodes' },
  { kind: 'Lease', path: '/apis/coordination.k8s.io/v1/namespaces/kube-node-lease/leases' },
  { kind: 'Pod', path: `/api/v1/namespaces/${ns}/pods` },
  { kind: 'ReplicaSet', path: `/apis/apps/v1/namespaces/${ns}/replicasets` },
  { kind: 'Deployment', path: `/apis/apps/v1/namespaces/${ns}/deployments` },
  { kind: 'StatefulSet', path: `/apis/apps/v1/namespaces/${ns}/statefulsets` },
  { kind: 'DaemonSet', path: `/apis/apps/v1/namespaces/${ns}/daemonsets` },
  { kind: 'ControllerRevision', path: `/apis/apps/v1/namespaces/${ns}/controllerrevisions` },
  { kind: 'Job', path: `/apis/batch/v1/namespaces/${ns}/jobs` },
  { kind: 'CronJob', path: `/apis/batch/v1/namespaces/${ns}/cronjobs` },
  { kind: 'Service', path: `/api/v1/namespaces/${ns}/services` },
  { kind: 'EndpointSlice', path: `/apis/discovery.k8s.io/v1/namespaces/${ns}/endpointslices` },
  { kind: 'ConfigMap', path: `/api/v1/namespaces/${ns}/configmaps` },
  { kind: 'PersistentVolumeClaim', path: `/api/v1/namespaces/${ns}/persistentvolumeclaims` },
  // PV はクラスタ全体のもの。demo の PVC と結ばれたもの (local-path は作るときに claimRef を入れる) だけ持つ
  { kind: 'PersistentVolume', path: '/api/v1/persistentvolumes', keep: (o) => o.spec?.claimRef?.namespace === ns },
  { kind: 'PodDisruptionBudget', path: `/apis/policy/v1/namespaces/${ns}/poddisruptionbudgets` },
  { kind: 'ServiceAccount', path: `/api/v1/namespaces/${ns}/serviceaccounts` },
  { kind: 'Role', path: `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/roles` },
  { kind: 'RoleBinding', path: `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/rolebindings` },
  // Event は名前空間 demo のものと、ノードについてのもの (default 名前空間に記録される) だけ持つ
  { kind: 'Event', path: '/apis/events.k8s.io/v1/events', keep: (o) => o.metadata.namespace === ns || o.regarding?.kind === 'Node' },
  { kind: 'CustomResourceDefinition', path: '/apis/apiextensions.k8s.io/v1/customresourcedefinitions?fieldSelector=metadata.name%3Dwebsites.example.com' },
  // CRD を作るまでは 404。作られたら watch を始める
  { kind: 'Website', path: `/apis/example.com/v1/namespaces/${ns}/websites`, optional: true },
];

const MAX_EVENTS = 400;
const MAX_CHANGES = 400;

const store = new Map<string, K8sObject>();
/** 変化の推定 (managedFields の比較など) に使う、直前の完全なオブジェクト */
const prevFull = new Map<string, K8sObject>();
const sourceState = new Map<string, { synced: boolean; error?: string }>();
const subscribers = new Set<ServerResponse>();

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

export type Change = {
  id: string;
  ts: number;
  type: 'ADDED' | 'MODIFIED' | 'DELETED';
  kind: string;
  namespace?: string;
  name: string;
  /** 書き込んだ (と推定される) コンポーネント。シーケンス図のレーン名 */
  actor: string;
  /** managedFields の manager (k3s では controller-manager・scheduler・kubelet がすべて "k3s") */
  manager?: string;
  details: ChangeDetail[];
};

const changes: Change[] = [];

const keyOf = (kind: string, o: K8sObject) => `${kind}/${o.metadata.namespace ?? ''}/${o.metadata.name}`;

function broadcast(event: string, data: unknown) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of subscribers) res.write(frame);
}

/** 画面に送る形。managedFields と last-applied-configuration は大きいので落とす (必要ならページから GET で取る) */
function slim(kind: string, o: K8sObject): K8sObject {
  const { managedFields: _drop, ...metadata } = o.metadata;
  const out: K8sObject = { ...o, kind, metadata };
  if (metadata.annotations?.['kubectl.kubernetes.io/last-applied-configuration']) {
    const { 'kubectl.kubernetes.io/last-applied-configuration': _last, ...rest } = metadata.annotations;
    out.metadata = { ...metadata, annotations: rest };
  }
  if (kind === 'CustomResourceDefinition' && o.spec) {
    // スキーマは大きいので名前・グループ・版の一覧だけ残す
    out.spec = { group: o.spec.group, names: o.spec.names, scope: o.spec.scope, versions: o.spec.versions?.map((v) => ({ name: v.name, served: v.served, storage: v.storage })) };
  }
  return out;
}

/** 最後に書いたのは誰か: managedFields のうち time が一番新しいエントリ */
function lastWriter(o: K8sObject): { manager?: string; subresource?: string } {
  let best: NonNullable<K8sObject['metadata']['managedFields']>[number] | undefined;
  for (const m of o.metadata.managedFields ?? []) if (!best || (m.time ?? '') >= (best.time ?? '')) best = m;
  return { manager: best?.manager, subresource: best?.subresource };
}

/** manager 名 → レーン。k3s はコントロールプレーンのコンポーネントがすべて同じ名前なので null (変化の中身から推定する) */
function laneOfManager(manager: string | undefined): string | null {
  if (!manager || manager === 'k3s') return null;
  if (manager === 'website-controller') return 'website-controller';
  if (manager === 'playground-admin') return 'playground';
  if (manager === 'local-path-provisioner') return 'local-path-provisioner';
  if (manager.startsWith('deploy@') || manager.startsWith('helm')) return 'k3s-addon';
  return 'browser';
}

const isReady = (pod: K8sObject) => !!pod.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True');
const restarts = (pod: K8sObject) => (pod.status?.containerStatuses ?? []).reduce((n, c) => n + (c.restartCount ?? 0), 0);
const ctrlOwner = (o: K8sObject) => o.metadata.ownerReferences?.find((r) => r.controller) ?? o.metadata.ownerReferences?.[0];
const taintList = (node: K8sObject) => (node.spec?.taints ?? []).map((x) => `${x.key}${x.value ? `=${x.value}` : ''}:${x.effect}`);
const nodeReadyCond = (node: K8sObject) => node.status?.conditions?.find((c) => c.type === 'Ready');

/** 持ち主の種類 → その子を作るコントローラ (k3s では manager がすべて "k3s" なので、持ち主から決める) */
const CREATED_BY: Record<string, string> = {
  ReplicaSet: 'replicaset-controller',
  Deployment: 'deployment-controller',
  StatefulSet: 'statefulset-controller',
  DaemonSet: 'daemonset-controller',
  Job: 'job-controller',
  CronJob: 'cronjob-controller',
};

/** ワークロードの種類 → status を書くコントローラ */
const WORKLOAD_CONTROLLER: Record<string, string> = { StatefulSet: 'statefulset-controller', DaemonSet: 'daemonset-controller', Job: 'job-controller', CronJob: 'cronjob-controller' };

/** ワークロードの status を 1 行に (フィールド名は API のまま) */
function workloadCounts(kind: string, o: K8sObject): string {
  const s = o.status ?? {};
  const n = (k: string) => (typeof s[k] === 'number' ? (s[k] as number) : 0);
  switch (kind) {
    case 'StatefulSet':
      return `replicas ${n('replicas')} · ready ${n('readyReplicas')} · current ${n('currentReplicas')} · updated ${n('updatedReplicas')}`;
    case 'DaemonSet':
      return `desired ${n('desiredNumberScheduled')} · current ${n('currentNumberScheduled')} · ready ${n('numberReady')} · updated ${n('updatedNumberScheduled')}`;
    case 'Job': {
      const conds = (s.conditions ?? []).filter((c) => c.status === 'True').map((c) => c.type);
      return `active ${n('active')} · succeeded ${n('succeeded')} · failed ${n('failed')}${conds.length ? ` · ${conds.join(', ')}` : ''}`;
    }
    case 'CronJob': {
      const active = Array.isArray(s.active) ? s.active.length : 0;
      const last = typeof s.lastScheduleTime === 'string' ? s.lastScheduleTime.slice(11, 19) : '—';
      return `active ${active} · lastScheduleTime ${last}`;
    }
  }
  return '';
}

/** spec が変わらない status の細かい変化 (probe の時刻など) は流さない種類 */
const QUIET_KINDS = new Set(['Pod', 'Node', 'Deployment', 'ReplicaSet', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'PersistentVolumeClaim', 'PersistentVolume', 'ControllerRevision']);

function labelDiff(prev: K8sObject, next: K8sObject): ChangeDetail | null {
  const a = prev.metadata.labels ?? {};
  const b = next.metadata.labels ?? {};
  const added = Object.fromEntries(Object.entries(b).filter(([k, v]) => a[k] !== v));
  const removed = Object.keys(a).filter((k) => !(k in b));
  return Object.keys(added).length || removed.length ? { what: 'labels', added, removed } : null;
}

function endpointsOf(slice: K8sObject): { ready: string[]; notReady: string[] } {
  const eps = slice.endpoints ?? [];
  const name = (e: (typeof eps)[number]) => e.targetRef?.name ?? e.addresses?.[0] ?? '?';
  return { ready: eps.filter((e) => e.conditions?.ready).map(name), notReady: eps.filter((e) => !e.conditions?.ready).map(name) };
}

/** watch の 1 イベントを「誰が何をしたか」に要約する */
function describe(kind: string, type: Change['type'], obj: K8sObject, prev: K8sObject | undefined): { actor: string; details: ChangeDetail[]; manager?: string } | null {
  if (kind === 'Lease') return null;
  if (kind === 'Event') {
    if (type !== 'ADDED') return null;
    const controller = obj.reportingController || obj.deprecatedSource?.component || 'unknown';
    const instance = obj.reportingInstance || obj.deprecatedSource?.host;
    const actor =
      controller === 'kubelet' && instance
        ? `kubelet/${instance}`
        : controller === 'node-controller'
          ? 'node-lifecycle-controller'
          : // local-path-provisioner は "rancher.io/local-path_<Pod 名>_<uuid>" と名乗る
            controller.startsWith('rancher.io/local-path')
            ? 'local-path-provisioner'
            : controller;
    return { actor, details: [{ what: 'event', reason: obj.reason ?? '', note: obj.note ?? '', type: obj.type ?? 'Normal', regarding: { kind: obj.regarding?.kind ?? '', name: obj.regarding?.name ?? '' } }] };
  }

  const writer = lastWriter(obj);
  const userLane = laneOfManager(writer.manager);
  const owner = ctrlOwner(obj);
  // 削除: オブジェクトを最後に消すのは API サーバー。ノードで動いた Pod は、コンテナが止まったのを確かめた kubelet が猶予 0 で消す
  if (type === 'DELETED') return { actor: kind === 'Pod' && obj.spec?.nodeName ? `kubelet/${obj.spec.nodeName}` : 'kube-apiserver', details: [{ what: 'deleted' }], manager: writer.manager };

  if (type === 'ADDED') {
    let actor = userLane ?? 'k3s';
    if (!userLane) {
      if (owner && CREATED_BY[owner.kind]) actor = CREATED_BY[owner.kind];
      else if (kind === 'EndpointSlice') actor = 'endpointslice-controller';
      // volumeClaimTemplates から PVC を作るのは statefulset-controller (保持ポリシーが既定の Retain なら持ち主は付かない)
      else if (kind === 'PersistentVolumeClaim') actor = 'statefulset-controller';
    }
    const details: ChangeDetail[] = [{ what: 'created', ...(owner ? { owner: { kind: owner.kind, name: owner.name } } : {}) }];
    if (kind === 'EndpointSlice') details.push({ what: 'endpoints', ...endpointsOf(obj) });
    return { actor, details, manager: writer.manager };
  }

  if (!prev) return null;
  const details: ChangeDetail[] = [];
  if (!prev.metadata.deletionTimestamp && obj.metadata.deletionTimestamp) details.push({ what: 'terminating' });
  const labels = labelDiff(prev, obj);
  if (labels) details.push(labels);
  const prevOwner = ctrlOwner(prev);
  if ((prevOwner?.uid ?? '') !== (owner?.uid ?? '')) details.push({ what: 'owner', from: prevOwner ? `${prevOwner.kind}/${prevOwner.name}` : undefined, to: owner ? `${owner.kind}/${owner.name}` : undefined });
  if ((prev.metadata.finalizers ?? []).join() !== (obj.metadata.finalizers ?? []).join()) details.push({ what: 'finalizers', finalizers: obj.metadata.finalizers ?? [] });
  if (prev.metadata.generation !== obj.metadata.generation && kind !== 'Pod') details.push({ what: 'generation', from: prev.metadata.generation, to: obj.metadata.generation });

  let actor: string = userLane ?? 'k3s';
  const statusWrite = !userLane || writer.subresource === 'status';
  // 作成と status の更新が同じ秒だと、managedFields の time ではどちらが後か分からない (作った人のレーンが選ばれてしまう)。
  // spec が変わっていない (generation が同じ) まま status だけが変わったなら、それはコントローラか kubelet の書き込み
  const sameGeneration = prev.metadata.generation === obj.metadata.generation;
  // ownerReferences の付け外し (孤児化・養子縁組) は持ち主のコントローラか GC が行う。同じ秒に人がラベルを変えると managedFields では区別できないので、変化の中身で決める
  const ownerChange = details.find((d): d is Extract<ChangeDetail, { what: 'owner' }> => d.what === 'owner');
  // deletionTimestamp は DELETE を受けた API サーバーが書く (誰が DELETE したかは Event とトレースで分かる)
  const terminating = details.some((d) => d.what === 'terminating');
  switch (kind) {
    case 'Pod': {
      if (!prev.spec?.nodeName && obj.spec?.nodeName) {
        details.push({ what: 'bound', node: obj.spec.nodeName });
        actor = 'default-scheduler';
        break;
      }
      const node = obj.spec?.nodeName ?? '';
      if (isReady(prev) !== isReady(obj)) details.push({ what: 'ready', ready: isReady(obj) });
      if (prev.status?.phase !== obj.status?.phase) details.push({ what: 'phase', from: prev.status?.phase, to: obj.status?.phase });
      if (restarts(obj) > restarts(prev)) details.push({ what: 'restarts', count: restarts(obj) });
      if (ownerChange && (ownerChange.from?.startsWith('ReplicaSet/') || ownerChange.to?.startsWith('ReplicaSet/'))) actor = 'replicaset-controller';
      else if (terminating) actor = 'kube-apiserver';
      else if (node && (statusWrite || (!labels && details.some((d) => d.what === 'ready' || d.what === 'phase' || d.what === 'restarts')))) actor = `kubelet/${node}`;
      break;
    }
    case 'ReplicaSet':
      if (ownerChange) actor = ownerChange.to ? 'deployment-controller' : 'kube-controller-manager';
      if (prev.spec?.replicas !== obj.spec?.replicas) {
        details.push({ what: 'replicas', from: prev.spec?.replicas, to: obj.spec?.replicas });
        if (!userLane) actor = 'deployment-controller';
      } else if ((prev.status?.readyReplicas ?? 0) !== (obj.status?.readyReplicas ?? 0) || (prev.status?.replicas ?? 0) !== (obj.status?.replicas ?? 0)) {
        details.push({ what: 'rsStatus', ready: obj.status?.readyReplicas ?? 0, replicas: obj.status?.replicas ?? 0 });
        if (statusWrite || sameGeneration) actor = 'replicaset-controller';
      }
      break;
    case 'Deployment': {
      const s = obj.status ?? {};
      const p = prev.status ?? {};
      if (prev.spec?.replicas !== obj.spec?.replicas) details.push({ what: 'replicas', from: prev.spec?.replicas, to: obj.spec?.replicas });
      if (s.updatedReplicas !== p.updatedReplicas || s.readyReplicas !== p.readyReplicas || s.availableReplicas !== p.availableReplicas || s.replicas !== p.replicas) {
        details.push({ what: 'deployStatus', updated: s.updatedReplicas ?? 0, ready: s.readyReplicas ?? 0, available: s.availableReplicas ?? 0, replicas: s.replicas ?? 0 });
        if (statusWrite || sameGeneration) actor = 'deployment-controller';
      }
      break;
    }
    case 'EndpointSlice': {
      const a = endpointsOf(prev);
      const b = endpointsOf(obj);
      if (a.ready.join() !== b.ready.join() || a.notReady.join() !== b.notReady.join()) details.push({ what: 'endpoints', ...b });
      actor = 'endpointslice-controller';
      break;
    }
    case 'Node': {
      const a = nodeReadyCond(prev);
      const b = nodeReadyCond(obj);
      if (a?.status !== b?.status) {
        details.push({ what: 'nodeReady', status: b?.status ?? 'Unknown', reason: b?.reason });
        actor = b?.status === 'True' ? `kubelet/${obj.metadata.name}` : 'node-lifecycle-controller';
      }
      if (taintList(prev).join() !== taintList(obj).join()) {
        details.push({ what: 'taints', taints: taintList(obj) });
        if (!userLane) actor = 'node-lifecycle-controller';
      }
      if (!!prev.spec?.unschedulable !== !!obj.spec?.unschedulable) details.push({ what: 'unschedulable', value: !!obj.spec?.unschedulable });
      break;
    }
    case 'StatefulSet':
    case 'DaemonSet':
    case 'Job':
    case 'CronJob': {
      if (prev.spec?.replicas !== obj.spec?.replicas) details.push({ what: 'replicas', from: prev.spec?.replicas, to: obj.spec?.replicas });
      const before = workloadCounts(kind, prev);
      const after = workloadCounts(kind, obj);
      if (before !== after) {
        details.push({ what: 'counts', text: after });
        if (statusWrite || sameGeneration) actor = WORKLOAD_CONTROLLER[kind];
      }
      break;
    }
    case 'PersistentVolumeClaim': {
      const node = obj.metadata.annotations?.['volume.kubernetes.io/selected-node'];
      if (node && node !== prev.metadata.annotations?.['volume.kubernetes.io/selected-node']) {
        details.push({ what: 'selectedNode', node });
        actor = 'default-scheduler';
      }
      // phase (Pending → Bound) を書くのは PV と PVC を結ぶ persistentvolume-controller だけ
      if (prev.status?.phase !== obj.status?.phase) {
        details.push({ what: 'phase', from: prev.status?.phase, to: obj.status?.phase });
        actor = 'persistentvolume-controller';
      }
      break;
    }
    case 'PersistentVolume':
      if (prev.status?.phase !== obj.status?.phase) {
        details.push({ what: 'phase', from: prev.status?.phase, to: obj.status?.phase });
        actor = 'persistentvolume-controller';
      }
      break;
    case 'Website':
      if (JSON.stringify(prev.status ?? null) !== JSON.stringify(obj.status ?? null)) details.push({ what: 'status' });
      break;
  }
  if (!details.length) {
    if (QUIET_KINDS.has(kind)) return null;
    details.push({ what: 'modified' });
  }
  return { actor, details, manager: writer.manager };
}

/** watch で見えた変化のうち、シーケンス図に載せる価値があるものをトレースに残す */
function traceChange(c: Change, obj: K8sObject) {
  let label: { label: string; labelI18n?: Text } | null = null;
  for (const d of c.details) {
    if (d.what === 'event') label = { label: `${d.reason}: ${d.note}` };
    else if (d.what === 'endpoints' && c.kind === 'EndpointSlice')
      label = traceLabel(`EndpointSlice ${c.name} を更新 (ready ${d.ready.length} / not ready ${d.notReady.length})`, `Updated EndpointSlice ${c.name} (ready ${d.ready.length} / not ready ${d.notReady.length})`, `已更新 EndpointSlice ${c.name}（就绪 ${d.ready.length} 个，未就绪 ${d.notReady.length} 个）`);
    else if (d.what === 'ready' && c.kind === 'Pod') label = traceLabel(`Pod ${c.name} の Ready を ${d.ready ? 'True' : 'False'} に (status を更新)`, `Set Pod ${c.name} Ready=${d.ready ? 'True' : 'False'} (status update)`, `将 Pod ${c.name} 的 Ready 设为 ${d.ready ? 'True' : 'False'}（更新 status）`);
    else if (d.what === 'nodeReady') label = traceLabel(`Node ${c.name} の Ready を ${d.status} に`, `Set Node ${c.name} Ready=${d.status}`, `将 Node ${c.name} 的 Ready 设为 ${d.status}`);
    else if (d.what === 'taints' && c.kind === 'Node' && c.actor === 'node-lifecycle-controller')
      label = traceLabel(`Node ${c.name} の taint: ${d.taints.join(', ') || '(なし)'}`, `Node ${c.name} taints: ${d.taints.join(', ') || '(none)'}`, `Node ${c.name} 的污点：${d.taints.join(', ') || '（无）'}`);
    if (label) break;
  }
  if (!label) return;
  addEntry({
    ts: c.ts,
    runId: currentRun(),
    from: c.actor,
    to: 'kube-apiserver',
    kind: 'watch',
    ...label,
    object: c.kind === 'Event' ? slim('Event', obj) : { kind: c.kind, name: c.name, details: c.details },
  });
}

function record(kind: string, type: Change['type'], obj: K8sObject, prev: K8sObject | undefined) {
  const d = describe(kind, type, obj, prev);
  if (!d) return;
  const change: Change = {
    id: randomUUID(),
    ts: performance.timeOrigin + performance.now(),
    type,
    kind,
    namespace: obj.metadata.namespace,
    name: obj.metadata.name,
    actor: d.actor,
    manager: d.manager,
    details: d.details,
  };
  changes.push(change);
  if (changes.length > MAX_CHANGES) changes.splice(0, changes.length - MAX_CHANGES);
  broadcast('change', change);
  if (kind === 'Event' || kind === 'EndpointSlice' || kind === 'Pod' || kind === 'Node') traceChange(change, obj);
}

function trimEvents() {
  const events = [...store.entries()].filter(([k]) => k.startsWith('Event/'));
  if (events.length <= MAX_EVENTS) return;
  const ts = (o: K8sObject) => o.eventTime ?? o.metadata.creationTimestamp ?? '';
  events.sort((a, b) => ts(a[1]).localeCompare(ts(b[1])));
  for (const [k] of events.slice(0, events.length - MAX_EVENTS)) {
    store.delete(k);
    prevFull.delete(k);
    broadcast('delete', { key: k });
  }
}

function apply(src: Source, type: string, obj: K8sObject, quiet = false) {
  if (src.keep && !src.keep(obj)) return;
  const key = keyOf(src.kind, obj);
  const prev = prevFull.get(key);
  if (type === 'DELETED') {
    store.delete(key);
    prevFull.delete(key);
    broadcast('delete', { key });
    if (!quiet) record(src.kind, 'DELETED', obj, prev);
    return;
  }
  const s = slim(src.kind, obj);
  store.set(key, s);
  prevFull.set(key, obj);
  broadcast('upsert', { key, obj: s });
  if (src.kind === 'Event') trimEvents();
  if (!quiet) record(src.kind, prev ? 'MODIFIED' : 'ADDED', obj, prev);
}

function setState(kind: string, s: { synced: boolean; error?: string }) {
  const before = sourceState.get(kind);
  if (before?.synced === s.synced && before?.error === s.error) return;
  sourceState.set(kind, s);
  broadcast('sync', { kind, ...s });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runSource(src: Source) {
  for (;;) {
    try {
      const list = await kubeJson<{ metadata: { resourceVersion: string }; items: K8sObject[] }>('GET', src.path);
      const initial = !sourceState.get(src.kind)?.synced;
      const seen = new Set<string>();
      for (const item of list.items) {
        if (src.keep && !src.keep(item)) continue;
        seen.add(keyOf(src.kind, item));
        apply(src, 'ADDED', item, initial);
      }
      for (const [key, obj] of [...store.entries()]) if (key.startsWith(src.kind + '/') && !seen.has(key)) apply(src, 'DELETED', obj, initial);
      setState(src.kind, { synced: true });
      let rv = list.metadata.resourceVersion;
      for (;;) {
        const next = await watchOnce(src, rv);
        if (next === 'expired') break;
        rv = next;
      }
    } catch (err) {
      if (src.optional && err instanceof KubeError && err.status === 404) {
        // CRD がまだ (もう) ない
        for (const [key, obj] of [...store.entries()]) if (key.startsWith(src.kind + '/')) apply(src, 'DELETED', obj, true);
        setState(src.kind, { synced: false, error: 'not installed' });
      } else {
        setState(src.kind, { synced: false, error: err instanceof Error ? err.message : String(err) });
      }
      await sleep(2000);
    }
  }
}

async function watchOnce(src: Source, rv: string): Promise<string | 'expired'> {
  const sep = src.path.includes('?') ? '&' : '?';
  let last = rv;
  let expired = false;
  const h = await streamLines(
    {
      method: 'GET',
      url: `${config.kubeInternalUrl}${src.path}${sep}watch=1&allowWatchBookmarks=true&timeoutSeconds=300&resourceVersion=${encodeURIComponent(rv)}`,
      headers: withDefaults({ Authorization: `Bearer ${TOKENS.admin}`, Accept: 'application/json' }),
    },
    (line) => {
      let ev: { type: string; object: K8sObject };
      try {
        ev = JSON.parse(line) as { type: string; object: K8sObject };
      } catch {
        return;
      }
      if (ev.type === 'ERROR') {
        if (ev.object.code === 410) expired = true;
        return;
      }
      if (ev.object?.metadata?.resourceVersion) last = ev.object.metadata.resourceVersion;
      if (ev.type !== 'BOOKMARK') apply(src, ev.type, ev.object);
    },
  );
  if (h.status !== 200) {
    h.close();
    throw new KubeError(h.status, `watch ${src.kind}: HTTP ${h.status}`);
  }
  await h.done;
  return expired ? 'expired' : last;
}

let started = false;

export function startInformer() {
  if (started) return;
  started = true;
  for (const src of SOURCES) void runSource(src);
}

export function snapshot() {
  return { objects: Object.fromEntries(store), changes, sync: Object.fromEntries(sourceState), namespace: ns };
}

export function subscribeCluster(res: ServerResponse) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
  res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
  subscribers.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  res.on('close', () => {
    clearInterval(ping);
    subscribers.delete(res);
  });
}

/** informer が持っているオブジェクト (サーバー内部用) */
export function objectsOf(kind: string): K8sObject[] {
  return [...store.entries()].filter(([k]) => k.startsWith(kind + '/')).map(([, o]) => o);
}
