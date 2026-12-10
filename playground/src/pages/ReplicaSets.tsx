import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Page, Section, Select, Step, inputBase } from '../components/ui';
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
    title: { ja: 'rs-demo を作る (3 レプリカ)', en: 'Create rs-demo (3 replicas)' },
    explain: {
      ja: '201 Created。返ってくる status は {"replicas":0}。数秒後に replicaset-controller が Pod を 3 つ作り (SuccessfulCreate ×3)、status が replicas 3 / ready 3 / available 3 になる',
      en: '201 Created. The returned status is {"replicas":0}. A few seconds later replicaset-controller creates 3 Pods (SuccessfulCreate ×3) and status becomes replicas 3 / ready 3 / available 3',
    },
    manifest: () => rsManifest(),
  },
  {
    id: 'again',
    ok: false,
    title: { ja: '同じ名前でもう一度作る', en: 'Create the same name again' },
    explain: { ja: '409 AlreadyExists "replicasets.apps \"rs-demo\" already exists"', en: '409 AlreadyExists "replicasets.apps \"rs-demo\" already exists"' },
    manifest: () => rsManifest(),
  },
  {
    id: 'mismatch',
    ok: false,
    title: { ja: 'selector がテンプレートのラベルに合わない', en: 'Selector does not match the template labels' },
    explain: {
      ja: '422 Invalid "ReplicaSet.apps \"rs-bad\" is invalid: spec.template.metadata.labels: Invalid value: {"app":"rs-demo"}: `selector` does not match template `labels`"。自分の作る Pod を数えられない ReplicaSet は保存されない',
      en: '422 Invalid "ReplicaSet.apps \"rs-bad\" is invalid: spec.template.metadata.labels: Invalid value: {"app":"rs-demo"}: `selector` does not match template `labels`". A ReplicaSet that could not count its own Pods is not stored',
    },
    manifest: () => rsManifest('rs-bad', 'other'),
  },
];

type Anatomy = { field: string; meaning: Text; who: Text };
const ANATOMY: Anatomy[] = [
  { field: 'spec.replicas', meaning: { ja: 'あるべき Pod の数', en: 'How many Pods should exist' }, who: { ja: 'あなた (scale サブリソースでも)', en: 'you (also via the scale subresource)' } },
  { field: 'spec.selector', meaning: { ja: 'どの Pod を「自分の分」と数えるか。作成後は変えられない', en: 'Which Pods count as its own. Immutable after creation' }, who: { ja: 'あなた', en: 'you' } },
  { field: 'spec.template', meaning: { ja: '足りないときに作る Pod のひな形。ラベルは selector に合う必要がある', en: 'Blueprint for Pods it creates when short. Its labels must match the selector' }, who: { ja: 'あなた', en: 'you' } },
  { field: 'metadata.generation', meaning: { ja: 'spec が変わるたびに増える番号 (scale でも増える)', en: 'Bumped on every spec change (scale too)' }, who: { ja: 'API サーバー', en: 'API server' } },
  { field: 'status.replicas', meaning: { ja: '今ある (自分のものと数えた) Pod の数', en: 'Pods it currently owns' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller' } },
  { field: 'status.fullyLabeledReplicas', meaning: { ja: 'テンプレートのラベルを全部持つ Pod の数', en: 'Pods carrying all template labels' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller' } },
  { field: 'status.readyReplicas', meaning: { ja: 'Ready な Pod の数', en: 'Ready Pods' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller' } },
  { field: 'status.availableReplicas', meaning: { ja: 'Ready になって minReadySeconds 経った Pod の数', en: 'Pods Ready for at least minReadySeconds' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller' } },
  { field: 'status.terminatingReplicas', meaning: { ja: '削除中 (Terminating) の Pod の数', en: 'Pods being deleted (Terminating)' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller' } },
  { field: 'status.observedGeneration', meaning: { ja: 'コントローラが最後に処理した generation。generation と同じなら最新の spec を見た', en: 'Last generation the controller processed; equal to generation = it saw the latest spec' }, who: { ja: 'replicaset-controller', en: 'replicaset-controller' } },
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
    const a = await send(kubeSpec({ label: t('rs-demo を削除', 'Delete rs-demo'), method: 'DELETE', path: kpath(RES.replicasets, NAME) }));
    const b = await send(kubeSpec({ label: t('rs-stray を削除', 'Delete rs-stray'), method: 'DELETE', path: kpath(RES.pods, STRAY) }));
    setCleanMsg(`ReplicaSet ${NAME}: ${a.response?.status ?? '?'} · Pod ${STRAY}: ${b.response?.status ?? '?'}`);
  };

  return (
    <Page
      title={t('ReplicaSet', 'ReplicaSet')}
      lead={t(
        <>
          <p>
            ReplicaSet は「このテンプレートの Pod が <strong>N 個</strong>ある状態」を保つだけのオブジェクトです。数えるのはラベルセレクタで、足りなければテンプレートから Pod を作り、多ければ消します。動かしているのは kube-controller-manager の中の replicaset-controller です。
          </p>
          <p>
            普段は Deployment が ReplicaSet を作るので直接触ることはあまりありませんが、ここでは Deployment なしで <code>rs-demo</code> を作り、数を保つしくみと、それだけでは足りない理由 (テンプレートを変えても既存の Pod は変わらない) を確かめます。
          </p>
        </>,
        <>
          <p>
            A ReplicaSet only keeps “<strong>N</strong> Pods of this template exist”. It counts with a label selector, creates Pods from its template when short and deletes Pods when over. The work is done by replicaset-controller inside kube-controller-manager.
          </p>
          <p>
            You rarely touch one directly because Deployments create them, but here you create <code>rs-demo</code> without a Deployment to see how the count is kept, and why that alone is not enough (changing the template does not change existing Pods).
          </p>
        </>,
      )}
    >
      <Card>
        <div className="grid gap-2 text-sm sm:grid-cols-2">
          <div>
            <Badge color="indigo">{t('何か', 'What')}</Badge> {tr(KIND_INFO.ReplicaSet?.what ?? { ja: '', en: '' })}
          </div>
          <div>
            <Badge color="slate">{t('誰が動かす', 'Who acts')}</Badge> {tr(KIND_INFO.ReplicaSet?.actor ?? { ja: '', en: '' })}
          </div>
        </div>
      </Card>

      <Step n={1} title={t('ReplicaSet を作る (POST)', 'Create a ReplicaSet (POST)')} done={!!rs}>
        <div className="flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === presetId ? 'primary' : 'secondary'} onClick={() => setPresetId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t(`ReplicaSet ${m.metadata.name} を作成`, `Create ReplicaSet ${m.metadata.name}`),
            method: 'POST',
            path: kpath(RES.replicasets),
            params: [{ ...FM, hint: t('managedFields に記録される書き手の名前', 'Writer name recorded in managedFields') }],
            body: m,
          })}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={(e) => {
            setSentOk(preset.ok);
            create.finish(e);
          }}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={sentOk} />}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === NAME} title={t('app=rs-demo の Pod (ライブ)', 'Pods with app=rs-demo (live)')} />
        {create.entries.length > 0 && <SequenceDiagram entries={create.entries} />}
        {create.last && <ChangeFeed since={create.last.since} kinds={['ReplicaSet', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('実測した Event (k3s v1.37.3)', 'Measured Events (k3s v1.37.3)')}</h3>
          <ul className="space-y-1 font-mono text-xs">
            <li>replicaset-controller SuccessfulCreate — Created pod: rs-demo-bjcdr (×3)</li>
            <li>default-scheduler Scheduled — Successfully assigned …/rs-demo-7tgnw to worker-2</li>
            <li>kubelet Pulled / Created / Started</li>
          </ul>
          <p className="mt-2 text-xs text-slate-600">
            {t(
              'Pod の名前は <ReplicaSet 名>-<ランダム 5 文字>。Deployment が作った ReplicaSet と違い、pod-template-hash ラベルは付かない (ラベルは app=rs-demo と、ノードからコピーされる topology.kubernetes.io/zone だけ)',
              'Pod names are <ReplicaSet name>-<5 random chars>. Unlike a Deployment-made ReplicaSet there is no pod-template-hash label (only app=rs-demo and topology.kubernetes.io/zone copied from the node)',
            )}
          </p>
        </Card>
      </Step>

      <Step n={2} title={t('中身を見る (GET)', 'Look inside (GET)')} done={!!look.last}>
        <p className="text-sm text-slate-600">
          {t(
            '本物の rs-demo を取得して、下の表と見比べてください。Pod 側の metadata.ownerReferences には kind ReplicaSet / name rs-demo / controller: true / blockOwnerDeletion: true が入る。',
            'Fetch the real rs-demo and compare it with the table. On the Pod side, metadata.ownerReferences holds kind ReplicaSet / name rs-demo / controller: true / blockOwnerDeletion: true.',
          )}
        </p>
        <HttpExchange spec={kubeSpec({ label: t('rs-demo を取得', 'Get rs-demo'), path: kpath(RES.replicasets, NAME) })} runId={look.runId} disabled={!rs} sendLabel="GET" onResponse={look.finish} />
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-56 py-1 pr-2">{t('フィールド', 'Field')}</th>
                <th className="py-1 pr-2">{t('意味', 'Meaning')}</th>
                <th className="w-48 py-1">{t('誰が書く', 'Written by')}</th>
              </tr>
            </thead>
            <tbody>
              {ANATOMY.map((a) => (
                <tr key={a.field} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2 font-mono">{a.field}</td>
                  <td className="py-1 pr-2">{tr(a.meaning)}</td>
                  <td className="py-1">{tr(a.who)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 font-mono text-xs text-slate-600">
            {t('実測 (作成 6 秒後): ', 'Measured (6 s after create): ')}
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

      <Step n={3} title={t('数を変える (scale) と消される Pod の選び方', 'Change the count (scale) and which Pod goes')}>
        <Expectation ok>
          {t(
            '200 で Scale (autoscaling/v1) が返る。spec.replicas は新しい数、status.replicas はまだ古い数。増やすと SuccessfulCreate、減らすと SuccessfulDelete。減らすときは新しい Pod から消える',
            '200 with a Scale (autoscaling/v1). spec.replicas is the new number, status.replicas still the old one. Up → SuccessfulCreate, down → SuccessfulDelete. Scaling down removes the newest Pods first',
          )}
        </Expectation>
        <Field label="replicas">
          <input type="number" min={0} max={8} className={`${inputBase} w-24`} value={scaleTo} onChange={(e) => setScaleTo(Number(e.target.value))} />
        </Field>
        <HttpExchange
          spec={kubeSpec({ label: t(`rs-demo を ${scaleTo} に`, `Scale rs-demo to ${scaleTo}`), method: 'PATCH', path: kpath(RES.replicasets, NAME, 'scale'), body: { spec: { replicas: scaleTo } }, contentType: CT.merge, params: [FM] })}
          runId={scale.runId}
          disabled={!rs}
          sendLabel={t('scale (PATCH)', 'Scale (PATCH)')}
          onResponse={scale.finish}
        />
        <h3 className="mt-2 text-sm font-semibold">{t('消す Pod を自分で選ぶ: pod-deletion-cost', 'Choose the victim yourself: pod-deletion-cost')}</h3>
        <p className="text-sm text-slate-600">
          {t(
            <>
              Pod に注釈 <code>{COST}</code> を付けると、値が小さい Pod から先に消されます。実測: 一番古い Pod に <code>"-100"</code> を付けて 4→3 にすると、新しい Pod ではなくその Pod が消えた。値は 32 bit 整数の文字列。
            </>,
            <>
              Annotate a Pod with <code>{COST}</code> and Pods with lower values are removed first. Measured: with <code>"-100"</code> on the oldest Pod, scaling 4→3 deleted that Pod instead of the newest. The value is a 32-bit integer string.
            </>,
          )}
        </p>
        {podOptions.length > 0 && (
          <Field label={t('注釈を付ける Pod', 'Pod to annotate')}>
            <Select value={costName} onChange={setCostPod} options={podOptions} />
          </Field>
        )}
        <Expectation ok>{t('200。次に scale で 1 つ減らすと、この Pod が消える (SuccessfulDelete)。"abc" にすると 422 "…pod-deletion-cost]: Invalid value: \"abc\": must be a 32bit integer"', '200. Scale down by one next and this Pod is deleted (SuccessfulDelete). With "abc": 422 "…pod-deletion-cost]: Invalid value: \"abc\": must be a 32bit integer"')}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`${costName} に deletion-cost`, `deletion-cost on ${costName}`), method: 'PATCH', path: kpath(RES.pods, costName || '(none)'), body: { metadata: { annotations: { [COST]: '-100' } } }, contentType: CT.merge, params: [FM] })}
          runId={scale.runId}
          disabled={!costName}
          sendLabel={t('注釈 (PATCH)', 'Annotate (PATCH)')}
          onResponse={scale.finish}
        />
        {scale.entries.length > 0 && <SequenceDiagram entries={scale.entries} />}
        {scale.last && <ChangeFeed since={scale.last.since} kinds={['ReplicaSet', 'Pod', 'Event']} />}
      </Step>

      <Step n={4} title={t('テンプレートのイメージを変える', 'Change the template image')} done={live.some((p) => podImage(p) === NEW_IMAGE)}>
        <Expectation ok>
          {t(
            `200 (generation が増える)。でも既存の Pod はそのまま ${DEMO_IMAGE} で、Event も出ず、Pod は 1 つも作り直されない。ReplicaSet が見るのは「数」だけ`,
            `200 (generation goes up). But existing Pods stay on ${DEMO_IMAGE}, no Events, no Pod is recreated. A ReplicaSet only looks at the count`,
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t(`テンプレートを ${NEW_IMAGE} に`, `Template image → ${NEW_IMAGE}`),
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
        <p className="text-sm text-slate-600">{t('次に Pod を 1 つ消すと、代わりに作られた Pod だけが新しいイメージになる (1 つの ReplicaSet にバージョンが混ざる)。', 'Now delete one Pod: only its replacement gets the new image (mixed versions inside one ReplicaSet).')}</p>
        {podOptions.length > 0 && (
          <Field label={t('消す Pod', 'Pod to delete')}>
            <Select value={victimName} onChange={setVictim} options={podOptions} />
          </Field>
        )}
        <HttpExchange spec={kubeSpec({ label: t(`Pod ${victimName} を削除`, `Delete Pod ${victimName}`), method: 'DELETE', path: kpath(RES.pods, victimName || '(none)') })} runId={image.runId} disabled={!victimName} sendLabel="DELETE" onResponse={image.finish} />
        <div className="flex flex-wrap gap-2 text-xs">
          {live.map((p) => (
            <Badge key={p.metadata.name} color={podImage(p) === NEW_IMAGE ? 'green' : 'slate'}>
              {p.metadata.name}: {podImage(p)}
            </Badge>
          ))}
        </div>
        {image.entries.length > 0 && <SequenceDiagram entries={image.entries} />}
        <Callout kind="tip" title={t('だから Deployment がある', 'This is why Deployments exist')}>
          {t(
            <>
              テンプレートを変えたら Pod を順に入れ替えてほしい — それをするのが Deployment です。Deployment はテンプレートごとに新しい ReplicaSet を作り、新旧の replicas を少しずつ付け替えます (<Link to="/workloads/deployments">Deployment</Link>、<Link to="/workloads/rollout">ローリングアップデート</Link>)。
            </>,
            <>
              Wanting Pods replaced gradually when the template changes is what a Deployment does. It creates a new ReplicaSet per template and shifts replicas from old to new step by step (<Link to="/workloads/deployments">Deployments</Link>, <Link to="/workloads/rollout">rolling updates</Link>).
            </>,
          )}
        </Callout>
      </Step>

      <Step n={5} title={t('selector は変えられない', 'The selector cannot change')}>
        <Expectation ok={false}>
          {t(
            '422 "ReplicaSet.apps \"rs-demo\" is invalid: spec.selector: Invalid value: {"matchLabels":{"app":"rs-demo","tier":"x"}}: field is immutable"。テンプレートに tier=x を足しても selector の変更は拒否される',
            '422 "ReplicaSet.apps \"rs-demo\" is invalid: spec.selector: Invalid value: {"matchLabels":{"app":"rs-demo","tier":"x"}}: field is immutable". Adding tier=x to the template too does not help',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('selector を変える', 'Change the selector'),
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
        <p className="text-xs text-slate-500">
          {t(
            'selector を {app: other} だけにすると、2 つのエラーがまとめて返る: [spec.template.metadata.labels: … `selector` does not match template `labels`, spec.selector: … field is immutable]',
            'With selector {app: other} alone, both errors come back together: [spec.template.metadata.labels: … `selector` does not match template `labels`, spec.selector: … field is immutable]',
          )}
        </p>
      </Step>

      <Step n={6} title={t('同じラベルの Pod を手で作る', 'Create a Pod with the same label by hand')} done={!!stray.last}>
        <Expectation ok>
          {t(
            '201 (返ってくる Pod に ownerReferences はない)。でも数秒で rs-demo がこの Pod を自分のものと数え (4 > 3)、replicaset-controller SuccessfulDelete "Deleted pod: rs-stray"。一番新しくまだ Ready でない rs-stray が消され、元の 3 つは残る',
            '201 (no ownerReferences in the returned Pod). Within seconds rs-demo counts it as its own (4 > 3): replicaset-controller SuccessfulDelete "Deleted pod: rs-stray". The newest, not-yet-Ready rs-stray goes; the original 3 stay',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('Pod rs-stray を作成', 'Create Pod rs-stray'),
            method: 'POST',
            path: kpath(RES.pods),
            params: [FM],
            body: { apiVersion: 'v1', kind: 'Pod', metadata: { name: STRAY, labels: { app: NAME } }, spec: { terminationGracePeriodSeconds: 1, containers: [{ name: 'whoami', image: DEMO_IMAGE }] } },
          })}
          runId={stray.runId}
          disabled={!rs}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={stray.finish}
        />
        {strayObj && <Badge color="amber">{STRAY}: {podReady(strayObj) ? 'Ready' : 'not Ready'} {strayObj.metadata.deletionTimestamp ? '· Terminating' : ''}</Badge>}
        {stray.entries.length > 0 && <SequenceDiagram entries={stray.entries} />}
        {stray.last && <ChangeFeed since={stray.last.since} kinds={['Pod', 'Event']} />}
        <p className="text-xs text-slate-500">
          {t(<>セレクタに合う持ち主のない Pod を引き取る「養子縁組」の詳細は <Link to="/labels/ownership">所有と養子縁組</Link> で。</>, <>Details of adopting ownerless matching Pods are on <Link to="/labels/ownership">Ownership and adoption</Link>.</>)}
        </p>
      </Step>

      <Step n={7} title={t('ReplicaSet を消す', 'Delete the ReplicaSet')} done={!rs && !!del.last}>
        <Expectation ok>
          {t(
            '200 {"kind":"Status","status":"Success"}。既定 (background) ではガベージコレクタが ownerReferences をたどって Pod も消す。実測では 1 秒以内に Pod がなくなった (grace 1 秒)',
            '200 {"kind":"Status","status":"Success"}. By default (background) the garbage collector follows ownerReferences and deletes the Pods too. Measured: Pods gone within 1 s (grace 1 s)',
          )}
        </Expectation>
        <HttpExchange spec={kubeSpec({ label: t('rs-demo を削除', 'Delete rs-demo'), method: 'DELETE', path: kpath(RES.replicasets, NAME) })} runId={del.runId} disabled={!rs} sendLabel="DELETE" onResponse={del.finish} />
        {del.entries.length > 0 && <SequenceDiagram entries={del.entries} />}
        {del.last && <ChangeFeed since={del.last.since} kinds={['ReplicaSet', 'Pod', 'Event']} />}
        <p className="text-xs text-slate-500">
          {t(<>Pod を残す Orphan や、Pod が消えるまで待つ Foreground は <Link to="/labels/ownership">所有と養子縁組</Link> で。</>, <>Orphan (keep the Pods) and Foreground (wait for them) are on <Link to="/labels/ownership">Ownership and adoption</Link>.</>)}
        </p>
      </Step>

      <Card>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <Button variant="secondary" onClick={() => void cleanup()}>
            {t('後片付け', 'Clean up')}
          </Button>
          <span className="text-slate-600">{t('demo の ReplicaSet rs-demo (とその Pod) と Pod rs-stray を削除する', 'Deletes ReplicaSet rs-demo (and its Pods) and Pod rs-stray in demo')}</span>
          {cleanMsg && <span className="font-mono text-xs">{cleanMsg}</span>}
        </div>
      </Card>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-64 py-1 pr-2">{t('エラー', 'Error')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              {[
                ['409 replicasets.apps "rs-demo" already exists', t('同じ名前がある。POST は作成だけ', 'Same name exists; POST only creates'), t('PATCH で変えるか、消してから作る', 'PATCH it, or delete and recreate')],
                ['422 … `selector` does not match template `labels`', t('テンプレートのラベルが selector に合わない', 'Template labels do not match the selector'), t('テンプレートのラベルが selector を含むようにする', 'Make the template labels include the selector')],
                ['422 spec.selector: … field is immutable', t('作成後に selector を変えようとした', 'Tried to change the selector after creation'), t('新しい名前で ReplicaSet を作り直す', 'Create a new ReplicaSet under a new name')],
                ['422 …pod-deletion-cost]: Invalid value: "abc": must be a 32bit integer', t('注釈の値が整数でない', 'Annotation value is not an integer'), t('"-100" のような整数の文字列にする', 'Use an integer string such as "-100"')],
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

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'The same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo get rs rs-demo -o wide</code> · <code>kubectl -n demo get pods -l app=rs-demo</code>
          </li>
          <li>
            <code>kubectl -n demo scale rs rs-demo --replicas=5</code> — {t('PATCH …/replicasets/rs-demo/scale と同じ', 'same as PATCH …/replicasets/rs-demo/scale')}
          </li>
          <li>
            <code>kubectl -n demo annotate pod &lt;pod&gt; {COST}=-100</code>
          </li>
          <li>
            <code>kubectl -n demo delete rs rs-demo</code>
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/workloads/deployments">Deployment</Link> — {t('ReplicaSet を束ねてテンプレート変更を入れ替えに変える', 'Manages ReplicaSets to turn template changes into replacements')}
          </li>
          <li>
            <Link to="/workloads/rollout">{t('ローリングアップデート', 'Rolling updates')}</Link>
          </li>
          <li>
            <Link to="/labels/ownership">{t('所有と養子縁組', 'Ownership and adoption')}</Link> — {t('ownerReferences・孤児化・削除の伝播', 'ownerReferences, orphaning, deletion propagation')}
          </li>
          <li>
            <Link to="/basics/control-loop">{t('宣言と制御ループ', 'Desired state and control loops')}</Link>
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
