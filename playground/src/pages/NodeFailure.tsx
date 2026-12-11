import { useEffect, useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { NodeSeedDiff } from '../components/NodeSeedDiff';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { Badge, Button, Callout, Card, CopyButton, Expectation, Note, Page, Related, Section, Step, useNow } from '../components/ui';
import { getObject, listOf, nodeReady, podStatusText, taintText, useCluster, type K8sObject } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { kpath, kubeSpec, RES, webDeployment } from '../lib/kube';
import { useRun } from '../lib/trace';

const FAST_TOLERATIONS = [
  { key: 'node.kubernetes.io/unreachable', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 30 },
  { key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 30 },
];

const STALE_SECONDS = 15;

type MilestoneId = 'lease' | 'notReady' | 'taint' | 'terminating' | 'replacement' | 'ready';
type Milestone = { id: MilestoneId; expected: Text; what: Text };

/** 実測 (k3s v1.37.3): 最後の renew から ≈52 s で NotReady、その 31 s 後に fast の Pod が退避対象 */
const MILESTONES: Milestone[] = [
  { id: 'lease', expected: { ja: 't≈0〜10 s', en: 't≈0–10 s', 'zh-CN': 't≈0～10 秒' }, what: { ja: 'worker-2 の Lease の renewTime が止まる (15 秒以上古い)', en: 'worker-2’s Lease renewTime stops (older than 15 s)', 'zh-CN': 'worker-2 的 Lease 不再更新 renewTime（距最后一次更新超过 15 秒）' } },
  {
    id: 'notReady',
    expected: { ja: '最後の renew から ≈50 s', en: '≈50 s after the last renew', 'zh-CN': '最后一次续约后约 50 秒' },
    what: { ja: 'Ready が True でなくなる (実測: Unknown / NodeStatusUnknown)。node-controller の NodeNotReady Event', en: 'Ready is no longer True (measured: Unknown / NodeStatusUnknown). node-controller NodeNotReady Event', 'zh-CN': 'Ready 变为 Unknown（实测 reason 为 NodeStatusUnknown）。node-controller 发出 NodeNotReady 事件' },
  },
  { id: 'taint', expected: { ja: '同時', en: 'same time', 'zh-CN': '同一时间' }, what: { ja: 'taint node.kubernetes.io/unreachable (NoSchedule と NoExecute) が付く', en: 'taints node.kubernetes.io/unreachable (NoSchedule and NoExecute) appear', 'zh-CN': '节点新增 node.kubernetes.io/unreachable 污点，分别带有 NoSchedule 和 NoExecute 效果' } },
  {
    id: 'terminating',
    expected: { ja: 'taint の +30 s', en: 'taint +30 s', 'zh-CN': '添加污点后 30 秒' },
    what: { ja: 'fast の Pod に TaintManagerEviction → Terminating のまま止まる', en: 'fast Pods get TaintManagerEviction → stuck Terminating', 'zh-CN': 'fast Pod 收到 TaintManagerEviction 事件，随后停在 Terminating' },
  },
  { id: 'replacement', expected: { ja: '同時', en: 'same time', 'zh-CN': '同一时间' }, what: { ja: 'fast の代わりの Pod が別ノード (worker-1) に置かれる', en: 'replacement fast Pods are scheduled on another node (worker-1)', 'zh-CN': '替代 fast Pod 调度到另一节点（worker-1）' } },
  { id: 'ready', expected: { ja: 'unpause の数秒後', en: 'seconds after unpause', 'zh-CN': '解除暂停后几秒' }, what: { ja: 'Terminating の Pod が消え、Ready=True に戻る (NodeReady)', en: 'Terminating Pods vanish and Ready=True again (NodeReady)', 'zh-CN': '处于 Terminating 的 Pod 消失，Ready 恢复为 True（NodeReady）' } },
];

function leaseOf(leases: K8sObject[], node: string) {
  return leases.find((l) => l.spec?.holderIdentity === node || l.metadata.name === node);
}

function secondsSince(iso: string | undefined, now: number) {
  return iso ? Math.max(0, Math.round((now - Date.parse(iso)) / 1000)) : undefined;
}

/** ノードごとの心拍・Ready・taint・Pod を 1 秒ごとに */
function HeartbeatPanel() {
  const cluster = useCluster();
  const now = useNow(1000);
  const nodes = listOf(cluster, 'Node');
  const leases = listOf(cluster, 'Lease');
  const pods = listOf(cluster, 'Pod');
  return (
    <div className="grid gap-2 md:grid-cols-3">
      {nodes.map((n) => {
        const lease = leaseOf(leases, n.metadata.name);
        const leaseAge = secondsSince(lease?.spec?.renewTime, now);
        const stale = leaseAge !== undefined && leaseAge > STALE_SECONDS;
        const ready = n.status?.conditions?.find((c) => c.type === 'Ready');
        const onNode = pods.filter((p) => p.spec?.nodeName === n.metadata.name);
        return (
          <Card key={n.metadata.name} className={stale ? 'border-rose-300 bg-rose-50' : ''}>
            <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-mono text-sm font-semibold">{n.metadata.name}</span>
              <Badge color={ready?.status === 'True' ? 'green' : ready?.status === 'Unknown' ? 'amber' : 'red'}>
                Ready {ready?.status ?? '?'}
                {ready?.reason ? ` · ${ready.reason}` : ''}
              </Badge>
            </div>
            <div className="text-xs">
              {t('Lease 更新から', 'Lease renewed', 'Lease 上次续约于')}{' '}
              <span className={`font-mono font-semibold ${stale ? 'text-rose-700' : 'text-slate-800'}`}>{leaseAge === undefined ? '—' : `${leaseAge}s`}</span>
              {t(' 前', ' ago', ' 前')} <span className="text-slate-400">(leaseDurationSeconds {lease?.spec?.leaseDurationSeconds ?? '—'})</span>
            </div>
            <div className="mt-1 font-mono text-[11px] break-all text-slate-600">{t('taints: ', 'taints: ', '污点：')}{(n.spec?.taints ?? []).map(taintText).join(', ') || '—'}</div>
            <ul className="mt-1 space-y-0.5 text-[11px]">
              {onNode.map((p) => (
                <li key={p.metadata.name} className="flex gap-1 font-mono">
                  <span className="truncate">{p.metadata.name}</span>
                  <span className={podStatusText(p) === 'Terminating' ? 'text-rose-700' : 'text-slate-500'}>{podStatusText(p)}</span>
                </li>
              ))}
            </ul>
          </Card>
        );
      })}
    </div>
  );
}

export function NodeFailure() {
  const cluster = useCluster();
  const now = useNow(1000);
  const fastRun = useRun();
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [seen, setSeen] = useState<Partial<Record<MilestoneId, number>>>({});
  const [error, setError] = useState<string | null>(null);

  const fast = getObject(cluster, 'Deployment', 'fast');
  const worker2 = getObject(cluster, 'Node', 'worker-2');
  const lease2 = leaseOf(listOf(cluster, 'Lease'), 'worker-2');
  const pods = listOf(cluster, 'Pod');
  const fastPods = pods.filter((p) => p.metadata.labels?.app === 'fast');

  // いま観測できている状態 (構造で判定。文言は見ない)
  const leaseAge = secondsSince(lease2?.spec?.renewTime, now);
  const current: Record<MilestoneId, boolean> = {
    lease: leaseAge !== undefined && leaseAge > STALE_SECONDS,
    notReady: !!worker2 && nodeReady(worker2) !== 'True',
    taint: !!worker2?.spec?.taints?.some((x) => x.key === 'node.kubernetes.io/unreachable'),
    terminating: fastPods.some((p) => p.spec?.nodeName === 'worker-2' && !!p.metadata.deletionTimestamp),
    replacement:
      startedAt !== null && fastPods.some((p) => p.spec?.nodeName && p.spec.nodeName !== 'worker-2' && Date.parse(p.metadata.creationTimestamp ?? '') >= startedAt),
    ready: seen.notReady !== undefined && !!worker2 && nodeReady(worker2) === 'True',
  };
  const newlySeen = startedAt === null ? [] : MILESTONES.filter((m) => current[m.id] && seen[m.id] === undefined).map((m) => m.id);
  const newlyKey = newlySeen.join(',');

  useEffect(() => {
    if (!newlyKey) return;
    const at = Date.now();
    setSeen((prev) => {
      const next = { ...prev };
      for (const id of newlyKey.split(',') as MilestoneId[]) if (next[id] === undefined) next[id] = at;
      return next;
    });
  }, [newlyKey]);

  const fmtElapsed = (ms: number) => `${Math.round(ms / 1000)}s`;
  const deleteFast = async () => {
    setError(null);
    try {
      await send(kubeSpec({ label: t('Deployment fast を削除', 'Delete Deployment fast', '删除 Deployment fast'), method: 'DELETE', path: kpath(RES.deployments, 'fast') }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Page
      title={t('ノード障害とハートビート', 'Node failure and heartbeats', '节点故障与心跳')}
      lead={t(
        <>
          <p>
            ノードが止まったことを、コントロールプレーンは<strong>直接は知りません</strong>。分かるのは「kubelet からの心拍 (Lease の更新) が来なくなった」ことだけです。死んだのか、遅いだけか、ネットワークが切れただけか —
            区別できないので、Kubernetes はタイムアウトと taint で段階的に反応します。
          </p>
          <p>このページでは worker-2 を本当に一時停止し、心拍が止まってから Pod が別ノードで作り直されるまでの時刻を、実測の予想と並べて観察します。</p>
        </>,
        <>
          <p>
            The control plane <strong>never directly learns</strong> that a node died. All it sees is that the kubelet’s heartbeat (Lease renewals) stopped. Dead, slow or partitioned — it cannot tell, so Kubernetes reacts in stages,
            through timeouts and taints.
          </p>
          <p>Here you really pause worker-2 and watch the timeline from the last heartbeat to Pods being recreated elsewhere, next to the measured expectations.</p>
        </>,
        <>
          <p>
            kubelet 停止续约 Lease 时，<strong>控制平面只能看到心跳中断</strong>。节点宕机、响应缓慢或网络分区都可能造成心跳中断，因此 Kubernetes 依靠超时和污点分阶段处理。
          </p>
          <p>暂停 worker-2，按时间观察从最后一次心跳到其他节点重建 Pod 的过程，再与实测时间对照。</p>
        </>,
      )}
    >
      <RequireWeb why={t('既定の toleration (300 秒) の Pod として web を使い、fast (30 秒) と比べます。', 'web provides Pods with the default 300 s tolerations, to compare with fast (30 s).', 'web 的 Pod 使用默认的 300 秒容忍度，可与 fast 的 30 秒容忍度对比。')} />
      <NodeSeedDiff />

      <Section title={t('心拍のライブ表示 (1 秒ごと)', 'Live heartbeats (every second)', '实时心跳（每秒刷新）')}>
        <HeartbeatPanel />
        <Note>
          {t(
            `各ノードの kubelet は kube-node-lease の Lease を約 10 秒ごとに更新する (leaseDurationSeconds 40)。${STALE_SECONDS} 秒より古いと赤くする。`,
            `Each kubelet renews its Lease in kube-node-lease about every 10 s (leaseDurationSeconds 40). Red when older than ${STALE_SECONDS} s.`,
            `每个 kubelet 约每 10 秒在 kube-node-lease 命名空间中续约一次自己的 Lease（leaseDurationSeconds 为 40）。距上次续约超过 ${STALE_SECONDS} 秒时以红色显示。`,
          )}
        </Note>
      </Section>

      <Step n={1} title={t('比較用に Deployment fast を作る', 'Create Deployment fast for comparison', '创建 Deployment fast 以作对比')} done={!!fast}>
        <Expectation ok>
          {t(
            '201。fast (4 レプリカ) は unreachable / not-ready の NoExecute を 30 秒だけ許容する。web の Pod には DefaultTolerationSeconds が同じ toleration を tolerationSeconds 300 で自動で足している',
            '201. fast (4 replicas) tolerates unreachable / not-ready NoExecute for only 30 s. web’s Pods got the same tolerations with tolerationSeconds 300, added automatically by DefaultTolerationSeconds',
            '201。fast 有 4 个副本，对 unreachable 和 not-ready 的 NoExecute 污点仅容忍 30 秒。DefaultTolerationSeconds 为 web 的 Pod 自动添加相同的容忍度，tolerationSeconds 为 300',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('Deployment fast を作成', 'Create Deployment fast', '创建 Deployment fast'),
            method: 'POST',
            path: kpath(RES.deployments),
            params: [{ key: 'fieldManager', value: 'playground' }],
            body: webDeployment({ name: 'fast', replicas: 4, podSpec: { tolerations: FAST_TOLERATIONS } }),
          })}
          runId={fastRun.runId}
          disabled={!!fast}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={fastRun.finish}
        />
        {fastRun.last && <ResultSummary entry={fastRun.last.entry} expectOk />}
        <ClusterBoard filter={(p) => ['web', 'fast'].includes(p.metadata.labels?.app ?? '')} title={t('web と fast (ライブ)', 'web and fast (live)', 'web 和 fast（实时）')} />
      </Step>

      <Step n={2} title={t('worker-2 を一時停止する (ターミナルで)', 'Pause worker-2 (in a terminal)', '在终端中暂停 worker-2')} done={startedAt !== null}>
        <Callout kind="warn">
          {t(
            'ブラウザからはコンテナを止められません。リポジトリのディレクトリでターミナルから次を実行し、すぐ下のボタンを押してください。',
            'The browser cannot stop containers. Run this from a terminal in the repository directory, then press the button below.',
            '浏览器无法暂停容器。请在终端中进入仓库目录，运行下方命令，然后点击下方按钮开始计时。',
          )}
        </Callout>
        <div className="flex items-center gap-2 rounded bg-slate-900 px-3 py-2 font-mono text-sm text-slate-100">
          <span className="flex-1">docker compose pause worker-2</span>
          <CopyButton text="docker compose pause worker-2" />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={() => {
              setStartedAt(Date.now());
              setSeen({});
            }}
          >
            {t('止めた (時計をスタート)', 'I paused it (start the clock)', '已暂停，开始计时')}
          </Button>
          {startedAt !== null && (
            <Button variant="secondary" onClick={() => setStartedAt(null)}>
              {t('時計をリセット', 'Reset the clock', '重置计时')}
            </Button>
          )}
        </div>
        <Card>
          <h3 className="mb-2 text-sm font-semibold">
            {t('予想タイムライン (実測) と観測', 'Expected timeline (measured) vs observed', '对比实测时间线与本次观测结果')}
            {startedAt !== null && <span className="ml-2 font-mono text-slate-500">t = {fmtElapsed(now - startedAt)}</span>}
          </h3>
          <ol className="space-y-1.5 text-xs">
            {MILESTONES.map((m) => {
              const at = seen[m.id];
              return (
                <li key={m.id} className={`flex items-start gap-2 rounded px-2 py-1 ${at !== undefined ? 'bg-emerald-50' : ''}`}>
                  <span className="w-5">{at !== undefined ? '✅' : '⏳'}</span>
                  <span className="w-36 shrink-0 text-slate-500">{tr(m.expected)}</span>
                  <span className="flex-1">{tr(m.what)}</span>
                  <span className="w-24 text-right font-mono">{at !== undefined && startedAt !== null ? t(`観測 t=${fmtElapsed(at - startedAt)}`, `seen t=${fmtElapsed(at - startedAt)}`, `观测时间 t=${fmtElapsed(at - startedAt)}`) : '—'}</span>
                </li>
              );
            })}
          </ol>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>
              {t(
                'NotReady のあとも worker-2 の Pod は 1/1 Running と表示され続ける。API にあるのは kubelet が最後に書いた status で、ノードで実際に何が起きているかは API には分からない',
                'After NotReady, worker-2’s Pods keep showing 1/1 Running. The API holds the status the kubelet last wrote and cannot know what is really happening on the node',
                'worker-2 进入 NotReady 后，节点上的 Pod 仍显示 1/1 Running。API 服务器保留 kubelet 最后一次写入的状态，无法得知节点上的实际情况',
              )}
            </li>
            <li>
              {t(
                'web の Pod (tolerationSeconds 300) は、5 分間止めていた実測では手つかずだった',
                'web’s Pods (tolerationSeconds 300) were untouched during the measured 5-minute pause',
                '实测中，暂停 5 分钟期间，tolerationSeconds 为 300 的 web Pod 没有受到影响',
              )}
            </li>
          </ul>
        </Card>
        <p className="text-sm text-slate-600">{t('観察が終わったら元に戻します:', 'When you are done, bring it back:', '观察结束后，运行以下命令解除暂停。')}</p>
        <div className="flex items-center gap-2 rounded bg-slate-900 px-3 py-2 font-mono text-sm text-slate-100">
          <span className="flex-1">docker compose unpause worker-2</span>
          <CopyButton text="docker compose unpause worker-2" />
        </div>
        <Expectation ok>
          {t(
            'unpause の約 1 秒後に kubelet が Terminating の Pod を Killing して消し、約 10 秒後に kubelet の NodeReady "Node worker-2 status is now: NodeReady"',
            'About 1 s after unpause the kubelet kills the Terminating Pods (Killing) and they disappear; about 10 s later the kubelet reports NodeReady "Node worker-2 status is now: NodeReady"',
            '解除暂停约 1 秒后，kubelet 终止处于 Terminating 的 Pod（Killing），这些 Pod 随后消失。约 10 秒后，kubelet 报告 NodeReady "Node worker-2 status is now: NodeReady"',
          )}
        </Expectation>
        <ChangeFeed
          since={startedAt ?? undefined}
          kinds={['Node', 'Event', 'Pod']}
          title={t('Node / Event / Pod の変化 (時計スタート以降)', 'Node / Event / Pod changes (since the clock started)', '计时开始后的 Node、Event 和 Pod 变更')}
        />
      </Step>

      <Section title={t('実測した Event', 'Measured Events', '实测事件')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-24 py-1 pr-2">{t('時刻', 'Time', '时间')}</th>
                <th className="w-48 py-1 pr-2">{t('誰', 'Who', '来源')}</th>
                <th className="py-1">{t('reason / note', 'reason / note', 'reason 和说明')}</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {[
                ['07:40:18', 'kubelet (worker-2)', t('最後の Lease 更新', 'last Lease renewal', '最后一次 Lease 续约')],
                ['07:41:10', 'node-controller', 'NodeNotReady "Node worker-2 status is now: NodeNotReady"'],
                ['07:41:10', 'node-controller', 'NodeNotReady (Pod) "Node is not ready"'],
                ['07:41:41', 'taint-eviction-controller', 'TaintManagerEviction "Marking for deletion Pod demo/fast-…"'],
                ['07:41:41', 'default-scheduler', t('代わりの fast Pod を worker-1 に Scheduled', 'replacement fast Pods Scheduled on worker-1', '调度器将替代 fast Pod 调度到 worker-1，并发出 Scheduled 事件')],
                ['07:45:27', t('(ターミナル)', '(terminal)', '（终端）'), 'docker compose unpause worker-2'],
                ['07:45:28', 'kubelet (worker-2)', t('Terminating の Pod を Killing', 'Killing the Terminating Pods', '终止处于 Terminating 的 Pod（Killing）')],
                ['07:45:37', 'kubelet (worker-2)', 'NodeReady "Node worker-2 status is now: NodeReady"'],
              ].map(([time, who, note], i) => (
                <tr key={i} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2">{time}</td>
                  <td className="py-1 pr-2">{who}</td>
                  <td className="py-1 break-all text-slate-700">{note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Section title={t('分散システムとして考える', 'Thinking of it as a distributed system', '心跳中断时如何判断节点状态')}>
        <Card>
          <ul className="list-disc space-y-2 pl-5 text-sm text-slate-700">
            <li>
              {t(
                '死んだのか遅いだけかは区別できない: 心拍が来ないことは「ノードが死んだ」「kubelet が遅い」「ネットワークが切れた」のどれとも合う。だから即座には動かず、Lease の期限を過ぎてから Unknown にし、さらに toleration の秒数だけ待つ',
                'Dead and slow look the same: missing heartbeats fit “the node died”, “the kubelet is slow” and “the network is cut”. So nothing happens at once: Ready turns Unknown only after the lease expires, and eviction waits another tolerationSeconds',
                '节点宕机、kubelet 响应缓慢或网络中断都会造成心跳缺失。超过心跳监测的超时阈值后，Ready 才会变为 Unknown。驱逐还需等待 tolerationSeconds 指定的时间',
              )}
            </li>
            <li>
              {t(
                'Terminating が残る理由: Pod の削除は kubelet が「コンテナを止めた」と確認して初めて完了する。ノードと連絡が取れなければ確認できないので、API 上は Terminating のまま。ノードが分断されているだけならコンテナはまだ動いているかもしれない',
                'Why Terminating sticks: deleting a Pod completes only when the kubelet confirms the containers stopped. With the node unreachable nobody can confirm, so the API keeps it Terminating. If the node is merely partitioned, the containers may still be running',
                'Pod 删除要等 kubelet 确认容器已停止。节点无法访问时，API 服务器收不到确认，Pod 因而停在 Terminating。如果只是网络分区，容器可能仍在运行',
              )}
            </li>
            <li>
              {t(
                'tolerationSeconds のトレードオフ: 短い (fast の 30 秒) と早く別ノードに作り直せるが、一時的な遅れでも Pod を動かしてしまい、分断中は古い Pod と新しい Pod が同時に動きうる。長い (既定の 300 秒) と誤判定は減るが、その間は Pod 数が足りない',
                'The tolerationSeconds trade-off: short (fast’s 30 s) recreates Pods elsewhere sooner but moves them on brief hiccups too, and during a partition old and new Pods may run at once. Long (the default 300 s) avoids false alarms but leaves you short of Pods meanwhile',
                '较短的 tolerationSeconds（例如 fast 的 30 秒）能更快在其他节点重建 Pod，但短暂故障也可能触发迁移。网络分区期间，新旧 Pod 可能同时运行。延长容忍时间（如默认的 300 秒）可避免短暂故障触发迁移，但故障持续时会更久地缺少可用副本',
              )}
            </li>
          </ul>
        </Card>
      </Section>

      <Section title={t('後片付け', 'Cleanup', '清理')}>
        <div className="flex items-center gap-2">
          <Button variant="danger" small disabled={!fast} onClick={() => void deleteFast()}>
            {t('Deployment fast を削除', 'Delete Deployment fast', '删除 Deployment fast')}
          </Button>
          {error && <span className="text-xs text-rose-700">{error}</span>}
        </div>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 查看相同的数据')}>
        <ul>
          <li>
            <code>kubectl -n kube-node-lease get leases -o custom-columns=NAME:.metadata.name,RENEW:.spec.renewTime</code>
          </li>
          <li>
            <code>kubectl get nodes -w</code> / <code>kubectl describe node worker-2</code> — {t('Conditions と Taints', 'Conditions and Taints', '查看 Conditions（节点条件）和 Taints（污点）')}
          </li>
          <li>
            <code>kubectl -n demo get pod -o jsonpath='{'{.items[0].spec.tolerations}'}'</code> — {t('既定で足された toleration (300 秒)', 'the default tolerations (300 s)', '默认容忍度（300 秒）')}
          </li>
          <li>
            <code>kubectl get events -A --field-selector reason=NodeNotReady</code>
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/nodes/maintenance', label: t('ノードの保守', 'Node maintenance', '节点维护'), why: t('計画的にノードを空ける (cordon / drain / NoExecute)', 'emptying a node on purpose (cordon / drain / NoExecute)', '主动腾空节点（cordon、drain 和 NoExecute）') },
          { to: '/nodes/scheduling', label: t('スケジューリング', 'Scheduling', '调度'), why: t('taint と toleration', 'taints and tolerations', '污点和容忍度') },
          { to: '/inspect/events', label: t('Event を読む', 'Reading Events', '解读事件') },
        ]}
      />
    </Page>
  );
}
