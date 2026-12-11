import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { NodeSeedDiff } from '../components/NodeSeedDiff';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Note, Page, Points, PresetPicker, Related, Section, Step } from '../components/ui';
import { DEMO_IMAGE } from '../lib/catalog';
import { getObject, listOf, podStatusText, taintText, useCluster, type Change, type K8sObject } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, webDeployment, type Manifest } from '../lib/kube';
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
    title: { ja: 'nodeSelector disktype=ssd', en: 'nodeSelector disktype=ssd', 'zh-CN': 'nodeSelector disktype=ssd' },
    explain: { ja: '201。disktype=ssd のラベルを持つのは worker-1 だけなので、Pod は worker-1 で Running になる', en: '201. Only worker-1 has disktype=ssd, so the Pod runs on worker-1', 'zh-CN': '201。只有 worker-1 带有 disktype=ssd 标签，因此 Pod 会在 worker-1 上运行' },
    manifest: () => testPod('sched-ssd', { nodeSelector: { disktype: 'ssd' } }),
  },
  {
    id: 'gpu',
    ok: false,
    title: { ja: 'nodeSelector gpu=true (どのノードにもない)', en: 'nodeSelector gpu=true (no node has it)', 'zh-CN': 'nodeSelector gpu=true（没有节点带此标签）' },
    explain: {
      ja: `POST は 201 (保存はされる)。でも Pod は Pending のまま。default-scheduler の FailedScheduling: "${MSG_SELECTOR}"`,
      en: `POST returns 201 (it is stored), but the Pod stays Pending. default-scheduler FailedScheduling: "${MSG_SELECTOR}"`,
      'zh-CN': `POST 返回 201 并保存 Pod，但 Pod 仍处于 Pending。default-scheduler 发出 FailedScheduling "${MSG_SELECTOR}"`,
    },
    manifest: () => testPod('sched-gpu', { nodeSelector: { gpu: 'true' } }),
  },
  {
    id: 'cp',
    ok: false,
    title: { ja: 'control-plane を選ぶ (toleration なし)', en: 'Select control-plane (no toleration)', 'zh-CN': '选择 control-plane（无容忍度）' },
    explain: {
      ja: `Pending。control-plane は taint で拒み、ワーカー 2 台はラベルが合わない。メッセージは gpu のときと同じ: "${MSG_SELECTOR}"`,
      en: `Pending. control-plane rejects it by taint and the two workers do not match the label. Same message as gpu: "${MSG_SELECTOR}"`,
      'zh-CN': `Pod 处于 Pending。control-plane 有 Pod 无法容忍的污点，两个工作节点的标签都不匹配。消息与 gpu 示例相同，均为 "${MSG_SELECTOR}"`,
    },
    manifest: () => testPod('sched-cp', { nodeSelector: { 'node-role.kubernetes.io/control-plane': 'true' } }),
  },
  {
    id: 'cp-tol',
    ok: true,
    title: { ja: 'control-plane を選ぶ + toleration', en: 'Select control-plane + toleration', 'zh-CN': '选择 control-plane 并添加容忍度' },
    explain: {
      ja: 'toleration {key node-role.kubernetes.io/control-plane, operator Exists, effect NoSchedule} があるので taint を許容でき、control-plane で Running になる',
      en: 'With the toleration {key node-role.kubernetes.io/control-plane, operator Exists, effect NoSchedule} the taint is tolerated and the Pod runs on control-plane',
      'zh-CN': '容忍度 {key node-role.kubernetes.io/control-plane, operator Exists, effect NoSchedule} 与污点匹配，Pod 会在 control-plane 上运行',
    },
    manifest: () => testPod('sched-cp-tol', { nodeSelector: { 'node-role.kubernetes.io/control-plane': 'true' }, tolerations: [CP_TOLERATION] }),
  },
  {
    id: 'big',
    ok: false,
    title: { ja: 'requests cpu 64', en: 'requests cpu 64', 'zh-CN': 'requests cpu 64' },
    explain: {
      ja: `Pending。どのノードも allocatable cpu は 18。"${MSG_CPU}" — ワーカー 2 台は「2 Insufficient cpu」と数えられる`,
      en: `Pending. Every node reports 18 allocatable CPUs. "${MSG_CPU}" — the two workers count as "2 Insufficient cpu"`,
      'zh-CN': `Pod 处于 Pending。每个节点报告的可分配 CPU 都是 18 核。"${MSG_CPU}" 中的 "2 Insufficient cpu" 指两个工作节点`,
    },
    manifest: () => testPod('sched-big', {}, '64'),
  },
  {
    id: 'spread',
    ok: false,
    title: { ja: 'podAntiAffinity で 3 レプリカを別ノードへ', en: 'podAntiAffinity: 3 replicas on separate nodes', 'zh-CN': 'podAntiAffinity 要求 3 个副本各占一个节点' },
    explain: {
      ja: `Deployment spread (必須の podAntiAffinity, topologyKey kubernetes.io/hostname)。置けるワーカーは 2 台なので 2 Running + 1 Pending: "${MSG_SPREAD}"`,
      en: `Deployment spread (required podAntiAffinity, topologyKey kubernetes.io/hostname). Only two workers are usable, so 2 Running + 1 Pending: "${MSG_SPREAD}"`,
      'zh-CN': `Deployment spread 要求满足 podAntiAffinity，topologyKey 为 kubernetes.io/hostname。只有两个工作节点可用，因此 2 个 Pod 进入 Running，1 个处于 Pending。"${MSG_SPREAD}"`,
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
    title: { ja: 'disktype=ssd (toleration なし)', en: 'disktype=ssd (no toleration)', 'zh-CN': 'disktype=ssd（无容忍度）' },
    explain: { ja: `Pending: "${MSG_TAINTED}" — 今度は「taint が 2 台」「ラベル違いが 1 台」`, en: `Pending: "${MSG_TAINTED}" — now 2 nodes are tainted and 1 does not match`, 'zh-CN': `Pod 处于 Pending。"${MSG_TAINTED}" 表示 2 个节点的污点无法容忍，1 个节点的标签不匹配` },
    manifest: () => testPod('sched-ssd-taint', { nodeSelector: { disktype: 'ssd' } }),
  },
  {
    id: 'tolerated',
    ok: true,
    title: { ja: 'disktype=ssd + toleration maintenance', en: 'disktype=ssd + toleration maintenance', 'zh-CN': 'disktype=ssd 并容忍 maintenance 污点' },
    explain: { ja: 'toleration {maintenance, Equal, "true", NoSchedule} で taint を許容し、worker-1 で Running', en: 'The toleration {maintenance, Equal, "true", NoSchedule} tolerates the taint; the Pod runs on worker-1', 'zh-CN': '容忍度 {maintenance, Equal, "true", NoSchedule} 与污点匹配，Pod 会在 worker-1 上运行' },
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
        <h3 className="mb-2 text-sm font-semibold">{t('PodScheduled 条件 (status.conditions のライブ値)', 'PodScheduled condition (live status.conditions)', 'PodScheduled 条件（实时 status.conditions）')}</h3>
        {pods.length === 0 && <p className="text-xs text-slate-400">{t(`Pod ${target} はまだ (もう) ありません`, `Pod ${target} does not exist (yet / any more)`, `Pod ${target} 当前不存在`)}</p>}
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
      <ChangeFeed since={since} kinds={['Pod', 'Event']} filter={aboutPod(target)} max={20} title={t(`${target} についての変化と Event (FailedScheduling / Scheduled)`, `Changes and Events about ${target} (FailedScheduling / Scheduled)`, `${target} 的变更和事件（FailedScheduling / Scheduled）`)} />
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
      {box(0, 120, t('全ノード', 'All nodes', '所有节点'), '3', '#f1f5f9')}
      {arrow(124)}
      {box(146, 170, t('フィルタ', 'Filter', '筛选'), t('taint・selector・リソース', 'taints · selector · resources', '污点、选择器、资源'), '#fef3c7')}
      {arrow(320)}
      {box(342, 120, t('スコア', 'Score', '评分'), t('残りを順位付け', 'rank the rest', '对剩余节点排序'), '#e0e7ff')}
      {arrow(466)}
      {box(488, 150, t('バインド', 'Bind', '绑定'), 'spec.nodeName', '#dcfce7')}
    </svg>
  );
}

function ErrorTable() {
  const rows: Array<[string, string, string]> = [
    ["N node(s) didn't match Pod's node affinity/selector", t('nodeSelector / nodeAffinity に合うラベルがない', 'No node has the labels the nodeSelector / nodeAffinity asks for', '没有节点带有 nodeSelector 或 nodeAffinity 要求的标签'), t('Pod の selector を直すか、ノードにラベルを付ける', 'Fix the Pod’s selector, or label a node', '修改 Pod 的选择条件，或为节点添加所需标签')],
    ['N node(s) had untolerated taint(s)', t('ノードの taint を Pod が許容していない', 'The Pod does not tolerate the node’s taint', 'Pod 无法容忍该节点的污点'), t('toleration を足す (意図した場合だけ) か taint を外す', 'Add a toleration (only if intended) or remove the taint', '如果允许该 Pod 调度到该节点，可以添加容忍度或移除污点')],
    ['N Insufficient cpu', t('requests が allocatable の残りを超える (使用率ではなく requests の合計で判断)', 'requests exceed what is left of allocatable (judged by summed requests, not usage)', 'requests 的总和超过 allocatable 中剩余的资源。调度器按声明的资源请求计算'), t('requests を下げる / ノードを足す', 'Lower requests / add nodes', '减少 requests 或增加节点')],
    ["N node(s) didn't match pod anti-affinity rules", t('同じノードにもう相手の Pod がいる', 'A Pod it must avoid is already on that node', '该节点上已有必须避开的 Pod'), t('レプリカを減らす、ノードを足す、preferred にする', 'Fewer replicas, more nodes, or use preferred', '减少副本数、增加节点，或改用 preferred 规则')],
  ];
  return (
    <Card>
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-slate-200 text-left text-slate-500">
            <th className="w-72 py-1 pr-2">{t('メッセージの断片 (実測)', 'Message fragment (measured)', '消息片段（实测）')}</th>
            <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
            <th className="w-64 py-1">{t('対処', 'Fix', '处理方法')}</th>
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
    label: t(`${m.kind} ${m.metadata.name} を作成`, `Create ${m.kind} ${m.metadata.name}`, `创建 ${m.kind} ${m.metadata.name}`),
    method: 'POST',
    path: kpath(isDeploy ? RES.deployments : RES.pods),
    params: [{ key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される書き手の名前', 'The writer name recorded in managedFields', 'managedFields 中记录的写入方名称') }],
    body: m,
  });
  const tm = taintPreset.manifest();

  const cleanup = async () => {
    setCleaning(true);
    const runId = newRunId();
    try {
      for (const p of testPods.filter((x) => x.metadata.labels?.app === 'sched-test')) {
        await send(kubeSpec({ label: t(`Pod ${p.metadata.name} を削除`, `Delete Pod ${p.metadata.name}`, `删除 Pod ${p.metadata.name}`), method: 'DELETE', path: kpath(RES.pods, p.metadata.name) }), runId);
      }
      if (spreadDeploy) await send(kubeSpec({ label: t('Deployment spread を削除', 'Delete Deployment spread', '删除 Deployment spread'), method: 'DELETE', path: kpath(RES.deployments, 'spread') }), runId);
    } finally {
      setCleaning(false);
    }
  };

  return (
    <Page
      title={t('どのノードに置くか (スケジューリング)', 'Where Pods go (scheduling)', 'Pod 调度')}
      lead={t(
        <>
          <p>
            「ノード × Pod」の組み合わせが複雑に見えるのは、置き場所の判断に<strong>ノードのラベル・taint・空きリソース・他の Pod</strong> が絡むからです。でも判断するのは default-scheduler ただ 1 つで、やることは「Pending の Pod に
            spec.nodeName を書く」だけです。
          </p>
          <p>このページでは:</p>
          <ul>
            <li>置けない Pod をわざと作る</li>
            <li>スケジューラが残す理由 (ノードごとの内訳) を読む</li>
            <li>Pod ではなくクラスタ側を直すと即座に置かれることを確かめる</li>
          </ul>
        </>,
        <>
          <p>
            “Nodes × Pods” looks complex because placement depends on <strong>node labels, taints, free resources and other Pods</strong>. Yet a single component, default-scheduler, decides, and all it does is write spec.nodeName on
            Pending Pods.
          </p>
          <p>Here you:</p>
          <ul>
            <li>create Pods that cannot be placed, on purpose</li>
            <li>read the reason the scheduler leaves (a per-node breakdown)</li>
            <li>see that fixing the cluster instead of the Pod places it immediately</li>
          </ul>
        </>,
        <>
          <p>
            default-scheduler 根据<strong>节点标签、污点、剩余资源和其他 Pod</strong>选择节点，再将结果写入处于 Pending 的 Pod 的 spec.nodeName。
          </p>
          <p>本页练习包括以下操作。</p>
          <ul>
            <li>创建无法调度的 Pod</li>
            <li>查看调度器按原因统计的失败节点数</li>
            <li>修改集群配置，观察等待中的 Pod 如何调度</li>
          </ul>
        </>,
      )}
    >
      <NodeSeedDiff />

      <Section title={t('スケジューラの仕事', 'What the scheduler does', '调度器如何选择节点')}>
        <Card>
          <Funnel />
          <Points
            className="mt-2 text-xs text-slate-600"
            items={[
              t(
                'フィルタで置けないノードを落とし、残りをスコアで並べ、1 つ選んで binding (spec.nodeName を書く)。コンテナを動かすのはそのノードの kubelet で、スケジューラではない',
                'Filter out nodes that cannot take the Pod, score the rest, pick one and bind (write spec.nodeName). The node’s kubelet runs the container, not the scheduler',
                '调度器先排除无法接纳 Pod 的节点，再给其余节点评分，选出一个节点并绑定 Pod（写入 spec.nodeName）。容器由所选节点的 kubelet 启动',
              ),
              t(
                '置けないときは Pod の PodScheduled=False (reason Unschedulable) と Event FailedScheduling に、「0/3 nodes are available:」に続けてノードごとの落ちた理由の数が並ぶ',
                'When nothing fits, PodScheduled=False (reason Unschedulable) and the FailedScheduling Event list "0/3 nodes are available:" followed by counts of why each node was filtered out',
                '如果没有符合条件的节点，PodScheduled=False（reason 为 Unschedulable）。FailedScheduling 事件中的 "0/3 nodes are available:" 后会按筛选失败的原因列出节点数',
              ),
              t(
                '後半の "preemption: …" は、優先度の低い Pod を追い出せば置けるかの検討結果。このクラスタでは "Preemption is not helpful for scheduling" (追い出しても解決しない) や "No preemption victims found" になる',
                'The trailing "preemption: …" is whether evicting lower-priority Pods would help. Here it says "Preemption is not helpful for scheduling" or "No preemption victims found"',
                '消息末尾的 "preemption: …" 表示驱逐优先级较低的 Pod 是否有助于调度。这里会显示 "Preemption is not helpful for scheduling" 或 "No preemption victims found"',
              ),
            ]}
          />
        </Card>
      </Section>

      <Step n={1} title={t('Pod を作って置き場所を見る', 'Create a Pod and see where it lands', '创建 Pod 并查看调度结果')} done={testPods.length > 0}>
        <PresetPicker presets={PRESETS} value={presetId} onChange={setPresetId} />
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        <HttpExchange
          spec={createSpec}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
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
              '201 表示 Pod 已保存。随后，调度器会在 Pod 状态和事件中记录调度结果。',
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
        <ClusterBoard filter={isTest} title={t('sched-test / spread の Pod (ライブ)', 'sched-test / spread Pods (live)', 'sched-test 和 spread 的 Pod（实时）')} />
        <div className="flex items-center gap-2">
          <Button small variant="danger" disabled={cleaning || testPods.length === 0} onClick={() => void cleanup()}>
            {t('sched-test の Pod と Deployment spread を全部消す', 'Delete all sched-test Pods and Deployment spread', '删除所有 sched-test Pod 和 Deployment spread')}
          </Button>
          <span className="text-xs text-slate-500">{t(`${testPods.length} 個`, `${testPods.length} Pods`, `${testPods.length} 个 Pod`)}</span>
        </div>
      </Step>

      <Step n={2} title={t('Pod ではなくクラスタを直す (ノードにラベル)', 'Fix the cluster instead of the Pod (label a node)', '添加节点标签，让等待中的 Pod 完成调度')} done={worker2?.metadata.labels?.gpu === 'true'}>
        <Expectation ok>
          {t(
            '200。Step 1 の失敗例 gpu=true の Pod (sched-gpu) が Pending なら、同じ秒のうちに Scheduled "Successfully assigned demo/… to worker-2" になる。スケジューラはノードの変化も watch していて、Pending の Pod を試し直す',
            '200. If the failing gpu=true Pod from Step 1 (sched-gpu) is Pending, it becomes Scheduled "Successfully assigned demo/… to worker-2" within the same second. The scheduler watches nodes too and retries Pending Pods',
            '200。如果第 1 步中 gpu=true 的 Pod（sched-gpu）仍处于 Pending，调度器会在同一秒内发出 Scheduled "Successfully assigned demo/… to worker-2"。调度器也会监视节点变化，并重新尝试调度处于 Pending 的 Pod',
          )}
        </Expectation>
        {!gpuPod && <Callout kind="info">{t('先に Step 1 で失敗例 nodeSelector gpu=true の Pod を作っておくと、反応が見えます。', 'Create the failing nodeSelector gpu=true Pod in Step 1 first to see the reaction.', '先在第 1 步创建无法调度的 nodeSelector gpu=true Pod，再观察它的变化。')}</Callout>}
        <HttpExchange
          spec={kubeSpec({
            label: t('worker-2 に gpu=true を付ける', 'Label worker-2 gpu=true', '为 worker-2 添加 gpu=true 标签'),
            method: 'PATCH',
            path: kpath(RES.nodes, 'worker-2'),
            contentType: CT.merge,
            params: [{ key: 'fieldManager', value: 'playground' }],
            body: { metadata: { labels: { gpu: 'true' } } },
          })}
          runId={fix.runId}
          sendLabel={t('ラベルを付ける (PATCH)', 'Add label (PATCH)', '添加标签（PATCH）')}
          onResponse={fix.finish}
        />
        {fix.last && <ResultSummary entry={fix.last.entry} expectOk />}
        {fix.last && <WhyPanel target="sched-gpu" since={fix.last.since} />}
        {fix.entries.length > 0 && <SequenceDiagram entries={fix.entries} />}
        <Note>
          {t(
            'ラベルを戻しても、もう置かれた Pod は動かない (nodeSelector はスケジュール時だけ見る)。戻すには上の「seed の値に戻す」。',
            'Removing the label again does not move the already-placed Pod (nodeSelector only matters at scheduling time). Use “Restore seed values” above to reset.',
            '移除标签后，已调度的 Pod 会留在原节点，因为 nodeSelector 只在调度时生效。点击上方的“还原初始设置”可还原标签。',
          )}
        </Note>
      </Step>

      <Step n={3} title={t('taint でノードを拒否させる', 'Make a node refuse Pods with a taint', '给节点添加阻止调度的污点')} done={!!getObject(cluster, 'Pod', 'sched-ssd-tol')?.spec?.nodeName}>
        <Expectation ok>
          {t('200。worker-1 の spec.taints に maintenance=true:NoSchedule が入る。すでに動いている Pod はそのまま (NoSchedule は新しく置く Pod だけに効く)', '200. worker-1 gets spec.taints maintenance=true:NoSchedule. Running Pods stay (NoSchedule only affects new placements)', '200。worker-1 的 spec.taints 中新增 maintenance=true:NoSchedule。已运行的 Pod 会保留，因为 NoSchedule 只影响新的调度')}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('worker-1 に taint maintenance=true:NoSchedule', 'Taint worker-1 maintenance=true:NoSchedule', '为 worker-1 添加污点 maintenance=true:NoSchedule'),
            method: 'PATCH',
            path: kpath(RES.nodes, 'worker-1'),
            contentType: CT.merge,
            params: [{ key: 'fieldManager', value: 'playground' }],
            body: { spec: { taints: [{ key: 'maintenance', value: 'true', effect: 'NoSchedule' }] } },
          })}
          runId={taint.runId}
          sendLabel={t('taint を付ける (PATCH)', 'Add taint (PATCH)', '添加污点（PATCH）')}
          onResponse={taint.finish}
        />
        {taint.last && <ResultSummary entry={taint.last.entry} expectOk />}
        <p className="text-xs text-slate-500">
          {t('worker-1 の taint (ライブ): ', 'worker-1 taints (live): ', 'worker-1 的污点（实时）：')}
          <span className="font-mono">{(worker1?.spec?.taints ?? []).map(taintText).join(', ') || '—'}</span>
          {t(' — merge patch は配列を丸ごと置き換えるので、seed で taint のない worker-1 でだけ安全に使える', ' — a merge patch replaces the whole array, which is safe here only because worker-1 has no taints in the seed', '。JSON Merge Patch 会替换整个数组。worker-1 初始没有污点，因此此处可以直接替换')}
        </p>
        <PresetPicker presets={TAINT_PODS} value={taintPresetId} onChange={setTaintPresetId} />
        <Expectation ok={taintPreset.ok}>{tr(taintPreset.explain)}</Expectation>
        {!w1Tainted && <Callout kind="warn">{t('worker-1 にまだ taint がありません。先に上の PATCH を送ってください。', 'worker-1 is not tainted yet. Send the PATCH above first.', 'worker-1 上还没有该污点。请先发送上方的 PATCH 请求。')}</Callout>}
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${tm.metadata.name} を作成`, `Create Pod ${tm.metadata.name}`, `创建 Pod ${tm.metadata.name}`), method: 'POST', path: kpath(RES.pods), params: [{ key: 'fieldManager', value: 'playground' }], body: tm })}
          runId={taintPods.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={(e) => {
            setTaintSent({ ok: taintPreset.ok, target: tm.metadata.name });
            taintPods.finish(e);
          }}
        />
        {taintPods.last && <ResultSummary entry={taintPods.last.entry} expectOk={taintPods.last.entry.response?.status === 201} />}
        {taintSent && <WhyPanel target={taintSent.target} since={taintPods.last?.since} />}
        <Note>{t('終わったら「seed の値に戻す」で taint を外し、Step 1 のボタンで Pod を消してください。', 'When done, remove the taint with “Restore seed values” and delete the Pods with the Step 1 button.', '完成后，点击“还原初始设置”移除污点，再用第 1 步的按钮删除 Pod。')}</Note>
      </Step>

      <Section title={t('メッセージの読み方', 'Reading the messages', '解读调度失败消息')}>
        <ErrorTable />
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことを', 'The same with kubectl', '用 kubectl 查看或执行相同操作')}>
        <ul>
          <li>
            <code>kubectl -n demo describe pod sched-gpu</code> — {t('Events に FailedScheduling', 'FailedScheduling under Events', '在 Events 中查看 FailedScheduling')}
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

      <Related
        links={[
          { to: '/nodes/maintenance', label: t('ノードの保守', 'Node maintenance', '节点维护'), why: t('cordon・drain・PDB と NoExecute taint', 'cordon, drain, PDB and NoExecute taints', 'cordon、drain、PDB 和 NoExecute 污点') },
          { to: '/nodes/failure', label: t('ノード障害とハートビート', 'Node failure and heartbeats', '节点故障与心跳'), why: t('ノードが応答しなくなったとき自動で付く taint', 'the taints added automatically when a node stops answering', '节点停止响应时自动添加的污点') },
          { to: '/labels/selectors', label: t('ラベルとセレクタ', 'Labels and selectors', '标签和标签选择器'), why: t('nodeSelector もラベルの一致', 'nodeSelector is label matching too', 'nodeSelector 也通过标签匹配节点') },
        ]}
      />
    </Page>
  );
}
