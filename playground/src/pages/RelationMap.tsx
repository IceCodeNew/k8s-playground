import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { podStatusColor } from '../components/ClusterBoard';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, FieldList, Note, Page, Related, Section, type BadgeColor } from '../components/ui';
import { KIND_INFO } from '../lib/catalog';
import { listOf, ownerOf, podStatusText, useCluster, type ClusterState, type K8sObject } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { kpath, kubeSpec, RES, statusOf, webDeployment, webService, type Manifest, type ResourceRef } from '../lib/kube';
import { Link } from '../lib/router';
import { matchesSelector, selectorText } from '../lib/selector';
import { useRun, type TraceEntry } from '../lib/trace';

// ---------------------------------------------------------------------------
// 4 種類のつながり
// ---------------------------------------------------------------------------

type EdgeType = 'owner' | 'selector' | 'nameRef' | 'placement';
const EDGE_ORDER: EdgeType[] = ['owner', 'selector', 'nameRef', 'placement'];

type EdgeStyle = {
  color: string;
  dash?: string;
  width: number;
  /** 同じ 2 つの箱を結ぶ別種の線が重ならないように縦にずらす */
  offset: number;
  title: Text;
  field: string;
  stored: Text;
  writer: Text;
  resolver: Text;
  when: Text;
  measured: Text;
};

const EDGE_TYPES: Record<EdgeType, EdgeStyle> = {
  owner: {
    color: '#4f46e5',
    width: 1.8,
    offset: -4,
    title: { ja: '持ち主 (ownerReferences)', en: 'Owner (ownerReferences)' },
    field: 'metadata.ownerReferences',
    stored: {
      ja: '子の metadata.ownerReferences に、持ち主の kind・name・uid として保存される。矢印は子 → 持ち主 (書いてある側から指している側へ)',
      en: 'Stored on the child in metadata.ownerReferences as the owner’s kind, name and uid. Arrows go child → owner (from where it is written to what it points at)',
    },
    writer: {
      ja: '子を作ったコントローラ。Pod は replicaset-controller、ReplicaSet は deployment-controller、EndpointSlice は endpointslice-controller、website-* の Deployment / Service は website-controller。StatefulSet / DaemonSet / Job の Pod はそれぞれ statefulset-controller / daemonset-controller / job-controller、CronJob の Job は cronjob-controller、ControllerRevision は StatefulSet / DaemonSet のコントローラ',
      en: 'The controller that created the child: replicaset-controller for Pods, deployment-controller for ReplicaSets, endpointslice-controller for EndpointSlices, website-controller for the website-* Deployment / Service. Pods of a StatefulSet / DaemonSet / Job: statefulset-controller / daemonset-controller / job-controller; Jobs of a CronJob: cronjob-controller; ControllerRevisions: the StatefulSet / DaemonSet controller',
    },
    resolver: {
      ja: 'ガベージコレクタ (持ち主が消えたら子も消す)。持ち主のコントローラも「自分の子」を数えるときに使う',
      en: 'The garbage collector (when the owner goes, the children go). The owning controller also uses it to count “its” children',
    },
    when: {
      ja: '子を作るときに書かれる。ラベルがセレクタに合わなくなると外され (orphan)、また合えば付け直される (adopt)',
      en: 'Written when the child is created. Removed when the labels stop matching the selector (orphan), set again when they match (adopt)',
    },
    measured: {
      ja: '実測: Website hello を消すとガベージコレクタが Deployment と Service を消した。ReplicaSet を消すと Pod が消え、deployment-controller が同じ名前の ReplicaSet を作り直した。propagationPolicy=Orphan で Deployment を消すと ReplicaSet と Pod は残り、ReplicaSet の ownerReferences が外れた',
      en: 'Measured: deleting Website hello made the garbage collector delete its Deployment and Service. Deleting a ReplicaSet removed its Pods and deployment-controller recreated a ReplicaSet with the same name. Deleting a Deployment with propagationPolicy=Orphan left the ReplicaSet and Pods running and removed the ReplicaSet’s ownerReferences',
    },
  },
  selector: {
    color: '#d97706',
    dash: '6 4',
    width: 1.4,
    offset: 4,
    title: { ja: 'ラベルセレクタ (計算される)', en: 'Label selector (computed)' },
    field: 'spec.selector',
    stored: {
      ja: 'つながりそのものはどこにも保存されない。保存されているのは spec.selector (条件) と Pod の labels だけで、合うかどうかは毎回計算される。この図もブラウザで同じ規則 (matchesSelector) で計算しているだけで、本当に決めるのは各コントローラ',
      en: 'The link itself is stored nowhere. Only spec.selector (the condition) and the Pod labels are stored; whether they match is computed every time. This graph merely computes it in the browser with the same rules (matchesSelector); the real decision belongs to each controller',
    },
    writer: {
      ja: 'あなたが spec.selector に書く (Service はラベルの map、ReplicaSet / Deployment / StatefulSet / DaemonSet / Job / PDB は matchLabels / matchExpressions)。Deployment の selector は作成後に変えられない (422 field is immutable)。Job は selector を省くと API サーバーが補う',
      en: 'You write spec.selector (a plain label map for Services; matchLabels / matchExpressions for ReplicaSets, Deployments, StatefulSets, DaemonSets, Jobs and PDBs). A Deployment’s selector cannot change after creation (422 field is immutable). For a Job, the API server fills it in when you leave it out',
    },
    resolver: {
      ja: 'replicaset-controller (どの Pod を数えるか)、endpointslice-controller (どの Pod を EndpointSlice に入れるか)、disruption-controller (PDB の currentHealthy) がそれぞれ評価し続ける。statefulset-controller / daemonset-controller / job-controller も自分の Pod を数えるのに使う',
      en: 'replicaset-controller (which Pods it counts), endpointslice-controller (which Pods go into the EndpointSlice) and disruption-controller (the PDB’s currentHealthy) each keep evaluating it. statefulset-controller / daemonset-controller / job-controller use it to count their Pods too',
    },
    when: {
      ja: 'ラベルかセレクタが変わるたび。だからラベルを 1 つ書き換えるだけで、つながりがすぐに組み変わる',
      en: 'Whenever a label or a selector changes. Editing one label therefore re-links things immediately',
    },
    measured: {
      ja: '実測: Pod のラベル app を消すと 3 秒以内に replicaset-controller がその Pod の ownerReferences を外して代わりを作り (SuccessfulCreate)、EndpointSlice からも外れた。app=web を戻すと養子に戻され、一番新しい Pod が消された (SuccessfulDelete)。Service の selector を app=wbe と打ち間違えると EndpointSlice の endpoints は null、proxy は 503 "no endpoints available for service \"typo\""',
      en: 'Measured: removing a Pod’s app label made replicaset-controller remove its ownerReferences within 3 s and create a replacement (SuccessfulCreate); the EndpointSlice dropped it too. Putting app=web back got it adopted again and the newest Pod deleted (SuccessfulDelete). A Service selector typo app=wbe gives an EndpointSlice with endpoints null and a proxy 503 "no endpoints available for service \"typo\""',
    },
  },
  nameRef: {
    color: '#0d9488',
    dash: '1.5 3',
    width: 1.6,
    offset: 0,
    title: { ja: '名前で参照', en: 'Name reference' },
    field: 'configMapKeyRef / envFrom / volumes / serviceAccountName / targetRef / persistentVolumeClaim / volumeName / serviceName',
    stored: {
      ja: 'spec に書かれたただの名前の文字列: env[].valueFrom.configMapKeyRef.name、envFrom[].configMapRef.name、volumes[].configMap.name、spec.serviceAccountName。EndpointSlice の endpoints[].targetRef も Pod を名前で指す。Pod の volumes[].persistentVolumeClaim.claimName は PVC を、PVC の spec.volumeName は PV を、StatefulSet の spec.serviceName は Service を名前で指す',
      en: 'A plain name string in the spec: env[].valueFrom.configMapKeyRef.name, envFrom[].configMapRef.name, volumes[].configMap.name, spec.serviceAccountName. An EndpointSlice’s endpoints[].targetRef also points at a Pod by name. A Pod’s volumes[].persistentVolumeClaim.claimName names a PVC, a PVC’s spec.volumeName names a PV, a StatefulSet’s spec.serviceName names a Service',
    },
    writer: {
      ja: 'spec を書いた人 (Pod テンプレートを書いたあなた)。targetRef は endpointslice-controller が書く。StatefulSet の Pod の claimName は statefulset-controller が volumeClaimTemplates から書き、PVC の volumeName は persistentvolume-controller が PV と結ぶときに書く',
      en: 'Whoever wrote the spec (you, in the Pod template). targetRef is written by endpointslice-controller. The claimName in a StatefulSet Pod is written by statefulset-controller from volumeClaimTemplates; a PVC’s volumeName is written by persistentvolume-controller when it binds the PV',
    },
    resolver: {
      ja: 'ConfigMap は Pod のノードの kubelet が、コンテナを起動するときに名前で探す。Pod を作る時点では誰も確かめない。PVC は default-scheduler (WaitForFirstConsumer なのでノードを決めてから PV が作られる) と kubelet (マウント) が解決する',
      en: 'For ConfigMaps, the kubelet on the Pod’s node looks the name up when it starts the container. Nobody checks it when the Pod is created. A PVC is resolved by default-scheduler (WaitForFirstConsumer: the PV is made only after a node is chosen) and the kubelet (mount)',
    },
    when: {
      ja: 'コンテナの起動時。env はそのとき 1 回だけ読まれ、マウントしたファイルはあとから更新される',
      en: 'At container start. env is read once at that moment; a mounted file is updated later',
    },
    measured: {
      ja: '実測: 無い ConfigMap app-config を configMapKeyRef で参照する Pod も POST は 201。その後 CreateContainerConfigError "configmap \"app-config\" not found"。volume で参照すると FailedMount "MountVolume.SetUp failed for volume \"config\" : configmap \"app-config\" not found"。ConfigMap を作ると約 12 秒で両方起動した。値を hello→bonjour に変えても env の Pod は hello のまま、マウントしたファイルは約 58 秒後に変わった',
      en: 'Measured: a Pod referencing a missing ConfigMap app-config through configMapKeyRef is still accepted (POST 201), then shows CreateContainerConfigError "configmap \"app-config\" not found". Through a volume it shows FailedMount "MountVolume.SetUp failed for volume \"config\" : configmap \"app-config\" not found". After creating the ConfigMap both started within ~12 s. Changing the value hello→bonjour left the env Pod at hello; the mounted file changed after ~58 s',
    },
  },
  placement: {
    color: '#7c3aed',
    dash: '10 3 2 3',
    width: 1.3,
    offset: 0,
    title: { ja: '配置 (spec.nodeName)', en: 'Placement (spec.nodeName)' },
    field: 'spec.nodeName / PV spec.nodeAffinity',
    stored: {
      ja: 'Pod の spec.nodeName にノード名として保存される。PersistentVolume は spec.nodeAffinity (required) にノード名を持つ',
      en: 'Stored as a node name in the Pod’s spec.nodeName. A PersistentVolume carries a node name in spec.nodeAffinity (required)',
    },
    writer: {
      ja: 'default-scheduler が 1 回だけ書く (binding)。Event Scheduled "Successfully assigned demo/web-c9c959f86-ch9sq to worker-1"。PV の nodeAffinity は local-path-provisioner が、最初の Pod がスケジュールされたノードで PV を作るときに書く',
      en: 'default-scheduler writes it exactly once (the binding). Event Scheduled "Successfully assigned demo/web-c9c959f86-ch9sq to worker-1". A PV’s nodeAffinity is written by local-path-provisioner when it creates the PV on the node the first Pod was scheduled to',
    },
    resolver: {
      ja: 'そのノードの kubelet が自分宛ての Pod を見つけてコンテナを動かし、status を報告する。PV の nodeAffinity は default-scheduler が読み、その PVC を使う後の Pod をそのノードに固定する',
      en: 'That node’s kubelet picks up the Pods addressed to it, runs the containers and reports their status. A PV’s nodeAffinity is read by default-scheduler and pins later Pods using that PVC to that node',
    },
    when: {
      ja: '一度きり。Pod は別のノードへ移らない。追い出されたら、別の名前の新しい Pod が作られてもう一度スケジュールされる',
      en: 'Once. A Pod never moves to another node; when evicted, a new Pod with a new name is created and scheduled again',
    },
    measured: {
      ja: '実測: 合うノードが無い Pod は Pending のまま FailedScheduling "0/3 nodes are available: …"。worker-1 に NoExecute の taint を付けると TaintManagerEviction で消され、ReplicaSet が worker-2 に作り直した',
      en: 'Measured: a Pod no node fits stays Pending with FailedScheduling "0/3 nodes are available: …". A NoExecute taint on worker-1 led to TaintManagerEviction and the ReplicaSet recreated the Pod on worker-2',
    },
  },
};

// ---------------------------------------------------------------------------
// グラフ (箱と線) をライブの状態から作る
// ---------------------------------------------------------------------------

/** group: 列の振り分けに使う (省略時は kind)。CronJob の Job と volumeClaimTemplates の PVC は「コントローラが作る」列へ */
type GNode = { key: string; kind: string; name: string; obj?: K8sObject; missing?: boolean; faint?: boolean; group?: string; template?: { sts: string; pod: string } };
type GEdge = { id: string; type: EdgeType; from: string; to: string; via: string };
type Graph = { nodes: GNode[]; edges: GEdge[]; byKey: Map<string, GNode>; hiddenRootCa: boolean };

type EnvVar = { valueFrom?: { configMapKeyRef?: { name?: string } } };
type EnvFrom = { configMapRef?: { name?: string } };
type ContainerRefs = { name: string; env?: EnvVar[]; envFrom?: EnvFrom[] };
type VolumeRef = { name: string; configMap?: { name?: string }; persistentVolumeClaim?: { claimName?: string } };
type NodeSelectorTerm = { matchExpressions?: Array<{ key: string; operator: string; values?: string[] }>; matchFields?: Array<{ key: string; operator: string; values?: string[] }> };
type PvNodeAffinity = { required?: { nodeSelectorTerms?: NodeSelectorTerm[] } };
type ClaimTemplate = { metadata?: { name?: string } };

const JOB_FROM_CRON = 'Job@CronJob';
const PVC_FROM_TEMPLATE = 'PersistentVolumeClaim@StatefulSet';

const keyOf = (kind: string, name: string) => `${kind}/${name}`;

/** Pod が名前で指している ConfigMap (どのフィールドで指しているか付き) */
function configMapRefs(pod: K8sObject): Array<{ name: string; via: string }> {
  const containers = [...((pod.spec?.containers ?? []) as ContainerRefs[]), ...((pod.spec?.initContainers as ContainerRefs[] | undefined) ?? [])];
  const out = new Map<string, string[]>();
  const add = (name: string | undefined, via: string) => {
    if (!name) return;
    const list = out.get(name) ?? [];
    if (!list.includes(via)) list.push(via);
    out.set(name, list);
  };
  for (const c of containers) {
    for (const e of c.env ?? []) add(e.valueFrom?.configMapKeyRef?.name, `containers[${c.name}].env.valueFrom.configMapKeyRef`);
    for (const e of c.envFrom ?? []) add(e.configMapRef?.name, `containers[${c.name}].envFrom.configMapRef`);
  }
  for (const v of (pod.spec?.volumes as VolumeRef[] | undefined) ?? []) add(v.configMap?.name, `volumes[${v.name}].configMap`);
  return [...out].map(([name, vias]) => ({ name, via: vias.join(', ') }));
}

/** Pod が名前で指している PVC (volumes[].persistentVolumeClaim.claimName) */
function pvcRefs(pod: K8sObject): Array<{ name: string; via: string }> {
  return ((pod.spec?.volumes as VolumeRef[] | undefined) ?? []).flatMap((v) =>
    v.persistentVolumeClaim?.claimName ? [{ name: v.persistentVolumeClaim.claimName, via: `volumes[${v.name}].persistentVolumeClaim.claimName` }] : [],
  );
}

/** PV の spec.nodeAffinity (required) が指すノード名 (kubernetes.io/hostname / metadata.name の In) */
function pvNodes(pv: K8sObject): string[] {
  const terms = (pv.spec?.nodeAffinity as PvNodeAffinity | undefined)?.required?.nodeSelectorTerms ?? [];
  const out = new Set<string>();
  for (const term of terms) {
    for (const e of term.matchExpressions ?? []) if (e.key === 'kubernetes.io/hostname' && e.operator === 'In') for (const v of e.values ?? []) out.add(v);
    for (const f of term.matchFields ?? []) if (f.key === 'metadata.name' && f.operator === 'In') for (const v of f.values ?? []) out.add(v);
  }
  return [...out];
}

/** statefulset-controller が volumeClaimTemplates から作る PVC の名前は <テンプレート名>-<StatefulSet 名>-<序数> */
function claimTemplateOf(name: string, statefulSets: K8sObject[]): { sts: string; pod: string } | undefined {
  for (const sts of statefulSets) {
    for (const tpl of (sts.spec?.volumeClaimTemplates as ClaimTemplate[] | undefined) ?? []) {
      const prefix = `${tpl.metadata?.name ?? ''}-${sts.metadata.name}-`;
      const ordinal = name.startsWith(prefix) ? name.slice(prefix.length) : '';
      if (/^\d+$/.test(ordinal)) return { sts: sts.metadata.name, pod: `${sts.metadata.name}-${ordinal}` };
    }
  }
  return undefined;
}

const byOwnerThenName = (a: K8sObject, b: K8sObject) => (ownerOf(a)?.name ?? '~').localeCompare(ownerOf(b)?.name ?? '~') || a.metadata.name.localeCompare(b.metadata.name);

const SELECTOR_KINDS = ['Service', 'ReplicaSet', 'Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'PodDisruptionBudget'];

function buildGraph(cluster: ClusterState): Graph {
  const nodes: GNode[] = [];
  const add = (kind: string, obj: K8sObject, faint = false) => nodes.push({ key: keyOf(kind, obj.metadata.name), kind, name: obj.metadata.name, obj, faint });

  const pods = listOf(cluster, 'Pod').sort(byOwnerThenName);
  const rss = listOf(cluster, 'ReplicaSet').sort(byOwnerThenName);
  const statefulSets = listOf(cluster, 'StatefulSet');
  for (const kind of ['Website', 'Deployment', 'StatefulSet', 'DaemonSet', 'CronJob', 'Service', 'PodDisruptionBudget']) for (const o of listOf(cluster, kind)) add(kind, o);
  for (const o of listOf(cluster, 'Job').sort(byOwnerThenName)) {
    add('Job', o);
    if (ownerOf(o)?.kind === 'CronJob') nodes[nodes.length - 1].group = JOB_FROM_CRON;
  }
  for (const o of rss) add('ReplicaSet', o);
  for (const o of listOf(cluster, 'ControllerRevision').sort(byOwnerThenName)) add('ControllerRevision', o);
  for (const o of listOf(cluster, 'EndpointSlice')) add('EndpointSlice', o);
  for (const o of pods) add('Pod', o);
  for (const o of listOf(cluster, 'Node')) add('Node', o);

  // PVC: あるもの全部 + Pod が参照しているのに無いもの。volumeClaimTemplates から作られた名前なら「コントローラが作る」列
  const pvcs = listOf(cluster, 'PersistentVolumeClaim').sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
  const referencedPvcs = new Set(pods.flatMap((p) => pvcRefs(p).map((r) => r.name)));
  const markTemplate = (n: GNode) => {
    n.template = claimTemplateOf(n.name, statefulSets);
    if (n.template) n.group = PVC_FROM_TEMPLATE;
  };
  for (const o of pvcs) {
    add('PersistentVolumeClaim', o);
    markTemplate(nodes[nodes.length - 1]);
  }
  for (const name of referencedPvcs) {
    if (pvcs.some((c) => c.metadata.name === name)) continue;
    const n: GNode = { key: keyOf('PersistentVolumeClaim', name), kind: 'PersistentVolumeClaim', name, missing: true };
    markTemplate(n);
    nodes.push(n);
  }
  for (const o of listOf(cluster, 'PersistentVolume').sort((a, b) => (a.spec?.claimRef?.name ?? '').localeCompare(b.spec?.claimRef?.name ?? ''))) add('PersistentVolume', o);

  // ConfigMap: 参照されているもの + kube-root-ca.crt 以外のもの。参照されているのに無いものは「無い」箱として出す
  const cmRefs = new Map(pods.map((p) => [p.metadata.name, configMapRefs(p)]));
  const referencedCms = new Set([...cmRefs.values()].flat().map((r) => r.name));
  const cms = listOf(cluster, 'ConfigMap');
  let hiddenRootCa = false;
  for (const cm of cms) {
    if (cm.metadata.name === 'kube-root-ca.crt' && !referencedCms.has(cm.metadata.name)) hiddenRootCa = true;
    else add('ConfigMap', cm);
  }
  for (const name of referencedCms) if (!cms.some((c) => c.metadata.name === name)) nodes.push({ key: keyOf('ConfigMap', name), kind: 'ConfigMap', name, missing: true });

  // ServiceAccount: Pod が参照しているものだけ。default は薄く
  const sas = listOf(cluster, 'ServiceAccount');
  const referencedSas = new Set(pods.map((p) => p.spec?.serviceAccountName).filter((n): n is string => !!n));
  for (const sa of sas) if (sa.metadata.name === 'default' || referencedSas.has(sa.metadata.name)) add('ServiceAccount', sa, sa.metadata.name === 'default');
  for (const name of referencedSas) if (!sas.some((s) => s.metadata.name === name)) nodes.push({ key: keyOf('ServiceAccount', name), kind: 'ServiceAccount', name, missing: true });

  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const edges = new Map<string, GEdge>();
  const link = (type: EdgeType, from: string, to: string, via: string) => {
    if (!byKey.has(from) || !byKey.has(to)) return;
    const id = `${type}:${from}->${to}`;
    if (!edges.has(id)) edges.set(id, { id, type, from, to, via });
  };

  // 1. ownerReferences (どの種類でも、持ち主が図にあれば)
  for (const n of nodes) for (const r of n.obj?.metadata.ownerReferences ?? []) link('owner', n.key, keyOf(r.kind, r.name), `ownerReferences${r.controller ? ' (controller: true)' : ''}`);

  // 2. ラベルセレクタ (計算)
  for (const n of nodes) {
    if (!SELECTOR_KINDS.includes(n.kind) || !n.obj?.spec?.selector) continue;
    const sel = n.obj.spec.selector;
    for (const p of pods) if (matchesSelector(p.metadata.labels, sel)) link('selector', n.key, keyOf('Pod', p.metadata.name), `spec.selector: ${selectorText(sel)}`);
  }

  // 3. 名前での参照
  for (const p of pods) {
    const pk = keyOf('Pod', p.metadata.name);
    for (const r of cmRefs.get(p.metadata.name) ?? []) link('nameRef', pk, keyOf('ConfigMap', r.name), r.via);
    if (p.spec?.serviceAccountName) link('nameRef', pk, keyOf('ServiceAccount', p.spec.serviceAccountName), 'spec.serviceAccountName');
    for (const r of pvcRefs(p)) link('nameRef', pk, keyOf('PersistentVolumeClaim', r.name), r.via);
  }
  for (const n of nodes) {
    if (n.kind !== 'EndpointSlice') continue;
    for (const ep of n.obj?.endpoints ?? []) if (ep.targetRef?.kind === 'Pod' && ep.targetRef.name) link('nameRef', n.key, keyOf('Pod', ep.targetRef.name), `endpoints[].targetRef (ready: ${ep.conditions?.ready ? 'true' : 'false'})`);
  }
  for (const n of nodes) {
    if (n.kind === 'PersistentVolumeClaim' && n.obj?.spec?.volumeName) {
      const pv = byKey.get(keyOf('PersistentVolume', n.obj.spec.volumeName))?.obj;
      const back = pv?.spec?.claimRef?.name === n.name ? ' (PV spec.claimRef → this PVC)' : '';
      link('nameRef', n.key, keyOf('PersistentVolume', n.obj.spec.volumeName), `spec.volumeName${back}`);
    }
    if (n.kind === 'StatefulSet' && n.obj?.spec?.serviceName) link('nameRef', n.key, keyOf('Service', n.obj.spec.serviceName), 'spec.serviceName');
  }

  // 4. 配置
  for (const p of pods) if (p.spec?.nodeName) link('placement', keyOf('Pod', p.metadata.name), keyOf('Node', p.spec.nodeName), 'spec.nodeName');
  for (const n of nodes) {
    if (n.kind !== 'PersistentVolume' || !n.obj) continue;
    for (const node of pvNodes(n.obj)) link('placement', n.key, keyOf('Node', node), 'spec.nodeAffinity.required (kubernetes.io/hostname In)');
  }

  return { nodes, edges: [...edges.values()], byKey, hiddenRootCa };
}

// ---------------------------------------------------------------------------
// レイアウト (列ごと、決まった順)
// ---------------------------------------------------------------------------

const COLS: Array<{ kinds: string[]; title: Text }> = [
  { kinds: ['Website'], title: { ja: '独自リソース', en: 'Custom' } },
  { kinds: ['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Service', 'PodDisruptionBudget'], title: { ja: 'あなたの宣言', en: 'Your declarations' } },
  { kinds: ['ReplicaSet', JOB_FROM_CRON, 'ControllerRevision', PVC_FROM_TEMPLATE, 'EndpointSlice'], title: { ja: 'コントローラが作る', en: 'Made by controllers' } },
  { kinds: ['Pod'], title: { ja: 'Pod', en: 'Pods' } },
  { kinds: ['Node', 'PersistentVolume', 'PersistentVolumeClaim', 'ConfigMap', 'ServiceAccount'], title: { ja: 'Pod が指す先', en: 'What Pods point to' } },
];

const BOX_W = 136;
const BOX_H = 30;
const ROW = 38;
const COL_GAP = 50;
const SUB_GAP = 12;
const TOP = 30;
const KIND_GAP = 12;
const PODS_PER_COLUMN = 13;

type Layout = { pos: Map<string, { x: number; y: number }>; headers: Array<{ x: number; w: number; title: Text }>; width: number; height: number };

function layout(nodes: GNode[]): Layout {
  const pos = new Map<string, { x: number; y: number }>();
  const headers: Layout['headers'] = [];
  let x = 8;
  let maxY = TOP + BOX_H;
  for (const col of COLS) {
    const inCol = col.kinds.flatMap((k) => nodes.filter((n) => (n.group ?? n.kind) === k));
    const isPod = col.kinds.includes('Pod');
    if (!inCol.length && !isPod) continue;
    const sub = isPod ? Math.max(1, Math.ceil(inCol.length / PODS_PER_COLUMN)) : 1;
    const perCol = Math.max(1, Math.ceil(inCol.length / sub));
    let y = TOP;
    let prevKind = '';
    inCol.forEach((n, i) => {
      if (isPod) {
        const py = TOP + (i % perCol) * ROW;
        pos.set(n.key, { x: x + Math.floor(i / perCol) * (BOX_W + SUB_GAP), y: py });
        maxY = Math.max(maxY, py + BOX_H);
        return;
      }
      if (prevKind && prevKind !== n.kind) y += KIND_GAP;
      prevKind = n.kind;
      pos.set(n.key, { x, y });
      maxY = Math.max(maxY, y + BOX_H);
      y += ROW;
    });
    const w = sub * BOX_W + (sub - 1) * SUB_GAP;
    headers.push({ x, w, title: col.title });
    x += w + COL_GAP;
  }
  return { pos, headers, width: x - COL_GAP + 8, height: maxY + 12 };
}

const KIND_STYLE: Record<string, { fill: string; stroke: string; text: string; short: string }> = {
  Website: { fill: '#fdf4ff', stroke: '#d946ef', text: '#86198f', short: 'Website' },
  Deployment: { fill: '#fffbeb', stroke: '#f59e0b', text: '#92400e', short: 'Deployment' },
  ReplicaSet: { fill: '#fff7ed', stroke: '#fb923c', text: '#9a3412', short: 'ReplicaSet' },
  Pod: { fill: '#ffffff', stroke: '#94a3b8', text: '#334155', short: 'Pod' },
  Service: { fill: '#f0fdfa', stroke: '#14b8a6', text: '#115e59', short: 'Service' },
  EndpointSlice: { fill: '#f0fdfa', stroke: '#5eead4', text: '#115e59', short: 'EndpointSlice' },
  PodDisruptionBudget: { fill: '#fdf2f8', stroke: '#ec4899', text: '#9d174d', short: 'PDB' },
  ConfigMap: { fill: '#f7fee7', stroke: '#84cc16', text: '#3f6212', short: 'ConfigMap' },
  ServiceAccount: { fill: '#f8fafc', stroke: '#cbd5e1', text: '#475569', short: 'ServiceAccount' },
  Node: { fill: '#eef2ff', stroke: '#818cf8', text: '#3730a3', short: 'Node' },
  StatefulSet: { fill: '#fefce8', stroke: '#eab308', text: '#854d0e', short: 'StatefulSet' },
  DaemonSet: { fill: '#fefce8', stroke: '#ca8a04', text: '#854d0e', short: 'DaemonSet' },
  Job: { fill: '#f0f9ff', stroke: '#38bdf8', text: '#075985', short: 'Job' },
  CronJob: { fill: '#f0f9ff', stroke: '#0284c7', text: '#075985', short: 'CronJob' },
  ControllerRevision: { fill: '#fafaf9', stroke: '#a8a29e', text: '#57534e', short: 'ControllerRevision' },
  PersistentVolumeClaim: { fill: '#faf5ff', stroke: '#c084fc', text: '#6b21a8', short: 'PVC' },
  PersistentVolume: { fill: '#faf5ff', stroke: '#9333ea', text: '#6b21a8', short: 'PV' },
};

/** 「誰が何を作るか」: 種類ごとに、それを読んで動くコンポーネント */
const MAKERS: Array<{ kind: string; controller: string; makes: Text }> = [
  { kind: 'Deployment', controller: 'deployment-controller', makes: { ja: 'ReplicaSet を作る', en: 'makes ReplicaSets' } },
  { kind: 'ReplicaSet', controller: 'replicaset-controller', makes: { ja: 'Pod を作る', en: 'makes Pods' } },
  {
    kind: 'StatefulSet',
    controller: 'statefulset-controller',
    makes: {
      ja: 'Pod (db-0, db-1 … と番号付きの名前、前の Pod が Ready になってから次)、volumeClaimTemplates から PVC (Pod より先、ownerReferences なし)、ControllerRevision を作る',
      en: 'makes Pods (numbered names db-0, db-1 …, the next one after the previous is Ready), PVCs from volumeClaimTemplates (before the Pod, no ownerReferences) and ControllerRevisions',
    },
  },
  { kind: 'DaemonSet', controller: 'daemonset-controller', makes: { ja: '合うノードごとに Pod を 1 つと、ControllerRevision を作る', en: 'makes one Pod per eligible node, and ControllerRevisions' } },
  { kind: 'CronJob', controller: 'cronjob-controller', makes: { ja: '時刻ごとに Job を作る (名前は <CronJob>-<予定時刻 (分)>)', en: 'makes a Job per tick (named <CronJob>-<scheduled minute>)' } },
  { kind: 'Job', controller: 'job-controller', makes: { ja: 'Pod を作り、終わった数を数える', en: 'makes Pods and counts the finished ones' } },
  { kind: 'Service', controller: 'endpointslice-controller', makes: { ja: 'EndpointSlice を作る', en: 'makes EndpointSlices' } },
  {
    kind: 'PersistentVolumeClaim',
    controller: 'persistentvolume-controller',
    makes: { ja: 'PVC と PV を結ぶ (spec.volumeName)。WaitForFirstConsumer なので Pod が来るまで待つ', en: 'binds PVC and PV (spec.volumeName); with WaitForFirstConsumer it waits for a Pod' },
  },
  {
    kind: 'PersistentVolume',
    controller: 'local-path-provisioner',
    makes: { ja: 'scheduler がノードを決めたあとに PV を作り、spec.nodeAffinity にそのノードを書く', en: 'creates the PV after the scheduler picked a node, writing that node into spec.nodeAffinity' },
  },
  { kind: 'Pod', controller: 'default-scheduler / kubelet', makes: { ja: 'scheduler が spec.nodeName を書き、そのノードの kubelet が動かす', en: 'the scheduler writes spec.nodeName, that node’s kubelet runs it' } },
];

const BADGE_HEX: Record<BadgeColor, string> = { slate: '#94a3b8', indigo: '#6366f1', green: '#10b981', amber: '#f59e0b', red: '#e11d48', sky: '#0ea5e9', violet: '#8b5cf6' };

/** 長い名前は真ん中を省く (Pod 名は先頭と末尾のハッシュが大事) */
function shortName(name: string, max = 20): string {
  return name.length <= max ? name : `${name.slice(0, max - 8)}…${name.slice(-7)}`;
}

function edgePath(s: { x: number; y: number }, d: { x: number; y: number }, offset: number): string {
  const y1 = s.y + BOX_H / 2 + offset;
  const y2 = d.y + BOX_H / 2 + offset;
  if (s.x === d.x) {
    // 同じ列 (Pod が 2 列に折り返したときなど): 右に膨らむ弧
    const x = s.x + BOX_W;
    return `M${x},${y1} C${x + 40},${y1} ${x + 40},${y2} ${x},${y2}`;
  }
  const right = d.x > s.x;
  const x1 = right ? s.x + BOX_W : s.x;
  const x2 = right ? d.x : d.x + BOX_W;
  const dx = Math.max(30, Math.abs(x2 - x1) * 0.45);
  return `M${x1},${y1} C${right ? x1 + dx : x1 - dx},${y1} ${right ? x2 - dx : x2 + dx},${y2} ${x2},${y2}`;
}

type Selection = { t: 'node'; key: string } | { t: 'edge'; id: string } | null;

// ---------------------------------------------------------------------------
// サンプル一式
// ---------------------------------------------------------------------------

const PDB_WEB: Manifest = { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', metadata: { name: 'web' }, spec: { minAvailable: 2, selector: { matchLabels: { app: 'web' } } } };

type SampleItem = { kind: string; name: string; res: ResourceRef; manifest: () => Manifest };

const SAMPLE: SampleItem[] = [
  { kind: 'Deployment', name: 'web', res: RES.deployments, manifest: () => webDeployment() },
  { kind: 'Service', name: 'web', res: RES.services, manifest: () => webService() },
  { kind: 'Deployment', name: 'web-canary', res: RES.deployments, manifest: () => webDeployment({ name: 'web-canary', replicas: 1, version: 'v2', selector: { app: 'web', track: 'canary' } }) },
  { kind: 'PodDisruptionBudget', name: 'web', res: RES.pdbs, manifest: () => PDB_WEB },
];

// ---------------------------------------------------------------------------

export function RelationMap() {
  const cluster = useCluster();
  const [shown, setShown] = useState<Record<EdgeType, boolean>>({ owner: true, selector: true, nameRef: true, placement: true });
  const [sel, setSel] = useState<Selection>(null);
  const [typeCard, setTypeCard] = useState<EdgeType | null>(null);
  const sample = useRun();
  const [busy, setBusy] = useState(false);
  const [sampleErrors, setSampleErrors] = useState<string[]>([]);

  const graph = buildGraph(cluster);
  const lay = layout(graph.nodes);
  const visible = graph.edges.filter((e) => shown[e.type]);

  // 選択の解決 (消えたオブジェクトを選んでいたら選択なし)
  const selNode = sel?.t === 'node' ? graph.byKey.get(sel.key) : undefined;
  const selEdge = sel?.t === 'edge' ? graph.edges.find((e) => e.id === sel.id) : undefined;
  const activeEdges = new Set<string>(selNode ? visible.filter((e) => e.from === selNode.key || e.to === selNode.key).map((e) => e.id) : selEdge ? [selEdge.id] : []);
  const activeNodes = new Set<string>(selNode ? [selNode.key, ...visible.filter((e) => activeEdges.has(e.id)).flatMap((e) => [e.from, e.to])] : selEdge ? [selEdge.from, selEdge.to] : []);
  const anySel = !!selNode || !!selEdge;

  // 統計と多対多
  const kindCounts = [...new Set(COLS.flatMap((c) => c.kinds).map((k) => k.split('@')[0]))].map((k) => ({ kind: k, n: graph.nodes.filter((n) => n.kind === k && !n.missing).length }));
  const makers = MAKERS.map((m) => ({ ...m, n: kindCounts.find((k) => k.kind === m.kind)?.n ?? 0 })).filter((m) => m.n > 0);
  const edgeCounts = EDGE_ORDER.map((ty) => ({ ty, n: graph.edges.filter((e) => e.type === ty).length }));
  const selectorEdges = graph.edges.filter((e) => e.type === 'selector');
  const podSelectors = new Map<string, string[]>();
  for (const e of selectorEdges) podSelectors.set(e.to, [...(podSelectors.get(e.to) ?? []), e.from]);
  const multiPods = [...podSelectors].filter(([, hs]) => hs.length >= 2).sort((a, b) => b[1].length - a[1].length);
  const spanning = SELECTOR_KINDS.flatMap((k) => graph.nodes.filter((n) => n.kind === k))
    .map((h) => {
      const owners = new Set(selectorEdges.filter((e) => e.from === h.key).map((e) => {
        const pod = graph.byKey.get(e.to)?.obj;
        const o = pod ? ownerOf(pod) : undefined;
        return o ? `${o.kind}/${o.name}` : '—';
      }));
      return { h, owners: [...owners] };
    })
    .filter((x) => x.owners.length > 1);
  // ストレージを通る鎖: Pod → PVC → PV → Node (名前の参照 2 本と配置 1 本)
  const storageChains = graph.nodes
    .filter((n) => n.kind === 'Pod')
    .flatMap((pod) =>
      graph.edges
        .filter((e) => e.type === 'nameRef' && e.from === pod.key && graph.byKey.get(e.to)?.kind === 'PersistentVolumeClaim')
        .map((e) => {
          const pv = graph.edges.find((x) => x.type === 'nameRef' && x.from === e.to)?.to;
          const pvNode = pv ? graph.edges.find((x) => x.type === 'placement' && x.from === pv)?.to : undefined;
          return { pod, pvc: e.to, pv, pvNode: pvNode ? graph.byKey.get(pvNode)?.name : undefined, podNode: pod.obj?.spec?.nodeName };
        }),
    );

  const missingSample = SAMPLE.filter((s) => !graph.byKey.has(keyOf(s.kind, s.name)));
  const presentSample = SAMPLE.filter((s) => graph.byKey.has(keyOf(s.kind, s.name)));
  const nearlyEmpty = listOf(cluster, 'Deployment').length === 0 && listOf(cluster, 'Pod').length < 2;

  async function runSample(items: SampleItem[], mode: 'create' | 'delete') {
    setBusy(true);
    setSampleErrors([]);
    const errors: string[] = [];
    let last: TraceEntry | null = null;
    try {
      for (const it of items) {
        const spec =
          mode === 'create'
            ? kubeSpec({
                label: t(`サンプル: ${it.kind} ${it.name} を作成`, `Sample: create ${it.kind} ${it.name}`),
                method: 'POST',
                path: kpath(it.res),
                params: [{ key: 'fieldManager', value: 'playground' }],
                body: it.manifest(),
              })
            : kubeSpec({ label: t(`サンプル: ${it.kind} ${it.name} を削除`, `Sample: delete ${it.kind} ${it.name}`), method: 'DELETE', path: kpath(it.res, it.name) });
        last = await send(spec, sample.runId);
        const st = statusOf(last);
        if (last.error || st) errors.push(`${it.kind} ${it.name}: ${st ? `${st.code} ${st.message ?? ''}` : last.error}`);
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    } finally {
      if (last) sample.finish(last);
      setSampleErrors(errors);
      setBusy(false);
    }
  }

  const pick = (key: string) => {
    setSel({ t: 'node', key });
  };

  return (
    <Page
      title={t('関係マップ', 'Relationship map')}
      lead={t(
        <>
          <p>
            「種類が多いうえに、ラベルセレクタで多対多につながるから Kubernetes は難しい」— その<strong>つながり</strong>を、demo 名前空間のライブな状態からそのまま描いたのがこの図です。線は<strong>4 種類しかありません</strong>:
          </p>
          <ul>
            <li>子が持ち主を指す ownerReferences</li>
            <li>セレクタがラベルで Pod を選ぶつながり (保存されず、毎回計算される)</li>
            <li>名前での参照</li>
            <li>Pod がどのノードにいるか (spec.nodeName)</li>
          </ul>
          <p>それぞれの線には「誰が書き、誰が読んで動き、いつ評価されるか」が決まっています。箱や線をクリックして確かめてください。</p>
        </>,
        <>
          <p>
            “Kubernetes is hard because there are so many kinds and label selectors link them many-to-many.” This graph draws exactly those <strong>links</strong>, live, from the demo namespace. There are{' '}
            <strong>only four kinds of line</strong>:
          </p>
          <ul>
            <li>ownerReferences from a child to its owner</li>
            <li>selectors choosing Pods by label (never stored, computed every time)</li>
            <li>references by name</li>
            <li>which node a Pod runs on (spec.nodeName)</li>
          </ul>
          <p>Each kind of line has a fixed answer to “who writes it, who acts on it, and when is it evaluated”. Click boxes and lines to see it.</p>
        </>,
      )}
    >
      <Card className={nearlyEmpty ? 'border-sky-300 bg-sky-50' : ''}>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-semibold">{t('サンプル一式', 'Sample set')}</span>
          {SAMPLE.map((s) => (
            <Badge key={s.kind + s.name} color={graph.byKey.has(keyOf(s.kind, s.name)) ? 'green' : 'slate'}>
              {KIND_STYLE[s.kind]?.short ?? s.kind} {s.name}
            </Badge>
          ))}
          <span className="flex-1" />
          <Button small disabled={busy || !missingSample.length} onClick={() => void runSample(missingSample, 'create')}>
            {busy ? t('送信中…', 'Sending…') : t('足りないものを作る (トレースに残る)', 'Create what is missing (traced)')}
          </Button>
          <Button small variant="danger" disabled={busy || !presentSample.length} onClick={() => void runSample(presentSample, 'delete')}>
            {t('サンプル一式を削除', 'Delete the sample set')}
          </Button>
        </div>
        <div className="mt-2 text-xs text-slate-600">
          {nearlyEmpty
            ? t(
                <>
                  <p>demo 名前空間がほぼ空なので、図にはノードくらいしか出ません。サンプル一式を作ると、多対多のつながりが見えます:</p>
                  <ul className="mt-1 list-disc pl-5">
                    <li>Deployment web (3 Pod)</li>
                    <li>Service web (app=web)</li>
                    <li>Deployment web-canary (1 Pod、app=web,track=canary)</li>
                    <li>PDB web (minAvailable 2、app=web)</li>
                  </ul>
                  <p className="mt-1">Service web と PDB web は、web と web-canary の両方の Pod を選びます。</p>
                </>,
                <>
                  <p>The demo namespace is nearly empty, so the graph shows little more than the nodes. Create the sample set to see many-to-many links:</p>
                  <ul className="mt-1 list-disc pl-5">
                    <li>Deployment web (3 Pods)</li>
                    <li>Service web (app=web)</li>
                    <li>Deployment web-canary (1 Pod, app=web,track=canary)</li>
                    <li>PDB web (minAvailable 2, app=web)</li>
                  </ul>
                  <p className="mt-1">Service web and PDB web select the Pods of both web and web-canary.</p>
                </>,
              )
            : t(
                'Deployment web + Service web + Deployment web-canary (app=web,track=canary) + PDB web (minAvailable 2)。PDB web は Node のメンテナンスページの退避 (eviction) の結果も変えるので、終わったら消してください。',
                'Deployment web + Service web + Deployment web-canary (app=web,track=canary) + PDB web (minAvailable 2). PDB web also changes the eviction results on the node maintenance page, so delete it when you are done.',
              )}
        </div>
        {sampleErrors.length > 0 && (
          <ul className="mt-2 list-disc pl-5 font-mono text-xs break-all text-rose-700">
            {sampleErrors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}
      </Card>

      <Section
        title={t('ライブの関係図', 'Live relationship graph')}
        aside={
          anySel && (
            <Button small variant="ghost" onClick={() => setSel(null)}>
              {t('選択を解除', 'Clear selection')}
            </Button>
          )
        }
      >
        <div className="flex flex-wrap gap-2">
          {EDGE_ORDER.map((ty) => {
            const st = EDGE_TYPES[ty];
            return (
              <div key={ty} className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${typeCard === ty ? 'border-indigo-400 bg-indigo-50' : 'border-slate-200 bg-white'}`}>
                <input type="checkbox" checked={shown[ty]} onChange={(e) => setShown({ ...shown, [ty]: e.target.checked })} aria-label={tr(st.title)} />
                <svg width={34} height={10} aria-hidden>
                  <line x1={1} y1={5} x2={33} y2={5} stroke={st.color} strokeWidth={2} strokeDasharray={st.dash} />
                </svg>
                <button type="button" className="font-medium text-slate-700 hover:text-indigo-700" onClick={() => setTypeCard(typeCard === ty ? null : ty)}>
                  {tr(st.title)}
                </button>
                <span className="text-slate-400">{graph.edges.filter((e) => e.type === ty).length}</span>
              </div>
            );
          })}
        </div>
        <Note>{t('チェックで線の表示を切り替え、名前をクリックすると説明が出ます。', 'Toggle each kind of line with its checkbox; click its name for an explanation.')}</Note>
        {typeCard && <EdgeTypeCard ty={typeCard} onClose={() => setTypeCard(null)} />}

        <div className="space-y-3">
          <Card className="overflow-x-auto p-2">
            <svg
              viewBox={`0 0 ${lay.width} ${lay.height}`}
              className="w-full"
              style={{ minWidth: Math.min(lay.width, 640) }}
              role="img"
              aria-label={t('demo 名前空間のオブジェクトとつながり', 'Objects in the demo namespace and their links')}
              onClick={() => setSel(null)}
            >
              <defs>
                {EDGE_ORDER.map((ty) => (
                  <marker key={ty} id={`rmap-arrow-${ty}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M0,0 L10,5 L0,10 z" fill={EDGE_TYPES[ty].color} />
                  </marker>
                ))}
              </defs>
              {lay.headers.map((h) => (
                <text key={h.x} x={h.x + h.w / 2} y={16} textAnchor="middle" fontSize={11} fontWeight={700} fill="#64748b">
                  {tr(h.title)}
                </text>
              ))}
              {visible.map((e) => {
                const s = lay.pos.get(e.from);
                const d = lay.pos.get(e.to);
                if (!s || !d) return null;
                const st = EDGE_TYPES[e.type];
                const active = activeEdges.has(e.id);
                const faint = graph.byKey.get(e.to)?.faint;
                const opacity = anySel ? (active ? 1 : 0.06) : faint ? 0.2 : 0.7;
                const path = edgePath(s, d, st.offset);
                return (
                  <g
                    key={e.id}
                    className="cursor-pointer"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setSel({ t: 'edge', id: e.id });
                    }}
                  >
                    <title>{`${tr(st.title)}: ${e.from} → ${e.to}\n${e.via}`}</title>
                    <path d={path} fill="none" stroke="transparent" strokeWidth={8} />
                    <path d={path} fill="none" stroke={st.color} strokeWidth={active ? st.width + 1 : st.width} strokeDasharray={st.dash} opacity={opacity} markerEnd={`url(#rmap-arrow-${e.type})`} />
                  </g>
                );
              })}
              {graph.nodes.map((n) => {
                const p = lay.pos.get(n.key);
                if (!p) return null;
                const ks = KIND_STYLE[n.kind] ?? KIND_STYLE.Pod;
                const selected = selNode?.key === n.key;
                const opacity = anySel ? (activeNodes.has(n.key) ? 1 : 0.3) : n.faint ? 0.55 : 1;
                return (
                  <g
                    key={n.key}
                    className="cursor-pointer"
                    opacity={opacity}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      pick(n.key);
                    }}
                  >
                    <title>{`${n.kind}/${n.name}${n.missing ? ` (${t('存在しない', 'does not exist')})` : ''}`}</title>
                    <rect
                      x={p.x}
                      y={p.y}
                      width={BOX_W}
                      height={BOX_H}
                      rx={5}
                      fill={n.missing ? '#fff1f2' : ks.fill}
                      stroke={n.missing ? '#e11d48' : selected ? '#4338ca' : ks.stroke}
                      strokeWidth={selected ? 2.5 : 1.2}
                      strokeDasharray={n.missing ? '4 3' : undefined}
                    />
                    <text x={p.x + 6} y={p.y + 11} fontSize={8} fontWeight={700} fill={n.missing ? '#be123c' : ks.text}>
                      {ks.short}
                      {n.missing ? ` · ${t('無い', 'missing')}` : ''}
                    </text>
                    <text x={p.x + 6} y={p.y + 24} fontSize={10} fontFamily="ui-monospace, monospace" fill="#0f172a">
                      {shortName(n.name)}
                    </text>
                    {n.kind === 'Pod' && n.obj && <circle cx={p.x + BOX_W - 8} cy={p.y + 8} r={3.5} fill={BADGE_HEX[podStatusColor(n.obj)]} />}
                  </g>
                );
              })}
            </svg>
            {graph.hiddenRootCa && (
              <p className="px-2 pt-1 text-[11px] text-slate-500">
                {t('ConfigMap kube-root-ca.crt は、ここで描いているフィールドからは参照されていないので省いています。', 'ConfigMap kube-root-ca.crt is hidden: none of the fields drawn here reference it.')}
              </p>
            )}
          </Card>
          <div className="space-y-3">
            {selNode ? (
              <NodeDetail node={selNode} graph={graph} visible={visible} onPick={pick} onPickEdge={(id) => setSel({ t: 'edge', id })} />
            ) : selEdge ? (
              <EdgeDetail edge={selEdge} graph={graph} onPick={pick} />
            ) : (
              <Card>
                <p className="text-xs text-slate-600">
                  {t(
                    '箱をクリックすると、その種類の役割・ラベルと、つながっている線ごとの「誰が書き、誰が解決するか」が出ます。線をクリックすると、その 1 本の説明が出ます。',
                    'Click a box to see what its kind does, its labels and, for each attached line, who wrote it and who resolves it. Click a line to explain that single link.',
                  )}
                </p>
              </Card>
            )}
          </div>
        </div>
      </Section>

      <div className="grid gap-3 md:grid-cols-2">
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('数えてみる', 'Counting')}</h3>
          <div className="flex flex-wrap gap-1.5">
            {kindCounts
              .filter((k) => k.n > 0)
              .map((k) => (
                <Badge key={k.kind}>
                  {KIND_STYLE[k.kind]?.short ?? k.kind} × {k.n}
                </Badge>
              ))}
          </div>
          <table className="mt-3 w-full text-xs">
            <tbody>
              {edgeCounts.map(({ ty, n }) => (
                <tr key={ty} className="border-b border-slate-100">
                  <td className="py-1 pr-2">
                    <svg width={28} height={8} aria-hidden className="mr-1 inline">
                      <line x1={1} y1={4} x2={27} y2={4} stroke={EDGE_TYPES[ty].color} strokeWidth={2} strokeDasharray={EDGE_TYPES[ty].dash} />
                    </svg>
                    {tr(EDGE_TYPES[ty].title)}
                  </td>
                  <td className="py-1 text-right font-mono">{n}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <Note>
            {t(
              'オブジェクトの種類はいくつあっても、線の種類はこの 4 つだけ。どの線も、1 つのフィールドと、それを見て動く 1 つのコンポーネントに対応している。',
              'However many kinds of object there are, there are only these four kinds of line, and each maps to one field and the component that acts on it.',
            )}
          </Note>
          {makers.length > 0 && (
            <>
              <h4 className="mt-3 mb-1 text-xs font-semibold text-slate-700">{t('誰が読んで、何を作るか', 'Who reads it and what it makes')}</h4>
              <ul className="divide-y divide-slate-100 text-xs">
                {makers.map((m) => (
                  <li key={m.kind} className="py-1">
                    <span className="font-medium text-slate-800">
                      {KIND_STYLE[m.kind]?.short ?? m.kind} × {m.n}
                    </span>{' '}
                    <span className="font-mono break-all text-slate-600">{m.controller}</span> → <span className="text-slate-600">{tr(m.makes)}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Card>
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('多対多になっているところ', 'Where it is many-to-many')}</h3>
          {multiPods.length === 0 && spanning.length === 0 && storageChains.length === 0 ? (
            <p className="text-xs text-slate-500">{t('(いまは無い。サンプル一式を作ると現れる)', '(none right now; create the sample set to see some)')}</p>
          ) : (
            <div className="space-y-3 text-xs">
              {multiPods.length > 0 && (
                <div>
                  <div className="font-semibold text-slate-700">
                    {t(`2 つ以上のセレクタに選ばれている Pod: ${multiPods.length}`, `Pods chosen by two or more selectors: ${multiPods.length}`)}
                  </div>
                  <ul className="mt-1 space-y-1">
                    {multiPods.slice(0, 4).map(([pod, holders]) => (
                      <li key={pod}>
                        <button type="button" className="font-mono text-indigo-700 hover:underline" onClick={() => pick(pod)}>
                          {shortName(graph.byKey.get(pod)?.name ?? pod, 28)}
                        </button>{' '}
                        ← {holders.map((h) => `${KIND_STYLE[graph.byKey.get(h)?.kind ?? '']?.short ?? ''} ${graph.byKey.get(h)?.name ?? h}`).join(', ')}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {spanning.length > 0 && (
                <div>
                  <div className="font-semibold text-slate-700">{t('複数の持ち主の Pod をまたいで選ぶセレクタ', 'Selectors that span Pods of several owners')}</div>
                  <ul className="mt-1 space-y-1">
                    {spanning.map(({ h, owners }) => (
                      <li key={h.key}>
                        <button type="button" className="font-mono text-indigo-700 hover:underline" onClick={() => pick(h.key)}>
                          {KIND_STYLE[h.kind]?.short ?? h.kind} {h.name}
                        </button>{' '}
                        → {owners.map((o) => shortName(o, 32)).join(', ')}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {storageChains.length > 0 && (
                <div>
                  <div className="font-semibold text-slate-700">
                    {t('ストレージを通る鎖: Pod → PVC → PV → Node (名前の参照 2 本 + 配置 1 本)', 'Chains through storage: Pod → PVC → PV → Node (two name references + one placement)')}
                  </div>
                  <ul className="mt-1 space-y-1">
                    {storageChains.map((c) => (
                      <li key={c.pod.key + c.pvc}>
                        <button type="button" className="font-mono text-indigo-700 hover:underline" onClick={() => pick(c.pod.key)}>
                          {shortName(c.pod.name, 24)}
                        </button>{' '}
                        →{' '}
                        <button type="button" className="font-mono text-indigo-700 hover:underline" onClick={() => pick(c.pvc)}>
                          PVC {graph.byKey.get(c.pvc)?.name}
                        </button>{' '}
                        →{' '}
                        {c.pv ? (
                          <>
                            <button type="button" className="font-mono text-indigo-700 hover:underline" onClick={() => pick(c.pv ?? '')}>
                              PV {shortName(graph.byKey.get(c.pv)?.name ?? c.pv, 18)}
                            </button>{' '}
                            → <span className="font-mono">{c.pvNode ?? '?'}</span>
                          </>
                        ) : (
                          <span className="text-slate-500">{t('PV はまだ無い (WaitForFirstConsumer: Pod のノードが決まってから作られる)', 'no PV yet (WaitForFirstConsumer: made once the Pod’s node is chosen)')}</span>
                        )}
                        <span className="ml-1 text-slate-500">
                          {c.podNode
                            ? c.pvNode && c.pvNode !== c.podNode
                              ? `· ${t(`ノードが違う: Pod は ${c.podNode}`, `different node: Pod is on ${c.podNode}`)}`
                              : `· ${t(`Pod も ${c.podNode}`, `Pod on ${c.podNode} too`)}`
                            : `· ${t('Pod はノード未定', 'Pod not scheduled yet')}`}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <Note>
                    {t(
                      'local-path の PV はノード上のディレクトリ。PV の spec.nodeAffinity がそのノードを指すので、Pod を消して作り直しても (StatefulSet の db-0 など)、default-scheduler は同じノードにしか置けない。',
                      'A local-path PV is a directory on a node. Its spec.nodeAffinity names that node, so when the Pod is deleted and recreated (a StatefulSet’s db-0, say), default-scheduler can only place it on the same node.',
                    )}
                  </Note>
                </div>
              )}
              <Note>
                {t(
                  <ul className="list-disc space-y-0.5 pl-4">
                    <li>セレクタに合うこと (破線) と、持ち主であること (実線) は別物。</li>
                    <li>Deployment web の app=web は web-canary の Pod にも合うが、持ち主の線は ReplicaSet から出ている。</li>
                    <li>Service と PDB は持ち主を気にせず、合う Pod 全部を相手にする。</li>
                  </ul>,
                  <ul className="list-disc space-y-0.5 pl-4">
                    <li>Matching a selector (dashed) and being the owner (solid) are different things.</li>
                    <li>Deployment web’s app=web also matches the web-canary Pods, yet the owner lines come from their ReplicaSet.</li>
                    <li>Services and PDBs ignore ownership and act on every Pod that matches.</li>
                  </ul>,
                )}
              </Note>
            </div>
          )}
        </Card>
      </div>

      {sample.entries.length > 0 && (
        <Section title={t('サンプル一式を送ったときのシーケンス図', 'Sequence diagram of the sample-set requests')}>
          <SequenceDiagram entries={sample.entries} />
        </Section>
      )}
      {sample.last && (
        <ChangeFeed
          since={sample.last.since - 5000}
          kinds={['Deployment', 'ReplicaSet', 'Pod', 'Service', 'EndpointSlice', 'PodDisruptionBudget', 'Event']}
          title={t('送ってから watch で見えた変化 (線が増えたり消えたりする理由)', 'Changes seen via watch since you sent (why lines appear and disappear)')}
        />
      )}

      <Section title={t('4 種類の線を並べる', 'The four kinds of line side by side')}>
        <FieldList
          rows={EDGE_ORDER.map((ty) => ({
            term: <span style={{ color: EDGE_TYPES[ty].color }}>{tr(EDGE_TYPES[ty].title)}</span>,
            desc: (
              <div className="space-y-0.5">
                <div>
                  <span className="text-slate-500">{t('保存場所', 'Stored in')}:</span> {tr(EDGE_TYPES[ty].stored)}
                </div>
                <div>
                  <span className="text-slate-500">{t('誰が書くか', 'Who writes it')}:</span> {tr(EDGE_TYPES[ty].writer)}
                </div>
                <div>
                  <span className="text-slate-500">{t('誰が解決 / 評価するか', 'Who resolves / evaluates it')}:</span> {tr(EDGE_TYPES[ty].resolver)}
                </div>
              </div>
            ),
            meta: (
              <>
                {t('いつ', 'When')}: {tr(EDGE_TYPES[ty].when)}
              </>
            ),
          }))}
        />
      </Section>

      <Section title={t('線が切れるとどうなるか (実測)', 'What happens when a link breaks (measured)')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-56 py-1 pr-2">{t('症状', 'Symptom')}</th>
                <th className="py-1 pr-2">{t('切れた線', 'Broken link')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">503 no endpoints available for service "typo"</td>
                <td className="py-1.5 pr-2">{t('Service の selector (app=wbe) に合う Pod が無い。EndpointSlice はあるが endpoints が null', 'No Pod matches the Service selector (app=wbe). The EndpointSlice exists but its endpoints are null')}</td>
                <td className="py-1.5">{t('selector と Pod のラベルを見比べる (この図で破線が 1 本も出ていない)', 'Compare the selector with the Pod labels (no dashed line leaves the Service here)')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">CreateContainerConfigError</td>
                <td className="py-1.5 pr-2">{t('名前で参照した ConfigMap が無い: "configmap \"app-config\" not found" (Pod の作成は 201 で通っている)', 'A ConfigMap referenced by name is missing: "configmap \"app-config\" not found" (the Pod was created with 201)')}</td>
                <td className="py-1.5">{t('ConfigMap を作る。kubelet が次に試したときに起動する (実測で約 12 秒)', 'Create the ConfigMap; the kubelet starts the container on its next try (about 12 s measured)')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">FailedMount</td>
                <td className="py-1.5 pr-2">{t('volume で参照した ConfigMap が無い。Pod は ContainerCreating のまま', 'A ConfigMap referenced as a volume is missing. The Pod stays ContainerCreating')}</td>
                <td className="py-1.5">{t('同上', 'Same as above')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">422 `selector` does not match template `labels`</td>
                <td className="py-1.5 pr-2">{t('Deployment が自分の作る Pod をセレクタで選べない。保存されない', 'The Deployment could not select the Pods it creates. Not stored')}</td>
                <td className="py-1.5">{t('テンプレートのラベルがセレクタを含むようにする', 'Make the template labels include the selector')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">422 spec.selector … field is immutable</td>
                <td className="py-1.5 pr-2">{t('Deployment の selector を変えようとした', 'Tried to change a Deployment’s selector')}</td>
                <td className="py-1.5">{t('別の名前で作り直す。Pod 側のラベルなら変えられる (養子縁組が起きる)', 'Recreate it under another name. Pod labels can change (adoption follows)')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">FailedScheduling 0/3 nodes are available</td>
                <td className="py-1.5 pr-2">{t('配置の線を引けない (どのノードも条件に合わない)。Pod は Pending', 'No placement line can be drawn (no node satisfies the Pod). The Pod stays Pending')}</td>
                <td className="py-1.5">
                  <Link to="/nodes/scheduling">{t('スケジューリング', 'Scheduling')}</Link>
                </td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じつながりを見る', 'See the same links with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo get pods -o custom-columns=NAME:.metadata.name,OWNER:.metadata.ownerReferences[0].name,NODE:.spec.nodeName</code> — {t('持ち主と配置の線', 'the owner and placement lines')}
          </li>
          <li>
            <code>kubectl -n demo get pods -l app=web --show-labels</code> — {t('セレクタの線 (計算するのは自分)', 'the selector lines (you do the computing)')}
          </li>
          <li>
            <code>kubectl -n demo get endpointslices -l kubernetes.io/service-name=web -o yaml</code> — {t('targetRef で Pod を名前で指している', 'targetRef names each Pod')}
          </li>
          <li>
            <code>kubectl -n demo describe pdb web</code> — {t('disruption-controller が数えた結果 (currentHealthy / disruptionsAllowed)', 'what disruption-controller counted (currentHealthy / disruptionsAllowed)')}
          </li>
          <li>
            <code>kubectl -n demo get pvc -o custom-columns=NAME:.metadata.name,VOLUME:.spec.volumeName,NODE:.metadata.annotations.volume\.kubernetes\.io/selected-node</code> — {t('PVC → PV の名前の参照と、scheduler が選んだノード', 'the PVC → PV name reference and the node the scheduler chose')}
          </li>
          <li>
            <code>kubectl get pv -o custom-columns=NAME:.metadata.name,CLAIM:.spec.claimRef.name,NODE:.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]</code> — {t('PV → Node の配置の線 (nodeAffinity)', 'the PV → Node placement line (nodeAffinity)')}
          </li>
          <li>
            <code>kubectl -n demo get controllerrevisions,jobs -o custom-columns=KIND:.kind,NAME:.metadata.name,OWNER:.metadata.ownerReferences[0].kind</code> — {t('StatefulSet / DaemonSet / CronJob が作ったもの', 'what StatefulSets / DaemonSets / CronJobs made')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/labels/ownership', label: t('所有と養子縁組', 'Ownership and adoption'), why: t('ラベルを 1 つ変えて、実線と破線が組み変わるのを見る', 'change one label and watch the solid and dashed lines re-link') },
          { to: '/labels/services', label: 'Service / EndpointSlice', why: t('セレクタ → EndpointSlice → targetRef の流れ', 'selector → EndpointSlice → targetRef') },
          { to: '/workloads/config', label: t('ConfigMap と参照', 'ConfigMaps and references'), why: t('名前の参照が起動時に解決されること', 'name references resolved at start-up') },
          { to: '/labels/selectors', label: t('ラベルとセレクタ', 'Labels and selectors'), why: t('セレクタの書き方と、API サーバーのエラー', 'selector syntax and the API server’s errors') },
          { to: '/workloads/statefulsets', label: 'StatefulSets', why: t('この図の新しい箱 (PVC、PV、ControllerRevision) を作って見る', 'create the new boxes in this graph (PVC, PV, ControllerRevision)') },
          { to: '/workloads/daemonsets', label: 'DaemonSets', why: t('この図の新しい箱 (ControllerRevision) を作って見る', 'create the new boxes in this graph (ControllerRevision)') },
          { to: '/workloads/jobs', label: t('Job と CronJob', 'Jobs and CronJobs'), why: t('この図の新しい箱 (CronJob の Job) を作って見る', 'create the new boxes in this graph (Jobs of a CronJob)') },
        ]}
      />
    </Page>
  );
}

// ---------------------------------------------------------------------------
// 詳細パネル
// ---------------------------------------------------------------------------

function EdgeTypeCard({ ty, onClose }: { ty: EdgeType; onClose: () => void }) {
  const st = EDGE_TYPES[ty];
  return (
    <Card className="border-indigo-200">
      <div className="flex items-start gap-2">
        <h3 className="flex-1 text-sm font-semibold" style={{ color: st.color }}>
          {tr(st.title)} <code className="ml-1 text-xs font-normal text-slate-500">{st.field}</code>
        </h3>
        <Button small variant="ghost" onClick={onClose}>
          ✕
        </Button>
      </div>
      <dl className="mt-2 grid gap-x-3 gap-y-1.5 text-xs sm:grid-cols-[9rem_1fr]">
        <dt className="font-semibold text-slate-500">{t('保存場所', 'Stored in')}</dt>
        <dd>{tr(st.stored)}</dd>
        <dt className="font-semibold text-slate-500">{t('誰が書くか', 'Written by')}</dt>
        <dd>{tr(st.writer)}</dd>
        <dt className="font-semibold text-slate-500">{t('誰が解決するか', 'Resolved by')}</dt>
        <dd>{tr(st.resolver)}</dd>
        <dt className="font-semibold text-slate-500">{t('いつ', 'When')}</dt>
        <dd>{tr(st.when)}</dd>
        <dt className="font-semibold text-slate-500">{t('実測', 'Measured')}</dt>
        <dd className="text-slate-700">{tr(st.measured)}</dd>
      </dl>
    </Card>
  );
}

/** 1 本の線について「誰が書き、誰が解決するか」 */
function edgeWho(e: GEdge, from: GNode, to: GNode): { writer: string; resolver: string } {
  switch (e.type) {
    case 'owner': {
      const writer =
        from.kind === 'Pod' && to.kind === 'ReplicaSet'
          ? t('replicaset-controller が Pod を作ったときに書いた (Event SuccessfulCreate)', 'Written by replicaset-controller when it created the Pod (Event SuccessfulCreate)')
          : from.kind === 'ReplicaSet' && to.kind === 'Deployment'
            ? t('deployment-controller が ReplicaSet を作ったときに書いた (Event ScalingReplicaSet)', 'Written by deployment-controller when it created the ReplicaSet (Event ScalingReplicaSet)')
            : from.kind === 'EndpointSlice'
              ? t('endpointslice-controller が Service のために作ったときに書いた', 'Written by endpointslice-controller when it created the slice for the Service')
              : to.kind === 'Website'
                ? t('website-controller が Server-Side Apply で作ったときに書いた', 'Written by website-controller when it created this with Server-Side Apply')
                : from.kind === 'Pod' && to.kind === 'StatefulSet'
                  ? t(
                      `statefulset-controller が Pod を作ったときに書いた (Event SuccessfulCreate "Create Pod ${from.name} in StatefulSet ${to.name} successful")`,
                      `Written by statefulset-controller when it created the Pod (Event SuccessfulCreate "Create Pod ${from.name} in StatefulSet ${to.name} successful")`,
                    )
                  : from.kind === 'Pod' && to.kind === 'DaemonSet'
                    ? t(`daemonset-controller がこのノード用に Pod を作ったときに書いた (Event SuccessfulCreate "Created pod: ${from.name}")`, `Written by daemonset-controller when it created the Pod for this node (Event SuccessfulCreate "Created pod: ${from.name}")`)
                    : from.kind === 'Pod' && to.kind === 'Job'
                      ? t('job-controller が Pod を作ったときに書いた (Event SuccessfulCreate)', 'Written by job-controller when it created the Pod (Event SuccessfulCreate)')
                      : from.kind === 'Job' && to.kind === 'CronJob'
                        ? t(`cronjob-controller が予定時刻に Job を作ったときに書いた (Event SuccessfulCreate "Created job ${from.name}")`, `Written by cronjob-controller when it created the Job at the scheduled time (Event SuccessfulCreate "Created job ${from.name}")`)
                        : from.kind === 'ControllerRevision'
                          ? t(
                              `${to.kind === 'StatefulSet' ? 'statefulset-controller' : 'daemonset-controller'} が Pod テンプレートの版をここに保存したときに書いた。この版の Pod はラベル controller-revision-hash にこの名前を持つ`,
                              `Written by ${to.kind === 'StatefulSet' ? 'statefulset-controller' : 'daemonset-controller'} when it saved a version of the Pod template here. Pods of this version carry this name in the label controller-revision-hash`,
                            )
                          : t('この子を作ったコントローラが書いた', 'Written by the controller that created this child');
      return {
        writer,
        resolver: t(
          `ガベージコレクタ: ${to.kind} ${to.name} が消えると、これも消される。${to.kind} のコントローラは、これで自分の子を数える`,
          `The garbage collector: when ${to.kind} ${to.name} is deleted, this goes too. The ${to.kind} controller counts its children through it`,
        ),
      };
    }
    case 'selector': {
      const writer = t(
        `${from.kind} ${from.name} の spec.selector (あなたが書いた条件) と Pod のラベルから計算した。この線そのものはどこにも保存されていない`,
        `Computed from the spec.selector of ${from.kind} ${from.name} (the condition you wrote) and the Pod labels. The line itself is stored nowhere`,
      );
      const resolver =
        from.kind === 'Service'
          ? t('endpointslice-controller: 合う Pod を Service の EndpointSlice に入れる (Ready かどうかも)', 'endpointslice-controller: puts matching Pods into the Service’s EndpointSlice (with their readiness)')
          : from.kind === 'ReplicaSet'
            ? t('replicaset-controller: replicas に数える。ラベルが合わなくなると ownerReferences を外して代わりを作る (実測で 3 秒以内)', 'replicaset-controller: counts it toward replicas. When the labels stop matching it removes the ownerReferences and creates a replacement (within 3 s measured)')
            : from.kind === 'Deployment'
              ? t('deployment-controller: この selector に pod-template-hash を足したものを各 ReplicaSet に書く。どの Pod が誰のものかは実線 (ownerReferences) が決める', 'deployment-controller: writes this selector plus pod-template-hash into each ReplicaSet. Which Pod belongs to whom is decided by the solid lines (ownerReferences)')
              : from.kind === 'StatefulSet'
                ? t('statefulset-controller: 番号付きの自分の Pod として数える (status.replicas / readyReplicas)', 'statefulset-controller: counts it as one of its numbered Pods (status.replicas / readyReplicas)')
                : from.kind === 'DaemonSet'
                  ? t('daemonset-controller: ノードごとの Pod として数える (desiredNumberScheduled / numberReady)', 'daemonset-controller: counts it as the Pod of its node (desiredNumberScheduled / numberReady)')
                  : from.kind === 'Job'
                    ? t('job-controller: active / succeeded / failed を数える。selector を省くと API サーバーが補ったものがここに入る', 'job-controller: counts active / succeeded / failed. If you left the selector out, this is the one the API server filled in')
                    : t('disruption-controller: currentHealthy に数える。Eviction API は minAvailable を下回る退避を 429 で断る', 'disruption-controller: counts it in currentHealthy. The Eviction API refuses evictions below minAvailable with 429');
      return { writer, resolver };
    }
    case 'nameRef': {
      if (from.kind === 'EndpointSlice')
        return {
          writer: t('endpointslice-controller が endpoints[].targetRef に Pod の名前を書いた', 'endpointslice-controller wrote the Pod’s name into endpoints[].targetRef'),
          resolver: t('各ノードの kube-proxy が EndpointSlice のアドレスを転送ルールにする', 'kube-proxy on every node turns the EndpointSlice addresses into forwarding rules'),
        };
      if (from.kind === 'StatefulSet')
        return {
          writer: t(`あなたが StatefulSet ${from.name} の spec.serviceName に書いた名前`, `The name you wrote in StatefulSet ${from.name}’s spec.serviceName`),
          resolver: t(
            `statefulset-controller が各 Pod に spec.hostname = Pod 名、spec.subdomain = ${to.name} として写す。headless Service ${to.name} と組んで Pod ごとの DNS 名に使われる`,
            `statefulset-controller copies it into every Pod as spec.subdomain = ${to.name} (with spec.hostname = the Pod name). Together with the headless Service ${to.name} it gives each Pod its own DNS name`,
          ),
        };
      if (from.kind === 'PersistentVolumeClaim') {
        const path = (to.obj?.spec?.local as { path?: string } | undefined)?.path;
        return {
          writer: t(
            'persistentvolume-controller が PV と結んだときに書いた (PVC の注釈 pv.kubernetes.io/bound-by-controller: yes)。PV は local-path-provisioner が spec.claimRef をこの PVC にして作った',
            'Written by persistentvolume-controller when it bound the PV (PVC annotation pv.kubernetes.io/bound-by-controller: yes). The PV was created by local-path-provisioner with spec.claimRef pointing at this PVC',
          ),
          resolver: t(
            `Pod のノードの kubelet が PV をマウントする${path ? ` (ノード上のディレクトリ ${path})` : ''}`,
            `The kubelet on the Pod’s node mounts the PV${path ? ` (a directory on the node: ${path})` : ''}`,
          ),
        };
      }
      if (to.kind === 'PersistentVolumeClaim') {
        const owner = from.obj ? ownerOf(from.obj) : undefined;
        const pvcNode = to.obj?.metadata.annotations?.['volume.kubernetes.io/selected-node'];
        return {
          writer:
            owner?.kind === 'StatefulSet'
              ? t(
                  `statefulset-controller が volumeClaimTemplates から書いた (<テンプレート名>-<Pod 名>)。PVC は Pod より先に作られる (Event "Create Claim … Pod ${from.name} in StatefulSet ${owner.name} success")`,
                  `Written by statefulset-controller from volumeClaimTemplates (<template>-<pod name>). The PVC is created before the Pod (Event "Create Claim … Pod ${from.name} in StatefulSet ${owner.name} success")`,
                )
              : t('Pod の spec を書いた人 (テンプレートなら、あなた)', 'Whoever wrote the Pod spec (you, if it came from a template)'),
          resolver: t(
            `default-scheduler: WaitForFirstConsumer なので、この Pod のノードを決めてから PVC に volume.kubernetes.io/selected-node を書き${pvcNode ? ` (いまは ${pvcNode})` : ''}、それから PV が作られる。その後 kubelet がマウントする`,
            `default-scheduler: with WaitForFirstConsumer it first picks this Pod’s node and writes volume.kubernetes.io/selected-node on the PVC${pvcNode ? ` (now ${pvcNode})` : ''}; only then is the PV created. The kubelet mounts it afterwards`,
          ),
        };
      }
      const node = from.obj?.spec?.nodeName;
      if (to.kind === 'ServiceAccount')
        return {
          writer: t('Pod の spec.serviceAccountName に書かれた名前', 'The name written in the Pod’s spec.serviceAccountName'),
          resolver: t('Pod はこの ServiceAccount の ID で動く (名前の参照)', 'The Pod runs with this ServiceAccount’s identity (a name reference)'),
        };
      return {
        writer: t('Pod の spec を書いた人 (Deployment のテンプレートなら、あなた)', 'Whoever wrote the Pod spec (you, if it came from a Deployment template)'),
        resolver: t(
          `${node ? `${node} の ` : ''}kubelet がコンテナ起動時に名前で探す。無ければ CreateContainerConfigError / FailedMount。作成時には確かめられない`,
          `The kubelet${node ? ` on ${node}` : ''} looks it up by name when starting the container. Missing → CreateContainerConfigError / FailedMount. Not checked at creation`,
        ),
      };
    }
    case 'placement':
      if (from.kind === 'PersistentVolume')
        return {
          writer: t(
            `local-path-provisioner が、最初の Pod がスケジュールされたノード (${to.name}) に PV を作ったときに spec.nodeAffinity に書いた`,
            `Written into spec.nodeAffinity by local-path-provisioner when it created the PV on the node the first Pod was scheduled to (${to.name})`,
          ),
          resolver: t(
            `default-scheduler: この PV に結ばれた PVC を使う後の Pod は ${to.name} にしか置けない (データがそのノードのディレクトリにあるから)`,
            `default-scheduler: later Pods using the PVC bound to this PV can only be placed on ${to.name} (the data is a directory on that node)`,
          ),
        };
      return {
        writer: t('default-scheduler が 1 回だけ書いた (binding、Event Scheduled)', 'default-scheduler wrote it exactly once (binding, Event Scheduled)'),
        resolver: t(`${to.name} の kubelet がコンテナを動かし、status を報告する`, `The kubelet on ${to.name} runs the containers and reports status`),
      };
  }
}

function EdgeLine({ e, graph, self, onPick, onPickEdge }: { e: GEdge; graph: Graph; self: string; onPick: (k: string) => void; onPickEdge: (id: string) => void }) {
  const from = graph.byKey.get(e.from);
  const to = graph.byKey.get(e.to);
  if (!from || !to) return null;
  const other = e.from === self ? to : from;
  const who = edgeWho(e, from, to);
  return (
    <li className="border-b border-slate-100 py-1.5">
      <div className="flex items-center gap-1">
        <span className="text-slate-400">{e.from === self ? '→' : '←'}</span>
        <button type="button" className="min-w-0 truncate font-mono text-indigo-700 hover:underline" title={`${other.kind}/${other.name}`} onClick={() => onPick(other.key)}>
          {KIND_STYLE[other.kind]?.short ?? other.kind} {other.name}
        </button>
        <span className="flex-1" />
        <button type="button" className="text-[10px] text-slate-400 hover:text-indigo-700" onClick={() => onPickEdge(e.id)}>
          {t('線', 'line')}
        </button>
      </div>
      <div className="font-mono text-[10px] break-all text-slate-500">{e.via}</div>
      <div className="text-[11px] text-slate-600">
        <span className="text-slate-400">{t('書く', 'writes')}:</span> {who.writer}
      </div>
      <div className="text-[11px] text-slate-600">
        <span className="text-slate-400">{t('解決', 'resolves')}:</span> {who.resolver}
      </div>
    </li>
  );
}

function NodeDetail({ node, graph, visible, onPick, onPickEdge }: { node: GNode; graph: Graph; visible: GEdge[]; onPick: (k: string) => void; onPickEdge: (id: string) => void }) {
  const info = KIND_INFO[node.kind];
  const mine = visible.filter((e) => e.from === node.key || e.to === node.key);
  const labels = Object.entries(node.obj?.metadata.labels ?? {});
  const selector = node.obj?.spec?.selector && SELECTOR_KINDS.includes(node.kind) ? selectorText(node.obj.spec.selector) : '';
  const st = node.obj?.status;
  const num = (k: string) => Number(st?.[k] ?? 0);
  const statusLine = !st
    ? ''
    : node.kind === 'StatefulSet'
      ? `replicas ${num('replicas')} · ready ${num('readyReplicas')} · current ${num('currentReplicas')} · updated ${num('updatedReplicas')}`
      : node.kind === 'DaemonSet'
        ? `desired ${num('desiredNumberScheduled')} · current ${num('currentNumberScheduled')} · ready ${num('numberReady')} · updated ${num('updatedNumberScheduled')}`
        : node.kind === 'Job'
          ? `active ${num('active')} · succeeded ${num('succeeded')} · failed ${num('failed')}`
          : node.kind === 'PersistentVolumeClaim' || node.kind === 'PersistentVolume'
            ? `phase ${st.phase ?? '—'}`
            : '';
  const selectedNode = node.kind === 'PersistentVolumeClaim' ? node.obj?.metadata.annotations?.['volume.kubernetes.io/selected-node'] : undefined;
  const pvPath = node.kind === 'PersistentVolume' ? (node.obj?.spec?.local as { path?: string } | undefined)?.path : undefined;
  return (
    <Card className="space-y-2 text-xs">
      <div>
        <Badge color="indigo">{node.kind}</Badge>
        <div className="mt-1 font-mono text-sm font-semibold break-all text-slate-900">{node.name}</div>
      </div>
      {info && (
        <div className="space-y-0.5 text-slate-600">
          <div>{tr(info.what)}</div>
          <div className="text-slate-500">
            <span className="text-slate-400">{t('動かす', 'acts')}:</span> {tr(info.actor)}
          </div>
        </div>
      )}
      {node.missing && (
        <Callout kind="danger">
          {node.kind === 'ConfigMap'
            ? t(
                `Pod が名前で参照しているが、存在しない。API サーバーは Pod をそのまま受け付け、kubelet が起動時に "configmap \"${node.name}\" not found" で止まる (実測と同じ形)。`,
                `A Pod references it by name, but it does not exist. The API server accepted the Pod anyway; the kubelet stops at start-up with "configmap \"${node.name}\" not found" (the measured pattern).`,
              )
            : node.kind === 'PersistentVolumeClaim' && node.template
              ? t(
                  `Pod が名前で参照しているが、存在しない。statefulset-controller はふつう PVC を Pod より先に作る (Event "Create Claim ${node.name} Pod ${node.template.pod} in StatefulSet ${node.template.sts} success")。`,
                  `A Pod references it by name, but it does not exist. statefulset-controller normally creates the PVC before the Pod (Event "Create Claim ${node.name} Pod ${node.template.pod} in StatefulSet ${node.template.sts} success").`,
                )
              : t('Pod が名前で参照しているが、存在しない。', 'A Pod references it by name, but it does not exist.')}
        </Callout>
      )}
      {node.kind === 'Pod' && node.obj && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge color={podStatusColor(node.obj)}>{podStatusText(node.obj)}</Badge>
          <span className="text-slate-500">{node.obj.spec?.nodeName ? `node: ${node.obj.spec.nodeName}` : t('ノード未定 (Pending)', 'no node yet (Pending)')}</span>
        </div>
      )}
      {statusLine && <div className="font-mono text-[11px] text-slate-600">{statusLine}</div>}
      {node.kind === 'PersistentVolumeClaim' && !node.missing && (
        <div className="space-y-0.5 text-slate-600">
          {node.template ? (
            <div>
              {t(
                `statefulset-controller が StatefulSet ${node.template.sts} の volumeClaimTemplates から Pod ${node.template.pod} のために作った。ownerReferences が無い (既定の保持ポリシー) ので、持ち主の線は出ず、ガベージコレクタも StatefulSet と一緒には消さない。`,
                `statefulset-controller made it from the volumeClaimTemplates of StatefulSet ${node.template.sts} for Pod ${node.template.pod}. It has no ownerReferences (default retention policy), so there is no owner line and the garbage collector does not delete it together with the StatefulSet.`,
              )}
            </div>
          ) : (
            <div>{t('あなた (か誰か) が直接作った PVC。', 'A PVC created directly by you (or someone).')}</div>
          )}
          {selectedNode && (
            <div>
              <code>volume.kubernetes.io/selected-node: {selectedNode}</code> — {t('default-scheduler が Pod のノードを決めて書いた (WaitForFirstConsumer)', 'written by default-scheduler once it chose the Pod’s node (WaitForFirstConsumer)')}
            </div>
          )}
        </div>
      )}
      {node.kind === 'PersistentVolume' && node.obj && (
        <div className="space-y-0.5 text-slate-600">
          {node.obj.spec?.claimRef?.name && (
            <div>
              <code>spec.claimRef</code> → PVC {node.obj.spec.claimRef.name}
            </div>
          )}
          {pvPath && (
            <div>
              <code>spec.local.path</code> {pvPath} — {t('ノード上のディレクトリ (local-path-provisioner が作った)', 'a directory on the node (made by local-path-provisioner)')}
            </div>
          )}
        </div>
      )}
      {selector && (
        <div>
          <span className="font-semibold text-slate-500">spec.selector</span> <code className="break-all">{selector}</code>
        </div>
      )}
      {labels.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {labels.map(([k, v]) => (
            <span key={k} className="rounded bg-slate-100 px-1 font-mono text-[10px] text-slate-700">
              {k}={v}
            </span>
          ))}
        </div>
      )}
      {EDGE_ORDER.map((ty) => {
        const list = mine.filter((e) => e.type === ty);
        if (!list.length) return null;
        return (
          <div key={ty}>
            <div className="font-semibold" style={{ color: EDGE_TYPES[ty].color }}>
              {tr(EDGE_TYPES[ty].title)} ({list.length})
            </div>
            <ul className="max-h-60 overflow-y-auto">
              {list.map((e) => (
                <EdgeLine key={e.id} e={e} graph={graph} self={node.key} onPick={onPick} onPickEdge={onPickEdge} />
              ))}
            </ul>
          </div>
        );
      })}
      {mine.length === 0 && <div className="text-slate-500">{t('表示中の線はつながっていない', 'No visible lines attached')}</div>}
    </Card>
  );
}

function EdgeDetail({ edge, graph, onPick }: { edge: GEdge; graph: Graph; onPick: (k: string) => void }) {
  const from = graph.byKey.get(edge.from);
  const to = graph.byKey.get(edge.to);
  if (!from || !to) return null;
  const st = EDGE_TYPES[edge.type];
  const who = edgeWho(edge, from, to);
  return (
    <Card className="space-y-2 text-xs">
      <div className="font-semibold" style={{ color: st.color }}>
        {tr(st.title)}
      </div>
      <div className="flex flex-wrap items-center gap-1 font-mono">
        <button type="button" className="text-indigo-700 hover:underline" onClick={() => onPick(from.key)}>
          {from.kind}/{from.name}
        </button>
        <span className="text-slate-400">→</span>
        <button type="button" className="text-indigo-700 hover:underline" onClick={() => onPick(to.key)}>
          {to.kind}/{to.name}
        </button>
      </div>
      <div className="font-mono text-[10px] break-all text-slate-500">{edge.via}</div>
      <div>
        <span className="font-semibold text-slate-500">{t('誰が書いたか', 'Who wrote it')}:</span> {who.writer}
      </div>
      <div>
        <span className="font-semibold text-slate-500">{t('誰が解決するか', 'Who resolves it')}:</span> {who.resolver}
      </div>
      <div>
        <span className="font-semibold text-slate-500">{t('いつ', 'When')}:</span> {tr(st.when)}
      </div>
      <div className="text-slate-600">
        <span className="font-semibold text-slate-500">{t('実測', 'Measured')}:</span> {tr(st.measured)}
      </div>
    </Card>
  );
}
