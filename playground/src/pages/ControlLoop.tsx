import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Page, Section, Select, Step, inputBase } from '../components/ui';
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
    title: { ja: 'web を作る (3 レプリカ)', en: 'Create web (3 replicas)' },
    explain: {
      ja: '201 Created。返ってくる Deployment の status はまだ空 ({})。API サーバーは保存しただけで、Pod を作るのはこのあと動くコントローラ',
      en: '201 Created. The returned Deployment has an empty status ({}). The API server only stored it; the controllers that run next create the Pods',
    },
    manifest: () => webDeployment(),
  },
  {
    id: 'again',
    ok: false,
    title: { ja: '同じ名前でもう一度作る', en: 'Create the same name again' },
    explain: {
      ja: '409 AlreadyExists "deployments.apps \"web\" already exists"。POST は「作成」で、上書きではない (変えるなら PUT / PATCH)',
      en: '409 AlreadyExists "deployments.apps \"web\" already exists". POST means create, not overwrite (use PUT / PATCH to change it)',
    },
    manifest: () => webDeployment(),
  },
  {
    id: 'mismatch',
    ok: false,
    title: { ja: 'selector がテンプレートのラベルに合わない', en: 'Selector does not match the template labels' },
    explain: {
      ja: '422 Invalid "spec.template.metadata.labels: Invalid value: … `selector` does not match template `labels`"。自分が作る Pod を自分のセレクタで数えられない Deployment は保存すらされない',
      en: '422 Invalid "spec.template.metadata.labels: Invalid value: … `selector` does not match template `labels`". A Deployment whose selector cannot count the Pods it creates is not even stored',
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
    label: t(`Deployment ${m.metadata.name} を作成`, `Create Deployment ${m.metadata.name}`),
    method: 'POST',
    path: kpath(RES.deployments),
    params: [{ key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される「誰が書いたか」の名前 (省略すると User-Agent から決まる)', 'The "who wrote this" name recorded in managedFields (defaults to the User-Agent)') }],
    body: m,
  });

  return (
    <Page
      title={t('宣言と制御ループ', 'Desired state and control loops')}
      lead={t(
        <>
          <p>
            Kubernetes には「コンテナを 3 つ起動せよ」という命令はありません。送るのは「このテンプレートの Pod が 3 つある状態であるべき」という<strong>宣言</strong> (Deployment) で、API サーバーはそれを保存するだけです。
          </p>
          <p>
            そのあと、互いを呼び合わない複数のコントローラが、それぞれ API を watch して<strong>自分の担当の差だけ</strong>を埋めます。deployment-controller は ReplicaSet を、replicaset-controller は Pod
            を作り、scheduler がノードを決め、kubelet がコンテナを動かします。このページでは、その連鎖を本物の Event で追います。
          </p>
        </>,
        <>
          <p>
            Kubernetes has no “start three containers” command. What you send is a <strong>declaration</strong> (a Deployment) that “three Pods of this template should exist”, and the API server merely stores it.
          </p>
          <p>
            Then several controllers that never call each other each watch the API and close <strong>only their own gap</strong>: deployment-controller creates a ReplicaSet, replicaset-controller creates Pods, the
            scheduler picks nodes and kubelets run the containers. This page follows that chain through the real Events.
          </p>
        </>,
      )}
    >
      <Step n={1} title={t('Deployment を宣言する (POST)', 'Declare a Deployment (POST)')} done={!!web}>
        <div className="flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === presetId ? 'primary' : 'secondary'} onClick={() => setPresetId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        {preset.id === 'create' && web && (
          <Callout kind="info">
            {t(
              'Deployment web はもうあります。このまま送ると 409 になります (それも 1 つの実験)。作り直すなら下の「web を削除」で消してから。',
              'Deployment web already exists. Sending this now returns 409 (also an experiment). To start over, delete it with “Delete web” below first.',
            )}
          </Callout>
        )}
        <HttpExchange
          spec={createSpec}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={(e) => {
            setSentOk(preset.ok);
            create.finish(e);
          }}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={sentOk} />}
      </Step>

      <Step n={2} title={t('コントローラの連鎖を見る', 'Watch the controllers chain')} done={webPods.length > 0 && webPods.every((p) => p.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'))}>
        <p className="text-sm text-slate-600">
          {t(
            '送った直後から、Pod が現れ、ノードに割り当てられ、Ready になるまでがライブで動きます。シーケンス図の青緑の点線は、各コンポーネントが API に書いた Event (watch で観測したもの) です。',
            'Right after you send, Pods appear, get bound to nodes and turn Ready, live. The teal dotted arrows in the sequence diagram are Events each component wrote to the API (observed via watch).',
          )}
        </p>
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'web'} title={t('app=web の Pod (ライブ)', 'Pods with app=web (live)')} />
        {create.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action')}>
            <SequenceDiagram entries={create.entries} />
          </Section>
        )}
        {create.last && <ChangeFeed since={create.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod', 'EndpointSlice', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('誰が何をしたか (k3s v1.37.3 で実測した Event)', 'Who did what (Events measured on k3s v1.37.3)')}</h3>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-44 py-1 pr-2">{t('コンポーネント', 'Component')}</th>
                <th className="w-36 py-1 pr-2">reason</th>
                <th className="py-1">{t('note (Event の本文)', 'note (Event text)')}</th>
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
              )}
            </li>
            <li>
              {t(
                'Pod にはノードの topology.kubernetes.io/zone ラベルが、ノードに割り当てられた時点でコピーされる (Kubernetes 1.37 で既定で有効)',
                'Pods get the node’s topology.kubernetes.io/zone label copied when they are bound (on by default in Kubernetes 1.37)',
              )}
            </li>
            <li>
              {t(
                'k3s は controller-manager・scheduler・kubelet が 1 つのプロセスなので、managedFields の manager はどれも "k3s" になる。だからレーンは Event の reportingController と、変化の中身 (nodeName が入った → scheduler) から決めている',
                'In k3s, controller-manager, scheduler and kubelets share one process, so every managedFields manager is "k3s". The lanes therefore come from the Event’s reportingController and from what changed (nodeName set → scheduler)',
              )}
            </li>
          </ul>
        </Card>
      </Step>

      <Step n={3} title={t('あるべき姿を変える (scale)', 'Change the desired state (scale)')} done={!!web && (web.spec?.replicas ?? 3) !== 3}>
        <Expectation ok>
          {t(
            '200 で Scale オブジェクトが返る (status.replicas はまだ古い数)。deployment-controller が ReplicaSet の replicas を書き換え、replicaset-controller が Pod を足す / 消す。減らすときは新しい Pod から消される',
            '200 with a Scale object (status.replicas is still the old number). deployment-controller rewrites the ReplicaSet’s replicas and replicaset-controller adds / deletes Pods. When scaling down, the newest Pods go first',
          )}
        </Expectation>
        <Field label={t('replicas', 'replicas')}>
          <input type="number" min={0} max={8} className={`${inputBase} w-24`} value={scaleTo} onChange={(e) => setScaleTo(Number(e.target.value))} />
        </Field>
        <HttpExchange
          spec={kubeSpec({
            label: t(`web を ${scaleTo} レプリカに`, `Scale web to ${scaleTo} replicas`),
            method: 'PATCH',
            path: kpath(RES.deployments, 'web', 'scale'),
            body: { spec: { replicas: scaleTo } },
            contentType: CT.merge,
            params: [{ key: 'fieldManager', value: 'playground' }],
          })}
          runId={step.runId}
          disabled={!web}
          sendLabel={t('scale (PATCH)', 'Scale (PATCH)')}
          onResponse={step.finish}
        />
        <p className="text-xs text-slate-500">
          {t(
            <>
              <code>kubectl scale deployment web --replicas=3 -v=8</code> も同じ <code>PATCH …/deployments/web/scale</code> に <code>{'{"spec":{"replicas":3}}'}</code> を送ります。
            </>,
            <>
              <code>kubectl scale deployment web --replicas=3 -v=8</code> sends the same <code>PATCH …/deployments/web/scale</code> with <code>{'{"spec":{"replicas":3}}'}</code>.
            </>,
          )}
        </p>
        {rs.length > 0 && (
          <div className="flex flex-wrap gap-2 text-xs">
            {rs.map((r) => (
              <Badge key={r.metadata.name} color={(r.spec?.replicas ?? 0) > 0 ? 'indigo' : 'slate'}>
                ReplicaSet {r.metadata.name}: replicas {r.spec?.replicas ?? 0} / ready {r.status?.readyReplicas ?? 0}
              </Badge>
            ))}
          </div>
        )}
      </Step>

      <Step n={4} title={t('現実を壊す (Pod を消す)', 'Break reality (delete a Pod)')}>
        <Expectation ok>
          {t(
            '200 で Pod が返る (deletionTimestamp が 30 秒後に設定され、まだ Running)。replicaset-controller は数が足りなくなったのを見て、すぐに別の名前の Pod を作る (SuccessfulCreate)。消した Pod は戻ってこない',
            '200 with the Pod (deletionTimestamp set 30 s ahead, still Running). replicaset-controller sees one missing and immediately creates a Pod with a new name (SuccessfulCreate). The deleted Pod never comes back',
          )}
        </Expectation>
        {webPods.length > 0 ? (
          <Field label={t('消す Pod', 'Pod to delete')}>
            <Select value={victimName} onChange={setVictim} options={webPods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${p.spec?.nodeName ?? 'Pending'})` }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('先に Step 1 で web を作ってください。', 'Create web in Step 1 first.')}</Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${victimName} を削除`, `Delete Pod ${victimName}`), method: 'DELETE', path: kpath(RES.pods, victimName || '(none)') })}
          runId={step.runId}
          disabled={!victimName}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)')}
          onResponse={step.finish}
        />
        {step.entries.length > 0 && <SequenceDiagram entries={step.entries} />}
        <Callout kind="tip" title={t('試してみよう', 'Try it')}>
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
              )}
            </li>
          </ul>
        </Callout>
        {web && (
          <HttpExchange
            spec={kubeSpec({ label: t('Deployment web を削除', 'Delete Deployment web'), method: 'DELETE', path: kpath(RES.deployments, 'web') })}
            runId={step.runId}
            sendLabel={t('web を削除', 'Delete web')}
            onResponse={step.finish}
          />
        )}
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-40 py-1 pr-2">{t('エラー', 'Error')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">409 AlreadyExists</td>
                <td className="py-1.5 pr-2">{t('同じ名前のオブジェクトがある。POST は作成だけ', 'An object with that name exists. POST only creates')}</td>
                <td className="py-1.5">{t('変えるなら PATCH / PUT、宣言を丸ごと合わせるなら Server-Side Apply', 'PATCH / PUT to change it, or Server-Side Apply to converge the whole declaration')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">422 Invalid (selector)</td>
                <td className="py-1.5 pr-2">{t('spec.selector がテンプレートのラベルに合わない、または空', 'spec.selector does not match the template labels, or is empty')}</td>
                <td className="py-1.5">{t('テンプレートのラベルがセレクタを含むようにする。selector は作成後に変えられない (field is immutable)', 'Make the template labels include the selector. The selector cannot change after creation (field is immutable)')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">422 Invalid (Pod)</td>
                <td className="py-1.5 pr-2">{t('Pod の spec はイメージなど一部しか変えられない', 'Only a few Pod spec fields (such as image) can change')}</td>
                <td className="py-1.5">{t('Deployment のテンプレートを変えて Pod を作り直させる', 'Change the Deployment template and let it recreate the Pods')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo get deploy,rs,pods -o wide</code>
          </li>
          <li>
            <code>kubectl -n demo get events --sort-by=.lastTimestamp</code> — {t('この表と同じ Event', 'the same Events as the table above')}
          </li>
          <li>
            <code>kubectl -n demo get rs -l app=web -o jsonpath='{'{.items[*].metadata.ownerReferences}'}'</code> — {t('ReplicaSet の持ち主', 'who owns the ReplicaSet')}
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/labels/ownership">{t('所有と養子縁組', 'Ownership and adoption')}</Link> — {t('ReplicaSet がどの Pod を「自分のもの」と数えるかはラベルで決まる', 'Labels decide which Pods a ReplicaSet counts as its own')}
          </li>
          <li>
            <Link to="/basics/watch">{t('Watch と resourceVersion', 'Watch and resourceVersion')}</Link> — {t('コントローラが変化を受け取るしくみ', 'How controllers receive changes')}
          </li>
          <li>
            <Link to="/extend/controller">{t('自作コントローラ', 'A home-made controller')}</Link> — {t('同じ形のループを自分で動かす', 'Run a loop of the same shape yourself')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
