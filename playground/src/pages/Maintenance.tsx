import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { NodeSeedDiff } from '../components/NodeSeedDiff';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Note, Page, Points, PresetPicker, Related, Section, Select, Step, inputBase } from '../components/ui';
import { adminApi } from '../lib/admin';
import { DEMO_IMAGE } from '../lib/catalog';
import { getObject, listOf, ownerOf, podStatusText, taintText, useCluster, type K8sObject } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, statusOf } from '../lib/kube';
import { newRunId, useRun, type TraceEntry } from '../lib/trace';

const PDB_MSG = "Cannot evict pod as it would violate the pod's disruption budget.";
const PDB_CAUSE = 'The disruption budget web needs 3 healthy pods and has 3 currently';

function evictionSpec(pod: string) {
  return kubeSpec({
    label: t(`Pod ${pod} を退避 (Eviction)`, `Evict Pod ${pod}`, `驱逐 Pod ${pod}`),
    method: 'POST',
    path: kpath(RES.pods, pod, 'eviction'),
    body: { apiVersion: 'policy/v1', kind: 'Eviction', metadata: { name: pod, namespace: 'demo' } },
  });
}

function cordonSpec(node: string, on: boolean) {
  return kubeSpec({
    label: on ? t(`${node} を cordon`, `Cordon ${node}`, `禁止向 ${node} 调度新 Pod`) : t(`${node} を uncordon`, `Uncordon ${node}`, `允许向 ${node} 调度新 Pod`),
    method: 'PATCH',
    path: kpath(RES.nodes, node),
    contentType: CT.merge,
    params: [{ key: 'fieldManager', value: 'playground' }],
    body: { spec: { unschedulable: on ? true : null } },
  });
}

type PdbPreset = { id: string; ok: boolean; title: Text; explain: Text };
const EVICT_PRESETS: PdbPreset[] = [
  {
    id: 'blocked',
    ok: false,
    title: { ja: 'minAvailable 3 のまま退避', en: 'Evict with minAvailable 3', 'zh-CN': 'minAvailable 为 3 时发起驱逐' },
    explain: {
      ja: `429 TooManyRequests "${PDB_MSG}"。details.causes に reason DisruptionBudget "${PDB_CAUSE}"`,
      en: `429 TooManyRequests "${PDB_MSG}". details.causes has reason DisruptionBudget "${PDB_CAUSE}"`,
      'zh-CN': `429 TooManyRequests "${PDB_MSG}"。details.causes 中的 reason 为 DisruptionBudget，消息为 "${PDB_CAUSE}"`,
    },
  },
  {
    id: 'allowed',
    ok: true,
    title: { ja: 'minAvailable 2 にしてから退避', en: 'Evict after minAvailable 2', 'zh-CN': '将 minAvailable 改为 2 后发起驱逐' },
    explain: {
      ja: '201 で Status Success。Pod は削除され、ReplicaSet が別の Pod を作る。退避中は 1 つ減るが minAvailable 2 は守られる',
      en: '201 with Status Success. The Pod is deleted and the ReplicaSet creates another. One fewer Pod for a moment, but minAvailable 2 holds',
      'zh-CN': '返回 201 Status Success。Pod 被删除，ReplicaSet 会创建替代 Pod。Pod 数量暂时减少 1 个，仍满足 minAvailable 2',
    },
  },
];

type DrainResult = { pod: string; owner: string; code?: number; message: string };

/** drain = cordon + ノード上の全 Pod を Eviction API で退避 (1 つの runId でシーケンス図にまとめる) */
function DrainTool() {
  const cluster = useCluster();
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<DrainResult[]>([]);
  const [entries, setEntries] = useState<TraceEntry[]>([]);
  const onNode = listOf(cluster, 'Pod').filter((p) => p.spec?.nodeName === 'worker-2' && !p.metadata.deletionTimestamp);
  const drain = async () => {
    setBusy(true);
    setResults([]);
    const runId = newRunId();
    const got: TraceEntry[] = [];
    const out: DrainResult[] = [];
    try {
      got.push(await send(cordonSpec('worker-2', true), runId));
      for (const p of onNode) {
        const e = await send(evictionSpec(p.metadata.name), runId);
        got.push(e);
        const st = statusOf(e);
        out.push({
          pod: p.metadata.name,
          owner: ownerOf(p)?.kind ?? t('なし (素の Pod)', 'none (bare Pod)', '无（独立 Pod）'),
          code: e.response?.status,
          message: st ? `${st.reason ?? ''} ${st.message ?? ''} ${(st.causes ?? []).map((c) => c.message).join(' ')}`.trim() : (e.error ?? t('Success', 'Success', '成功')),
        });
        setResults([...out]);
      }
    } finally {
      setEntries(got);
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={() => void drain()} disabled={busy}>
          {t('worker-2 を drain (cordon + 全 Pod を退避)', 'Drain worker-2 (cordon + evict all Pods)', '腾空 worker-2（cordon 并驱逐全部 Pod）')}
        </Button>
        <Button variant="secondary" small onClick={() => void send(cordonSpec('worker-2', false))}>
          {t('uncordon', 'Uncordon', '恢复调度（uncordon）')}
        </Button>
        <span className="text-xs text-slate-500">{t(`いま worker-2 にある demo の Pod: ${onNode.length}`, `demo Pods on worker-2 now: ${onNode.length}`, `worker-2 上当前有 ${onNode.length} 个 demo 命名空间的 Pod`)}</span>
      </div>
      {results.length > 0 && (
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="py-1 pr-2">Pod</th>
                <th className="w-32 py-1 pr-2">{t('持ち主', 'Owner', '所有者')}</th>
                <th className="w-16 py-1 pr-2">{t('結果', 'Result', '结果')}</th>
                <th className="py-1">{t('メッセージ', 'Message', '消息')}</th>
              </tr>
            </thead>
            <tbody>
              {results.map((r) => (
                <tr key={r.pod} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2 font-mono">{r.pod}</td>
                  <td className="py-1 pr-2">{r.owner}</td>
                  <td className="py-1 pr-2">
                    <Badge color={r.code === 201 ? 'green' : 'red'}>{r.code ?? '—'}</Badge>
                  </td>
                  <td className="py-1 font-mono break-all text-slate-700">{r.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {entries.length > 0 && <SequenceDiagram entries={entries} />}
    </div>
  );
}

export function Maintenance() {
  const cluster = useCluster();
  const cordon = useRun();
  const scale = useRun();
  const [scaleTo, setScaleTo] = useState(6);
  const pdbRun = useRun();
  const [minAvailable, setMinAvailable] = useState(3);
  const evict = useRun();
  const [evictPresetId, setEvictPresetId] = useState('blocked');
  const evictPreset = EVICT_PRESETS.find((p) => p.id === evictPresetId) ?? EVICT_PRESETS[0];
  const [evictSentOk, setEvictSentOk] = useState(false);
  const [victim, setVictim] = useState('');
  const noexec = useRun();
  const [msg, setMsg] = useState<string | null>(null);

  const web = getObject(cluster, 'Deployment', 'web');
  const pdb = getObject(cluster, 'PodDisruptionBudget', 'web');
  const worker1 = getObject(cluster, 'Node', 'worker-1');
  const worker2 = getObject(cluster, 'Node', 'worker-2');
  const webPods = listOf(cluster, 'Pod').filter((p) => p.metadata.labels?.app === 'web' && !p.metadata.deletionTimestamp);
  const victimName = webPods.some((p) => p.metadata.name === victim) ? victim : (webPods[0]?.metadata.name ?? '');
  const bare = getObject(cluster, 'Pod', 'ssd-pod');
  const pdbStatus = pdb?.status as { disruptionsAllowed?: number; currentHealthy?: number; desiredHealthy?: number; expectedPods?: number; conditions?: Array<{ type: string; status: string; reason?: string }> } | undefined;
  const pdbMin = (pdb?.spec as { minAvailable?: number | string } | undefined)?.minAvailable;

  const pdbExists = !!pdb;
  const pdbSpec = pdbExists
    ? kubeSpec({
        label: t(`PDB web を minAvailable ${minAvailable} に`, `Set PDB web minAvailable ${minAvailable}`, `将 PDB web 的 minAvailable 设为 ${minAvailable}`),
        method: 'PATCH',
        path: kpath(RES.pdbs, 'web'),
        contentType: CT.merge,
        params: [{ key: 'fieldManager', value: 'playground' }],
        body: { spec: { minAvailable } },
      })
    : kubeSpec({
        label: t(`PDB web (minAvailable ${minAvailable}) を作成`, `Create PDB web (minAvailable ${minAvailable})`, `创建 PDB web（minAvailable ${minAvailable}）`),
        method: 'POST',
        path: kpath(RES.pdbs),
        params: [{ key: 'fieldManager', value: 'playground' }],
        body: { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', metadata: { name: 'web' }, spec: { minAvailable, selector: { matchLabels: { app: 'web' } } } },
      });

  const action = async (label: string, run: () => Promise<unknown>) => {
    setMsg(null);
    try {
      await run();
    } catch (err) {
      setMsg(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const createBare = () =>
    action('ssd-pod', () =>
      send(
        kubeSpec({
          label: t('素の Pod ssd-pod を worker-1 に作成', 'Create bare Pod ssd-pod on worker-1', '在 worker-1 上创建独立 Pod ssd-pod'),
          method: 'POST',
          path: kpath(RES.pods),
          params: [{ key: 'fieldManager', value: 'playground' }],
          body: {
            apiVersion: 'v1',
            kind: 'Pod',
            metadata: { name: 'ssd-pod', labels: { app: 'ssd-pod' } },
            spec: { terminationGracePeriodSeconds: 1, nodeSelector: { disktype: 'ssd' }, containers: [{ name: 'whoami', image: DEMO_IMAGE, args: ['--port=8080'], resources: { requests: { cpu: '10m' } } }] },
          },
        }),
      ),
    );

  const nodeTaints = (n: K8sObject | undefined) => (n?.spec?.taints ?? []).map(taintText).join(', ') || '—';

  return (
    <Page
      title={t('ノードの保守 (cordon / drain / PDB)', 'Node maintenance (cordon / drain / PDB)', '节点维护（cordon、drain 和 PDB）')}
      lead={t(
        <>
          <p>ノードを再起動したいとき、Pod を「止めずに」どかすには 3 つの部品が協力します。</p>
          <ul>
            <li>
              <strong>cordon</strong> — 新しい Pod を置かない
            </li>
            <li>
              <strong>Eviction API</strong> — Pod を 1 つずつ安全に退避
            </li>
            <li>
              <strong>PodDisruptionBudget</strong> — 同時にいくつまで減ってよいか
            </li>
          </ul>
          <p>どれも API オブジェクトへの書き込みで、反応するのは別々のコントローラです。最後に、もっと乱暴な NoExecute taint で Pod が追い出される様子も見ます。</p>
        </>,
        <>
          <p>To reboot a node without taking the app down, three parts cooperate:</p>
          <ul>
            <li>
              <strong>cordon</strong> — place no new Pods
            </li>
            <li>
              the <strong>Eviction API</strong> — move Pods out one by one, safely
            </li>
            <li>
              the <strong>PodDisruptionBudget</strong> — how many may be down at once
            </li>
          </ul>
          <p>Each is just a write to an API object, and separate controllers react to it. Finally you watch a blunter tool, a NoExecute taint, push Pods out.</p>
        </>,
        <>
          <p>重启节点前，可以先停止向该节点调度，再逐个驱逐 Pod，避免应用中断。</p>
          <ul>
            <li>
              <strong>cordon</strong> 禁止在该节点调度新 Pod
            </li>
            <li>
              <strong>Eviction API</strong> 逐个驱逐 Pod
            </li>
            <li>
              <strong>PodDisruptionBudget</strong> 限制同时不可用的 Pod 数量
            </li>
          </ul>
          <p>各项变更均通过 API 提交，再由相应的组件处理。最后观察 NoExecute 污点如何触发对运行中 Pod 的驱逐。</p>
        </>,
      )}
    >
      <RequireWeb why={t('退避や再配置される Pod として、Deployment web (3 レプリカ) を使います。', 'Deployment web (3 replicas) provides the Pods that get evicted and rescheduled.', '本实验驱逐 Deployment web（3 个副本）的 Pod，并观察替代 Pod 的调度结果。')} />
      <NodeSeedDiff />
      <ClusterBoard filter={(p) => p.metadata.labels?.app === 'web' || p.metadata.name === 'ssd-pod'} title={t('web と ssd-pod (ライブ)', 'web and ssd-pod (live)', 'web 和 ssd-pod（实时）')} />
      {msg && <Callout kind="danger">{msg}</Callout>}

      <Step n={1} title={t('cordon: 新しい Pod を置かせない', 'Cordon: no new Pods here', '禁止向此节点调度新 Pod（cordon）')} done={!!worker2?.spec?.unschedulable}>
        <Expectation ok>
          {t(
            '200。spec.unschedulable=true になり、約 2 秒以内に node controller が taint node.kubernetes.io/unschedulable:NoSchedule (timeAdded 付き) を足す。動いている Pod はそのまま',
            '200. spec.unschedulable becomes true and within ~2 s the node controller adds the taint node.kubernetes.io/unschedulable:NoSchedule (with timeAdded). Running Pods stay',
            '200。spec.unschedulable 变为 true。约 2 秒内，节点控制器添加污点 node.kubernetes.io/unschedulable:NoSchedule，并设置 timeAdded。已经运行的 Pod 会留在该节点',
          )}
        </Expectation>
        <HttpExchange spec={cordonSpec('worker-2', true)} runId={cordon.runId} sendLabel={t('cordon (PATCH)', 'Cordon (PATCH)', '禁止调度（PATCH）')} onResponse={cordon.finish} />
        {cordon.last && <ResultSummary entry={cordon.last.entry} expectOk />}
        <p className="text-xs text-slate-600">
          worker-2: unschedulable <Badge color={worker2?.spec?.unschedulable ? 'amber' : 'slate'}>{String(!!worker2?.spec?.unschedulable)}</Badge> · taints <span className="font-mono">{nodeTaints(worker2)}</span>
        </p>
        <p className="text-sm text-slate-600">
          {t('ここで web を増やすと、新しい Pod は worker-2 を避けて置かれます (スケジューラは unschedulable の taint をフィルタで落とす)。', 'Scale web up now: the new Pods avoid worker-2 (the scheduler filters it out by the unschedulable taint).', '增加 web 的副本数。调度器会根据 unschedulable 污点过滤掉 worker-2，因此新增 Pod 会调度到其他节点。')}
        </p>
        <Field label="replicas">
          <input type="number" min={1} max={8} className={`${inputBase} w-24`} value={scaleTo} onChange={(e) => setScaleTo(Number(e.target.value))} />
        </Field>
        <HttpExchange
          spec={kubeSpec({
            label: t(`web を ${scaleTo} レプリカに`, `Scale web to ${scaleTo}`, `将 web 的副本数调整为 ${scaleTo}`),
            method: 'PATCH',
            path: kpath(RES.deployments, 'web', 'scale'),
            contentType: CT.merge,
            params: [{ key: 'fieldManager', value: 'playground' }],
            body: { spec: { replicas: scaleTo } },
          })}
          runId={scale.runId}
          disabled={!web}
          sendLabel={t('scale (PATCH)', 'Scale (PATCH)', '调整副本数（PATCH）')}
          onResponse={scale.finish}
        />
        {scale.last && <ChangeFeed since={scale.last.since} kinds={['Pod', 'Event']} title={t('scale のあとに見えた変化 (Scheduled の行き先に注目)', 'Changes after scaling (look where Scheduled goes)', '扩缩容后的变更（查看 Scheduled 事件中的目标节点）')} />}
        <HttpExchange spec={cordonSpec('worker-2', false)} runId={cordon.runId} sendLabel={t('uncordon (PATCH)', 'Uncordon (PATCH)', '恢复调度（PATCH）')} onResponse={cordon.finish} />
        <Note>{t('次の Step の数字を実測と合わせるため、web は 3 レプリカに戻しておいてください。', 'Scale web back to 3 so the next step matches the measured numbers.', '将 web 的副本数改回 3，使下一步的配置与实测一致。')}</Note>
      </Step>

      <Step n={2} title={t('PodDisruptionBudget と Eviction API', 'PodDisruptionBudget and the Eviction API', 'PodDisruptionBudget 和 Eviction API')} done={!!pdb}>
        <Field label="minAvailable" hint={t('PDB があれば PATCH、なければ POST になる', 'PATCH if the PDB exists, otherwise POST', 'PDB 已存在时用 PATCH 更新，否则用 POST 创建')}>
          <div className="flex gap-2">
            {[3, 2].map((n) => (
              <Button key={n} small variant={minAvailable === n ? 'primary' : 'secondary'} onClick={() => setMinAvailable(n)}>
                {n}
              </Button>
            ))}
          </div>
        </Field>
        <Expectation ok>
          {t(
            'web 3 Pod に minAvailable 3 なら disruption-controller が status を {disruptionsAllowed: 0, currentHealthy: 3, desiredHealthy: 3, expectedPods: 3} にし、条件 DisruptionAllowed False reason InsufficientPods',
            'With 3 web Pods and minAvailable 3, disruption-controller sets status {disruptionsAllowed: 0, currentHealthy: 3, desiredHealthy: 3, expectedPods: 3} and condition DisruptionAllowed False reason InsufficientPods',
            '有 3 个 web Pod 且 minAvailable 为 3 时，disruption-controller 写入 status {disruptionsAllowed: 0, currentHealthy: 3, desiredHealthy: 3, expectedPods: 3}。DisruptionAllowed 条件为 False，reason 为 InsufficientPods',
          )}
        </Expectation>
        <HttpExchange spec={pdbSpec} runId={pdbRun.runId} sendLabel={pdbExists ? t('変更 (PATCH)', 'Change (PATCH)', '更新（PATCH）') : t('作成 (POST)', 'Create (POST)', '创建（POST）')} onResponse={pdbRun.finish} />
        {pdbRun.last && <ResultSummary entry={pdbRun.last.entry} expectOk />}
        {pdb && (
          <Card>
            <h3 className="mb-1 text-sm font-semibold">{t('PDB web の status (ライブ)', 'PDB web status (live)', 'PDB web 的状态（实时）')}</h3>
            <div className="flex flex-wrap gap-2 font-mono text-xs">
              <Badge color="indigo">minAvailable {String(pdbMin)}</Badge>
              <Badge color={pdbStatus?.disruptionsAllowed ? 'green' : 'red'}>disruptionsAllowed {pdbStatus?.disruptionsAllowed ?? '—'}</Badge>
              <Badge>currentHealthy {pdbStatus?.currentHealthy ?? '—'}</Badge>
              <Badge>desiredHealthy {pdbStatus?.desiredHealthy ?? '—'}</Badge>
              <Badge>expectedPods {pdbStatus?.expectedPods ?? '—'}</Badge>
              {pdbStatus?.conditions?.map((c) => (
                <Badge key={c.type}>
                  {c.type} {c.status} {c.reason}
                </Badge>
              ))}
            </div>
          </Card>
        )}

        <PresetPicker presets={EVICT_PRESETS} value={evictPresetId} onChange={setEvictPresetId} />
        <Expectation ok={evictPreset.ok}>{tr(evictPreset.explain)}</Expectation>
        {pdb && String(pdbMin) !== (evictPreset.id === 'blocked' ? '3' : '2') && (
          <Callout kind="warn">{t(`いまの PDB は minAvailable ${String(pdbMin)} です。上で切り替えて送ってから試してください。`, `The PDB currently has minAvailable ${String(pdbMin)}. Switch it above and send first.`, `当前 PDB 的 minAvailable 为 ${String(pdbMin)}。请先在上方切换设置并发送请求。`)}</Callout>
        )}
        {web && (web.spec?.replicas ?? 3) !== 3 && (
          <Callout kind="warn">
            {t(
              `いま web は ${web.spec?.replicas} レプリカです。minAvailable 3 でも Ready な Pod が 3 より多ければ disruptionsAllowed が 1 以上になり、退避は通ります (429 にはならない)。実測と同じ結果にするなら、Step 1 の replicas を 3 にして scale を送ってから試してください。`,
              `web has ${web.spec?.replicas} replicas right now. With more than 3 ready Pods, minAvailable 3 still leaves disruptionsAllowed ≥ 1, so the eviction goes through (no 429). To reproduce the measured result, set replicas to 3 in Step 1 and send the scale first.`,
              `web 当前有 ${web.spec?.replicas} 个副本。如果有超过 3 个 Pod 处于 Ready，minAvailable 为 3 时仍满足 disruptionsAllowed ≥ 1，驱逐会成功。要复现实测的 429，请先在第 1 步将 replicas 设为 3，再发送扩缩容请求。`,
            )}
          </Callout>
        )}
        {webPods.length > 0 && (
          <Field label={t('退避する Pod', 'Pod to evict', '要驱逐的 Pod')}>
            <Select value={victimName} onChange={setVictim} options={webPods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${p.spec?.nodeName ?? 'Pending'})` }))} />
          </Field>
        )}
        <HttpExchange
          spec={evictionSpec(victimName || '(none)')}
          runId={evict.runId}
          disabled={!victimName}
          sendLabel={t('退避 (POST eviction)', 'Evict (POST eviction)', '驱逐（POST eviction）')}
          onResponse={(e) => {
            setEvictSentOk(evictPreset.ok);
            evict.finish(e);
          }}
        />
        {evict.last && <ResultSummary entry={evict.last.entry} expectOk={evictSentOk} />}
        {evict.entries.length > 0 && <SequenceDiagram entries={evict.entries} />}
        <Note>
          {t(
            'DELETE と違い、Eviction は PDB を確かめてから消す「お伺い付きの削除」。429 は「いまは駄目、あとで再試行して」という意味。',
            'Unlike DELETE, an eviction is a “polite delete” that checks the PDB first. 429 means “not now, retry later”.',
            '驱逐会先检查 PDB。返回 429 表示暂时无法驱逐，可以稍后重试。',
          )}
        </Note>
        {pdb && (
          <Button small variant="danger" onClick={() => void action('PDB', () => send(kubeSpec({ label: t('PDB web を削除', 'Delete PDB web', '删除 PDB web'), method: 'DELETE', path: kpath(RES.pdbs, 'web') })))}>
            {t('PDB web を削除', 'Delete PDB web', '删除 PDB web')}
          </Button>
        )}
      </Step>

      <Step n={3} title={t('drain = cordon + 全 Pod の退避', 'Drain = cordon + evict every Pod', '腾空节点（cordon 后逐个驱逐 Pod）')}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              <code>kubectl drain</code> も中身は同じ考え方で、ノードを cordon してから Pod を <strong>Eviction API</strong> で 1 つずつ退避します。このボタンは worker-2 に対してそれを playground から行い、Pod ごとの結果を並べます。
            </>,
            <>
              <code>kubectl drain</code> works on the same idea: cordon the node, then evict its Pods one by one through the <strong>Eviction API</strong>. This button does that for worker-2 from the playground and lists the
              result per Pod.
            </>,
            <>
              <code>kubectl drain</code> 先禁止向该节点调度新 Pod，再通过 <strong>Eviction API</strong> 逐个驱逐节点上的 Pod。点击此按钮可在实验环境中腾空 worker-2，并查看每个 Pod 的驱逐结果。
            </>,
          )}
        </p>
        <Points
          items={[
            t('PDB があれば一部が 429 で止まる', 'With a PDB some evictions stop with 429', '有 PDB 时，部分驱逐请求可能返回 429'),
            t('持ち主 (ReplicaSet) のない素の Pod は、退避されると二度と作り直されない', 'A bare Pod without an owner (ReplicaSet) is never recreated once evicted', '没有 ReplicaSet 等所有者的独立 Pod 在驱逐后不会自动重建'),
          ]}
        />
        <DrainTool />
      </Step>

      <Step n={4} title={t('NoExecute taint: 動いている Pod も追い出す', 'NoExecute taint: evict running Pods too', 'NoExecute 污点也会驱逐已经运行的 Pod')} done={!bare && !!worker1?.spec?.taints?.some((x) => x.effect === 'NoExecute')}>
        <p className="text-sm text-slate-600">{t('まず worker-1 に素の Pod を 1 つ置きます (nodeSelector disktype=ssd)。', 'First put one bare Pod on worker-1 (nodeSelector disktype=ssd).', '先在 worker-1 上创建一个独立 Pod（nodeSelector disktype=ssd）。')}</p>
        <div className="flex items-center gap-2">
          <Button small variant="secondary" disabled={!!bare} onClick={() => void createBare()}>
            {t('素の Pod ssd-pod を作る', 'Create bare Pod ssd-pod', '创建独立 Pod ssd-pod')}
          </Button>
          {bare && (
            <span className="text-xs text-slate-600">
              ssd-pod: {bare.spec?.nodeName ?? 'Pending'} · {podStatusText(bare)}
            </span>
          )}
        </div>
        <Expectation ok>
          {t(
            '200。taint-eviction-controller が TaintManagerEviction "Marking for deletion Pod demo/ssd-pod" と "Marking for deletion Pod demo/web-…" を出す。素の ssd-pod は消えたまま、web の Pod は ReplicaSet が worker-2 に作り直す',
            '200. taint-eviction-controller emits TaintManagerEviction "Marking for deletion Pod demo/ssd-pod" and "Marking for deletion Pod demo/web-…". The bare ssd-pod is gone for good; the ReplicaSet recreates the web Pods on worker-2',
            '200。taint-eviction-controller 发出 TaintManagerEviction "Marking for deletion Pod demo/ssd-pod" 和 "Marking for deletion Pod demo/web-…"。独立 Pod ssd-pod 不会自动重建。ReplicaSet 会在 worker-2 上重建 web Pod',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('worker-1 に taint maintenance=true:NoExecute', 'Taint worker-1 maintenance=true:NoExecute', '为 worker-1 添加污点 maintenance=true:NoExecute'),
            method: 'PATCH',
            path: kpath(RES.nodes, 'worker-1'),
            contentType: CT.merge,
            params: [{ key: 'fieldManager', value: 'playground' }],
            body: { spec: { taints: [{ key: 'maintenance', value: 'true', effect: 'NoExecute' }] } },
          })}
          runId={noexec.runId}
          sendLabel={t('taint を付ける (PATCH)', 'Add taint (PATCH)', '添加污点（PATCH）')}
          onResponse={noexec.finish}
        />
        {noexec.last && <ResultSummary entry={noexec.last.entry} expectOk />}
        <p className="text-xs text-slate-600">
          {t('worker-1 taints: ', 'worker-1 taints: ', 'worker-1 的污点：')}<span className="font-mono">{nodeTaints(worker1)}</span>
        </p>
        {noexec.entries.length > 0 && <SequenceDiagram entries={noexec.entries} />}
        {noexec.last && <ChangeFeed since={noexec.last.since} kinds={['Pod', 'Event', 'Node']} title={t('taint のあとに見えた変化', 'Changes after the taint', '添加污点后的变更')} />}
        <Button small variant="secondary" onClick={() => void action('nodes/reset', () => adminApi('nodes/reset', 'POST'))}>
          {t('taint を seed に戻す', 'Reset taints to seed', '恢复初始污点配置')}
        </Button>
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean', '错误原因与处理方法')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-64 py-1 pr-2">{t('エラー (実測)', 'Error (measured)', '错误（实测）')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '处理方法')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">429 {PDB_MSG}</td>
                <td className="py-1.5 pr-2">{t(`退避すると PDB を割る (cause: "${PDB_CAUSE}")`, `Evicting would break the PDB (cause: "${PDB_CAUSE}")`, `驱逐会超出 PDB 允许的范围。原因是 "${PDB_CAUSE}"`)}</td>
                <td className="py-1.5">{t('レプリカを増やす、minAvailable を下げる、または他の Pod が Ready になるのを待って再試行', 'Add replicas, lower minAvailable, or retry once other Pods are Ready', '增加副本数、降低 minAvailable，或等待其他 Pod 进入 Ready 后重试')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことを', 'The same with kubectl', '用 kubectl 执行相同操作')}>
        <ul>
          <li>
            <code>kubectl cordon worker-2</code> / <code>kubectl uncordon worker-2</code>
          </li>
          <li>
            <code>kubectl drain worker-2 --ignore-daemonsets</code> — {t('Eviction API で退避する', 'evicts through the Eviction API', '通过 Eviction API 驱逐 Pod')}
          </li>
          <li>
            <code>kubectl -n demo create pdb web --selector=app=web --min-available=3</code> / <code>kubectl -n demo get pdb web</code>
          </li>
          <li>
            <code>kubectl taint node worker-1 maintenance=true:NoExecute</code> / <code>kubectl taint node worker-1 maintenance-</code>
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/nodes/scheduling', label: t('スケジューリング', 'Scheduling', '调度'), why: t('taint と toleration の基本', 'taint and toleration basics', '污点和容忍度的基础知识') },
          { to: '/nodes/failure', label: t('ノード障害', 'Node failure', '节点故障'), why: t('計画外にノードが消えたとき', 'when a node disappears unplanned', '节点意外停止响应时的变化') },
          { to: '/labels/ownership', label: t('所有と養子縁組', 'Ownership and adoption', '属主关系与收养'), why: t('素の Pod が作り直されない理由', 'why bare Pods are not recreated', '独立 Pod 被删除后为何不会自动重建') },
        ]}
      />
    </Page>
  );
}
