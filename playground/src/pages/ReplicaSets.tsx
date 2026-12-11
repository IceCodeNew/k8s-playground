import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, FieldList, Note, Page, PresetPicker, Related, Section, Select, Step, inputBase } from '../components/ui';
import { listOf, podReady, useCluster, type K8sObject } from '../lib/cluster';
import { DEMO_IMAGE, KIND_INFO } from '../lib/catalog';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun } from '../lib/trace';

const NAME = 'rs-demo';
const STRAY = 'rs-stray';
const COST = 'controller.kubernetes.io/pod-deletion-cost';
const NEW_IMAGE = 'traefik/whoami:v1.11.0';
const FM = { key: 'fieldManager', value: 'playground' };

function rsManifest(name = NAME, selectorApp = NAME): Manifest {
  return {
    apiVersion: 'apps/v1',
    kind: 'ReplicaSet',
    metadata: { name },
    spec: {
      replicas: 3,
      selector: { matchLabels: { app: selectorApp } },
      template: {
        metadata: { labels: { app: NAME } },
        spec: {
          terminationGracePeriodSeconds: 1,
          containers: [{ name: 'whoami', image: DEMO_IMAGE, ports: [{ name: 'http', containerPort: 80 }] }],
        },
      },
    },
  };
}

type Preset = { id: string; ok: boolean; title: Text; explain: Text; manifest: () => Manifest };

const PRESETS: Preset[] = [
  {
    id: 'create',
    ok: true,
    title: { ja: 'rs-demo を作る (3 レプリカ)', en: 'Create rs-demo (3 replicas)', 'zh-CN': '创建 rs-demo（3 个副本）' },
    explain: {
      ja: '201 Created。返ってくる status は {"replicas":0}。数秒後に replicaset-controller が Pod を 3 つ作り (SuccessfulCreate ×3)、status が replicas 3 / ready 3 / available 3 になる',
      en: '201 Created. The returned status is {"replicas":0}. A few seconds later replicaset-controller creates 3 Pods (SuccessfulCreate ×3) and status becomes replicas 3 / ready 3 / available 3',
      'zh-CN': '201 Created。返回的 status 为 {"replicas":0}。几秒后，replicaset-controller 创建 3 个 Pod（SuccessfulCreate ×3），status 变为 replicas 3 / ready 3 / available 3',
    },
    manifest: () => rsManifest(),
  },
  {
    id: 'again',
    ok: false,
    title: { ja: '同じ名前でもう一度作る', en: 'Create the same name again', 'zh-CN': '用相同名称再次创建' },
    explain: { ja: '409 AlreadyExists "replicasets.apps \"rs-demo\" already exists"', en: '409 AlreadyExists "replicasets.apps \"rs-demo\" already exists"', 'zh-CN': '409 AlreadyExists "replicasets.apps \\"rs-demo\\" already exists"' },
    manifest: () => rsManifest(),
  },
  {
    id: 'mismatch',
    ok: false,
    title: { ja: 'selector がテンプレートのラベルに合わない', en: 'Selector does not match the template labels', 'zh-CN': '标签选择算符与模板标签不匹配' },
    explain: {
      ja: '422 Invalid "ReplicaSet.apps \"rs-bad\" is invalid: spec.template.metadata.labels: Invalid value: {"app":"rs-demo"}: `selector` does not match template `labels`"。自分の作る Pod を数えられない ReplicaSet は保存されない',
      en: '422 Invalid "ReplicaSet.apps \"rs-bad\" is invalid: spec.template.metadata.labels: Invalid value: {"app":"rs-demo"}: `selector` does not match template `labels`". A ReplicaSet that could not count its own Pods is not stored',
      'zh-CN': '422 Invalid "ReplicaSet.apps \\"rs-bad\\" is invalid: spec.template.metadata.labels: Invalid value: {"app":"rs-demo"}: `selector` does not match template `labels`"。无法统计自身 Pod 的 ReplicaSet 不会被保存',
    },
    manifest: () => rsManifest('rs-bad', 'other'),
  },
];

type Anatomy = { field: string; meaning: Text; who: Text };
const ANATOMY: Anatomy[] = [
  { field: 'spec.replicas', meaning: { ja: 'あるべき Pod の数', en: 'How many Pods should exist', 'zh-CN': '应存在多少个 Pod' }, who: { ja: 'あなた (scale サブリソースでも)', en: 'you (also via the scale subresource)', 'zh-CN': '用户（也可通过 scale 子资源修改）' } },
  { field: 'spec.selector', meaning: { ja: 'どの Pod を「自分の分」と数えるか。作成後は変えられない', en: 'Which Pods count as its own. Immutable after creation', 'zh-CN': '哪些 Pod 算作自己的。创建后不可修改' }, who: { ja: 'あなた', en: 'you', 'zh-CN': '用户' } },
  { field: 'spec.template', meaning: { ja: '足りないときに作る Pod のひな形。ラベルは selector に合う必要がある', en: 'Blueprint for Pods it creates when short. Its labels must match the selector', 'zh-CN': '副本不足时用于创建 Pod 的蓝图。其标签必须与标签选择算符匹配' }, who: { ja: 'あなた', en: 'you', 'zh-CN': '用户' } },
  { field: 'metadata.generation', meaning: { ja: 'spec が変わるたびに増える番号 (scale でも増える)', en: 'Bumped on every spec change (scale too)', 'zh-CN': '每次 spec 变化时递增（调整副本数也会递增）' }, who: { ja: 'API サーバー', en: 'API server', 'zh-CN': 'API 服务器' } },
  { field: 'status.replicas', meaning: { ja: '今ある (自分のものと数えた) Pod の数', en: 'Pods it currently owns', 'zh-CN': '当前拥有的 Pod' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller', 'zh-CN': 'replicaset-controller' } },
  { field: 'status.fullyLabeledReplicas', meaning: { ja: 'テンプレートのラベルを全部持つ Pod の数', en: 'Pods carrying all template labels', 'zh-CN': '带有全部模板标签的 Pod' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller', 'zh-CN': 'replicaset-controller' } },
  { field: 'status.readyReplicas', meaning: { ja: 'Ready な Pod の数', en: 'Ready Pods', 'zh-CN': '就绪的 Pod' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller', 'zh-CN': 'replicaset-controller' } },
  { field: 'status.availableReplicas', meaning: { ja: 'Ready になって minReadySeconds 経った Pod の数', en: 'Pods Ready for at least minReadySeconds', 'zh-CN': '就绪时间至少达到 minReadySeconds 的 Pod' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller', 'zh-CN': 'replicaset-controller' } },
  { field: 'status.terminatingReplicas', meaning: { ja: '削除中 (Terminating) の Pod の数', en: 'Pods being deleted (Terminating)', 'zh-CN': '正在删除（Terminating）的 Pod' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller', 'zh-CN': 'replicaset-controller' } },
  { field: 'status.observedGeneration', meaning: { ja: 'コントローラが最後に処理した generation。generation と同じなら最新の spec を見た', en: 'Last generation the controller processed; equal to generation = it saw the latest spec', 'zh-CN': '控制器已处理的最新 generation。与 generation 相等表示已看到最新 spec' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller', 'zh-CN': 'replicaset-controller' } },
];

function podImage(p: K8sObject): string {
  return p.spec?.containers?.[0]?.image ?? '';
}

export function ReplicaSets() {
  const cluster = useCluster();
  const [presetId, setPresetId] = useState('create');
  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
  const [sentOk, setSentOk] = useState(true);
  const create = useRun();
  const look = useRun();
  const scale = useRun();
  const image = useRun();
  const sel = useRun();
  const stray = useRun();
  const del = useRun();
  const [scaleTo, setScaleTo] = useState(5);
  const [costPod, setCostPod] = useState('');
  const [victim, setVictim] = useState('');
  const [cleanMsg, setCleanMsg] = useState('');

  const rs = cluster.objects[`ReplicaSet/demo/${NAME}`];
  const pods = listOf(cluster, 'Pod')
    .filter((p) => p.metadata.labels?.app === NAME)
    .sort((a, b) => (a.metadata.creationTimestamp ?? '').localeCompare(b.metadata.creationTimestamp ?? ''));
  const live = pods.filter((p) => !p.metadata.deletionTimestamp);
  const podOptions = live.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${podImage(p).split(':')[1] ?? ''}${p.metadata.annotations?.[COST] ? `, cost ${p.metadata.annotations[COST]}` : ''})` }));
  const costName = live.some((p) => p.metadata.name === costPod) ? costPod : (live[0]?.metadata.name ?? '');
  const victimName = live.some((p) => p.metadata.name === victim) ? victim : (live[0]?.metadata.name ?? '');
  const strayObj = cluster.objects[`Pod/demo/${STRAY}`];

  const m = preset.manifest();

  const cleanup = async () => {
    const a = await send(kubeSpec({ label: t('rs-demo を削除', 'Delete rs-demo', '删除 rs-demo'), method: 'DELETE', path: kpath(RES.replicasets, NAME) }));
    const b = await send(kubeSpec({ label: t('rs-stray を削除', 'Delete rs-stray', '删除 rs-stray'), method: 'DELETE', path: kpath(RES.pods, STRAY) }));
    setCleanMsg(`ReplicaSet ${NAME}: ${a.response?.status ?? '?'} · Pod ${STRAY}: ${b.response?.status ?? '?'}`);
  };

  return (
    <Page
      title={t('ReplicaSet', 'ReplicaSet', 'ReplicaSet')}
      lead={t(
        <>
          <p>
            ReplicaSet は「このテンプレートの Pod が <strong>N 個</strong>ある状態」を保つだけのオブジェクトです。
          </p>
          <ul>
            <li>数えるのはラベルセレクタ</li>
            <li>足りなければテンプレートから Pod を作り、多ければ消す</li>
            <li>動かしているのは kube-controller-manager の中の replicaset-controller</li>
          </ul>
          <p>
            普段は Deployment が ReplicaSet を作るので直接触ることはあまりありませんが、ここでは Deployment なしで <code>rs-demo</code> を作り、数を保つしくみと、それだけでは足りない理由 (テンプレートを変えても既存の Pod は変わらない) を確かめます。
          </p>
        </>,
        <>
          <p>
            A ReplicaSet only keeps “<strong>N</strong> Pods of this template exist”.
          </p>
          <ul>
            <li>It counts with a label selector</li>
            <li>It creates Pods from its template when short and deletes Pods when over</li>
            <li>The work is done by replicaset-controller inside kube-controller-manager</li>
          </ul>
          <p>
            You rarely touch one directly because Deployments create them, but here you create <code>rs-demo</code> without a Deployment to see how the count is kept, and why that alone is not enough (changing the template does not change existing Pods).
          </p>
        </>,
        <>
          <p>
            ReplicaSet 只负责维持“<strong>N</strong> 个使用此模板的 Pod 存在”。
          </p>
          <ul>
            <li>它通过标签选择算符统计 Pod</li>
            <li>数量不足时按模板创建 Pod，数量过多时删除 Pod</li>
            <li>这项工作由 kube-controller-manager 中的 replicaset-controller 完成</li>
          </ul>
          <p>
            通常由 Deployment 创建 ReplicaSet，很少直接操作 ReplicaSet。这里在不使用 Deployment 的情况下创建 <code>rs-demo</code>，观察副本数如何维持，以及为什么仅靠它还不够（修改模板不会改变现有 Pod）。
          </p>
        </>,
      )}
    >
      <Card>
        <div className="grid gap-2 text-sm sm:grid-cols-2">
          <div>
            <Badge color="indigo">{t('何か', 'What', '什么')}</Badge> {tr(KIND_INFO.ReplicaSet?.what ?? { ja: '', en: '', 'zh-CN': '' })}
          </div>
          <div>
            <Badge color="slate">{t('誰が動かす', 'Who acts', '谁在操作')}</Badge> {tr(KIND_INFO.ReplicaSet?.actor ?? { ja: '', en: '', 'zh-CN': '' })}
          </div>
        </div>
      </Card>

      <Step n={1} title={t('ReplicaSet を作る (POST)', 'Create a ReplicaSet (POST)', '创建 ReplicaSet（POST）')} done={!!rs}>
        <PresetPicker presets={PRESETS} value={presetId} onChange={setPresetId} />
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t(`ReplicaSet ${m.metadata.name} を作成`, `Create ReplicaSet ${m.metadata.name}`, `创建 ReplicaSet ${m.metadata.name}`),
            method: 'POST',
            path: kpath(RES.replicasets),
            params: [{ ...FM, hint: t('managedFields に記録される書き手の名前', 'Writer name recorded in managedFields', '记录在 managedFields 中的写入方名称') }],
            body: m,
          })}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={(e) => {
            setSentOk(preset.ok);
            create.finish(e);
          }}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={sentOk} />}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === NAME} title={t('app=rs-demo の Pod (ライブ)', 'Pods with app=rs-demo (live)', 'app=rs-demo 的 Pod（实时）')} />
        {create.entries.length > 0 && <SequenceDiagram entries={create.entries} />}
        {create.last && <ChangeFeed since={create.last.since} kinds={['ReplicaSet', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送后通过监视看到的变化')} />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('実測した Event (k3s v1.37.3)', 'Measured Events (k3s v1.37.3)', '实测 Event（k3s v1.37.3）')}</h3>
          <ul className="space-y-1 font-mono text-xs">
            <li>replicaset-controller SuccessfulCreate — Created pod: rs-demo-bjcdr (×3)</li>
            <li>default-scheduler Scheduled — Successfully assigned …/rs-demo-7tgnw to worker-2</li>
            <li>kubelet Pulled / Created / Started</li>
          </ul>
          <div className="mt-2">
            <Note>
              {t(
                'Pod の名前は <ReplicaSet 名>-<ランダム 5 文字>。Deployment が作った ReplicaSet と違い、pod-template-hash ラベルは付かない (ラベルは app=rs-demo と、ノードからコピーされる topology.kubernetes.io/zone だけ)',
                'Pod names are <ReplicaSet name>-<5 random chars>. Unlike a Deployment-made ReplicaSet there is no pod-template-hash label (only app=rs-demo and topology.kubernetes.io/zone copied from the node)',
                'Pod 名称为 <ReplicaSet 名>-<5 个随机字符>。与 Deployment 创建的 ReplicaSet 不同，这里没有 pod-template-hash 标签（只有 app=rs-demo 和从节点复制的 topology.kubernetes.io/zone）',
              )}
            </Note>
          </div>
        </Card>
      </Step>

      <Step n={2} title={t('中身を見る (GET)', 'Look inside (GET)', '查看内部字段（GET）')} done={!!look.last}>
        <p className="text-sm text-slate-600">
          {t(
            '本物の rs-demo を取得して、下の表と見比べてください。Pod 側の metadata.ownerReferences には kind ReplicaSet / name rs-demo / controller: true / blockOwnerDeletion: true が入る。',
            'Fetch the real rs-demo and compare it with the table. On the Pod side, metadata.ownerReferences holds kind ReplicaSet / name rs-demo / controller: true / blockOwnerDeletion: true.',
            '获取实际的 rs-demo，并与下表对照。Pod 侧的 metadata.ownerReferences 包含 kind ReplicaSet / name rs-demo / controller: true / blockOwnerDeletion: true。',
          )}
        </p>
        <HttpExchange spec={kubeSpec({ label: t('rs-demo を取得', 'Get rs-demo', '获取 rs-demo'), path: kpath(RES.replicasets, NAME) })} runId={look.runId} disabled={!rs} sendLabel="GET" onResponse={look.finish} />
        <Card>
          <FieldList rows={ANATOMY.map((a) => ({ term: a.field, desc: tr(a.meaning), meta: <>{t('誰が書く', 'Written by', '写入方')}: {tr(a.who)}</> }))} />
          <p className="mt-3 font-mono text-xs break-all text-slate-500">
            {t('実測 (作成 6 秒後): ', 'Measured (6 s after create): ', '实测（创建 6 秒后）：')}
            {'{"replicas":3,"fullyLabeledReplicas":3,"readyReplicas":3,"availableReplicas":3,"terminatingReplicas":0,"observedGeneration":1}'}
          </p>
        </Card>
        {rs && (
          <div className="flex flex-wrap gap-2 text-xs">
            <Badge color="indigo">
              spec.replicas {rs.spec?.replicas ?? 0} · status.replicas {rs.status?.replicas ?? 0} · ready {rs.status?.readyReplicas ?? 0} · generation {rs.metadata.generation ?? '?'} / observed {String(rs.status?.observedGeneration ?? '?')}
            </Badge>
          </div>
        )}
      </Step>

      <Step n={3} title={t('数を変える (scale) と消される Pod の選び方', 'Change the count (scale) and which Pod goes', '调整副本数（scale）以及删除哪个 Pod')}>
        <Expectation ok>
          {t(
            '200 で Scale (autoscaling/v1) が返る。spec.replicas は新しい数、status.replicas はまだ古い数。増やすと SuccessfulCreate、減らすと SuccessfulDelete。減らすときは新しい Pod から消える',
            '200 with a Scale (autoscaling/v1). spec.replicas is the new number, status.replicas still the old one. Up → SuccessfulCreate, down → SuccessfulDelete. Scaling down removes the newest Pods first',
            '返回 200 和 Scale 对象（autoscaling/v1）。spec.replicas 为新数量，status.replicas 仍为旧数量。扩容时触发 SuccessfulCreate，缩容时触发 SuccessfulDelete。缩容时优先删除最新的 Pod',
          )}
        </Expectation>
        <Field label="replicas">
          <input type="number" min={0} max={8} className={`${inputBase} w-24`} value={scaleTo} onChange={(e) => setScaleTo(Number(e.target.value))} />
        </Field>
        <HttpExchange
          spec={kubeSpec({ label: t(`rs-demo を ${scaleTo} に`, `Scale rs-demo to ${scaleTo}`, `将 rs-demo 缩容到 ${scaleTo}`), method: 'PATCH', path: kpath(RES.replicasets, NAME, 'scale'), body: { spec: { replicas: scaleTo } }, contentType: CT.merge, params: [FM] })}
          runId={scale.runId}
          disabled={!rs}
          sendLabel={t('scale (PATCH)', 'Scale (PATCH)', '扩缩容（PATCH）')}
          onResponse={scale.finish}
        />
        <h3 className="mt-2 text-sm font-semibold">{t('消す Pod を自分で選ぶ: pod-deletion-cost', 'Choose the victim yourself: pod-deletion-cost', '自行选择要删除的 Pod：pod-deletion-cost')}</h3>
        <p className="text-sm text-slate-600">
          {t(
            <>
              Pod に注釈 <code>{COST}</code> を付けると、値が小さい Pod から先に消されます。実測: 一番古い Pod に <code>"-100"</code> を付けて 4→3 にすると、新しい Pod ではなくその Pod が消えた。値は 32 bit 整数の文字列。
            </>,
            <>
              Annotate a Pod with <code>{COST}</code> and Pods with lower values are removed first. Measured: with <code>"-100"</code> on the oldest Pod, scaling 4→3 deleted that Pod instead of the newest. The value is a 32-bit integer string.
            </>,
            <>
              为 Pod 添加注解 <code>{COST}</code> 后，值较小的 Pod 会先被删除。实测：给最旧的 Pod 添加 <code>"-100"</code>，从 4 缩容到 3 时删除的是该 Pod，而不是最新的 Pod。值须为 32 位整数的字符串。
            </>,
          )}
        </p>
        {podOptions.length > 0 && (
          <Field label={t('注釈を付ける Pod', 'Pod to annotate', '要添加注解的 Pod')}>
            <Select value={costName} onChange={setCostPod} options={podOptions} />
          </Field>
        )}
        <Expectation ok>{t('200。次に scale で 1 つ減らすと、この Pod が消える (SuccessfulDelete)。"abc" にすると 422 "…pod-deletion-cost]: Invalid value: \"abc\": must be a 32bit integer"', '200. Scale down by one next and this Pod is deleted (SuccessfulDelete). With "abc": 422 "…pod-deletion-cost]: Invalid value: \"abc\": must be a 32bit integer"', '200。接下来缩容一个副本时，此 Pod 会被删除（SuccessfulDelete）。值为 "abc" 时返回 422 "…pod-deletion-cost]: Invalid value: \\"abc\\": must be a 32bit integer"')}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`${costName} に deletion-cost`, `deletion-cost on ${costName}`, `${costName} 的 deletion-cost`), method: 'PATCH', path: kpath(RES.pods, costName || '(none)'), body: { metadata: { annotations: { [COST]: '-100' } } }, contentType: CT.merge, params: [FM] })}
          runId={scale.runId}
          disabled={!costName}
          sendLabel={t('注釈 (PATCH)', 'Annotate (PATCH)', '添加注解（PATCH）')}
          onResponse={scale.finish}
        />
        {scale.entries.length > 0 && <SequenceDiagram entries={scale.entries} />}
        {scale.last && <ChangeFeed since={scale.last.since} kinds={['ReplicaSet', 'Pod', 'Event']} />}
      </Step>

      <Step n={4} title={t('テンプレートのイメージを変える', 'Change the template image', '修改模板镜像')} done={live.some((p) => podImage(p) === NEW_IMAGE)}>
        <Expectation ok>
          {t(
            `200 (generation が増える)。でも既存の Pod はそのまま ${DEMO_IMAGE} で、Event も出ず、Pod は 1 つも作り直されない。ReplicaSet が見るのは「数」だけ`,
            `200 (generation goes up). But existing Pods stay on ${DEMO_IMAGE}, no Events, no Pod is recreated. A ReplicaSet only looks at the count`,
            '200（generation 递增）。但现有 Pod 仍使用 ${DEMO_IMAGE}，不会产生 Event，也不会重建 Pod。ReplicaSet 只关注副本数',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t(`テンプレートを ${NEW_IMAGE} に`, `Template image → ${NEW_IMAGE}`, `将模板镜像改为 ${NEW_IMAGE}`),
            method: 'PATCH',
            path: kpath(RES.replicasets, NAME),
            body: { spec: { template: { spec: { containers: [{ name: 'whoami', image: NEW_IMAGE }] } } } },
            contentType: CT.strategic,
            params: [FM],
          })}
          runId={image.runId}
          disabled={!rs}
          sendLabel="PATCH"
          onResponse={image.finish}
        />
        <p className="text-sm text-slate-600">{t('次に Pod を 1 つ消すと、代わりに作られた Pod だけが新しいイメージになる (1 つの ReplicaSet にバージョンが混ざる)。', 'Now delete one Pod: only its replacement gets the new image (mixed versions inside one ReplicaSet).', '现在删除一个 Pod：只有替代它的新 Pod 会使用新镜像（同一个 ReplicaSet 内会同时存在新旧版本）。')}</p>
        {podOptions.length > 0 && (
          <Field label={t('消す Pod', 'Pod to delete', '要删除的 Pod')}>
            <Select value={victimName} onChange={setVictim} options={podOptions} />
          </Field>
        )}
        <HttpExchange spec={kubeSpec({ label: t(`Pod ${victimName} を削除`, `Delete Pod ${victimName}`, `删除 Pod ${victimName}`), method: 'DELETE', path: kpath(RES.pods, victimName || '(none)') })} runId={image.runId} disabled={!victimName} sendLabel="DELETE" onResponse={image.finish} />
        <div className="flex flex-wrap gap-2 text-xs">
          {live.map((p) => (
            <Badge key={p.metadata.name} color={podImage(p) === NEW_IMAGE ? 'green' : 'slate'}>
              {p.metadata.name}: {podImage(p)}
            </Badge>
          ))}
        </div>
        {image.entries.length > 0 && <SequenceDiagram entries={image.entries} />}
        <Callout kind="tip" title={t('だから Deployment がある', 'This is why Deployments exist', 'Deployment 的用途')}>
          {t(
            <>
              テンプレートを変えたら Pod を順に入れ替えてほしい — それをするのが Deployment です。Deployment はテンプレートごとに新しい ReplicaSet を作り、新旧の replicas を少しずつ付け替えます (<Link to="/workloads/deployments">Deployment</Link>、<Link to="/workloads/rollout">ローリングアップデート</Link>)。
            </>,
            <>
              Wanting Pods replaced gradually when the template changes is what a Deployment does. It creates a new ReplicaSet per template and shifts replicas from old to new step by step (<Link to="/workloads/deployments">Deployments</Link>, <Link to="/workloads/rollout">rolling updates</Link>).
            </>,
            <>
              模板变化时需要逐步替换 Pod，这正是 Deployment 的职责。它为每个模板创建新的 ReplicaSet，并将副本逐步从旧 ReplicaSet 转移到新 ReplicaSet（<Link to="/workloads/deployments">Deployment</Link>、<Link to="/workloads/rollout">滚动更新</Link>）。
            </>,
          )}
        </Callout>
      </Step>

      <Step n={5} title={t('selector は変えられない', 'The selector cannot change', '标签选择算符不可修改')}>
        <Expectation ok={false}>
          {t(
            '422 "ReplicaSet.apps \"rs-demo\" is invalid: spec.selector: Invalid value: {"matchLabels":{"app":"rs-demo","tier":"x"}}: field is immutable"。テンプレートに tier=x を足しても selector の変更は拒否される',
            '422 "ReplicaSet.apps \"rs-demo\" is invalid: spec.selector: Invalid value: {"matchLabels":{"app":"rs-demo","tier":"x"}}: field is immutable". Adding tier=x to the template too does not help',
            '422 "ReplicaSet.apps \\"rs-demo\\" is invalid: spec.selector: Invalid value: {"matchLabels":{"app":"rs-demo","tier":"x"}}: field is immutable"。在模板中也添加 tier=x 同样无法修改',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('selector を変える', 'Change the selector', '修改标签选择算符'),
            method: 'PATCH',
            path: kpath(RES.replicasets, NAME),
            body: { spec: { selector: { matchLabels: { app: NAME, tier: 'x' } }, template: { metadata: { labels: { tier: 'x' } } } } },
            contentType: CT.merge,
            params: [FM],
          })}
          runId={sel.runId}
          disabled={!rs}
          sendLabel="PATCH"
          onResponse={sel.finish}
        />
        {sel.last && <ResultSummary entry={sel.last.entry} expectOk={false} />}
        <Note>
          {t(
            'selector を {app: other} だけにすると、2 つのエラーがまとめて返る: [spec.template.metadata.labels: … `selector` does not match template `labels`, spec.selector: … field is immutable]',
            'With selector {app: other} alone, both errors come back together: [spec.template.metadata.labels: … `selector` does not match template `labels`, spec.selector: … field is immutable]',
            '仅将 selector 设为 {app: other} 时，两个错误会同时出现：[spec.template.metadata.labels: … `selector` does not match template `labels`, spec.selector: … field is immutable]',
          )}
        </Note>
      </Step>

      <Step n={6} title={t('同じラベルの Pod を手で作る', 'Create a Pod with the same label by hand', '手动创建一个具有相同标签的 Pod')} done={!!stray.last}>
        <Expectation ok>
          {t(
            '201 (返ってくる Pod に ownerReferences はない)。でも数秒で rs-demo がこの Pod を自分のものと数え (4 > 3)、replicaset-controller SuccessfulDelete "Deleted pod: rs-stray"。一番新しくまだ Ready でない rs-stray が消され、元の 3 つは残る',
            '201 (no ownerReferences in the returned Pod). Within seconds rs-demo counts it as its own (4 > 3): replicaset-controller SuccessfulDelete "Deleted pod: rs-stray". The newest, not-yet-Ready rs-stray goes; the original 3 stay',
            '201（返回的 Pod 中没有 ownerReferences）。几秒内，rs-demo 会将它计为自己的 Pod（4 > 3），replicaset-controller 发出 SuccessfulDelete "Deleted pod: rs-stray"。被删除的是最新且尚未就绪的 rs-stray，原来的 3 个 Pod 保持不变',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('Pod rs-stray を作成', 'Create Pod rs-stray', '创建 Pod rs-stray'),
            method: 'POST',
            path: kpath(RES.pods),
            params: [FM],
            body: { apiVersion: 'v1', kind: 'Pod', metadata: { name: STRAY, labels: { app: NAME } }, spec: { terminationGracePeriodSeconds: 1, containers: [{ name: 'whoami', image: DEMO_IMAGE }] } },
          })}
          runId={stray.runId}
          disabled={!rs}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={stray.finish}
        />
        {strayObj && <Badge color="amber">{STRAY}: {podReady(strayObj) ? 'Ready' : 'not Ready'} {strayObj.metadata.deletionTimestamp ? '· Terminating' : ''}</Badge>}
        {stray.entries.length > 0 && <SequenceDiagram entries={stray.entries} />}
        {stray.last && <ChangeFeed since={stray.last.since} kinds={['Pod', 'Event']} />}
        <Note>
          {t(<>セレクタに合う持ち主のない Pod を引き取る「養子縁組」の詳細は <Link to="/labels/ownership">所有と養子縁組</Link> で。</>, <>Details of adopting ownerless matching Pods are on <Link to="/labels/ownership">Ownership and adoption</Link>.</>, <>接管符合标签且没有属主的 Pod，详见<Link to="/labels/ownership">所有权与收养</Link>。</>)}
        </Note>
      </Step>

      <Step n={7} title={t('ReplicaSet を消す', 'Delete the ReplicaSet', '删除 ReplicaSet')} done={!rs && !!del.last}>
        <Expectation ok>
          {t(
            '200 {"kind":"Status","status":"Success"}。既定 (background) ではガベージコレクタが ownerReferences をたどって Pod も消す。実測では 1 秒以内に Pod がなくなった (grace 1 秒)',
            '200 {"kind":"Status","status":"Success"}. By default (background) the garbage collector follows ownerReferences and deletes the Pods too. Measured: Pods gone within 1 s (grace 1 s)',
            '200 {"kind":"Status","status":"Success"}。默认采用后台删除，垃圾回收器会沿 ownerReferences 一并删除 Pod。实测：Pod 在 1 秒内消失（宽限期 1 秒）',
          )}
        </Expectation>
        <HttpExchange spec={kubeSpec({ label: t('rs-demo を削除', 'Delete rs-demo', '删除 rs-demo'), method: 'DELETE', path: kpath(RES.replicasets, NAME) })} runId={del.runId} disabled={!rs} sendLabel="DELETE" onResponse={del.finish} />
        {del.entries.length > 0 && <SequenceDiagram entries={del.entries} />}
        {del.last && <ChangeFeed since={del.last.since} kinds={['ReplicaSet', 'Pod', 'Event']} />}
        <Note>
          {t(<>Pod を残す Orphan や、Pod が消えるまで待つ Foreground は <Link to="/labels/ownership">所有と養子縁組</Link> で。</>, <>Orphan (keep the Pods) and Foreground (wait for them) are on <Link to="/labels/ownership">Ownership and adoption</Link>.</>, <>保留 Pod 的 Orphan 模式和等待 Pod 删除的 Foreground 模式，详见<Link to="/labels/ownership">所有权与收养</Link>。</>)}
        </Note>
      </Step>

      <Card>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <Button variant="secondary" onClick={() => void cleanup()}>
            {t('後片付け', 'Clean up', '清理')}
          </Button>
          <span className="text-slate-600">{t('demo の ReplicaSet rs-demo (とその Pod) と Pod rs-stray を削除する', 'Deletes ReplicaSet rs-demo (and its Pods) and Pod rs-stray in demo', '删除 demo 名字空间中的 ReplicaSet rs-demo（及其 Pod）和 Pod rs-stray')}</span>
          {cleanMsg && <span className="font-mono text-xs">{cleanMsg}</span>}
        </div>
      </Card>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-64 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '解决方法')}</th>
              </tr>
            </thead>
            <tbody>
              {[
                ['409 replicasets.apps "rs-demo" already exists', t('同じ名前がある。POST は作成だけ', 'Same name exists; POST only creates', '同名资源已存在。POST 只负责创建'), t('PATCH で変えるか、消してから作る', 'PATCH it, or delete and recreate', '使用 PATCH 修改，或删除后重新创建')],
                ['422 … `selector` does not match template `labels`', t('テンプレートのラベルが selector に合わない', 'Template labels do not match the selector', '模板标签与标签选择算符不匹配'), t('テンプレートのラベルが selector を含むようにする', 'Make the template labels include the selector', '让模板标签包含标签选择算符')],
                ['422 spec.selector: … field is immutable', t('作成後に selector を変えようとした', 'Tried to change the selector after creation', '创建后尝试修改标签选择算符'), t('新しい名前で ReplicaSet を作り直す', 'Create a new ReplicaSet under a new name', '以新名称创建新的 ReplicaSet')],
                ['422 …pod-deletion-cost]: Invalid value: "abc": must be a 32bit integer', t('注釈の値が整数でない', 'Annotation value is not an integer', '注解值不是整数'), t('"-100" のような整数の文字列にする', 'Use an integer string such as "-100"', '使用 "-100" 这样的整数字符串')],
              ].map(([err, cause, fix]) => (
                <tr key={String(err)} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-2 font-mono break-all">{err}</td>
                  <td className="py-1.5 pr-2">{cause}</td>
                  <td className="py-1.5">{fix}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'The same with kubectl', '使用 kubectl 查看相同结果')}>
        <ul>
          <li>
            <code>kubectl -n demo get rs rs-demo -o wide</code> · <code>kubectl -n demo get pods -l app=rs-demo</code>
          </li>
          <li>
            <code>kubectl -n demo scale rs rs-demo --replicas=5</code> — {t('PATCH …/replicasets/rs-demo/scale と同じ', 'same as PATCH …/replicasets/rs-demo/scale', '与 PATCH …/replicasets/rs-demo/scale 相同')}
          </li>
          <li>
            <code>kubectl -n demo annotate pod &lt;pod&gt; {COST}=-100</code>
          </li>
          <li>
            <code>kubectl -n demo delete rs rs-demo</code>
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/workloads/deployments', label: 'Deployment', why: t('ReplicaSet を束ねてテンプレート変更を入れ替えに変える', 'Manages ReplicaSets to turn template changes into replacements', '管理 ReplicaSet，将模板变化转化为 Pod 替换') },
          { to: '/workloads/rollout', label: t('ローリングアップデート', 'Rolling updates', '滚动更新') },
          { to: '/labels/ownership', label: t('所有と養子縁組', 'Ownership and adoption', '所有权与收养'), why: t('ownerReferences・孤児化・削除の伝播', 'ownerReferences, orphaning, deletion propagation', 'ownerReferences、孤儿化（orphaning）、删除传播') },
          { to: '/basics/control-loop', label: t('宣言と制御ループ', 'Desired state and control loops', '期望状态与控制回路') },
        ]}
      />
    </Page>
  );
}
