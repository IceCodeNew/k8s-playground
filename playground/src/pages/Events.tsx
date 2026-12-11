import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { HttpExchange } from '../components/HttpExchange';
import { JsonView } from '../components/JsonView';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Lane } from '../components/TracePanel';
import { Badge, Callout, Card, Expectation, Field, FieldList, inputBase, Note, Page, PresetPicker, Related, Section, Select, Step } from '../components/ui';
import { listOf, useCluster, type K8sObject } from '../lib/cluster';
import { responseJson } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { kpath, kubeSpec, RES } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun, type TraceEntry } from '../lib/trace';

// ---------------------------------------------------------------------------
// Event を 1 行にする
// ---------------------------------------------------------------------------

type EventRow = {
  key: string;
  ts: number;
  iso: string;
  type: string;
  reason: string;
  controller: string;
  lane: string;
  kind: string;
  name: string;
  namespace: string;
  note: string;
  count?: number;
  obj: K8sObject;
};

/** reportingController → シーケンス図のレーン (サーバーの informer と同じ決め方) */
function laneOf(controller: string, instance: string | undefined): string {
  if (controller === 'kubelet' && instance) return `kubelet/${instance}`;
  if (controller === 'node-controller') return 'node-lifecycle-controller';
  return controller;
}

function toRow(e: K8sObject): EventRow {
  const src = e.deprecatedSource as { component?: string; host?: string } | undefined;
  const controller = e.reportingController || src?.component || 'unknown';
  const instance = e.reportingInstance || src?.host;
  const iso = e.eventTime || e.metadata.creationTimestamp || '';
  return {
    key: `${e.metadata.namespace ?? ''}/${e.metadata.name}`,
    ts: iso ? Date.parse(iso) : 0,
    iso,
    type: e.type ?? 'Normal',
    reason: e.reason ?? '',
    controller,
    lane: laneOf(controller, instance),
    kind: e.regarding?.kind ?? '',
    name: e.regarding?.name ?? '',
    namespace: e.metadata.namespace ?? '',
    note: e.note ?? '',
    count: e.series?.count ?? e.deprecatedCount,
    obj: e,
  };
}

// ---------------------------------------------------------------------------
// 実測した Event (k8s-facts から)
// ---------------------------------------------------------------------------

const MEASURED: Array<{ who: string; reason: string; note: string; when: Text }> = [
  { who: 'deployment-controller', reason: 'ScalingReplicaSet', note: 'Scaled up replica set web-c9c959f86 from 0 to 3', when: { ja: 'Deployment を作った / scale した', en: 'Deployment created / scaled', 'zh-CN': '创建 Deployment 或调整其副本数' } },
  { who: 'replicaset-controller', reason: 'SuccessfulCreate', note: 'Created pod: web-c9c959f86-nbz9r', when: { ja: 'Pod が足りない', en: 'Pods missing', 'zh-CN': 'Pod 数量不足' } },
  { who: 'replicaset-controller', reason: 'SuccessfulDelete', note: 'Deleted pod: web-c9c959f86-2xx9w', when: { ja: 'Pod が多すぎる (scale down・養子縁組)', en: 'Too many Pods (scale down, adoption)', 'zh-CN': 'Pod 数量过多（缩容、接管）' } },
  { who: 'default-scheduler', reason: 'Scheduled', note: 'Successfully assigned demo/web-c9c959f86-ch9sq to worker-1', when: { ja: 'ノードを決めた (binding)', en: 'Picked a node (binding)', 'zh-CN': '选定节点（绑定）' } },
  {
    who: 'default-scheduler',
    reason: 'FailedScheduling',
    note: '0/3 nodes are available: 1 node(s) had untolerated taint(s), 2 Insufficient cpu. preemption: 0/3 nodes are available: 3 Preemption is not helpful for scheduling.',
    when: { ja: 'どのノードにも置けない (Pending)', en: 'No node fits (Pending)', 'zh-CN': '没有符合条件的节点（Pending）' },
  },
  { who: 'kubelet', reason: 'Pulling / Pulled', note: 'Pulling image "traefik/whoami:v1.12.0" / Container image "traefik/whoami:v1.12.0" already present on machine and can be accessed by the pod', when: { ja: 'イメージの取得', en: 'Image pull', 'zh-CN': '拉取镜像' } },
  { who: 'kubelet', reason: 'Created / Started', note: 'Container created / Container started', when: { ja: 'コンテナ起動', en: 'Container start', 'zh-CN': '启动容器' } },
  { who: 'kubelet', reason: 'Unhealthy', note: 'Readiness probe failed: HTTP probe failed with statuscode: 500', when: { ja: 'プローブ失敗', en: 'Probe failure', 'zh-CN': '探针检查失败' } },
  { who: 'kubelet', reason: 'Killing', note: 'Container whoami failed liveness probe, will be restarted', when: { ja: 'コンテナを止める', en: 'Stopping a container', 'zh-CN': '停止容器' } },
  { who: 'kubelet', reason: 'Failed', note: 'Error: configmap "app-config" not found', when: { ja: '名前の参照を解決できない', en: 'A name reference cannot be resolved', 'zh-CN': '找不到按名称引用的对象' } },
  { who: 'taint-eviction-controller', reason: 'TaintManagerEviction', note: 'Marking for deletion Pod demo/ssd-pod', when: { ja: 'NoExecute の taint で追い出す', en: 'Evicting for a NoExecute taint', 'zh-CN': '因 NoExecute 污点而驱逐 Pod' } },
  { who: 'node-controller', reason: 'NodeNotReady', note: 'Node worker-2 status is now: NodeNotReady', when: { ja: 'ハートビートが途絶えた (default 名前空間)', en: 'Heartbeats stopped (default namespace)', 'zh-CN': '心跳中断（default 命名空间）' } },
];

// ---------------------------------------------------------------------------
// fieldSelector の実験
// ---------------------------------------------------------------------------

type FsPreset = { id: string; ok: boolean; title: Text; explain: Text; selector: (pod: string) => string; check?: (e: ApiEvent, pod: string) => boolean };

type ApiEvent = {
  metadata?: { name?: string; uid?: string; namespace?: string; creationTimestamp?: string };
  type?: string;
  reason?: string;
  note?: string;
  message?: string;
  eventTime?: string;
  reportingController?: string;
  reportingComponent?: string;
  reportingInstance?: string;
  regarding?: { kind?: string; name?: string };
  involvedObject?: { kind?: string; name?: string };
  [k: string]: unknown;
};
type ApiEventList = { kind?: string; items?: ApiEvent[] };

const FS_PRESETS: FsPreset[] = [
  {
    id: 'regarding',
    ok: true,
    title: { ja: 'regarding.name=<Pod>', en: 'regarding.name=<Pod>', 'zh-CN': 'regarding.name=<Pod>' },
    explain: {
      ja: '200 EventList。サーバーがこのフィールドで絞れるかは送るまで分からない。下の判定で、返ってきた items が全部その Pod についてのものか確かめる',
      en: '200 EventList. Whether the server can filter on this field is only known once you send it; the check below tells you whether every returned item is about that Pod',
      'zh-CN': '200 EventList。发送请求后才能确认服务器是否支持按此字段筛选。下方会检查返回的 items 是否都指向该 Pod',
    },
    selector: (pod) => `regarding.name=${pod}`,
    check: (e, pod) => e.regarding?.name === pod,
  },
  {
    id: 'warning',
    ok: true,
    title: { ja: 'type=Warning', en: 'type=Warning', 'zh-CN': 'type=Warning' },
    explain: { ja: '200 EventList。返った items が全部 Warning なら、type で絞れている', en: '200 EventList. If every returned item is a Warning, the server filtered on type', 'zh-CN': '200 EventList。如果返回的 items 全是 Warning，说明服务器按 type 筛选了结果' },
    selector: () => 'type=Warning',
    check: (e) => e.type === 'Warning',
  },
  {
    id: 'scheduled',
    ok: true,
    title: { ja: 'reason=Scheduled', en: 'reason=Scheduled', 'zh-CN': 'reason=Scheduled' },
    explain: { ja: '200 EventList。scheduler がノードを決めた記録だけが返れば、reason で絞れている', en: '200 EventList. If only the scheduler’s binding records come back, the server filtered on reason', 'zh-CN': '200 EventList。如果只返回调度器绑定节点的记录，说明服务器按 reason 筛选了结果' },
    selector: () => 'reason=Scheduled',
    check: (e) => e.reason === 'Scheduled',
  },
  {
    id: 'involved',
    ok: false,
    title: { ja: 'involvedObject.name=<Pod> (core v1 の名前)', en: 'involvedObject.name=<Pod> (the core v1 name)', 'zh-CN': 'involvedObject.name=<Pod>（core v1 的字段名）' },
    explain: {
      ja: 'involvedObject は core v1 の Event での呼び名で、events.k8s.io/v1 では同じ欄を regarding と呼ぶ。サーバーが知らないフィールド名は 400 で断られる (Pod で実測: "field label not supported: metadata.labels.app")',
      en: 'involvedObject is what the core v1 Event calls it; events.k8s.io/v1 calls the same field regarding. Field names the server does not know are refused with 400 (measured on Pods: "field label not supported: metadata.labels.app")',
      'zh-CN': 'core v1 中的 Event 使用 involvedObject，events.k8s.io/v1 中的同一字段叫 regarding。服务器对不支持的字段返回 400（对 Pod 实测的响应为 "field label not supported: metadata.labels.app"）',
    },
    selector: (pod) => `involvedObject.name=${pod}`,
  },
];

/** 同じレコードを 2 つの API で見たときのフィールドの対応 (events.k8s.io/v1 ↔ core v1) */
const FIELD_PAIRS: Array<[string, string]> = [
  ['regarding', 'involvedObject'],
  ['note', 'message'],
  ['reportingController', 'reportingComponent'],
  ['reportingInstance', 'reportingInstance'],
  ['eventTime', 'eventTime'],
  ['type', 'type'],
  ['reason', 'reason'],
  ['deprecatedSource', 'source'],
  ['deprecatedLastTimestamp', 'lastTimestamp'],
];

const show = (v: unknown) => (v === undefined ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v));

function EventTable({ items }: { items: ApiEvent[] }) {
  return (
    <table className="w-full text-xs">
      <thead>
        <tr className="border-b border-slate-200 text-left text-slate-500">
          <th className="py-1 pr-2">type</th>
          <th className="py-1 pr-2">reason</th>
          <th className="py-1 pr-2">reportingController</th>
          <th className="py-1 pr-2">regarding</th>
          <th className="py-1">note</th>
        </tr>
      </thead>
      <tbody>
        {items.map((e, i) => (
          <tr key={e.metadata?.uid ?? i} className="border-b border-slate-100 align-top">
            <td className="py-1 pr-2">{e.type === 'Warning' ? <Badge color="amber">Warning</Badge> : <span className="text-slate-500">{e.type}</span>}</td>
            <td className="py-1 pr-2 font-mono font-semibold">{e.reason}</td>
            <td className="py-1 pr-2 font-mono">{e.reportingController}</td>
            <td className="py-1 pr-2 font-mono">
              {e.regarding?.kind}/{e.regarding?.name}
            </td>
            <td className="py-1 break-all text-slate-700">{e.note}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Events() {
  const cluster = useCluster();
  const all = listOf(cluster, 'Event').map(toRow).sort((a, b) => b.ts - a.ts);
  // 一覧の絞り込み
  const [kindFilter, setKindFilter] = useState('*');
  const [laneFilter, setLaneFilter] = useState('*');
  const [warningOnly, setWarningOnly] = useState(false);
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  // Step 1
  const poke = useRun();
  const [victim, setVictim] = useState('');
  // Step 2
  const [fsId, setFsId] = useState('regarding');
  const [podPick, setPodPick] = useState('');
  const [fsResult, setFsResult] = useState<{ entry: TraceEntry; preset: FsPreset; pod: string } | null>(null);
  // Step 3
  const [coreEntry, setCoreEntry] = useState<TraceEntry | null>(null);
  const [newEntry, setNewEntry] = useState<TraceEntry | null>(null);

  const kinds = [...new Set(all.map((r) => r.kind).filter(Boolean))].sort();
  const lanes = [...new Set(all.map((r) => r.lane))].sort();
  const q = text.trim().toLowerCase();
  const rows = all.filter(
    (r) =>
      (kindFilter === '*' || r.kind === kindFilter) &&
      (laneFilter === '*' || r.lane === laneFilter) &&
      (!warningOnly || r.type === 'Warning') &&
      (!q || r.reason.toLowerCase().includes(q) || r.note.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)),
  );
  const pickedRow = all.find((r) => r.key === picked);
  const nodeEvents = all.filter((r) => r.kind === 'Node');

  const webPods = listOf(cluster, 'Pod').filter((p) => p.metadata.labels?.app === 'web' && !p.metadata.deletionTimestamp);
  const victimName = webPods.some((p) => p.metadata.name === victim) ? victim : (webPods[0]?.metadata.name ?? '');

  // regarding.name の候補: Event に出てくる Pod (新しい順) + いまある Pod
  const podNames = [...new Set([...all.filter((r) => r.kind === 'Pod' && r.namespace === 'demo').map((r) => r.name), ...listOf(cluster, 'Pod').map((p) => p.metadata.name)])];
  const pod = podNames.includes(podPick) ? podPick : (podNames[0] ?? 'web-xxxxx');
  const fs = FS_PRESETS.find((p) => p.id === fsId) ?? FS_PRESETS[0];
  const fsSpec = kubeSpec({
    label: t(`Event を fieldSelector ${fs.selector(pod)} で一覧`, `List Events with fieldSelector ${fs.selector(pod)}`, `用 fieldSelector ${fs.selector(pod)} 筛选 Event`),
    path: kpath(RES.events),
    params: [{ key: 'fieldSelector', value: fs.selector(pod), hint: t('フィールドの値で絞る。使えるフィールドは種類ごとにサーバーが決めている', 'Filter by field values. Which fields work is decided by the server, per type', '按字段值筛选。可用字段由服务器按资源类型决定') }],
  });
  const fsList = responseJson<ApiEventList>(fsResult?.entry);
  const fsItems = fsList?.kind === 'EventList' ? (fsList.items ?? []) : null;
  const fsMatching = fsItems && fsResult?.preset.check ? fsItems.filter((e) => fsResult.preset.check?.(e, fsResult.pod)).length : null;

  const coreList = responseJson<ApiEventList>(coreEntry);
  const newList = responseJson<ApiEventList>(newEntry);
  const coreByUid = new Map((coreList?.items ?? []).map((e) => [e.metadata?.uid ?? '', e]));
  const pair = (newList?.items ?? []).map((e) => [e, coreByUid.get(e.metadata?.uid ?? '')] as const).find(([, c]) => !!c);

  return (
    <Page
      title={t('イベント', 'Events', '事件')}
      lead={t(
        <>
          <p>コントローラ・スケジューラ・kubelet は、何かをするたびに <strong>Event</strong> というオブジェクトを API に書き残します。</p>
          <ul>
            <li>「deployment-controller が ReplicaSet を増やした」</li>
            <li>「scheduler が worker-1 に置いた」</li>
            <li>「kubelet がイメージを取ってきた」</li>
          </ul>
          <p>互いを呼び合わない部品たちの足跡を、あとから 1 列に並べられるのはこれのおかげです。</p>
          <p>
            このページの表は watch で受け取っている本物の Event です。右上のトレースやシーケンス図に出る<strong>青緑の点線 (watch で観測)</strong>も、この Event から描いています。
          </p>
        </>,
        <>
          <p>Controllers, the scheduler and kubelets write an <strong>Event</strong> object to the API whenever they do something:</p>
          <ul>
            <li>“deployment-controller scaled a ReplicaSet”</li>
            <li>“the scheduler put it on worker-1”</li>
            <li>“the kubelet pulled the image”</li>
          </ul>
          <p>Thanks to them, the trail of parts that never call each other can be lined up afterwards.</p>
          <p>
            The table on this page shows real Events received via watch. The <strong>teal dotted rows (seen via watch)</strong> in the trace and in the sequence diagrams are drawn from these same Events.
          </p>
        </>,
        <>
          <p>控制器、调度器和 kubelet 采取操作时，会向 API 写入 <strong>Event</strong> 对象，记录做过什么。</p>
          <ul>
            <li>“deployment-controller 调整了 ReplicaSet 的副本数”</li>
            <li>“调度器把 Pod 分配到 worker-1”</li>
            <li>“kubelet 拉取了镜像”</li>
          </ul>
          <p>各组件独立运行，可以根据这些记录按时间顺序还原它们的操作。</p>
          <p>下表显示通过监视收到的实际 Event。跟踪面板和时序图中的<strong>蓝绿色虚线</strong>也来自这些 Event。</p>
        </>,
      )}
    >
      <Step n={1} title={t('Event を起こしてみる (Pod を 1 つ消す)', 'Make some Events (delete one Pod)', '删除 1 个 Pod 以触发 Event')} done={poke.entries.some((e) => e.kind === 'watch')}>
        <RequireWeb why={t('消して作り直される Pod が要ります。', 'You need a Pod that gets deleted and recreated.', '本实验需要一个删除后会自动重建的 Pod。')} />
        <Expectation ok>
          {t(
            '200 で Pod が返る (deletionTimestamp 付き)。replicaset-controller がすぐに代わりを作る (SuccessfulCreate)。scheduler が置く (Scheduled)。kubelet が起動する (Pulled "already present on machine" → Created → Started)。それぞれが Event になって下の表とシーケンス図に出る。',
            '200 with the Pod (deletionTimestamp set). replicaset-controller immediately creates a replacement (SuccessfulCreate). The scheduler places it (Scheduled). The kubelet starts it (Pulled "already present on machine" → Created → Started). Each step becomes an Event in the table and the sequence diagram below.',
            '响应为 200，返回的 Pod 带有 deletionTimestamp。replicaset-controller 立即创建替代 Pod（SuccessfulCreate），调度器为其分配节点（Scheduled），kubelet 启动容器（Pulled "already present on machine" → Created → Started）。每一步都会生成 Event，显示在下方的表格和时序图中。',
          )}
        </Expectation>
        {webPods.length > 0 && (
          <Field label={t('消す Pod', 'Pod to delete', '要删除的 Pod')}>
            <Select value={victimName} onChange={setVictim} options={webPods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${p.spec?.nodeName ?? 'Pending'})` }))} />
          </Field>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${victimName} を削除`, `Delete Pod ${victimName}`, `删除 Pod ${victimName}`), method: 'DELETE', path: kpath(RES.pods, victimName || '(none)') })}
          runId={poke.runId}
          disabled={!victimName}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)', '删除（DELETE）')}
          onResponse={poke.finish}
        />
        {poke.last && <ResultSummary entry={poke.last.entry} expectOk />}
        {poke.entries.length > 0 && (
          <Section title={t('シーケンス図 (青緑の点線が Event)', 'Sequence diagram (teal dotted arrows are Events)', '时序图（蓝绿色虚线表示 Event）')}>
            <SequenceDiagram entries={poke.entries} />
          </Section>
        )}
        {poke.last && <ChangeFeed since={poke.last.since} kinds={['Event']} title={t('送ってから届いた Event', 'Events received since you sent', '发送请求后收到的 Event')} />}
      </Step>

      <Section title={t('ライブの Event 一覧 (新しい順)', 'Live Events (newest first)', '实时 Event（最新的在前）')} aside={<span className="text-xs text-slate-500">{rows.length} / {all.length}</span>}>
        <div className="flex flex-wrap items-end gap-3">
          <Field label={t('対象の種類', 'Regarding kind', '涉及的资源类型')}>
            <select className={`${inputBase} font-sans`} value={kindFilter} onChange={(e) => setKindFilter(e.target.value)}>
              <option value="*">{t('すべて', 'All', '全部')}</option>
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('書いたコンポーネント', 'Written by', '写入组件')}>
            <select className={`${inputBase} font-sans`} value={laneFilter} onChange={(e) => setLaneFilter(e.target.value)}>
              <option value="*">{t('すべて', 'All', '全部')}</option>
              {lanes.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </Field>
          <label className="flex items-center gap-1.5 pb-1.5 text-xs text-slate-600">
            <input type="checkbox" checked={warningOnly} onChange={(e) => setWarningOnly(e.target.checked)} />
            {t('Warning だけ', 'Warnings only', '仅显示 Warning')}
          </label>
          <Field label={t('検索 (reason / note / 名前)', 'Search (reason / note / name)', '搜索（reason、note 或名称）')}>
            <input className={`${inputBase} w-56`} value={text} onChange={(e) => setText(e.target.value)} placeholder="Scheduled, probe, web-…" />
          </Field>
        </div>
        <Card className="overflow-x-auto p-0">
          <div className="max-h-[480px] overflow-y-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-slate-50">
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <th className="px-2 py-1">{t('時刻', 'Time', '时间')}</th>
                  <th className="px-2 py-1">type</th>
                  <th className="px-2 py-1">reason</th>
                  <th className="px-2 py-1">{t('誰が', 'Who', '写入组件')}</th>
                  <th className="px-2 py-1">regarding</th>
                  <th className="px-2 py-1">note</th>
                  <th className="px-2 py-1">×</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 200).map((r) => (
                  <tr key={r.key} onClick={() => setPicked(r.key === picked ? null : r.key)} className={`cursor-pointer border-b border-slate-100 align-top hover:bg-indigo-50 ${r.key === picked ? 'bg-indigo-50' : ''}`}>
                    <td className="px-2 py-1 font-mono whitespace-nowrap text-slate-500" title={r.iso}>
                      {r.ts ? new Date(r.ts).toLocaleTimeString(t('ja-JP', 'en-US', 'zh-CN'), { hour12: false }) : '—'}
                    </td>
                    <td className="px-2 py-1">{r.type === 'Warning' ? <Badge color="amber">Warning</Badge> : <span className="text-slate-400">Normal</span>}</td>
                    <td className="px-2 py-1 font-mono font-semibold">{r.reason}</td>
                    <td className="px-2 py-1" title={r.controller}>
                      <Lane name={r.lane} />
                    </td>
                    <td className="px-2 py-1 font-mono whitespace-nowrap">
                      {r.kind}/{r.name}
                      {r.namespace !== 'demo' && <span className="ml-1 text-[10px] text-violet-700">{t('ns ', 'ns ', '命名空间 ')}{r.namespace}</span>}
                    </td>
                    <td className="px-2 py-1 break-all text-slate-700">{r.note}</td>
                    <td className="px-2 py-1 font-mono text-slate-500">{r.count ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length === 0 && <div className="p-3 text-xs text-slate-400">{t('(該当する Event はありません)', '(no matching Events)', '无匹配的 Event')}</div>}
          </div>
        </Card>
        <Note>
          {t(
            <ul>
              <li>「誰が」は reportingController (kubelet は reportingInstance のノード名付き、node-controller は node-lifecycle-controller のレーン)。</li>
              <li>k3s では managedFields の manager がどれも "k3s" になるので、誰がやったかを知る確かな手がかりは Event のほう。</li>
              <li>× は series.count (同じ Event がまとめられた回数)。</li>
              <li>行をクリックすると中身が見えます。この表は playground サーバーが最新 400 件まで保持しています。</li>
            </ul>,
            <ul>
              <li>“Who” is reportingController (kubelet with the node name from reportingInstance; node-controller shown as the node-lifecycle-controller lane).</li>
              <li>In k3s every managedFields manager is "k3s", so Events are the reliable clue to who did what.</li>
              <li>× is series.count (how many times the same Event was folded together).</li>
              <li>Click a row to see it. The playground server keeps the latest 400 here.</li>
            </ul>,
            <ul>
              <li>“写入组件”来自 reportingController。kubelet 会附上 reportingInstance 中的节点名，node-controller 显示在 node-lifecycle-controller 泳道中。</li>
              <li>k3s 中 managedFields 的 manager 都显示为 "k3s"。要确认写入组件，请查看 Event。</li>
              <li>× 对应 series.count，表示同一个 Event 合并记录了多少次。</li>
              <li>点击一行查看详情。playground 服务器最多保留最新的 400 条。</li>
            </ul>,
          )}
        </Note>
        {pickedRow && <JsonView value={pickedRow.obj} className="max-h-[360px] overflow-y-auto" />}
      </Section>

      <Section title={t('誰がどんな Event を書くか (k3s v1.37.3 で実測)', 'Who writes which Events (measured on k3s v1.37.3)', '各组件写入的 Event（k3s v1.37.3 实测）')}>
        <FieldList
          rows={MEASURED.map((m) => ({
            term: m.reason,
            desc: <span className="font-mono break-all">{m.note}</span>,
            meta: (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <Lane name={laneOf(m.who, m.who === 'kubelet' ? 'worker-2' : undefined)} />
                <span>{tr(m.when)}</span>
              </span>
            ),
          }))}
        />
      </Section>

      <Step n={2} title={t('API で Event を絞り込む (fieldSelector)', 'Filter Events through the API (fieldSelector)', '通过 API 筛选 Event（fieldSelector）')} done={!!fsItems}>
        <PresetPicker presets={FS_PRESETS} value={fsId} onChange={setFsId} />
        {(fs.id === 'regarding' || fs.id === 'involved') && (
          <Field label={t('どの Pod について', 'About which Pod', '涉及的 Pod')}>
            <Select value={pod} onChange={setPodPick} options={(podNames.length ? podNames : [pod]).map((n) => ({ value: n, label: n }))} />
          </Field>
        )}
        <Expectation ok={fs.ok}>{tr(fs.explain)}</Expectation>
        <HttpExchange spec={fsSpec} sendLabel={t('一覧 (GET)', 'List (GET)', '列出（GET）')} onResponse={(e) => setFsResult({ entry: e, preset: fs, pod })} />
        {fsResult && <ResultSummary entry={fsResult.entry} expectOk={fsResult.preset.ok} />}
        {fsItems && (
          <Card className="overflow-x-auto">
            <div className="mb-2 text-xs">
              {t(`items ${fsItems.length} 件`, `${fsItems.length} items`, `${fsItems.length} 条`)}
              {fsMatching !== null && (
                <span className={`ml-2 font-semibold ${fsMatching === fsItems.length ? 'text-emerald-700' : 'text-amber-700'}`}>
                  {fsMatching === fsItems.length
                    ? t(`全部が条件 ${fsResult?.preset.selector(fsResult.pod)} に合っている (サーバーが絞った)`, `every item satisfies ${fsResult?.preset.selector(fsResult.pod)} (the server filtered)`, `所有条目都符合 ${fsResult?.preset.selector(fsResult.pod)}（服务器已筛选）`)
                    : t(`注意: 条件に合うのは ${fsMatching} 件だけ`, `Note: only ${fsMatching} items satisfy the condition`, `仅有 ${fsMatching} 条符合条件`)}
                </span>
              )}
            </div>
            <EventTable items={fsItems.slice(0, 50)} />
          </Card>
        )}
        <Note>
          {t(
            'fieldSelector で使えるフィールドは種類ごとにサーバーが決めていて、ラベルのように何でも使えるわけではありません。どれが通るかは、ここで送って確かめるのが確実です。',
            'The fields usable in a fieldSelector are fixed by the server per type; unlike labels, you cannot use just anything. Sending it here is the reliable way to find out which ones work.',
            '服务器为每种资源规定了 fieldSelector 可用的字段。标签可以使用自定义键。发送请求即可验证服务器是否支持所选字段。',
          )}
        </Note>
      </Step>

      <Step n={3} title={t('同じ記録を 2 つの API で見る', 'One record, two APIs', '通过 2 个 API 查看同一条记录')} done={!!pair}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              Event には古い <code>/api/v1/…/events</code> (core v1) と新しい <code>/apis/events.k8s.io/v1/…/events</code> の 2 つの入口があります。両方送って、同じ uid のレコードのフィールド名を見比べてください。
            </>,
            <>
              Events have two entry points: the old <code>/api/v1/…/events</code> (core v1) and the newer <code>/apis/events.k8s.io/v1/…/events</code>. Send both and compare the field names of records with the
              same uid.
            </>,
            <>
              Event 有 2 个 API 路径：较早的 <code>/api/v1/…/events</code>（core v1）和较新的 <code>/apis/events.k8s.io/v1/…/events</code>。分别发送请求，比较同一 uid 的记录在两个 API 中的字段名。
            </>,
          )}
        </p>
        <div className="space-y-3">
          <div className="space-y-2">
            <div className="text-xs font-semibold text-slate-600">core v1</div>
            <HttpExchange
              spec={kubeSpec({ label: t('core v1 で Event を一覧', 'List Events via core v1', '通过 core v1 列出 Event'), path: '/api/v1/namespaces/demo/events', params: [{ key: 'limit', value: '5' }] })}
              sendLabel="GET"
              onResponse={setCoreEntry}
            />
          </div>
          <div className="space-y-2">
            <div className="text-xs font-semibold text-slate-600">events.k8s.io/v1</div>
            <HttpExchange spec={kubeSpec({ label: t('events.k8s.io/v1 で Event を一覧', 'List Events via events.k8s.io/v1', '通过 events.k8s.io/v1 列出 Event'), path: kpath(RES.events), params: [{ key: 'limit', value: '5' }] })} sendLabel="GET" onResponse={setNewEntry} />
          </div>
        </div>
        <Card className="overflow-x-auto">
          <h3 className="mb-1 text-sm font-semibold">{t('フィールドの対応', 'Field mapping', '字段对照')}</h3>
          <p className="mb-2 text-xs text-slate-500">
            {pair
              ? t(`uid ${pair[0].metadata?.uid} の同じレコードを並べています`, `Showing the same record (uid ${pair[0].metadata?.uid}) side by side`, `并排显示同一条记录（uid ${pair[0].metadata?.uid}）`)
              : coreEntry && newEntry
                ? t('両方の結果に同じ uid がありませんでした (limit を増やしてみてください)', 'No uid appears in both results (try a larger limit)', '两个结果中没有相同的 uid，可以试着增大 limit')
                : t('両方送ると、実際の値で埋まります', 'Send both to fill in the real values', '发送两个请求后，表格会显示实际值')}
          </p>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="py-1 pr-2">events.k8s.io/v1</th>
                <th className="py-1 pr-2">core v1</th>
                <th className="py-1">{t('値', 'Value', '值')}</th>
              </tr>
            </thead>
            <tbody>
              {FIELD_PAIRS.map(([n, c]) => {
                const nv = pair ? show(pair[0][n]) : '';
                const cv = pair ? show(pair[1]?.[c]) : '';
                return (
                  <tr key={n} className="border-b border-slate-100 align-top">
                    <td className={`py-1 pr-2 font-mono ${n !== c ? 'font-semibold text-indigo-700' : ''}`}>{n}</td>
                    <td className={`py-1 pr-2 font-mono ${n !== c ? 'font-semibold text-indigo-700' : ''}`}>{c}</td>
                    <td className="py-1 font-mono text-[10px] break-all text-slate-600">{pair ? (nv === cv ? nv : `${nv}  ↔  ${cv}`) : ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <Note>
            {t(
              '記録は 1 つで、見せ方が 2 通りあるだけ。このページのライブ表とトレースは events.k8s.io/v1 の名前 (regarding / note / reportingController) で読んでいます。',
              'There is one record and two ways of presenting it. This page’s live table and the trace read it with the events.k8s.io/v1 names (regarding / note / reportingController).',
              '两个 API 以不同的结构返回同一条记录。本页的实时表格和 HTTP 跟踪使用 events.k8s.io/v1 的字段名（regarding、note、reportingController）。',
            )}
          </Note>
        </Card>
      </Step>

      <Section title={t('Node の Event は default 名前空間にある', 'Node Events live in the default namespace', 'Node 的 Event 位于 default 命名空间')}>
        <p className="text-sm text-slate-600">
          {t(
            'Node は名前空間を持たないので、Node についての Event は default 名前空間に書かれます。demo の Event をいくら探しても出てきません。',
            'Nodes have no namespace, so Events about Nodes are written to the default namespace. Searching demo’s Events never finds them.',
            'Node 是集群作用域资源，所以 Kubernetes 把它的 Event 写入 default 命名空间。在 demo 命名空间中查不到这些 Event。',
          )}
        </p>
        <Note>
          {t('実測: worker-2 を止めたときの node-controller NodeNotReady "Node worker-2 status is now: NodeNotReady"', 'Measured: node-controller NodeNotReady "Node worker-2 status is now: NodeNotReady" when worker-2 was paused', '实测中，暂停 worker-2 后，node-controller 写入了 NodeNotReady，消息为 "Node worker-2 status is now: NodeNotReady"')}
        </Note>
        {nodeEvents.length > 0 && (
          <Card className="overflow-x-auto">
            <table className="w-full text-xs">
              <tbody>
                {nodeEvents.slice(0, 10).map((r) => (
                  <tr key={r.key} className="border-b border-slate-100 align-top">
                    <td className="py-1 pr-2 font-mono whitespace-nowrap text-slate-500">{r.ts ? new Date(r.ts).toLocaleString(t('ja-JP', 'en-US', 'zh-CN')) : '—'}</td>
                    <td className="py-1 pr-2 font-mono text-violet-700">{t('ns ', 'ns ', '命名空间 ')}{r.namespace}</td>
                    <td className="py-1 pr-2 font-mono font-semibold">{r.reason}</td>
                    <td className="py-1 pr-2">
                      <Lane name={r.lane} />
                    </td>
                    <td className="py-1 pr-2 font-mono">{r.name}</td>
                    <td className="py-1 break-all text-slate-700">{r.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t('default 名前空間の Event を一覧', 'List Events in the default namespace', '列出 default 命名空间中的 Event'), path: kpath(RES.events, undefined, undefined, 'default'), params: [{ key: 'limit', value: '20' }] })}
          sendLabel="GET"
        />
        <Note>
          {t('ノードを止める実験は ', 'For the experiment that stops a node, see ', '暂停节点的实验见')}<Link to="/nodes/failure">{t('ノード障害', 'Node failure', '“节点故障”')}</Link>{t('.', '.', '。')}
        </Note>
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean', '错误的含义')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-64 py-1 pr-2">{t('エラー / 症状', 'Error / symptom', '错误或现象')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-60 py-1">{t('対処', 'Fix', '处理方法')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">400 field label not supported: …</td>
                <td className="py-1.5 pr-2">
                  {t('その種類では fieldSelector に使えないフィールド (Pod で実測: metadata.labels.app)。API ごとに名前も違う (involvedObject ↔ regarding)', 'A field that type does not support in fieldSelector (measured on Pods: metadata.labels.app). The names also differ per API (involvedObject ↔ regarding)', '这种资源的 fieldSelector 不支持该字段（对 Pod 实测的字段为 metadata.labels.app）。不同 API 的字段名也可能不同，例如 involvedObject ↔ regarding')}
                </td>
                <td className="py-1.5">{t('使う API のフィールド名にする。ラベルなら labelSelector', 'Use that API’s field name; for labels use labelSelector', '使用对应 API 的字段名。按标签筛选时，使用标签选择算符 labelSelector')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">401 Unauthorized</td>
                <td className="py-1.5 pr-2">{t('トークンが無い / 間違っている', 'Missing or wrong token', '缺少令牌或令牌有误')}</td>
                <td className="py-1.5">{t('Authorization ヘッダーを確かめる', 'Check the Authorization header', '检查 Authorization 请求头')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">410 Expired too old resource version</td>
                <td className="py-1.5 pr-2">{t('古すぎる resourceVersion から watch しようとした (実測: resourceVersion=1 → "too old resource version: 1 (4)")', 'Watching from a resourceVersion that is too old (measured: resourceVersion=1 → "too old resource version: 1 (4)")', '从过旧的 resourceVersion 开始监视（实测：resourceVersion=1 → "too old resource version: 1 (4)"）')}</td>
                <td className="py-1.5">
                  {t('LIST し直してその resourceVersion から watch する (', 'LIST again and watch from that resourceVersion (', '重新执行 LIST，从返回的 resourceVersion 开始监视（')}<Link to="/basics/watch">{t('Watch', 'Watch', '监视')}</Link>{t(')', ')', '）')}
                </td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2">{t('Node の Event が見つからない', 'Cannot find Node Events', '找不到 Node 的 Event')}</td>
                <td className="py-1.5 pr-2">{t('Node の Event は default 名前空間に書かれる', 'Node Events are written to the default namespace', 'Node 的 Event 写入 default 命名空间')}</td>
                <td className="py-1.5">{t('namespaces/default で探す', 'Look in namespaces/default', '在 namespaces/default 中查找')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 查看相同结果')}>
        <ul>
          <li>
            <code>kubectl -n demo events</code> — {t('この表と同じ Event', 'the same Events as the table', '显示与表格相同的 Event')}
          </li>
          <li>
            <code>kubectl -n demo events --for pod/{pod}</code> — {t('1 つのオブジェクトについてだけ', 'about one object only', '只显示与指定对象有关的 Event')}
          </li>
          <li>
            <code>kubectl -n demo events --types=Warning</code> — {t('Warning だけ', 'Warnings only', '仅显示 Warning')}
          </li>
          <li>
            <code>kubectl -n demo describe pod {pod}</code> — {t('最後の Events 欄', 'the Events section at the end', '查看输出末尾的 Events 一栏')}
          </li>
          <li>
            <code>kubectl -n default events</code> — {t('Node の Event', 'Node Events', '查看 Node 的 Event')}
          </li>
          <li>
            <code>kubectl -n demo get events.events.k8s.io -o yaml</code> — {t('events.k8s.io/v1 の形で', 'in the events.k8s.io/v1 shape', '查看 events.k8s.io/v1 格式')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/basics/control-loop', label: t('宣言と制御ループ', 'Desired state and control loops', '期望状态与控制回路'), why: t('Event で追う、コントローラの連鎖', 'the chain of controllers, followed through Events', '通过 Event 追踪各控制器的操作') },
          { to: '/nodes/scheduling', label: t('スケジューリング', 'Scheduling', '调度'), why: t('FailedScheduling の読み方', 'how to read FailedScheduling', '如何解读 FailedScheduling') },
          { to: '/workloads/probes', label: t('プローブ', 'Probes', '探针'), why: t('kubelet の Unhealthy と Killing', 'the kubelet’s Unhealthy and Killing', 'kubelet 写入的 Unhealthy 和 Killing') },
          { to: '/nodes/failure', label: t('ノード障害', 'Node failure', '节点故障'), why: t('NodeNotReady と TaintManagerEviction', 'NodeNotReady and TaintManagerEviction', 'NodeNotReady and TaintManagerEviction') },
        ]}
      />
    </Page>
  );
}
