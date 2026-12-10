import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { NodeSeedDiff } from '../components/NodeSeedDiff';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Page, Section, Step } from '../components/ui';
import { DEMO_IMAGE } from '../lib/catalog';
import { getObject, listOf, podStatusText, taintText, useCluster, type Change, type K8sObject } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, webDeployment, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
import { newRunId, useRun, watchSubject } from '../lib/trace';

const MSG_SELECTOR =
  "0/3 nodes are available: 1 node(s) had untolerated taint(s), 2 node(s) didn't match Pod's node affinity/selector. preemption: 0/3 nodes are available: 3 Preemption is not helpful for scheduling.";
const MSG_CPU = '0/3 nodes are available: 1 node(s) had untolerated taint(s), 2 Insufficient cpu. preemption: 0/3 nodes are available: 3 Preemption is not helpful for scheduling.';
const MSG_SPREAD =
  "0/3 nodes are available: 1 node(s) had untolerated taint(s), 2 node(s) didn't match pod anti-affinity rules. preemption: 0/3 nodes are available: 1 Preemption is not helpful for scheduling, 2 No preemption victims found for incoming pod.";
const MSG_TAINTED =
  "0/3 nodes are available: 1 node(s) didn't match Pod's node affinity/selector, 2 node(s) had untolerated taint(s). preemption: 0/3 nodes are available: 3 Preemption is not helpful for scheduling.";

const CP_TOLERATION = { key: 'node-role.kubernetes.io/control-plane', operator: 'Exists', effect: 'NoSchedule' };
const MAINT_TOLERATION = { key: 'maintenance', operator: 'Equal', value: 'true', effect: 'NoSchedule' };

/** sched-test の素の Pod (whoami / requests cpu 10m / 終了猶予 1 秒) */
function testPod(name: string, podSpec: Record<string, unknown> = {}, cpu = '10m'): Manifest {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, labels: { app: 'sched-test' } },
    spec: {
      terminationGracePeriodSeconds: 1,
      containers: [{ name: 'whoami', image: DEMO_IMAGE, args: ['--port=8080'], resources: { requests: { cpu } } }],
      ...podSpec,
    },
  };
}

type Preset = { id: string; ok: boolean; title: Text; explain: Text; manifest: () => Manifest };

const PRESETS: Preset[] = [
  {
    id: 'ssd',
    ok: true,
    title: { ja: 'nodeSelector disktype=ssd', en: 'nodeSelector disktype=ssd' },
    explain: { ja: '201。disktype=ssd のラベルを持つのは worker-1 だけなので、Pod は worker-1 で Running になる', en: '201. Only worker-1 has disktype=ssd, so the Pod runs on worker-1' },
    manifest: () => testPod('sched-ssd', { nodeSelector: { disktype: 'ssd' } }),
  },
  {
    id: 'gpu',
    ok: false,
    title: { ja: 'nodeSelector gpu=true (どのノードにもない)', en: 'nodeSelector gpu=true (no node has it)' },
    explain: {
      ja: `POST は 201 (保存はされる)。でも Pod は Pending のまま。default-scheduler の FailedScheduling: "${MSG_SELECTOR}"`,
      en: `POST returns 201 (it is stored), but the Pod stays Pending. default-scheduler FailedScheduling: "${MSG_SELECTOR}"`,
    },
    manifest: () => testPod('sched-gpu', { nodeSelector: { gpu: 'true' } }),
  },
  {
    id: 'cp',
    ok: false,
    title: { ja: 'control-plane を選ぶ (toleration なし)', en: 'Select control-plane (no toleration)' },
    explain: {
      ja: `Pending。control-plane は taint で拒み、ワーカー 2 台はラベルが合わない。メッセージは gpu のときと同じ: "${MSG_SELECTOR}"`,
      en: `Pending. control-plane rejects it by taint and the two workers do not match the label. Same message as gpu: "${MSG_SELECTOR}"`,
    },
    manifest: () => testPod('sched-cp', { nodeSelector: { 'node-role.kubernetes.io/control-plane': 'true' } }),
  },
  {
    id: 'cp-tol',
    ok: true,
    title: { ja: 'control-plane を選ぶ + toleration', en: 'Select control-plane + toleration' },
    explain: {
      ja: 'toleration {key node-role.kubernetes.io/control-plane, operator Exists, effect NoSchedule} があるので taint を許容でき、control-plane で Running になる',
      en: 'With the toleration {key node-role.kubernetes.io/control-plane, operator Exists, effect NoSchedule} the taint is tolerated and the Pod runs on control-plane',
    },
    manifest: () => testPod('sched-cp-tol', { nodeSelector: { 'node-role.kubernetes.io/control-plane': 'true' }, tolerations: [CP_TOLERATION] }),
  },
  {
    id: 'big',
    ok: false,
    title: { ja: 'requests cpu 64', en: 'requests cpu 64' },
    explain: {
      ja: `Pending。どのノードも allocatable cpu は 18。"${MSG_CPU}" — ワーカー 2 台は「2 Insufficient cpu」と数えられる`,
      en: `Pending. Every node reports 18 allocatable CPUs. "${MSG_CPU}" — the two workers count as "2 Insufficient cpu"`,
    },
    manifest: () => testPod('sched-big', {}, '64'),
  },
  {
    id: 'spread',
    ok: false,
    title: { ja: 'podAntiAffinity で 3 レプリカを別ノードへ', en: 'podAntiAffinity: 3 replicas on separate nodes' },
    explain: {
      ja: `Deployment spread (必須の podAntiAffinity, topologyKey kubernetes.io/hostname)。置けるワーカーは 2 台なので 2 Running + 1 Pending: "${MSG_SPREAD}"`,
      en: `Deployment spread (required podAntiAffinity, topologyKey kubernetes.io/hostname). Only two workers are usable, so 2 Running + 1 Pending: "${MSG_SPREAD}"`,
    },
    manifest: () =>
      webDeployment({
        name: 'spread',
        replicas: 3,
        readiness: false,
        podSpec: {
          terminationGracePeriodSeconds: 1,
          affinity: { podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ labelSelector: { matchLabels: { app: 'spread' } }, topologyKey: 'kubernetes.io/hostname' }] } },
        },
      }),
  },
];

const TAINT_PODS: Preset[] = [
  {
    id: 'tainted',
    ok: false,
    title: { ja: 'disktype=ssd (toleration なし)', en: 'disktype=ssd (no toleration)' },
    explain: { ja: `Pending: "${MSG_TAINTED}" — 今度は「taint が 2 台」「ラベル違いが 1 台」`, en: `Pending: "${MSG_TAINTED}" — now 2 nodes are tainted and 1 does not match` },
    manifest: () => testPod('sched-ssd-taint', { nodeSelector: { disktype: 'ssd' } }),
  },
  {
    id: 'tolerated',
    ok: true,
    title: { ja: 'disktype=ssd + toleration maintenance', en: 'disktype=ssd + toleration maintenance' },
    explain: { ja: 'toleration {maintenance, Equal, "true", NoSchedule} で taint を許容し、worker-1 で Running', en: 'The toleration {maintenance, Equal, "true", NoSchedule} tolerates the taint; the Pod runs on worker-1' },
    manifest: () => testPod('sched-ssd-tol', { nodeSelector: { disktype: 'ssd' }, tolerations: [MAINT_TOLERATION] }),
  },
];

const isTest = (p: K8sObject) => p.metadata.labels?.app === 'sched-test' || p.metadata.labels?.app === 'spread';

/** その Pod (名前、または spread の Pod なら Deployment 名の接頭辞) に関する Pod / Event の変化 */
function aboutPod(target: string) {
  const hit = (n: string) => n === target || (target === 'spread' && n.startsWith('spread-'));
  return (c: Change) => (c.kind === 'Pod' && hit(c.name)) || c.details.some((d) => d.what === 'event' && d.regarding.kind === 'Pod' && hit(d.regarding.name));
}

/** PodScheduled 条件と FailedScheduling の理由を見せる */
function WhyPanel({ target, since }: { target: string; since?: number }) {
  const cluster = useCluster();
  const pods = listOf(cluster, 'Pod').filter((p) => p.metadata.name === target || (target === 'spread' && p.metadata.labels?.app === 'spread'));
  return (
    <div className="space-y-2">
      <Card>
        <h3 className="mb-2 text-sm font-semibold">{t('PodScheduled 条件 (status.conditions のライブ値)', 'PodScheduled condition (live status.conditions)')}</h3>
        {pods.length === 0 && <p className="text-xs text-slate-400">{t(`Pod ${target} はまだ (もう) ありません`, `Pod ${target} does not exist (yet / any more)`)}</p>}
        <ul className="space-y-1.5 text-xs">
          {pods.map((p) => {
            const c = p.status?.conditions?.find((x) => x.type === 'PodScheduled');
            return (
              <li key={p.metadata.name} className="rounded border border-slate-100 p-2">
                <span className="font-mono font-semibold">{p.metadata.name}</span>{' '}
                <Badge color={p.spec?.nodeName ? 'green' : 'amber'}>{p.spec?.nodeName ? `spec.nodeName: ${p.spec.nodeName}` : 'Pending'}</Badge>{' '}
                <span className="text-slate-500">{podStatusText(p)}</span>
                {c && (
                  <div className="mt-1 font-mono text-[11px] break-all text-slate-700">
                    PodScheduled={c.status}
                    {c.reason ? ` reason=${c.reason}` : ''}
                    {c.message ? ` — ${c.message}` : ''}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </Card>
      <ChangeFeed since={since} kinds={['Pod', 'Event']} filter={aboutPod(target)} max={20} title={t(`${target} についての変化と Event (FailedScheduling / Scheduled)`, `Changes and Events about ${target} (FailedScheduling / Scheduled)`)} />
    </div>
  );
}

function Funnel() {
  const box = (x: number, w: number, label: string, sub: string, color: string) => (
    <g>
      <rect x={x} y={20} width={w} height={60} rx={8} fill={color} stroke="#94a3b8" />
      <text x={x + w / 2} y={45} textAnchor="middle" fontSize={13} fontWeight={600} fill="#1e293b">
        {label}
      </text>
      <text x={x + w / 2} y={65} textAnchor="middle" fontSize={10} fill="#475569">
        {sub}
      </text>
    </g>
  );
  const arrow = (x: number) => <path d={`M${x} 50 l18 0 m-6 -5 l6 5 l-6 5`} stroke="#64748b" fill="none" strokeWidth={1.5} />;
  return (
    <svg viewBox="0 0 640 100" className="w-full max-w-3xl">
      {box(0, 120, t('全ノード', 'All nodes'), '3', '#f1f5f9')}
      {arrow(124)}
      {box(146, 170, t('フィルタ', 'Filter'), t('taint・selector・リソース', 'taints · selector · resources'), '#fef3c7')}
      {arrow(320)}
      {box(342, 120, t('スコア', 'Score'), t('残りを順位付け', 'rank the rest'), '#e0e7ff')}
      {arrow(466)}
      {box(488, 150, t('バインド', 'Bind'), 'spec.nodeName', '#dcfce7')}
    </svg>
  );
}

function ErrorTable() {
  const rows: Array<[string, string, string]> = [
    ["N node(s) didn't match Pod's node affinity/selector", t('nodeSelector / nodeAffinity に合うラベルがない', 'No node has the labels the nodeSelector / nodeAffinity asks for'), t('Pod の selector を直すか、ノードにラベルを付ける', 'Fix the Pod’s selector, or label a node')],
    ['N node(s) had untolerated taint(s)', t('ノードの taint を Pod が許容していない', 'The Pod does not tolerate the node’s taint'), t('toleration を足す (意図した場合だけ) か taint を外す', 'Add a toleration (only if intended) or remove the taint')],
    ['N Insufficient cpu', t('requests が allocatable の残りを超える (使用率ではなく requests の合計で判断)', 'requests exceed what is left of allocatable (judged by summed requests, not usage)'), t('requests を下げる / ノードを足す', 'Lower requests / add nodes')],
    ["N node(s) didn't match pod anti-affinity rules", t('同じノードにもう相手の Pod がいる', 'A Pod it must avoid is already on that node'), t('レプリカを減らす、ノードを足す、preferred にする', 'Fewer replicas, more nodes, or use preferred')],
  ];
  return (
    <Card>
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-slate-200 text-left text-slate-500">
            <th className="w-72 py-1 pr-2">{t('メッセージの断片 (実測)', 'Message fragment (measured)')}</th>
            <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
            <th className="w-64 py-1">{t('対処', 'Fix')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([err, cause, fix]) => (
            <tr key={err} className="border-b border-slate-100 align-top">
              <td className="py-1.5 pr-2 font-mono">{err}</td>
              <td className="py-1.5 pr-2">{cause}</td>
              <td className="py-1.5">{fix}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

export function Scheduling() {
  const cluster = useCluster();
  const [presetId, setPresetId] = useState('ssd');
  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
  const create = useRun();
  const [sent, setSent] = useState<{ ok: boolean; target: string; kind: string } | null>(null);
  const fix = useRun();
  const taint = useRun();
  const [taintPresetId, setTaintPresetId] = useState('tainted');
  const taintPreset = TAINT_PODS.find((p) => p.id === taintPresetId) ?? TAINT_PODS[0];
  const taintPods = useRun();
  const [taintSent, setTaintSent] = useState<{ ok: boolean; target: string } | null>(null);
  const [cleaning, setCleaning] = useState(false);

  const testPods = listOf(cluster, 'Pod').filter(isTest);
  const spreadDeploy = getObject(cluster, 'Deployment', 'spread');
  const worker1 = getObject(cluster, 'Node', 'worker-1');
  const worker2 = getObject(cluster, 'Node', 'worker-2');
  const gpuPod = getObject(cluster, 'Pod', 'sched-gpu');
  const w1Tainted = !!worker1?.spec?.taints?.some((x) => x.key === 'maintenance' && x.effect === 'NoSchedule');

  const m = preset.manifest();
  const isDeploy = m.kind === 'Deployment';
  const createSpec = kubeSpec({
    label: t(`${m.kind} ${m.metadata.name} を作成`, `Create ${m.kind} ${m.metadata.name}`),
    method: 'POST',
    path: kpath(isDeploy ? RES.deployments : RES.pods),
    params: [{ key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される書き手の名前', 'The writer name recorded in managedFields') }],
    body: m,
  });
  const tm = taintPreset.manifest();

  const cleanup = async () => {
    setCleaning(true);
    const runId = newRunId();
    try {
      for (const p of testPods.filter((x) => x.metadata.labels?.app === 'sched-test')) {
        await send(kubeSpec({ label: t(`Pod ${p.metadata.name} を削除`, `Delete Pod ${p.metadata.name}`), method: 'DELETE', path: kpath(RES.pods, p.metadata.name) }), runId);
      }
      if (spreadDeploy) await send(kubeSpec({ label: t('Deployment spread を削除', 'Delete Deployment spread'), method: 'DELETE', path: kpath(RES.deployments, 'spread') }), runId);
    } finally {
      setCleaning(false);
    }
  };

  return (
    <Page
      title={t('どのノードに置くか (スケジューリング)', 'Where Pods go (scheduling)')}
      lead={t(
        <>
          <p>
            「ノード × Pod」の組み合わせが複雑に見えるのは、置き場所の判断に<strong>ノードのラベル・taint・空きリソース・他の Pod</strong> が絡むからです。でも判断するのは default-scheduler ただ 1 つで、やることは「Pending の Pod に
            spec.nodeName を書く」だけです。
          </p>
          <p>このページでは置けない Pod をわざと作り、スケジューラが残す理由 (ノードごとの内訳) を読み、Pod ではなくクラスタ側を直すと即座に置かれることを確かめます。</p>
        </>,
        <>
          <p>
            “Nodes × Pods” looks complex because placement depends on <strong>node labels, taints, free resources and other Pods</strong>. Yet a single component, default-scheduler, decides, and all it does is write spec.nodeName on
            Pending Pods.
          </p>
          <p>Here you create Pods that cannot be placed on purpose, read the reason the scheduler leaves (a per-node breakdown), and see that fixing the cluster instead of the Pod places it immediately.</p>
        </>,
      )}
    >
      <NodeSeedDiff />

      <Section title={t('スケジューラの仕事', 'What the scheduler does')}>
        <Card>
          <Funnel />
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>
              {t(
                'フィルタで置けないノードを落とし、残りをスコアで並べ、1 つ選んで binding (spec.nodeName を書く)。コンテナを動かすのはそのノードの kubelet で、スケジューラではない',
                'Filter out nodes that cannot take the Pod, score the rest, pick one and bind (write spec.nodeName). The node’s kubelet runs the container, not the scheduler',
              )}
            </li>
            <li>
              {t(
                '置けないときは Pod の PodScheduled=False (reason Unschedulable) と Event FailedScheduling に、「0/3 nodes are available:」に続けてノードごとの落ちた理由の数が並ぶ',
                'When nothing fits, PodScheduled=False (reason Unschedulable) and the FailedScheduling Event list "0/3 nodes are available:" followed by counts of why each node was filtered out',
              )}
            </li>
            <li>
              {t(
                '後半の "preemption: …" は、優先度の低い Pod を追い出せば置けるかの検討結果。このクラスタでは "Preemption is not helpful for scheduling" (追い出しても解決しない) や "No preemption victims found" になる',
                'The trailing "preemption: …" is whether evicting lower-priority Pods would help. Here it says "Preemption is not helpful for scheduling" or "No preemption victims found"',
              )}
            </li>
          </ul>
        </Card>
      </Section>

      <Step n={1} title={t('Pod を作って置き場所を見る', 'Create a Pod and see where it lands')} done={testPods.length > 0}>
        <div className="flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === presetId ? 'primary' : 'secondary'} onClick={() => setPresetId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        <HttpExchange
          spec={createSpec}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={(e) => {
            setSent({ ok: preset.ok, target: m.metadata.name, kind: m.kind });
            create.finish(e);
          }}
        />
        {create.last && sent && (
          <ResultSummary entry={create.last.entry} expectOk={create.last.entry.response?.status === 201}>
            {t(
              'POST が 201 でも置けるとは限らない。置けたかどうかは、このあとスケジューラが Pod の status と Event に書く。',
              'A 201 does not mean the Pod fits. Whether it was placed is written afterwards by the scheduler into the Pod status and Events.',
            )}
          </ResultSummary>
        )}
        {sent && <WhyPanel target={sent.target} since={create.last?.since} />}
        {/* 続けて送ると、前の Pod の kubelet の Event も同じ時間枠に入るので、いま作ったもの (Pod、または Deployment とその子) の行だけを描く */}
        {create.entries.length > 0 && (
          <SequenceDiagram
            entries={create.entries.filter((e) => {
              if (e.kind !== 'watch' || !sent) return true;
              const s = watchSubject(e) ?? '';
              return s === sent.target || (sent.kind === 'Deployment' && s.startsWith(`${sent.target}-`));
            })}
          />
        )}
        <ClusterBoard filter={isTest} title={t('sched-test / spread の Pod (ライブ)', 'sched-test / spread Pods (live)')} />
        <div className="flex items-center gap-2">
          <Button small variant="danger" disabled={cleaning || testPods.length === 0} onClick={() => void cleanup()}>
            {t('sched-test の Pod と Deployment spread を全部消す', 'Delete all sched-test Pods and Deployment spread')}
          </Button>
          <span className="text-xs text-slate-500">{t(`${testPods.length} 個`, `${testPods.length} Pods`)}</span>
        </div>
      </Step>

      <Step n={2} title={t('Pod ではなくクラスタを直す (ノードにラベル)', 'Fix the cluster instead of the Pod (label a node)')} done={worker2?.metadata.labels?.gpu === 'true'}>
        <Expectation ok>
          {t(
            '200。Step 1 の ❌ gpu=true の Pod (sched-gpu) が Pending なら、同じ秒のうちに Scheduled "Successfully assigned demo/… to worker-2" になる。スケジューラはノードの変化も watch していて、Pending の Pod を試し直す',
            '200. If the ❌ gpu=true Pod from Step 1 (sched-gpu) is Pending, it becomes Scheduled "Successfully assigned demo/… to worker-2" within the same second. The scheduler watches nodes too and retries Pending Pods',
          )}
        </Expectation>
        {!gpuPod && <Callout kind="info">{t('先に Step 1 で ❌ nodeSelector gpu=true の Pod を作っておくと、反応が見えます。', 'Create the ❌ nodeSelector gpu=true Pod in Step 1 first to see the reaction.')}</Callout>}
        <HttpExchange
          spec={kubeSpec({
            label: t('worker-2 に gpu=true を付ける', 'Label worker-2 gpu=true'),
            method: 'PATCH',
            path: kpath(RES.nodes, 'worker-2'),
            contentType: CT.merge,
            params: [{ key: 'fieldManager', value: 'playground' }],
            body: { metadata: { labels: { gpu: 'true' } } },
          })}
          runId={fix.runId}
          sendLabel={t('ラベルを付ける (PATCH)', 'Add label (PATCH)')}
          onResponse={fix.finish}
        />
        {fix.last && <ResultSummary entry={fix.last.entry} expectOk />}
        {fix.last && <WhyPanel target="sched-gpu" since={fix.last.since} />}
        {fix.entries.length > 0 && <SequenceDiagram entries={fix.entries} />}
        <p className="text-xs text-slate-500">
          {t(
            'ラベルを戻しても、もう置かれた Pod は動かない (nodeSelector はスケジュール時だけ見る)。戻すには上の「seed の値に戻す」。',
            'Removing the label again does not move the already-placed Pod (nodeSelector only matters at scheduling time). Use “Restore seed values” above to reset.',
          )}
        </p>
      </Step>

      <Step n={3} title={t('taint でノードを拒否させる', 'Make a node refuse Pods with a taint')} done={!!getObject(cluster, 'Pod', 'sched-ssd-tol')?.spec?.nodeName}>
        <Expectation ok>
          {t('200。worker-1 の spec.taints に maintenance=true:NoSchedule が入る。すでに動いている Pod はそのまま (NoSchedule は新しく置く Pod だけに効く)', '200. worker-1 gets spec.taints maintenance=true:NoSchedule. Running Pods stay (NoSchedule only affects new placements)')}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('worker-1 に taint maintenance=true:NoSchedule', 'Taint worker-1 maintenance=true:NoSchedule'),
            method: 'PATCH',
            path: kpath(RES.nodes, 'worker-1'),
            contentType: CT.merge,
            params: [{ key: 'fieldManager', value: 'playground' }],
            body: { spec: { taints: [{ key: 'maintenance', value: 'true', effect: 'NoSchedule' }] } },
          })}
          runId={taint.runId}
          sendLabel={t('taint を付ける (PATCH)', 'Add taint (PATCH)')}
          onResponse={taint.finish}
        />
        {taint.last && <ResultSummary entry={taint.last.entry} expectOk />}
        <p className="text-xs text-slate-500">
          {t('worker-1 の taint (ライブ): ', 'worker-1 taints (live): ')}
          <span className="font-mono">{(worker1?.spec?.taints ?? []).map(taintText).join(', ') || '—'}</span>
          {t(' — merge patch は配列を丸ごと置き換えるので、seed で taint のない worker-1 でだけ安全に使える', ' — a merge patch replaces the whole array, which is safe here only because worker-1 has no taints in the seed')}
        </p>
        <div className="flex flex-wrap gap-2">
          {TAINT_PODS.map((p) => (
            <Button key={p.id} small variant={p.id === taintPresetId ? 'primary' : 'secondary'} onClick={() => setTaintPresetId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={taintPreset.ok}>{tr(taintPreset.explain)}</Expectation>
        {!w1Tainted && <Callout kind="warn">{t('worker-1 にまだ taint がありません。先に上の PATCH を送ってください。', 'worker-1 is not tainted yet. Send the PATCH above first.')}</Callout>}
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${tm.metadata.name} を作成`, `Create Pod ${tm.metadata.name}`), method: 'POST', path: kpath(RES.pods), params: [{ key: 'fieldManager', value: 'playground' }], body: tm })}
          runId={taintPods.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={(e) => {
            setTaintSent({ ok: taintPreset.ok, target: tm.metadata.name });
            taintPods.finish(e);
          }}
        />
        {taintPods.last && <ResultSummary entry={taintPods.last.entry} expectOk={taintPods.last.entry.response?.status === 201} />}
        {taintSent && <WhyPanel target={taintSent.target} since={taintPods.last?.since} />}
        <p className="text-xs text-slate-500">{t('終わったら「seed の値に戻す」で taint を外し、Step 1 のボタンで Pod を消してください。', 'When done, remove the taint with “Restore seed values” and delete the Pods with the Step 1 button.')}</p>
      </Step>

      <Section title={t('メッセージの読み方', 'Reading the messages')}>
        <ErrorTable />
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことを', 'The same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo describe pod sched-gpu</code> — {t('Events に FailedScheduling', 'FailedScheduling under Events')}
          </li>
          <li>
            <code>kubectl label node worker-2 gpu=true</code> / <code>kubectl label node worker-2 gpu-</code>
          </li>
          <li>
            <code>kubectl taint node worker-1 maintenance=true:NoSchedule</code> / <code>kubectl taint node worker-1 maintenance-</code>
          </li>
          <li>
            <code>kubectl get nodes -o custom-columns=NAME:.metadata.name,CPU:.status.allocatable.cpu,TAINTS:.spec.taints</code>
          </li>
          <li>
            <code>kubectl -n demo delete pod -l app=sched-test</code>
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/nodes/maintenance">{t('ノードの保守', 'Node maintenance')}</Link> — {t('cordon・drain・PDB と NoExecute taint', 'cordon, drain, PDB and NoExecute taints')}
          </li>
          <li>
            <Link to="/nodes/failure">{t('ノード障害とハートビート', 'Node failure and heartbeats')}</Link> — {t('ノードが応答しなくなったとき自動で付く taint', 'the taints added automatically when a node stops answering')}
          </li>
          <li>
            <Link to="/labels/selectors">{t('ラベルとセレクタ', 'Labels and selectors')}</Link> — {t('nodeSelector もラベルの一致', 'nodeSelector is label matching too')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
