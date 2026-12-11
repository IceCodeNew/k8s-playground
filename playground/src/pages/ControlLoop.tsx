import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Callout, Card, Expectation, Field, Note, Page, PresetPicker, Related, Section, Select, Step, inputBase } from '../components/ui';
import { listOf, ownerOf, useCluster } from '../lib/cluster';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, webDeployment, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun } from '../lib/trace';

type Preset = { id: string; ok: boolean; title: Text; explain: Text; manifest: () => Manifest };

/** Step 1 の実験。module レベルに Text で持ち、描画時に tr() する */
const PRESETS: Preset[] = [
  {
    id: 'create',
    ok: true,
    title: { ja: 'web を作る (3 レプリカ)', en: 'Create web (3 replicas)', 'zh-CN': '创建 web（3 个副本）' },
    explain: {
      ja: '201 Created。返ってくる Deployment の status はまだ空 ({})。API サーバーは保存しただけで、Pod を作るのはこのあと動くコントローラ',
      en: '201 Created. The returned Deployment has an empty status ({}). The API server only stored it; the controllers that run next create the Pods',
      'zh-CN': '201 Created。返回的 Deployment 的 status 仍为空（{}）。API 服务器只保存了对象，随后运行的控制器才会创建 Pod。',
    },
    manifest: () => webDeployment(),
  },
  {
    id: 'again',
    ok: false,
    title: { ja: '同じ名前でもう一度作る', en: 'Create the same name again', 'zh-CN': '再次创建同名对象' },
    explain: {
      ja: '409 AlreadyExists "deployments.apps \"web\" already exists"。POST は「作成」で、上書きではない (変えるなら PUT / PATCH)',
      en: '409 AlreadyExists "deployments.apps \"web\" already exists". POST means create, not overwrite (use PUT / PATCH to change it)',
      'zh-CN': '409 AlreadyExists "deployments.apps \\"web\\" already exists"。POST 仅用于创建，不会覆盖已有对象（如需修改，使用 PUT 或 PATCH）。',
    },
    manifest: () => webDeployment(),
  },
  {
    id: 'mismatch',
    ok: false,
    title: { ja: 'selector がテンプレートのラベルに合わない', en: 'Selector does not match the template labels', 'zh-CN': 'selector 与模板标签不匹配' },
    explain: {
      ja: '422 Invalid "spec.template.metadata.labels: Invalid value: … `selector` does not match template `labels`"。自分が作る Pod を自分のセレクタで数えられない Deployment は保存すらされない',
      en: '422 Invalid "spec.template.metadata.labels: Invalid value: … `selector` does not match template `labels`". A Deployment whose selector cannot count the Pods it creates is not even stored',
      'zh-CN': '422 Invalid "spec.template.metadata.labels: Invalid value: … `selector` does not match template `labels`"。如果 Deployment 的选择器无法选出它自己创建的 Pod，API 服务器不会保存该对象。',
    },
    manifest: () => webDeployment({ name: 'web-broken', selector: { app: 'api' }, podLabels: { app: 'web', version: 'v1' } }),
  },
];

export function ControlLoop() {
  const cluster = useCluster();
  const [presetId, setPresetId] = useState('create');
  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
  // 実験ごとに useRun。送ったあと 20 秒間に観測した Event などは同じ runId になり、シーケンス図にまとまる
  const create = useRun();
  const [sentOk, setSentOk] = useState(true);
  const step = useRun();
  const [scaleTo, setScaleTo] = useState(5);
  const [victim, setVictim] = useState('');

  const web = cluster.objects[`Deployment/demo/web`];
  const webPods = listOf(cluster, 'Pod').filter((p) => p.metadata.labels?.app === 'web');
  const rs = listOf(cluster, 'ReplicaSet').filter((r) => ownerOf(r)?.name === 'web');
  const victimName = webPods.some((p) => p.metadata.name === victim) ? victim : (webPods[0]?.metadata.name ?? '');

  const m = preset.manifest();
  const createSpec = kubeSpec({
    label: t(`Deployment ${m.metadata.name} を作成`, `Create Deployment ${m.metadata.name}`, `创建 Deployment ${m.metadata.name}`),
    method: 'POST',
    path: kpath(RES.deployments),
    params: [{ key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される「誰が書いたか」の名前 (省略すると User-Agent から決まる)', 'The "who wrote this" name recorded in managedFields (defaults to the User-Agent)', 'managedFields 中记录的写入者名称，省略时取自 User-Agent') }],
    body: m,
  });

  return (
    <Page
      title={t('宣言と制御ループ', 'Desired state and control loops', '期望状态与控制回路')}
      lead={t(
        <>
          <p>
            Kubernetes には「コンテナを 3 つ起動せよ」という命令はありません。送るのは「このテンプレートの Pod が 3 つある状態であるべき」という<strong>宣言</strong> (Deployment) で、API サーバーはそれを保存するだけです。
          </p>
          <p>そのあと、互いを呼び合わない複数のコントローラが、それぞれ API を watch して<strong>自分の担当の差だけ</strong>を埋めます。</p>
          <ul>
            <li>deployment-controller が ReplicaSet を作る</li>
            <li>replicaset-controller が Pod を作る</li>
            <li>scheduler がノードを決める</li>
            <li>kubelet がコンテナを動かす</li>
          </ul>
          <p>このページでは、その連鎖を本物の Event で追います。</p>
        </>,
        <>
          <p>
            Kubernetes has no “start three containers” command. What you send is a <strong>declaration</strong> (a Deployment) that “three Pods of this template should exist”, and the API server merely stores it.
          </p>
          <p>Then several controllers that never call each other each watch the API and close <strong>only their own gap</strong>:</p>
          <ul>
            <li>deployment-controller creates a ReplicaSet</li>
            <li>replicaset-controller creates Pods</li>
            <li>the scheduler picks nodes</li>
            <li>kubelets run the containers</li>
          </ul>
          <p>This page follows that chain through the real Events.</p>
        </>,
        <>
          <p>
            Kubernetes 没有“启动三个容器”这样的命令。发送的是一份<strong>声明</strong>（Deployment），表示“此模板的 3 个 Pod 应当存在”，API 服务器只负责保存。
          </p>
          <p>随后，多个互不调用的控制器各自监视 API，只填补<strong>自己负责的差异</strong>：</p>
          <ul>
            <li>deployment-controller 创建 ReplicaSet</li>
            <li>replicaset-controller 创建 Pod</li>
            <li>scheduler 选择节点</li>
            <li>kubelet 运行容器</li>
          </ul>
          <p>本页通过真实 Event 跟踪这条链。</p>
        </>,
      )}
    >
      <Step n={1} title={t('Deployment を宣言する (POST)', 'Declare a Deployment (POST)', '声明 Deployment（POST）')} done={!!web}>
        <PresetPicker presets={PRESETS} value={presetId} onChange={setPresetId} />
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        {preset.id === 'create' && web && (
          <Callout kind="info">
            {t(
              'Deployment web はもうあります。このまま送ると 409 になります (それも 1 つの実験)。作り直すなら下の「web を削除」で消してから。',
              'Deployment web already exists. Sending this now returns 409 (also an experiment). To start over, delete it with “Delete web” below first.',
              'Deployment web 已存在。现在发送会返回 409，这也是一项实验。如需重新开始，先用下方的“删除 web”删除它。',
            )}
          </Callout>
        )}
        <HttpExchange
          spec={createSpec}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={(e) => {
            setSentOk(preset.ok);
            create.finish(e);
          }}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={sentOk} />}
      </Step>

      <Step n={2} title={t('コントローラの連鎖を見る', 'Watch the controllers chain', '观察控制器如何接续工作')} done={webPods.length > 0 && webPods.every((p) => p.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'))}>
        <p className="text-sm text-slate-600">
          {t(
            '送った直後から、Pod が現れ、ノードに割り当てられ、Ready になるまでがライブで動きます。シーケンス図の青緑の点線は、各コンポーネントが API に書いた Event (watch で観測したもの) です。',
            'Right after you send, Pods appear, get bound to nodes and turn Ready, live. The teal dotted arrows in the sequence diagram are Events each component wrote to the API (observed via watch).',
            '发送后，Pod 会立即出现、绑定到节点并变为 Ready，全程实时更新。时序图中的蓝绿色虚线表示各组件写入 API 的 Event，通过监视观测到。',
          )}
        </p>
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'web'} title={t('app=web の Pod (ライブ)', 'Pods with app=web (live)', 'app=web 的 Pod（实时）')} />
        {create.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action', '此操作的时序图')}>
            <SequenceDiagram entries={create.entries} />
          </Section>
        )}
        {create.last && <ChangeFeed since={create.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod', 'EndpointSlice', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送后通过监视看到的变更')} />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('誰が何をしたか (k3s v1.37.3 で実測した Event)', 'Who did what (Events measured on k3s v1.37.3)', '谁做了什么（在 k3s v1.37.3 上实测的 Event）')}</h3>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-44 py-1 pr-2">{t('コンポーネント', 'Component', '组件')}</th>
                <th className="w-36 py-1 pr-2">reason</th>
                <th className="py-1">{t('note (Event の本文)', 'note (Event text)', 'note（Event 正文）')}</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {[
                ['deployment-controller', 'ScalingReplicaSet', 'Scaled up replica set web-c9c959f86 from 0 to 3'],
                ['replicaset-controller', 'SuccessfulCreate', 'Created pod: web-c9c959f86-nbz9r'],
                ['default-scheduler', 'Scheduled', 'Successfully assigned demo/web-c9c959f86-ch9sq to worker-1'],
                ['kubelet (worker-2)', 'Pulling', 'Pulling image "traefik/whoami:v1.12.0"'],
                ['kubelet (worker-2)', 'Pulled', 'Successfully pulled image "traefik/whoami:v1.12.0" in 3.738s (3.738s including waiting). Image size: 4701289 bytes.'],
                ['kubelet (worker-2)', 'Created / Started', 'Container created / Container started'],
              ].map(([who, reason, note]) => (
                <tr key={reason + note} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2">{who}</td>
                  <td className="py-1 pr-2 font-semibold">{reason}</td>
                  <td className="py-1 break-all text-slate-700">{note}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>
              {t(
                'ReplicaSet の名前は <Deployment 名>-<pod-template-hash>。Pod テンプレートのハッシュなので、テンプレートを変えると別の ReplicaSet になる',
                'The ReplicaSet name is <Deployment name>-<pod-template-hash>, a hash of the Pod template, so changing the template means a different ReplicaSet',
                'ReplicaSet 的名称由 <Deployment name>-<pod-template-hash> 组成，其中 pod-template-hash 是 Pod 模板的哈希。修改模板会生成不同的 ReplicaSet。',
              )}
            </li>
            <li>
              {t(
                'Pod にはノードの topology.kubernetes.io/zone ラベルが、ノードに割り当てられた時点でコピーされる (Kubernetes 1.37 で既定で有効)',
                'Pods get the node’s topology.kubernetes.io/zone label copied when they are bound (on by default in Kubernetes 1.37)',
                'Pod 绑定到节点时，会复制节点的 topology.kubernetes.io/zone 标签，Kubernetes 1.37 默认启用。',
              )}
            </li>
            <li>
              {t(
                'k3s は controller-manager・scheduler・kubelet が 1 つのプロセスなので、managedFields の manager はどれも "k3s" になる。だからレーンは Event の reportingController と、変化の中身 (nodeName が入った → scheduler) から決めている',
                'In k3s, controller-manager, scheduler and kubelets share one process, so every managedFields manager is "k3s". The lanes therefore come from the Event’s reportingController and from what changed (nodeName set → scheduler)',
                '在 k3s 中，controller-manager、scheduler 和 kubelet 共用一个进程，因此 managedFields 中的 manager 都是 "k3s"。时序图根据 Event 的 reportingController 以及变更内容确定各组件，例如 nodeName 被设置时归为 scheduler。',
              )}
            </li>
          </ul>
        </Card>
      </Step>

      <Step n={3} title={t('あるべき姿を変える (scale)', 'Change the desired state (scale)', '更改期望状态（扩缩容）')} done={!!web && (web.spec?.replicas ?? 3) !== 3}>
        <Expectation ok>
          {t(
            '200 で Scale オブジェクトが返る (status.replicas はまだ古い数)。deployment-controller が ReplicaSet の replicas を書き換え、replicaset-controller が Pod を足す / 消す。減らすときは新しい Pod から消される',
            '200 with a Scale object (status.replicas is still the old number). deployment-controller rewrites the ReplicaSet’s replicas and replicaset-controller adds / deletes Pods. When scaling down, the newest Pods go first',
            '返回 200 和 Scale 对象，status.replicas 仍是旧值。deployment-controller 修改 ReplicaSet 的 replicas，replicaset-controller 增加或删除 Pod。缩容时优先删除最新的 Pod。',
          )}
        </Expectation>
        <Field label={t('replicas', 'replicas', 'replicas')}>
          <input type="number" min={0} max={8} className={`${inputBase} w-24`} value={scaleTo} onChange={(e) => setScaleTo(Number(e.target.value))} />
        </Field>
        <HttpExchange
          spec={kubeSpec({
            label: t(`web を ${scaleTo} レプリカに`, `Scale web to ${scaleTo} replicas`, `将 web 扩缩容到 ${scaleTo} 个副本`),
            method: 'PATCH',
            path: kpath(RES.deployments, 'web', 'scale'),
            body: { spec: { replicas: scaleTo } },
            contentType: CT.merge,
            params: [{ key: 'fieldManager', value: 'playground' }],
          })}
          runId={step.runId}
          disabled={!web}
          sendLabel={t('scale (PATCH)', 'Scale (PATCH)', '扩缩容（PATCH）')}
          onResponse={step.finish}
        />
        <Note>
          {t(
            <>
              <code>kubectl scale deployment web --replicas=3 -v=8</code> も同じ <code>PATCH …/deployments/web/scale</code> に <code>{'{"spec":{"replicas":3}}'}</code> を送ります。
            </>,
            <>
              <code>kubectl scale deployment web --replicas=3 -v=8</code> sends the same <code>PATCH …/deployments/web/scale</code> with <code>{'{"spec":{"replicas":3}}'}</code>.
            </>,
            <>
              <code>kubectl scale deployment web --replicas=3 -v=8</code> 会向同一个 <code>PATCH …/deployments/web/scale</code> 发送 <code>{'{"spec":{"replicas":3}}'}</code>。
            </>,
          )}
        </Note>
        {rs.length > 0 && (
          <div className="flex flex-wrap gap-2 text-xs">
            {rs.map((r) => (
              <Badge key={r.metadata.name} color={(r.spec?.replicas ?? 0) > 0 ? 'indigo' : 'slate'}>
                ReplicaSet {r.metadata.name}{t(': replicas ', ': replicas ', '：副本数 ')}{r.spec?.replicas ?? 0}{t(' / ready ', ' / ready ', '，就绪 ')}{r.status?.readyReplicas ?? 0}
              </Badge>
            ))}
          </div>
        )}
      </Step>

      <Step n={4} title={t('現実を壊す (Pod を消す)', 'Break reality (delete a Pod)', '模拟故障（删除 Pod）')}>
        <Expectation ok>
          {t(
            '200 で Pod が返る (deletionTimestamp が 30 秒後に設定され、まだ Running)。replicaset-controller は数が足りなくなったのを見て、すぐに別の名前の Pod を作る (SuccessfulCreate)。消した Pod は戻ってこない',
            '200 with the Pod (deletionTimestamp set 30 s ahead, still Running). replicaset-controller sees one missing and immediately creates a Pod with a new name (SuccessfulCreate). The deleted Pod never comes back',
            '返回 200 和 Pod 对象，deletionTimestamp 设为 30 秒后，此时仍为 Running。replicaset-controller 发现数量不足，立即创建一个新名称的 Pod（SuccessfulCreate）。被删除的 Pod 不会恢复。',
          )}
        </Expectation>
        {webPods.length > 0 ? (
          <Field label={t('消す Pod', 'Pod to delete', '要删除的 Pod')}>
            <Select value={victimName} onChange={setVictim} options={webPods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${p.spec?.nodeName ?? 'Pending'})` }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('先に Step 1 で web を作ってください。', 'Create web in Step 1 first.', '请先在第 1 步创建 web。')}</Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${victimName} を削除`, `Delete Pod ${victimName}`, `删除 Pod ${victimName}`), method: 'DELETE', path: kpath(RES.pods, victimName || '(none)') })}
          runId={step.runId}
          disabled={!victimName}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)', '删除（DELETE）')}
          onResponse={step.finish}
        />
        {step.entries.length > 0 && <SequenceDiagram entries={step.entries} />}
        <Callout kind="tip" title={t('試してみよう', 'Try it', '动手试试')}>
          <ul>
            <li>
              {t(
                <>
                  Pod の args を直接書き換える (<code>PATCH</code> で <code>spec.containers[0].args</code>) → 422 "pod updates may not change fields other than `spec.containers[*].image`, …"。Pod
                  はほぼ書き換えられないので、変えるのは Deployment のテンプレート (<Link to="/workloads/rollout">ローリングアップデート</Link>)
                </>,
                <>
                  Rewrite a Pod’s args directly (<code>PATCH</code> <code>spec.containers[0].args</code>) → 422 "pod updates may not change fields other than `spec.containers[*].image`, …". Pods are
                  nearly immutable; you change the Deployment’s template instead (<Link to="/workloads/rollout">rolling updates</Link>)
                </>,
                <>
                  直接修改 Pod 的 args（用 <code>PATCH</code> 修改 <code>spec.containers[0].args</code>）会返回 422 "pod updates may not change fields other than `spec.containers[*].image`, …"。Pod 几乎不可变，应改为修改 Deployment 的模板（<Link to="/workloads/rollout">滚动更新</Link>）。
                </>,
              )}
            </li>
            <li>
              {t(
                <>
                  ReplicaSet そのものを消す → ガベージコレクタが Pod を消し、deployment-controller が<strong>同じ名前</strong>の ReplicaSet を作り直す (pod-template-hash が同じなので)
                </>,
                <>
                  Delete the ReplicaSet itself → the garbage collector removes its Pods and deployment-controller recreates a ReplicaSet with <strong>the same name</strong> (same pod-template-hash)
                </>,
                <>
                  删除 ReplicaSet 后，垃圾收集器会删除它的 Pod，deployment-controller 随即创建一个<strong>同名</strong>的 ReplicaSet，因为 pod-template-hash 相同。
                </>,
              )}
            </li>
          </ul>
        </Callout>
        {web && (
          <HttpExchange
            spec={kubeSpec({ label: t('Deployment web を削除', 'Delete Deployment web', '删除 Deployment web'), method: 'DELETE', path: kpath(RES.deployments, 'web') })}
            runId={step.runId}
            sendLabel={t('web を削除', 'Delete web', '删除 web')}
            onResponse={step.finish}
          />
        )}
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-40 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '处理方法')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">409 AlreadyExists</td>
                <td className="py-1.5 pr-2">{t('同じ名前のオブジェクトがある。POST は作成だけ', 'An object with that name exists. POST only creates', '该名称的对象已存在。POST 仅用于创建')}</td>
                <td className="py-1.5">{t('変えるなら PATCH / PUT、宣言を丸ごと合わせるなら Server-Side Apply', 'PATCH / PUT to change it, or Server-Side Apply to converge the whole declaration', '如需修改，使用 PATCH 或 PUT；如需整体对齐声明，使用服务器端应用')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">422 Invalid (selector)</td>
                <td className="py-1.5 pr-2">{t('spec.selector がテンプレートのラベルに合わない、または空', 'spec.selector does not match the template labels, or is empty', 'spec.selector 与模板标签不匹配，或为空')}</td>
                <td className="py-1.5">{t('テンプレートのラベルがセレクタを含むようにする。selector は作成後に変えられない (field is immutable)', 'Make the template labels include the selector. The selector cannot change after creation (field is immutable)', '让模板标签匹配标签选择器。selector 在创建后不可更改。')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">422 Invalid (Pod)</td>
                <td className="py-1.5 pr-2">{t('Pod の spec はイメージなど一部しか変えられない', 'Only a few Pod spec fields (such as image) can change', 'Pod 的 spec 只能修改 image 等少数字段')}</td>
                <td className="py-1.5">{t('Deployment のテンプレートを変えて Pod を作り直させる', 'Change the Deployment template and let it recreate the Pods', '修改 Deployment 模板，让控制器重建 Pod')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 验证')}>
        <ul>
          <li>
            <code>kubectl -n demo get deploy,rs,pods -o wide</code>
          </li>
          <li>
            <code>kubectl -n demo get events --sort-by=.lastTimestamp</code> — {t('この表と同じ Event', 'the same Events as the table above', '与上表相同的 Event')}
          </li>
          <li>
            <code>kubectl -n demo get rs -l app=web -o jsonpath='{'{.items[*].metadata.ownerReferences}'}'</code> — {t('ReplicaSet の持ち主', 'who owns the ReplicaSet', 'ReplicaSet 的所有者')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/labels/ownership', label: t('所有と養子縁組', 'Ownership and adoption', '属主关系与收养'), why: t('ReplicaSet がどの Pod を「自分のもの」と数えるかはラベルで決まる', 'Labels decide which Pods a ReplicaSet counts as its own', '哪些 Pod 属于 ReplicaSet 由标签决定') },
          { to: '/basics/watch', label: t('Watch と resourceVersion', 'Watch and resourceVersion', 'Watch 与 resourceVersion'), why: t('コントローラが変化を受け取るしくみ', 'How controllers receive changes', '控制器如何接收变更') },
          { to: '/extend/controller', label: t('自作コントローラ', 'A home-made controller', '编写控制器'), why: t('同じ形のループを自分で動かす', 'Run a loop of the same shape yourself', '自己运行一个相同结构的循环') },
        ]}
      />
    </Page>
  );
}
