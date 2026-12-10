import { useEffect, useRef, useState } from 'react';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Page, Section, Step, inputBase, type BadgeColor } from '../components/ui';
import { listOf, useCluster } from '../lib/cluster';
import { buildRequest, responseJson, send, stream, type Row } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES } from '../lib/kube';
import { Link } from '../lib/router';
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
    title: { ja: 'LIST の resourceVersion から', en: 'From the LIST’s resourceVersion' },
    explain: {
      ja: '200 のまま接続が続き、変化があるたびに ADDED / MODIFIED / DELETED が 1 行ずつ届く。BOOKMARK (中身なしで resourceVersion だけ) はときどき混ざる (実測: LIST の版から張った watch では約 60 秒後に最初の 1 行)',
      en: 'A 200 that stays open, with one ADDED / MODIFIED / DELETED line per change. BOOKMARKs (no object, just a resourceVersion) are mixed in now and then (measured: about 60 s after a watch opened from the LIST’s version)',
    },
    rv: (listRv) => listRv,
  },
  {
    id: 'tooOld',
    ok: false,
    title: { ja: 'resourceVersion=1 (古すぎる)', en: 'resourceVersion=1 (too old)' },
    explain: {
      ja: 'HTTP は 200 だが、届くのは ERROR 1 行だけ: 410 Expired "too old resource version: 1 (4)" (かっこ内の数は環境で変わる)。そこから先の履歴はもう無いので、クライアントは LIST からやり直す (relist)',
      en: 'HTTP is 200, but the only line is an ERROR: 410 Expired "too old resource version: 1 (4)" (the number in parentheses varies). That history is gone, so the client must start over with a LIST (relist)',
    },
    rv: () => '1',
  },
];

function hint(o: WatchObject): string {
  const parts: string[] = [];
  if (o.status?.phase) parts.push(`phase=${o.status.phase}`);
  const cs = o.status?.containerStatuses;
  if (cs?.length) parts.push(`ready=${cs.filter((c) => c.ready).length}/${cs.length}`);
  if (o.spec?.nodeName) parts.push(`node=${o.spec.nodeName}`);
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
      <text x="390" y="150" textAnchor="middle" fontSize="10" fill="#475569">{t('最後の rv で続ける', 'resume at last rv')}</text>
      <path d="M265,60 C265,15 65,15 65,58" fill="none" stroke="#e11d48" strokeDasharray="4 3" markerEnd="url(#wa)" />
      <text x="165" y="22" textAnchor="middle" fontSize="11" fill="#e11d48">410 Expired → relist</text>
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
    { key: 'watch', value: '1', hint: t('一覧ではなく、変化を流し続けてもらう', 'Stream changes instead of returning a list') },
    { key: 'resourceVersion', value: rv, enabled: rv !== '', hint: t('この版より後の変化から送ってもらう (カーソル)', 'Send changes after this version (the cursor)') },
    { key: 'allowWatchBookmarks', value: 'true', enabled: bookmarks, hint: t('BOOKMARK (今の resourceVersion) をときどき送ってもらう', 'Ask for occasional BOOKMARKs carrying the current resourceVersion') },
    { key: 'timeoutSeconds', value: String(timeoutSec), hint: t('この秒数でサーバーが接続を閉じる', 'The server closes the stream after this many seconds') },
    { key: 'labelSelector', value: labelSelector, enabled: labelSelector !== '', hint: t('絞り込みは LIST と同じように使える', 'Filters work just like on a LIST') },
  ];
  const watchSpec = kubeSpec({ label: t('Pod を WATCH (demo)', 'WATCH Pods (demo)'), path: kpath(RES.pods), params });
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
          label: t(`観察用: web を ${to} レプリカに`, `For observation: scale web to ${to}`),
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
      const e = await send(kubeSpec({ label: t(`観察用: Pod ${victim} を削除`, `For observation: delete Pod ${victim}`), method: 'DELETE', path: kpath(RES.pods, victim) }), poke.runId);
      poke.finish(e);
    });

  const errorLine = lines.find((l) => l.type === 'ERROR');

  return (
    <Page
      title={t('Watch と resourceVersion', 'Watch and resourceVersion')}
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
      )}
    >
      <RequireWeb why={t('Step 2 で Pod を増減させて、watch に何が届くかを見るために使います。', 'Step 2 scales and deletes its Pods to show what the watch receives.')} />

      <Card>
        <div className="flex flex-wrap items-center gap-4">
          <InformerLoop />
          <ul className="flex-1 list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>{t('resourceVersion は「どこまで見たか」のカーソル。数値として比べたり計算したりしてはいけない (不透明な文字列)', 'resourceVersion is a cursor of “how far I have seen”. Treat it as an opaque string: never compare or compute with it')}</li>
            <li>{t('watch のレスポンスは 1 行に JSON 1 つ ({"type": …, "object": …}) が届き続ける', 'A watch response is a stream of one JSON per line ({"type": …, "object": …})')}</li>
            <li>{t('切れたら最後に見た resourceVersion から再開。古すぎて 410 が返ったら LIST からやり直す', 'When it drops, resume from the last resourceVersion seen. If that is too old (410), start over with a LIST')}</li>
            <li>
              {t(
                'この playground のサーバーも informer を動かしていて、ライブの盤面や変化フィードはそれで描いている (そのリクエストはトレースに出さない)。トレースのコントローラのレーンも、そこで観測した変化から作っている',
                'This playground’s server runs an informer too; the live board and change feed come from it (its requests are not traced). The controller lanes in the traces are built from what it observes',
              )}
            </li>
          </ul>
        </div>
      </Card>

      <Step n={1} title={t('LIST して resourceVersion を得る', 'LIST and get a resourceVersion')} done={!!listRv}>
        <Expectation ok>{t('200 PodList。metadata.resourceVersion に「この一覧はこの時点のもの」という版が入る', '200 PodList. metadata.resourceVersion says which point in time this list reflects')}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t('Pod を LIST (demo)', 'LIST Pods (demo)'), path: kpath(RES.pods) })}
          runId={list.runId}
          sendLabel={t('LIST (GET)', 'LIST (GET)')}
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
                {t('一覧の resourceVersion', 'List resourceVersion')}: <code className="font-semibold">{listRv}</code> · {t('件数', 'items')}: {listCount ?? '—'}
              </>
            )}
          </ResultSummary>
        )}
      </Step>

      <Step n={2} title={t('その resourceVersion から WATCH する', 'WATCH from that resourceVersion')} done={lines.some((l) => l.type !== 'BOOKMARK' && l.type !== 'ERROR')}>
        <div className="flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === presetId ? 'primary' : 'secondary'} onClick={() => setPresetId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        {preset.id === 'fromList' && !listRv && (
          <Callout kind="info">{t('Step 1 で LIST するとその resourceVersion が入ります。空のままだと「今から」の watch になり、最初に今ある Pod が全部 ADDED で届きます。', 'LIST in Step 1 to fill in its resourceVersion. Left empty, the watch starts “now” and first delivers every existing Pod as ADDED.')}</Callout>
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
          <div className="text-xs text-slate-500">{t('送るリクエスト', 'Request to send')}</div>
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
                {t('止める (接続を切る)', 'Stop (close the stream)')}
              </Button>
            ) : (
              <Button small onClick={() => void startWatch()}>
                {t('WATCH を開始', 'Start WATCH')}
              </Button>
            )}
            {watching && <Badge color="green">{t('受信中…', 'Streaming…')}</Badge>}
            {watchStatus !== null && <Badge color="slate">HTTP {watchStatus}</Badge>}
            {lastRv && (
              <span className="text-xs text-slate-500">
                {t('最後に見た resourceVersion', 'Last resourceVersion seen')}: <code>{lastRv}</code>
              </span>
            )}
          </div>
          {watchError && <div className="mt-1 text-xs text-rose-700">{watchError}</div>}
          <p className="mt-2 text-xs text-slate-500">
            {t(
              '右上のトレースには、この watch が「streaming」バッジ付きの 1 本のエントリとして残ります (接続が開いている間ずっと)。',
              'In the trace panel this watch shows up as a single entry with a “streaming” badge for as long as the stream is open.',
            )}
          </p>
        </Card>

        {watching && preset.id === 'fromList' && (
          <Card>
            <div className="mb-1 text-xs font-semibold">{t('何か起こしてみる (観察用。watch に何が届くかを見るためのボタン)', 'Make something happen (for observation: see what reaches the watch)')}</div>
            <div className="flex flex-wrap gap-2">
              <Button small variant="secondary" disabled={busy || !web} onClick={() => void scaleBy(1)}>
                web +1
              </Button>
              <Button small variant="secondary" disabled={busy || !web || (web.spec?.replicas ?? 0) === 0} onClick={() => void scaleBy(-1)}>
                web −1
              </Button>
              <Button small variant="secondary" disabled={busy || webPods.length === 0} onClick={() => void deleteOne()}>
                {t('web の Pod を 1 つ削除', 'Delete one web Pod')}
              </Button>
              <span className="self-center text-xs text-slate-500">
                replicas: {web?.spec?.replicas ?? '—'}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              {t(
                'Pod が 1 つ起動するまでに MODIFIED がおよそ 5 回届く (ノードへの割り当て、status の更新…)。削除では deletionTimestamp が付いた MODIFIED のあと、最後に DELETED。',
                'A starting Pod produces about 5 MODIFIED lines (node binding, status updates, …). On delete you see MODIFIED with a deletionTimestamp and finally DELETED.',
              )}
            </p>
          </Card>
        )}

        {lines.length > 0 && (
          <Card>
            <div className="mb-1 text-xs font-semibold">
              {t('届いた行 (新しい順)', 'Lines received (newest first)')}: {lines.length}
            </div>
            <div className="max-h-96 overflow-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-white">
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-1 pr-2">#</th>
                    <th className="py-1 pr-2">{t('時刻', 'Time')}</th>
                    <th className="py-1 pr-2">type</th>
                    <th className="py-1 pr-2">kind / name</th>
                    <th className="py-1 pr-2">resourceVersion</th>
                    <th className="py-1">{t('中身のヒント', 'Hint')}</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {lines.map((l) => (
                    <tr key={l.n} className="border-b border-slate-100 align-top" title={l.raw.slice(0, 2000)}>
                      <td className="py-0.5 pr-2 text-slate-400">{l.n}</td>
                      <td className="py-0.5 pr-2 whitespace-nowrap">{new Date(l.at).toLocaleTimeString(t('ja-JP', 'en-US'))}</td>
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
          <Callout kind="warn" title={t('ERROR 行が届いた', 'An ERROR line arrived')}>
            <p>
              <code>
                {errorLine.obj.code} {errorLine.obj.reason}: {errorLine.obj.message}
              </code>
            </p>
            <p>
              {t(
                'HTTP のステータスは 200 のまま、エラーはストリームの中の 1 行として届きます。informer はこれを受けると LIST からやり直し (relist)、新しい resourceVersion で WATCH を張り直します。Step 1 の LIST をもう一度送って、その版から始めてみましょう。',
                'The HTTP status stays 200; the error arrives as a line inside the stream. On this, an informer relists and reopens the WATCH with the new resourceVersion. Send the LIST in Step 1 again and start from that version.',
              )}
            </p>
          </Callout>
        )}
        {lines.some((l) => l.type === 'BOOKMARK') && (
          <p className="text-xs text-slate-500">
            {t(
              'BOOKMARK の行: オブジェクトの中身は無く、resourceVersion だけが入っている。「ここまでは見せた」という印で、再接続するときのカーソルを進めるために使う。resourceVersion を付けずに watch すると、今あるオブジェクトがまず ADDED で全部届き、すぐ BOOKMARK が 1 行来る (実測)。',
              'A BOOKMARK line has no object content, just a resourceVersion. It marks “you have seen up to here” and lets the client advance its cursor for reconnects. A watch without a resourceVersion first sends every existing object as ADDED, then a BOOKMARK right away (measured).',
            )}
          </p>
        )}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'web'} title={t('app=web の Pod (ライブ、サーバーの informer から)', 'Pods with app=web (live, from the server’s informer)')} />
        {poke.entries.length > 0 && (
          <Section title={t('観察用の操作のシーケンス図', 'Sequence diagram of the observation actions')}>
            <SequenceDiagram entries={poke.entries} />
          </Section>
        )}
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-56 py-1 pr-2">{t('エラー', 'Error')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">ERROR 410 Expired "too old resource version: 1 (4)"</td>
                <td className="py-1.5 pr-2">{t('指定した resourceVersion からの履歴がもう API サーバーに無い', 'The API server no longer has the history from that resourceVersion')}</td>
                <td className="py-1.5">{t('LIST からやり直し、返ってきた resourceVersion で WATCH する (relist)', 'Relist and WATCH from the returned resourceVersion')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo get pods -w</code> — {t('GET …/pods?watch=1 (最初に一覧も出す)', 'GET …/pods?watch=1 (prints the list first)')}
          </li>
          <li>
            <code>kubectl -n demo get pods -w --output-watch-events</code> — {t('ADDED / MODIFIED / DELETED の種類も出す', 'also prints ADDED / MODIFIED / DELETED')}
          </li>
          <li>
            <code>kubectl get --raw '/api/v1/namespaces/demo/pods?watch=1&amp;allowWatchBookmarks=true'</code> — {t('生の 1 行 1 JSON', 'the raw one-JSON-per-line stream')}
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/basics/control-loop">{t('宣言と制御ループ', 'Desired state and control loops')}</Link> — {t('watch で変化を受け取ったコントローラが何をするか', 'what controllers do with the changes they watch')}
          </li>
          <li>
            <Link to="/basics/writes">{t('更新の衝突と Server-Side Apply', 'Conflicts and Server-Side Apply')}</Link> — {t('resourceVersion は書き込みの衝突検出にも使う', 'resourceVersion also detects write conflicts')}
          </li>
          <li>
            <Link to="/extend/controller">{t('自作コントローラ', 'A home-made controller')}</Link> — {t('LIST → WATCH を自分のコントローラで動かす', 'run LIST → WATCH in your own controller')}
          </li>
          <li>
            <Link to="/inspect/events">{t('Event', 'Events')}</Link> — {t('Event も watch で流れてくるオブジェクト', 'Events are objects that flow through watches too')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
