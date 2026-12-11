import { useEffect, useRef, useState } from 'react';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, FieldList, Note, Page, PresetPicker, Related, Section, Step, inputBase, type BadgeColor } from '../components/ui';
import { listOf, useCluster } from '../lib/cluster';
import { buildRequest, responseJson, send, stream, type Row } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES } from '../lib/kube';
import { useRun } from '../lib/trace';

type WatchObject = {
  kind?: string;
  code?: number;
  reason?: string;
  message?: string;
  metadata?: { name?: string; resourceVersion?: string };
  spec?: { nodeName?: string };
  status?: { phase?: string; containerStatuses?: Array<{ ready?: boolean }> };
};
type WatchLine = { n: number; at: number; type: string; obj: WatchObject; raw: string };

const TYPE_COLOR: Record<string, BadgeColor> = { ADDED: 'green', MODIFIED: 'indigo', DELETED: 'red', BOOKMARK: 'slate', ERROR: 'amber' };

type Preset = { id: string; ok: boolean; title: Text; explain: Text; rv: (listRv: string) => string };
const PRESETS: Preset[] = [
  {
    id: 'fromList',
    ok: true,
    title: { ja: 'LIST の resourceVersion から', en: 'From the LIST’s resourceVersion', 'zh-CN': '从 LIST 的 resourceVersion 开始' },
    explain: {
      ja: '200 のまま接続が続き、変化があるたびに ADDED / MODIFIED / DELETED が 1 行ずつ届く。BOOKMARK (中身なしで resourceVersion だけ) はときどき混ざる (実測: LIST の版から張った watch では約 60 秒後に最初の 1 行)',
      en: 'A 200 that stays open, with one ADDED / MODIFIED / DELETED line per change. BOOKMARKs (no object, just a resourceVersion) are mixed in now and then (measured: about 60 s after a watch opened from the LIST’s version)',
      'zh-CN': '返回 200 并保持连接。每次变更对应一行 ADDED、MODIFIED 或 DELETED，期间偶尔会收到 BOOKMARK（只有 resourceVersion，没有对象内容）。实测从 LIST 的版本开始监视后约 60 秒收到一条。',
    },
    rv: (listRv) => listRv,
  },
  {
    id: 'tooOld',
    ok: false,
    title: { ja: 'resourceVersion=1 (古すぎる)', en: 'resourceVersion=1 (too old)', 'zh-CN': 'resourceVersion=1（过旧）' },
    explain: {
      ja: 'HTTP は 200 だが、届くのは ERROR 1 行だけ: 410 Expired "too old resource version: 1 (4)" (かっこ内の数は環境で変わる)。そこから先の履歴はもう無いので、クライアントは LIST からやり直す (relist)',
      en: 'HTTP is 200, but the only line is an ERROR: 410 Expired "too old resource version: 1 (4)" (the number in parentheses varies). That history is gone, so the client must start over with a LIST (relist)',
      'zh-CN': 'HTTP 状态码为 200，但流中只有一行 ERROR：410 Expired "too old resource version: 1 (4)"（括号内的数字会变化）。这段历史已不可用，客户端必须重新发起 LIST。',
    },
    rv: () => '1',
  },
];

function hint(o: WatchObject): string {
  const parts: string[] = [];
  if (o.status?.phase) parts.push(`phase=${o.status.phase}`);
  const cs = o.status?.containerStatuses;
  if (cs?.length) parts.push(`ready=${cs.filter((c) => c.ready).length}/${cs.length}`);
  if (o.spec?.nodeName) parts.push(t(`node=${o.spec.nodeName}`, `node=${o.spec.nodeName}`, `节点：${o.spec.nodeName}`));
  return parts.join(' ');
}

function InformerLoop() {
  return (
    <svg viewBox="0 0 560 170" className="w-full max-w-xl" role="img">
      <defs>
        <marker id="wa" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0,0 L10,5 L0,10 z" fill="#64748b" />
        </marker>
      </defs>
      <rect x="10" y="60" width="110" height="44" rx="8" fill="#eef2ff" stroke="#6366f1" />
      <text x="65" y="80" textAnchor="middle" fontSize="13" fontWeight="600">LIST</text>
      <text x="65" y="96" textAnchor="middle" fontSize="10" fill="#475569">→ rv</text>
      <rect x="200" y="60" width="130" height="44" rx="8" fill="#ecfdf5" stroke="#10b981" />
      <text x="265" y="80" textAnchor="middle" fontSize="13" fontWeight="600">WATCH(rv)</text>
      <text x="265" y="96" textAnchor="middle" fontSize="10" fill="#475569">watch=1</text>
      <rect x="410" y="60" width="140" height="44" rx="8" fill="#fff7ed" stroke="#f59e0b" />
      <text x="480" y="80" textAnchor="middle" fontSize="12" fontWeight="600">ADDED/MODIFIED</text>
      <text x="480" y="96" textAnchor="middle" fontSize="10" fill="#475569">DELETED · BOOKMARK</text>
      <line x1="120" y1="82" x2="198" y2="82" stroke="#64748b" markerEnd="url(#wa)" />
      <line x1="330" y1="82" x2="408" y2="82" stroke="#64748b" markerEnd="url(#wa)" />
      <path d="M480,104 C480,140 300,140 280,106" fill="none" stroke="#64748b" markerEnd="url(#wa)" />
      <text x="390" y="150" textAnchor="middle" fontSize="10" fill="#475569">{t('最後の rv で続ける', 'resume at last rv', '从上次的 resourceVersion 继续')}</text>
      <path d="M265,60 C265,15 65,15 65,58" fill="none" stroke="#e11d48" strokeDasharray="4 3" markerEnd="url(#wa)" />
      <text x="165" y="22" textAnchor="middle" fontSize="11" fill="#e11d48">{t('410 Expired → relist', '410 Expired → relist', '410 Expired → 重新列出')}</text>
    </svg>
  );
}

export function Watch() {
  const cluster = useCluster();
  const list = useRun();
  const [listRv, setListRv] = useState('');
  const [listCount, setListCount] = useState<number | null>(null);

  const [presetId, setPresetId] = useState('fromList');
  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
  const [labelSelector, setLabelSelector] = useState('');
  const [bookmarks, setBookmarks] = useState(true);
  const [timeoutSec, setTimeoutSec] = useState(300);
  const rv = preset.rv(listRv);

  const watchRun = useRun();
  const [lines, setLines] = useState<WatchLine[]>([]);
  const [watching, setWatching] = useState(false);
  const [watchStatus, setWatchStatus] = useState<number | null>(null);
  const [watchError, setWatchError] = useState<string | null>(null);
  const [lastRv, setLastRv] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const counter = useRef(0);

  const poke = useRun();
  const [busy, setBusy] = useState(false);

  useEffect(() => () => abortRef.current?.abort(), []);

  const web = cluster.objects['Deployment/demo/web'];
  const webPods = listOf(cluster, 'Pod').filter((p) => p.metadata.labels?.app === 'web' && !p.metadata.deletionTimestamp);

  const params: Row[] = [
    { key: 'watch', value: '1', hint: t('一覧ではなく、変化を流し続けてもらう', 'Stream changes instead of returning a list', '以流的形式返回变更') },
    { key: 'resourceVersion', value: rv, enabled: rv !== '', hint: t('この版より後の変化から送ってもらう (カーソル)', 'Send changes after this version (the cursor)', '发送此版本之后的变更（该版本用作游标）') },
    { key: 'allowWatchBookmarks', value: 'true', enabled: bookmarks, hint: t('BOOKMARK (今の resourceVersion) をときどき送ってもらう', 'Ask for occasional BOOKMARKs carrying the current resourceVersion', '请求服务器偶尔发送带当前 resourceVersion 的 BOOKMARK') },
    { key: 'timeoutSeconds', value: String(timeoutSec), hint: t('この秒数でサーバーが接続を閉じる', 'The server closes the stream after this many seconds', '经过指定的秒数后，服务器关闭流') },
    { key: 'labelSelector', value: labelSelector, enabled: labelSelector !== '', hint: t('絞り込みは LIST と同じように使える', 'Filters work just like on a LIST', '筛选规则与 LIST 相同') },
  ];
  const watchSpec = kubeSpec({ label: t('Pod を WATCH (demo)', 'WATCH Pods (demo)', '监视 Pod（demo）'), path: kpath(RES.pods), params });
  const watchUrl = buildRequest(watchSpec).url;

  async function startWatch() {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLines([]);
    setWatchError(null);
    setWatchStatus(null);
    setWatching(true);
    try {
      const res = await stream(
        watchSpec,
        (raw) => {
          let parsed: { type?: string; object?: WatchObject } = {};
          try {
            parsed = JSON.parse(raw) as typeof parsed;
          } catch {
            parsed = { type: '?' };
          }
          const obj = parsed.object ?? {};
          const line: WatchLine = { n: ++counter.current, at: Date.now(), type: parsed.type ?? '?', obj, raw };
          if (obj.metadata?.resourceVersion) setLastRv(obj.metadata.resourceVersion);
          setLines((ls) => [line, ...ls].slice(0, 200));
        },
        ac.signal,
        watchRun.runId,
      );
      setWatchStatus(res.status);
    } catch (err) {
      if (!ac.signal.aborted) setWatchError(err instanceof Error ? err.message : String(err));
    } finally {
      if (abortRef.current === ac) setWatching(false);
    }
  }

  function stopWatch() {
    abortRef.current?.abort();
    setWatching(false);
  }

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  }

  const scaleBy = (d: number) =>
    act(async () => {
      const to = Math.max(0, (web?.spec?.replicas ?? 3) + d);
      const e = await send(
        kubeSpec({
          label: t(`観察用: web を ${to} レプリカに`, `For observation: scale web to ${to}`, `用于观测：将 web 扩缩容到 ${to} 个副本`),
          method: 'PATCH',
          path: kpath(RES.deployments, 'web', 'scale'),
          body: { spec: { replicas: to } },
          contentType: CT.merge,
          params: [{ key: 'fieldManager', value: 'playground' }],
        }),
        poke.runId,
      );
      poke.finish(e);
    });

  const deleteOne = () =>
    act(async () => {
      const victim = webPods[0]?.metadata.name;
      if (!victim) return;
      const e = await send(kubeSpec({ label: t(`観察用: Pod ${victim} を削除`, `For observation: delete Pod ${victim}`, `用于观测：删除 Pod ${victim}`), method: 'DELETE', path: kpath(RES.pods, victim) }), poke.runId);
      poke.finish(e);
    });

  const errorLine = lines.find((l) => l.type === 'ERROR');

  return (
    <Page
      title={t('Watch と resourceVersion', 'Watch and resourceVersion', 'Watch 与 resourceVersion')}
      lead={t(
        <>
          <p>
            コントローラは API サーバーに「変わった?」と聞き続けるのではありません。最初に <strong>LIST</strong> で全体を取り、その <strong>resourceVersion</strong> から <strong>WATCH</strong>
            して、変化を 1 行ずつ流してもらいます。この組み合わせを informer と呼びます。
          </p>
          <p>このページでは、ブラウザから同じ LIST + WATCH を実際に開き、Pod を増やしたり消したりしたときに何が届くかを見ます。</p>
        </>,
        <>
          <p>
            Controllers do not keep asking the API server “did anything change?”. They first <strong>LIST</strong> everything, then <strong>WATCH</strong> from that list’s <strong>resourceVersion</strong>
            and receive the changes one line at a time. This pairing is called an informer.
          </p>
          <p>On this page you open the same LIST + WATCH from the browser and see what arrives when Pods are added or removed.</p>
        </>,
        <>
          <p>
            控制器先用 <strong>LIST</strong> 获取完整列表，再从列表的 <strong>resourceVersion</strong> 开始 <strong>WATCH</strong>，逐行接收变更。informer 使用这套机制持续获取更新，无需反复查询。
          </p>
          <p>在浏览器中发起同样的 LIST 和 WATCH，观察新增或删除 Pod 时收到的内容。</p>
        </>,
      )}
    >
      <RequireWeb why={t('Step 2 で Pod を増減させて、watch に何が届くかを見るために使います。', 'Step 2 scales and deletes its Pods to show what the watch receives.', '第 2 步会扩缩容并删除它的 Pod，以便观察监视收到的事件。')} />

      <Card>
        <div className="flex flex-wrap items-center gap-4">
          <InformerLoop />
          <ul className="flex-1 list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>{t('resourceVersion は「どこまで見たか」のカーソル。数値として比べたり計算したりしてはいけない (不透明な文字列)', 'resourceVersion is a cursor of “how far I have seen”. Treat it as an opaque string: never compare or compute with it', 'resourceVersion 是标记读取进度的游标。请将它视为不透明字符串，不要比较或计算它的值。')}</li>
            <li>{t('watch のレスポンスは 1 行に JSON 1 つ ({"type": …, "object": …}) が届き続ける', 'A watch response is a stream of one JSON per line ({"type": …, "object": …})', '监视响应是一个流，每行包含一个 JSON 对象（{"type": …, "object": …}）。')}</li>
            <li>{t('切れたら最後に見た resourceVersion から再開。古すぎて 410 が返ったら LIST からやり直す', 'When it drops, resume from the last resourceVersion seen. If that is too old (410), start over with a LIST', '连接断开后，从最后收到的 resourceVersion 继续。如果版本过旧（410），重新发起 LIST。')}</li>
            <li>
              {t(
                'この playground のサーバーも informer を動かしていて、ライブの盤面や変化フィードはそれで描いている (そのリクエストはトレースに出さない)。トレースのコントローラのレーンも、そこで観測した変化から作っている',
                'This playground’s server runs an informer too; the live board and change feed come from it (its requests are not traced). The controller lanes in the traces are built from what it observes',
                '本实验的服务器也运行着 informer。实时集群视图和变更记录来自它。跟踪面板根据它观测到的变更绘制控制器的时序图，informer 自己的请求不计入跟踪。',
              )}
            </li>
          </ul>
        </div>
      </Card>

      <Step n={1} title={t('LIST して resourceVersion を得る', 'LIST and get a resourceVersion', '用 LIST 获取 resourceVersion')} done={!!listRv}>
        <Expectation ok>{t('200 PodList。metadata.resourceVersion に「この一覧はこの時点のもの」という版が入る', '200 PodList. metadata.resourceVersion says which point in time this list reflects', '200。返回 PodList。metadata.resourceVersion 标记了此列表对应的时间点。')}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t('Pod を LIST (demo)', 'LIST Pods (demo)', '列出 Pod（demo）'), path: kpath(RES.pods) })}
          runId={list.runId}
          sendLabel={t('LIST (GET)', 'LIST (GET)', '列出（GET）')}
          onResponse={(e) => {
            list.finish(e);
            const json = responseJson<{ metadata?: { resourceVersion?: string }; items?: unknown[] }>(e);
            if (json?.metadata?.resourceVersion) setListRv(json.metadata.resourceVersion);
            setListCount(json?.items?.length ?? null);
          }}
        />
        {list.last && (
          <ResultSummary entry={list.last.entry} expectOk>
            {listRv && (
              <>
                {t('一覧の resourceVersion', 'List resourceVersion', '列表的 resourceVersion')}{t(': ', ': ', '：')}<code className="font-semibold">{listRv}</code>{t(' · ', ' · ', '，')}{t('件数', 'items', '条目数')}{t(': ', ': ', '：')}{listCount ?? '—'}
              </>
            )}
          </ResultSummary>
        )}
      </Step>

      <Step n={2} title={t('その resourceVersion から WATCH する', 'WATCH from that resourceVersion', '从该 resourceVersion 开始监视')} done={lines.some((l) => l.type !== 'BOOKMARK' && l.type !== 'ERROR')}>
        <PresetPicker presets={PRESETS} value={presetId} onChange={setPresetId} />
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        {preset.id === 'fromList' && !listRv && (
          <Callout kind="info">{t('Step 1 で LIST するとその resourceVersion が入ります。空のままだと「今から」の watch になり、最初に今ある Pod が全部 ADDED で届きます。', 'LIST in Step 1 to fill in its resourceVersion. Left empty, the watch starts “now” and first delivers every existing Pod as ADDED.', '先完成第 1 步的 LIST 以填入 resourceVersion。留空则从当前时刻开始监视，先为每个现有 Pod 发送一行 ADDED。')}</Callout>
        )}
        <div className="grid gap-2 sm:grid-cols-3">
          <Field label="labelSelector">
            <input className={`${inputBase} w-full`} value={labelSelector} placeholder="app=web" onChange={(e) => setLabelSelector(e.target.value)} />
          </Field>
          <Field label="timeoutSeconds">
            <input type="number" min={5} max={1800} className={`${inputBase} w-28`} value={timeoutSec} onChange={(e) => setTimeoutSec(Number(e.target.value))} />
          </Field>
          <Field label="allowWatchBookmarks">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={bookmarks} onChange={(e) => setBookmarks(e.target.checked)} /> true
            </label>
          </Field>
        </div>
        <Card>
          <div className="text-xs text-slate-500">{t('送るリクエスト', 'Request to send', '待发送的请求')}</div>
          <div className="font-mono text-xs break-all">
            <span className="font-semibold text-emerald-700">GET</span> {watchUrl}
          </div>
          <ul className="mt-1 space-y-0.5 text-xs text-slate-500">
            {params
              .filter((p) => p.enabled !== false)
              .map((p) => (
                <li key={p.key}>
                  <code>{p.key}</code>: {p.hint}
                </li>
              ))}
          </ul>
          <div className="mt-2 flex items-center gap-2">
            {watching ? (
              <Button small variant="danger" onClick={stopWatch}>
                {t('止める (接続を切る)', 'Stop (close the stream)', '停止（关闭流）')}
              </Button>
            ) : (
              <Button small onClick={() => void startWatch()}>
                {t('WATCH を開始', 'Start WATCH', '开始监视')}
              </Button>
            )}
            {watching && <Badge color="green">{t('受信中…', 'Streaming…', '正在接收…')}</Badge>}
            {watchStatus !== null && <Badge color="slate">HTTP {watchStatus}</Badge>}
            {lastRv && (
              <span className="text-xs text-slate-500">
                {t('最後に見た resourceVersion', 'Last resourceVersion seen', '最后收到的 resourceVersion')}{t(': ', ': ', '：')}<code>{lastRv}</code>
              </span>
            )}
          </div>
          {watchError && <div className="mt-1 text-xs text-rose-700">{watchError}</div>}
          <div className="mt-2">
            <Note>
            {t(
              '右上のトレースには、この watch が「streaming」バッジ付きの 1 本のエントリとして残ります (接続が開いている間ずっと)。',
              'In the trace panel this watch shows up as a single entry with a “streaming” badge for as long as the stream is open.',
              '只要连接仍然打开，跟踪面板就会为此次监视显示一条记录，并标记为“接收中”。',
            )}
            </Note>
          </div>
        </Card>

        {watching && preset.id === 'fromList' && (
          <Card>
            <div className="mb-1 text-xs font-semibold">{t('何か起こしてみる (観察用。watch に何が届くかを見るためのボタン)', 'Make something happen (for observation: see what reaches the watch)', '触发变更以观察监视事件')}</div>
            <div className="flex flex-wrap gap-2">
              <Button small variant="secondary" disabled={busy || !web} onClick={() => void scaleBy(1)}>
                web +1
              </Button>
              <Button small variant="secondary" disabled={busy || !web || (web.spec?.replicas ?? 0) === 0} onClick={() => void scaleBy(-1)}>
                web −1
              </Button>
              <Button small variant="secondary" disabled={busy || webPods.length === 0} onClick={() => void deleteOne()}>
                {t('web の Pod を 1 つ削除', 'Delete one web Pod', '删除 web 的一个 Pod')}
              </Button>
              <span className="self-center text-xs text-slate-500">
                replicas: {web?.spec?.replicas ?? '—'}
              </span>
            </div>
            <div className="mt-1">
              <Note>
              {t(
                'Pod が 1 つ起動するまでに MODIFIED がおよそ 5 回届く (ノードへの割り当て、status の更新…)。削除では deletionTimestamp が付いた MODIFIED のあと、最後に DELETED。',
                'A starting Pod produces about 5 MODIFIED lines (node binding, status updates, …). On delete you see MODIFIED with a deletionTimestamp and finally DELETED.',
                'Pod 启动时会产生约 5 行 MODIFIED（节点绑定、状态更新等）。删除时先收到带 deletionTimestamp 的 MODIFIED，最后收到 DELETED。',
              )}
              </Note>
            </div>
          </Card>
        )}

        {lines.length > 0 && (
          <Card>
            <div className="mb-1 text-xs font-semibold">
              {t('届いた行 (新しい順)', 'Lines received (newest first)', '收到的事件（最新在前）')}{t(': ', ': ', '：')}{lines.length}
            </div>
            <div className="max-h-96 overflow-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-white">
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-1 pr-2">#</th>
                    <th className="py-1 pr-2">{t('時刻', 'Time', '时间')}</th>
                    <th className="py-1 pr-2">type</th>
                    <th className="py-1 pr-2">kind / name</th>
                    <th className="py-1 pr-2">resourceVersion</th>
                    <th className="py-1">{t('中身のヒント', 'Hint', '提示')}</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {lines.map((l) => (
                    <tr key={l.n} className="border-b border-slate-100 align-top" title={l.raw.slice(0, 2000)}>
                      <td className="py-0.5 pr-2 text-slate-400">{l.n}</td>
                      <td className="py-0.5 pr-2 whitespace-nowrap">{new Date(l.at).toLocaleTimeString(t('ja-JP', 'en-US', 'zh-CN'))}</td>
                      <td className="py-0.5 pr-2">
                        <Badge color={TYPE_COLOR[l.type] ?? 'slate'}>{l.type}</Badge>
                      </td>
                      <td className="py-0.5 pr-2 break-all">
                        {l.obj.kind} {l.obj.metadata?.name}
                      </td>
                      <td className="py-0.5 pr-2">{l.obj.metadata?.resourceVersion ?? ''}</td>
                      <td className="py-0.5 break-all text-slate-600">{l.type === 'ERROR' ? `${l.obj.code} ${l.obj.reason} "${l.obj.message}"` : hint(l.obj)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}
        {errorLine && (
          <Callout kind="warn" title={t('ERROR 行が届いた', 'An ERROR line arrived', '收到一行 ERROR')}>
            <p>
              <code>
                {errorLine.obj.code} {errorLine.obj.reason}: {errorLine.obj.message}
              </code>
            </p>
            <p>
              {t(
                'HTTP のステータスは 200 のまま、エラーはストリームの中の 1 行として届きます。informer はこれを受けると LIST からやり直し (relist)、新しい resourceVersion で WATCH を張り直します。Step 1 の LIST をもう一度送って、その版から始めてみましょう。',
                'The HTTP status stays 200; the error arrives as a line inside the stream. On this, an informer relists and reopens the WATCH with the new resourceVersion. Send the LIST in Step 1 again and start from that version.',
                'HTTP 状态码仍为 200，错误作为流中的一行返回。informer 会重新发起 LIST，再用新的 resourceVersion 开启 WATCH。请重新发送第 1 步的 LIST，从返回的版本开始监视。',
              )}
            </p>
          </Callout>
        )}
        {lines.some((l) => l.type === 'BOOKMARK') && (
          <Note>
            {t(
              'BOOKMARK の行: オブジェクトの中身は無く、resourceVersion だけが入っている。「ここまでは見せた」という印で、再接続するときのカーソルを進めるために使う。resourceVersion を付けずに watch すると、今あるオブジェクトがまず ADDED で全部届き、すぐ BOOKMARK が 1 行来る (実測)。',
              'A BOOKMARK line has no object content, just a resourceVersion. It marks “you have seen up to here” and lets the client advance its cursor for reconnects. A watch without a resourceVersion first sends every existing object as ADDED, then a BOOKMARK right away (measured).',
              'BOOKMARK 行没有对象内容，只有 resourceVersion。它标记已读取的进度，让客户端更新重连时使用的游标。实测未指定 resourceVersion 时，服务器会先为每个现有对象发送 ADDED，随后立即发送 BOOKMARK。',
            )}
          </Note>
        )}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'web'} title={t('app=web の Pod (ライブ、サーバーの informer から)', 'Pods with app=web (live, from the server’s informer)', 'app=web 的 Pod（来自服务器 informer 的实时数据）')} />
        {poke.entries.length > 0 && (
          <Section title={t('観察用の操作のシーケンス図', 'Sequence diagram of the observation actions', '触发变更的操作时序图')}>
            <SequenceDiagram entries={poke.entries} />
          </Section>
        )}
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <FieldList
            rows={[
              {
                term: 'ERROR 410 Expired "too old resource version: 1 (4)"',
                desc: t('指定した resourceVersion からの履歴がもう API サーバーに無い', 'The API server no longer has the history from that resourceVersion', 'API 服务器已不再保留从该 resourceVersion 开始的历史记录'),
                meta: (
                  <>
                    {t('対処', 'Fix', '处理方法')}: {t('LIST からやり直し、返ってきた resourceVersion で WATCH する (relist)', 'Relist and WATCH from the returned resourceVersion', '重新发起 LIST，并从返回的 resourceVersion 开始监视')}
                  </>
                ),
              },
            ]}
          />
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 验证')}>
        <ul>
          <li>
            <code>kubectl -n demo get pods -w</code> — {t('GET …/pods?watch=1 (最初に一覧も出す)', 'GET …/pods?watch=1 (prints the list first)', 'GET …/pods?watch=1（先输出列表）')}
          </li>
          <li>
            <code>kubectl -n demo get pods -w --output-watch-events</code> — {t('ADDED / MODIFIED / DELETED の種類も出す', 'also prints ADDED / MODIFIED / DELETED', '还会输出 ADDED、MODIFIED 和 DELETED')}
          </li>
          <li>
            <code>kubectl get --raw '/api/v1/namespaces/demo/pods?watch=1&amp;allowWatchBookmarks=true'</code> — {t('生の 1 行 1 JSON', 'the raw one-JSON-per-line stream', '每行一条 JSON 的原始流')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/basics/control-loop', label: t('宣言と制御ループ', 'Desired state and control loops', '期望状态与控制回路'), why: t('watch で変化を受け取ったコントローラが何をするか', 'what controllers do with the changes they watch', '控制器如何处理 通过 Watch 观察到的变更') },
          { to: '/basics/writes', label: t('更新の衝突と Server-Side Apply', 'Conflicts and Server-Side Apply', '更新冲突与服务器端应用'), why: t('resourceVersion は書き込みの衝突検出にも使う', 'resourceVersion also detects write conflicts', 'resourceVersion 也用于检测写入冲突') },
          { to: '/extend/controller', label: t('自作コントローラ', 'A home-made controller', '编写控制器'), why: t('LIST → WATCH を自分のコントローラで動かす', 'run LIST → WATCH in your own controller', '在自己的控制器中依次执行 LIST 和 WATCH') },
          { to: '/inspect/events', label: t('Event', 'Events', '事件'), why: t('Event も watch で流れてくるオブジェクト', 'Events are objects that flow through watches too', 'Event 也是可以通过监视接收的对象') },
        ]}
      />
    </Page>
  );
}
