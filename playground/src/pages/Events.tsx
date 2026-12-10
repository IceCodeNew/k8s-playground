import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { HttpExchange } from '../components/HttpExchange';
import { JsonView } from '../components/JsonView';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Lane } from '../components/TracePanel';
import { Badge, Button, Callout, Card, Expectation, Field, inputBase, Page, Section, Select, Step } from '../components/ui';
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
  { who: 'deployment-controller', reason: 'ScalingReplicaSet', note: 'Scaled up replica set web-c9c959f86 from 0 to 3', when: { ja: 'Deployment を作った / scale した', en: 'Deployment created / scaled' } },
  { who: 'replicaset-controller', reason: 'SuccessfulCreate', note: 'Created pod: web-c9c959f86-nbz9r', when: { ja: 'Pod が足りない', en: 'Pods missing' } },
  { who: 'replicaset-controller', reason: 'SuccessfulDelete', note: 'Deleted pod: web-c9c959f86-2xx9w', when: { ja: 'Pod が多すぎる (scale down・養子縁組)', en: 'Too many Pods (scale down, adoption)' } },
  { who: 'default-scheduler', reason: 'Scheduled', note: 'Successfully assigned demo/web-c9c959f86-ch9sq to worker-1', when: { ja: 'ノードを決めた (binding)', en: 'Picked a node (binding)' } },
  {
    who: 'default-scheduler',
    reason: 'FailedScheduling',
    note: '0/3 nodes are available: 1 node(s) had untolerated taint(s), 2 Insufficient cpu. preemption: 0/3 nodes are available: 3 Preemption is not helpful for scheduling.',
    when: { ja: 'どのノードにも置けない (Pending)', en: 'No node fits (Pending)' },
  },
  { who: 'kubelet', reason: 'Pulling / Pulled', note: 'Pulling image "traefik/whoami:v1.12.0" / Container image "traefik/whoami:v1.12.0" already present on machine and can be accessed by the pod', when: { ja: 'イメージの取得', en: 'Image pull' } },
  { who: 'kubelet', reason: 'Created / Started', note: 'Container created / Container started', when: { ja: 'コンテナ起動', en: 'Container start' } },
  { who: 'kubelet', reason: 'Unhealthy', note: 'Readiness probe failed: HTTP probe failed with statuscode: 500', when: { ja: 'プローブ失敗', en: 'Probe failure' } },
  { who: 'kubelet', reason: 'Killing', note: 'Container whoami failed liveness probe, will be restarted', when: { ja: 'コンテナを止める', en: 'Stopping a container' } },
  { who: 'kubelet', reason: 'Failed', note: 'Error: configmap "app-config" not found', when: { ja: '名前の参照を解決できない', en: 'A name reference cannot be resolved' } },
  { who: 'taint-eviction-controller', reason: 'TaintManagerEviction', note: 'Marking for deletion Pod demo/ssd-pod', when: { ja: 'NoExecute の taint で追い出す', en: 'Evicting for a NoExecute taint' } },
  { who: 'node-controller', reason: 'NodeNotReady', note: 'Node worker-2 status is now: NodeNotReady', when: { ja: 'ハートビートが途絶えた (default 名前空間)', en: 'Heartbeats stopped (default namespace)' } },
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
    title: { ja: 'regarding.name=<Pod>', en: 'regarding.name=<Pod>' },
    explain: {
      ja: '200 EventList。サーバーがこのフィールドで絞れるかは送るまで分からない。下の判定で、返ってきた items が全部その Pod についてのものか確かめる',
      en: '200 EventList. Whether the server can filter on this field is only known once you send it; the check below tells you whether every returned item is about that Pod',
    },
    selector: (pod) => `regarding.name=${pod}`,
    check: (e, pod) => e.regarding?.name === pod,
  },
  {
    id: 'warning',
    ok: true,
    title: { ja: 'type=Warning', en: 'type=Warning' },
    explain: { ja: '200 EventList。返った items が全部 Warning なら、type で絞れている', en: '200 EventList. If every returned item is a Warning, the server filtered on type' },
    selector: () => 'type=Warning',
    check: (e) => e.type === 'Warning',
  },
  {
    id: 'scheduled',
    ok: true,
    title: { ja: 'reason=Scheduled', en: 'reason=Scheduled' },
    explain: { ja: '200 EventList。scheduler がノードを決めた記録だけが返れば、reason で絞れている', en: '200 EventList. If only the scheduler’s binding records come back, the server filtered on reason' },
    selector: () => 'reason=Scheduled',
    check: (e) => e.reason === 'Scheduled',
  },
  {
    id: 'involved',
    ok: false,
    title: { ja: 'involvedObject.name=<Pod> (core v1 の名前)', en: 'involvedObject.name=<Pod> (the core v1 name)' },
    explain: {
      ja: 'involvedObject は core v1 の Event での呼び名で、events.k8s.io/v1 では同じ欄を regarding と呼ぶ。サーバーが知らないフィールド名は 400 で断られる (Pod で実測: "field label not supported: metadata.labels.app")',
      en: 'involvedObject is what the core v1 Event calls it; events.k8s.io/v1 calls the same field regarding. Field names the server does not know are refused with 400 (measured on Pods: "field label not supported: metadata.labels.app")',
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
    label: t(`Event を fieldSelector ${fs.selector(pod)} で一覧`, `List Events with fieldSelector ${fs.selector(pod)}`),
    path: kpath(RES.events),
    params: [{ key: 'fieldSelector', value: fs.selector(pod), hint: t('フィールドの値で絞る。使えるフィールドは種類ごとにサーバーが決めている', 'Filter by field values. Which fields work is decided by the server, per type') }],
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
      title={t('イベント', 'Events')}
      lead={t(
        <>
          <p>
            コントローラ・スケジューラ・kubelet は、何かをするたびに <strong>Event</strong> というオブジェクトを API に書き残します。「deployment-controller が ReplicaSet を増やした」「scheduler が worker-1
            に置いた」「kubelet がイメージを取ってきた」。互いを呼び合わない部品たちの足跡を、あとから 1 列に並べられるのはこれのおかげです。
          </p>
          <p>
            このページの表は watch で受け取っている本物の Event です。右上のトレースやシーケンス図に出る<strong>青緑の点線 (watch で観測)</strong>も、この Event から描いています。
          </p>
        </>,
        <>
          <p>
            Controllers, the scheduler and kubelets write an <strong>Event</strong> object to the API whenever they do something: “deployment-controller scaled a ReplicaSet”, “the scheduler put it on worker-1”, “the
            kubelet pulled the image”. Thanks to them, the trail of parts that never call each other can be lined up afterwards.
          </p>
          <p>
            The table on this page shows real Events received via watch. The <strong>teal dotted rows (seen via watch)</strong> in the trace and in the sequence diagrams are drawn from these same Events.
          </p>
        </>,
      )}
    >
      <Step n={1} title={t('Event を起こしてみる (Pod を 1 つ消す)', 'Make some Events (delete one Pod)')} done={poke.entries.some((e) => e.kind === 'watch')}>
        <RequireWeb why={t('消して作り直される Pod が要ります。', 'You need a Pod that gets deleted and recreated.')} />
        <Expectation ok>
          {t(
            '200 で Pod が返る (deletionTimestamp 付き)。replicaset-controller がすぐに代わりを作り (SuccessfulCreate)、scheduler が置き (Scheduled)、kubelet が起動する (Pulled "already present on machine" → Created → Started)。それぞれが Event になって下の表とシーケンス図に出る',
            '200 with the Pod (deletionTimestamp set). replicaset-controller immediately creates a replacement (SuccessfulCreate), the scheduler places it (Scheduled) and the kubelet starts it (Pulled "already present on machine" → Created → Started). Each step becomes an Event in the table and the sequence diagram below',
          )}
        </Expectation>
        {webPods.length > 0 && (
          <Field label={t('消す Pod', 'Pod to delete')}>
            <Select value={victimName} onChange={setVictim} options={webPods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${p.spec?.nodeName ?? 'Pending'})` }))} />
          </Field>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${victimName} を削除`, `Delete Pod ${victimName}`), method: 'DELETE', path: kpath(RES.pods, victimName || '(none)') })}
          runId={poke.runId}
          disabled={!victimName}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)')}
          onResponse={poke.finish}
        />
        {poke.last && <ResultSummary entry={poke.last.entry} expectOk />}
        {poke.entries.length > 0 && (
          <Section title={t('シーケンス図 (青緑の点線が Event)', 'Sequence diagram (teal dotted arrows are Events)')}>
            <SequenceDiagram entries={poke.entries} />
          </Section>
        )}
        {poke.last && <ChangeFeed since={poke.last.since} kinds={['Event']} title={t('送ってから届いた Event', 'Events received since you sent')} />}
      </Step>

      <Section title={t('ライブの Event 一覧 (新しい順)', 'Live Events (newest first)')} aside={<span className="text-xs text-slate-500">{rows.length} / {all.length}</span>}>
        <div className="flex flex-wrap items-end gap-3">
          <Field label={t('対象の種類', 'Regarding kind')}>
            <select className={`${inputBase} font-sans`} value={kindFilter} onChange={(e) => setKindFilter(e.target.value)}>
              <option value="*">{t('すべて', 'All')}</option>
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('書いたコンポーネント', 'Written by')}>
            <select className={`${inputBase} font-sans`} value={laneFilter} onChange={(e) => setLaneFilter(e.target.value)}>
              <option value="*">{t('すべて', 'All')}</option>
              {lanes.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </Field>
          <label className="flex items-center gap-1.5 pb-1.5 text-xs text-slate-600">
            <input type="checkbox" checked={warningOnly} onChange={(e) => setWarningOnly(e.target.checked)} />
            {t('Warning だけ', 'Warnings only')}
          </label>
          <Field label={t('検索 (reason / note / 名前)', 'Search (reason / note / name)')}>
            <input className={`${inputBase} w-56`} value={text} onChange={(e) => setText(e.target.value)} placeholder="Scheduled, probe, web-…" />
          </Field>
        </div>
        <Card className="overflow-x-auto p-0">
          <div className="max-h-[480px] overflow-y-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-slate-50">
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <th className="px-2 py-1">{t('時刻', 'Time')}</th>
                  <th className="px-2 py-1">type</th>
                  <th className="px-2 py-1">reason</th>
                  <th className="px-2 py-1">{t('誰が', 'Who')}</th>
                  <th className="px-2 py-1">regarding</th>
                  <th className="px-2 py-1">note</th>
                  <th className="px-2 py-1">×</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 200).map((r) => (
                  <tr key={r.key} onClick={() => setPicked(r.key === picked ? null : r.key)} className={`cursor-pointer border-b border-slate-100 align-top hover:bg-indigo-50 ${r.key === picked ? 'bg-indigo-50' : ''}`}>
                    <td className="px-2 py-1 font-mono whitespace-nowrap text-slate-500" title={r.iso}>
                      {r.ts ? new Date(r.ts).toLocaleTimeString(t('ja-JP', 'en-US'), { hour12: false }) : '—'}
                    </td>
                    <td className="px-2 py-1">{r.type === 'Warning' ? <Badge color="amber">Warning</Badge> : <span className="text-slate-400">Normal</span>}</td>
                    <td className="px-2 py-1 font-mono font-semibold">{r.reason}</td>
                    <td className="px-2 py-1" title={r.controller}>
                      <Lane name={r.lane} />
                    </td>
                    <td className="px-2 py-1 font-mono whitespace-nowrap">
                      {r.kind}/{r.name}
                      {r.namespace !== 'demo' && <span className="ml-1 text-[10px] text-violet-700">ns {r.namespace}</span>}
                    </td>
                    <td className="px-2 py-1 break-all text-slate-700">{r.note}</td>
                    <td className="px-2 py-1 font-mono text-slate-500">{r.count ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length === 0 && <div className="p-3 text-xs text-slate-400">{t('(該当する Event はありません)', '(no matching Events)')}</div>}
          </div>
        </Card>
        <p className="text-xs text-slate-500">
          {t(
            '「誰が」は reportingController (kubelet は reportingInstance のノード名付き、node-controller は node-lifecycle-controller のレーン)。k3s では managedFields の manager がどれも "k3s" になるので、誰がやったかを知る確かな手がかりは Event のほう。× は series.count (同じ Event がまとめられた回数)。行をクリックすると中身が見えます。この表は playground サーバーが最新 400 件まで保持しています。',
            '“Who” is reportingController (kubelet with the node name from reportingInstance; node-controller shown as the node-lifecycle-controller lane). In k3s every managedFields manager is "k3s", so Events are the reliable clue to who did what. × is series.count (how many times the same Event was folded together). Click a row to see it. The playground server keeps the latest 400 here.',
          )}
        </p>
        {pickedRow && <JsonView value={pickedRow.obj} className="max-h-[360px] overflow-y-auto" />}
      </Section>

      <Card>
        <h3 className="mb-2 text-sm font-semibold">{t('誰がどんな Event を書くか (k3s v1.37.3 で実測)', 'Who writes which Events (measured on k3s v1.37.3)')}</h3>
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-slate-200 text-left text-slate-500">
              <th className="w-44 py-1 pr-2">{t('誰が (レーン)', 'Who (lane)')}</th>
              <th className="w-40 py-1 pr-2">reason</th>
              <th className="py-1 pr-2">{t('note (実測の例)', 'note (measured example)')}</th>
              <th className="w-44 py-1">{t('いつ', 'When')}</th>
            </tr>
          </thead>
          <tbody>
            {MEASURED.map((m) => (
              <tr key={m.who + m.reason} className="border-b border-slate-100 align-top">
                <td className="py-1 pr-2">
                  <Lane name={laneOf(m.who, m.who === 'kubelet' ? 'worker-2' : undefined)} />
                </td>
                <td className="py-1 pr-2 font-mono font-semibold">{m.reason}</td>
                <td className="py-1 pr-2 font-mono break-all text-slate-700">{m.note}</td>
                <td className="py-1 text-slate-600">{tr(m.when)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Step n={2} title={t('API で Event を絞り込む (fieldSelector)', 'Filter Events through the API (fieldSelector)')} done={!!fsItems}>
        <div className="flex flex-wrap gap-2">
          {FS_PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === fsId ? 'primary' : 'secondary'} onClick={() => setFsId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        {(fs.id === 'regarding' || fs.id === 'involved') && (
          <Field label={t('どの Pod について', 'About which Pod')}>
            <Select value={pod} onChange={setPodPick} options={(podNames.length ? podNames : [pod]).map((n) => ({ value: n, label: n }))} />
          </Field>
        )}
        <Expectation ok={fs.ok}>{tr(fs.explain)}</Expectation>
        <HttpExchange spec={fsSpec} sendLabel={t('一覧 (GET)', 'List (GET)')} onResponse={(e) => setFsResult({ entry: e, preset: fs, pod })} />
        {fsResult && <ResultSummary entry={fsResult.entry} expectOk={fsResult.preset.ok} />}
        {fsItems && (
          <Card className="overflow-x-auto">
            <div className="mb-2 text-xs">
              {t(`items ${fsItems.length} 件`, `${fsItems.length} items`)}
              {fsMatching !== null && (
                <span className={`ml-2 font-semibold ${fsMatching === fsItems.length ? 'text-emerald-700' : 'text-amber-700'}`}>
                  {fsMatching === fsItems.length
                    ? t(`✅ 全部が条件 ${fsResult?.preset.selector(fsResult.pod)} に合っている (サーバーが絞った)`, `✅ every item satisfies ${fsResult?.preset.selector(fsResult.pod)} (the server filtered)`)
                    : t(`⚠️ 条件に合うのは ${fsMatching} 件だけ`, `⚠️ only ${fsMatching} items satisfy the condition`)}
                </span>
              )}
            </div>
            <EventTable items={fsItems.slice(0, 50)} />
          </Card>
        )}
        <p className="text-xs text-slate-500">
          {t(
            'fieldSelector で使えるフィールドは種類ごとにサーバーが決めていて、ラベルのように何でも使えるわけではありません。どれが通るかは、ここで送って確かめるのが確実です。',
            'The fields usable in a fieldSelector are fixed by the server per type; unlike labels, you cannot use just anything. Sending it here is the reliable way to find out which ones work.',
          )}
        </p>
      </Step>

      <Step n={3} title={t('同じ記録を 2 つの API で見る', 'One record, two APIs')} done={!!pair}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              Event には古い <code>/api/v1/…/events</code> (core v1) と新しい <code>/apis/events.k8s.io/v1/…/events</code> の 2 つの入口があります。両方送って、同じ uid のレコードのフィールド名を見比べてください。
            </>,
            <>
              Events have two entry points: the old <code>/api/v1/…/events</code> (core v1) and the newer <code>/apis/events.k8s.io/v1/…/events</code>. Send both and compare the field names of records with the
              same uid.
            </>,
          )}
        </p>
        <div className="space-y-3">
          <div className="space-y-2">
            <div className="text-xs font-semibold text-slate-600">core v1</div>
            <HttpExchange
              spec={kubeSpec({ label: t('core v1 で Event を一覧', 'List Events via core v1'), path: '/api/v1/namespaces/demo/events', params: [{ key: 'limit', value: '5' }] })}
              sendLabel="GET"
              onResponse={setCoreEntry}
            />
          </div>
          <div className="space-y-2">
            <div className="text-xs font-semibold text-slate-600">events.k8s.io/v1</div>
            <HttpExchange spec={kubeSpec({ label: t('events.k8s.io/v1 で Event を一覧', 'List Events via events.k8s.io/v1'), path: kpath(RES.events), params: [{ key: 'limit', value: '5' }] })} sendLabel="GET" onResponse={setNewEntry} />
          </div>
        </div>
        <Card className="overflow-x-auto">
          <h3 className="mb-1 text-sm font-semibold">{t('フィールドの対応', 'Field mapping')}</h3>
          <p className="mb-2 text-xs text-slate-500">
            {pair
              ? t(`uid ${pair[0].metadata?.uid} の同じレコードを並べています`, `Showing the same record (uid ${pair[0].metadata?.uid}) side by side`)
              : coreEntry && newEntry
                ? t('両方の結果に同じ uid がありませんでした (limit を増やしてみてください)', 'No uid appears in both results (try a larger limit)')
                : t('両方送ると、実際の値で埋まります', 'Send both to fill in the real values')}
          </p>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="py-1 pr-2">events.k8s.io/v1</th>
                <th className="py-1 pr-2">core v1</th>
                <th className="py-1">{t('値', 'Value')}</th>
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
          <p className="mt-2 text-xs text-slate-500">
            {t(
              '記録は 1 つで、見せ方が 2 通りあるだけ。このページのライブ表とトレースは events.k8s.io/v1 の名前 (regarding / note / reportingController) で読んでいます。',
              'There is one record and two ways of presenting it. This page’s live table and the trace read it with the events.k8s.io/v1 names (regarding / note / reportingController).',
            )}
          </p>
        </Card>
      </Step>

      <Section title={t('Node の Event は default 名前空間にある', 'Node Events live in the default namespace')}>
        <p className="text-sm text-slate-600">
          {t(
            'Node は名前空間を持たないので、Node についての Event は default 名前空間に書かれます (実測: worker-2 を止めたときの node-controller NodeNotReady "Node worker-2 status is now: NodeNotReady")。demo の Event をいくら探しても出てきません。',
            'Nodes have no namespace, so Events about Nodes are written to the default namespace (measured: node-controller NodeNotReady "Node worker-2 status is now: NodeNotReady" when worker-2 was paused). Searching demo’s Events never finds them.',
          )}
        </p>
        {nodeEvents.length > 0 && (
          <Card className="overflow-x-auto">
            <table className="w-full text-xs">
              <tbody>
                {nodeEvents.slice(0, 10).map((r) => (
                  <tr key={r.key} className="border-b border-slate-100 align-top">
                    <td className="py-1 pr-2 font-mono whitespace-nowrap text-slate-500">{r.ts ? new Date(r.ts).toLocaleString(t('ja-JP', 'en-US')) : '—'}</td>
                    <td className="py-1 pr-2 font-mono text-violet-700">ns {r.namespace}</td>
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
          spec={kubeSpec({ label: t('default 名前空間の Event を一覧', 'List Events in the default namespace'), path: kpath(RES.events, undefined, undefined, 'default'), params: [{ key: 'limit', value: '20' }] })}
          sendLabel="GET"
        />
        <p className="text-xs text-slate-500">
          {t('ノードを止める実験は', 'For the experiment that stops a node, see')} <Link to="/nodes/failure">{t('ノード障害', 'Node failure')}</Link>.
        </p>
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-64 py-1 pr-2">{t('エラー / 症状', 'Error / symptom')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-60 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">400 field label not supported: …</td>
                <td className="py-1.5 pr-2">
                  {t('その種類では fieldSelector に使えないフィールド (Pod で実測: metadata.labels.app)。API ごとに名前も違う (involvedObject ↔ regarding)', 'A field that type does not support in fieldSelector (measured on Pods: metadata.labels.app). The names also differ per API (involvedObject ↔ regarding)')}
                </td>
                <td className="py-1.5">{t('使う API のフィールド名にする。ラベルなら labelSelector', 'Use that API’s field name; for labels use labelSelector')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">401 Unauthorized</td>
                <td className="py-1.5 pr-2">{t('トークンが無い / 間違っている', 'Missing or wrong token')}</td>
                <td className="py-1.5">{t('Authorization ヘッダーを確かめる', 'Check the Authorization header')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">410 Expired too old resource version</td>
                <td className="py-1.5 pr-2">{t('古すぎる resourceVersion から watch しようとした (実測: resourceVersion=1 → "too old resource version: 1 (4)")', 'Watching from a resourceVersion that is too old (measured: resourceVersion=1 → "too old resource version: 1 (4)")')}</td>
                <td className="py-1.5">
                  {t('LIST し直してその resourceVersion から watch する', 'LIST again and watch from that resourceVersion')} (<Link to="/basics/watch">Watch</Link>)
                </td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2">{t('Node の Event が見つからない', 'Cannot find Node Events')}</td>
                <td className="py-1.5 pr-2">{t('Node の Event は default 名前空間に書かれる', 'Node Events are written to the default namespace')}</td>
                <td className="py-1.5">{t('namespaces/default で探す', 'Look in namespaces/default')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo events</code> — {t('この表と同じ Event', 'the same Events as the table')}
          </li>
          <li>
            <code>kubectl -n demo events --for pod/{pod}</code> — {t('1 つのオブジェクトについてだけ', 'about one object only')}
          </li>
          <li>
            <code>kubectl -n demo events --types=Warning</code> — {t('Warning だけ', 'Warnings only')}
          </li>
          <li>
            <code>kubectl -n demo describe pod {pod}</code> — {t('最後の Events 欄', 'the Events section at the end')}
          </li>
          <li>
            <code>kubectl -n default events</code> — {t('Node の Event', 'Node Events')}
          </li>
          <li>
            <code>kubectl -n demo get events.events.k8s.io -o yaml</code> — {t('events.k8s.io/v1 の形で', 'in the events.k8s.io/v1 shape')}
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/basics/control-loop">{t('宣言と制御ループ', 'Desired state and control loops')}</Link> — {t('Event で追う、コントローラの連鎖', 'the chain of controllers, followed through Events')}
          </li>
          <li>
            <Link to="/nodes/scheduling">{t('スケジューリング', 'Scheduling')}</Link> — {t('FailedScheduling の読み方', 'how to read FailedScheduling')}
          </li>
          <li>
            <Link to="/workloads/probes">{t('プローブ', 'Probes')}</Link> — {t('kubelet の Unhealthy と Killing', 'the kubelet’s Unhealthy and Killing')}
          </li>
          <li>
            <Link to="/nodes/failure">{t('ノード障害', 'Node failure')}</Link> — {t('NodeNotReady と TaintManagerEviction', 'NodeNotReady and TaintManagerEviction')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
