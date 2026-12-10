import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Page, Section, Step } from '../components/ui';
import { KIND_INFO } from '../lib/catalog';
import { getObject, listOf, ownerOf, useCluster, type K8sObject } from '../lib/cluster';
import { send, type Row } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, webDeployment } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun, type Run, type TraceEntry } from '../lib/trace';

/** このページが demo に作るのは Deployment dep-demo だけ (ReplicaSet と Pod はコントローラが作る) */
const NAME = 'dep-demo';
const REV = 'deployment.kubernetes.io/revision';
const RESTARTED = 'kubectl.kubernetes.io/restartedAt';

function fm(): Row[] {
  return [{ key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される「誰が書いたか」の名前', 'The “who wrote this” name recorded in managedFields') }];
}

/** Pod テンプレートだけを変える Strategic Merge Patch (containers は name でマージされる) */
function argsPatch(ver: number) {
  return { spec: { template: { spec: { containers: [{ name: 'whoami', args: ['--port=8080', `--name=v${ver}`] }] } } } };
}

type Patch = { path: string; ct: string; body: unknown };
type Preset = { id: string; ok: boolean; newRs?: boolean; title: Text; explain: Text; patch: (ver: number) => Patch };

const dep = (sub?: string) => kpath(RES.deployments, NAME, sub);

/** 選択肢ボタン用 (Step 1 は PATCH を持たない) */
type Choice = Pick<Preset, 'id' | 'ok' | 'title' | 'explain'>;

/** Step 1 */
const CREATE: Choice[] = [
  {
    id: 'create',
    ok: true,
    title: { ja: 'dep-demo を作る (3 レプリカ)', en: 'Create dep-demo (3 replicas)' },
    explain: {
      ja: '201。返る status は {}、strategy は RollingUpdate 25%/25%、progressDeadlineSeconds 600 が既定値で入る。約 1 秒で 3/3 ready (イメージがノードにあるとき)。ReplicaSet dep-demo-<hash> が 1 つでき、revision 注釈は 1',
      en: '201. The returned status is {}, and defaults fill in strategy RollingUpdate 25%/25% and progressDeadlineSeconds 600. About 1 s later 3/3 are ready (when the image is on the node). One ReplicaSet dep-demo-<hash> appears with revision annotation 1',
    },
  },
  {
    id: 'again',
    ok: false,
    title: { ja: '同じ名前でもう一度', en: 'Same name again' },
    explain: { ja: '409 AlreadyExists "deployments.apps \\"dep-demo\\" already exists"', en: '409 AlreadyExists "deployments.apps \\"dep-demo\\" already exists"' },
  },
];

/** Step 3: どの変更で ReplicaSet が増えるか */
const EDITS: Preset[] = [
  {
    id: 'scale',
    ok: true,
    newRs: false,
    title: { ja: 'replicas を 5 に (scale)', en: 'replicas to 5 (scale)' },
    explain: {
      ja: '200 で Scale {spec.replicas 5, status.replicas 3 (まだ古い)} が返る。ReplicaSet は増えず、今の ReplicaSet が 3→5 になる。注釈は desired-replicas 5 / max-replicas 7 (5 + maxSurge 25% の切り上げ 2)。増えた Pod が Ready になるまでの約 1 秒、Available が False MinimumReplicasUnavailable になった (実測)',
      en: '200 with Scale {spec.replicas 5, status.replicas 3 (still old)}. No new ReplicaSet: the current one goes 3→5. Annotations become desired-replicas 5 / max-replicas 7 (5 + maxSurge 25% rounded up = 2). For about 1 s, until the new Pods were Ready, Available was False MinimumReplicasUnavailable (measured)',
    },
    patch: () => ({ path: dep('scale'), ct: CT.merge, body: { spec: { replicas: 5 } } }),
  },
  {
    id: 'scale3',
    ok: true,
    newRs: false,
    title: { ja: 'replicas を 3 に戻す', en: 'replicas back to 3' },
    explain: {
      ja: '200。同じ ReplicaSet が 5→3 (Event "Scaled down replica set dep-demo-… from 5 to 3")、replicaset-controller が SuccessfulDelete で Pod を 2 つ消す。generation は 1 増える',
      en: '200. The same ReplicaSet goes 5→3 (Event "Scaled down replica set dep-demo-… from 5 to 3") and replicaset-controller deletes 2 Pods (SuccessfulDelete). generation goes up by 1',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { replicas: 3 } } }),
  },
  {
    id: 'meta',
    ok: true,
    newRs: false,
    title: { ja: 'Deployment 自身にラベル', en: 'Label the Deployment itself' },
    explain: {
      ja: '200。metadata は spec ではないので generation も変わらず、ReplicaSet も Pod もそのまま',
      en: '200. metadata is not spec, so generation stays the same and the ReplicaSets and Pods are untouched',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { metadata: { labels: { team: 'blue' } } } }),
  },
  {
    id: 'args',
    ok: true,
    newRs: true,
    title: { ja: 'テンプレートの args を変える', en: 'Change the template args' },
    explain: {
      ja: '200 (返ってくる Deployment の revision 注釈はまだ古い)。pod-template-hash が変わり、新しい ReplicaSet (revision +1) ができて Pod が入れ替わる。古い ReplicaSet は replicas 0 で残る。Progressing の reason は NewReplicaSetCreated → ReplicaSetUpdated → NewReplicaSetAvailable と進む',
      en: '200 (the returned Deployment still has the old revision annotation). The pod-template-hash changes, a new ReplicaSet (revision +1) appears and the Pods are swapped. The old ReplicaSet stays with replicas 0. Progressing’s reason goes NewReplicaSetCreated → ReplicaSetUpdated → NewReplicaSetAvailable',
    },
    patch: (ver) => ({ path: dep(), ct: CT.strategic, body: argsPatch(ver) }),
  },
  {
    id: 'tlabel',
    ok: true,
    newRs: true,
    title: { ja: 'テンプレートにラベルを足すだけ', en: 'Only add a template label' },
    explain: {
      ja: '200。コンテナは同じでも、テンプレートのどこかが変われば新しい ReplicaSet になる (ラベル tier=web だけで revision +1 になった)',
      en: '200. Even with the same containers, any change in the template means a new ReplicaSet (just the label tier=web gave revision +1)',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { template: { metadata: { labels: { tier: 'web' } } } } } }),
  },
];

/** Step 6: revisionHistoryLimit */
const HISTORY: Preset[] = [
  {
    id: 'two',
    ok: true,
    title: { ja: '2 にする', en: 'Set to 2' },
    explain: {
      ja: '200。1 秒以内に古い revision の ReplicaSet から消され、「今の 1 つ + 古い 2 つ」だけ残る (6 つあったとき revision 1・2・3 が消えた)。消したことは Event にならない。revision の番号は使い回されない',
      en: '200. Within 1 s the ReplicaSets of the oldest revisions are deleted, leaving “the current one + 2 old ones” (with 6, revisions 1, 2, 3 were deleted). The pruning produces no Event. Revision numbers are never reused',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { revisionHistoryLimit: 2 } } }),
  },
  {
    id: 'zero',
    ok: true,
    title: { ja: '0 にする', en: 'Set to 0' },
    explain: {
      ja: '200。今の ReplicaSet だけが残る。戻り先がなくなるので kubectl rollout undo は "error: no rollout history found for deployment \"dep-demo\""',
      en: '200. Only the current ReplicaSet remains. There is nothing to go back to, so kubectl rollout undo says "error: no rollout history found for deployment \"dep-demo\""',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { revisionHistoryLimit: 0 } } }),
  },
  {
    id: 'neg',
    ok: false,
    title: { ja: '-1 にする', en: 'Set to -1' },
    explain: {
      ja: '422 Invalid "spec.revisionHistoryLimit: Invalid value: -1: must be greater than or equal to 0"',
      en: '422 Invalid "spec.revisionHistoryLimit: Invalid value: -1: must be greater than or equal to 0"',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { revisionHistoryLimit: -1 } } }),
  },
];

/** Step 7: strategy */
const STRATEGY: Preset[] = [
  {
    id: 'bad',
    ok: false,
    title: { ja: 'type だけ Recreate に', en: 'Only type: Recreate' },
    explain: {
      ja: '422 Invalid "spec.strategy.rollingUpdate: Forbidden: may not be specified when strategy `type` is \'Recreate\'"。既定値で入っている rollingUpdate (25%/25%) が merge-patch では残るため',
      en: '422 Invalid "spec.strategy.rollingUpdate: Forbidden: may not be specified when strategy `type` is \'Recreate\'". With a merge-patch the defaulted rollingUpdate (25%/25%) stays behind',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { strategy: { type: 'Recreate' } } } }),
  },
  {
    id: 'recreate',
    ok: true,
    title: { ja: 'Recreate (rollingUpdate: null)', en: 'Recreate (rollingUpdate: null)' },
    explain: {
      ja: '200、strategy は {type: Recreate} になる。テンプレートは変わらないので ReplicaSet は増えない。今の ReplicaSet の max-replicas 注釈は replicas と同じ 3 になる (surge しない)',
      en: '200, strategy becomes {type: Recreate}. The template is unchanged, so no new ReplicaSet. The current ReplicaSet’s max-replicas annotation becomes 3, equal to replicas (no surge)',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { strategy: { type: 'Recreate', rollingUpdate: null } } } }),
  },
  {
    id: 'rolling',
    ok: true,
    title: { ja: 'RollingUpdate に戻す', en: 'Back to RollingUpdate' },
    explain: {
      ja: '200、strategy は RollingUpdate maxUnavailable 25% / maxSurge 25% に戻る。generation は 1 増えるが ReplicaSet は増えない',
      en: '200, strategy goes back to RollingUpdate maxUnavailable 25% / maxSurge 25%. generation goes up by 1 but no new ReplicaSet',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } } } } }),
  },
];

const rev = (o: K8sObject) => Number(o.metadata.annotations?.[REV] ?? 0);
const restartedAt = (o: K8sObject) => (o.spec?.template as { metadata?: { annotations?: Record<string, string> } } | undefined)?.metadata?.annotations?.[RESTARTED];

function useDemo() {
  const cluster = useCluster();
  const d = getObject(cluster, 'Deployment', NAME);
  const rs = listOf(cluster, 'ReplicaSet')
    .filter((r) => ownerOf(r)?.kind === 'Deployment' && ownerOf(r)?.name === NAME)
    .sort((a, b) => rev(b) - rev(a));
  return { d, rs };
}

/** ライブ: Deployment の数と conditions */
function DeploymentStatus() {
  const { d } = useDemo();
  if (!d) return <p className="text-xs text-slate-500">{t('Deployment dep-demo はまだありません (Step 1 で作る)。', 'There is no Deployment dep-demo yet (create it in Step 1).')}</p>;
  const st = d.status ?? {};
  const strategy = d.spec?.strategy as { type?: string; rollingUpdate?: { maxSurge?: string | number; maxUnavailable?: string | number } } | undefined;
  const num = (v: unknown) => (typeof v === 'number' ? v : 0);
  return (
    <div className="space-y-2 text-xs">
      <div className="flex flex-wrap gap-1.5">
        <Badge color="indigo">revision {d.metadata.annotations?.[REV] ?? '—'}</Badge>
        <Badge>spec.replicas {d.spec?.replicas ?? '—'}</Badge>
        <Badge color={d.spec?.paused === true ? 'amber' : 'slate'}>paused {String(d.spec?.paused === true)}</Badge>
        <Badge color={strategy?.type === 'Recreate' ? 'violet' : 'slate'}>
          strategy {strategy?.type ?? '—'}
          {strategy?.rollingUpdate ? ` (surge ${strategy.rollingUpdate.maxSurge} / unavailable ${strategy.rollingUpdate.maxUnavailable})` : ''}
        </Badge>
        <Badge>revisionHistoryLimit {String(d.spec?.revisionHistoryLimit ?? '—')}</Badge>
        <Badge color={d.metadata.generation === st.observedGeneration ? 'green' : 'amber'}>
          generation {d.metadata.generation ?? '—'} / observedGeneration {st.observedGeneration ?? '—'}
        </Badge>
      </div>
      <div className="font-mono text-slate-700">
        replicas {num(st.replicas)} · updated {num(st.updatedReplicas)} · ready {num(st.readyReplicas)} · available {num(st.availableReplicas)} · unavailable {num(st.unavailableReplicas)} · terminating {num(st.terminatingReplicas)}
      </div>
      <table className="w-full">
        <tbody>
          {(st.conditions ?? []).map((c) => (
            <tr key={c.type} className="border-b border-slate-100 align-top">
              <td className="w-24 py-1 pr-2 font-semibold">{c.type}</td>
              <td className="w-16 py-1 pr-2">
                <Badge color={c.status === 'True' ? 'green' : c.status === 'False' ? 'red' : 'amber'}>{c.status}</Badge>
              </td>
              <td className="w-48 py-1 pr-2 font-mono">{c.reason}</td>
              <td className="py-1 break-all text-slate-600">{c.message}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** ライブ: dep-demo の ReplicaSet 一覧 (revision の新しい順)。since 以降にできたものに印 */
function ReplicaSetList({ since }: { since?: number }) {
  const { rs } = useDemo();
  const from = since === undefined ? undefined : Math.floor(since / 1000) * 1000;
  if (rs.length === 0) return <p className="text-xs text-slate-500">{t('ReplicaSet はまだありません。', 'No ReplicaSets yet.')}</p>;
  return (
    <table className="w-full text-xs">
      <thead>
        <tr className="border-b border-slate-200 text-left text-slate-500">
          <th className="py-1 pr-2">ReplicaSet</th>
          <th className="py-1 pr-2">pod-template-hash</th>
          <th className="py-1 pr-2">revision</th>
          <th className="py-1 pr-2">desired / max</th>
          <th className="py-1 pr-2">replicas (ready)</th>
          <th className="py-1">restartedAt</th>
        </tr>
      </thead>
      <tbody className="font-mono">
        {rs.map((r) => {
          const a = r.metadata.annotations ?? {};
          const fresh = from !== undefined && Date.parse(r.metadata.creationTimestamp ?? '') >= from;
          return (
            <tr key={r.metadata.name} className={`border-b border-slate-100 ${(r.spec?.replicas ?? 0) > 0 ? '' : 'text-slate-400'}`}>
              <td className="py-1 pr-2">
                {r.metadata.name} {fresh && <Badge color="green">{t('送信後に作成', 'new since send')}</Badge>}
              </td>
              <td className="py-1 pr-2">{r.metadata.labels?.['pod-template-hash']}</td>
              <td className="py-1 pr-2">{a[REV]}</td>
              <td className="py-1 pr-2">
                {a['deployment.kubernetes.io/desired-replicas']} / {a['deployment.kubernetes.io/max-replicas']}
              </td>
              <td className="py-1 pr-2">
                {r.spec?.replicas ?? 0} ({r.status?.readyReplicas ?? 0})
              </td>
              <td className="py-1 break-all">{restartedAt(r) ?? '—'}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Watch({ run, title }: { run: { last: Run | null; entries: TraceEntry[] }; title: string }) {
  if (!run.last) return null;
  return (
    <>
      <Section title={t('ReplicaSet (ライブ)', 'ReplicaSets (live)')}>
        <Card>
          <ReplicaSetList since={run.last.since} />
        </Card>
      </Section>
      {run.entries.length > 0 && (
        <Section title={title}>
          <SequenceDiagram entries={run.entries} />
        </Section>
      )}
      <ChangeFeed since={run.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />
    </>
  );
}

function Presets({ list, value, onChange }: { list: Choice[]; value: string; onChange: (id: string) => void }) {
  return (
    <div className="flex flex-wrap gap-2">
      {list.map((p) => (
        <Button key={p.id} small variant={p.id === value ? 'primary' : 'secondary'} onClick={() => onChange(p.id)}>
          {p.ok ? '✅' : '❌'} {tr(p.title)}
        </Button>
      ))}
    </div>
  );
}

export function Deployments() {
  const { d } = useDemo();
  const create = useRun();
  const look = useRun();
  const edit = useRun();
  const restart = useRun();
  const pause = useRun();
  const hist = useRun();
  const strat = useRun();
  const [createId, setCreateId] = useState('create');
  const [editId, setEditId] = useState('scale');
  const [histId, setHistId] = useState('two');
  const [stratId, setStratId] = useState('bad');
  const [ver, setVer] = useState(2);
  const [stamp, setStamp] = useState(() => new Date().toISOString().replace(/\.\d+Z$/, 'Z'));
  const [sentOk, setSentOk] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [cleanupMsg, setCleanupMsg] = useState<string | null>(null);

  const createP = CREATE.find((p) => p.id === createId) ?? CREATE[0];
  const editP = EDITS.find((p) => p.id === editId) ?? EDITS[0];
  const histP = HISTORY.find((p) => p.id === histId) ?? HISTORY[0];
  const stratP = STRATEGY.find((p) => p.id === stratId) ?? STRATEGY[0];

  const patchSpec = (label: string, p: Patch) => kubeSpec({ label, method: 'PATCH', path: p.path, contentType: p.ct, params: fm(), body: p.body });
  const presetSpec = (p: Preset) => patchSpec(tr(p.title), p.patch(ver));
  const argsSpec = () => patchSpec(t(`テンプレートの args を --name=v${ver} に`, `Template args to --name=v${ver}`), { path: dep(), ct: CT.strategic, body: argsPatch(ver) });
  const done = (key: string, ok: boolean, run: { finish: (e: TraceEntry) => void }, bumpVer = false) => (e: TraceEntry) => {
    setSentOk((s) => ({ ...s, [key]: ok }));
    if (bumpVer && (e.response?.status ?? 0) < 300) setVer((v) => v + 1);
    run.finish(e);
  };

  const cleanup = async () => {
    setBusy(true);
    setCleanupMsg(null);
    try {
      const e = await send(kubeSpec({ label: t('Deployment dep-demo を削除', 'Delete Deployment dep-demo'), method: 'DELETE', path: dep() }));
      setCleanupMsg(`${e.response?.status ?? e.error ?? ''}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title={t('Deployment', 'Deployment')}
      lead={t(
        <>
          <p>
            Deployment は「この Pod テンプレートの Pod を N 個」という宣言です。{tr(KIND_INFO.Deployment.what)}。Pod を直接は作らず、テンプレートの版ごとに <strong>ReplicaSet</strong> を 1 つ作り、ReplicaSet が Pod の数を保ちます。
          </p>
          <p>
            このページでは本物の Deployment <code>dep-demo</code> を使って、ReplicaSet の名前と注釈の意味、どの変更で ReplicaSet が増えるのか、restart・pause・履歴の上限・Recreate 戦略が実際に何をするのかを確かめます。
          </p>
        </>,
        <>
          <p>
            A Deployment declares “N Pods of this Pod template”. {tr(KIND_INFO.Deployment.what)}. It never creates Pods itself: it creates one <strong>ReplicaSet</strong> per template version, and the ReplicaSet keeps
            the Pod count.
          </p>
          <p>
            With a real Deployment <code>dep-demo</code>, this page checks what the ReplicaSet names and annotations mean, which edits create a new ReplicaSet, and what restart, pause, the history limit and the Recreate
            strategy actually do.
          </p>
        </>,
      )}
    >
      <Callout kind="info">
        {t(
          <>
            作成直後に Event がどう連鎖するかは <Link to="/basics/control-loop">宣言と制御ループ</Link>、maxSurge / maxUnavailable・壊れたイメージ・ロールバックは <Link to="/workloads/rollout">ローリングアップデート</Link> にあります。ここではそれ以外の Deployment
            の基本を扱います。
          </>,
          <>
            The Event chain right after creation is on <Link to="/basics/control-loop">Desired state and control loops</Link>; maxSurge / maxUnavailable, a broken image and rollback are on{' '}
            <Link to="/workloads/rollout">Rolling updates</Link>. This page covers the other Deployment basics.
          </>,
        )}
      </Callout>

      <Section title={t('Deployment dep-demo (ライブ)', 'Deployment dep-demo (live)')}>
        <Card>
          <DeploymentStatus />
        </Card>
      </Section>

      <Step n={1} title={t('dep-demo を作る (POST)', 'Create dep-demo (POST)')} done={!!d}>
        <Presets list={CREATE} value={createId} onChange={setCreateId} />
        <Expectation ok={createP.ok}>{tr(createP.explain)}</Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('Deployment dep-demo を作成', 'Create Deployment dep-demo'),
            method: 'POST',
            path: kpath(RES.deployments),
            params: fm(),
            body: webDeployment({ name: NAME, podLabels: { app: NAME }, version: 'v1', podSpec: { terminationGracePeriodSeconds: 1 }, spec: { revisionHistoryLimit: 10 } }),
          })}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={done('create', createId === 'create', create)}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={sentOk.create ?? true} />}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === NAME} title={t('app=dep-demo の Pod (ライブ)', 'Pods with app=dep-demo (live)')} />
      </Step>

      <Step n={2} title={t('つながりと注釈を読む (GET)', 'Read the links and annotations (GET)')} done={!!look.last}>
        <p className="text-sm text-slate-600">
          {t(
            'Deployment → ReplicaSet → Pod は ownerReferences とラベルでつながっている。deployment-controller はテンプレートのハッシュ (pod-template-hash) を ReplicaSet の名前・セレクタ・Pod のラベルに入れるので、版の違う Pod を取り違えない。',
            'Deployment → ReplicaSet → Pod are linked by ownerReferences and labels. deployment-controller puts the template hash (pod-template-hash) into the ReplicaSet name, its selector and the Pod labels, so Pods of different versions are never mixed up.',
          )}
        </p>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-64 py-1 pr-2">{t('フィールド', 'Field')}</th>
                <th className="py-1 pr-2">{t('意味 (実測値)', 'Meaning (measured)')}</th>
                <th className="w-40 py-1">{t('書くのは', 'Written by')}</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['Deployment spec.replicas / selector / template', { ja: '宣言そのもの。selector は作成後に変えられない', en: 'The declaration itself. The selector is immutable after creation' }, { ja: 'あなた', en: 'you' }],
                  ['Deployment spec.strategy / revisionHistoryLimit / paused', { ja: '入れ替え方・残す古い ReplicaSet の数・一時停止 (Step 5〜7)', en: 'How to swap, how many old ReplicaSets to keep, pause (Steps 5–7)' }, { ja: 'あなた (既定値は API サーバー)', en: 'you (defaults: API server)' }],
                  ['Deployment metadata.generation', { ja: 'spec が変わるたびに +1 (metadata だけの変更では増えない)', en: '+1 on every spec change (not on metadata-only changes)' }, 'kube-apiserver'],
                  ['Deployment status.observedGeneration', { ja: 'コントローラが処理し終えた generation', en: 'The generation the controller has processed' }, 'deployment-controller'],
                  [`Deployment annotations ${REV}`, { ja: '今のテンプレートの版の番号', en: 'Revision number of the current template' }, 'deployment-controller'],
                  ['ReplicaSet metadata.name', { ja: 'dep-demo-<pod-template-hash> (例 dep-demo-557bc9759d)', en: 'dep-demo-<pod-template-hash> (e.g. dep-demo-557bc9759d)' }, 'deployment-controller'],
                  ['ReplicaSet spec.selector / template labels', { ja: 'app=dep-demo に pod-template-hash=557bc9759d が足される', en: 'app=dep-demo plus pod-template-hash=557bc9759d' }, 'deployment-controller'],
                  ['ReplicaSet annotations revision', { ja: 'この ReplicaSet のテンプレートの版 (1, 2, …)', en: 'The revision of this ReplicaSet’s template (1, 2, …)' }, 'deployment-controller'],
                  ['ReplicaSet annotations desired-replicas / max-replicas', { ja: '書いた時点の Deployment の replicas と replicas + maxSurge (3 → 3 / 4、5 → 5 / 7)。古い ReplicaSet は古い値のまま', en: 'The Deployment’s replicas and replicas + maxSurge when written (3 → 3 / 4, 5 → 5 / 7). Old ReplicaSets keep old values' }, 'deployment-controller'],
                  ['ReplicaSet / Pod ownerReferences', { ja: 'controller: true, blockOwnerDeletion: true で持ち主を指す', en: 'Point at the owner with controller: true, blockOwnerDeletion: true' }, { ja: 'deployment- / replicaset-controller', en: 'deployment- / replicaset-controller' }],
                  ['Pod metadata.generateName', { ja: 'dep-demo-557bc9759d- (後ろにランダムな 5 文字)', en: 'dep-demo-557bc9759d- (plus 5 random characters)' }, 'replicaset-controller'],
                ] as Array<[string, Text, Text | string]>
              ).map(([field, meaning, who]) => (
                <tr key={field} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2 font-mono">{field}</td>
                  <td className="py-1 pr-2">{tr(meaning)}</td>
                  <td className="py-1">{typeof who === 'string' ? who : tr(who)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <Expectation ok>{t('200 ReplicaSetList。metadata.annotations・spec.selector・ownerReferences を上の表と見比べる', '200 ReplicaSetList. Compare metadata.annotations, spec.selector and ownerReferences with the table above')}</Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('dep-demo の ReplicaSet を取得', 'Get the ReplicaSets of dep-demo'),
            path: kpath(RES.replicasets),
            params: [{ key: 'labelSelector', value: `app=${NAME}`, hint: t('Deployment のセレクタと同じラベルで絞る', 'Filter by the same label as the Deployment selector') }],
          })}
          runId={look.runId}
          sendLabel={t('取得 (GET)', 'Get (GET)')}
          onResponse={look.finish}
        />
      </Step>

      <Step n={3} title={t('どの変更で ReplicaSet が増えるか', 'Which edits create a ReplicaSet')} done={!!edit.last}>
        <Presets list={EDITS} value={editId} onChange={setEditId} />
        <Expectation ok={editP.ok}>
          <Badge color={editP.newRs ? 'green' : 'slate'}>{editP.newRs ? t('新しい ReplicaSet ができる', 'new ReplicaSet') : t('ReplicaSet は増えない', 'no new ReplicaSet')}</Badge> {tr(editP.explain)}
        </Expectation>
        <HttpExchange spec={presetSpec(editP)} runId={edit.runId} disabled={!d} sendLabel={t('PATCH', 'PATCH')} onResponse={done('edit', editP.ok, edit, editP.id === 'args')} />
        {edit.last && <ResultSummary entry={edit.last.entry} expectOk={sentOk.edit ?? true} />}
        <Watch run={edit} title={t('この変更のシーケンス図', 'Sequence diagram of this edit')} />
      </Step>

      <Step n={4} title={t('kubectl rollout restart の正体', 'What kubectl rollout restart really is')} done={!!restart.last}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              <code>kubectl rollout restart deploy/dep-demo -v=8</code> を見ると、送っているのは GET のあと <code>PATCH …/deployments/dep-demo?fieldManager=kubectl-rollout</code> (Content-Type{' '}
              <code>application/strategic-merge-patch+json</code>) で、テンプレートに注釈 <code>{RESTARTED}</code> (その時刻) を書くだけです。「再起動」という命令はなく、テンプレートが変わるから新しい ReplicaSet ができて Pod が入れ替わります。
            </>,
            <>
              With <code>kubectl rollout restart deploy/dep-demo -v=8</code> you see a GET and then <code>PATCH …/deployments/dep-demo?fieldManager=kubectl-rollout</code> (Content-Type{' '}
              <code>application/strategic-merge-patch+json</code>) that only writes the annotation <code>{RESTARTED}</code> (the current time) into the template. There is no “restart” command: the template changes, so a new ReplicaSet appears and the Pods are replaced.
            </>,
          )}
        </p>
        <Expectation ok>
          {t(
            '200。新しい ReplicaSet (revision +1) ができ、そのテンプレートに restartedAt が入る。同じ値のままもう一度送ると、テンプレートが同じなので generation も変わらず ReplicaSet も増えない',
            '200. A new ReplicaSet (revision +1) appears with restartedAt in its template. Send again with the same value: the template is identical, so neither generation nor the ReplicaSets change',
          )}
        </Expectation>
        <div className="flex items-center gap-2 text-xs">
          <code>{stamp}</code>
          <Button small variant="secondary" onClick={() => setStamp(new Date().toISOString().replace(/\.\d+Z$/, 'Z'))}>
            {t('今の時刻にする', 'Use the current time')}
          </Button>
        </div>
        <HttpExchange
          spec={patchSpec(t('dep-demo を restart (restartedAt)', 'Restart dep-demo (restartedAt)'), { path: dep(), ct: CT.strategic, body: { spec: { template: { metadata: { annotations: { [RESTARTED]: stamp } } } } } })}
          runId={restart.runId}
          disabled={!d}
          sendLabel={t('PATCH', 'PATCH')}
          onResponse={restart.finish}
        />
        {restart.last && <ResultSummary entry={restart.last.entry} expectOk />}
        <Watch run={restart} title={t('restart のシーケンス図', 'Sequence diagram of the restart')} />
      </Step>

      <Step n={5} title={t('pause / resume', 'pause / resume')} done={!!pause.last && d?.spec?.paused !== true}>
        <p className="text-sm text-slate-600">
          {t(
            'spec.paused が true の間、deployment-controller はテンプレートの変更を ReplicaSet にしない (replicas の変更は反映する)。いくつかの変更をまとめて 1 回のロールアウトにしたいときに使う。kubectl rollout pause / resume が送るボディは {"spec":{"paused":true}} / {"spec":{"paused":null}}。',
            'While spec.paused is true, deployment-controller does not turn template changes into a ReplicaSet (replica changes still apply). Use it to bundle several edits into one rollout. kubectl rollout pause / resume send {"spec":{"paused":true}} / {"spec":{"paused":null}}.',
          )}
        </p>
        <Expectation ok>
          {t(
            <>
              ⓐ 200、すぐに Progressing が <code>Unknown DeploymentPaused "Deployment is paused"</code> (Available は True のまま、Event なし)。ⓑ 200、generation は増えるが ReplicaSet は増えず、status.updatedReplicas が消える (0)。ⓒ 200、Progressing が{' '}
              <code>Unknown DeploymentResumed "Deployment is resumed"</code> になり、1 秒以内に新しい ReplicaSet が 1 つだけできる (止めている間の変更がまとめて出る)
            </>,
            <>
              ⓐ 200, and Progressing becomes <code>Unknown DeploymentPaused "Deployment is paused"</code> at once (Available stays True, no Event). ⓑ 200, generation goes up but no new ReplicaSet, and status.updatedReplicas
              disappears (0). ⓒ 200, Progressing becomes <code>Unknown DeploymentResumed "Deployment is resumed"</code> and within 1 s exactly one new ReplicaSet appears (all paused edits roll out together)
            </>,
          )}
        </Expectation>
        <div className="space-y-3">
          <div>
            <div className="mb-1 text-xs font-semibold">ⓐ pause</div>
            <HttpExchange spec={patchSpec(t('dep-demo を pause', 'Pause dep-demo'), { path: dep(), ct: CT.merge, body: { spec: { paused: true } } })} runId={pause.runId} disabled={!d} sendLabel="pause" onResponse={pause.finish} />
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold">{t('ⓑ 止めたままテンプレートを変える', 'ⓑ Change the template while paused')}</div>
            <HttpExchange spec={argsSpec()} runId={pause.runId} disabled={!d} sendLabel={t('PATCH', 'PATCH')} onResponse={done('pause', true, pause, true)} />
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold">ⓒ resume</div>
            <HttpExchange spec={patchSpec(t('dep-demo を resume', 'Resume dep-demo'), { path: dep(), ct: CT.merge, body: { spec: { paused: null } } })} runId={pause.runId} disabled={!d} sendLabel="resume" onResponse={pause.finish} />
          </div>
        </div>
        {pause.last && <ResultSummary entry={pause.last.entry} expectOk />}
        <p className="text-xs text-slate-500">
          {t(
            'pause 中に kubectl rollout restart すると PATCH を送る前に kubectl 自身が断る: error: deployments.apps "dep-demo" can\'t restart paused deployment (run rollout resume first)',
            'kubectl rollout restart on a paused Deployment is refused by kubectl itself before any PATCH: error: deployments.apps "dep-demo" can\'t restart paused deployment (run rollout resume first)',
          )}
        </p>
        <Watch run={pause} title={t('pause / resume のシーケンス図', 'Sequence diagram of pause / resume')} />
      </Step>

      <Step n={6} title={t('古い ReplicaSet を何個残すか (revisionHistoryLimit)', 'How many old ReplicaSets to keep (revisionHistoryLimit)')} done={!!hist.last}>
        <p className="text-sm text-slate-600">
          {t(
            '古い ReplicaSet (replicas 0) はロールバック先として残る。dep-demo は 10 で作っている。上の Step を何回か試して ReplicaSet を増やしてから小さくすると、消えるのがよく見える。',
            'Old ReplicaSets (replicas 0) are kept as rollback targets. dep-demo is created with 10. Run the steps above a few times to pile up ReplicaSets, then lower it to watch them go.',
          )}
        </p>
        <Presets list={HISTORY} value={histId} onChange={setHistId} />
        <Expectation ok={histP.ok}>{tr(histP.explain)}</Expectation>
        <HttpExchange spec={presetSpec(histP)} runId={hist.runId} disabled={!d} sendLabel={t('PATCH', 'PATCH')} onResponse={done('hist', histP.ok, hist)} />
        {hist.last && <ResultSummary entry={hist.last.entry} expectOk={sentOk.hist ?? true} />}
        <Watch run={hist} title={t('このリクエストのシーケンス図', 'Sequence diagram of this request')} />
      </Step>

      <Step n={7} title={t('strategy: RollingUpdate と Recreate', 'strategy: RollingUpdate vs Recreate')} done={!!strat.last}>
        <Presets list={STRATEGY} value={stratId} onChange={setStratId} />
        <Expectation ok={stratP.ok}>{tr(stratP.explain)}</Expectation>
        <HttpExchange spec={presetSpec(stratP)} runId={strat.runId} disabled={!d} sendLabel={t('PATCH', 'PATCH')} onResponse={done('strat', stratP.ok, strat)} />
        {strat.last && <ResultSummary entry={strat.last.entry} expectOk={sentOk.strat ?? true} />}
        <p className="text-sm text-slate-600">{t('戦略を選んだら、テンプレートを変えて入れ替え方の違いを見る:', 'After choosing a strategy, change the template and compare how the Pods are swapped:')}</p>
        <HttpExchange spec={argsSpec()} runId={strat.runId} disabled={!d} sendLabel={t('PATCH', 'PATCH')} onResponse={done('strat', true, strat, true)} />
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-32 py-1 pr-2" />
                <th className="py-1 pr-2">RollingUpdate (25% / 25%)</th>
                <th className="py-1">Recreate</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1 pr-2 font-semibold">{t('順番', 'Order')}</td>
                <td className="py-1 pr-2">{t('新 0→1、旧 3→2、新 1→2、旧 2→1、新 2→3、旧 1→0 と交互 (約 2 秒)', 'Alternating: new 0→1, old 3→2, new 1→2, old 2→1, new 2→3, old 1→0 (about 2 s)')}</td>
                <td className="py-1">
                  {t(
                    '旧 ReplicaSet を 0 に → 旧 Pod 3 つが同時に deletionTimestamp 付き・phase Failed → 旧 ReplicaSet の status.replicas が 0 になってから新 ReplicaSet ができ、新 Pod 3 つ (約 1 秒で Ready)',
                    'Old ReplicaSet to 0 → all 3 old Pods get deletionTimestamp at once and go phase Failed → only after the old ReplicaSet’s status.replicas is 0 is the new ReplicaSet created with 3 new Pods (Ready in about 1 s)',
                  )}
                </td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1 pr-2 font-semibold">status.replicas</td>
                <td className="py-1 pr-2">{t('3 と 4 を行き来 (surge 1)', 'Moves between 3 and 4 (surge 1)')}</td>
                <td className="py-1">{t('0 まで落ちる (Pod が 1 つもない時間がある)', 'Drops to 0 (there is a moment with no Pods)')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1 pr-2 font-semibold">Available</td>
                <td className="py-1 pr-2">{t('True のまま', 'Stays True')}</td>
                <td className="py-1">{t('約 1 秒 False MinimumReplicasUnavailable', 'False MinimumReplicasUnavailable for about 1 s')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
        <ClusterBoard filter={(p) => p.metadata.labels?.app === NAME} title={t('app=dep-demo の Pod (ライブ)', 'Pods with app=dep-demo (live)')} />
        <Watch run={strat} title={t('このリクエストのシーケンス図', 'Sequence diagram of this request')} />
      </Step>

      <Section title={t('status の conditions と数', 'status conditions and counts')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-48 py-1 pr-2">condition</th>
                <th className="w-56 py-1 pr-2">reason</th>
                <th className="py-1">{t('いつ (実測した message)', 'When (measured message)')}</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['Available True', 'MinimumReplicasAvailable', { ja: 'available な Pod が replicas − maxUnavailable 以上。"Deployment has minimum availability."', en: 'Available Pods ≥ replicas − maxUnavailable. "Deployment has minimum availability."' }],
                  ['Available False', 'MinimumReplicasUnavailable', { ja: 'それを下回った (3→5 の scale 直後、Recreate 中)。"Deployment does not have minimum availability."', en: 'Below that (right after scaling 3→5, during Recreate). "Deployment does not have minimum availability."' }],
                  ['Progressing True', 'NewReplicaSetCreated', { ja: 'テンプレート変更の直後。"Created new replica set \\"dep-demo-…\\""', en: 'Right after a template change. "Created new replica set \\"dep-demo-…\\""' }],
                  ['Progressing True', 'ReplicaSetUpdated', { ja: '入れ替え中。"ReplicaSet \\"dep-demo-…\\" is progressing."', en: 'While swapping. "ReplicaSet \\"dep-demo-…\\" is progressing."' }],
                  ['Progressing True', 'NewReplicaSetAvailable', { ja: '入れ替え完了。"ReplicaSet \\"dep-demo-…\\" has successfully progressed."', en: 'Swap finished. "ReplicaSet \\"dep-demo-…\\" has successfully progressed."' }],
                  ['Progressing Unknown', 'DeploymentPaused / DeploymentResumed', { ja: '"Deployment is paused" / "Deployment is resumed"', en: '"Deployment is paused" / "Deployment is resumed"' }],
                  ['Progressing False', 'ProgressDeadlineExceeded', { ja: 'progressDeadlineSeconds を過ぎても終わらない (ローリングアップデートのページで試せる)', en: 'Not finished within progressDeadlineSeconds (try it on the Rolling updates page)' }],
                ] as Array<[string, string, Text]>
              ).map(([c, reason, when]) => (
                <tr key={c + reason} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2 font-mono">{c}</td>
                  <td className="py-1 pr-2 font-mono">{reason}</td>
                  <td className="py-1">{tr(when)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-slate-600">
            {t(
              '数: replicas (全 Pod) · updatedReplicas (今のテンプレートの Pod) · readyReplicas · availableReplicas · unavailableReplicas · terminatingReplicas (終了中)。0 のフィールドは省かれることがある (Recreate 中は replicas などが消えた)。',
              'Counts: replicas (all Pods) · updatedReplicas (Pods of the current template) · readyReplicas · availableReplicas · unavailableReplicas · terminatingReplicas (shutting down). Fields that are 0 may be omitted (during Recreate, replicas and others disappeared).',
            )}
          </p>
        </Card>
      </Section>

      <Callout kind="warn" title={t('Event が途中から出なくなる', 'Events stop showing up after a while')}>
        {t(
          '同じ Deployment で ScalingReplicaSet Event が数分のうちに約 25 件出ると、"(combined from similar events): Scaled down replica set …" にまとめられ (count 16)、そのあとは Event が記録されなくなった (実測)。ReplicaSet の replicas の変化は watch で全部見えるので、何度も試すときは「送ってから watch で見えた変化」を見る。',
          'After about 25 ScalingReplicaSet Events on the same Deployment within a few minutes, they were folded into "(combined from similar events): Scaled down replica set …" (count 16) and then no more Events were recorded (measured). Every ReplicaSet replicas change is still visible via watch, so when you repeat experiments, look at “Changes seen via watch since you sent”.',
        )}
      </Callout>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-72 py-1 pr-2">{t('エラー', 'Error')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['409 AlreadyExists', { ja: '同じ名前の Deployment がある。POST は作成だけ', en: 'A Deployment with that name exists. POST only creates' }, { ja: '変えるなら PATCH', en: 'PATCH to change it' }],
                  ['422 spec.strategy.rollingUpdate: Forbidden', { ja: 'Recreate なのに rollingUpdate が残っている', en: 'Recreate while rollingUpdate is still set' }, { ja: 'rollingUpdate: null を一緒に送る', en: 'Send rollingUpdate: null as well' }],
                  ['422 spec.revisionHistoryLimit: Invalid value: -1', { ja: '負の数は不可', en: 'Negative numbers are not allowed' }, { ja: '0 以上にする', en: 'Use 0 or more' }],
                  ["can't restart paused deployment (run rollout resume first)", { ja: 'kubectl が pause 中の restart を断った (API には送っていない)', en: 'kubectl refused to restart a paused Deployment (nothing sent to the API)' }, { ja: '先に kubectl rollout resume', en: 'kubectl rollout resume first' }],
                  ['is already paused / is not paused', { ja: 'kubectl rollout pause / resume を二重に実行した', en: 'kubectl rollout pause / resume run twice' }, { ja: 'spec.paused を確認する', en: 'Check spec.paused' }],
                  ['no rollout history found for deployment', { ja: 'revisionHistoryLimit 0 で古い ReplicaSet がない', en: 'revisionHistoryLimit 0 left no old ReplicaSets' }, { ja: '上限を 1 以上にする (消えた版は戻らない)', en: 'Set the limit to 1 or more (pruned revisions do not come back)' }],
                ] as Array<[string, Text, Text]>
              ).map(([err, cause, fix]) => (
                <tr key={err} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-2 font-mono">{err}</td>
                  <td className="py-1.5 pr-2">{tr(cause)}</td>
                  <td className="py-1.5">{tr(fix)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'Do the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo get deploy,rs,pods -l app=dep-demo --show-labels</code> — {t('pod-template-hash ラベルが見える', 'shows the pod-template-hash labels')}
          </li>
          <li>
            <code>kubectl -n demo scale deploy/dep-demo --replicas=5</code> — {t('PATCH …/deployments/dep-demo/scale', 'PATCH …/deployments/dep-demo/scale')}
          </li>
          <li>
            <code>kubectl -n demo rollout restart deploy/dep-demo</code> — {t('テンプレートに restartedAt を書く', 'writes restartedAt into the template')}
          </li>
          <li>
            <code>kubectl -n demo rollout pause / resume deploy/dep-demo</code> — {t('spec.paused を true / null に', 'sets spec.paused to true / null')}
          </li>
          <li>
            <code>kubectl -n demo rollout history deploy/dep-demo</code> — {t('残っている ReplicaSet の revision 一覧', 'revisions of the remaining ReplicaSets')}
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/basics/control-loop">{t('宣言と制御ループ', 'Desired state and control loops')}</Link> — {t('作成から Pod が動くまでの Event の連鎖', 'the Event chain from creation to running Pods')}
          </li>
          <li>
            <Link to="/workloads/rollout">{t('ローリングアップデート', 'Rolling updates')}</Link> — {t('maxSurge / maxUnavailable、壊れたイメージ、ロールバック', 'maxSurge / maxUnavailable, a broken image, rollback')}
          </li>
          <li>
            <Link to="/workloads/replicasets">ReplicaSet</Link> — {t('Deployment の下で Pod の数を保つもの', 'what keeps the Pod count under a Deployment')}
          </li>
          <li>
            <Link to="/labels/ownership">{t('所有と養子縁組', 'Ownership and adoption')}</Link> — {t('ownerReferences とラベルで Pod を数えるしくみ', 'how ownerReferences and labels decide which Pods count')}
          </li>
        </ul>
      </Callout>

      <Section title={t('後片付け', 'Clean up')}>
        <Card>
          <p className="mb-2 text-sm text-slate-600">
            {t(
              'Deployment dep-demo を削除する。ReplicaSet と Pod はガベージコレクタが消す (実測で 3 秒以内)。このページが作るのはこれだけ。',
              'Deletes Deployment dep-demo. The garbage collector removes its ReplicaSets and Pods (within 3 s, measured). This is the only thing the page creates.',
            )}
          </p>
          <div className="flex items-center gap-2">
            <Button variant="danger" small disabled={busy || !d} onClick={() => void cleanup()}>
              {t('dep-demo を削除', 'Delete dep-demo')}
            </Button>
            {cleanupMsg && <span className="text-xs text-slate-500">{cleanupMsg}</span>}
          </div>
        </Card>
      </Section>
    </Page>
  );
}
