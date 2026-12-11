import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { NodeSeedDiff } from '../components/NodeSeedDiff';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, FieldList, Note, Page, PresetPicker, Related, Section, Select, Step, inputBase } from '../components/ui';
import { KIND_INFO } from '../lib/catalog';
import { getObject, listOf, ownerOf, podStatusText, taintText, useCluster, type K8sObject, type Taint, type Toleration } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, type Manifest } from '../lib/kube';
import { useRun } from '../lib/trace';

const DS_NAMES = ['node-agent', 'node-agent-ssd'];
const FM = { key: 'fieldManager', value: 'playground' };
const CP_TOLERATION: Toleration = { key: 'node-role.kubernetes.io/control-plane', operator: 'Exists', effect: 'NoSchedule' };
const MAINT_TOLERATION: Toleration = { key: 'maintenance', operator: 'Exists', effect: 'NoSchedule' };

/** daemonset-controller が Pod に必ず足す toleration (実測: すべて operator Exists、tolerationSeconds なし) */
const DS_DEFAULT_TOLERATIONS: Toleration[] = [
  { key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute' },
  { key: 'node.kubernetes.io/unreachable', operator: 'Exists', effect: 'NoExecute' },
  { key: 'node.kubernetes.io/disk-pressure', operator: 'Exists', effect: 'NoSchedule' },
  { key: 'node.kubernetes.io/memory-pressure', operator: 'Exists', effect: 'NoSchedule' },
  { key: 'node.kubernetes.io/pid-pressure', operator: 'Exists', effect: 'NoSchedule' },
  { key: 'node.kubernetes.io/unschedulable', operator: 'Exists', effect: 'NoSchedule' },
];

type AgentOptions = { name?: string; selectorApp?: string; tolerations?: Toleration[]; nodeSelector?: Record<string, string>; spec?: Record<string, unknown> };

/** busybox が「agent on <ノード名>」とログに出して眠るだけの DaemonSet (probe-daemonsets で実測したのと同じ形) */
function agentDs(o: AgentOptions = {}): Manifest {
  const name = o.name ?? 'node-agent';
  const podSpec: Record<string, unknown> = {
    terminationGracePeriodSeconds: 1,
    containers: [
      {
        name: 'agent',
        image: 'busybox:1.37',
        command: ['sh', '-c', 'echo agent on $NODE_NAME; sleep 3600'],
        env: [{ name: 'NODE_NAME', valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } } }],
      },
    ],
  };
  if (o.nodeSelector) podSpec.nodeSelector = o.nodeSelector;
  if (o.tolerations) podSpec.tolerations = o.tolerations;
  return {
    apiVersion: 'apps/v1',
    kind: 'DaemonSet',
    metadata: { name, labels: { app: name } },
    spec: { selector: { matchLabels: { app: o.selectorApp ?? name } }, template: { metadata: { labels: { app: name } }, spec: podSpec }, ...o.spec },
  };
}

type PodTemplate = { spec?: { nodeSelector?: Record<string, string>; tolerations?: Toleration[] } };

function templateOf(m: { spec?: Record<string, unknown> } | undefined): PodTemplate | undefined {
  return m?.spec?.template as PodTemplate | undefined;
}

function tolerates(tols: Toleration[], taint: Taint): boolean {
  return tols.some((x) => {
    if (x.effect && x.effect !== taint.effect) return false;
    if (x.operator === 'Exists') return !x.key || x.key === taint.key;
    return x.key === taint.key && (x.value ?? '') === (taint.value ?? '');
  });
}

/** クライアント側の予想 (決めるのは daemonset-controller)。nodeSelector と NoSchedule / NoExecute taint だけを見る */
function verdict(node: K8sObject, tpl: PodTemplate | undefined): { ok: boolean; why: Text } {
  const sel = tpl?.spec?.nodeSelector ?? {};
  const miss = Object.entries(sel).find(([k, v]) => node.metadata.labels?.[k] !== v);
  if (miss) return { ok: false, why: { ja: `ラベル ${miss[0]}=${miss[1]} がない`, en: `no label ${miss[0]}=${miss[1]}`, 'zh-CN': `没有标签 ${miss[0]}=${miss[1]}` } };
  const tols = [...(tpl?.spec?.tolerations ?? []), ...DS_DEFAULT_TOLERATIONS];
  const blocking = (node.spec?.taints ?? []).find((x) => x.effect !== 'PreferNoSchedule' && !tolerates(tols, x));
  if (blocking) return { ok: false, why: { ja: `taint ${taintText(blocking)} を許容していない`, en: `does not tolerate ${taintText(blocking)}`, 'zh-CN': `不容忍 ${taintText(blocking)}` } };
  return { ok: true, why: { ja: '対象', en: 'eligible', 'zh-CN': '符合条件' } };
}

function num(v: unknown): number {
  return typeof v === 'number' ? v : 0;
}

type Preset = { id: string; ok: boolean; title: Text; explain: Text; manifest: () => Manifest };

const CREATE_PRESETS: Preset[] = [
  {
    id: 'plain',
    ok: true,
    title: { ja: 'toleration なし', en: 'No toleration', 'zh-CN': '无容忍度' },
    explain: {
      ja: '201。返る status は desired 0 / current 0 (まだ誰も数えていない)。直後に daemonset-controller が対象ノードの数だけ SuccessfulCreate を出す。control-plane は taint node-role.kubernetes.io/control-plane:NoSchedule があるので対象外 (seed の状態なら worker-1 と worker-2 の 2 つ)',
      en: '201. The returned status is desired 0 / current 0 (nobody has counted yet). Right after, daemonset-controller emits one SuccessfulCreate per eligible node. control-plane is excluded by its node-role.kubernetes.io/control-plane:NoSchedule taint (in seed state: worker-1 and worker-2)',
      'zh-CN': '201。返回的 status 为 desired 0 / current 0（尚未统计）。随后，daemonset-controller 为每个符合条件的节点发出一次 SuccessfulCreate。control-plane 被其 node-role.kubernetes.io/control-plane:NoSchedule 污点排除（初始状态下为 worker-1 和 worker-2）',
    },
    manifest: () => agentDs(),
  },
  {
    id: 'cp',
    ok: true,
    title: { ja: 'control-plane の taint を許容', en: 'Tolerate the control-plane taint', 'zh-CN': '容忍 control-plane 的污点' },
    explain: {
      ja: '201。toleration があるので control-plane にも Pod が置かれる。taint を許容していない他のノードには置かれない',
      en: '201. With the toleration, control-plane gets a Pod as well. Nodes with taints it does not tolerate still get none',
      'zh-CN': '201。添加容忍度后，control-plane 也会获得一个 Pod。带有其不容忍的污点的节点仍然不会获得 Pod',
    },
    manifest: () => agentDs({ tolerations: [CP_TOLERATION] }),
  },
  {
    id: 'all',
    ok: true,
    title: { ja: 'すべての taint を許容 (operator Exists)', en: 'Tolerate every taint (operator Exists)', 'zh-CN': '容忍所有污点（operator Exists）' },
    explain: {
      ja: '201。key も effect もない {operator: Exists} はどの taint にも合う。実測では NoSchedule taint 付きのノードも含めて 3 ノードすべてに 1 つずつ',
      en: '201. {operator: Exists} with no key and no effect matches every taint. Measured: one Pod on each of the 3 nodes, NoSchedule-tainted ones included',
      'zh-CN': '201。{operator: Exists} 不指定 key 和 effect 时匹配所有污点。实测：3 个节点各有一个 Pod，包括带 NoSchedule 污点的节点',
    },
    manifest: () => agentDs({ tolerations: [{ operator: 'Exists' }] }),
  },
  {
    id: 'mismatch',
    ok: false,
    title: { ja: 'selector がテンプレートのラベルに合わない', en: 'Selector does not match the template labels', 'zh-CN': '标签选择算符与模板标签不匹配' },
    explain: {
      ja: '422 Invalid "DaemonSet.apps \\"node-agent\\" is invalid: spec.template.metadata.labels: Invalid value: {\\"app\\":\\"node-agent\\"}: `selector` does not match template `labels`"。selector を書き忘れても同じ 422 になる',
      en: '422 Invalid "DaemonSet.apps \\"node-agent\\" is invalid: spec.template.metadata.labels: Invalid value: {\\"app\\":\\"node-agent\\"}: `selector` does not match template `labels`". Omitting the selector gives the same 422',
      'zh-CN': '422 Invalid "DaemonSet.apps \\"node-agent\\" is invalid: spec.template.metadata.labels: Invalid value: {\\"app\\":\\"node-agent\\"}: `selector` does not match template `labels`"。省略标签选择算符也会返回相同的 422',
    },
    manifest: () => agentDs({ selectorApp: 'other' }),
  },
  {
    id: 'replicas',
    ok: true,
    title: { ja: 'replicas: 3 を書く', en: 'Write replicas: 3', 'zh-CN': '写入 replicas: 3' },
    explain: {
      ja: '201。ただし Warning ヘッダー 299 - "unknown field \\"spec.replicas\\""。保存された DaemonSet に replicas はない。数はノードで決まるので、指定する欄がそもそもない',
      en: '201, but with the header Warning: 299 - "unknown field \\"spec.replicas\\"". The stored DaemonSet has no replicas: the count comes from the nodes, so there is no field for it',
      'zh-CN': '201，但响应头中包含 Warning: 299 - "unknown field \\"spec.replicas\\""。保存的 DaemonSet 中没有 replicas：数量由节点决定，因此没有对应字段',
    },
    manifest: () => agentDs({ spec: { replicas: 3 } }),
  },
  {
    id: 'zero',
    ok: false,
    title: { ja: 'maxUnavailable 0 と maxSurge 0', en: 'maxUnavailable 0 and maxSurge 0', 'zh-CN': 'maxUnavailable 0 且 maxSurge 0' },
    explain: {
      ja: '422 Invalid "… spec.updateStrategy.rollingUpdate.maxUnavailable: Required value: cannot be 0 when maxSurge is 0"。両方 0 だと 1 つも入れ替えられない',
      en: '422 Invalid "… spec.updateStrategy.rollingUpdate.maxUnavailable: Required value: cannot be 0 when maxSurge is 0". With both at 0 nothing could ever be replaced',
      'zh-CN': '422 Invalid "… spec.updateStrategy.rollingUpdate.maxUnavailable: Required value: cannot be 0 when maxSurge is 0"。两者都为 0 时无法替换任何 Pod',
    },
    manifest: () => agentDs({ spec: { updateStrategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 0 } } } }),
  },
];

type TolPreset = { id: string; ok: true; title: Text; explain: Text; tolerations: Toleration[] };
const TOL_PRESETS: TolPreset[] = [
  {
    id: 'cp',
    ok: true,
    title: { ja: 'control-plane を許容', en: 'Tolerate control-plane', 'zh-CN': '容忍 control-plane' },
    explain: {
      ja: '200。テンプレートの変更なので、既にある Pod も作り直される。実測: control-plane に SuccessfulCreate (新しいノード) → worker-2 の古い Pod を SuccessfulDelete → 2 秒後に worker-2 に SuccessfulCreate。約 3 秒',
      en: '200. It is a template change, so existing Pods are recreated too. Measured: SuccessfulCreate on control-plane (new node) → SuccessfulDelete of the old worker-2 Pod → SuccessfulCreate on worker-2 2 s later. About 3 s',
      'zh-CN': '200。这是模板变更，因此现有 Pod 也会重建。实测：在 control-plane（新节点）上 SuccessfulCreate → 删除 worker-2 上的旧 Pod → 2 秒后在 worker-2 上 SuccessfulCreate。共约 3 秒',
    },
    tolerations: [CP_TOLERATION],
  },
  {
    id: 'all',
    ok: true,
    title: { ja: 'すべてを許容', en: 'Tolerate everything', 'zh-CN': '容忍所有污点' },
    explain: {
      ja: '200。足りなかったノードに Pod が増え、既存の Pod は 1 ノードずつ新しいテンプレートに入れ替わる (実測: 2 秒おきに updatedNumberScheduled 1 → 2 → 3)',
      en: '200. The missing nodes get Pods, and the existing ones are swapped to the new template one node at a time (measured: updatedNumberScheduled 1 → 2 → 3, 2 s apart)',
      'zh-CN': '200。缺少 Pod 的节点会获得 Pod，已有 Pod 的节点则逐节点替换为新模板（实测：updatedNumberScheduled 1 → 2 → 3，间隔 2 秒）',
    },
    tolerations: [{ operator: 'Exists' }],
  },
];

export function DaemonSets() {
  const cluster = useCluster();
  const create = useRun();
  const [presetId, setPresetId] = useState('plain');
  const preset = CREATE_PRESETS.find((p) => p.id === presetId) ?? CREATE_PRESETS[0];
  const [sentOk, setSentOk] = useState(true);
  const inspect = useRun();
  const tol = useRun();
  const [tolId, setTolId] = useState('cp');
  const tolPreset = TOL_PRESETS.find((p) => p.id === tolId) ?? TOL_PRESETS[0];
  const ssd = useRun();
  const [ssdTol, setSsdTol] = useState(false);
  const nodeRun = useRun();
  const roll = useRun();
  const [version, setVersion] = useState('v2');
  const [podPick, setPodPick] = useState('');
  const [cleanMsg, setCleanMsg] = useState('');

  const ds = getObject(cluster, 'DaemonSet', 'node-agent');
  const dsSsd = getObject(cluster, 'DaemonSet', 'node-agent-ssd');
  const nodes = listOf(cluster, 'Node');
  const ownedBy = (o: K8sObject, name: string) => ownerOf(o)?.kind === 'DaemonSet' && ownerOf(o)?.name === name;
  const agentPods = listOf(cluster, 'Pod').filter((p) => ownedBy(p, 'node-agent'));
  const revisions = listOf(cluster, 'ControllerRevision')
    .filter((r) => DS_NAMES.some((n) => ownedBy(r, n)))
    .sort((a, b) => num(a.revision) - num(b.revision));
  const agentRevs = revisions.filter((r) => ownedBy(r, 'node-agent'));
  const newestHash = agentRevs.at(-1)?.metadata.labels?.['controller-revision-hash'];
  const podName = agentPods.some((p) => p.metadata.name === podPick) ? podPick : (agentPods[0]?.metadata.name ?? '');
  const strategy = (ds?.spec?.updateStrategy as { type?: string } | undefined)?.type ?? 'RollingUpdate';
  const cp = getObject(cluster, 'Node', 'control-plane');
  const cpPod = agentPods.find((p) => p.spec?.nodeName === 'control-plane');
  const cpTaints = (cp?.spec?.taints ?? []).filter((x) => x.key !== 'ds-test' && x.key !== 'node.kubernetes.io/unschedulable');

  const m = preset.manifest();
  const previewTpl = templateOf(ds ?? m);

  const ssdManifest = agentDs({ name: 'node-agent-ssd', nodeSelector: { disktype: 'ssd' }, tolerations: ssdTol ? [MAINT_TOLERATION] : undefined });

  async function cleanup() {
    const got = await Promise.all(DS_NAMES.map((n) => send(kubeSpec({ label: t(`DaemonSet ${n} を削除`, `Delete DaemonSet ${n}`, `删除 DaemonSet ${n}`), method: 'DELETE', path: kpath(RES.daemonsets, n) }))));
    setCleanMsg(got.map((e, i) => `${DS_NAMES[i]}: ${e.response?.status ?? '—'}`).join(' · '));
  }

  return (
    <Page
      title={t('DaemonSet — ノードごとに 1 つ', 'DaemonSet — one per node', 'DaemonSet——每个节点一个')}
      lead={t(
        <>
          <p>
            DaemonSet は「条件に合う<strong>ノードごとに Pod を 1 つ</strong>」を宣言するリソースです。ログ収集やノード監視のエージェントのように、各ノードで 1 つずつ動いてほしいものに使います。Deployment と違って
            replicas はなく、数はノードの数で決まります。
          </p>
          <p>
            Pod を作るのは daemonset-controller です。どのノードに置くかは nodeSelector と taint / toleration で決まり、ノードが増えたりラベルが変わったりすると、コントローラが Pod を足したり消したりします。このページでは
            namespace demo に DaemonSet node-agent (と node-agent-ssd) を作って確かめます。
          </p>
        </>,
        <>
          <p>
            A DaemonSet declares “<strong>one Pod on every matching node</strong>”. It is used for agents that should run once per node, such as log collectors or node monitors. Unlike a Deployment it has no replicas: the
            number of nodes decides the count.
          </p>
          <p>
            daemonset-controller creates the Pods. nodeSelector and taints / tolerations decide which nodes qualify, and when nodes are added or their labels change, the controller adds or removes Pods. This page tries it with
            the DaemonSet node-agent (and node-agent-ssd) in namespace demo.
          </p>
        </>,
        <>
                  <p>
                    DaemonSet 声明“<strong>每个符合条件的节点上运行一个 Pod</strong>”。它用于日志收集器或节点监控等需要在每个节点运行一个实例的代理。与 Deployment 不同，它没有 replicas：数量由节点数决定。
                  </p>
                  <p>
                    由 daemonset-controller 创建 Pod。哪些节点符合条件由 nodeSelector 和污点 / 容忍度决定；节点增加或其标签变化时，控制器会添加或删除 Pod。本页在名字空间 demo 中使用 DaemonSet node-agent（以及 node-agent-ssd）进行验证。
                  </p>
        </>,
      )}
    >
      <Card>
        <FieldList
          rows={[
            {
              term: 'DaemonSet',
              desc: tr(KIND_INFO.DaemonSet.what),
              meta: (
                <>
                  {t('動かすのは', 'Acted on by', '操作方')} <span className="font-mono">{tr(KIND_INFO.DaemonSet.actor)}</span>
                </>
              ),
            },
            { term: 'ControllerRevision', desc: tr(KIND_INFO.ControllerRevision.what) },
          ]}
        />
        <div className="mt-3">
          <Note>
            {t(
              'DaemonSet → (ownerReferences) → Pod。Deployment のように間に ReplicaSet は挟まらない。テンプレートの版は ControllerRevision に残る',
              'DaemonSet → (ownerReferences) → Pod. Unlike a Deployment there is no ReplicaSet in between. Template versions are kept as ControllerRevisions',
              'DaemonSet → (ownerReferences) → Pod。与 Deployment 不同，中间没有 ReplicaSet。模板版本保存在 ControllerRevision 中',
            )}
          </Note>
        </div>
      </Card>

      <Step n={1} title={t('DaemonSet node-agent を作る (POST)', 'Create the DaemonSet node-agent (POST)', '创建 DaemonSet node-agent（POST）')} done={!!ds}>
        <PresetPicker presets={CREATE_PRESETS} value={presetId} onChange={setPresetId} />
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        {preset.ok && ds && (
          <Callout kind="info">
            {t('node-agent はもうあります。このまま送ると 409 AlreadyExists "daemonsets.apps \\"node-agent\\" already exists"。作り直すならページ下の「片付け」で消してから。', 'node-agent already exists. Sending now returns 409 AlreadyExists "daemonsets.apps \\"node-agent\\" already exists". To start over, delete it with “Clean up” at the bottom first.', 'node-agent 已存在。现在发送会返回 409 AlreadyExists "daemonsets.apps \\"node-agent\\" already exists"。要重新开始，请先用页面底部的“清理”删除它。')}
          </Callout>
        )}
        <EligibleNodes nodes={nodes} tpl={previewTpl} title={ds ? t('いまの node-agent のテンプレートで予想した対象ノード', 'Eligible nodes predicted from the current node-agent template', '根据当前 node-agent 模板预测的符合条件的节点') : t('このプリセットで予想した対象ノード', 'Eligible nodes predicted for this preset', '根据此预设预测的符合条件的节点')} />
        <HttpExchange
          spec={kubeSpec({
            label: t('DaemonSet node-agent を作成', 'Create DaemonSet node-agent', '创建 DaemonSet node-agent'),
            method: 'POST',
            path: kpath(RES.daemonsets),
            params: [{ ...FM, hint: t('managedFields に記録される「誰が書いたか」の名前', 'The “who wrote this” name recorded in managedFields', '记录在 managedFields 中的“写入方”名称') }],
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
        <ClusterBoard filter={(p) => ownedBy(p, 'node-agent')} title={t('node-agent の Pod (ノードの列ごとに 1 つ)', 'node-agent Pods (one per node column)', 'node-agent 的 Pod（每个节点一列）')} />
        {create.entries.length > 0 && <SequenceDiagram entries={create.entries} />}
        {create.last && <ChangeFeed since={create.last.since} kinds={['DaemonSet', 'Pod', 'ControllerRevision', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送后通过监视看到的变化')} />}
        <Note>
          {t(
            '実測 (worker-1 に利用者の maintenance=true:NoSchedule taint があった状態): toleration なしでは worker-2 の 1 つだけ。SuccessfulCreate・Scheduled・Started が同じ秒に並んだ。Pod のログは "agent on worker-2"',
            'Measured (while worker-1 carried the user’s maintenance=true:NoSchedule taint): with no toleration only worker-2 got a Pod. SuccessfulCreate, Scheduled and Started all happened in the same second. The Pod log read "agent on worker-2"',
            '实测（worker-1 带有用户的 maintenance=true:NoSchedule 污点时）：没有容忍度时只有 worker-2 获得 Pod。SuccessfulCreate、Scheduled 和 Started 都发生在同一秒。Pod 日志为 "agent on worker-2"',
          )}
        </Note>
      </Step>

      <Step n={2} title={t('コントローラが Pod に書き足したものを見る (GET)', 'See what the controller added to the Pod (GET)', '查看控制器为 Pod 添加的内容（GET）')} done={!!inspect.last}>
        {agentPods.length > 0 ? (
          <Field label={t('見る Pod', 'Pod to inspect', '要查看的 Pod')}>
            <Select value={podName} onChange={setPodPick} options={agentPods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${p.spec?.nodeName ?? 'Pending'})` }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('先に Step 1 で node-agent を作ってください。', 'Create node-agent in Step 1 first.', '先在第 1 步创建 node-agent。')}</Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${podName} を取得`, `Get Pod ${podName}`, `获取 Pod ${podName}`), method: 'GET', path: kpath(RES.pods, podName || '(none)') })}
          runId={inspect.runId}
          disabled={!podName}
          sendLabel={t('取得 (GET)', 'Get (GET)', '获取（GET）')}
          onResponse={inspect.finish}
        />
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('テンプレートに書いていないのに Pod にあるもの (実測)', 'In the Pod but not in your template (measured)', 'Pod 中存在但模板中没有的内容（实测）')}</h3>
          <FieldList
            rows={[
              [
                'spec.affinity.nodeAffinity … matchFields [{key: metadata.name, operator: In, values: [<node>]}]',
                t('この Pod はこのノード専用。コントローラがノードを決めてから Pod を作る', 'This Pod is for exactly this node. The controller picks the node before it creates the Pod', '此 Pod 专属于该节点。控制器先确定节点，再创建 Pod'),
                'daemonset-controller',
              ],
              [
                'spec.tolerations (+6)',
                t(
                  'not-ready / unreachable (NoExecute)、disk-pressure / memory-pressure / pid-pressure / unschedulable (NoSchedule)。すべて Exists、tolerationSeconds なし。テンプレートの toleration があればその後ろに足される',
                  'not-ready / unreachable (NoExecute), disk-pressure / memory-pressure / pid-pressure / unschedulable (NoSchedule). All Exists, no tolerationSeconds. Appended after any template tolerations',
                  'not-ready / unreachable（NoExecute），disk-pressure / memory-pressure / pid-pressure / unschedulable（NoSchedule）。全部使用 Exists，没有 tolerationSeconds。追加在模板中的容忍度之后',
                ),
                'daemonset-controller',
              ],
              ['spec.nodeName', t('nodeAffinity に従ってノードに割り当てる (Event Scheduled)', 'Binds it per the nodeAffinity (Event Scheduled)', '根据 nodeAffinity 进行绑定（Event Scheduled）'), 'default-scheduler'],
              ['metadata.labels.controller-revision-hash', t('どの ControllerRevision (テンプレートの版) から作ったか', 'Which ControllerRevision (template version) it came from', '来自哪个 ControllerRevision（模板版本）'), 'daemonset-controller'],
              ['metadata.labels.pod-template-generation', t('作ったときの DaemonSet の generation', 'The DaemonSet generation at creation', '创建时的 DaemonSet generation'), 'daemonset-controller'],
              ['metadata.ownerReferences', 'DaemonSet/node-agent (controller: true, blockOwnerDeletion: true)', 'daemonset-controller'],
            ].map(([f, meaning, who]) => ({
              term: f,
              desc: meaning,
              meta: (
                <>
                  {t('書く人', 'Written by', '写入方')}: <span className="font-mono">{who}</span>
                </>
              ),
            }))}
          />
          <div className="mt-3">
            <Note>
              {t(
                'unschedulable を許容しているので、cordon されたノードにも DaemonSet の Pod は置かれる (Step 4)。Pod を置くかどうかはコントローラ、実際の割り当ては scheduler、という分担',
                'Because it tolerates unschedulable, DaemonSet Pods land even on cordoned nodes (Step 4). The controller decides whether a node gets a Pod; the scheduler does the actual binding',
                '由于容忍 unschedulable，DaemonSet 的 Pod 也会调度到已 cordon 的节点（第 4 步）。由控制器决定节点是否应获得 Pod，由调度器执行实际绑定',
              )}
            </Note>
          </div>
        </Card>
        <DsStatus ds={ds} />
      </Step>

      <Step n={3} title={t('toleration を足す / 外す (PATCH)', 'Add / remove tolerations (PATCH)', '添加 / 删除容忍度（PATCH）')} done={!!tol.last}>
        <PresetPicker presets={TOL_PRESETS} value={tolId} onChange={setTolId} />
        <Expectation ok>{tr(tolPreset.explain)}</Expectation>
        <EligibleNodes nodes={nodes} tpl={{ spec: { tolerations: tolPreset.tolerations } }} title={t('このパッチのあとに予想される対象ノード', 'Eligible nodes predicted after this patch', '此补丁后预测的符合条件的节点')} />
        <HttpExchange
          spec={kubeSpec({
            label: t('node-agent の toleration を変更', 'Change node-agent tolerations', '修改 node-agent 的容忍度'),
            method: 'PATCH',
            path: kpath(RES.daemonsets, 'node-agent'),
            contentType: CT.merge,
            params: [FM],
            body: { spec: { template: { spec: { tolerations: tolPreset.tolerations } } } },
          })}
          runId={tol.runId}
          disabled={!ds}
          sendLabel={t('変更 (PATCH)', 'Change (PATCH)', '修改（PATCH）')}
          onResponse={tol.finish}
        />
        {tol.last && <ResultSummary entry={tol.last.entry} expectOk />}
        {tol.entries.length > 0 && <SequenceDiagram entries={tol.entries} />}
        {tol.last && <ChangeFeed since={tol.last.since} kinds={['DaemonSet', 'Pod', 'Event']} title={t('パッチのあとに見えた変化', 'Changes after the patch', '补丁后的变化')} />}
      </Step>

      <Step n={4} title={t('nodeSelector でノードを絞る — node-agent-ssd', 'Narrow the nodes with nodeSelector — node-agent-ssd', '使用 nodeSelector 缩小节点范围——node-agent-ssd')} done={!!dsSsd}>
        <PresetPicker
          presets={[
            { id: 'ssd', ok: true, title: 'disktype=ssd' },
            { id: 'ssd-tol', ok: true, title: 'disktype=ssd + toleration maintenance' },
          ]}
          value={ssdTol ? 'ssd-tol' : 'ssd'}
          onChange={(id) => setSsdTol(id === 'ssd-tol')}
        />
        <Expectation ok>
          {ssdTol
            ? t('201。maintenance taint を許容するので、worker-1 にあってもなくても worker-1 に 1 つ (実測: 同じ秒に SuccessfulCreate → Scheduled to worker-1)', '201. It tolerates the maintenance taint, so worker-1 gets one either way (measured: SuccessfulCreate → Scheduled to worker-1 in the same second)', '201。它容忍 maintenance 污点，因此无论如何 worker-1 都会获得一个（实测：同一秒内 SuccessfulCreate → 调度到 worker-1）')
            : t(
                '201。seed の状態では disktype=ssd は worker-1 だけなので worker-1 に 1 つ。実測では worker-1 に利用者の maintenance=true:NoSchedule taint があり、desired 0 / current 0 のまま Event も出なかった',
                '201. In seed state only worker-1 has disktype=ssd, so worker-1 gets one. In our measurement worker-1 had the user’s maintenance=true:NoSchedule taint: desired stayed 0 / current 0 and no Event was emitted at all',
                '201。初始状态下只有 worker-1 具有 disktype=ssd，因此 worker-1 获得一个。在我们的实测中，worker-1 带有用户的 maintenance=true:NoSchedule 污点：desired 保持 0 / current 0，且完全没有发出 Event',
              )}
        </Expectation>
        <EligibleNodes nodes={nodes} tpl={templateOf(ssdManifest)} title={t('いまのノードで予想される対象', 'Predicted for the nodes as they are now', '根据当前节点状态预测')} />
        <HttpExchange
          spec={kubeSpec({ label: t('DaemonSet node-agent-ssd を作成', 'Create DaemonSet node-agent-ssd', '创建 DaemonSet node-agent-ssd'), method: 'POST', path: kpath(RES.daemonsets), params: [FM], body: ssdManifest })}
          runId={ssd.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={ssd.finish}
        />
        {ssd.last && <ResultSummary entry={ssd.last.entry} expectOk />}
        <ClusterBoard filter={(p) => ownedBy(p, 'node-agent-ssd')} title={t('node-agent-ssd の Pod', 'node-agent-ssd Pods', 'node-agent-ssd 的 Pod')} />

        <Section title={t('ノードを変えて、DaemonSet の反応を見る (ノードへの書き込み)', 'Change a node and watch the DaemonSet react (node writes)', '修改节点并观察 DaemonSet 的反应（节点写入）')}>
          <NodeSeedDiff />
          <Card>
            <ol className="list-decimal space-y-3 pl-5 text-sm">
              <li>
                <p>
                  {t(
                    'worker-2 に disktype=ssd を付ける → daemonset-controller が worker-2 にも node-agent-ssd の Pod を作る。seed に戻す (上の「seed の値に戻す」) と、その Pod は消される',
                    'Give worker-2 disktype=ssd → daemonset-controller creates a node-agent-ssd Pod on worker-2 too. Reset to seed (the button above) and that Pod is deleted',
                    '为 worker-2 添加 disktype=ssd → daemonset-controller 也会在 worker-2 上创建 node-agent-ssd Pod。通过上方按钮恢复到初始状态后，该 Pod 会被删除',
                  )}
                </p>
                <Expectation ok>
                  {t(
                    '200。カスタムラベル (probe-ds=yes) で実測: ラベルを付けた同じ秒に SuccessfulCreate、2 秒以内に Running。外すと同じ秒に SuccessfulDelete、4 秒以内に Pod が消えた',
                    '200. Measured with a custom label (probe-ds=yes): SuccessfulCreate in the same second the label was added, Running within 2 s. Removing it gave SuccessfulDelete in the same second; the Pod was gone within 4 s',
                    '200。使用自定义标签（probe-ds=yes）实测：添加标签的同一秒内 SuccessfulCreate，2 秒内 Running。移除标签时同一秒内 SuccessfulDelete，4 秒内 Pod 消失',
                  )}
                </Expectation>
                <HttpExchange
                  spec={kubeSpec({ label: t('worker-2 に disktype=ssd', 'Label worker-2 disktype=ssd', '为 worker-2 添加 disktype=ssd 标签'), method: 'PATCH', path: kpath(RES.nodes, 'worker-2'), contentType: CT.merge, params: [FM], body: { metadata: { labels: { disktype: 'ssd' } } } })}
                  runId={nodeRun.runId}
                  disabled={!dsSsd}
                  sendLabel={t('ラベルを付ける (PATCH)', 'Add label (PATCH)', '添加标签（PATCH）')}
                  onResponse={nodeRun.finish}
                />
              </li>
              <li>
                <p>
                  {t(
                    'control-plane を cordon してから、その上の node-agent の Pod を消す (node-agent が control-plane を許容しているとき)',
                    'Cordon control-plane, then delete the node-agent Pod on it (when node-agent tolerates control-plane)',
                    'cordon control-plane，然后删除其上的 node-agent Pod（node-agent 容忍 control-plane 时）',
                  )}
                </p>
                <Expectation ok>
                  {t('実測: 5 秒後に daemonset-controller が control-plane に新しい Pod を作り Running。DaemonSet の Pod は node.kubernetes.io/unschedulable を許容している', 'Measured: 5 s later daemonset-controller created a new Pod on control-plane, Running. DaemonSet Pods tolerate node.kubernetes.io/unschedulable', '实测：5 秒后 daemonset-controller 在 control-plane 上创建了新 Pod，状态为 Running。DaemonSet 的 Pod 容忍 node.kubernetes.io/unschedulable')}
                </Expectation>
                <HttpExchange
                  spec={kubeSpec({ label: t('control-plane を cordon', 'Cordon control-plane', 'cordon control-plane'), method: 'PATCH', path: kpath(RES.nodes, 'control-plane'), contentType: CT.merge, params: [FM], body: { spec: { unschedulable: true } } })}
                  runId={nodeRun.runId}
                  sendLabel={t('cordon (PATCH)', 'Cordon (PATCH)', 'cordon（PATCH）')}
                  onResponse={nodeRun.finish}
                />
              </li>
              <li>
                <p>
                  {t(
                    'control-plane に NoSchedule taint ds-test=yes を足す (merge patch は taint の配列を丸ごと置き換えるので、いまの taint も一緒に送る)。そのあと control-plane の Pod を消す',
                    'Add the NoSchedule taint ds-test=yes to control-plane (a merge patch replaces the whole taint list, so the current taints are sent along). Then delete the control-plane Pod',
                    '为 control-plane 添加 NoSchedule 污点 ds-test=yes（merge patch 会替换整个污点列表，因此会一并发送当前污点）。然后删除 control-plane 上的 Pod',
                  )}
                </p>
                <Expectation ok>
                  {t(
                    '実測: 動いている Pod はそのまま (4 秒後も desired/current は変わらず)。Pod を消すと作り直されず desired が 1 減る。taint を外すと約 6 秒で SuccessfulCreate',
                    'Measured: the running Pod stays (desired/current unchanged 4 s later). Delete it and it is not recreated; desired drops by 1. Remove the taint and SuccessfulCreate follows in about 6 s',
                    '实测：运行中的 Pod 保持不变（4 秒后 desired/current 仍不变）。删除后不会重建，desired 减 1。移除污点后约 6 秒内出现 SuccessfulCreate',
                  )}
                </Expectation>
                <HttpExchange
                  spec={kubeSpec({
                    label: t('control-plane に ds-test=yes:NoSchedule', 'Taint control-plane ds-test=yes:NoSchedule', '为 control-plane 添加污点 ds-test=yes:NoSchedule'),
                    method: 'PATCH',
                    path: kpath(RES.nodes, 'control-plane'),
                    contentType: CT.merge,
                    params: [FM],
                    body: { spec: { taints: [...cpTaints, { key: 'ds-test', value: 'yes', effect: 'NoSchedule' }] } },
                  })}
                  runId={nodeRun.runId}
                  sendLabel={t('taint を付ける (PATCH)', 'Add taint (PATCH)', '添加污点（PATCH）')}
                  onResponse={nodeRun.finish}
                />
              </li>
            </ol>
            <div className="mt-3 border-t border-slate-100 pt-3">
              <p className="mb-1 text-xs text-slate-600">{t('2 と 3 で使う: control-plane の node-agent の Pod を消す', 'For 2 and 3: delete the node-agent Pod on control-plane', '对第 2 和第 3 项：删除 control-plane 上的 node-agent Pod')}</p>
              <HttpExchange
                spec={kubeSpec({ label: t(`Pod ${cpPod?.metadata.name ?? '(none)'} を削除`, `Delete Pod ${cpPod?.metadata.name ?? '(none)'}`, `删除 Pod ${cpPod?.metadata.name ?? '（无）'}`), method: 'DELETE', path: kpath(RES.pods, cpPod?.metadata.name ?? '(none)') })}
                runId={nodeRun.runId}
                disabled={!cpPod}
                sendLabel={t('削除 (DELETE)', 'Delete (DELETE)', '删除（DELETE）')}
                onResponse={nodeRun.finish}
              />
              {!cpPod && <p className="text-xs text-slate-500">{t('control-plane に node-agent の Pod がありません (Step 3 で control-plane を許容してください)。', 'No node-agent Pod on control-plane (tolerate control-plane in Step 3).', 'control-plane 上没有 node-agent Pod（请在第 3 步容忍 control-plane）。')}</p>}
            </div>
          </Card>
          <ClusterBoard filter={(p) => DS_NAMES.some((n) => ownedBy(p, n))} title={t('node-agent / node-agent-ssd の Pod (ライブ)', 'node-agent / node-agent-ssd Pods (live)', 'node-agent / node-agent-ssd 的 Pod（实时）')} />
          {nodeRun.entries.length > 0 && <SequenceDiagram entries={nodeRun.entries} />}
          {nodeRun.last && <ChangeFeed since={nodeRun.last.since} kinds={['Node', 'Pod', 'DaemonSet', 'Event']} title={t('ノードを変えてから見えた変化', 'Changes since the node write', '节点写入后的变化')} />}
        </Section>
      </Step>

      <Step n={5} title={t('テンプレートを変える — ローリングアップデートと OnDelete', 'Change the template — rolling update and OnDelete', '修改模板——滚动更新与 OnDelete')} done={agentPods.length > 0 && agentPods.every((p) => p.metadata.labels?.['controller-revision-hash'] === newestHash) && agentRevs.length > 1}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              既定の updateStrategy は <code>RollingUpdate</code> (<code>maxUnavailable: 1</code>, <code>maxSurge: 0</code>、API サーバーが補う)。いまの node-agent: <strong>{strategy}</strong>
            </>,
            <>
              The default updateStrategy is <code>RollingUpdate</code> (<code>maxUnavailable: 1</code>, <code>maxSurge: 0</code>, filled in by the API server). node-agent now: <strong>{strategy}</strong>
            </>,
            <>
                          默认的 updateStrategy 为 <code>RollingUpdate</code>（<code>maxUnavailable: 1</code>、<code>maxSurge: 0</code>，由 API 服务器填入）。当前的 node-agent：<strong>{strategy}</strong>
            </>,
          )}
        </p>
        <Expectation ok>
          {strategy === 'OnDelete'
            ? t(
                '200。ControllerRevision は増えるが、Pod は 1 つも入れ替わらない (updatedNumberScheduled 0)。Pod を消すと、そのノードにだけ新しい版の Pod ができる (実測: 2 秒後)',
                '200. A new ControllerRevision appears, but no Pod is replaced (updatedNumberScheduled 0). Delete a Pod and only that node gets a new-version Pod (measured: 2 s later)',
                '200。出现新的 ControllerRevision，但不会替换任何 Pod（updatedNumberScheduled 0）。删除 Pod 后，只有该节点会获得新版本的 Pod（实测：2 秒后）',
              )
            : t(
                '200。1 ノードずつ「古い Pod を SuccessfulDelete → 同じノードに新しい Pod を SuccessfulCreate」。maxSurge 0 なので 1 つのノードに 2 つ並ぶことはない。実測: 3 ノードで 7 秒、updatedNumberScheduled 0 → 1 → 2 → 3',
                '200. One node at a time: SuccessfulDelete of the old Pod → SuccessfulCreate of the new one on the same node. With maxSurge 0 a node never has two. Measured: 7 s for 3 nodes, updatedNumberScheduled 0 → 1 → 2 → 3',
                '200。每次一个节点：先对旧 Pod SuccessfulDelete → 在同一节点上对新 Pod SuccessfulCreate。maxSurge 为 0 时，一个节点上永远不会同时存在两个 Pod。实测：3 个节点耗时 7 秒，updatedNumberScheduled 0 → 1 → 2 → 3',
              )}
        </Expectation>
        <Field label={t('環境変数 VERSION', 'Env var VERSION', '环境变量 VERSION')}>
          <input className={`${inputBase} w-28`} value={version} onChange={(e) => setVersion(e.target.value)} />
        </Field>
        <HttpExchange
          spec={kubeSpec({
            label: t(`node-agent の VERSION を ${version} に`, `Set node-agent VERSION to ${version}`, `将 node-agent 的 VERSION 设为 ${version}`),
            method: 'PATCH',
            path: kpath(RES.daemonsets, 'node-agent'),
            contentType: CT.strategic,
            params: [FM],
            body: { spec: { template: { spec: { containers: [{ name: 'agent', env: [{ name: 'VERSION', value: version }] }] } } } },
          })}
          runId={roll.runId}
          disabled={!ds}
          sendLabel={t('テンプレートを変える (PATCH)', 'Change template (PATCH)', '修改模板（PATCH）')}
          onResponse={roll.finish}
        />
        {roll.last && <ResultSummary entry={roll.last.entry} expectOk />}
        <ClusterBoard
          filter={(p) => ownedBy(p, 'node-agent')}
          highlight={(p) => !!newestHash && p.metadata.labels?.['controller-revision-hash'] === newestHash}
          title={t('node-agent の Pod (枠付き = 最新の版)', 'node-agent Pods (ringed = newest version)', 'node-agent 的 Pod（带圈表示最新版本）')}
        />
        <div className="flex flex-wrap gap-2 text-xs">
          {agentPods.map((p) => (
            <Badge key={p.metadata.name} color={p.metadata.labels?.['controller-revision-hash'] === newestHash ? 'green' : 'amber'}>
              {p.spec?.nodeName ?? 'Pending'}: {p.metadata.labels?.['controller-revision-hash']} · {podStatusText(p)}
            </Badge>
          ))}
        </div>
        {roll.entries.length > 0 && <SequenceDiagram entries={roll.entries} />}

        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('OnDelete に切り替える', 'Switch to OnDelete', '切换为 OnDelete')}</h3>
          <div className="mb-2">
            <Note>
              {t(
                '実測: 200 で保存は {"type":"OnDelete","rollingUpdate":{"maxUnavailable":1,"maxSurge":0}} (rollingUpdate は残るがエラーにならない)。updateStrategy だけの変更では ControllerRevision は増えない',
                'Measured: 200, stored as {"type":"OnDelete","rollingUpdate":{"maxUnavailable":1,"maxSurge":0}} (rollingUpdate stays, no error). Changing only updateStrategy adds no ControllerRevision',
                '实测：200，保存为 {"type":"OnDelete","rollingUpdate":{"maxUnavailable":1,"maxSurge":0}}（rollingUpdate 保留，无错误）。仅修改 updateStrategy 不会增加 ControllerRevision',
              )}
            </Note>
          </div>
          <HttpExchange
            spec={kubeSpec({ label: t('node-agent を OnDelete に', 'Set node-agent to OnDelete', '将 node-agent 设为 OnDelete'), method: 'PATCH', path: kpath(RES.daemonsets, 'node-agent'), contentType: CT.merge, params: [FM], body: { spec: { updateStrategy: { type: 'OnDelete' } } } })}
            runId={roll.runId}
            disabled={!ds}
            sendLabel={t('OnDelete にする (PATCH)', 'Set OnDelete (PATCH)', '设置 OnDelete（PATCH）')}
            onResponse={roll.finish}
          />
          {agentPods.length > 0 && (
            <div className="mt-3 space-y-2">
              <Field label={t('消す Pod (OnDelete ではこれが入れ替えの合図)', 'Pod to delete (with OnDelete, this triggers the replacement)', '要删除的 Pod（使用 OnDelete 时，删除会触发替换）')}>
                <Select value={podName} onChange={setPodPick} options={agentPods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${p.spec?.nodeName ?? 'Pending'})` }))} />
              </Field>
              <HttpExchange
                spec={kubeSpec({ label: t(`Pod ${podName} を削除`, `Delete Pod ${podName}`, `删除 Pod ${podName}`), method: 'DELETE', path: kpath(RES.pods, podName || '(none)') })}
                runId={roll.runId}
                disabled={!podName}
                sendLabel={t('削除 (DELETE)', 'Delete (DELETE)', '删除（DELETE）')}
                onResponse={roll.finish}
              />
            </div>
          )}
        </Card>

        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('ControllerRevision (テンプレートの版、ライブ)', 'ControllerRevisions (template versions, live)', 'ControllerRevision（模板版本，实时）')}</h3>
          {revisions.length === 0 ? (
            <p className="text-xs text-slate-500">{t('まだありません', 'None yet', '暂无')}</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <th className="py-1 pr-2">name</th>
                  <th className="w-20 py-1 pr-2">revision</th>
                  <th className="py-1">owner</th>
                </tr>
              </thead>
              <tbody className="font-mono">
                {revisions.map((r) => (
                  <tr key={r.metadata.name} className="border-b border-slate-100">
                    <td className="py-1 pr-2">{r.metadata.name}</td>
                    <td className="py-1 pr-2">{num(r.revision)}</td>
                    <td className="py-1">DaemonSet/{ownerOf(r)?.name}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>
              {t(
                '名前の末尾 = Pod のラベル controller-revision-hash。data には spec.template ($patch: replace) が丸ごと入っている。テンプレートを変えるたびに 1 つ増える (revisionHistoryLimit 既定 10)',
                'The name suffix = the Pods’ controller-revision-hash label. data holds the whole spec.template ($patch: replace). Each template change adds one (revisionHistoryLimit defaults to 10)',
                '名称后缀 = Pod 的 controller-revision-hash 标签。data 保存完整的 spec.template（$patch: replace）。每次模板变化增加一个（revisionHistoryLimit 默认为 10）',
              )}
            </li>
            <li>
              {t(
                'kubectl rollout undo ds/node-agent は ControllerRevision を labelSelector app=node-agent で LIST し、前の版のテンプレートを strategic merge patch で戻す。新しい ControllerRevision は作られず、既存のものの revision 番号が繰り上がった (4 → 6)',
                'kubectl rollout undo ds/node-agent LISTs ControllerRevisions with labelSelector app=node-agent and patches the previous template back (strategic merge). No new ControllerRevision was created; the existing one got a higher revision number (4 → 6)',
                'kubectl rollout undo ds/node-agent 会以 labelSelector app=node-agent LIST ControllerRevision，并将上一个模板补丁回去（strategic merge）。不会创建新的 ControllerRevision，现有 ControllerRevision 的 revision 编号变大（4 → 6）',
              )}
            </li>
          </ul>
        </Card>
      </Step>

      <Section title={t('片付け', 'Clean up', '清理')}>
        <Card>
          <p className="mb-2 text-sm text-slate-600">
            {t(
              'DaemonSet node-agent と node-agent-ssd を DELETE します。Pod と ControllerRevision はガベージコレクタが消す (実測: 3 秒以内)。ノードを変えたなら Step 4 の「seed の値に戻す」も押してください。',
              'Sends DELETE for the DaemonSets node-agent and node-agent-ssd. The garbage collector removes their Pods and ControllerRevisions (measured: within 3 s). If you changed nodes, also press “reset to seed” in Step 4.',
              '为 DaemonSet node-agent 和 node-agent-ssd 发送 DELETE。垃圾回收器会删除其 Pod 和 ControllerRevision（实测：3 秒内）。如果修改过节点，请在第 4 步点击“恢复到初始状态”。',
            )}
          </p>
          <div className="flex items-center gap-3">
            <Button small variant="danger" onClick={() => void cleanup()}>
              {t('node-agent と node-agent-ssd を削除', 'Delete node-agent and node-agent-ssd', '删除 node-agent 和 node-agent-ssd')}
            </Button>
            {cleanMsg && <span className="font-mono text-xs text-slate-600">{cleanMsg}</span>}
          </div>
          <div className="mt-2">
            <Note>
              {t('DaemonSet の DELETE は 200 で、本体ではなく kind Status (status Success) が返る。ないものは 404 NotFound "daemonsets.apps \\"node-agent-ssd\\" not found"', 'DELETE on a DaemonSet returns 200 with kind Status (status Success), not the object. A missing one gives 404 NotFound "daemonsets.apps \\"node-agent-ssd\\" not found"', '对 DaemonSet 执行 DELETE 返回 200 和 kind Status（status 为 Success），而不是对象本身。目标不存在时返回 404 NotFound "daemonsets.apps \\"node-agent-ssd\\" not found"')}
            </Note>
          </div>
        </Card>
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-48 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '解决方法')}</th>
              </tr>
            </thead>
            <tbody>
              {[
                ['422 `selector` does not match template `labels`', t('selector がテンプレートのラベルに合わない、または書いていない', 'The selector does not match the template labels, or is missing', '标签选择算符与模板标签不匹配，或未设置'), t('テンプレートのラベルが selector を含むようにする', 'Make the template labels include the selector', '让模板标签包含标签选择算符')],
                ['422 spec.selector: … field is immutable', t('作成後に selector を変えようとした', 'Tried to change the selector after creation', '创建后尝试修改标签选择算符'), t('別の名前で作り直す', 'Recreate under another name', '以其他名称重新创建')],
                ['422 maxUnavailable: … cannot be 0 when maxSurge is 0', t('入れ替えの余地がない', 'No room to replace anything', '没有空间替换任何 Pod'), t('どちらかを 1 以上にする (既定は maxUnavailable 1)', 'Set one of them to 1 or more (default maxUnavailable 1)', '将其中一个设为 1 或更大（默认 maxUnavailable 1）')],
                ['Warning: unknown field "spec.replicas"', t('DaemonSet に replicas はない (201 で保存されるが無視)', 'DaemonSets have no replicas (stored with 201, field dropped)', 'DaemonSet 没有 replicas（仍以 201 保存，但字段被丢弃）'), t('数はノードのラベル・taint で調整する', 'Control the count via node labels / taints', '通过节点标签 / 污点控制数量')],
                ['409 AlreadyExists', t('同じ名前の DaemonSet がある', 'A DaemonSet with that name exists', '同名 DaemonSet 已存在'), t('PATCH で変えるか、消してから作る', 'PATCH it, or delete and recreate', '通过 PATCH 修改，或删除后重新创建')],
                [t('desired 0 (エラーなし)', 'desired 0 (no error)', 'desired 为 0（无错误）'), t('nodeSelector に合うノードがない、または taint を許容していない。Event も出ない', 'No node matches the nodeSelector, or its taints are not tolerated. No Event either', '没有节点匹配 nodeSelector，或其污点不被容忍。也不会产生 Event'), t('ノードのラベル・taint と toleration を見比べる', 'Compare node labels / taints with the tolerations', '对照节点标签 / 污点与容忍度')],
              ].map(([err, cause, fix]) => (
                <tr key={String(err)} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-2 font-mono">{err}</td>
                  <td className="py-1.5 pr-2">{cause}</td>
                  <td className="py-1.5">{fix}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '使用 kubectl 查看相同结果')}>
        <ul>
          <li>
            <code>kubectl -n demo get ds,pods -o wide</code> — {t('DESIRED / CURRENT / READY / UP-TO-DATE / AVAILABLE は status のフィールド', 'DESIRED / CURRENT / READY / UP-TO-DATE / AVAILABLE are the status fields', 'DESIRED / CURRENT / READY / UP-TO-DATE / AVAILABLE 是 status 字段')}
          </li>
          <li>
            <code>kubectl -n demo get pod -l app=node-agent -o jsonpath='{'{.items[0].spec.affinity}'}'</code> — {t('コントローラが足した matchFields', 'the matchFields the controller added', '控制器添加的 matchFields')}
          </li>
          <li>
            <code>kubectl -n demo rollout history ds/node-agent</code> / <code>kubectl -n demo get controllerrevisions</code>
          </li>
          <li>
            <code>kubectl -n demo rollout undo ds/node-agent</code>
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/nodes/taints', label: t('Taint と Toleration', 'Taints and tolerations', '污点与容忍度'), why: t('NoSchedule / NoExecute / PreferNoSchedule の違い', 'NoSchedule vs NoExecute vs PreferNoSchedule', 'NoSchedule、NoExecute、PreferNoSchedule 的区别') },
          { to: '/nodes/scheduling', label: t('スケジューリング', 'Scheduling', '调度'), why: t('nodeSelector・affinity・taint で Pod の置き場所を決める', 'Placing Pods with nodeSelector, affinity and taints', '使用 nodeSelector、affinity 和污点决定 Pod 的放置位置') },
          {
            to: '/nodes/maintenance',
            label: t('ノードのメンテナンス', 'Node maintenance', '节点维护'),
            why: t(
              'kubectl drain は cordon してから Pod ごとに Eviction を送る。DaemonSet の Pod は cordon されたノードにも作り直されるので --ignore-daemonsets で対象から外す',
              'kubectl drain cordons the node, then sends an Eviction per Pod. DaemonSet Pods are recreated even on cordoned nodes, hence --ignore-daemonsets to leave them out',
              'kubectl drain 会先 cordon 节点，再为每个 Pod 发送 Eviction。DaemonSet 的 Pod 即使在已 cordon 的节点上也会重建，因此使用 --ignore-daemonsets 将它们排除',
            ),
          },
          { to: '/workloads/deployments', label: 'Deployment', why: t('replicas で数を決めるワークロードとの比較', 'Compare with the workload whose count is replicas', '与以 replicas 决定数量的工作负载比较') },
        ]}
      />
    </Page>
  );
}

/** ノードごとに「置かれるはず / 置かれない理由」を出す (クライアント側の予想) */
function EligibleNodes({ nodes, tpl, title }: { nodes: K8sObject[]; tpl: PodTemplate | undefined; title: string }) {
  return (
    <div className="rounded-md border border-slate-200 bg-slate-50 p-2 text-xs">
      <div className="mb-1 font-semibold text-slate-600">
        {title} <span className="font-normal text-slate-400">({t('予想。決めるのは daemonset-controller', 'a prediction; daemonset-controller decides', '（预测。最终由 daemonset-controller 决定）')})</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {nodes.map((n) => {
          const v = verdict(n, tpl);
          return (
            <Badge key={n.metadata.name} color={v.ok ? 'green' : 'slate'}>
              {v.ok ? '●' : '○'} {n.metadata.name}: {tr(v.why)}
            </Badge>
          );
        })}
      </div>
    </div>
  );
}

const STATUS_FIELDS: Array<{ key: string; meaning: Text }> = [
  { key: 'desiredNumberScheduled', meaning: { ja: 'Pod を置くべきノードの数', en: 'Nodes that should run a Pod', 'zh-CN': '应运行 Pod 的节点数' } },
  { key: 'currentNumberScheduled', meaning: { ja: 'そのうち実際に Pod があるノードの数', en: 'Of those, nodes that do run one', 'zh-CN': '其中实际运行了 Pod 的节点数' } },
  { key: 'numberReady', meaning: { ja: 'Pod が Ready のノードの数', en: 'Nodes whose Pod is Ready', 'zh-CN': 'Pod 已就绪的节点数' } },
  { key: 'updatedNumberScheduled', meaning: { ja: '最新のテンプレートの Pod があるノードの数 (0 のときはフィールドごと省かれる)', en: 'Nodes running the newest template (omitted entirely when 0)', 'zh-CN': '运行最新模板的节点数（为 0 时整个字段被省略）' } },
  {
    key: 'numberMisscheduled',
    meaning: {
      ja: '置くべきでないノードで動いている Pod の数。実測: そういうノードに selector に合う素の Pod を置くと同じ秒に SuccessfulDelete され、この値は 0 のままだった',
      en: 'Pods running on nodes that should not have one. Measured: a bare Pod matching the selector on such a node got SuccessfulDelete in the same second, and this stayed 0',
      'zh-CN': '在不该运行 Pod 的节点上运行的 Pod 数。实测：在此类节点上放置匹配标签选择算符的裸 Pod，会在同一秒内被 SuccessfulDelete，此值保持 0',
    },
  },
];

function DsStatus({ ds }: { ds: K8sObject | undefined }) {
  return (
    <Card>
      <h3 className="mb-2 text-sm font-semibold">{t('DaemonSet node-agent の status (ライブ)', 'DaemonSet node-agent status (live)', 'DaemonSet node-agent 的 status（实时）')}</h3>
      <FieldList
        rows={STATUS_FIELDS.map((f) => ({
          term: (
            <span className="flex items-baseline justify-between gap-2">
              <span>{f.key}</span>
              <span className="font-semibold">{ds ? num(ds.status?.[f.key]) : '—'}</span>
            </span>
          ),
          desc: tr(f.meaning),
        }))}
      />
      <div className="mt-3">
        <Note>{t('すべて daemonset-controller が書く。replicas の代わりに「ノードの数」で数える', 'All written by daemonset-controller. It counts nodes instead of replicas', '全部由 daemonset-controller 写入。它以节点数而非 replicas 计数')}</Note>
      </div>
    </Card>
  );
}
