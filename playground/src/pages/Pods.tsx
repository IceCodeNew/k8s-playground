import { useEffect, useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, FieldList, Note, Page, PresetPicker, Related, Section, Select, Step, useNow } from '../components/ui';
import { getObject, listOf, podRestarts, podStatusText, useCluster, type Change, type K8sObject } from '../lib/cluster';
import { DEMO_IMAGE, KIND_INFO } from '../lib/catalog';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES } from '../lib/kube';
import { Link } from '../lib/router';
import { newRunId, useRun } from '../lib/trace';

// このページが demo に作るのは名前が pod- で始まる、持ち主 (ownerReferences) のない Pod だけ
const isMine = (p: K8sObject) => p.metadata.name.startsWith('pod-') && !p.metadata.ownerReferences?.length;
const isMineChange = (c: Change) => c.name.startsWith('pod-');
const FM = { key: 'fieldManager', value: 'playground' };

type PodManifest = { apiVersion: 'v1'; kind: 'Pod'; metadata: Record<string, unknown>; spec: Record<string, unknown> };

function whoamiPod(metadata: Record<string, unknown>, image: string = DEMO_IMAGE): PodManifest {
  const name = typeof metadata.name === 'string' ? metadata.name : 'pod-gen';
  return { apiVersion: 'v1', kind: 'Pod', metadata, spec: { containers: [{ name: 'whoami', image, args: ['--port=8080', `--name=${name}`], ports: [{ containerPort: 8080 }] }] } };
}

function busyboxPod(name: string, command: string[], spec: Record<string, unknown> = {}): PodManifest {
  return { apiVersion: 'v1', kind: 'Pod', metadata: { name }, spec: { ...spec, containers: [{ name: 'main', image: 'busybox:1.37', command }] } };
}

// ---------- Step 1: 作る ----------
type CreatePreset = { id: string; ok: boolean; title: Text; explain: Text; manifest: () => PodManifest };
const CREATE_PRESETS: CreatePreset[] = [
  {
    id: 'hello',
    ok: true,
    title: { ja: '素の Pod pod-hello を作る', en: 'Create a bare Pod pod-hello', 'zh-CN': '创建裸 Pod pod-hello' },
    explain: {
      ja: '201。返る Pod は status が {phase: Pending, qosClass: BestEffort} だけで nodeName は空。restartPolicy Always・terminationGracePeriodSeconds 30 が既定値として書き込まれる。イメージがノードにあれば約 1 秒で Running',
      en: '201. The returned Pod has only status {phase: Pending, qosClass: BestEffort} and no nodeName. Defaults restartPolicy Always and terminationGracePeriodSeconds 30 are filled in. With the image already on the node it is Running in about 1 s',
      'zh-CN': '201。返回的 Pod 仅有 status {phase: Pending, qosClass: BestEffort}，且没有 nodeName。API 服务器会填入默认值 restartPolicy Always 和 terminationGracePeriodSeconds 30。若节点已有该镜像，Pod 约 1 秒后进入 Running',
    },
    manifest: () => whoamiPod({ name: 'pod-hello', labels: { app: 'pod-hello' } }),
  },
  {
    id: 'gen',
    ok: true,
    title: { ja: 'generateName で名前を任せる', en: 'Let the server pick the name (generateName)', 'zh-CN': '让服务器取名（generateName）' },
    explain: {
      ja: '201。name の代わりに generateName "pod-gen-" を書くと、API サーバーが後ろに 5 文字足す (実測 pod-gen-wq858, pod-gen-c2cqh)。何度送っても 409 にならない',
      en: '201. With generateName "pod-gen-" instead of a name, the API server appends 5 characters (measured: pod-gen-wq858, pod-gen-c2cqh). Sending again never returns 409',
      'zh-CN': '201。用 generateName "pod-gen-" 代替 name 时，API 服务器会追加 5 个字符（实测：pod-gen-wq858、pod-gen-c2cqh）。重复发送也不会返回 409',
    },
    manifest: () => whoamiPod({ generateName: 'pod-gen-' }),
  },
  {
    id: 'noname',
    ok: false,
    title: { ja: '名前なし', en: 'No name', 'zh-CN': '没有名称' },
    explain: { ja: '422 "Pod \\"\\" is invalid: metadata.name: Required value: name or generateName is required"', en: '422 "Pod \\"\\" is invalid: metadata.name: Required value: name or generateName is required"', 'zh-CN': '422 "Pod \\"\\" is invalid: metadata.name: Required value: name or generateName is required"' },
    manifest: () => whoamiPod({}),
  },
  {
    id: 'badname',
    ok: false,
    title: { ja: '大文字と _ を含む名前', en: 'Name with capitals and _', 'zh-CN': '名称含大写字母和 _' },
    explain: {
      ja: '422 "metadata.name: Invalid value: \\"Pod_Hello\\": a lowercase RFC 1123 subdomain must consist of lower case alphanumeric characters, \'-\' or \'.\', …"。名前は小文字・数字・- と . だけ',
      en: '422 "metadata.name: Invalid value: \\"Pod_Hello\\": a lowercase RFC 1123 subdomain must consist of lower case alphanumeric characters, \'-\' or \'.\', …". Names are lowercase letters, digits, - and . only',
      'zh-CN': '422 "metadata.name: Invalid value: \\"Pod_Hello\\": a lowercase RFC 1123 subdomain must consist of lower case alphanumeric characters, \'-\' or \'.\', …"。名称只能包含小写字母、数字、- 和 .',
    },
    manifest: () => whoamiPod({ name: 'Pod_Hello' }),
  },
  {
    id: 'noimage',
    ok: false,
    title: { ja: 'image のないコンテナ', en: 'Container without an image', 'zh-CN': '容器缺少镜像' },
    explain: { ja: '422 "Pod \\"pod-noimg\\" is invalid: spec.containers[0].image: Required value"', en: '422 "Pod \\"pod-noimg\\" is invalid: spec.containers[0].image: Required value"', 'zh-CN': '422 "Pod \\"pod-noimg\\" is invalid: spec.containers[0].image: Required value"' },
    manifest: () => ({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'pod-noimg' }, spec: { containers: [{ name: 'main' }] } }),
  },
];

const COND_ORDER = ['PodScheduled', 'PodReadyToStartContainers', 'Initialized', 'ContainersReady', 'Ready'];
const COND_INFO: Record<string, { who: string; what: Text }> = {
  PodScheduled: { who: 'default-scheduler', what: { ja: 'ノードが決まった (spec.nodeName が書かれた)', en: 'A node was chosen (spec.nodeName written)', 'zh-CN': '已选定节点（已写入 spec.nodeName）' } },
  PodReadyToStartContainers: { who: 'kubelet', what: { ja: 'サンドボックスとネットワーク (Pod の IP) の準備ができた', en: 'Sandbox and network (the Pod IP) are ready', 'zh-CN': '沙箱和网络（Pod IP）已就绪' } },
  Initialized: { who: 'kubelet', what: { ja: 'init コンテナが全部終わった (なければすぐ True)', en: 'All init containers finished (True at once if there are none)', 'zh-CN': '所有 Init 容器均已完成（没有 Init 容器时立即为 True）' } },
  ContainersReady: { who: 'kubelet', what: { ja: '全コンテナが ready', en: 'Every container is ready', 'zh-CN': '所有容器均已就绪' } },
  Ready: { who: 'kubelet', what: { ja: 'Pod としてトラフィックを受けられる (Service の宛先になる)', en: 'The Pod can take traffic (becomes a Service endpoint)', 'zh-CN': 'Pod 可以接收流量（成为 Service 的端点）' } },
};

function ConditionTimeline({ pod }: { pod: K8sObject }) {
  const created = Date.parse(pod.metadata.creationTimestamp ?? '');
  const conds = [...(pod.status?.conditions ?? [])].sort(
    (a, b) => Date.parse(a.lastTransitionTime ?? '') - Date.parse(b.lastTransitionTime ?? '') || COND_ORDER.indexOf(a.type) - COND_ORDER.indexOf(b.type),
  );
  return (
    <FieldList
      rows={conds.map((c) => ({
        term: c.type,
        desc: (
          <>
            {COND_INFO[c.type] ? tr(COND_INFO[c.type].what) : ''}
            {c.reason && <span className="ml-1 font-mono text-amber-700">{c.reason}{c.message ? `: ${c.message}` : ''}</span>}
          </>
        ),
        meta: (
          <span className="inline-flex flex-wrap items-center gap-x-2">
            <Badge color={c.status === 'True' ? 'green' : 'amber'}>{c.status}</Badge>
            <span>
              {t('作成から', 'After create', '创建后')} <span className="font-mono">{Number.isNaN(created) || !c.lastTransitionTime ? '—' : `+${Math.round((Date.parse(c.lastTransitionTime) - created) / 1000)} s`}</span>
            </span>
            <span>
              {t('書き手', 'Writer', '写入方')} <span className="font-mono">{COND_INFO[c.type]?.who ?? '—'}</span>
            </span>
          </span>
        ),
      }))}
    />
  );
}

// ---------- Step 2: 解剖 ----------
type FieldRow = { path: string; what: Text; who: Text; get: (p: K8sObject) => unknown };
const FIELDS: FieldRow[] = [
  { path: 'metadata.name / generateName', what: { ja: '名前 (名前空間の中で一意)。generateName ならサーバーが接尾辞を足す', en: 'Name (unique in the namespace). With generateName the server adds a suffix', 'zh-CN': '名称（在命名空间内唯一）。使用 generateName 时，服务器会追加后缀' }, who: { ja: 'あなた', en: 'you', 'zh-CN': '用户' }, get: (p) => p.metadata.name },
  { path: 'metadata.labels', what: { ja: 'Service や ReplicaSet が Pod を選ぶ目印。作成後も変えられる', en: 'Tags Services and ReplicaSets select Pods by. Changeable after creation', 'zh-CN': 'Service 和 ReplicaSet 根据这些标签选择 Pod。创建后可以修改' }, who: { ja: 'あなた', en: 'you', 'zh-CN': '用户' }, get: (p) => p.metadata.labels },
  { path: 'metadata.ownerReferences', what: { ja: '持ち主のコントローラ。素の Pod にはない = 消えても誰も作り直さない', en: 'The owning controller. A bare Pod has none = nobody recreates it', 'zh-CN': '负责管理该 Pod 的控制器。裸 Pod 没有属主，删除后不会重建' }, who: { ja: 'コントローラ', en: 'a controller', 'zh-CN': '控制器' }, get: (p) => p.metadata.ownerReferences ?? null },
  { path: 'spec.containers[]', what: { ja: '動かすコンテナ (image・args・ports …)。作成後に変えられるのは image だけ', en: 'Containers to run (image, args, ports …). Only image can change later', 'zh-CN': '要运行的容器（镜像、args、端口等）。之后只能修改 image' }, who: { ja: 'あなた', en: 'you', 'zh-CN': '用户' }, get: (p) => p.spec?.containers?.map((c) => `${c.name}: ${c.image ?? ''}`) },
  { path: 'spec.restartPolicy', what: { ja: 'コンテナが終わったら再起動するか: Always (既定) / OnFailure / Never', en: 'Restart a container that exits? Always (default) / OnFailure / Never', 'zh-CN': '容器退出后是否重启。Always（默认）、OnFailure 或 Never' }, who: { ja: 'あなた (既定値は API サーバー)', en: 'you (default by the API server)', 'zh-CN': '用户（默认值由 API 服务器填充）' }, get: (p) => p.spec?.restartPolicy },
  { path: 'spec.terminationGracePeriodSeconds', what: { ja: '削除時、SIGTERM から SIGKILL までの猶予 (既定 30 秒)', en: 'On delete, seconds between SIGTERM and SIGKILL (default 30)', 'zh-CN': '删除时，发送 SIGTERM 到发送 SIGKILL 之间的秒数（默认 30 秒）' }, who: { ja: 'あなた (既定値は API サーバー)', en: 'you (default by the API server)', 'zh-CN': '用户（默认值由 API 服务器填充）' }, get: (p) => p.spec?.terminationGracePeriodSeconds },
  { path: 'spec.nodeName', what: { ja: 'どのノードで動くか。作成時は空', en: 'Which node runs it. Empty at creation', 'zh-CN': '运行 Pod 的节点。创建时为空' }, who: { ja: 'スケジューラ', en: 'scheduler', 'zh-CN': '调度器' }, get: (p) => p.spec?.nodeName ?? null },
  { path: 'spec.tolerations', what: { ja: 'not-ready / unreachable を 300 秒だけ許す既定の toleration が自動で付く', en: 'Default tolerations for not-ready / unreachable (300 s) are added automatically', 'zh-CN': '自动添加 not-ready 和 unreachable 的默认容忍（300 秒）' }, who: { ja: 'API サーバー (admission)', en: 'API server (admission)', 'zh-CN': 'API 服务器（准入阶段）' }, get: (p) => p.spec?.tolerations?.map((x) => `${x.key}:${x.effect} ${x.tolerationSeconds ?? ''}s`) },
  { path: 'status.phase', what: { ja: 'Pending → Running → Succeeded / Failed の大まかな段階', en: 'Coarse stage: Pending → Running → Succeeded / Failed', 'zh-CN': '总体阶段：Pending → Running → Succeeded / Failed' }, who: { ja: 'kubelet', en: 'kubelet', 'zh-CN': 'kubelet' }, get: (p) => p.status?.phase },
  { path: 'status.conditions[]', what: { ja: '段階の細目。lastTransitionTime が変わった時刻', en: 'Finer checkpoints; lastTransitionTime is when each flipped', 'zh-CN': '更细粒度的状态条件。lastTransitionTime 记录各条件最近一次变化的时间' }, who: { ja: 'スケジューラ / kubelet', en: 'scheduler / kubelet', 'zh-CN': '调度器 / kubelet' }, get: (p) => p.status?.conditions?.map((c) => `${c.type}=${c.status} @${c.lastTransitionTime?.slice(11, 19) ?? ''}`) },
  { path: 'status.podIP / hostIP', what: { ja: 'Pod の IP (中のコンテナ全員で共有) / ノードの IP', en: 'The Pod IP (shared by all its containers) / the node IP', 'zh-CN': 'Pod IP（其所有容器共享）/ 节点 IP' }, who: { ja: 'kubelet', en: 'kubelet', 'zh-CN': 'kubelet' }, get: (p) => `${p.status?.podIP ?? '—'} / ${p.status?.hostIP ?? '—'}` },
  { path: 'status.startTime', what: { ja: 'kubelet が Pod を受け取った時刻', en: 'When the kubelet accepted the Pod', 'zh-CN': 'kubelet 接受 Pod 的时间' }, who: { ja: 'kubelet', en: 'kubelet', 'zh-CN': 'kubelet' }, get: (p) => p.status?.startTime },
  { path: 'status.qosClass', what: { ja: 'requests/limits から決まる優先度の区分。何も書かなければ BestEffort', en: 'Class derived from requests/limits; BestEffort if none are set', 'zh-CN': '根据 requests 和 limits 确定的服务质量类别。两者均未设置时为 BestEffort' }, who: { ja: 'API サーバー (作成時)', en: 'API server (on create)', 'zh-CN': 'API 服务器（创建时）' }, get: (p) => p.status?.qosClass },
  { path: 'status.containerStatuses[]', what: { ja: 'コンテナごとの state (waiting / running / terminated)・restartCount・lastState', en: 'Per container: state (waiting / running / terminated), restartCount, lastState', 'zh-CN': '各容器的 state（waiting / running / terminated）、restartCount 和 lastState' }, who: { ja: 'kubelet', en: 'kubelet', 'zh-CN': 'kubelet' }, get: (p) => p.status?.containerStatuses?.map((c) => `${c.name}: ${Object.keys(c.state ?? {})[0] ?? '?'} restarts=${c.restartCount ?? 0}`) },
];

const short = (v: unknown) => {
  if (v === undefined) return '—';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 110 ? `${s.slice(0, 110)}…` : s;
};

// ---------- Step 3: restartPolicy × 終了コード ----------
const POLICIES = ['Always', 'OnFailure', 'Never'] as const;
type Policy = (typeof POLICIES)[number];
const MATRIX: Record<string, { phase: string; status: string; restarts: Text }> = {
  'Always-0': { phase: 'Running', status: 'Completed', restarts: { ja: '増え続ける (5 秒で 1、15 秒で 2、40 秒で 3、90 秒で 4)', en: 'keeps growing (1 at 5 s, 2 at 15 s, 3 at 40 s, 4 at 90 s)', 'zh-CN': '持续增加（5 秒时为 1，15 秒时为 2，40 秒时为 3，90 秒时为 4）' } },
  'Always-1': { phase: 'Running', status: 'Error', restarts: { ja: '増え続ける (exit 0 と同じ間隔)', en: 'keeps growing (same pace as exit 0)', 'zh-CN': '持续增加（与 exit 0 的节奏相同）' } },
  'OnFailure-0': { phase: 'Succeeded', status: 'Completed', restarts: { ja: '0', en: '0', 'zh-CN': '0' } },
  'OnFailure-1': { phase: 'Running', status: 'Error', restarts: { ja: '増え続ける (5 秒で 1、40 秒で 2、67 秒で 3)', en: 'keeps growing (1 at 5 s, 2 at 40 s, 3 at 67 s)', 'zh-CN': '持续增加（5 秒时为 1，40 秒时为 2，67 秒时为 3）' } },
  'Never-0': { phase: 'Succeeded', status: 'Completed', restarts: { ja: '0', en: '0', 'zh-CN': '0' } },
  'Never-1': { phase: 'Failed', status: 'Error', restarts: { ja: '0', en: '0', 'zh-CN': '0' } },
};

// ---------- Step 4: 削除と猶予 ----------
type DeletePreset = { id: string; pod: string; force: boolean; title: Text; explain: Text; manifest: () => PodManifest };
const DELETE_PRESETS: DeletePreset[] = [
  {
    id: 'whoami',
    pod: 'pod-hello',
    force: false,
    title: { ja: 'pod-hello (whoami) を消す', en: 'Delete pod-hello (whoami)', 'zh-CN': '删除 pod-hello（whoami）' },
    explain: {
      ja: '200 で Pod が返る (deletionTimestamp = 30 秒後、deletionGracePeriodSeconds 30、まだ Running)。kubelet Killing "Stopping container whoami"。whoami は SIGTERM ですぐ終わる (exit code 2) ので一瞬 Failed になり、約 0.6 秒で消える。持ち主がいないので誰も作り直さない',
      en: '200 with the Pod (deletionTimestamp 30 s ahead, deletionGracePeriodSeconds 30, still Running). kubelet Killing "Stopping container whoami". whoami exits right on SIGTERM (exit code 2), so the Pod is Failed for a moment and gone in about 0.6 s. It has no owner, so nobody recreates it',
      'zh-CN': '200，返回 Pod（deletionTimestamp 为 30 秒后，deletionGracePeriodSeconds 为 30，仍为 Running）。kubelet 发出 Killing "Stopping container whoami"。whoami 收到 SIGTERM 后立即退出（退出码 2），因此 Pod 短暂进入 Failed，并在约 0.6 秒后消失。这个 Pod 没有属主，删除后不会重建',
    },
    manifest: () => whoamiPod({ name: 'pod-hello', labels: { app: 'pod-hello' } }),
  },
  {
    id: 'sleep30',
    pod: 'pod-sleep',
    force: false,
    title: { ja: 'pod-sleep (sleep, 猶予 30 秒)', en: 'pod-sleep (sleep, 30 s grace)', 'zh-CN': 'pod-sleep（sleep，宽限期 30 秒）' },
    explain: {
      ja: '200、deletionGracePeriodSeconds 30。PID 1 の sleep は SIGTERM では終わらないので、kubelet は猶予を待ち切ってから SIGKILL する。消えるまで約 31 秒 (その間 Terminating)',
      en: '200, deletionGracePeriodSeconds 30. sleep as PID 1 does not exit on SIGTERM, so the kubelet waits out the grace period and then sends SIGKILL. About 31 s until it is gone (Terminating meanwhile)',
      'zh-CN': '200，deletionGracePeriodSeconds 为 30。作为 PID 1 的 sleep 收到 SIGTERM 后不会退出，因此 kubelet 等宽限期结束后发送 SIGKILL。Pod 约 31 秒后消失，期间显示 Terminating',
    },
    manifest: () => busyboxPod('pod-sleep', ['sleep', '3600']),
  },
  {
    id: 'sleep5',
    pod: 'pod-sleep5',
    force: false,
    title: { ja: 'pod-sleep5 (猶予 5 秒)', en: 'pod-sleep5 (5 s grace)', 'zh-CN': 'pod-sleep5（宽限期 5 秒）' },
    explain: {
      ja: '200、deletionGracePeriodSeconds 5。約 5.5 秒で消える。直前にコンテナが exit code 137 (SIGKILL) で終わり、phase Failed になる',
      en: '200, deletionGracePeriodSeconds 5. Gone in about 5.5 s. Just before, the container ends with exit code 137 (SIGKILL) and the phase becomes Failed',
      'zh-CN': '200，deletionGracePeriodSeconds 为 5。Pod 约 5.5 秒后消失。消失前，容器以退出码 137（SIGKILL）终止，Pod 阶段变为 Failed',
    },
    manifest: () => busyboxPod('pod-sleep5', ['sleep', '3600'], { terminationGracePeriodSeconds: 5 }),
  },
  {
    id: 'now',
    pod: 'pod-sleep',
    force: true,
    title: { ja: 'pod-sleep を gracePeriodSeconds=0 で消す', en: 'Delete pod-sleep with gracePeriodSeconds=0', 'zh-CN': '以 gracePeriodSeconds=0 删除 pod-sleep' },
    explain: {
      ja: '200、deletionGracePeriodSeconds 0、deletionTimestamp = 今。API からはすぐ消える (実測 0.04 秒後に 404)。kubelet の Killing "Stopping container main" も同じ秒',
      en: '200, deletionGracePeriodSeconds 0, deletionTimestamp = now. It vanishes from the API at once (404 0.04 s later in our measurement). The kubelet’s Killing "Stopping container main" is in the same second',
      'zh-CN': '200，deletionGracePeriodSeconds 为 0，deletionTimestamp 为当前时间。Pod 立即从 API 中消失（实测 0.04 秒后返回 404）。kubelet 在同一秒发出 Killing "Stopping container main"',
    },
    manifest: () => busyboxPod('pod-sleep', ['sleep', '3600']),
  },
];

function DeleteTimer({ name, since }: { name: string; since: number }) {
  const cluster = useCluster();
  const now = useNow(250);
  const pod = getObject(cluster, 'Pod', name);
  const [goneAt, setGoneAt] = useState<number | null>(null);
  useEffect(() => {
    if (!pod && goneAt === null) setGoneAt(Date.now());
  }, [pod, goneAt]);
  const secs = (((goneAt ?? now) - since) / 1000).toFixed(1);
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="font-mono">{name}</span>
      {goneAt === null ? (
        <>
          <Badge color="amber">{pod ? podStatusText(pod) : '…'}</Badge>
          <span>{t(`DELETE から ${secs} 秒 (まだある)`, `${secs} s since DELETE (still there)`, `发送 DELETE 后已过 ${secs} 秒（Pod 仍存在）`)}</span>
        </>
      ) : (
        <Badge color="slate">{t(`${secs} 秒で消えた (ライブ表示の遅れを含む)`, `gone after ${secs} s (incl. live-view lag)`, `${secs} 秒后消失（含实时视图延迟）`)}</Badge>
      )}
    </div>
  );
}

// ---------- Step 5: 書き換え ----------
type PatchPreset = { id: string; ok: boolean; title: Text; explain: Text; ct: string; body: (image: string) => unknown };
const PATCH_PRESETS: PatchPreset[] = [
  {
    id: 'args',
    ok: false,
    title: { ja: 'args を変える', en: 'Change args', 'zh-CN': '修改 args' },
    explain: {
      ja: '422 "spec: Forbidden: pod updates may not change fields other than `spec.containers[*].image`,`spec.initContainers[*].image`,`spec.activeDeadlineSeconds`,`spec.tolerations` (only additions to existing tolerations),`spec.terminationGracePeriodSeconds` …" のあとに差分 (-"--name=pod-hello" / +"--name=changed")',
      en: '422 "spec: Forbidden: pod updates may not change fields other than `spec.containers[*].image`,`spec.initContainers[*].image`,`spec.activeDeadlineSeconds`,`spec.tolerations` (only additions to existing tolerations),`spec.terminationGracePeriodSeconds` …" followed by a diff (-"--name=pod-hello" / +"--name=changed")',
      'zh-CN': '422 "spec: Forbidden: pod updates may not change fields other than `spec.containers[*].image`,`spec.initContainers[*].image`,`spec.activeDeadlineSeconds`,`spec.tolerations` (only additions to existing tolerations),`spec.terminationGracePeriodSeconds` …"，随后显示差异（-"--name=pod-hello" / +"--name=changed"）',
    },
    ct: CT.strategic,
    body: () => ({ spec: { containers: [{ name: 'whoami', args: ['--port=8080', '--name=changed'] }] } }),
  },
  {
    id: 'restart',
    ok: false,
    title: { ja: 'restartPolicy を変える', en: 'Change restartPolicy', 'zh-CN': '修改 restartPolicy' },
    explain: { ja: '同じ 422 Forbidden。差分は - "RestartPolicy": "Always", / + "RestartPolicy": "Never",', en: 'The same 422 Forbidden. The diff is - "RestartPolicy": "Always", / + "RestartPolicy": "Never",', 'zh-CN': '同样返回 422 Forbidden。差异为 - "RestartPolicy": "Always", / + "RestartPolicy": "Never",' },
    ct: CT.merge,
    body: () => ({ spec: { restartPolicy: 'Never' } }),
  },
  {
    id: 'node',
    ok: false,
    title: { ja: '別のノードへ移す (nodeName)', en: 'Move to another node (nodeName)', 'zh-CN': '迁移到另一节点（nodeName）' },
    explain: { ja: '同じ 422 Forbidden (差分は "NodeName")。Pod は動かせない。別のノードで動かすなら新しい Pod を作る', en: 'The same 422 Forbidden (diff on "NodeName"). Pods cannot move; to run elsewhere you create a new Pod', 'zh-CN': '同样返回 422 Forbidden（差异在 "NodeName"）。Pod 无法迁移。如需在其他节点运行，请创建新 Pod' },
    ct: CT.merge,
    body: () => ({ spec: { nodeName: 'worker-1' } }),
  },
  {
    id: 'labels',
    ok: true,
    title: { ja: 'ラベルを足す', en: 'Add a label', 'zh-CN': '添加标签' },
    explain: { ja: '200。metadata (ラベルなど) は spec と違って自由に変えられる。コンテナには影響しない', en: '200. Unlike spec, metadata (labels etc.) can change freely. The container is not touched', 'zh-CN': '200。metadata（包括标签等）可以自由修改，容器不受影响。spec 则限制可修改的字段' },
    ct: CT.merge,
    body: () => ({ metadata: { labels: { color: 'blue' } } }),
  },
  {
    id: 'image',
    ok: true,
    title: { ja: 'image を変える', en: 'Change the image', 'zh-CN': '修改镜像' },
    explain: {
      ja: '200。返る Pod は metadata.generation 2、spec の image は新しいが status はまだ古い image。kubelet Killing "Container whoami definition changed, will be restarted" → Pulled / Created / Started。同じ Pod (名前・ノードはそのまま) で RESTARTS が 1 になり、lastState は exit code 2',
      en: '200. The returned Pod has metadata.generation 2; spec shows the new image while status still shows the old one. kubelet Killing "Container whoami definition changed, will be restarted" → Pulled / Created / Started. Same Pod (name and node unchanged), RESTARTS becomes 1, lastState exit code 2',
      'zh-CN': '200。返回的 Pod 中，metadata.generation 为 2，spec 已显示新镜像，status 仍显示旧镜像。kubelet 依次发出 Killing "Container whoami definition changed, will be restarted" → Pulled / Created / Started。Pod 的名称和节点未变，RESTARTS 增至 1，lastState 中的退出码为 2',
    },
    ct: CT.strategic,
    body: (image) => ({ spec: { containers: [{ name: 'whoami', image }] } }),
  },
];

export function Pods() {
  const cluster = useCluster();
  const [createId, setCreateId] = useState('hello');
  const createPreset = CREATE_PRESETS.find((p) => p.id === createId) ?? CREATE_PRESETS[0];
  const create = useRun();
  const [createOk, setCreateOk] = useState(true);
  const [watchPod, setWatchPod] = useState('');
  const inspect = useRun();
  const [inspected, setInspected] = useState<K8sObject | null>(null);
  const [inspectName, setInspectName] = useState('');
  const [rp, setRp] = useState<Policy>('Always');
  const [code, setCode] = useState(0);
  const restart = useRun();
  const [deleteId, setDeleteId] = useState('whoami');
  const deletePreset = DELETE_PRESETS.find((p) => p.id === deleteId) ?? DELETE_PRESETS[0];
  const del = useRun();
  const [deleted, setDeleted] = useState<{ name: string; at: number } | null>(null);
  const [patchId, setPatchId] = useState('image');
  const patchPreset = PATCH_PRESETS.find((p) => p.id === patchId) ?? PATCH_PRESETS[0];
  const patch = useRun();
  const [patchOk, setPatchOk] = useState(true);
  const [busy, setBusy] = useState(false);

  const mine = listOf(cluster, 'Pod').filter(isMine);
  const names = mine.map((p) => p.metadata.name);
  const pick = (want: string) => (names.includes(want) ? want : (names.includes('pod-hello') ? 'pod-hello' : (names[0] ?? '')));
  const watched = getObject(cluster, 'Pod', pick(watchPod));
  const target = pick(inspectName);
  const hello = getObject(cluster, 'Pod', 'pod-hello');
  const helloImage = hello?.spec?.containers?.find((c) => c.name === 'whoami')?.image ?? DEMO_IMAGE;
  const nextImage = helloImage === DEMO_IMAGE ? 'traefik/whoami:v1.11.0' : DEMO_IMAGE;
  const exitName = `pod-${rp.toLowerCase()}-exit${code}`;
  const exitPod = getObject(cluster, 'Pod', exitName);
  const measured = MATRIX[`${rp}-${code}`];
  const delPod = getObject(cluster, 'Pod', deletePreset.pod);

  const cm = createPreset.manifest();
  const createSpec = kubeSpec({
    label: t('Pod を作成', 'Create a Pod', '创建 Pod'),
    method: 'POST',
    path: kpath(RES.pods),
    params: [{ ...FM, hint: t('managedFields に記録される書き手の名前', 'The writer name recorded in managedFields', '记录在 managedFields 中的写入方名称') }],
    body: cm,
  });

  const ensure = async (m: PodManifest) => {
    setBusy(true);
    try {
      await send(kubeSpec({ label: t(`Pod ${String(m.metadata.name)} を作成`, `Create Pod ${String(m.metadata.name)}`, `创建 Pod ${String(m.metadata.name)}`), method: 'POST', path: kpath(RES.pods), params: [FM], body: m }), del.runId);
    } finally {
      setBusy(false);
    }
  };

  const cleanup = async () => {
    setBusy(true);
    const runId = newRunId();
    try {
      for (const p of mine) {
        await send(kubeSpec({ label: t(`Pod ${p.metadata.name} を削除`, `Delete Pod ${p.metadata.name}`, `删除 Pod ${p.metadata.name}`), method: 'DELETE', path: kpath(RES.pods, p.metadata.name), params: [{ key: 'gracePeriodSeconds', value: '0' }] }), runId);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title={t('Pod', 'Pod', 'Pod')}
      lead={t(
        <>
          <p>
            Pod は Kubernetes がノードに置く<strong>最小の単位</strong>です。Deployment も StatefulSet も Job も、最後に作るのはこの Pod です。
          </p>
          <ul>
            <li>中身は 1 つ以上のコンテナ</li>
            <li>同じ Pod のコンテナは同じノードで動く</li>
            <li><strong>1 つの IP を共有</strong>する (localhost で互いに届く)</li>
          </ul>
          <p>
            このページでは「素の Pod」(コントローラを通さず直接作った Pod) を作り、状態の移り変わり、再起動のルール、削除にかかる時間、作成後に変えられない項目を実際のクラスタで確かめます。素の Pod
            には持ち主がいないので、消せば二度と戻りません。
          </p>
        </>,
        <>
          <p>
            A Pod is the <strong>smallest unit</strong> Kubernetes places on a node. Deployments, StatefulSets and Jobs all end up creating Pods.
          </p>
          <ul>
            <li>It holds one or more containers</li>
            <li>Containers of one Pod run on the same node</li>
            <li>They <strong>share one IP</strong> (they reach each other via localhost)</li>
          </ul>
          <p>
            Here you create “bare” Pods (created directly, not through a controller) and check on the real cluster how their state moves, the restart rules, how long deletion takes and which fields cannot change after
            creation. A bare Pod has no owner, so once deleted it never comes back.
          </p>
        </>,
        <>
          <p>
            Pod 是 Kubernetes 调度到节点上的<strong>最小单位</strong>。Deployment、StatefulSet 和 Job 最终都会创建 Pod。
          </p>
          <ul>
            <li>一个 Pod 包含一个或多个容器</li>
            <li>同一 Pod 中的容器在同一节点上运行</li>
            <li>这些容器<strong>共享一个 IP</strong>，可通过 localhost 互相访问</li>
          </ul>
          <p>
            在真实集群中创建裸 Pod（直接创建，不经由控制器），观察它的状态变化、重启规则、删除耗时，以及创建后哪些字段无法修改。裸 Pod 没有属主，删除后不会重建。
          </p>
        </>,
      )}
    >
      <Section title={t('Pod の位置づけ', 'Where a Pod sits', 'Pod 在集群中的位置')}>
        <Card>
          <svg viewBox="0 0 640 170" className="w-full max-w-2xl" role="img" aria-label="Pod">
            <rect x="10" y="10" width="420" height="150" rx="10" fill="#f8fafc" stroke="#94a3b8" />
            <text x="22" y="30" fontSize="12" fill="#475569">{t('ノード worker-2 (kubelet が動かす)', 'Node worker-2 (run by its kubelet)', '节点 worker-2（由其 kubelet 运行 Pod）')}</text>
            <rect x="30" y="42" width="380" height="104" rx="8" fill="#eef2ff" stroke="#6366f1" />
            <text x="42" y="60" fontSize="12" fill="#3730a3">Pod pod-duo · IP 10.42.2.227</text>
            <rect x="46" y="72" width="150" height="56" rx="6" fill="#fff" stroke="#6366f1" />
            <text x="58" y="94" fontSize="12" fill="#1e293b">whoami</text>
            <text x="58" y="112" fontSize="11" fill="#64748b">:8080</text>
            <rect x="244" y="72" width="150" height="56" rx="6" fill="#fff" stroke="#6366f1" />
            <text x="256" y="94" fontSize="12" fill="#1e293b">client (busybox)</text>
            <text x="256" y="112" fontSize="11" fill="#64748b">wget localhost:8080</text>
            <line x1="244" y1="100" x2="200" y2="100" stroke="#0f766e" strokeWidth="2" markerEnd="url(#pods-arrow)" />
            <rect x="460" y="20" width="170" height="44" rx="6" fill="#fff7ed" stroke="#f59e0b" />
            <text x="472" y="38" fontSize="11" fill="#92400e">default-scheduler</text>
            <text x="472" y="54" fontSize="11" fill="#92400e">{t('spec.nodeName を書く', 'writes spec.nodeName', '写入 spec.nodeName')}</text>
            <rect x="460" y="100" width="170" height="44" rx="6" fill="#ecfdf5" stroke="#10b981" />
            <text x="472" y="118" fontSize="11" fill="#065f46">kubelet</text>
            <text x="472" y="134" fontSize="11" fill="#065f46">{t('起動して status を書く', 'starts it, writes status', '启动 Pod，写入 status')}</text>
            <line x1="460" y1="42" x2="414" y2="60" stroke="#f59e0b" markerEnd="url(#pods-arrow)" />
            <line x1="460" y1="122" x2="414" y2="110" stroke="#10b981" markerEnd="url(#pods-arrow)" />
            <defs>
              <marker id="pods-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" fill="#475569" />
              </marker>
            </defs>
          </svg>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>{tr(KIND_INFO.Pod.what)} — {tr(KIND_INFO.Pod.actor)}</li>
            <li>
              {t(
                '実測: whoami と busybox の 2 コンテナの Pod で、busybox から wget localhost:8080 すると whoami が答えた (remoteAddr 127.0.0.1)。status.podIPs は 1 つだけ',
                'Measured: in a Pod with whoami and busybox, wget localhost:8080 from busybox was answered by whoami (remoteAddr 127.0.0.1). status.podIPs has a single IP',
                '实测：在包含 whoami 和 busybox 的 Pod 中，从 busybox 执行 wget localhost:8080，whoami 返回了响应（remoteAddr 127.0.0.1）。status.podIPs 仅包含一个 IP',
              )}
            </li>
            <li>
              {t(
                <>コンテナそのもの (イメージ・コマンド・リソース・プローブ) は <Link to="/workloads/containers">コンテナ</Link> のページで扱います。</>,
                <>The containers themselves (image, command, resources, probes) are covered on the <Link to="/workloads/containers">Containers</Link> page.</>,
                <>参见<Link to="/workloads/containers">容器</Link>页面，了解镜像、命令、资源和探针。</>,
              )}
            </li>
          </ul>
        </Card>
      </Section>

      <Step n={1} title={t('Pod を作り、状態の移り変わりを見る', 'Create a Pod and watch its state change', '创建 Pod 并观察状态变化')} done={!!hello && hello.status?.phase === 'Running'}>
        <PresetPicker presets={CREATE_PRESETS} value={createId} onChange={setCreateId} />
        <Expectation ok={createPreset.ok}>{tr(createPreset.explain)}</Expectation>
        {createPreset.id === 'hello' && hello && (
          <Callout kind="info">{t('pod-hello はもうあります。このまま送ると 409 になります。作り直すなら Step 4 で消してから。', 'pod-hello already exists; sending now returns 409. Delete it in Step 4 to start over.', 'pod-hello 已存在，现在发送会返回 409。要重新开始，请在第 4 步删除它。')}</Callout>
        )}
        <HttpExchange
          spec={createSpec}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={(e) => {
            setCreateOk(createPreset.ok);
            create.finish(e);
          }}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={createOk} />}
        <ClusterBoard filter={isMine} title={t('このページの Pod (pod-*、ライブ)', 'This page’s Pods (pod-*, live)', '本页的 Pod（pod-*，实时）')} onPodClick={(p) => setWatchPod(p.metadata.name)} />
        {watched && (
          <Card>
            <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
              <span className="font-semibold">{t('conditions の順番', 'Order of the conditions', '条件变化顺序')}</span>
              <Select value={watched.metadata.name} onChange={setWatchPod} options={names.map((n) => ({ value: n, label: n }))} />
              <Badge color="indigo">phase {watched.status?.phase ?? '—'}</Badge>
            </div>
            <ConditionTimeline pod={watched} />
            <div className="mt-2">
              <Note>
                {t(
                  '実測 (イメージがノードにある場合): watch では ADDED (Pending) → nodeName と PodScheduled=True → Initialized=True・ContainerCreating → PodReadyToStartContainers=True → Running・ContainersReady=True・Ready=True の 5 回。全部で約 1 秒。lastTransitionTime は秒単位なので同じ秒のものは上の順に並べている',
                  'Measured (image already on the node): the watch saw 5 events — ADDED (Pending) → nodeName and PodScheduled=True → Initialized=True, ContainerCreating → PodReadyToStartContainers=True → Running, ContainersReady=True, Ready=True — within about 1 s. lastTransitionTime has second resolution, so ties are shown in that order',
                  '实测（节点已有镜像）：watch 在约 1 秒内收到 5 个事件：ADDED (Pending) → nodeName 和 PodScheduled=True → Initialized=True、ContainerCreating → PodReadyToStartContainers=True → Running、ContainersReady=True、Ready=True。lastTransitionTime 精确到秒，同一秒内的条件按此顺序显示',
                )}
              </Note>
            </div>
          </Card>
        )}
        {create.entries.length > 0 && <SequenceDiagram entries={create.entries} />}
        {create.last && <ChangeFeed since={create.last.since} kinds={['Pod', 'Event']} filter={isMineChange} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送请求后通过监视看到的变化')} />}
      </Step>

      <Step n={2} title={t('Pod の中身を読む (GET)', 'Read a Pod (GET)', '读取 Pod（GET）')} done={!!inspected}>
        <p className="text-sm text-slate-600">
          {t(
            'API が返す本物の Pod を読み、各フィールドを誰が書いたのかを確かめます。あなたが書くのは metadata と spec の一部だけで、spec.nodeName はスケジューラ、status はほとんど kubelet が書きます。',
            'Read the real Pod the API returns and see who wrote each field. You write only metadata and part of spec; the scheduler writes spec.nodeName and the kubelet writes most of status.',
            '读取 API 返回的实际 Pod，查看各字段由谁写入。用户只写入 metadata 和部分 spec。调度器写入 spec.nodeName，kubelet 写入大部分 status。',
          )}
        </p>
        {names.length > 0 ? (
          <Field label={t('読む Pod', 'Pod to read', '要读取的 Pod')}>
            <Select value={target} onChange={setInspectName} options={names.map((n) => ({ value: n, label: n }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('先に Step 1 で pod-hello を作ってください。', 'Create pod-hello in Step 1 first.', '先在第 1 步创建 pod-hello。')}</Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${target} を取得`, `Get Pod ${target}`, `获取 Pod ${target}`), method: 'GET', path: kpath(RES.pods, target || 'pod-hello') })}
          runId={inspect.runId}
          sendLabel={t('取得 (GET)', 'Get (GET)', '获取（GET）')}
          onResponse={(e, json) => {
            inspect.finish(e);
            setInspected(json?.kind === 'Pod' ? (json as unknown as K8sObject) : null);
          }}
        />
        <Card>
          <FieldList
            rows={FIELDS.map((f) => ({
              term: f.path,
              desc: tr(f.what),
              meta: (
                <>
                  {t('書き手', 'Writer', '写入方')}: {tr(f.who)}
                  {inspected && (
                    <>
                      {' · '}
                      {t(`${inspected.metadata.name} の値`, `Value in ${inspected.metadata.name}`, `${inspected.metadata.name} 中的值`)}: <span className="font-mono break-all text-slate-700">{short(f.get(inspected))}</span>
                    </>
                  )}
                </>
              ),
            }))}
          />
          {!inspected && <p className="mt-2 text-xs text-slate-500">{t('値 (GET すると出る)', 'Value (after GET)', '值（GET 后）')}</p>}
          <div className="mt-3">
            <Note>
              {t(
                '作成直後 (POST の応答) の status は {phase: Pending, qosClass: BestEffort} だけ。restartPolicy・terminationGracePeriodSeconds・serviceAccountName・既定の tolerations・ServiceAccount トークンの volume (kube-api-access-…) は書かなくても API サーバーが埋める',
                'Right after creation (the POST response) status is only {phase: Pending, qosClass: BestEffort}. restartPolicy, terminationGracePeriodSeconds, serviceAccountName, the default tolerations and the ServiceAccount token volume (kube-api-access-…) are filled in by the API server even if you omit them',
                '刚创建时（POST 响应），status 仅为 {phase: Pending, qosClass: BestEffort}。即使省略 restartPolicy、terminationGracePeriodSeconds、serviceAccountName、默认容忍和 ServiceAccount 令牌卷（kube-api-access-…），API 服务器也会填充这些字段',
              )}
            </Note>
          </div>
        </Card>
      </Step>

      <Step n={3} title={t('コンテナが終わったら? (restartPolicy × 終了コード)', 'When a container exits (restartPolicy × exit code)', '容器退出时（restartPolicy × 退出码）')} done={!!exitPod}>
        <p className="text-sm text-slate-600">
          {t(
            'busybox で "echo hello; exit 0" / "exit 1" とすぐ終わるコンテナを作り、restartPolicy ごとに kubelet がどうするかを比べます。再起動は Pod を作り直すのではなく、同じ Pod の中でコンテナを起動し直すことです (RESTARTS が増える)。',
            'Create busybox containers that exit immediately ("echo hello; exit 0" / "exit 1") and compare what the kubelet does for each restartPolicy. A restart re-runs the container inside the same Pod (RESTARTS grows); it does not create a new Pod.',
            '创建立即退出的 busybox 容器（"echo hello; exit 0" / "exit 1"），比较各 restartPolicy 下 kubelet 的行为。重启会在同一个 Pod 中重新运行容器（RESTARTS 增加），不会创建新 Pod。',
          )}
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="restartPolicy">
            <Select value={rp} onChange={(v) => setRp(POLICIES.find((x) => x === v) ?? 'Always')} options={POLICIES.map((x) => ({ value: x, label: x }))} />
          </Field>
          <Field label={t('終了コード', 'Exit code', '退出码')}>
            <Select value={String(code)} onChange={(v) => setCode(Number(v))} options={[{ value: '0', label: 'exit 0' }, { value: '1', label: 'exit 1' }]} />
          </Field>
        </div>
        <Expectation ok>
          {t(
            `201。phase ${measured.phase}、STATUS ${measured.status}、RESTARTS ${tr(measured.restarts)}`,
            `201. phase ${measured.phase}, STATUS ${measured.status}, RESTARTS ${tr(measured.restarts)}`,
            `201。phase 为 ${measured.phase}，STATUS 为 ${measured.status}，RESTARTS 为 ${tr(measured.restarts)}`,
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${exitName} を作成`, `Create Pod ${exitName}`, `创建 Pod ${exitName}`), method: 'POST', path: kpath(RES.pods), params: [FM], body: busyboxPod(exitName, ['sh', '-c', `echo hello; exit ${code}`], { restartPolicy: rp, terminationGracePeriodSeconds: 1 }) })}
          runId={restart.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={restart.finish}
        />
        {restart.last && <ResultSummary entry={restart.last.entry} expectOk />}
        {exitPod && (
          <div className="flex flex-wrap gap-2 text-xs">
            <Badge color="indigo">{exitName}</Badge>
            <Badge>phase {exitPod.status?.phase ?? '—'}</Badge>
            <Badge>STATUS {podStatusText(exitPod)}</Badge>
            <Badge>RESTARTS {podRestarts(exitPod)}</Badge>
          </div>
        )}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('実測した結果 (k3s v1.37.3)', 'Measured results (k3s v1.37.3)', '实测结果（k3s v1.37.3）')}</h3>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="py-1 pr-2">restartPolicy</th>
                <th className="py-1 pr-2">exit</th>
                <th className="py-1 pr-2">phase</th>
                <th className="py-1 pr-2">STATUS</th>
                <th className="py-1">RESTARTS</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {POLICIES.flatMap((p) =>
                [0, 1].map((c) => {
                  const r = MATRIX[`${p}-${c}`];
                  return (
                    <tr key={`${p}-${c}`} className={`border-b border-slate-100 ${p === rp && c === code ? 'bg-indigo-50' : ''}`}>
                      <td className="py-1 pr-2">{p}</td>
                      <td className="py-1 pr-2">{c}</td>
                      <td className="py-1 pr-2">{r.phase}</td>
                      <td className="py-1 pr-2">{r.status}</td>
                      <td className="py-1 font-sans">{tr(r.restarts)}</td>
                    </tr>
                  );
                }),
              )}
            </tbody>
          </table>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>{t('Always は exit 0 (成功) でも再起動する。常駐するサーバー向けの設定で、Deployment の Pod はこれ', 'Always restarts even after exit 0 (success). It is meant for long-running servers; Deployment Pods use it', '即使 exit 0（成功），Always 也会重启容器。它适用于长期运行的服务，Deployment 创建的 Pod 使用此策略')}</li>
            <li>
              {t(
                '再起動を繰り返している間も phase は Running のまま (Ready=False、reason ContainersNotReady)。間隔は約 10 → 20 → 40 → 80 秒と倍々に延び、kubelet が BackOff "Back-off restarting failed container main in pod …" を出す (exit 0 でも)',
                'While it keeps restarting the phase stays Running (Ready=False, reason ContainersNotReady). The gap doubles, about 10 → 20 → 40 → 80 s, and the kubelet emits BackOff "Back-off restarting failed container main in pod …" (even for exit 0)',
                '在反复重启期间，phase 保持 Running（Ready=False，原因为 ContainersNotReady）。重启间隔逐次加倍，约为 10 → 20 → 40 → 80 秒。即使 exit 0，kubelet 也会发出 BackOff "Back-off restarting failed container main in pod …"',
              )}
            </li>
            <li>
              {t(
                'CrashLoopBackOff は 1.37 ではほとんど見えない: 待っている間も containerStatuses の state は terminated (Completed / Error) のままで、kubectl の STATUS もそれを出す。watch では再起動の直前に一瞬 (約 0.1 秒) だけ waiting {reason: CrashLoopBackOff, message: "back-off 1m20s restarting failed container=main …"} が現れた',
                'CrashLoopBackOff is hardly visible in 1.37: during the wait the containerStatuses state stays terminated (Completed / Error), and kubectl’s STATUS shows that. A watch showed waiting {reason: CrashLoopBackOff, message: "back-off 1m20s restarting failed container=main …"} only for about 0.1 s right before a restart',
                '在 1.37 中，很难看到 CrashLoopBackOff：等待重启时，containerStatuses 中的 state 保持 terminated（Completed / Error），kubectl 的 STATUS 也显示该状态。实测 watch 只在重启前约 0.1 秒看到 waiting {reason: CrashLoopBackOff, message: "back-off 1m20s restarting failed container=main …"}',
              )}
            </li>
            <li>{t('最後まで走って終わる処理を何度も確実に動かすなら Job を使う', 'For run-to-completion work you want retried reliably, use a Job', '要运行需要可靠重试的一次性任务，请使用 Job')} (<Link to="/workloads/jobs">Job</Link>)</li>
          </ul>
        </Card>
        {restart.entries.length > 0 && <SequenceDiagram entries={restart.entries} />}
      </Step>

      <Step n={4} title={t('Pod を消す (削除と猶予期間)', 'Delete a Pod (deletion and grace period)', '删除 Pod（删除流程与宽限期）')} done={!!deleted}>
        <p className="text-sm text-slate-600">
          {t(
            'DELETE を送ると API サーバーは Pod にすぐ印 (deletionTimestamp) を付け、ノードの kubelet がコンテナに SIGTERM を送ります。コンテナが自分で終わらなければ、猶予期間が過ぎたところで SIGKILL です。kubelet が止まったのを確かめてから、Pod は API から消えます。',
            'On DELETE the API server marks the Pod (deletionTimestamp) at once, and the node’s kubelet sends SIGTERM to the containers. If a container does not exit by itself, it gets SIGKILL when the grace period ends. Once the kubelet confirms the stop, the Pod disappears from the API.',
            '收到 DELETE 后，API 服务器立即标记 Pod（deletionTimestamp），节点上的 kubelet 向容器发送 SIGTERM。若容器没有自行退出，宽限期结束时 kubelet 会发送 SIGKILL。kubelet 确认容器停止后，Pod 就会从 API 中消失。',
          )}
        </p>
        <PresetPicker presets={DELETE_PRESETS.map((p) => ({ ...p, ok: true }))} value={deleteId} onChange={setDeleteId} />
        <Expectation ok>{tr(deletePreset.explain)}</Expectation>
        {!delPod && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span>{t(`${deletePreset.pod} がまだありません。`, `${deletePreset.pod} does not exist yet.`, `${deletePreset.pod} 尚不存在。`)}</span>
            <Button small disabled={busy} onClick={() => void ensure(deletePreset.manifest())}>
              {t(`${deletePreset.pod} を作る`, `Create ${deletePreset.pod}`, `创建 ${deletePreset.pod}`)}
            </Button>
          </div>
        )}
        <HttpExchange
          spec={kubeSpec({
            label: t(`Pod ${deletePreset.pod} を削除`, `Delete Pod ${deletePreset.pod}`, `删除 Pod ${deletePreset.pod}`),
            method: 'DELETE',
            path: kpath(RES.pods, deletePreset.pod),
            params: deletePreset.force ? [{ key: 'gracePeriodSeconds', value: '0', hint: t('猶予期間を上書きする。0 は待たずに API から消す', 'Overrides the grace period; 0 removes it from the API without waiting', '覆盖宽限期。设为 0 时无需等待，Pod 会立即从 API 中移除') }] : undefined,
          })}
          runId={del.runId}
          disabled={!delPod}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)', '删除（DELETE）')}
          onResponse={(e) => {
            del.finish(e);
            if (e.response?.status === 200) setDeleted({ name: deletePreset.pod, at: Date.now() });
          }}
        />
        {del.last && <ResultSummary entry={del.last.entry} expectOk />}
        {deleted && <DeleteTimer key={deleted.at} name={deleted.name} since={deleted.at} />}
        {del.entries.length > 0 && <SequenceDiagram entries={del.entries} />}
        <Callout kind="tip" title={t('Deployment の Pod との違い', 'Compared with Deployment Pods', '与 Deployment 创建的 Pod 比较')}>
          {t(
            <>
              素の Pod は消えたらそれきりです。ReplicaSet が持ち主の Pod を消すと、replicaset-controller が数の不足を見てすぐ別の名前の Pod を作ります (<Link to="/basics/control-loop">宣言と制御ループ</Link>)。Pod
              を生かし続けたいなら <Link to="/workloads/replicasets">ReplicaSet</Link> / <Link to="/workloads/deployments">Deployment</Link> に任せます。
            </>,
            <>
              A bare Pod is gone for good once deleted. When you delete a Pod owned by a ReplicaSet, replicaset-controller notices the shortfall and immediately creates a Pod with a new name (
              <Link to="/basics/control-loop">Desired state and control loops</Link>). To keep Pods alive, leave them to a <Link to="/workloads/replicasets">ReplicaSet</Link> /{' '}
              <Link to="/workloads/deployments">Deployment</Link>.
            </>,
            <>
              裸 Pod 删除后不会重建。删除 ReplicaSet 管理的 Pod 时，replicaset-controller 会发现副本不足，并立即创建一个不同名称的 Pod（参见<Link to="/basics/control-loop">期望状态与控制回路</Link>）。要持续运行 Pod，请交给 <Link to="/workloads/replicasets">ReplicaSet</Link> 或{' '}
              <Link to="/workloads/deployments">Deployment</Link> 管理。
            </>,
          )}
        </Callout>
      </Step>

      <Step n={5} title={t('作った Pod を書き換える (PATCH)', 'Change a running Pod (PATCH)', '修改运行中的 Pod（PATCH）')} done={helloImage !== DEMO_IMAGE}>
        <p className="text-sm text-slate-600">
          {t(
            'Pod の spec はほとんど変えられません。変えられるのは image など数項目だけで、image を変えると kubelet が同じ Pod の中でコンテナを起動し直します。対象は pod-hello です。',
            'A Pod’s spec is almost entirely fixed. Only a few fields such as image can change, and changing the image makes the kubelet restart the container inside the same Pod. The target is pod-hello.',
            'Pod 的 spec 几乎不可变，只有 image 等少数字段可以修改。修改镜像后，kubelet 会在原 Pod 中重启容器。本步操作的目标是 pod-hello。',
          )}
        </p>
        <PresetPicker presets={PATCH_PRESETS} value={patchId} onChange={setPatchId} />
        <Expectation ok={patchPreset.ok}>{tr(patchPreset.explain)}</Expectation>
        {!hello && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span>{t('pod-hello がありません。', 'pod-hello does not exist.', 'pod-hello 不存在。')}</span>
            <Button small disabled={busy} onClick={() => void ensure(whoamiPod({ name: 'pod-hello', labels: { app: 'pod-hello' } }))}>
              {t('pod-hello を作る', 'Create pod-hello', '创建 pod-hello')}
            </Button>
          </div>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t('Pod pod-hello を変更', 'Patch Pod pod-hello', '修补 Pod pod-hello'), method: 'PATCH', path: kpath(RES.pods, 'pod-hello'), params: [FM], contentType: patchPreset.ct, body: patchPreset.body(nextImage) })}
          runId={patch.runId}
          disabled={!hello}
          sendLabel={t('変更 (PATCH)', 'Patch (PATCH)', '修补（PATCH）')}
          onResponse={(e) => {
            setPatchOk(patchPreset.ok);
            patch.finish(e);
          }}
        />
        {patch.last && <ResultSummary entry={patch.last.entry} expectOk={patchOk} />}
        {hello && (
          <div className="flex flex-wrap gap-2 text-xs">
            <Badge color="indigo">pod-hello</Badge>
            <Badge>spec image {helloImage}</Badge>
            <Badge>status image {hello.status?.containerStatuses?.[0]?.image ?? '—'}</Badge>
            <Badge>RESTARTS {podRestarts(hello)}</Badge>
          </div>
        )}
        {patch.entries.length > 0 && <SequenceDiagram entries={patch.entries} />}
        {patch.last && <ChangeFeed since={patch.last.since} kinds={['Pod', 'Event']} filter={isMineChange} title={t('PATCH のあとの変化', 'Changes after the PATCH', 'PATCH 后的变化')} />}
      </Step>

      <Section title={t('後片付け', 'Clean up', '清理')}>
        <Card>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <Button variant="danger" small disabled={busy || mine.length === 0} onClick={() => void cleanup()}>
              {t(`このページの Pod を消す (${mine.length})`, `Delete this page’s Pods (${mine.length})`, `删除本页的 Pod（${mine.length}）`)}
            </Button>
            <span className="text-xs text-slate-500">
              {t(
                'demo の、名前が pod- で始まり持ち主のいない Pod だけを gracePeriodSeconds=0 で消す: ',
                'Deletes only Pods in demo whose name starts with pod- and that have no owner, with gracePeriodSeconds=0: ',
                '仅删除 demo 命名空间中名称以 pod- 开头且没有属主的 Pod，使用 gracePeriodSeconds=0：',
              )}
              <span className="font-mono">{names.join(', ') || '—'}</span>
            </span>
          </div>
        </Card>
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-72 py-1 pr-2">{t('エラー (実測)', 'Error (measured)', '错误（实测）')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '解决方法')}</th>
              </tr>
            </thead>
            <tbody>
              {[
                ['422 metadata.name: Required value: name or generateName is required', t('名前も generateName もない', 'Neither name nor generateName', '没有设置 name 或 generateName'), t('name か generateName を書く', 'Set name or generateName', '设置 name 或 generateName')],
                ['422 metadata.name: Invalid value: "Pod_Hello": a lowercase RFC 1123 subdomain …', t('大文字や _ を含む名前', 'Name with capitals or _', '名称含大写字母或 _'), t('小文字・数字・- と . にする', 'Use lowercase letters, digits, - and .', '使用小写字母、数字、- 和 .')],
                ['422 spec.containers[0].image: Required value', t('コンテナに image がない', 'A container has no image', '容器缺少镜像'), t('image を書く', 'Set image', '设置 image')],
                ['422 spec.restartPolicy: Unsupported value: "Sometimes": supported values: "Always", "OnFailure", "Never"', t('restartPolicy に無い値', 'Unknown restartPolicy value', 'restartPolicy 的值未知'), t('3 つのどれかにする', 'Use one of the three', '从三个值中选一个')],
                ['422 spec: Forbidden: pod updates may not change fields other than `spec.containers[*].image`, …', t('作成後の Pod の spec を変えようとした', 'Tried to change a running Pod’s spec', '尝试修改运行中 Pod 的 spec'), t('Pod を作り直す。普段は Deployment のテンプレートを変える', 'Recreate the Pod; normally change the Deployment template', '重新创建 Pod。通常应修改 Deployment 的模板')],
                ['409 AlreadyExists', t('同じ名前の Pod がある', 'A Pod with that name exists', '已存在同名 Pod'), t('消してから作るか generateName を使う', 'Delete it first or use generateName', '先删除已有 Pod，或使用 generateName')],
                ['404 pods "…" not found', t('その名前の Pod がない (もう消えた)', 'No Pod with that name (already gone)', '同名 Pod 不存在（已删除）'), t('名前を確かめる。素の Pod は消えたら戻らない', 'Check the name; a bare Pod never comes back', '核对名称。裸 Pod 删除后不会重建')],
              ].map(([err, cause, fix]) => (
                <tr key={err} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-2 font-mono break-all">{err}</td>
                  <td className="py-1.5 pr-2">{cause}</td>
                  <td className="py-1.5">{fix}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '使用 kubectl 查看相同结果')}>
        <ul>
          <li>
            <code>kubectl -n demo get pods -w</code> — {t('phase / STATUS / RESTARTS の変化を流し続ける', 'stream phase / STATUS / RESTARTS changes', '持续查看 phase / STATUS / RESTARTS 的变化')}
          </li>
          <li>
            <code>kubectl -n demo get pod pod-hello -o yaml</code> — {t('Step 2 の GET と同じ', 'the same as the GET in Step 2', '与第 2 步的 GET 相同')}
          </li>
          <li>
            <code>kubectl -n demo describe pod pod-always-exit1</code> — {t('conditions・lastState・Event (BackOff など) をまとめて見る', 'conditions, lastState and Events (BackOff …) together', '同时查看条件、lastState 和 Event（BackOff 等）')}
          </li>
          <li>
            <code>kubectl -n demo delete pod pod-sleep</code> — {t('Step 4 の DELETE', 'the DELETE in Step 4', '与第 4 步的 DELETE 相同')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/workloads/containers', label: t('コンテナ', 'Containers', '容器'), why: t('Pod の中身: イメージ・コマンド・init コンテナ・リソース', 'What is inside a Pod: image, command, init containers, resources', 'Pod 的内部配置：镜像、命令、Init 容器和资源') },
          { to: '/workloads/replicasets', label: 'ReplicaSet', why: t('Pod の数を保ち、消えたら作り直す', 'Keep a number of Pods and recreate the missing ones', '维持指定数量的 Pod，重建缺少的 Pod') },
          { to: '/workloads/deployments', label: 'Deployment', why: t('Pod の数を保ち、消えたら作り直す', 'Keep a number of Pods and recreate the missing ones', '维持指定数量的 Pod，重建缺少的 Pod') },
          { to: '/workloads/probes', label: t('プローブ', 'Probes', '探针'), why: t('Ready をいつ True にするかを決める readinessProbe と、再起動させる livenessProbe', 'readinessProbe decides when Ready turns True; livenessProbe triggers restarts', 'readinessProbe 决定 Ready 何时变为 True，livenessProbe 触发重启') },
          { to: '/nodes/scheduling', label: t('スケジューリング', 'Scheduling', '调度'), why: t('PodScheduled が False のままになるとき', 'When PodScheduled stays False', 'PodScheduled 保持 False 的情况') },
        ]}
      />
    </Page>
  );
}
