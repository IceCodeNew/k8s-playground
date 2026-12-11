import { useState, type ReactNode } from 'react';
import { ClusterBoard } from '../components/ClusterBoard';
import { Badge, Button, Callout, Card, CopyButton, FieldList, Note, Page, Points, Section } from '../components/ui';
import { adminApi } from '../lib/admin';
import { IDENTITIES, KIND_INFO, NODE_INFO } from '../lib/catalog';
import { listOf, nodeReady, taintText, useCluster } from '../lib/cluster';
import { config } from '../lib/config';
import { getLang, t, tr, type Lang, type Text } from '../lib/i18n';
import { Link } from '../lib/router';

/** 分散システムの問題 → Kubernetes の答え → 試すページ */
const COMPLEXITY: Array<{ problem: Text; answer: Record<Lang, ReactNode>; to: string; page: Text }> = [
  {
    problem: { ja: 'どのマシンで動かすか', en: 'Which machine runs it?', 'zh-CN': '在哪台机器上运行？' },
    answer: { ja: 'scheduler が Pod.spec.nodeName を決める。Node のラベル・taint・空き容量が条件', en: 'The scheduler sets Pod.spec.nodeName, constrained by node labels, taints and free capacity', 'zh-CN': <>调度器根据节点的标签、污点和可用容量设置 <code>Pod.spec.nodeName</code></> },
    to: '/nodes/scheduling',
    page: { ja: 'どのノードに置くか', en: 'Where Pods go', 'zh-CN': 'Pod 调度' },
  },
  {
    problem: { ja: '何個動かすか、落ちたら戻す', en: 'How many copies, and bring them back when they die', 'zh-CN': '运行多少副本？副本失效后如何恢复？' },
    answer: { ja: 'ReplicaSet と replicaset-controller が「数」を保つ', en: 'A ReplicaSet and the replicaset-controller keep the count', 'zh-CN': <>ReplicaSet 及其控制器 <code>replicaset-controller</code> 维持副本数量</> },
    to: '/basics/control-loop',
    page: { ja: '宣言と制御ループ', en: 'Desired state and control loops', 'zh-CN': '期望状态与控制回路' },
  },
  {
    problem: { ja: '止めずに入れ替える', en: 'Replace without downtime', 'zh-CN': '如何在不中断服务的情况下替换实例？' },
    answer: { ja: 'Deployment が版ごとの ReplicaSet を少しずつ入れ替える', en: 'A Deployment shifts between per-version ReplicaSets step by step', 'zh-CN': 'Deployment 在按版本划分的 ReplicaSet 之间逐步切换' },
    to: '/workloads/rollout',
    page: { ja: 'ローリングアップデート', en: 'Rolling updates', 'zh-CN': '滚动更新' },
  },
  {
    problem: { ja: '名前とディスクが入れ替わっては困る (データベースなど)', en: 'Names and disks must not get shuffled (databases …)', 'zh-CN': '如何保持名称与磁盘的对应关系（例如数据库）？' },
    answer: { ja: 'StatefulSet が番号付きの名前と番号ごとの PVC を与え、番号順に作る', en: 'A StatefulSet gives numbered names and one PVC per number, and creates them in order', 'zh-CN': 'StatefulSet 给 Pod 分配带序号的名称，每个序号对应一个 PVC，并按序号创建 Pod' },
    to: '/workloads/statefulsets',
    page: { ja: 'StatefulSet', en: 'StatefulSets', 'zh-CN': 'StatefulSet' },
  },
  {
    problem: { ja: 'すべてのマシンで 1 つずつ動かしたい (ログ収集・監視)', en: 'Run one copy on every machine (log shipping, monitoring)', 'zh-CN': '如何在每台机器上运行 1 个副本（例如收集日志、监控）？' },
    answer: { ja: 'DaemonSet がノードの増減・ラベル・taint に合わせて Pod を置く', en: 'A DaemonSet places Pods following node additions, labels and taints', 'zh-CN': 'DaemonSet 根据节点的增减、标签和污点放置 Pod' },
    to: '/workloads/daemonsets',
    page: { ja: 'DaemonSet', en: 'DaemonSets', 'zh-CN': 'DaemonSet' },
  },
  {
    problem: { ja: '一度だけ・決まった時刻に走らせて、終わったら止める', en: 'Run something once, or on a schedule, and stop when it is done', 'zh-CN': '如何让任务只运行一次，或按计划运行并在完成后停止？' },
    answer: { ja: 'Job が成功の回数を数え、CronJob が時刻表どおりに Job を作る', en: 'A Job counts successes; a CronJob creates Jobs on a schedule', 'zh-CN': 'Job 统计成功次数，CronJob 按计划创建 Job' },
    to: '/workloads/jobs',
    page: { ja: 'Job と CronJob', en: 'Jobs and CronJobs', 'zh-CN': 'Job 和 CronJob' },
  },
  {
    problem: { ja: 'このマシンには普通の仕事を置きたくない', en: 'Keep ordinary work off this machine', 'zh-CN': '如何让普通工作负载避开这台机器？' },
    answer: { ja: 'Node の taint と、それを許す Pod の toleration', en: 'A taint on the Node, and the tolerations of the Pods allowed there', 'zh-CN': '节点上的污点排斥 Pod，Pod 通过容忍度接受对应的污点' },
    to: '/nodes/taints',
    page: { ja: 'Taint と Toleration', en: 'Taints and tolerations', 'zh-CN': '污点和容忍度' },
  },
  {
    problem: { ja: 'メンテナンス中も最低限の数は残したい', en: 'Keep a minimum running during maintenance', 'zh-CN': '如何在维护期间保留最低数量的副本？' },
    answer: { ja: 'PodDisruptionBudget を Eviction API が守る', en: 'A PodDisruptionBudget, enforced by the Eviction API', 'zh-CN': 'Eviction API 执行 PodDisruptionBudget 的限制' },
    to: '/nodes/pdb',
    page: { ja: 'PodDisruptionBudget', en: 'PodDisruptionBudgets', 'zh-CN': 'PodDisruptionBudget' },
  },
  {
    problem: { ja: '動き回る相手をどう見つけるか', en: 'How to find instances that keep moving', 'zh-CN': '如何找到位置不断变化的实例？' },
    answer: { ja: 'Service のラベルセレクタ → EndpointSlice → kube-proxy と DNS', en: 'A Service’s label selector → EndpointSlice → kube-proxy and DNS', 'zh-CN': 'Service 通过标签选择算符选出 Pod，EndpointSlice 记录端点，供 kube-proxy 和 DNS 使用' },
    to: '/labels/services',
    page: { ja: 'Service と EndpointSlice', en: 'Services and EndpointSlices', 'zh-CN': 'Service 和 EndpointSlice' },
  },
  {
    problem: { ja: '生きているか、受け付けてよいか', en: 'Is it alive, can it take traffic?', 'zh-CN': '实例是否存活？能否接收流量？' },
    answer: { ja: 'kubelet の liveness / readiness probe と Pod の Ready 条件', en: 'The kubelet’s liveness / readiness probes and the Pod Ready condition', 'zh-CN': <>kubelet 执行存活探针和就绪探针，Pod 的 <code>Ready</code> 条件记录其就绪状态</> },
    to: '/workloads/probes',
    page: { ja: 'readiness と liveness', en: 'Readiness and liveness', 'zh-CN': '就绪探针和存活探针' },
  },
  {
    problem: { ja: 'マシンが死んだのか、遅いだけなのか分からない', en: 'Is the machine dead, or just slow?', 'zh-CN': '机器是已经故障，还是响应缓慢？' },
    answer: { ja: 'Lease のハートビート、タイムアウト、taint による退避', en: 'Lease heartbeats, timeouts and taint-based eviction', 'zh-CN': '通过 Lease 心跳和超时判断节点状态，再用污点驱逐 Pod' },
    to: '/nodes/failure',
    page: { ja: 'ノード障害とハートビート', en: 'Node failure and heartbeats', 'zh-CN': '节点故障与心跳' },
  },
  {
    problem: { ja: '同時に書き換えたらどうなるか', en: 'What if two writers collide?', 'zh-CN': '并发写入发生冲突时怎么办？' },
    answer: { ja: 'resourceVersion による楽観的並行性制御と Server-Side Apply', en: 'Optimistic concurrency with resourceVersion, and Server-Side Apply', 'zh-CN': <>使用 <code>resourceVersion</code> 实现乐观并发控制，并使用服务器端应用</> },
    to: '/basics/writes',
    page: { ja: '更新の衝突と Server-Side Apply', en: 'Conflicts and Server-Side Apply', 'zh-CN': '更新冲突与服务器端应用' },
  },
  {
    problem: { ja: '誰が何をしてよいか', en: 'Who may do what?', 'zh-CN': '谁有权执行哪些操作？' },
    answer: { ja: '認証 (トークン) と認可 (RBAC の Role / RoleBinding)', en: 'Authentication (tokens) and authorization (RBAC Roles / RoleBindings)', 'zh-CN': '通过令牌验证身份，通过 RBAC 的 Role 和 RoleBinding 授权' },
    to: '/access/rbac',
    page: { ja: '認証と認可 (RBAC)', en: 'Authentication and RBAC', 'zh-CN': '身份验证与鉴权（RBAC）' },
  },
  {
    problem: { ja: '自分たちの「あるべき姿」を足したい', en: 'We want our own kind of desired state', 'zh-CN': '如何定义自己的期望状态？' },
    answer: { ja: 'CRD で種類を足し、同じ制御ループの形で自作コントローラを書く', en: 'Add a kind with a CRD and write a controller in the same control-loop shape', 'zh-CN': '用 CRD 添加资源类别，再按同样的控制回路编写自己的控制器' },
    to: '/extend/controller',
    page: { ja: '自作コントローラ', en: 'A home-made controller', 'zh-CN': '编写控制器' },
  },
];

const TOURS: Array<{ to: string; title: Text; body: Record<Lang, ReactNode> }> = [
  {
    to: '/basics/resources',
    title: { ja: '1. すべては API オブジェクト', en: '1. Everything is an API object', 'zh-CN': '1. 一切都是 API 对象' },
    body: {
      ja: '85 種類以上あっても形は同じ (apiVersion / kind / metadata / spec / status)。kubectl get も同じ HTTP',
      en: 'Over 85 kinds, one shape (apiVersion / kind / metadata / spec / status). kubectl get is the same HTTP',
      'zh-CN': <>85 种以上的资源共用同一种结构（<code>apiVersion</code>、<code>kind</code>、<code>metadata</code>、<code>spec</code>、<code>status</code>）。<code>kubectl get</code> 发送同样的 HTTP 请求</>,
    },
  },
  {
    to: '/basics/control-loop',
    title: { ja: '2. 宣言すると、コントローラが連鎖する', en: '2. Declare it, and controllers chain', 'zh-CN': '2. 声明期望状态，观察控制器依次动作' },
    body: {
      ja: 'Deployment を 1 つ POST すると、誰が ReplicaSet と Pod を作り、誰がノードを決めるのかを Event で追う',
      en: 'POST one Deployment and follow, through Events, who creates the ReplicaSet and Pods and who picks the nodes',
      'zh-CN': 'POST 一个 Deployment，再通过 Event 查看谁创建了 ReplicaSet 和 Pod，以及谁为 Pod 选择节点',
    },
  },
  {
    to: '/labels/map',
    title: { ja: '3. つながりを地図にする', en: '3. Map the connections', 'zh-CN': '3. 用关系图查看对象间的关联' },
    body: {
      ja: 'ownerReferences・ラベルセレクタ・名前の参照・ノードへの配置。多対多のつながりは 4 種類しかない',
      en: 'ownerReferences, label selectors, name references and node placement: the many-to-many links come in only four kinds',
      'zh-CN': <>多对多关联只有 4 类，分别是 <code>ownerReferences</code>、标签选择算符、名称引用和节点放置</>,
    },
  },
  {
    to: '/labels/ownership',
    title: { ja: '4. ラベルを 1 つ外してみる', en: '4. Remove one label', 'zh-CN': '4. 移除 1 个标签' },
    body: {
      ja: 'Pod から app ラベルを外すと、ReplicaSet は手放して新しい Pod を作り、Service は外す。戻すと養子に戻る',
      en: 'Remove the app label from a Pod: the ReplicaSet lets it go and creates another, the Service drops it. Put it back and it is adopted again',
      'zh-CN': <>移除 Pod 的 <code>app</code> 标签后，ReplicaSet 解除对它的管理并创建另一个 Pod，Service 将它移出后端。恢复标签后，ReplicaSet 会重新收养它</>,
    },
  },
  {
    to: '/nodes/failure',
    title: { ja: '5. ノードを止めてみる', en: '5. Freeze a node', 'zh-CN': '5. 暂停 1 个节点' },
    body: {
      ja: 'docker compose pause worker-2。ハートビートが途切れてから Unknown になり、Pod が退避されるまでの時間',
      en: 'docker compose pause worker-2. How long until the heartbeat gap turns into Unknown and Pods get evicted',
      'zh-CN': <>运行 <code>docker compose pause worker-2</code>，观察从心跳中断到节点变为 <code>Unknown</code>、再到 Pod 被驱逐各需多久</>,
    },
  },
  {
    to: '/extend/controller',
    title: { ja: '6. コントローラを自分で動かす', en: '6. Run a controller yourself', 'zh-CN': '6. 自己运行控制器' },
    body: {
      ja: 'CRD Website と、それを Deployment + Service にする約 300 行のコントローラ。止めると何も起きない',
      en: 'A Website CRD and a ~300-line controller that turns it into a Deployment + Service. Stop it and nothing happens',
      'zh-CN': '用 CRD 定义 Website，再用约 300 行的控制器代码为 Website 创建 Deployment 和 Service。停止控制器后，协调也随之停止',
    },
  },
];

/** 基本のリソース: 1 ページ 1 種類 */
const BASICS: Array<{ to: string; title: string | Text; what: Text }> = [
  { to: '/workloads/pods', title: 'Pod', what: KIND_INFO.Pod.what },
  {
    to: '/workloads/containers',
    title: { ja: 'Container', en: 'Container', 'zh-CN': '容器' },
    what: { ja: 'Pod の中身。IP とボリュームを分け合うコンテナ、init コンテナ、サイドカー、終了コード', en: 'What is inside a Pod: containers sharing one IP and volumes, init containers, sidecars, exit codes', 'zh-CN': 'Pod 内部结构，包括共享同一 IP 和卷的容器、Init 容器、边车容器和退出码' },
  },
  { to: '/workloads/replicasets', title: 'ReplicaSet', what: KIND_INFO.ReplicaSet.what },
  { to: '/workloads/deployments', title: 'Deployment', what: KIND_INFO.Deployment.what },
  { to: '/workloads/statefulsets', title: 'StatefulSet', what: KIND_INFO.StatefulSet.what },
  { to: '/workloads/daemonsets', title: 'DaemonSet', what: KIND_INFO.DaemonSet.what },
  { to: '/workloads/jobs', title: 'Job / CronJob', what: { ja: '終わるまで動かす仕事 (Job) と、時刻表どおりに Job を作る CronJob', en: 'Work that runs to completion (Job), and CronJobs that create Jobs on a schedule', 'zh-CN': 'Job 让任务运行至完成，CronJob 按计划创建 Job' } },
  { to: '/nodes/node', title: 'Node', what: KIND_INFO.Node.what },
  { to: '/nodes/taints', title: { ja: 'Taint / Toleration', en: 'Taint / Toleration', 'zh-CN': '污点和容忍度' }, what: { ja: 'ノードが Pod を拒む印 (taint) と、それを許す Pod 側の宣言 (toleration)', en: 'A mark on a node that repels Pods (taint), and the Pod-side permission to ignore it (toleration)', 'zh-CN': '节点通过污点排斥 Pod，Pod 通过容忍度接受对应污点' } },
  { to: '/nodes/pdb', title: 'PodDisruptionBudget', what: KIND_INFO.PodDisruptionBudget.what },
];

function UrlCell({ href, open }: { href: string; open?: boolean }) {
  return (
    <span className="flex items-center gap-2">
      {open ? (
        <a className="font-mono break-all text-indigo-700 hover:underline" href={href} target="_blank" rel="noreferrer">
          {href}
        </a>
      ) : (
        <code className="font-mono break-all text-slate-800">{href}</code>
      )}
      <CopyButton text={href} />
    </span>
  );
}

/** 最初に必要になる情報 (URL・トークン・ノード) はページの先頭に置く */
function ConnectionInfo() {
  const cluster = useCluster();
  const nodes = listOf(cluster, 'Node');
  const kubectl = 'export KUBECONFIG=$PWD/kubeconfig/kubeconfig.yaml\nkubectl get nodes,pods -A -o wide';
  const curl = `curl -k -H 'Authorization: Bearer ${config.tokens.alice}' ${config.kubeUrl}/api/v1/namespaces/${config.namespace}/pods`;
  return (
    <Section title={t('接続情報', 'Connection info', '连接信息')}>
      <Card>
        <FieldList
          rows={[
            { term: t('この playground', 'This playground', '当前实验平台'), desc: <UrlCell href={config.playgroundUrl} open />, meta: t('いま見ている画面', 'The UI you are looking at', '当前查看的界面') },
            {
              term: 'kube-apiserver',
              desc: <UrlCell href={config.kubeUrl} />,
              meta: (
                <>
                  {'k3s '}
                  {config.version ?? ''}
                  {t('。下のトークンを Bearer で付ける', '. Send one of the tokens below as a Bearer token', '。将下方的令牌作为 Bearer 令牌附加')}
                </>
              ),
            },
            {
              term: 'NodePort 30080',
              desc: <UrlCell href={`${config.nodePortUrl}/api`} open />,
              meta: t('Service web を作るとここに届く (kube-proxy 経由)', 'Reaches the web Service once you create it (through kube-proxy)', '创建 Service web 后即可从这里访问（经由 kube-proxy）'),
            },
            {
              term: 'kubectl',
              desc: (
                <div className="flex items-start gap-2">
                  <pre className="flex-1 rounded bg-slate-100 px-2 py-1 font-mono text-[11px] whitespace-pre-wrap">{kubectl}</pre>
                  <CopyButton text={kubectl} />
                </div>
              ),
              meta: t('k3s が書き出した管理者の kubeconfig (リポジトリ直下で)', 'The admin kubeconfig k3s wrote out (run from the repository root)', 'k3s 写出的管理员 kubeconfig（在仓库根目录运行）'),
            },
          ]}
        />
      </Card>
      <Card>
        <h3 className="mb-2 text-xs font-semibold text-slate-600">
          {t('ユーザーとトークン', 'Users and tokens', '用户与令牌')}{' '}
          <span className="font-normal text-slate-500">{t<ReactNode>(
                '(k3s/tokens.csv。kube-apiserver の --token-auth-file)',
                '(k3s/tokens.csv, the kube-apiserver --token-auth-file)',
                <>（<code>k3s/tokens.csv</code>，即 kube-apiserver 的 <code>--token-auth-file</code>）</>,
              )}</span>
        </h3>
        <FieldList
          rows={[
            ...IDENTITIES.map((u) => ({
              term: <span className="font-semibold">{u.user}</span>,
              desc: tr(u.summary),
              meta: (
                <>
                  {t('トークン', 'Token', '令牌')} <code>{config.tokens[u.id]}</code> · {t('グループ', 'Groups', '组')} <code>{u.groups.join(', ')}</code>
                </>
              ),
            })),
            {
              term: <span className="text-slate-500">—</span>,
              desc: t('k3s は匿名アクセスを無効にしているので、/version や /healthz も含めて 401 Unauthorized', 'k3s disables anonymous access, so everything (even /version and /healthz) is 401 Unauthorized', 'k3s 禁用了匿名访问，因此包括 /version 和 /healthz 在内的所有请求都返回 401 Unauthorized'),
              meta: (
                <>
                  {t('トークン', 'Token', '令牌')} {t('(なし)', '(none)', '（无）')}
                </>
              ),
            },
          ]}
        />
        <div className="mt-3 flex items-start gap-2">
          <pre className="flex-1 rounded bg-slate-100 px-2 py-1 font-mono text-[11px] whitespace-pre-wrap">{curl}</pre>
          <CopyButton text={curl} />
        </div>
        <div className="mt-1">
          <Note>
            {t<ReactNode>(
              'curl で試すときの例 (-k は証明書の検証を省く。playground サーバーは kubeconfig の CA で検証している)',
              'An example for curl (-k skips certificate verification; the playground server verifies with the CA from the kubeconfig)',
              <><code>curl</code> 示例用了 <code>-k</code> 跳过证书校验。playground 服务器使用 kubeconfig 中的 CA 校验证书。</>,
            )}
          </Note>
        </div>
      </Card>
      <Card>
        <h3 className="mb-2 text-xs font-semibold text-slate-600">
          {t('ノード', 'Nodes', '节点')} <span className="font-normal text-slate-500">{t('(docker compose のコンテナ 1 つが 1 ノード)', '(one docker compose container per node)', '（1 个 docker compose 容器对应 1 个节点）')}</span>
        </h3>
        <FieldList
          rows={(nodes.length ? nodes.map((n) => n.metadata.name) : config.seedNodes.nodes.map((n) => n.name)).map((name) => {
            const n = nodes.find((x) => x.metadata.name === name);
            const labels = ['topology.kubernetes.io/zone', 'disktype', 'gpu']
              .filter((k) => n?.metadata.labels?.[k])
              .map((k) => `${k.replace('topology.kubernetes.io/', '')}=${n?.metadata.labels?.[k]}`)
              .join(' ');
            const taints = (n?.spec?.taints ?? []).map((x) => taintText(x));
            return {
              term: (
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">{name}</span>
                  {n ? <Badge color={nodeReady(n) === 'True' ? 'green' : 'red'}>Ready: {nodeReady(n)}</Badge> : <span className="text-slate-400">—</span>}
                </span>
              ),
              desc: NODE_INFO[name] && tr(NODE_INFO[name]),
              meta: (labels !== '' || taints.length > 0) && (
                <span className="font-mono">
                  {labels}
                  {taints.map((x) => (
                    <span key={x} className="block text-rose-700">
                      {x}
                    </span>
                  ))}
                </span>
              ),
            };
          })}
        />
      </Card>
      <Callout kind="warn">
        {t(
          'トークンはすべて学習用の固定値で、admin は何でもできます。ポートは 127.0.0.1 にだけ公開しています。インターネットに公開しないでください。',
          'All tokens are fixed demo values and admin can do anything. The ports are bound to 127.0.0.1 only. Do not expose this setup to the internet.',
          '所有令牌都是固定的演示值，admin 可以做任何事。端口只绑定到 127.0.0.1。不要将这套环境暴露到互联网。',
        )}
      </Callout>
    </Section>
  );
}

function ResetTools() {
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const run = async (what: 'reset' | 'nodes/reset') => {
    if (what === 'reset' && !window.confirm(t('demo 名前空間に作ったものと CRD websites.example.com を削除します。よいですか?', 'This deletes what you created in the demo namespace and the CRD websites.example.com. Continue?', '将删除 demo 命名空间中创建的资源，以及 CRD websites.example.com。是否继续？'))) return;
    setBusy(what);
    setResult(null);
    try {
      const r = await adminApi<{ deleted?: string[]; patched?: string[]; failed: string[] }>(what, 'POST');
      setResult(
        what === 'reset'
          ? t(
              `削除: ${r.deleted?.length ?? 0} 件${r.failed.length ? ` / 失敗: ${r.failed.join(', ')}` : ''}`,
              `Deleted: ${r.deleted?.length ?? 0}${r.failed.length ? ` / failed: ${r.failed.join(', ')}` : ''}`,
              `已删除：${r.deleted?.length ?? 0} 项${r.failed.length ? ` / 失败：${r.failed.join(', ')}` : ''}`,
            )
          : t(
              `seed の値に戻したノード: ${r.patched?.join(', ') ?? ''}`,
              `Nodes restored to seed values: ${r.patched?.join(', ') ?? ''}`,
              `已恢复为 seed 值的节点：${r.patched?.join(', ') ?? ''}`,
            ),
      );
    } catch (err) {
      setResult(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card>
      <h3 className="mb-2 text-sm font-semibold text-slate-800">{t('元に戻す', 'Put things back', '还原')}</h3>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" small disabled={!!busy} onClick={() => void run('reset')}>
          {busy === 'reset' ? t('片付け中…', 'Cleaning up…', '正在清理…') : t('demo 名前空間を片付ける', 'Clean up the demo namespace', '清理 demo 命名空间')}
        </Button>
        <Button variant="secondary" small disabled={!!busy} onClick={() => void run('nodes/reset')}>
          {busy === 'nodes/reset' ? t('戻しています…', 'Restoring…', '正在恢复…') : t('ノードのラベル・taint を seed の値に戻す', 'Restore node labels / taints to seed values', '将节点标签与污点恢复为 seed 值')}
        </Button>
        {result && <span className="text-xs">{result}</span>}
      </div>
      <div className="mt-2">
        <Note>
        {t(
          <>
            どちらも playground サーバーが admin として送り、HTTP トレースに残ります。クラスタごと初期状態に戻すなら <code>docker compose down -v &amp;&amp; docker compose up -d</code> (約 1 分)。
          </>,
          <>
            Both are sent by the playground server as admin and show up in the HTTP trace. To reset the whole cluster, run <code>docker compose down -v &amp;&amp; docker compose up -d</code> (about a minute).
          </>,
          <>
            两项操作都由 playground 服务器以 admin 身份发送，并记录在 HTTP 跟踪中。如需将整个集群恢复到初始状态，请运行 <code>docker compose down -v &amp;&amp; docker compose up -d</code>（约 1 分钟）。
          </>,
        )}
        </Note>
      </div>
    </Card>
  );
}

function CastDiagram() {
  const box = (x: number, y: number, w: number, h: number, fill: string, stroke: string) => <rect x={x} y={y} width={w} height={h} rx={8} fill={fill} stroke={stroke} />;
  return (
    <svg viewBox="0 0 860 230" className="w-full" role="img" aria-label={t('playground の構成', 'How the playground is put together', 'playground 的组成')}>
      <defs>
        <marker id="home-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" fill="#64748b" />
        </marker>
      </defs>
      {box(10, 20, 150, 50, '#f1f5f9', '#94a3b8')}
      <text x={85} y={42} textAnchor="middle" fontSize={13} fontWeight={600} fill="#334155">
        {t('ブラウザ', 'Browser', '浏览器')}
      </text>
      <text x={85} y={60} textAnchor="middle" fontSize={10} fill="#64748b">
        localhost:3100
      </text>
      {box(10, 120, 150, 60, '#f4f4f5', '#a1a1aa')}
      <text x={85} y={144} textAnchor="middle" fontSize={13} fontWeight={600} fill="#3f3f46">
        {t('playground サーバー', 'playground server', 'playground 服务器')}
      </text>
      <text x={85} y={162} textAnchor="middle" fontSize={10} fill="#71717a">
        {t('中継・トレース・informer', 'relay · trace · informer', '中继 · 跟踪 · informer')}
      </text>
      <line x1={85} y1={72} x2={85} y2={118} stroke="#64748b" strokeWidth={1.5} markerEnd="url(#home-arrow)" />

      {box(200, 10, 360, 200, '#eef2ff', '#818cf8')}
      <text x={380} y={30} textAnchor="middle" fontSize={13} fontWeight={700} fill="#3730a3">
        {t('control-plane (NoSchedule の taint)', 'control-plane (NoSchedule taint)', 'control-plane（控制平面，NoSchedule 污点）')}
      </text>
      {box(290, 42, 180, 40, '#ffffff', '#6366f1')}
      <text x={380} y={67} textAnchor="middle" fontSize={13} fontWeight={700} fill="#3730a3">
        kube-apiserver :6443
      </text>
      {box(215, 110, 160, 86, '#fffbeb', '#f59e0b')}
      <text x={295} y={128} textAnchor="middle" fontSize={11} fontWeight={600} fill="#92400e">
        controller-manager
      </text>
      {['deployment', 'replicaset', 'endpointslice', t('node-lifecycle · GC …', 'node-lifecycle · GC …', 'node-lifecycle · 垃圾回收…')].map((s, i) => (
        <text key={s} x={295} y={144 + i * 13} textAnchor="middle" fontSize={10} fill="#b45309">
          {s}
        </text>
      ))}
      {box(385, 110, 80, 40, '#f5f3ff', '#8b5cf6')}
      <text x={425} y={134} textAnchor="middle" fontSize={11} fontWeight={600} fill="#5b21b6">
        scheduler
      </text>
      {box(475, 110, 75, 40, '#f0fdf4', '#22c55e')}
      <text x={512} y={128} textAnchor="middle" fontSize={10} fontWeight={600} fill="#166534">
        kine
      </text>
      <text x={512} y={141} textAnchor="middle" fontSize={9} fill="#166534">
        + SQLite
      </text>
      {box(385, 160, 165, 36, '#ecfccb', '#84cc16')}
      <text x={467} y={182} textAnchor="middle" fontSize={10} fill="#3f6212">
        kubelet · CoreDNS
      </text>
      {[295, 425].map((x) => (
        <line key={x} x1={x} y1={108} x2={x === 295 ? 340 : 410} y2={84} stroke="#64748b" strokeDasharray="4 3" markerEnd="url(#home-arrow)" />
      ))}
      <line x1={512} y1={108} x2={450} y2={84} stroke="#64748b" strokeDasharray="4 3" markerStart="url(#home-arrow)" />
      <line x1={162} y1={150} x2={288} y2={70} stroke="#64748b" strokeWidth={1.5} markerEnd="url(#home-arrow)" />
      <text x={180} y={100} fontSize={10} fill="#475569">
        HTTPS + Bearer
      </text>

      {[
        { x: 600, name: 'worker-1', sub: 'zone-a · disktype=ssd' },
        { x: 600, name: 'worker-2', sub: 'zone-b · disktype=hdd', y: 120 },
      ].map((w) => (
        <g key={w.name}>
          {box(w.x, w.y ?? 10, 250, 100, '#ecfdf5', '#10b981')}
          <text x={w.x + 125} y={(w.y ?? 10) + 22} textAnchor="middle" fontSize={13} fontWeight={700} fill="#065f46">
            {w.name}
          </text>
          <text x={w.x + 125} y={(w.y ?? 10) + 38} textAnchor="middle" fontSize={10} fill="#047857">
            {w.sub}
          </text>
          <text x={w.x + 125} y={(w.y ?? 10) + 58} textAnchor="middle" fontSize={11} fill="#065f46">
            kubelet · kube-proxy · flannel
          </text>
          {[0, 1, 2].map((i) => (
            <rect key={i} x={w.x + 40 + i * 60} y={(w.y ?? 10) + 68} width={50} height={22} rx={4} fill="#ffffff" stroke="#34d399" />
          ))}
          <text x={w.x + 125} y={(w.y ?? 10) + 83} textAnchor="middle" fontSize={10} fill="#047857">
            Pod · Pod · Pod
          </text>
          <line x1={w.x - 2} y1={(w.y ?? 10) + 50} x2={472} y2={66} stroke="#64748b" strokeDasharray="4 3" markerEnd="url(#home-arrow)" />
        </g>
      ))}
    </svg>
  );
}

export function Home() {
  const lang = getLang();
  return (
    <Page
      title="Kubernetes Playground"
      lead={
        <>
          <p>
            {t(
              <>
                「Kubernetes が複雑」なのではなく、Kubernetes が引き受けている<strong>分散システムそのもの</strong>が複雑です。次のどれも、Kubernetes が無くても誰かが解く問題です。
              </>,
              <>
                Kubernetes is not what is complex; the <strong>distributed system</strong> it takes on is. Someone has to solve each of these, with or without Kubernetes:
              </>,
              <>
                Kubernetes 要解决的是<strong>分布式系统</strong>本身的复杂性。无论是否使用 Kubernetes，下面这些问题都需要解决。
              </>,
            )}
          </p>
          <ul>
            <li>{t('どこで動かすか', 'where to run', '在哪里运行')}</li>
            <li>{t('何個動かすか', 'how many copies', '运行多少副本')}</li>
            <li>{t('落ちたら戻す', 'bringing them back when they die', '副本失效后如何恢复')}</li>
            <li>{t('動き回る相手を見つける', 'finding instances that move around', '如何找到位置不断变化的实例')}</li>
            <li>{t('死んだのか遅いだけなのか判断する', 'telling a dead machine from a slow one', '如何区分机器故障与响应缓慢')}</li>
          </ul>
          <p>
            {t(
              <>
                それでも「リソースの種類が多い」「ラベルセレクタで多対多につながる」という Kubernetes 自身の複雑さは残ります。この playground は、docker compose で起動した 3 ノードの本物のクラスタ (k3s{' '}
                {config.version ?? ''}) に HTTP を送りながら、その複雑さが次の 3 つに分解できることを確かめる場所です。
              </>,
              <>
                Kubernetes’ own complexity still remains: many resource kinds, linked many-to-many by label selectors. This playground lets you send HTTP to a real three-node cluster (k3s {config.version ?? ''}) started by
                docker compose, and check that this complexity breaks down into:
              </>,
              <>
                Kubernetes 也有自身的复杂性，例如资源种类繁多，标签选择算符以多对多关系连接对象。playground 向 docker compose 启动的真实 3 节点集群（k3s {config.version ?? ''}）发送 HTTP 请求，以便观察这些复杂性如何分解为下面 3 个部分。
              </>,
            )}
          </p>
          <ul>
            <li>{t('同じ形の API オブジェクト', 'API objects of one shape', '结构相同的 API 对象')}</li>
            <li>{t('それぞれが自分の差だけを埋める制御ループ', 'control loops that each close only their own gap', '各自只缩小其所负责的状态差距的控制回路')}</li>
            <li>{t('4 種類のつながり', 'four kinds of links', '4 类关联')}</li>
          </ul>
          <p>
            {t(
              <>
                すべてのリクエストは送る前に編集でき、送った HTTP と、それを受けてコントローラ・スケジューラ・kubelet が書いた Event は右の <strong>HTTP トレース</strong>に流れます。
              </>,
              <>
                Every request can be edited before it is sent. The HTTP you send, and the Events that controllers, the scheduler and kubelets write in response, flow into the <strong>HTTP trace</strong> on the right.
              </>,
              <>
                每个请求在发送前都可以编辑。发送的 HTTP 请求，以及控制器、调度器和 kubelet 据此写入的 Event，会显示在右侧的 <strong>HTTP 跟踪</strong>中。
              </>,
            )}
          </p>
        </>
      }
    >
      <ConnectionInfo />

      <Section title={t('基本のリソース (1 ページ 1 種類)', 'Resource basics (one kind per page)', '基础资源（每页 1 种）')}>
        <p className="text-sm text-slate-600">
          {t(
            'まずは 1 つずつ。どのページも本物のオブジェクトを作って、中身 (フィールド) と、それを見て動くコンポーネントを確かめます。',
            'One kind at a time. Each page creates real objects so you can look at their fields and at the component that acts on them.',
            '每次了解 1 种资源。每个页面都会创建真实对象，以便查看其字段（内容）以及根据这些对象执行操作的组件。',
          )}
        </p>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-2">
          {BASICS.map((b) => (
            <Link key={b.to} to={b.to} className="block rounded-lg border border-slate-200 bg-white p-3 transition-colors hover:border-indigo-400">
              <div className="font-mono text-sm font-semibold break-words text-slate-900">{typeof b.title === 'string' ? b.title : tr(b.title)}</div>
              <div className="mt-1 text-xs leading-relaxed text-slate-600">{tr(b.what)}</div>
            </Link>
          ))}
        </div>
      </Section>

      <Section title={t('複雑さの地図: 分散システムの問題 → Kubernetes の答え', 'A map of the complexity: distributed-systems problem → Kubernetes’ answer', '复杂性地图（分布式系统问题 → Kubernetes 的答案）')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-56 py-1 pr-3">{t('問題', 'Problem', '问题')}</th>
                <th className="py-1">{t('Kubernetes の答え (リソース / コントローラ) と試すページ', 'Kubernetes’ answer (resource / controller) and where to try it', 'Kubernetes 的答案（资源或控制器）与对应的实验页面')}</th>
              </tr>
            </thead>
            <tbody>
              {COMPLEXITY.map((c) => (
                <tr key={c.to} className="border-b border-slate-100 align-top last:border-0">
                  <td className="py-2 pr-3 font-semibold text-slate-800">{tr(c.problem)}</td>
                  <td className="py-2 text-slate-700">
                    <div>{c.answer[lang]}</div>
                    <Link to={c.to} className="mt-0.5 inline-block text-indigo-700 hover:underline">
                      {tr(c.page)} →
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Section title={t('おすすめの順番', 'Suggested order', '推荐顺序')}>
        <div className="grid gap-3 md:grid-cols-2">
          {TOURS.map((tour) => (
            <Link key={tour.to} to={tour.to} className="block rounded-lg border border-slate-200 bg-white p-4 shadow-sm transition-colors hover:border-indigo-400">
              <div className="font-semibold text-slate-900">{tr(tour.title)}</div>
              <div className="mt-1 text-xs leading-relaxed text-slate-600">{tour.body[lang]}</div>
            </Link>
          ))}
        </div>
      </Section>

      <Section title={t('登場人物', 'The cast', '组件构成')}>
        <Card>
          <CastDiagram />
          <Points
            className="mt-3"
            items={[
              t(
                '点線: どのコンポーネントも kube-apiserver だけと話す (watch で変化を受け取り、オブジェクトを書く)。コンポーネント同士は直接呼び合わない',
                'Dashed: every component talks only to the kube-apiserver (receives changes via watch, writes objects). Components never call each other directly',
                '虚线表示各组件与 kube-apiserver 通信。各组件通过监视接收变更，再经 API 写入对象，彼此无需直接调用',
              ),
              t('実線: あなたの操作は playground サーバーが中継し、すべて右の HTTP トレースに残る', 'Solid: your actions are relayed by the playground server, and every one of them lands in the HTTP trace on the right', '实线表示 playground 服务器转发操作，并将每次操作记录到右侧的 HTTP 跟踪中'),
              t('NodePort 30080 はホストの 127.0.0.1:30080 に出してある (kube-proxy が Pod に振り分ける)', 'NodePort 30080 is published on the host as 127.0.0.1:30080 (kube-proxy spreads it over the Pods)', 'NodePort 30080 已发布到主机的 127.0.0.1:30080（由 kube-proxy 将流量分发到 Pod）'),
            ]}
          />
        </Card>
        <ClusterBoard title={t('いまのクラスタ (名前空間 demo の Pod)', 'The cluster right now (Pods in the demo namespace)', '当前集群（demo 命名空间中的 Pod）')} />
      </Section>

      <Section title={t('kubectl でも確かめる', 'Check with kubectl too', '用 kubectl 验证')}>
        <Callout kind="k8s">
          <ul>
            <li>
              {t(
                <>
                  <code>kubectl get pods -n demo -v=8</code> で、kubectl が送る HTTP (この画面と同じ URL と Accept ヘッダー) が見えます
                </>,
                <>
                  <code>kubectl get pods -n demo -v=8</code> shows the HTTP kubectl sends (the same URLs and Accept headers as this UI)
                </>,
                <>
                  <code>kubectl get pods -n demo -v=8</code> 可以查看 kubectl 发送的 HTTP 请求（与此界面相同的 URL 和 Accept 头）
                </>,
              )}
            </li>
            <li>
              {t(
                <>
                  <code>kubectl get events -n demo -w</code> で、右のトレースに出る Event をそのまま追えます
                </>,
                <>
                  <code>kubectl get events -n demo -w</code> follows the same Events that appear in the trace on the right
                </>,
                <>
                  <code>kubectl get events -n demo -w</code> 可以跟踪与右侧相同的 Event
                </>,
              )}
            </li>
            <li>
              {t(
                <>
                  別のユーザーで試すなら <code>kubectl config set-credentials bob --token=bob-token</code> で利用者を足してから <code>kubectl --user=bob get secrets -n demo</code> (→ 403)
                </>,
                <>
                  To act as another user, add it with <code>kubectl config set-credentials bob --token=bob-token</code>, then run <code>kubectl --user=bob get secrets -n demo</code> (→ 403)
                </>,
                <>
                  如需以其他用户身份操作，请先用 <code>kubectl config set-credentials bob --token=bob-token</code> 添加用户，再运行 <code>kubectl --user=bob get secrets -n demo</code>（→ 403）
                </>,
              )}
            </li>
            <li>
              {t(
                <>
                  <code>kubectl --token=bob-token …</code> だけだと、kubeconfig の管理者のクライアント証明書が先に認証されて system:admin のまま動きます
                </>,
                <>
                  With just <code>kubectl --token=bob-token …</code> the admin client certificate in the kubeconfig authenticates first and you stay system:admin
                </>,
                <>
                  如果仅使用 <code>kubectl --token=bob-token …</code>，kubeconfig 中的管理员客户端证书会先完成认证，身份仍是 system:admin
                </>,
              )}
            </li>
          </ul>
        </Callout>
        <ResetTools />
      </Section>
    </Page>
  );
}
