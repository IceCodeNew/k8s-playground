import { useState, type ReactNode } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, FieldList, Note, Page, PresetPicker, Related, Section, Step } from '../components/ui';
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
  return [{ key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される「誰が書いたか」の名前', 'The “who wrote this” name recorded in managedFields', '记录在 managedFields 中的“写入方”名称') }];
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
    title: { ja: 'dep-demo を作る (3 レプリカ)', en: 'Create dep-demo (3 replicas)', 'zh-CN': '创建 dep-demo（3 个副本）' },
    explain: {
      ja: '201。返る status は {}、strategy は RollingUpdate 25%/25%、progressDeadlineSeconds 600 が既定値で入る。約 1 秒で 3/3 ready (イメージがノードにあるとき)。ReplicaSet dep-demo-<hash> が 1 つでき、revision 注釈は 1',
      en: '201. The returned status is {}, and defaults fill in strategy RollingUpdate 25%/25% and progressDeadlineSeconds 600. About 1 s later 3/3 are ready (when the image is on the node). One ReplicaSet dep-demo-<hash> appears with revision annotation 1',
      'zh-CN': '201。返回的 status 为 {}，默认值会填入 strategy RollingUpdate 25%/25% 和 progressDeadlineSeconds 600。约 1 秒后就绪 3/3（镜像已在节点上时）。出现一个 ReplicaSet dep-demo-<hash>，其 revision 注解为 1',
    },
  },
  {
    id: 'again',
    ok: false,
    title: { ja: '同じ名前でもう一度', en: 'Same name again', 'zh-CN': '再次使用相同名称' },
    explain: { ja: '409 AlreadyExists "deployments.apps \\"dep-demo\\" already exists"', en: '409 AlreadyExists "deployments.apps \\"dep-demo\\" already exists"', 'zh-CN': '409 AlreadyExists "deployments.apps \\"dep-demo\\" already exists"' },
  },
];

/** Step 3: どの変更で ReplicaSet が増えるか */
const EDITS: Preset[] = [
  {
    id: 'scale',
    ok: true,
    newRs: false,
    title: { ja: 'replicas を 5 に (scale)', en: 'replicas to 5 (scale)', 'zh-CN': '将 replicas 改为 5（scale）' },
    explain: {
      ja: '200。Scale {spec.replicas 5, status.replicas 3 (まだ古い)} が返る。ReplicaSet は増えず、今の ReplicaSet が 3→5 になる。注釈は desired-replicas 5 / max-replicas 7 (5 + maxSurge 25% の切り上げ 2)。増えた Pod が Ready になるまでの約 1 秒、Available が False MinimumReplicasUnavailable になった (実測)',
      en: '200. Returns Scale {spec.replicas 5, status.replicas 3 (still old)}. No new ReplicaSet: the current one goes 3→5. Annotations become desired-replicas 5 / max-replicas 7 (5 + maxSurge 25% rounded up = 2). For about 1 s, until the new Pods were Ready, Available was False MinimumReplicasUnavailable (measured)',
      'zh-CN': '200。返回 Scale {spec.replicas 5, status.replicas 3（仍为旧值）}。不会创建新 ReplicaSet，当前 ReplicaSet 从 3 变为 5。注解变为 desired-replicas 5 / max-replicas 7（5 + maxSurge 25% 向上取整为 2）。新 Pod 就绪前约 1 秒内，Available 为 False MinimumReplicasUnavailable（实测）',
    },
    patch: () => ({ path: dep('scale'), ct: CT.merge, body: { spec: { replicas: 5 } } }),
  },
  {
    id: 'scale3',
    ok: true,
    newRs: false,
    title: { ja: 'replicas を 3 に戻す', en: 'replicas back to 3', 'zh-CN': '将 replicas 改回 3' },
    explain: {
      ja: '200。同じ ReplicaSet が 5→3 (Event "Scaled down replica set dep-demo-… from 5 to 3")、replicaset-controller が SuccessfulDelete で Pod を 2 つ消す。generation は 1 増える',
      en: '200. The same ReplicaSet goes 5→3 (Event "Scaled down replica set dep-demo-… from 5 to 3") and replicaset-controller deletes 2 Pods (SuccessfulDelete). generation goes up by 1',
      'zh-CN': '200。同一个 ReplicaSet 从 5 变为 3（Event "Scaled down replica set dep-demo-… from 5 to 3"），replicaset-controller 删除 2 个 Pod（SuccessfulDelete）。generation 递增 1',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { replicas: 3 } } }),
  },
  {
    id: 'meta',
    ok: true,
    newRs: false,
    title: { ja: 'Deployment 自身にラベル', en: 'Label the Deployment itself', 'zh-CN': '给 Deployment 本身添加标签' },
    explain: {
      ja: '200。metadata は spec ではないので generation も変わらず、ReplicaSet も Pod もそのまま',
      en: '200. metadata is not spec, so generation stays the same and the ReplicaSets and Pods are untouched',
      'zh-CN': '200。metadata 不属于 spec，因此 generation 不变，ReplicaSet 和 Pod 也不受影响',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { metadata: { labels: { team: 'blue' } } } }),
  },
  {
    id: 'args',
    ok: true,
    newRs: true,
    title: { ja: 'テンプレートの args を変える', en: 'Change the template args', 'zh-CN': '修改模板的 args' },
    explain: {
      ja: '200。返ってくる Deployment の revision 注釈はまだ古い。pod-template-hash が変わり、新しい ReplicaSet (revision +1) ができて Pod が入れ替わる。古い ReplicaSet は replicas 0 で残る。Progressing の reason は NewReplicaSetCreated → ReplicaSetUpdated → NewReplicaSetAvailable と進む',
      en: '200. The returned Deployment still has the old revision annotation. The pod-template-hash changes, a new ReplicaSet (revision +1) appears and the Pods are swapped. The old ReplicaSet stays with replicas 0. Progressing’s reason goes NewReplicaSetCreated → ReplicaSetUpdated → NewReplicaSetAvailable',
      'zh-CN': '200。返回的 Deployment 仍带有旧的 revision 注解。pod-template-hash 改变，出现新的 ReplicaSet（revision +1），Pod 随之替换。旧 ReplicaSet 的 replicas 保持 0。Progressing 的 reason 依次变为 NewReplicaSetCreated → ReplicaSetUpdated → NewReplicaSetAvailable',
    },
    patch: (ver) => ({ path: dep(), ct: CT.strategic, body: argsPatch(ver) }),
  },
  {
    id: 'tlabel',
    ok: true,
    newRs: true,
    title: { ja: 'テンプレートにラベルを足すだけ', en: 'Only add a template label', 'zh-CN': '仅添加模板标签' },
    explain: {
      ja: '200。コンテナは同じでも、テンプレートのどこかが変われば新しい ReplicaSet になる (ラベル tier=web だけで revision +1 になった)',
      en: '200. Even with the same containers, any change in the template means a new ReplicaSet (just the label tier=web gave revision +1)',
      'zh-CN': '200。即使容器相同，模板的任何变化都会产生新的 ReplicaSet（仅添加 tier=web 标签也会使 revision +1）',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { template: { metadata: { labels: { tier: 'web' } } } } } }),
  },
];

/** Step 6: revisionHistoryLimit */
const HISTORY: Preset[] = [
  {
    id: 'two',
    ok: true,
    title: { ja: '2 にする', en: 'Set to 2', 'zh-CN': '设为 2' },
    explain: {
      ja: '200。1 秒以内に古い revision の ReplicaSet から消され、「今の 1 つ + 古い 2 つ」だけ残る (6 つあったとき revision 1・2・3 が消えた)。消したことは Event にならない。revision の番号は使い回されない',
      en: '200. Within 1 s the ReplicaSets of the oldest revisions are deleted, leaving “the current one + 2 old ones” (with 6, revisions 1, 2, 3 were deleted). The pruning produces no Event. Revision numbers are never reused',
      'zh-CN': '200。1 秒内删除最旧版本的 ReplicaSet，只保留“当前版本 + 2 个旧版本”（有 6 个时，revision 1、2、3 被删除）。清理旧 ReplicaSet 不会产生 Event。revision 编号不会重复使用',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { revisionHistoryLimit: 2 } } }),
  },
  {
    id: 'zero',
    ok: true,
    title: { ja: '0 にする', en: 'Set to 0', 'zh-CN': '设为 0' },
    explain: {
      ja: '200。今の ReplicaSet だけが残る。戻り先がなくなるので kubectl rollout undo は "error: no rollout history found for deployment \"dep-demo\""',
      en: '200. Only the current ReplicaSet remains. There is nothing to go back to, so kubectl rollout undo says "error: no rollout history found for deployment \"dep-demo\""',
      'zh-CN': '200。只保留当前 ReplicaSet。没有可回滚的版本，因此 kubectl rollout undo 会输出 "error: no rollout history found for deployment \\"dep-demo\\""',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { revisionHistoryLimit: 0 } } }),
  },
  {
    id: 'neg',
    ok: false,
    title: { ja: '-1 にする', en: 'Set to -1', 'zh-CN': '设为 -1' },
    explain: {
      ja: '422 Invalid "spec.revisionHistoryLimit: Invalid value: -1: must be greater than or equal to 0"',
      en: '422 Invalid "spec.revisionHistoryLimit: Invalid value: -1: must be greater than or equal to 0"',
      'zh-CN': '422 Invalid "spec.revisionHistoryLimit: Invalid value: -1: must be greater than or equal to 0"',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { revisionHistoryLimit: -1 } } }),
  },
];

/** Step 7: strategy */
const STRATEGY: Preset[] = [
  {
    id: 'bad',
    ok: false,
    title: { ja: 'type だけ Recreate に', en: 'Only type: Recreate', 'zh-CN': '仅将 type 改为 Recreate' },
    explain: {
      ja: '422 Invalid "spec.strategy.rollingUpdate: Forbidden: may not be specified when strategy `type` is \'Recreate\'"。既定値で入っている rollingUpdate (25%/25%) が merge-patch では残るため',
      en: '422 Invalid "spec.strategy.rollingUpdate: Forbidden: may not be specified when strategy `type` is \'Recreate\'". With a merge-patch the defaulted rollingUpdate (25%/25%) stays behind',
      'zh-CN': '422 Invalid "spec.strategy.rollingUpdate: Forbidden: may not be specified when strategy `type` is \'Recreate\'"。使用 merge-patch 时，默认填入的 rollingUpdate（25%/25%）会保留',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { strategy: { type: 'Recreate' } } } }),
  },
  {
    id: 'recreate',
    ok: true,
    title: { ja: 'Recreate (rollingUpdate: null)', en: 'Recreate (rollingUpdate: null)', 'zh-CN': '改为 Recreate（rollingUpdate: null）' },
    explain: {
      ja: '200、strategy は {type: Recreate} になる。テンプレートは変わらないので ReplicaSet は増えない。今の ReplicaSet の max-replicas 注釈は replicas と同じ 3 になる (surge しない)',
      en: '200, strategy becomes {type: Recreate}. The template is unchanged, so no new ReplicaSet. The current ReplicaSet’s max-replicas annotation becomes 3, equal to replicas (no surge)',
      'zh-CN': '200，strategy 变为 {type: Recreate}。模板未变，因此不会创建新 ReplicaSet。当前 ReplicaSet 的 max-replicas 注解变为 3，与 replicas 相等（不额外增加）',
    },
    patch: () => ({ path: dep(), ct: CT.merge, body: { spec: { strategy: { type: 'Recreate', rollingUpdate: null } } } }),
  },
  {
    id: 'rolling',
    ok: true,
    title: { ja: 'RollingUpdate に戻す', en: 'Back to RollingUpdate', 'zh-CN': '改回 RollingUpdate' },
    explain: {
      ja: '200、strategy は RollingUpdate maxUnavailable 25% / maxSurge 25% に戻る。generation は 1 増えるが ReplicaSet は増えない',
      en: '200, strategy goes back to RollingUpdate maxUnavailable 25% / maxSurge 25%. generation goes up by 1 but no new ReplicaSet',
      'zh-CN': '200，strategy 恢复为 RollingUpdate maxUnavailable 25% / maxSurge 25%。generation 递增 1，但不会创建新 ReplicaSet',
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
  if (!d) return <p className="text-xs text-slate-500">{t('Deployment dep-demo はまだありません (Step 1 で作る)。', 'There is no Deployment dep-demo yet (create it in Step 1).', 'Deployment dep-demo 尚不存在（请在第 1 步创建）。')}</p>;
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
  if (rs.length === 0) return <p className="text-xs text-slate-500">{t('ReplicaSet はまだありません。', 'No ReplicaSets yet.', '尚无 ReplicaSet。')}</p>;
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
                {r.metadata.name} {fresh && <Badge color="green">{t('送信後に作成', 'new since send', '发送后新增')}</Badge>}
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

/** FieldList の上に置く列見出し (FieldList と同じ 2 列) */
function ListHead({ term, desc }: { term: ReactNode; desc: ReactNode }) {
  return (
    <div className="mb-2 grid grid-cols-[minmax(0,14rem)_minmax(0,1fr)] gap-x-4 border-b border-slate-200 pb-1 text-xs text-slate-500">
      <div>{term}</div>
      <div>{desc}</div>
    </div>
  );
}

function Watch({ run, title }: { run: { last: Run | null; entries: TraceEntry[] }; title: string }) {
  if (!run.last) return null;
  return (
    <>
      <Section title={t('ReplicaSet (ライブ)', 'ReplicaSets (live)', 'ReplicaSet（实时）')}>
        <Card>
          <ReplicaSetList since={run.last.since} />
        </Card>
      </Section>
      {run.entries.length > 0 && (
        <Section title={title}>
          <SequenceDiagram entries={run.entries} />
        </Section>
      )}
      <ChangeFeed since={run.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送后通过监视看到的变化')} />
    </>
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
  const argsSpec = () => patchSpec(t(`テンプレートの args を --name=v${ver} に`, `Template args to --name=v${ver}`, `模板 args 改为 --name=v${ver}`), { path: dep(), ct: CT.strategic, body: argsPatch(ver) });
  const done = (key: string, ok: boolean, run: { finish: (e: TraceEntry) => void }, bumpVer = false) => (e: TraceEntry) => {
    setSentOk((s) => ({ ...s, [key]: ok }));
    if (bumpVer && (e.response?.status ?? 0) < 300) setVer((v) => v + 1);
    run.finish(e);
  };

  const cleanup = async () => {
    setBusy(true);
    setCleanupMsg(null);
    try {
      const e = await send(kubeSpec({ label: t('Deployment dep-demo を削除', 'Delete Deployment dep-demo', '删除 Deployment dep-demo'), method: 'DELETE', path: dep() }));
      setCleanupMsg(`${e.response?.status ?? e.error ?? ''}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title={t('Deployment', 'Deployment', 'Deployment')}
      lead={t(
        <>
          <p>
            Deployment は「この Pod テンプレートの Pod を N 個」という宣言です。{tr(KIND_INFO.Deployment.what)}。Pod を直接は作らず、テンプレートの版ごとに <strong>ReplicaSet</strong> を 1 つ作り、ReplicaSet が Pod の数を保ちます。
          </p>
          <p>本物の Deployment <code>dep-demo</code> を使って、次を確かめます。</p>
          <ul>
            <li>ReplicaSet の名前と注釈の意味</li>
            <li>どの変更で ReplicaSet が増えるのか</li>
            <li>restart・pause・履歴の上限・Recreate 戦略が実際に何をするのか</li>
          </ul>
        </>,
        <>
          <p>
            A Deployment declares “N Pods of this Pod template”. {tr(KIND_INFO.Deployment.what)}. It never creates Pods itself: it creates one <strong>ReplicaSet</strong> per template version, and the ReplicaSet keeps
            the Pod count.
          </p>
          <p>
            With a real Deployment <code>dep-demo</code>, this page checks:
          </p>
          <ul>
            <li>what the ReplicaSet names and annotations mean</li>
            <li>which edits create a new ReplicaSet</li>
            <li>what restart, pause, the history limit and the Recreate strategy actually do</li>
          </ul>
        </>,
        <>
                  <p>
                    Deployment 声明“此 Pod 模板的 N 个 Pod”。{tr(KIND_INFO.Deployment.what)}。它从不直接创建 Pod：每个模板版本创建一个 <strong>ReplicaSet</strong>，由 ReplicaSet 维持 Pod 数量。
                  </p>
                  <p>
                    使用实际的 Deployment <code>dep-demo</code>，本页验证：
                  </p>
                  <ul>
                    <li>ReplicaSet 的名称和注解分别表示什么</li>
                    <li>哪些修改会创建新的 ReplicaSet</li>
                    <li>restart、pause、历史版本数量上限和 Recreate 策略的实际作用</li>
                  </ul>
        </>,
      )}
    >
      <Note>
        {t(
          <>
            作成直後に Event がどう連鎖するかは <Link to="/basics/control-loop">宣言と制御ループ</Link>、maxSurge / maxUnavailable・壊れたイメージ・ロールバックは <Link to="/workloads/rollout">ローリングアップデート</Link> にあります。ここではそれ以外の Deployment
            の基本を扱います。
          </>,
          <>
            The Event chain right after creation is on <Link to="/basics/control-loop">Desired state and control loops</Link>; maxSurge / maxUnavailable, a broken image and rollback are on{' '}
            <Link to="/workloads/rollout">Rolling updates</Link>. This page covers the other Deployment basics.
          </>,
          <>
                      创建后 Event 如何连锁，参见<Link to="/basics/control-loop">期望状态与控制回路</Link>；maxSurge / maxUnavailable、镜像损坏和回滚，参见{' '}
                      <Link to="/workloads/rollout">滚动更新</Link>。本页介绍 Deployment 的其他基础知识。
          </>,
        )}
      </Note>

      <Section title={t('Deployment dep-demo (ライブ)', 'Deployment dep-demo (live)', 'Deployment dep-demo（实时）')}>
        <Card>
          <DeploymentStatus />
        </Card>
      </Section>

      <Step n={1} title={t('dep-demo を作る (POST)', 'Create dep-demo (POST)', '创建 dep-demo（POST）')} done={!!d}>
        <PresetPicker presets={CREATE} value={createId} onChange={setCreateId} />
        <Expectation ok={createP.ok}>{tr(createP.explain)}</Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('Deployment dep-demo を作成', 'Create Deployment dep-demo', '创建 Deployment dep-demo'),
            method: 'POST',
            path: kpath(RES.deployments),
            params: fm(),
            body: webDeployment({ name: NAME, podLabels: { app: NAME }, version: 'v1', podSpec: { terminationGracePeriodSeconds: 1 }, spec: { revisionHistoryLimit: 10 } }),
          })}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={done('create', createId === 'create', create)}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={sentOk.create ?? true} />}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === NAME} title={t('app=dep-demo の Pod (ライブ)', 'Pods with app=dep-demo (live)', 'app=dep-demo 的 Pod（实时）')} />
      </Step>

      <Step n={2} title={t('つながりと注釈を読む (GET)', 'Read the links and annotations (GET)', '读取关联与注解（GET）')} done={!!look.last}>
        <p className="text-sm text-slate-600">
          {t(
            'Deployment → ReplicaSet → Pod は ownerReferences とラベルでつながっている。deployment-controller はテンプレートのハッシュ (pod-template-hash) を ReplicaSet の名前・セレクタ・Pod のラベルに入れるので、版の違う Pod を取り違えない。',
            'Deployment → ReplicaSet → Pod are linked by ownerReferences and labels. deployment-controller puts the template hash (pod-template-hash) into the ReplicaSet name, its selector and the Pod labels, so Pods of different versions are never mixed up.',
            'Deployment → ReplicaSet → Pod 通过 ownerReferences 和标签关联。deployment-controller 会将模板哈希（pod-template-hash）写入 ReplicaSet 名称、标签选择算符和 Pod 标签，因此不同版本的 Pod 不会混淆。',
          )}
        </p>
        <Card>
          <ListHead term={t('フィールド', 'Field', '字段')} desc={t('意味 (実測値)', 'Meaning (measured)', '含义（实测值）')} />
          <FieldList
            rows={(
              [
                ['Deployment spec.replicas / selector / template', { ja: '宣言そのもの。selector は作成後に変えられない', en: 'The declaration itself. The selector is immutable after creation', 'zh-CN': '声明本身。标签选择算符在创建后不可修改' }, { ja: 'あなた', en: 'you', 'zh-CN': '你' }],
                ['Deployment spec.strategy / revisionHistoryLimit / paused', { ja: '入れ替え方・残す古い ReplicaSet の数・一時停止 (Step 5〜7)', en: 'How to swap, how many old ReplicaSets to keep, pause (Steps 5–7)', 'zh-CN': '替换方式、保留多少个旧 ReplicaSet、暂停（第 5～7 步）' }, { ja: 'あなた (既定値は API サーバー)', en: 'you (defaults: API server)', 'zh-CN': '你（默认值由 API 服务器填充）' }],
                ['Deployment metadata.generation', { ja: 'spec が変わるたびに +1 (metadata だけの変更では増えない)', en: '+1 on every spec change (not on metadata-only changes)', 'zh-CN': '每次 spec 变化时 +1（仅修改 metadata 时不增加）' }, 'kube-apiserver'],
                ['Deployment status.observedGeneration', { ja: 'コントローラが処理し終えた generation', en: 'The generation the controller has processed', 'zh-CN': '控制器已处理到的 generation' }, 'deployment-controller'],
                [`Deployment annotations ${REV}`, { ja: '今のテンプレートの版の番号', en: 'Revision number of the current template', 'zh-CN': '当前模板的版本号' }, 'deployment-controller'],
                ['ReplicaSet metadata.name', { ja: 'dep-demo-<pod-template-hash> (例 dep-demo-557bc9759d)', en: 'dep-demo-<pod-template-hash> (e.g. dep-demo-557bc9759d)', 'zh-CN': 'dep-demo-<pod-template-hash>（例如 dep-demo-557bc9759d）' }, 'deployment-controller'],
                ['ReplicaSet spec.selector / template labels', { ja: 'app=dep-demo に pod-template-hash=557bc9759d が足される', en: 'app=dep-demo plus pod-template-hash=557bc9759d', 'zh-CN': 'app=dep-demo 加上 pod-template-hash=557bc9759d' }, 'deployment-controller'],
                ['ReplicaSet annotations revision', { ja: 'この ReplicaSet のテンプレートの版 (1, 2, …)', en: 'The revision of this ReplicaSet’s template (1, 2, …)', 'zh-CN': '此 ReplicaSet 模板的版本（1、2、…）' }, 'deployment-controller'],
                ['ReplicaSet annotations desired-replicas / max-replicas', { ja: '書いた時点の Deployment の replicas と replicas + maxSurge (3 → 3 / 4、5 → 5 / 7)。古い ReplicaSet は古い値のまま', en: 'The Deployment’s replicas and replicas + maxSurge when written (3 → 3 / 4, 5 → 5 / 7). Old ReplicaSets keep old values', 'zh-CN': '写入时的 Deployment replicas 以及 replicas + maxSurge（3 → 3 / 4，5 → 5 / 7）。旧 ReplicaSet 保留旧值' }, 'deployment-controller'],
                ['ReplicaSet / Pod ownerReferences', { ja: 'controller: true, blockOwnerDeletion: true で持ち主を指す', en: 'Point at the owner with controller: true, blockOwnerDeletion: true', 'zh-CN': '通过 controller: true、blockOwnerDeletion: true 指向属主' }, { ja: 'deployment- / replicaset-controller', en: 'deployment- / replicaset-controller', 'zh-CN': 'deployment- / replicaset-controller' }],
                ['Pod metadata.generateName', { ja: 'dep-demo-557bc9759d- (後ろにランダムな 5 文字)', en: 'dep-demo-557bc9759d- (plus 5 random characters)', 'zh-CN': 'dep-demo-557bc9759d-（后面附加 5 个随机字符）' }, 'replicaset-controller'],
              ] as Array<[string, Text, Text | string]>
            ).map(([field, meaning, who]) => ({
              term: field,
              desc: tr(meaning),
              meta: (
                <>
                  {t('書くのは', 'Written by', '写入方')}: {typeof who === 'string' ? who : tr(who)}
                </>
              ),
            }))}
          />
        </Card>
        <Expectation ok>{t('200 ReplicaSetList。metadata.annotations・spec.selector・ownerReferences を上の表と見比べる', '200 ReplicaSetList. Compare metadata.annotations, spec.selector and ownerReferences with the table above', '200 ReplicaSetList。将 metadata.annotations、spec.selector 和 ownerReferences 与上表对照')}</Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('dep-demo の ReplicaSet を取得', 'Get the ReplicaSets of dep-demo', '获取 dep-demo 的 ReplicaSet'),
            path: kpath(RES.replicasets),
            params: [{ key: 'labelSelector', value: `app=${NAME}`, hint: t('Deployment のセレクタと同じラベルで絞る', 'Filter by the same label as the Deployment selector', '使用与 Deployment 标签选择算符相同的标签筛选') }],
          })}
          runId={look.runId}
          sendLabel={t('取得 (GET)', 'Get (GET)', '获取（GET）')}
          onResponse={look.finish}
        />
      </Step>

      <Step n={3} title={t('どの変更で ReplicaSet が増えるか', 'Which edits create a ReplicaSet', '哪些修改会创建 ReplicaSet')} done={!!edit.last}>
        <PresetPicker presets={EDITS} value={editId} onChange={setEditId} />
        <div>
          <Badge color={editP.newRs ? 'green' : 'slate'}>{editP.newRs ? t('新しい ReplicaSet ができる', 'new ReplicaSet', '创建新的 ReplicaSet') : t('ReplicaSet は増えない', 'no new ReplicaSet', '不创建新的 ReplicaSet')}</Badge>
        </div>
        <Expectation ok={editP.ok}>{tr(editP.explain)}</Expectation>
        <HttpExchange spec={presetSpec(editP)} runId={edit.runId} disabled={!d} sendLabel={t('PATCH', 'PATCH', 'PATCH')} onResponse={done('edit', editP.ok, edit, editP.id === 'args')} />
        {edit.last && <ResultSummary entry={edit.last.entry} expectOk={sentOk.edit ?? true} />}
        <Watch run={edit} title={t('この変更のシーケンス図', 'Sequence diagram of this edit', '此修改的时序图')} />
      </Step>

      <Step n={4} title={t('kubectl rollout restart の正体', 'What kubectl rollout restart really is', 'kubectl rollout restart 的实际行为')} done={!!restart.last}>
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
            <>
                          执行 <code>kubectl rollout restart deploy/dep-demo -v=8</code> 时，会先发出 GET，再发出 <code>PATCH …/deployments/dep-demo?fieldManager=kubectl-rollout</code>（Content-Type{' '}
                          <code>application/strategic-merge-patch+json</code>），其作用只是将注解 <code>{RESTARTED}</code>（当前时间）写入模板。并不存在“重启”命令：模板变化后产生新的 ReplicaSet，Pod 随之替换。
            </>,
          )}
        </p>
        <Expectation ok>
          {t(
            '200。新しい ReplicaSet (revision +1) ができ、そのテンプレートに restartedAt が入る。同じ値のままもう一度送ると、テンプレートが同じなので generation も変わらず ReplicaSet も増えない',
            '200. A new ReplicaSet (revision +1) appears with restartedAt in its template. Send again with the same value: the template is identical, so neither generation nor the ReplicaSets change',
            '200。出现新的 ReplicaSet（revision +1），其模板中包含 restartedAt。用相同值再次发送时，模板完全相同，因此 generation 和 ReplicaSet 都不会变化',
          )}
        </Expectation>
        <div className="flex items-center gap-2 text-xs">
          <code>{stamp}</code>
          <Button small variant="secondary" onClick={() => setStamp(new Date().toISOString().replace(/\.\d+Z$/, 'Z'))}>
            {t('今の時刻にする', 'Use the current time', '使用当前时间')}
          </Button>
        </div>
        <HttpExchange
          spec={patchSpec(t('dep-demo を restart (restartedAt)', 'Restart dep-demo (restartedAt)', '重启 dep-demo（restartedAt）'), { path: dep(), ct: CT.strategic, body: { spec: { template: { metadata: { annotations: { [RESTARTED]: stamp } } } } } })}
          runId={restart.runId}
          disabled={!d}
          sendLabel={t('PATCH', 'PATCH', 'PATCH')}
          onResponse={restart.finish}
        />
        {restart.last && <ResultSummary entry={restart.last.entry} expectOk />}
        <Watch run={restart} title={t('restart のシーケンス図', 'Sequence diagram of the restart', '重启的时序图')} />
      </Step>

      <Step n={5} title={t('pause / resume', 'pause / resume', '暂停 / 恢复')} done={!!pause.last && d?.spec?.paused !== true}>
        <p className="text-sm text-slate-600">
          {t(
            'spec.paused が true の間、deployment-controller はテンプレートの変更を ReplicaSet にしない (replicas の変更は反映する)。いくつかの変更をまとめて 1 回のロールアウトにしたいときに使う。kubectl rollout pause / resume が送るボディは {"spec":{"paused":true}} / {"spec":{"paused":null}}。',
            'While spec.paused is true, deployment-controller does not turn template changes into a ReplicaSet (replica changes still apply). Use it to bundle several edits into one rollout. kubectl rollout pause / resume send {"spec":{"paused":true}} / {"spec":{"paused":null}}.',
            'spec.paused 为 true 时，deployment-controller 不会将模板变化转化为 ReplicaSet（副本数变化仍会生效）。可用于将多次修改合并为一次发布。kubectl rollout pause / resume 分别发送 {"spec":{"paused":true}} / {"spec":{"paused":null}}。',
          )}
        </p>
        <Expectation ok>
          {t(
            'ⓐ 200、すぐに Progressing が Unknown DeploymentPaused "Deployment is paused" (Available は True のまま、Event なし)。ⓑ 200、generation は増えるが ReplicaSet は増えず、status.updatedReplicas が消える (0)。ⓒ 200、Progressing が Unknown DeploymentResumed "Deployment is resumed" になり、1 秒以内に新しい ReplicaSet が 1 つだけできる (止めている間の変更がまとめて出る)',
            'ⓐ 200, and Progressing becomes Unknown DeploymentPaused "Deployment is paused" at once (Available stays True, no Event). ⓑ 200, generation goes up but no new ReplicaSet, and status.updatedReplicas disappears (0). ⓒ 200, Progressing becomes Unknown DeploymentResumed "Deployment is resumed" and within 1 s exactly one new ReplicaSet appears (all paused edits roll out together)',
            'ⓐ 200，Progressing 立即变为 Unknown DeploymentPaused "Deployment is paused"（Available 保持 True，不产生 Event）。ⓑ 200，generation 递增但不创建新 ReplicaSet，status.updatedReplicas 消失（为 0）。ⓒ 200，Progressing 变为 Unknown DeploymentResumed "Deployment is resumed"，1 秒内恰好出现一个新 ReplicaSet（暂停期间的所有修改一起发布）',
          )}
        </Expectation>
        <div className="space-y-3">
          <div>
            <div className="mb-1 text-xs font-semibold">ⓐ pause</div>
            <HttpExchange spec={patchSpec(t('dep-demo を pause', 'Pause dep-demo', '暂停 dep-demo'), { path: dep(), ct: CT.merge, body: { spec: { paused: true } } })} runId={pause.runId} disabled={!d} sendLabel="pause" onResponse={pause.finish} />
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold">{t('ⓑ 止めたままテンプレートを変える', 'ⓑ Change the template while paused', 'ⓑ 在暂停状态下修改模板')}</div>
            <HttpExchange spec={argsSpec()} runId={pause.runId} disabled={!d} sendLabel={t('PATCH', 'PATCH', 'PATCH')} onResponse={done('pause', true, pause, true)} />
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold">ⓒ resume</div>
            <HttpExchange spec={patchSpec(t('dep-demo を resume', 'Resume dep-demo', '恢复 dep-demo'), { path: dep(), ct: CT.merge, body: { spec: { paused: null } } })} runId={pause.runId} disabled={!d} sendLabel="resume" onResponse={pause.finish} />
          </div>
        </div>
        {pause.last && <ResultSummary entry={pause.last.entry} expectOk />}
        <Note>
          {t(
            'pause 中に kubectl rollout restart すると PATCH を送る前に kubectl 自身が断る: error: deployments.apps "dep-demo" can\'t restart paused deployment (run rollout resume first)',
            'kubectl rollout restart on a paused Deployment is refused by kubectl itself before any PATCH: error: deployments.apps "dep-demo" can\'t restart paused deployment (run rollout resume first)',
            '对已暂停的 Deployment 执行 kubectl rollout restart 时，kubectl 会在发出任何 PATCH 之前拒绝：error: deployments.apps "dep-demo" can\'t restart paused deployment (run rollout resume first)',
          )}
        </Note>
        <Watch run={pause} title={t('pause / resume のシーケンス図', 'Sequence diagram of pause / resume', '暂停 / 恢复的时序图')} />
      </Step>

      <Step n={6} title={t('古い ReplicaSet を何個残すか (revisionHistoryLimit)', 'How many old ReplicaSets to keep (revisionHistoryLimit)', '保留多少个旧 ReplicaSet（revisionHistoryLimit）')} done={!!hist.last}>
        <p className="text-sm text-slate-600">
          {t(
            '古い ReplicaSet (replicas 0) はロールバック先として残る。dep-demo は 10 で作っている。上の Step を何回か試して ReplicaSet を増やしてから小さくすると、消えるのがよく見える。',
            'Old ReplicaSets (replicas 0) are kept as rollback targets. dep-demo is created with 10. Run the steps above a few times to pile up ReplicaSets, then lower it to watch them go.',
            '旧 ReplicaSet（replicas 为 0）会保留作为回滚目标。dep-demo 创建时该值为 10。多次执行上述步骤以积累 ReplicaSet，然后降低该值观察它们被删除。',
          )}
        </p>
        <PresetPicker presets={HISTORY} value={histId} onChange={setHistId} />
        <Expectation ok={histP.ok}>{tr(histP.explain)}</Expectation>
        <HttpExchange spec={presetSpec(histP)} runId={hist.runId} disabled={!d} sendLabel={t('PATCH', 'PATCH', 'PATCH')} onResponse={done('hist', histP.ok, hist)} />
        {hist.last && <ResultSummary entry={hist.last.entry} expectOk={sentOk.hist ?? true} />}
        <Watch run={hist} title={t('このリクエストのシーケンス図', 'Sequence diagram of this request', '此请求的时序图')} />
      </Step>

      <Step n={7} title={t('strategy: RollingUpdate と Recreate', 'strategy: RollingUpdate vs Recreate', 'strategy：RollingUpdate 与 Recreate')} done={!!strat.last}>
        <PresetPicker presets={STRATEGY} value={stratId} onChange={setStratId} />
        <Expectation ok={stratP.ok}>{tr(stratP.explain)}</Expectation>
        <HttpExchange spec={presetSpec(stratP)} runId={strat.runId} disabled={!d} sendLabel={t('PATCH', 'PATCH', 'PATCH')} onResponse={done('strat', stratP.ok, strat)} />
        {strat.last && <ResultSummary entry={strat.last.entry} expectOk={sentOk.strat ?? true} />}
        <p className="text-sm text-slate-600">{t('戦略を選んだら、テンプレートを変えて入れ替え方の違いを見る:', 'After choosing a strategy, change the template and compare how the Pods are swapped:', '选择策略后，修改模板并比较 Pod 的替换方式：')}</p>
        <HttpExchange spec={argsSpec()} runId={strat.runId} disabled={!d} sendLabel={t('PATCH', 'PATCH', 'PATCH')} onResponse={done('strat', true, strat, true)} />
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
                <td className="py-1 pr-2 font-semibold">{t('順番', 'Order', '顺序')}</td>
                <td className="py-1 pr-2">{t('新 0→1、旧 3→2、新 1→2、旧 2→1、新 2→3、旧 1→0 と交互 (約 2 秒)', 'Alternating: new 0→1, old 3→2, new 1→2, old 2→1, new 2→3, old 1→0 (about 2 s)', '新旧交替：新 0→1、旧 3→2、新 1→2、旧 2→1、新 2→3、旧 1→0（约 2 秒）')}</td>
                <td className="py-1">
                  {t(
                    '旧 ReplicaSet を 0 に → 旧 Pod 3 つが同時に deletionTimestamp 付き・phase Failed → 旧 ReplicaSet の status.replicas が 0 になってから新 ReplicaSet ができ、新 Pod 3 つ (約 1 秒で Ready)',
                    'Old ReplicaSet to 0 → all 3 old Pods get deletionTimestamp at once and go phase Failed → only after the old ReplicaSet’s status.replicas is 0 is the new ReplicaSet created with 3 new Pods (Ready in about 1 s)',
                    '旧 ReplicaSet 变为 0 → 3 个旧 Pod 同时带上 deletionTimestamp 并进入 phase Failed → 旧 ReplicaSet 的 status.replicas 变为 0 后，才创建新 ReplicaSet 和 3 个新 Pod（约 1 秒后就绪）',
                  )}
                </td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1 pr-2 font-semibold">status.replicas</td>
                <td className="py-1 pr-2">{t('3 と 4 を行き来 (surge 1)', 'Moves between 3 and 4 (surge 1)', '在 3 和 4 之间变化（surge 1）')}</td>
                <td className="py-1">{t('0 まで落ちる (Pod が 1 つもない時間がある)', 'Drops to 0 (there is a moment with no Pods)', '降至 0（会有一段时间没有任何 Pod）')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1 pr-2 font-semibold">Available</td>
                <td className="py-1 pr-2">{t('True のまま', 'Stays True', '保持 True')}</td>
                <td className="py-1">{t('約 1 秒 False MinimumReplicasUnavailable', 'False MinimumReplicasUnavailable for about 1 s', '约 1 秒内为 False MinimumReplicasUnavailable')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
        <ClusterBoard filter={(p) => p.metadata.labels?.app === NAME} title={t('app=dep-demo の Pod (ライブ)', 'Pods with app=dep-demo (live)', 'app=dep-demo 的 Pod（实时）')} />
        <Watch run={strat} title={t('このリクエストのシーケンス図', 'Sequence diagram of this request', '此请求的时序图')} />
      </Step>

      <Section title={t('status の conditions と数', 'status conditions and counts', 'status 的条件与计数')}>
        <Card>
          <ListHead
            term={
              <>
                condition
                <div>reason</div>
              </>
            }
            desc={t('いつ (実測した message)', 'When (measured message)', '何时（实测 message）')}
          />
          <FieldList
            rows={(
              [
                ['Available True', 'MinimumReplicasAvailable', { ja: 'available な Pod が replicas − maxUnavailable 以上。"Deployment has minimum availability."', en: 'Available Pods ≥ replicas − maxUnavailable. "Deployment has minimum availability."', 'zh-CN': '可用 Pod 数 ≥ replicas − maxUnavailable。"Deployment has minimum availability."' }],
                ['Available False', 'MinimumReplicasUnavailable', { ja: 'それを下回った (3→5 の scale 直後、Recreate 中)。"Deployment does not have minimum availability."', en: 'Below that (right after scaling 3→5, during Recreate). "Deployment does not have minimum availability."', 'zh-CN': '低于该值（将副本数从 3 扩到 5 后、Recreate 期间）。"Deployment does not have minimum availability."' }],
                ['Progressing True', 'NewReplicaSetCreated', { ja: 'テンプレート変更の直後。"Created new replica set \\"dep-demo-…\\""', en: 'Right after a template change. "Created new replica set \\"dep-demo-…\\""', 'zh-CN': '模板变更后立即。"Created new replica set \\"dep-demo-…\\""' }],
                ['Progressing True', 'ReplicaSetUpdated', { ja: '入れ替え中。"ReplicaSet \\"dep-demo-…\\" is progressing."', en: 'While swapping. "ReplicaSet \\"dep-demo-…\\" is progressing."', 'zh-CN': '替换过程中。"ReplicaSet \\"dep-demo-…\\" is progressing."' }],
                ['Progressing True', 'NewReplicaSetAvailable', { ja: '入れ替え完了。"ReplicaSet \\"dep-demo-…\\" has successfully progressed."', en: 'Swap finished. "ReplicaSet \\"dep-demo-…\\" has successfully progressed."', 'zh-CN': '替换完成。"ReplicaSet \\"dep-demo-…\\" has successfully progressed."' }],
                ['Progressing Unknown', 'DeploymentPaused / DeploymentResumed', { ja: '"Deployment is paused" / "Deployment is resumed"', en: '"Deployment is paused" / "Deployment is resumed"', 'zh-CN': '"Deployment is paused" / "Deployment is resumed"' }],
                ['Progressing False', 'ProgressDeadlineExceeded', { ja: 'progressDeadlineSeconds を過ぎても終わらない (ローリングアップデートのページで試せる)', en: 'Not finished within progressDeadlineSeconds (try it on the Rolling updates page)', 'zh-CN': '超过 progressDeadlineSeconds 仍未完成（可在滚动更新页面中尝试）' }],
              ] as Array<[string, string, Text]>
            ).map(([c, reason, when]) => ({
              term: (
                <>
                  {c}
                  <div className="text-slate-500">{reason}</div>
                </>
              ),
              desc: tr(when),
            }))}
          />
          <div className="mt-3">
            <Note>
              {t(
                '数: replicas (全 Pod) · updatedReplicas (今のテンプレートの Pod) · readyReplicas · availableReplicas · unavailableReplicas · terminatingReplicas (終了中)。0 のフィールドは省かれることがある (Recreate 中は replicas などが消えた)。',
                'Counts: replicas (all Pods) · updatedReplicas (Pods of the current template) · readyReplicas · availableReplicas · unavailableReplicas · terminatingReplicas (shutting down). Fields that are 0 may be omitted (during Recreate, replicas and others disappeared).',
                '计数：replicas（所有 Pod）· updatedReplicas（当前模板的 Pod）· readyReplicas · availableReplicas · unavailableReplicas · terminatingReplicas（正在关闭）。值为 0 的字段可能被省略（Recreate 期间 replicas 等字段曾消失）。',
              )}
            </Note>
          </div>
        </Card>
      </Section>

      <Callout kind="warn" title={t('Event が途中から出なくなる', 'Events stop showing up after a while', '一段时间后不再显示 Event')}>
        {t(
          '同じ Deployment で ScalingReplicaSet Event が数分のうちに約 25 件出ると、"(combined from similar events): Scaled down replica set …" にまとめられ (count 16)、そのあとは Event が記録されなくなった (実測)。ReplicaSet の replicas の変化は watch で全部見えるので、何度も試すときは「送ってから watch で見えた変化」を見る。',
          'After about 25 ScalingReplicaSet Events on the same Deployment within a few minutes, they were folded into "(combined from similar events): Scaled down replica set …" (count 16) and then no more Events were recorded (measured). Every ReplicaSet replicas change is still visible via watch, so when you repeat experiments, look at “Changes seen via watch since you sent”.',
          '几分钟内同一 Deployment 上产生约 25 个 ScalingReplicaSet Event 后，它们被合并为 "(combined from similar events): Scaled down replica set …"（count 16），之后不再记录新 Event（实测）。每次 ReplicaSet 副本数变化仍可通过监视看到，因此重复实验时请查看“发送后通过监视看到的变化”。',
        )}
      </Callout>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-72 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '解决方法')}</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['409 AlreadyExists', { ja: '同じ名前の Deployment がある。POST は作成だけ', en: 'A Deployment with that name exists. POST only creates', 'zh-CN': '同名 Deployment 已存在。POST 只负责创建' }, { ja: '変えるなら PATCH', en: 'PATCH to change it', 'zh-CN': '通过 PATCH 修改' }],
                  ['422 spec.strategy.rollingUpdate: Forbidden', { ja: 'Recreate なのに rollingUpdate が残っている', en: 'Recreate while rollingUpdate is still set', 'zh-CN': '在仍设置 rollingUpdate 时改用 Recreate' }, { ja: 'rollingUpdate: null を一緒に送る', en: 'Send rollingUpdate: null as well', 'zh-CN': '同时发送 rollingUpdate: null' }],
                  ['422 spec.revisionHistoryLimit: Invalid value: -1', { ja: '負の数は不可', en: 'Negative numbers are not allowed', 'zh-CN': '不允许负数' }, { ja: '0 以上にする', en: 'Use 0 or more', 'zh-CN': '使用 0 或更大的值' }],
                  ["can't restart paused deployment (run rollout resume first)", { ja: 'kubectl が pause 中の restart を断った (API には送っていない)', en: 'kubectl refused to restart a paused Deployment (nothing sent to the API)', 'zh-CN': 'kubectl 拒绝对已暂停的 Deployment 执行重启（未向 API 发送任何内容）' }, { ja: '先に kubectl rollout resume', en: 'kubectl rollout resume first', 'zh-CN': '先执行 kubectl rollout resume' }],
                  ['is already paused / is not paused', { ja: 'kubectl rollout pause / resume を二重に実行した', en: 'kubectl rollout pause / resume run twice', 'zh-CN': '重复执行了 kubectl rollout pause / resume' }, { ja: 'spec.paused を確認する', en: 'Check spec.paused', 'zh-CN': '检查 spec.paused' }],
                  ['no rollout history found for deployment', { ja: 'revisionHistoryLimit 0 で古い ReplicaSet がない', en: 'revisionHistoryLimit 0 left no old ReplicaSets', 'zh-CN': 'revisionHistoryLimit 为 0，已没有旧 ReplicaSet' }, { ja: '上限を 1 以上にする (消えた版は戻らない)', en: 'Set the limit to 1 or more (pruned revisions do not come back)', 'zh-CN': '将上限设为 1 或更大（被清理的 revision 无法恢复）' }],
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

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'Do the same with kubectl', '使用 kubectl 执行相同操作')}>
        <ul>
          <li>
            <code>kubectl -n demo get deploy,rs,pods -l app=dep-demo --show-labels</code> — {t('pod-template-hash ラベルが見える', 'shows the pod-template-hash labels', '显示 pod-template-hash 标签')}
          </li>
          <li>
            <code>kubectl -n demo scale deploy/dep-demo --replicas=5</code> — {t('PATCH …/deployments/dep-demo/scale', 'PATCH …/deployments/dep-demo/scale', 'PATCH …/deployments/dep-demo/scale')}
          </li>
          <li>
            <code>kubectl -n demo rollout restart deploy/dep-demo</code> — {t('テンプレートに restartedAt を書く', 'writes restartedAt into the template', '将 restartedAt 写入模板')}
          </li>
          <li>
            <code>kubectl -n demo rollout pause / resume deploy/dep-demo</code> — {t('spec.paused を true / null に', 'sets spec.paused to true / null', '将 spec.paused 设为 true / null')}
          </li>
          <li>
            <code>kubectl -n demo rollout history deploy/dep-demo</code> — {t('残っている ReplicaSet の revision 一覧', 'revisions of the remaining ReplicaSets', '剩余 ReplicaSet 的 revision 列表')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/basics/control-loop', label: t('宣言と制御ループ', 'Desired state and control loops', '期望状态与控制回路'), why: t('作成から Pod が動くまでの Event の連鎖', 'the Event chain from creation to running Pods', '从创建到 Pod 运行的 Event 连锁') },
          { to: '/workloads/rollout', label: t('ローリングアップデート', 'Rolling updates', '滚动更新'), why: t('maxSurge / maxUnavailable、壊れたイメージ、ロールバック', 'maxSurge / maxUnavailable, a broken image, rollback', 'maxSurge / maxUnavailable、镜像损坏、回滚') },
          { to: '/workloads/replicasets', label: 'ReplicaSet', why: t('Deployment の下で Pod の数を保つもの', 'what keeps the Pod count under a Deployment', 'Deployment 下由什么维持 Pod 数量') },
          { to: '/labels/ownership', label: t('所有と養子縁組', 'Ownership and adoption', '所有权与收养'), why: t('ownerReferences とラベルで Pod を数えるしくみ', 'how ownerReferences and labels decide which Pods count', 'ownerReferences 和标签如何决定哪些 Pod 算作自己的') },
        ]}
      />

      <Section title={t('後片付け', 'Clean up', '清理')}>
        <Card>
          <p className="mb-2 text-sm text-slate-600">
            {t(
              'Deployment dep-demo を削除する。ReplicaSet と Pod はガベージコレクタが消す (実測で 3 秒以内)。このページが作るのはこれだけ。',
              'Deletes Deployment dep-demo. The garbage collector removes its ReplicaSets and Pods (within 3 s, measured). This is the only thing the page creates.',
              '删除 Deployment dep-demo。垃圾回收器会删除其 ReplicaSet 和 Pod（实测 3 秒内）。这是本页唯一创建的资源。',
            )}
          </p>
          <div className="flex items-center gap-2">
            <Button variant="danger" small disabled={busy || !d} onClick={() => void cleanup()}>
              {t('dep-demo を削除', 'Delete dep-demo', '删除 dep-demo')}
            </Button>
            {cleanupMsg && <span className="text-xs text-slate-500">{cleanupMsg}</span>}
          </div>
        </Card>
      </Section>
    </Page>
  );
}
