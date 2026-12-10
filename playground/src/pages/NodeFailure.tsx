import { useEffect, useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { NodeSeedDiff } from '../components/NodeSeedDiff';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { Badge, Button, Callout, Card, CopyButton, Expectation, Page, Section, Step, useNow } from '../components/ui';
import { getObject, listOf, nodeReady, podStatusText, taintText, useCluster, type K8sObject } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { kpath, kubeSpec, RES, webDeployment } from '../lib/kube';
import { Link } from '../lib/router';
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
  { id: 'lease', expected: { ja: 't≈0〜10 s', en: 't≈0–10 s' }, what: { ja: 'worker-2 の Lease の renewTime が止まる (15 秒以上古い)', en: 'worker-2’s Lease renewTime stops (older than 15 s)' } },
  {
    id: 'notReady',
    expected: { ja: '最後の renew から ≈50 s', en: '≈50 s after the last renew' },
    what: { ja: 'Ready が True でなくなる (実測: Unknown / NodeStatusUnknown)。node-controller の NodeNotReady Event', en: 'Ready is no longer True (measured: Unknown / NodeStatusUnknown). node-controller NodeNotReady Event' },
  },
  { id: 'taint', expected: { ja: '同時', en: 'same time' }, what: { ja: 'taint node.kubernetes.io/unreachable (NoSchedule と NoExecute) が付く', en: 'taints node.kubernetes.io/unreachable (NoSchedule and NoExecute) appear' } },
  {
    id: 'terminating',
    expected: { ja: 'taint の +30 s', en: 'taint +30 s' },
    what: { ja: 'fast の Pod に TaintManagerEviction → Terminating のまま止まる', en: 'fast Pods get TaintManagerEviction → stuck Terminating' },
  },
  { id: 'replacement', expected: { ja: '同時', en: 'same time' }, what: { ja: 'fast の代わりの Pod が別ノード (worker-1) に置かれる', en: 'replacement fast Pods are scheduled on another node (worker-1)' } },
  { id: 'ready', expected: { ja: 'unpause の数秒後', en: 'seconds after unpause' }, what: { ja: 'Terminating の Pod が消え、Ready=True に戻る (NodeReady)', en: 'Terminating Pods vanish and Ready=True again (NodeReady)' } },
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
            <div className="mb-1 flex items-center gap-2">
              <span className="font-mono text-sm font-semibold">{n.metadata.name}</span>
              <Badge color={ready?.status === 'True' ? 'green' : ready?.status === 'Unknown' ? 'amber' : 'red'}>
                Ready {ready?.status ?? '?'}
                {ready?.reason ? ` · ${ready.reason}` : ''}
              </Badge>
            </div>
            <div className="text-xs">
              {t('Lease 更新から', 'Lease renewed')}{' '}
              <span className={`font-mono font-semibold ${stale ? 'text-rose-700' : 'text-slate-800'}`}>{leaseAge === undefined ? '—' : `${leaseAge}s`}</span>
              {t(' 前', ' ago')} <span className="text-slate-400">(leaseDurationSeconds {lease?.spec?.leaseDurationSeconds ?? '—'})</span>
            </div>
            <div className="mt-1 font-mono text-[11px] break-all text-slate-600">taints: {(n.spec?.taints ?? []).map(taintText).join(', ') || '—'}</div>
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
      await send(kubeSpec({ label: t('Deployment fast を削除', 'Delete Deployment fast'), method: 'DELETE', path: kpath(RES.deployments, 'fast') }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Page
      title={t('ノード障害とハートビート', 'Node failure and heartbeats')}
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
      )}
    >
      <RequireWeb why={t('既定の toleration (300 秒) の Pod として web を使い、fast (30 秒) と比べます。', 'web provides Pods with the default 300 s tolerations, to compare with fast (30 s).')} />
      <NodeSeedDiff />

      <Section title={t('心拍のライブ表示 (1 秒ごと)', 'Live heartbeats (every second)')}>
        <HeartbeatPanel />
        <p className="text-xs text-slate-500">
          {t(
            `各ノードの kubelet は kube-node-lease の Lease を約 10 秒ごとに更新する (leaseDurationSeconds 40)。${STALE_SECONDS} 秒より古いと赤くする。`,
            `Each kubelet renews its Lease in kube-node-lease about every 10 s (leaseDurationSeconds 40). Red when older than ${STALE_SECONDS} s.`,
          )}
        </p>
      </Section>

      <Step n={1} title={t('比較用に Deployment fast を作る', 'Create Deployment fast for comparison')} done={!!fast}>
        <Expectation ok>
          {t(
            '201。fast (4 レプリカ) は unreachable / not-ready の NoExecute を 30 秒だけ許容する。web の Pod には DefaultTolerationSeconds が同じ toleration を tolerationSeconds 300 で自動で足している',
            '201. fast (4 replicas) tolerates unreachable / not-ready NoExecute for only 30 s. web’s Pods got the same tolerations with tolerationSeconds 300, added automatically by DefaultTolerationSeconds',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('Deployment fast を作成', 'Create Deployment fast'),
            method: 'POST',
            path: kpath(RES.deployments),
            params: [{ key: 'fieldManager', value: 'playground' }],
            body: webDeployment({ name: 'fast', replicas: 4, podSpec: { tolerations: FAST_TOLERATIONS } }),
          })}
          runId={fastRun.runId}
          disabled={!!fast}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={fastRun.finish}
        />
        {fastRun.last && <ResultSummary entry={fastRun.last.entry} expectOk />}
        <ClusterBoard filter={(p) => ['web', 'fast'].includes(p.metadata.labels?.app ?? '')} title={t('web と fast (ライブ)', 'web and fast (live)')} />
      </Step>

      <Step n={2} title={t('worker-2 を一時停止する (ターミナルで)', 'Pause worker-2 (in a terminal)')} done={startedAt !== null}>
        <Callout kind="warn">
          {t(
            'ブラウザからはコンテナを止められません。リポジトリのディレクトリでターミナルから次を実行し、すぐ下のボタンを押してください。',
            'The browser cannot stop containers. Run this from a terminal in the repository directory, then press the button below.',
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
            {t('止めた (時計をスタート)', 'I paused it (start the clock)')}
          </Button>
          {startedAt !== null && (
            <Button variant="secondary" onClick={() => setStartedAt(null)}>
              {t('時計をリセット', 'Reset the clock')}
            </Button>
          )}
        </div>
        <Card>
          <h3 className="mb-2 text-sm font-semibold">
            {t('予想タイムライン (実測) と観測', 'Expected timeline (measured) vs observed')}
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
                  <span className="w-24 text-right font-mono">{at !== undefined && startedAt !== null ? t(`観測 t=${fmtElapsed(at - startedAt)}`, `seen t=${fmtElapsed(at - startedAt)}`) : '—'}</span>
                </li>
              );
            })}
          </ol>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>
              {t(
                'NotReady のあとも worker-2 の Pod は 1/1 Running と表示され続ける。API にあるのは kubelet が最後に書いた status で、ノードで実際に何が起きているかは API には分からない',
                'After NotReady, worker-2’s Pods keep showing 1/1 Running. The API holds the status the kubelet last wrote and cannot know what is really happening on the node',
              )}
            </li>
            <li>
              {t(
                'web の Pod (tolerationSeconds 300) は、5 分間止めていた実測では手つかずだった',
                'web’s Pods (tolerationSeconds 300) were untouched during the measured 5-minute pause',
              )}
            </li>
          </ul>
        </Card>
        <p className="text-sm text-slate-600">{t('観察が終わったら元に戻します:', 'When you are done, bring it back:')}</p>
        <div className="flex items-center gap-2 rounded bg-slate-900 px-3 py-2 font-mono text-sm text-slate-100">
          <span className="flex-1">docker compose unpause worker-2</span>
          <CopyButton text="docker compose unpause worker-2" />
        </div>
        <Expectation ok>
          {t(
            'unpause の約 1 秒後に kubelet が Terminating の Pod を Killing して消し、約 10 秒後に kubelet の NodeReady "Node worker-2 status is now: NodeReady"',
            'About 1 s after unpause the kubelet kills the Terminating Pods (Killing) and they disappear; about 10 s later the kubelet reports NodeReady "Node worker-2 status is now: NodeReady"',
          )}
        </Expectation>
        <ChangeFeed
          since={startedAt ?? undefined}
          kinds={['Node', 'Event', 'Pod']}
          title={t('Node / Event / Pod の変化 (時計スタート以降)', 'Node / Event / Pod changes (since the clock started)')}
        />
      </Step>

      <Section title={t('実測した Event', 'Measured Events')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-24 py-1 pr-2">{t('時刻', 'Time')}</th>
                <th className="w-48 py-1 pr-2">{t('誰', 'Who')}</th>
                <th className="py-1">reason / note</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {[
                ['07:40:18', 'kubelet (worker-2)', t('最後の Lease 更新', 'last Lease renewal')],
                ['07:41:10', 'node-controller', 'NodeNotReady "Node worker-2 status is now: NodeNotReady"'],
                ['07:41:10', 'node-controller', 'NodeNotReady (Pod) "Node is not ready"'],
                ['07:41:41', 'taint-eviction-controller', 'TaintManagerEviction "Marking for deletion Pod demo/fast-…"'],
                ['07:41:41', 'default-scheduler', t('代わりの fast Pod を worker-1 に Scheduled', 'replacement fast Pods Scheduled on worker-1')],
                ['07:45:27', t('(ターミナル)', '(terminal)'), 'docker compose unpause worker-2'],
                ['07:45:28', 'kubelet (worker-2)', t('Terminating の Pod を Killing', 'Killing the Terminating Pods')],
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

      <Section title={t('分散システムとして考える', 'Thinking of it as a distributed system')}>
        <Card>
          <ul className="list-disc space-y-2 pl-5 text-sm text-slate-700">
            <li>
              {t(
                '死んだのか遅いだけかは区別できない: 心拍が来ないことは「ノードが死んだ」「kubelet が遅い」「ネットワークが切れた」のどれとも合う。だから即座には動かず、Lease の期限を過ぎてから Unknown にし、さらに toleration の秒数だけ待つ',
                'Dead and slow look the same: missing heartbeats fit “the node died”, “the kubelet is slow” and “the network is cut”. So nothing happens at once: Ready turns Unknown only after the lease expires, and eviction waits another tolerationSeconds',
              )}
            </li>
            <li>
              {t(
                'Terminating が残る理由: Pod の削除は kubelet が「コンテナを止めた」と確認して初めて完了する。ノードと連絡が取れなければ確認できないので、API 上は Terminating のまま。ノードが分断されているだけならコンテナはまだ動いているかもしれない',
                'Why Terminating sticks: deleting a Pod completes only when the kubelet confirms the containers stopped. With the node unreachable nobody can confirm, so the API keeps it Terminating. If the node is merely partitioned, the containers may still be running',
              )}
            </li>
            <li>
              {t(
                'tolerationSeconds のトレードオフ: 短い (fast の 30 秒) と早く別ノードに作り直せるが、一時的な遅れでも Pod を動かしてしまい、分断中は古い Pod と新しい Pod が同時に動きうる。長い (既定の 300 秒) と誤判定は減るが、その間は Pod 数が足りない',
                'The tolerationSeconds trade-off: short (fast’s 30 s) recreates Pods elsewhere sooner but moves them on brief hiccups too, and during a partition old and new Pods may run at once. Long (the default 300 s) avoids false alarms but leaves you short of Pods meanwhile',
              )}
            </li>
          </ul>
        </Card>
      </Section>

      <Section title={t('後片付け', 'Cleanup')}>
        <div className="flex items-center gap-2">
          <Button variant="danger" small disabled={!fast} onClick={() => void deleteFast()}>
            {t('Deployment fast を削除', 'Delete Deployment fast')}
          </Button>
          {error && <span className="text-xs text-rose-700">{error}</span>}
        </div>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n kube-node-lease get leases -o custom-columns=NAME:.metadata.name,RENEW:.spec.renewTime</code>
          </li>
          <li>
            <code>kubectl get nodes -w</code> / <code>kubectl describe node worker-2</code> — {t('Conditions と Taints', 'Conditions and Taints')}
          </li>
          <li>
            <code>kubectl -n demo get pod -o jsonpath='{'{.items[0].spec.tolerations}'}'</code> — {t('既定で足された toleration (300 秒)', 'the default tolerations (300 s)')}
          </li>
          <li>
            <code>kubectl get events -A --field-selector reason=NodeNotReady</code>
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/nodes/maintenance">{t('ノードの保守', 'Node maintenance')}</Link> — {t('計画的にノードを空ける (cordon / drain / NoExecute)', 'emptying a node on purpose (cordon / drain / NoExecute)')}
          </li>
          <li>
            <Link to="/nodes/scheduling">{t('スケジューリング', 'Scheduling')}</Link> — {t('taint と toleration', 'taints and tolerations')}
          </li>
          <li>
            <Link to="/inspect/events">{t('Event を読む', 'Reading Events')}</Link>
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
