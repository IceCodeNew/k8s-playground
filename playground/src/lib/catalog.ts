// この playground の登場人物 (ID・ノード・デモアプリ・API の種類) とシーケンス図のレーン。
// k3s/tokens.csv・k3s/manifests/playground-seed.yaml・k3s/seed/nodes.json・docker-compose.yml を変えたらここも合わせる。
import type { Text } from './i18n';

export type IdentityId = 'admin' | 'alice' | 'bob';

export const IDENTITIES: Array<{ id: IdentityId; user: string; groups: string[]; summary: Text }> = [
  {
    id: 'admin',
    user: 'admin',
    groups: ['system:masters'],
    summary: {
      ja: 'system:masters グループ。認可 (RBAC) を通らずに何でもできる特権グループ。playground サーバー自身もこの ID で動く',
      en: 'In the system:masters group, which skips authorization (RBAC) entirely and can do anything. The playground server itself uses this identity',
      'zh-CN': '属于 system:masters 特权组。该组绕过 RBAC 授权检查，可以执行任何操作。playground 服务器也使用这个身份',
    },
  },
  {
    id: 'alice',
    user: 'alice',
    groups: ['developers'],
    summary: {
      ja: 'developers グループ。demo 名前空間でだけ ClusterRole edit (RoleBinding developers-edit)。ノードや他の名前空間は見られない',
      en: 'In the developers group: ClusterRole edit in the demo namespace only (RoleBinding developers-edit). Cannot see nodes or other namespaces',
      'zh-CN': '属于 developers 组。RoleBinding developers-edit 仅在 demo 命名空间内授予 ClusterRole edit，无法查看 Node 或其他命名空间',
    },
  },
  {
    id: 'bob',
    user: 'bob',
    groups: ['viewers'],
    summary: {
      ja: 'viewers グループ。demo 名前空間でだけ ClusterRole view (RoleBinding viewers-view)。読むだけで、Secret は読めない',
      en: 'In the viewers group: ClusterRole view in the demo namespace only (RoleBinding viewers-view). Read-only, and cannot read Secrets',
      'zh-CN': '属于 viewers 组。RoleBinding viewers-view 仅在 demo 命名空间内授予只读的 ClusterRole view，无法读取 Secret',
    },
  },
];

export const NODE_INFO: Record<string, Text> = {
  'control-plane': {
    ja: 'kube-apiserver・controller-manager・scheduler・データストア (kine + SQLite) と kubelet。NoSchedule の taint があるので普通の Pod は来ない',
    en: 'kube-apiserver, controller-manager, scheduler, the datastore (kine + SQLite) and a kubelet. Its NoSchedule taint keeps ordinary Pods away',
    'zh-CN': '控制平面节点，运行 kube-apiserver、controller-manager、scheduler、数据存储（kine + SQLite）和 kubelet。NoSchedule 污点阻止普通 Pod 调度到此节点',
  },
  'worker-1': { ja: 'kubelet + kube-proxy + flannel。zone-a、disktype=ssd', en: 'kubelet + kube-proxy + flannel. zone-a, disktype=ssd', 'zh-CN': 'kubelet + kube-proxy + flannel。zone-a、disktype=ssd' },
  'worker-2': { ja: 'kubelet + kube-proxy + flannel。zone-b、disktype=hdd', en: 'kubelet + kube-proxy + flannel. zone-b, disktype=hdd', 'zh-CN': 'kubelet + kube-proxy + flannel。zone-b、disktype=hdd' },
};

/** デモアプリ: どのページもこのイメージを使う */
export const DEMO_IMAGE = 'traefik/whoami:v1.12.0';

export const DEMO_APP_INFO: Text = {
  ja: 'traefik/whoami (4.7 MB)。/api で自分の Pod 名 (hostname)・IP・受け取ったヘッダーを JSON で返す。/health は GET で今の状態コード (最初は 200)、POST でボディの数字 (500 など) に切り替わる (メモリ上の値なのでコンテナが再起動すると 200 に戻る)',
  en: 'traefik/whoami (4.7 MB). /api returns its Pod name (hostname), IPs and the headers it received as JSON. GET /health returns the current status code (200 at first); POST /health with a number in the body (500, …) switches it (kept in memory, so it goes back to 200 when the container restarts)',
  'zh-CN': 'traefik/whoami（4.7 MB）。/api 以 JSON 返回应用所在的 Pod 名称（hostname）、IP 和收到的请求头。GET /health 返回当前状态码，初始值为 200。POST /health 将状态码改为请求体中的数字，例如 500。该值保存在内存中，容器重启后恢复为 200',
};

/** リソースの種類ごとの一言と「誰がこれを見て動くか」 */
export const KIND_INFO: Record<string, { what: Text; actor: Text }> = {
  Pod: {
    what: { ja: '1 つ以上のコンテナの組。スケジュールの単位', en: 'One or more containers scheduled together', 'zh-CN': '一个或多个一起调度的容器' },
    actor: { ja: 'スケジューラがノードを決め、そのノードの kubelet が動かす', en: 'The scheduler picks a node; that node’s kubelet runs it', 'zh-CN': '由调度器选择节点，该节点的 kubelet 负责运行' },
  },
  ReplicaSet: {
    what: { ja: 'ラベルセレクタに合う Pod の数を保つ', en: 'Keeps a number of Pods matching its label selector', 'zh-CN': '维持与其标签选择算符匹配的 Pod 数量' },
    actor: { ja: 'replicaset-controller', en: 'replicaset-controller', 'zh-CN': 'replicaset-controller' },
  },
  Deployment: {
    what: { ja: 'Pod テンプレートの版ごとに ReplicaSet を作り、入れ替える', en: 'Creates one ReplicaSet per Pod template version and rolls between them', 'zh-CN': '为每个 Pod 模板版本创建一个 ReplicaSet，并在这些版本之间滚动更新' },
    actor: { ja: 'deployment-controller', en: 'deployment-controller', 'zh-CN': 'deployment-controller' },
  },
  StatefulSet: {
    what: { ja: 'Pod に 0, 1, 2 … の番号付きの名前と番号ごとの PVC を与え、番号順に作り・消す', en: 'Gives Pods numbered names (0, 1, 2 …) and a PVC per number, and creates / removes them in order', 'zh-CN': '为 Pod 分配编号（0、1、2 等）和对应的 PVC，并按编号顺序创建和删除 Pod' },
    actor: { ja: 'statefulset-controller', en: 'statefulset-controller', 'zh-CN': 'statefulset-controller' },
  },
  DaemonSet: {
    what: { ja: '条件に合うノードごとに Pod を 1 つずつ置く', en: 'Runs one Pod on every matching node', 'zh-CN': '在每个匹配的节点上运行一个 Pod' },
    actor: { ja: 'daemonset-controller', en: 'daemonset-controller', 'zh-CN': 'daemonset-controller' },
  },
  Job: {
    what: { ja: '終わるまで Pod を動かし、成功の回数を数える', en: 'Runs Pods to completion and counts the successes', 'zh-CN': '运行 Pod 直到完成，并统计成功次数' },
    actor: { ja: 'job-controller', en: 'job-controller', 'zh-CN': 'job-controller' },
  },
  CronJob: {
    what: { ja: 'cron 形式の時刻表に従って Job を作る', en: 'Creates Jobs on a cron schedule', 'zh-CN': '按 cron 时间表创建 Job' },
    actor: { ja: 'cronjob-controller', en: 'cronjob-controller', 'zh-CN': 'cronjob-controller' },
  },
  ControllerRevision: {
    what: { ja: 'StatefulSet / DaemonSet の Pod テンプレートの版 (履歴)', en: 'A saved version (history) of a StatefulSet / DaemonSet Pod template', 'zh-CN': '记录 StatefulSet 或 DaemonSet 的 Pod 模板版本' },
    actor: { ja: 'statefulset-controller / daemonset-controller', en: 'statefulset-controller / daemonset-controller', 'zh-CN': 'statefulset-controller / daemonset-controller' },
  },
  PersistentVolumeClaim: {
    what: { ja: 'ストレージの要求 (容量・アクセスモード・StorageClass)。Pod は名前で参照する', en: 'A request for storage (size, access mode, StorageClass), referenced from Pods by name', 'zh-CN': '存储请求，指定容量、访问模式和 StorageClass。Pod 通过名称引用此请求' },
    actor: { ja: 'provisioner が PV を作り、persistentvolume-controller が PVC と結ぶ', en: 'A provisioner creates a PV; persistentvolume-controller binds it to the PVC', 'zh-CN': '存储制备器创建 PV，persistentvolume-controller 将 PV 与 PVC 绑定' },
  },
  PersistentVolume: {
    what: { ja: '実際のストレージ 1 つ (ここでは local-path がノードのディレクトリを割り当てる)', en: 'One actual piece of storage (here local-path hands out a directory on one node)', 'zh-CN': '实际分配的存储。本示例由 local-path 分配节点上的目录' },
    actor: { ja: 'local-path-provisioner が作り、PVC が消えると消す', en: 'local-path-provisioner creates it and deletes it when the PVC goes away', 'zh-CN': '由 local-path-provisioner 创建，并在 PVC 消失时删除' },
  },
  Service: {
    what: { ja: 'ラベルセレクタに合う Pod 群への安定した名前と仮想 IP', en: 'A stable name and virtual IP for the Pods matching a label selector', 'zh-CN': '为匹配标签选择算符的 Pod 提供稳定的名称和虚拟 IP' },
    actor: { ja: 'endpointslice-controller が EndpointSlice を作り、各ノードの kube-proxy が転送ルールにする', en: 'endpointslice-controller writes EndpointSlices; kube-proxy on every node turns them into forwarding rules', 'zh-CN': 'endpointslice-controller 写入 EndpointSlice，各节点的 kube-proxy 将其转换为转发规则' },
  },
  EndpointSlice: {
    what: { ja: 'Service の後ろにいる Pod の IP と Ready かどうかの一覧', en: 'The Pod IPs behind a Service and whether each is ready', 'zh-CN': '列出为 Service 提供后端的 Pod 的 IP 和就绪状态' },
    actor: { ja: 'endpointslice-controller', en: 'endpointslice-controller', 'zh-CN': 'endpointslice-controller' },
  },
  ConfigMap: {
    what: { ja: '設定値。Pod から名前で参照する', en: 'Configuration values, referenced from Pods by name', 'zh-CN': '配置值，Pod 通过名称引用' },
    actor: { ja: 'Pod を起動する kubelet が読む', en: 'Read by the kubelet that starts the Pod', 'zh-CN': '由启动 Pod 的 kubelet 读取' },
  },
  Node: {
    what: { ja: 'Pod を動かすマシン。ラベル・taint・空き容量を持つ', en: 'A machine that runs Pods, with labels, taints and capacity', 'zh-CN': '运行 Pod 的机器，带有标签、污点和容量' },
    actor: { ja: 'kubelet が状態を報告し、node-lifecycle-controller が死活を判断する', en: 'The kubelet reports status; node-lifecycle-controller decides whether it is alive', 'zh-CN': 'kubelet 报告状态，node-lifecycle-controller 判断节点是否存活' },
  },
  Lease: {
    what: { ja: 'ノードのハートビート (kube-node-lease)', en: 'Node heartbeats (kube-node-lease)', 'zh-CN': '记录节点心跳（kube-node-lease）' },
    actor: { ja: '各ノードの kubelet が約 10 秒ごとに更新する', en: 'Each node’s kubelet renews it about every 10 s', 'zh-CN': '每个节点的 kubelet 约每 10 秒更新一次' },
  },
  Event: {
    what: { ja: 'コンポーネントが「何をしたか」を書き残す記録', en: 'Records components leave about what they did', 'zh-CN': '记录组件执行过的操作' },
    actor: { ja: '各コントローラ・スケジューラ・kubelet が書く', en: 'Written by controllers, the scheduler and kubelets', 'zh-CN': '由控制器、调度器和 kubelet 写入' },
  },
  PodDisruptionBudget: {
    what: { ja: '自発的な退避 (drain) で同時に止めてよい Pod の上限', en: 'How many Pods voluntary evictions (drain) may take down at once', 'zh-CN': '主动驱逐时允许同时中断的 Pod 数量上限，例如执行 drain 时' },
    actor: { ja: 'disruption-controller が数え、Eviction API が守る', en: 'disruption-controller counts; the Eviction API enforces it', 'zh-CN': 'disruption-controller 负责计数，Eviction API 负责执行' },
  },
  ServiceAccount: {
    what: { ja: 'Pod やプログラムのための ID', en: 'An identity for Pods and programs', 'zh-CN': '供 Pod 和程序使用的身份' },
    actor: { ja: 'TokenRequest API がトークンを発行する', en: 'The TokenRequest API issues its tokens', 'zh-CN': 'TokenRequest API 负责签发其令牌' },
  },
  Role: { what: { ja: '名前空間の中で許す操作の一覧', en: 'A list of allowed operations within a namespace', 'zh-CN': '命名空间内允许的操作列表' }, actor: { ja: 'kube-apiserver の認可 (RBAC)', en: 'kube-apiserver authorization (RBAC)', 'zh-CN': '由 kube-apiserver 负责授权（RBAC）' } },
  RoleBinding: { what: { ja: 'Role (ClusterRole) を誰に与えるか', en: 'Who gets a Role (or ClusterRole)', 'zh-CN': '指定将某个 Role 或 ClusterRole 授予谁' }, actor: { ja: 'kube-apiserver の認可 (RBAC)', en: 'kube-apiserver authorization (RBAC)', 'zh-CN': '由 kube-apiserver 负责授权（RBAC）' } },
  CustomResourceDefinition: {
    what: { ja: '新しいリソースの種類を API に足す', en: 'Adds a new resource type to the API', 'zh-CN': '向 API 添加新的资源类型' },
    actor: { ja: 'kube-apiserver (apiextensions) がエンドポイントを生やす', en: 'kube-apiserver (apiextensions) serves the new endpoints', 'zh-CN': 'kube-apiserver 的 apiextensions 组件提供新的 API 端点' },
  },
  Website: {
    what: { ja: 'この playground の CRD で足した独自リソース', en: 'The custom resource this playground adds with a CRD', 'zh-CN': '此 playground 通过 CRD 添加的自定义资源' },
    actor: { ja: '自作コントローラ website-controller', en: 'The home-made website-controller', 'zh-CN': '自行编写的控制器 website-controller' },
  },
};

/** トレース / シーケンス図のレーン (並び順もこの順) */
export const LANES: Record<string, { label: Text; className: string }> = {
  browser: { label: { ja: 'ブラウザ (あなた)', en: 'Browser (you)', 'zh-CN': '浏览器（用户）' }, className: 'bg-slate-100 text-slate-700 border-slate-300' },
  playground: { label: { ja: 'playground サーバー', en: 'playground server', 'zh-CN': 'playground 服务器' }, className: 'bg-zinc-100 text-zinc-700 border-zinc-300' },
  'website-controller': { label: { ja: 'website-controller (自作)', en: 'website-controller (ours)', 'zh-CN': 'website-controller（自定义）' }, className: 'bg-fuchsia-100 text-fuchsia-800 border-fuchsia-300' },
  'kube-apiserver': { label: { ja: 'kube-apiserver', en: 'kube-apiserver', 'zh-CN': 'kube-apiserver' }, className: 'bg-indigo-100 text-indigo-800 border-indigo-300' },
  nodeport: { label: { ja: 'NodePort (kube-proxy)', en: 'NodePort (kube-proxy)', 'zh-CN': 'NodePort (kube-proxy)' }, className: 'bg-cyan-100 text-cyan-800 border-cyan-300' },
  'deployment-controller': { label: { ja: 'deployment-controller', en: 'deployment-controller', 'zh-CN': 'deployment-controller' }, className: 'bg-amber-100 text-amber-800 border-amber-300' },
  'replicaset-controller': { label: { ja: 'replicaset-controller', en: 'replicaset-controller', 'zh-CN': 'replicaset-controller' }, className: 'bg-orange-100 text-orange-800 border-orange-300' },
  'statefulset-controller': { label: { ja: 'statefulset-controller', en: 'statefulset-controller', 'zh-CN': 'statefulset-controller' }, className: 'bg-sky-100 text-sky-800 border-sky-300' },
  'daemonset-controller': { label: { ja: 'daemonset-controller', en: 'daemonset-controller', 'zh-CN': 'daemonset-controller' }, className: 'bg-blue-100 text-blue-800 border-blue-300' },
  'cronjob-controller': { label: { ja: 'cronjob-controller', en: 'cronjob-controller', 'zh-CN': 'cronjob-controller' }, className: 'bg-purple-100 text-purple-800 border-purple-300' },
  'job-controller': { label: { ja: 'job-controller', en: 'job-controller', 'zh-CN': 'job-controller' }, className: 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200' },
  'persistentvolume-controller': { label: { ja: 'persistentvolume-controller', en: 'persistentvolume-controller', 'zh-CN': 'persistentvolume-controller' }, className: 'bg-cyan-50 text-cyan-800 border-cyan-200' },
  'local-path-provisioner': { label: { ja: 'local-path-provisioner', en: 'local-path-provisioner', 'zh-CN': 'local-path-provisioner' }, className: 'bg-stone-100 text-stone-800 border-stone-300' },
  'default-scheduler': { label: { ja: 'scheduler', en: 'scheduler', 'zh-CN': 'scheduler' }, className: 'bg-violet-100 text-violet-800 border-violet-300' },
  'endpointslice-controller': { label: { ja: 'endpointslice-controller', en: 'endpointslice-controller', 'zh-CN': 'endpointslice-controller' }, className: 'bg-teal-100 text-teal-800 border-teal-300' },
  'taint-eviction-controller': { label: { ja: 'taint-eviction-controller', en: 'taint-eviction-controller', 'zh-CN': 'taint-eviction-controller' }, className: 'bg-rose-100 text-rose-800 border-rose-300' },
  'node-lifecycle-controller': { label: { ja: 'node-lifecycle-controller', en: 'node-lifecycle-controller', 'zh-CN': 'node-lifecycle-controller' }, className: 'bg-red-100 text-red-800 border-red-300' },
  'disruption-controller': { label: { ja: 'disruption-controller', en: 'disruption-controller', 'zh-CN': 'disruption-controller' }, className: 'bg-pink-100 text-pink-800 border-pink-300' },
  'kube-controller-manager': { label: { ja: 'controller-manager (その他)', en: 'controller-manager (other)', 'zh-CN': 'controller-manager（其他）' }, className: 'bg-yellow-100 text-yellow-800 border-yellow-300' },
  'kubelet/control-plane': { label: { ja: 'kubelet (control-plane)', en: 'kubelet (control-plane)', 'zh-CN': 'kubelet（control-plane）' }, className: 'bg-lime-100 text-lime-800 border-lime-300' },
  'kubelet/worker-1': { label: { ja: 'kubelet (worker-1)', en: 'kubelet (worker-1)', 'zh-CN': 'kubelet（worker-1）' }, className: 'bg-emerald-100 text-emerald-800 border-emerald-300' },
  'kubelet/worker-2': { label: { ja: 'kubelet (worker-2)', en: 'kubelet (worker-2)', 'zh-CN': 'kubelet（worker-2）' }, className: 'bg-green-100 text-green-800 border-green-300' },
  k3s: { label: { ja: 'k3s (推定できず)', en: 'k3s (not inferred)', 'zh-CN': 'k3s（来源未能识别）' }, className: 'bg-stone-100 text-stone-700 border-stone-300' },
  'k3s-addon': { label: { ja: 'k3s アドオン', en: 'k3s add-on', 'zh-CN': 'k3s 附加组件' }, className: 'bg-stone-100 text-stone-700 border-stone-300' },
};

export const LANE_ORDER = Object.keys(LANES);
