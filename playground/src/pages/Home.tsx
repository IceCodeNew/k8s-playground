import { useState } from 'react';
import { ClusterBoard } from '../components/ClusterBoard';
import { Badge, Button, Callout, Card, CopyButton, Page, Section } from '../components/ui';
import { adminApi } from '../lib/admin';
import { IDENTITIES, KIND_INFO, NODE_INFO } from '../lib/catalog';
import { listOf, nodeReady, taintText, useCluster } from '../lib/cluster';
import { config } from '../lib/config';
import { t, tr, type Text } from '../lib/i18n';
import { Link } from '../lib/router';

/** 分散システムの問題 → Kubernetes の答え → 試すページ */
const COMPLEXITY: Array<{ problem: Text; answer: Text; to: string; page: Text }> = [
  {
    problem: { ja: 'どのマシンで動かすか', en: 'Which machine runs it?' },
    answer: { ja: 'scheduler が Pod.spec.nodeName を決める。Node のラベル・taint・空き容量が条件', en: 'The scheduler sets Pod.spec.nodeName, constrained by node labels, taints and free capacity' },
    to: '/nodes/scheduling',
    page: { ja: 'どのノードに置くか', en: 'Where Pods go' },
  },
  {
    problem: { ja: '何個動かすか、落ちたら戻す', en: 'How many copies, and bring them back when they die' },
    answer: { ja: 'ReplicaSet と replicaset-controller が「数」を保つ', en: 'A ReplicaSet and the replicaset-controller keep the count' },
    to: '/basics/control-loop',
    page: { ja: '宣言と制御ループ', en: 'Desired state and control loops' },
  },
  {
    problem: { ja: '止めずに入れ替える', en: 'Replace without downtime' },
    answer: { ja: 'Deployment が版ごとの ReplicaSet を少しずつ入れ替える', en: 'A Deployment shifts between per-version ReplicaSets step by step' },
    to: '/workloads/rollout',
    page: { ja: 'ローリングアップデート', en: 'Rolling updates' },
  },
  {
    problem: { ja: '名前とディスクが入れ替わっては困る (データベースなど)', en: 'Names and disks must not get shuffled (databases …)' },
    answer: { ja: 'StatefulSet が番号付きの名前と番号ごとの PVC を与え、番号順に作る', en: 'A StatefulSet gives numbered names and one PVC per number, and creates them in order' },
    to: '/workloads/statefulsets',
    page: { ja: 'StatefulSet', en: 'StatefulSets' },
  },
  {
    problem: { ja: 'すべてのマシンで 1 つずつ動かしたい (ログ収集・監視)', en: 'Run one copy on every machine (log shipping, monitoring)' },
    answer: { ja: 'DaemonSet がノードの増減・ラベル・taint に合わせて Pod を置く', en: 'A DaemonSet places Pods following node additions, labels and taints' },
    to: '/workloads/daemonsets',
    page: { ja: 'DaemonSet', en: 'DaemonSets' },
  },
  {
    problem: { ja: '一度だけ・決まった時刻に走らせて、終わったら止める', en: 'Run something once, or on a schedule, and stop when it is done' },
    answer: { ja: 'Job が成功の回数を数え、CronJob が時刻表どおりに Job を作る', en: 'A Job counts successes; a CronJob creates Jobs on a schedule' },
    to: '/workloads/jobs',
    page: { ja: 'Job と CronJob', en: 'Jobs and CronJobs' },
  },
  {
    problem: { ja: 'このマシンには普通の仕事を置きたくない', en: 'Keep ordinary work off this machine' },
    answer: { ja: 'Node の taint と、それを許す Pod の toleration', en: 'A taint on the Node, and the tolerations of the Pods allowed there' },
    to: '/nodes/taints',
    page: { ja: 'Taint と Toleration', en: 'Taints and tolerations' },
  },
  {
    problem: { ja: 'メンテナンス中も最低限の数は残したい', en: 'Keep a minimum running during maintenance' },
    answer: { ja: 'PodDisruptionBudget を Eviction API が守る', en: 'A PodDisruptionBudget, enforced by the Eviction API' },
    to: '/nodes/pdb',
    page: { ja: 'PodDisruptionBudget', en: 'PodDisruptionBudgets' },
  },
  {
    problem: { ja: '動き回る相手をどう見つけるか', en: 'How to find instances that keep moving' },
    answer: { ja: 'Service のラベルセレクタ → EndpointSlice → kube-proxy と DNS', en: 'A Service’s label selector → EndpointSlice → kube-proxy and DNS' },
    to: '/labels/services',
    page: { ja: 'Service と EndpointSlice', en: 'Services and EndpointSlices' },
  },
  {
    problem: { ja: '生きているか、受け付けてよいか', en: 'Is it alive, can it take traffic?' },
    answer: { ja: 'kubelet の liveness / readiness probe と Pod の Ready 条件', en: 'The kubelet’s liveness / readiness probes and the Pod Ready condition' },
    to: '/workloads/probes',
    page: { ja: 'readiness と liveness', en: 'Readiness and liveness' },
  },
  {
    problem: { ja: 'マシンが死んだのか、遅いだけなのか分からない', en: 'Is the machine dead, or just slow?' },
    answer: { ja: 'Lease のハートビート、タイムアウト、taint による退避', en: 'Lease heartbeats, timeouts and taint-based eviction' },
    to: '/nodes/failure',
    page: { ja: 'ノード障害とハートビート', en: 'Node failure and heartbeats' },
  },
  {
    problem: { ja: '同時に書き換えたらどうなるか', en: 'What if two writers collide?' },
    answer: { ja: 'resourceVersion による楽観的並行性制御と Server-Side Apply', en: 'Optimistic concurrency with resourceVersion, and Server-Side Apply' },
    to: '/basics/writes',
    page: { ja: '更新の衝突と Server-Side Apply', en: 'Conflicts and Server-Side Apply' },
  },
  {
    problem: { ja: '誰が何をしてよいか', en: 'Who may do what?' },
    answer: { ja: '認証 (トークン) と認可 (RBAC の Role / RoleBinding)', en: 'Authentication (tokens) and authorization (RBAC Roles / RoleBindings)' },
    to: '/access/rbac',
    page: { ja: '認証と認可 (RBAC)', en: 'Authentication and RBAC' },
  },
  {
    problem: { ja: '自分たちの「あるべき姿」を足したい', en: 'We want our own kind of desired state' },
    answer: { ja: 'CRD で種類を足し、同じ制御ループの形で自作コントローラを書く', en: 'Add a kind with a CRD and write a controller in the same control-loop shape' },
    to: '/extend/controller',
    page: { ja: '自作コントローラ', en: 'A home-made controller' },
  },
];

const TOURS: Array<{ to: string; title: Text; body: Text }> = [
  {
    to: '/basics/resources',
    title: { ja: '1. すべては API オブジェクト', en: '1. Everything is an API object' },
    body: {
      ja: '85 種類以上あっても形は同じ (apiVersion / kind / metadata / spec / status)。kubectl get も同じ HTTP',
      en: 'Over 85 kinds, one shape (apiVersion / kind / metadata / spec / status). kubectl get is the same HTTP',
    },
  },
  {
    to: '/basics/control-loop',
    title: { ja: '2. 宣言すると、コントローラが連鎖する', en: '2. Declare it, and controllers chain' },
    body: {
      ja: 'Deployment を 1 つ POST すると、誰が ReplicaSet と Pod を作り、誰がノードを決めるのかを Event で追う',
      en: 'POST one Deployment and follow, through Events, who creates the ReplicaSet and Pods and who picks the nodes',
    },
  },
  {
    to: '/labels/map',
    title: { ja: '3. つながりを地図にする', en: '3. Map the connections' },
    body: {
      ja: 'ownerReferences・ラベルセレクタ・名前の参照・ノードへの配置。多対多のつながりは 4 種類しかない',
      en: 'ownerReferences, label selectors, name references and node placement: the many-to-many links come in only four kinds',
    },
  },
  {
    to: '/labels/ownership',
    title: { ja: '4. ラベルを 1 つ外してみる', en: '4. Remove one label' },
    body: {
      ja: 'Pod から app ラベルを外すと、ReplicaSet は手放して新しい Pod を作り、Service は外す。戻すと養子に戻る',
      en: 'Remove the app label from a Pod: the ReplicaSet lets it go and creates another, the Service drops it. Put it back and it is adopted again',
    },
  },
  {
    to: '/nodes/failure',
    title: { ja: '5. ノードを止めてみる', en: '5. Freeze a node' },
    body: {
      ja: 'docker compose pause worker-2。ハートビートが途切れてから Unknown になり、Pod が退避されるまでの時間',
      en: 'docker compose pause worker-2. How long until the heartbeat gap turns into Unknown and Pods get evicted',
    },
  },
  {
    to: '/extend/controller',
    title: { ja: '6. コントローラを自分で動かす', en: '6. Run a controller yourself' },
    body: {
      ja: 'CRD Website と、それを Deployment + Service にする約 300 行のコントローラ。止めると何も起きない',
      en: 'A Website CRD and a ~300-line controller that turns it into a Deployment + Service. Stop it and nothing happens',
    },
  },
];

/** 基本のリソース: 1 ページ 1 種類 */
const BASICS: Array<{ to: string; title: string; what: Text }> = [
  { to: '/workloads/pods', title: 'Pod', what: KIND_INFO.Pod.what },
  {
    to: '/workloads/containers',
    title: 'Container',
    what: { ja: 'Pod の中身。IP とボリュームを分け合うコンテナ、init コンテナ、サイドカー、終了コード', en: 'What is inside a Pod: containers sharing one IP and volumes, init containers, sidecars, exit codes' },
  },
  { to: '/workloads/replicasets', title: 'ReplicaSet', what: KIND_INFO.ReplicaSet.what },
  { to: '/workloads/deployments', title: 'Deployment', what: KIND_INFO.Deployment.what },
  { to: '/workloads/statefulsets', title: 'StatefulSet', what: KIND_INFO.StatefulSet.what },
  { to: '/workloads/daemonsets', title: 'DaemonSet', what: KIND_INFO.DaemonSet.what },
  { to: '/workloads/jobs', title: 'Job / CronJob', what: { ja: '終わるまで動かす仕事 (Job) と、時刻表どおりに Job を作る CronJob', en: 'Work that runs to completion (Job), and CronJobs that create Jobs on a schedule' } },
  { to: '/nodes/node', title: 'Node', what: KIND_INFO.Node.what },
  { to: '/nodes/taints', title: 'Taint / Toleration', what: { ja: 'ノードが Pod を拒む印 (taint) と、それを許す Pod 側の宣言 (toleration)', en: 'A mark on a node that repels Pods (taint), and the Pod-side permission to ignore it (toleration)' } },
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
    <Section title={t('接続情報', 'Connection info')}>
      <Card>
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-slate-200 text-left text-slate-500">
              <th className="w-48 py-1">{t('相手', 'Endpoint')}</th>
              <th className="py-1">URL</th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-slate-100 align-top">
              <td className="py-1.5 pr-2">
                <div className="font-semibold text-slate-800">{t('この playground', 'This playground')}</div>
                <div className="text-[11px] text-slate-500">{t('いま見ている画面', 'The UI you are looking at')}</div>
              </td>
              <td className="py-1.5">
                <UrlCell href={config.playgroundUrl} open />
              </td>
            </tr>
            <tr className="border-b border-slate-100 align-top">
              <td className="py-1.5 pr-2">
                <div className="font-semibold text-slate-800">kube-apiserver</div>
                <div className="text-[11px] text-slate-500">
                  {t('k3s ', 'k3s ')}
                  {config.version ?? ''}
                  {t('。下のトークンを Bearer で付ける', '. Send one of the tokens below as a Bearer token')}
                </div>
              </td>
              <td className="py-1.5">
                <UrlCell href={config.kubeUrl} />
              </td>
            </tr>
            <tr className="border-b border-slate-100 align-top">
              <td className="py-1.5 pr-2">
                <div className="font-semibold text-slate-800">NodePort 30080</div>
                <div className="text-[11px] text-slate-500">{t('Service web を作るとここに届く (kube-proxy 経由)', 'Reaches the web Service once you create it (through kube-proxy)')}</div>
              </td>
              <td className="py-1.5">
                <UrlCell href={`${config.nodePortUrl}/api`} open />
              </td>
            </tr>
            <tr className="align-top">
              <td className="py-1.5 pr-2">
                <div className="font-semibold text-slate-800">kubectl</div>
                <div className="text-[11px] text-slate-500">{t('k3s が書き出した管理者の kubeconfig (リポジトリ直下で)', 'The admin kubeconfig k3s wrote out (run from the repository root)')}</div>
              </td>
              <td className="py-1.5">
                <div className="flex items-start gap-2">
                  <pre className="flex-1 rounded bg-slate-100 px-2 py-1 font-mono text-[11px] whitespace-pre-wrap">{kubectl}</pre>
                  <CopyButton text={kubectl} />
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </Card>
      <Card>
        <h3 className="mb-1 text-xs font-semibold text-slate-600">{t('ユーザーとトークン (k3s/tokens.csv。kube-apiserver の --token-auth-file)', 'Users and tokens (k3s/tokens.csv, the kube-apiserver --token-auth-file)')}</h3>
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-slate-200 text-left text-slate-500">
              <th className="w-20 py-1 pr-3">{t('ユーザー', 'User')}</th>
              <th className="w-28 py-1 pr-3">{t('トークン', 'Token')}</th>
              <th className="w-32 py-1 pr-3">{t('グループ', 'Groups')}</th>
              <th className="py-1">{t('できること', 'What it can do')}</th>
            </tr>
          </thead>
          <tbody>
            {IDENTITIES.map((u) => (
              <tr key={u.id} className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-3 font-mono font-semibold">{u.user}</td>
                <td className="py-1.5 pr-3 font-mono">{config.tokens[u.id]}</td>
                <td className="py-1.5 pr-3 font-mono">{u.groups.join(', ')}</td>
                <td className="py-1.5 text-slate-700">{tr(u.summary)}</td>
              </tr>
            ))}
            <tr className="align-top">
              <td className="py-1.5 pr-3 font-mono text-slate-500">—</td>
              <td className="py-1.5 pr-3 font-mono text-slate-500">{t('(なし)', '(none)')}</td>
              <td className="py-1.5 pr-3" />
              <td className="py-1.5 text-slate-700">
                {t('k3s は匿名アクセスを無効にしているので、/version や /healthz も含めて 401 Unauthorized', 'k3s disables anonymous access, so everything (even /version and /healthz) is 401 Unauthorized')}
              </td>
            </tr>
          </tbody>
        </table>
        <div className="mt-2 flex items-start gap-2">
          <pre className="flex-1 rounded bg-slate-100 px-2 py-1 font-mono text-[11px] whitespace-pre-wrap">{curl}</pre>
          <CopyButton text={curl} />
        </div>
        <p className="mt-1 text-[11px] text-slate-500">
          {t(
            'curl で試すときの例 (-k は証明書の検証を省く。playground サーバーは kubeconfig の CA で検証している)',
            'An example for curl (-k skips certificate verification; the playground server verifies with the CA from the kubeconfig)',
          )}
        </p>
      </Card>
      <Card>
        <h3 className="mb-1 text-xs font-semibold text-slate-600">{t('ノード (docker compose のコンテナ 1 つが 1 ノード)', 'Nodes (one docker compose container per node)')}</h3>
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-slate-200 text-left text-slate-500">
              <th className="w-28 py-1 pr-3">{t('ノード', 'Node')}</th>
              <th className="w-16 py-1 pr-3">Ready</th>
              <th className="w-56 py-1 pr-3">{t('ラベル / taint', 'Labels / taints')}</th>
              <th className="py-1">{t('役割', 'Role')}</th>
            </tr>
          </thead>
          <tbody>
            {(nodes.length ? nodes.map((n) => n.metadata.name) : config.seedNodes.nodes.map((n) => n.name)).map((name) => {
              const n = nodes.find((x) => x.metadata.name === name);
              return (
                <tr key={name} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-3 font-mono font-semibold">{name}</td>
                  <td className="py-1.5 pr-3">{n ? <Badge color={nodeReady(n) === 'True' ? 'green' : 'red'}>{nodeReady(n)}</Badge> : '—'}</td>
                  <td className="py-1.5 pr-3 font-mono text-[11px]">
                    {['topology.kubernetes.io/zone', 'disktype', 'gpu']
                      .filter((k) => n?.metadata.labels?.[k])
                      .map((k) => `${k.replace('topology.kubernetes.io/', '')}=${n?.metadata.labels?.[k]}`)
                      .join(' ')}
                    {(n?.spec?.taints ?? []).map((x) => (
                      <div key={taintText(x)} className="text-rose-700">
                        {taintText(x)}
                      </div>
                    ))}
                  </td>
                  <td className="py-1.5 text-slate-700">{NODE_INFO[name] && tr(NODE_INFO[name])}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
      <Callout kind="warn">
        {t(
          'トークンはすべて学習用の固定値で、admin は何でもできます。ポートは 127.0.0.1 にだけ公開しています。インターネットに公開しないでください。',
          'All tokens are fixed demo values and admin can do anything. The ports are bound to 127.0.0.1 only. Do not expose this setup to the internet.',
        )}
      </Callout>
    </Section>
  );
}

function ResetTools() {
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const run = async (what: 'reset' | 'nodes/reset') => {
    if (what === 'reset' && !window.confirm(t('demo 名前空間に作ったものと CRD websites.example.com を削除します。よいですか?', 'This deletes what you created in the demo namespace and the CRD websites.example.com. Continue?'))) return;
    setBusy(what);
    setResult(null);
    try {
      const r = await adminApi<{ deleted?: string[]; patched?: string[]; failed: string[] }>(what, 'POST');
      setResult(
        what === 'reset'
          ? t(`削除: ${r.deleted?.length ?? 0} 件${r.failed.length ? ` / 失敗: ${r.failed.join(', ')}` : ''}`, `Deleted: ${r.deleted?.length ?? 0}${r.failed.length ? ` / failed: ${r.failed.join(', ')}` : ''}`)
          : t(`seed の値に戻したノード: ${r.patched?.join(', ') ?? ''}`, `Nodes restored to seed values: ${r.patched?.join(', ') ?? ''}`),
      );
    } catch (err) {
      setResult(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Callout kind="k8s" title={t('元に戻す', 'Put things back')}>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" small disabled={!!busy} onClick={() => void run('reset')}>
          {busy === 'reset' ? t('片付け中…', 'Cleaning up…') : t('demo 名前空間を片付ける', 'Clean up the demo namespace')}
        </Button>
        <Button variant="secondary" small disabled={!!busy} onClick={() => void run('nodes/reset')}>
          {busy === 'nodes/reset' ? t('戻しています…', 'Restoring…') : t('ノードのラベル・taint を seed の値に戻す', 'Restore node labels / taints to seed values')}
        </Button>
        {result && <span className="text-xs">{result}</span>}
      </div>
      <p className="mt-2">
        {t(
          <>
            どちらも playground サーバーが admin として送り、HTTP トレースに残ります。クラスタごと初期状態に戻すなら <code>docker compose down -v &amp;&amp; docker compose up -d</code> (約 1 分)。
          </>,
          <>
            Both are sent by the playground server as admin and show up in the HTTP trace. To reset the whole cluster, run <code>docker compose down -v &amp;&amp; docker compose up -d</code> (about a minute).
          </>,
        )}
      </p>
    </Callout>
  );
}

function CastDiagram() {
  const box = (x: number, y: number, w: number, h: number, fill: string, stroke: string) => <rect x={x} y={y} width={w} height={h} rx={8} fill={fill} stroke={stroke} />;
  return (
    <svg viewBox="0 0 860 330" className="w-full" role="img" aria-label={t('playground の構成', 'How the playground is put together')}>
      <defs>
        <marker id="home-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" fill="#64748b" />
        </marker>
      </defs>
      {box(10, 20, 150, 50, '#f1f5f9', '#94a3b8')}
      <text x={85} y={42} textAnchor="middle" fontSize={13} fontWeight={600} fill="#334155">
        {t('ブラウザ', 'Browser')}
      </text>
      <text x={85} y={60} textAnchor="middle" fontSize={10} fill="#64748b">
        localhost:3100
      </text>
      {box(10, 120, 150, 60, '#f4f4f5', '#a1a1aa')}
      <text x={85} y={144} textAnchor="middle" fontSize={13} fontWeight={600} fill="#3f3f46">
        {t('playground サーバー', 'playground server')}
      </text>
      <text x={85} y={162} textAnchor="middle" fontSize={10} fill="#71717a">
        {t('中継・トレース・informer', 'relay · trace · informer')}
      </text>
      <line x1={85} y1={72} x2={85} y2={118} stroke="#64748b" strokeWidth={1.5} markerEnd="url(#home-arrow)" />

      {box(200, 10, 360, 200, '#eef2ff', '#818cf8')}
      <text x={380} y={30} textAnchor="middle" fontSize={13} fontWeight={700} fill="#3730a3">
        control-plane ({t('NoSchedule の taint', 'NoSchedule taint')})
      </text>
      {box(290, 42, 180, 40, '#ffffff', '#6366f1')}
      <text x={380} y={67} textAnchor="middle" fontSize={13} fontWeight={700} fill="#3730a3">
        kube-apiserver :6443
      </text>
      {box(215, 110, 160, 86, '#fffbeb', '#f59e0b')}
      <text x={295} y={128} textAnchor="middle" fontSize={11} fontWeight={600} fill="#92400e">
        controller-manager
      </text>
      {['deployment', 'replicaset', 'endpointslice', 'node-lifecycle · GC …'].map((s, i) => (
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
      <text x={20} y={250} fontSize={12} fill="#334155">
        {t(
          '点線: どのコンポーネントも kube-apiserver だけと話す (watch で変化を受け取り、オブジェクトを書く)。コンポーネント同士は直接呼び合わない',
          'Dashed: every component talks only to the kube-apiserver (receives changes via watch, writes objects). Components never call each other directly',
        )}
      </text>
      <text x={20} y={272} fontSize={12} fill="#334155">
        {t(
          '実線: あなたの操作は playground サーバーが中継し、すべて右の HTTP トレースに残る',
          'Solid: your actions are relayed by the playground server, and every one of them lands in the HTTP trace on the right',
        )}
      </text>
      <text x={20} y={294} fontSize={12} fill="#334155">
        {t('NodePort 30080 はホストの 127.0.0.1:30080 に出してある (kube-proxy が Pod に振り分ける)', 'NodePort 30080 is published on the host as 127.0.0.1:30080 (kube-proxy spreads it over the Pods)')}
      </text>
    </svg>
  );
}

export function Home() {
  return (
    <Page
      title="Kubernetes Playground"
      lead={
        <>
          <p>
            {t(
              <>
                「Kubernetes が複雑」なのではなく、Kubernetes が引き受けている<strong>分散システムそのもの</strong>が複雑です。どこで動かすか、何個動かすか、落ちたら戻す、動き回る相手を見つける、死んだのか遅いだけなのか判断する — どれも Kubernetes が無くても誰かが解く問題です。
              </>,
              <>
                Kubernetes is not what is complex; the <strong>distributed system</strong> it takes on is. Where to run, how many copies, bringing them back when they die, finding instances that move around,
                telling a dead machine from a slow one — someone has to solve these with or without Kubernetes.
              </>,
            )}
          </p>
          <p>
            {t(
              <>
                それでも「リソースの種類が多い」「ラベルセレクタで多対多につながる」という Kubernetes 自身の複雑さは残ります。この playground は、docker compose で起動した 3 ノードの本物のクラスタ (k3s{' '}
                {config.version ?? ''}) に HTTP を送りながら、その複雑さが<strong>同じ形の API オブジェクト</strong>と<strong>それぞれが自分の差だけを埋める制御ループ</strong>と<strong>4 種類のつながり</strong>に分解できることを確かめる場所です。
              </>,
              <>
                Kubernetes’ own complexity still remains: many resource kinds, linked many-to-many by label selectors. This playground lets you send HTTP to a real three-node cluster (k3s {config.version ?? ''}) started by
                docker compose, and check that this complexity breaks down into <strong>API objects of one shape</strong>, <strong>control loops that each close only their own gap</strong>, and{' '}
                <strong>four kinds of links</strong>.
              </>,
            )}
          </p>
          <p>
            {t(
              <>
                すべてのリクエストは送る前に編集でき、送った HTTP と、それを受けてコントローラ・スケジューラ・kubelet が書いた Event は右の <strong>HTTP トレース</strong>に流れます。
              </>,
              <>
                Every request can be edited before it is sent. The HTTP you send, and the Events that controllers, the scheduler and kubelets write in response, flow into the <strong>HTTP trace</strong> on the right.
              </>,
            )}
          </p>
        </>
      }
    >
      <ConnectionInfo />

      <Section title={t('基本のリソース (1 ページ 1 種類)', 'Resource basics (one kind per page)')}>
        <p className="text-sm text-slate-600">
          {t(
            'まずは 1 つずつ。どのページも本物のオブジェクトを作って、中身 (フィールド) と、それを見て動くコンポーネントを確かめます。',
            'One kind at a time. Each page creates real objects so you can look at their fields and at the component that acts on them.',
          )}
        </p>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {BASICS.map((b) => (
            <Link key={b.to} to={b.to} className="block rounded-lg border border-slate-200 bg-white p-3 shadow-sm transition-colors hover:border-indigo-400">
              <div className="font-mono text-sm font-semibold text-slate-900">{b.title}</div>
              <div className="mt-1 text-[11px] leading-relaxed text-slate-600">{tr(b.what)}</div>
            </Link>
          ))}
        </div>
      </Section>

      <Section title={t('複雑さの地図: 分散システムの問題 → Kubernetes の答え', 'A map of the complexity: distributed-systems problem → Kubernetes’ answer')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-52 py-1 pr-3">{t('問題', 'Problem')}</th>
                <th className="py-1 pr-3">{t('Kubernetes の答え (リソース / コントローラ)', 'Kubernetes’ answer (resource / controller)')}</th>
                <th className="w-48 py-1">{t('試すページ', 'Try it')}</th>
              </tr>
            </thead>
            <tbody>
              {COMPLEXITY.map((c) => (
                <tr key={c.to} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-3 font-semibold text-slate-800">{tr(c.problem)}</td>
                  <td className="py-1.5 pr-3 text-slate-700">{tr(c.answer)}</td>
                  <td className="py-1.5">
                    <Link to={c.to} className="text-indigo-700 hover:underline">
                      {tr(c.page)} →
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Section title={t('おすすめの順番', 'Suggested order')}>
        <div className="grid gap-3 md:grid-cols-2">
          {TOURS.map((tour) => (
            <Link key={tour.to} to={tour.to} className="block rounded-lg border border-slate-200 bg-white p-4 shadow-sm transition-colors hover:border-indigo-400">
              <div className="font-semibold text-slate-900">{tr(tour.title)}</div>
              <div className="mt-1 text-xs leading-relaxed text-slate-600">{tr(tour.body)}</div>
            </Link>
          ))}
        </div>
      </Section>

      <Section title={t('登場人物', 'The cast')}>
        <Card>
          <CastDiagram />
        </Card>
        <ClusterBoard title={t('いまのクラスタ (名前空間 demo の Pod)', 'The cluster right now (Pods in the demo namespace)')} />
      </Section>

      <Section title={t('kubectl でも確かめる', 'Check with kubectl too')}>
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
              )}
            </li>
            <li>
              {t(
                <>
                  別のユーザーで試すなら <code>kubectl config set-credentials bob --token=bob-token</code> で利用者を足してから <code>kubectl --user=bob get secrets -n demo</code> (→ 403)。
                  <code>kubectl --token=bob-token …</code> だけだと、kubeconfig の管理者のクライアント証明書が先に認証されて system:admin のまま動きます
                </>,
                <>
                  To act as another user, add it with <code>kubectl config set-credentials bob --token=bob-token</code>, then run <code>kubectl --user=bob get secrets -n demo</code> (→ 403). With just{' '}
                  <code>kubectl --token=bob-token …</code> the admin client certificate in the kubeconfig authenticates first and you stay system:admin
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
