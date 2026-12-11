import { useState } from 'react';
import { LANES } from '../lib/catalog';
import { config } from '../lib/config';
import { t, tr, type Text } from '../lib/i18n';
import { looksLikeJwt } from '../lib/jwt';
import { clearTrace, entryLabel, useTrace, type TraceEntry } from '../lib/trace';
import { JsonView } from './JsonView';
import { openJwt } from './JwtModal';
import { Badge, Button, inputClass, StatusBadge } from './ui';

export function Lane({ name }: { name: string }) {
  const lane = LANES[name];
  return <span className={`rounded border px-1 py-px text-[10px] font-medium whitespace-nowrap ${lane?.className ?? 'border-slate-300 bg-white'}`}>{lane ? tr(lane.label) : name}</span>;
}

const time = (ts: number) =>
  new Date(ts).toLocaleTimeString(t('ja-JP', 'en-US', 'zh-CN'), { hour12: false }) + '.' + String(Math.floor(ts) % 1000).padStart(3, '0');

const KIND_LABEL: Record<TraceEntry['kind'], Text> = {
  http: { ja: '', en: '', 'zh-CN': '' },
  redirect: { ja: 'リダイレクト', en: 'redirect', 'zh-CN': '重定向' },
  incoming: { ja: '受信', en: 'incoming', 'zh-CN': '接收' },
  note: { ja: 'メモ', en: 'note', 'zh-CN': '备注' },
  watch: { ja: 'watch で観測', en: 'seen via watch', 'zh-CN': '通过 Watch 观察到的变更' },
};

export function TracePanel({ onClose }: { onClose: () => void }) {
  const entries = useTrace();
  const [filter, setFilter] = useState('');
  const [hideWatch, setHideWatch] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const q = filter.toLowerCase();
  const list = entries
    .filter((e) => !(hideWatch && e.kind === 'watch'))
    .filter((e) => !q || `${entryLabel(e)} ${e.from} ${e.to} ${e.request?.url ?? ''}`.toLowerCase().includes(q))
    .slice()
    .reverse();
  return (
    <aside className="relative flex h-full w-[460px] shrink-0 flex-col border-l border-slate-200 bg-white">
      {/* 左の縁のつまみ: 押すと閉じる (閉じたあとは右端の帯から開く) */}
      <button
        type="button"
        onClick={onClose}
        title={t('HTTP トレースを閉じる', 'Close the HTTP trace', '关闭 HTTP 跟踪')}
        className="absolute top-1/2 -left-3.5 z-10 flex h-14 w-3.5 -translate-y-1/2 items-center justify-center rounded-l-md border border-r-0 border-slate-300 bg-white text-xs text-slate-500 shadow-sm hover:bg-indigo-50 hover:text-indigo-700"
      >
        ⟩
      </button>
      <div className="flex items-center gap-2 border-b border-slate-200 px-3 py-2">
        <h2 className="text-sm font-semibold whitespace-nowrap text-slate-900">{t('HTTP トレース', 'HTTP trace', 'HTTP 跟踪')}</h2>
        <Badge>{entries.length}</Badge>
        <input className={`${inputClass} font-sans`} placeholder={t('絞り込み', 'Filter', '筛选')} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <Button variant="ghost" small onClick={() => void clearTrace()}>
          {t('クリア', 'Clear', '清空')}
        </Button>
        <Button variant="ghost" small onClick={onClose} title={t('HTTP トレースを閉じる', 'Close the HTTP trace', '关闭 HTTP 跟踪')}>
          ⟩
        </Button>
      </div>
      <label className="flex items-center gap-1.5 border-b border-slate-100 px-3 py-1 text-[11px] text-slate-600">
        <input type="checkbox" checked={hideWatch} onChange={(e) => setHideWatch(e.target.checked)} />
        {t('watch で観測した行 (Event など) を隠す', 'Hide rows seen via watch (Events, …)', '隐藏监视到的记录（如 Event）')}
      </label>
      <div className="flex-1 overflow-y-auto">
        {list.length === 0 && (
          <p className="p-4 text-xs leading-relaxed text-slate-500">
            {t(
              'まだ通信はありません。左のメニューから実験すると、playground と kube-apiserver の間の HTTP と、それを受けてクラスタ内のコンポーネントが書いた Event などがここに流れます。',
              'No traffic yet. Run an experiment from the menu on the left and the HTTP between the playground and the kube-apiserver, plus the Events the cluster components write in response, will show up here.',
              '暂无通信记录。从左侧菜单运行实验后，这里会显示 playground 与 kube-apiserver 之间的 HTTP 通信，以及集群组件为响应这些请求而写入的 Event 等。',
            )}
          </p>
        )}
        {list.map((e) => (
          <div key={e.id} className={`flash border-b border-slate-100 ${e.kind === 'watch' ? 'bg-teal-50/40' : ''}`}>
            <button type="button" className="w-full px-3 py-2 text-left hover:bg-slate-50" onClick={() => setOpenId(openId === e.id ? null : e.id)}>
              <div className="flex items-center gap-1.5 text-[11px]">
                <span className="font-mono text-slate-400">{time(e.ts)}</span>
                <Lane name={e.from} />
                <span className="text-slate-400">→</span>
                <Lane name={e.to} />
                {tr(KIND_LABEL[e.kind]) && <Badge color={e.kind === 'watch' ? 'sky' : 'violet'}>{tr(KIND_LABEL[e.kind])}</Badge>}
                <span className="ml-auto flex items-center gap-1">
                  {e.streaming && <Badge color="amber">{t('受信中', 'streaming', '接收中')}</Badge>}
                  {e.kind === 'http' && <StatusBadge status={e.response?.status} error={e.error} />}
                  {e.durationMs !== undefined && <span className="text-slate-400">{Math.round(e.durationMs)}ms</span>}
                </span>
              </div>
              <div className="mt-0.5 text-xs font-medium break-words text-slate-800">{entryLabel(e)}</div>
              {e.request && (
                <div className="truncate font-mono text-[10px] text-slate-500">
                  {e.request.method} {e.request.url.replace(/^https?:\/\/[^/]+/, '')}
                </div>
              )}
            </button>
            {openId === e.id && (
              <div className="bg-slate-50 px-3 pt-1 pb-3">
                <TraceDetail entry={e} />
              </div>
            )}
          </div>
        ))}
      </div>
    </aside>
  );
}

/** Authorization: Bearer <デモ用トークン> がどの ID か */
function headerHint(key: string, value: string): string | null {
  if (key.toLowerCase() !== 'authorization') return null;
  const token = value.match(/^Bearer\s+(.+)$/i)?.[1];
  const id = (Object.keys(config.tokens) as Array<keyof typeof config.tokens>).find((k) => config.tokens[k] === token);
  return id ? t(`= ユーザー ${id} (k3s/tokens.csv)`, `= user ${id} (k3s/tokens.csv)`, `= 用户 ${id}（k3s/tokens.csv）`) : null;
}

function BodyView({ body }: { body: string }) {
  if (!body) return <div className="text-[11px] text-slate-500">{t('(ボディなし)', '(no body)', '（无消息体）')}</div>;
  try {
    return <JsonView value={JSON.parse(body)} className="max-h-[420px] overflow-y-auto" />;
  } catch {
    return <pre className="max-h-[420px] overflow-auto font-mono text-[11px] break-all whitespace-pre-wrap">{body}</pre>;
  }
}

function HeaderTable({ headers }: { headers: Record<string, string> }) {
  const entries = Object.entries(headers);
  if (!entries.length) return null;
  return (
    <table className="w-full font-mono text-[11px]">
      <tbody>
        {entries.map(([k, v]) => {
          const bearer = v.match(/^Bearer\s+(.+)$/i)?.[1];
          return (
            <tr key={k} className="border-b border-slate-200 align-top">
              <td className="py-0.5 pr-2 font-semibold whitespace-nowrap">{k}</td>
              <td className="py-0.5 break-all">
                {bearer && looksLikeJwt(bearer) ? (
                  <button type="button" className="text-emerald-700 underline decoration-dotted" onClick={() => openJwt(bearer)}>
                    Bearer {bearer.slice(0, 24)}…{t(' (JWT をデコード)', ' (decode JWT)', '（解码 JWT）')}
                  </button>
                ) : (
                  v
                )}
                {headerHint(k, v) && <div className="text-slate-500">{headerHint(k, v)}</div>}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function TraceDetail({ entry }: { entry: TraceEntry }) {
  const req = entry.request;
  const res = entry.response;
  if (entry.kind === 'watch') {
    return (
      <div className="space-y-2 text-xs">
        <p className="text-[11px] leading-relaxed text-slate-600">
          {t(
            'これは playground が送った HTTP ではなく、informer の watch で見えた「クラスタ内のコンポーネントが API に書いたこと」です。レーンは Event の reportingController、または変化の中身 (nodeName が入った → scheduler など) から決めています。',
            'This is not HTTP the playground sent. It is something a cluster component wrote to the API, as seen through the informer’s watch. The lane comes from the Event’s reportingController, or is inferred from what changed (nodeName set → scheduler, …).',
            '这条记录显示的是集群组件写入 API 的内容，由 informer 通过 watch 捕获。泳道根据 Event 的 reportingController 或变更内容确定。例如，设置 nodeName 时归入 scheduler 泳道。',
          )}
        </p>
        {entry.object !== undefined && <JsonView value={entry.object} className="max-h-[420px] overflow-y-auto" />}
      </div>
    );
  }
  return (
    <div className="space-y-3 text-xs">
      {req && (
        <div className="space-y-1">
          <div className="font-semibold text-slate-600">{t('リクエスト', 'Request', '请求')}</div>
          <div className="font-mono text-[11px] break-all">
            <span className="font-bold">{req.method}</span> {req.url}
          </div>
          {req.actualUrl && <div className="text-[11px] text-slate-500">{t(`コンテナ内部では ${req.actualUrl} に送信`, `Sent to ${req.actualUrl} inside the container network`, `在容器网络内发送至 ${req.actualUrl}`)}</div>}
          <HeaderTable headers={req.headers} />
          {req.body !== undefined && <BodyView body={req.body} />}
        </div>
      )}
      {entry.error && (
        <div className="rounded bg-rose-50 px-2 py-1 text-rose-800">
          {t('通信エラー: ', 'Network error: ', '网络错误：')}{entry.error}
        </div>
      )}
      {res && (
        <div className="space-y-1">
          <div className="flex items-center gap-2 font-semibold text-slate-600">
            {t('レスポンス', 'Response', '响应')} <StatusBadge status={res.status} /> <span className="font-normal text-slate-500">{res.statusText}</span>
            {entry.streaming && <Badge color="amber">{t('受信中 (1 行 1 イベント)', 'streaming (one event per line)', '接收中（每行 1 个事件）')}</Badge>}
          </div>
          <details>
            <summary className="cursor-pointer text-[11px] text-slate-500">{t('ヘッダー', 'Headers', '响应头')}</summary>
            <HeaderTable headers={res.headers} />
          </details>
          {entry.streaming || res.headers['content-type']?.includes('watch') || res.body.includes('\n{"type":') ? (
            <pre className="max-h-[420px] overflow-auto rounded bg-white p-2 font-mono text-[10px] break-all whitespace-pre-wrap">{res.body || t('(まだ何も届いていない)', '(nothing received yet)', '（尚未收到任何内容）')}</pre>
          ) : (
            <BodyView body={res.body} />
          )}
        </div>
      )}
    </div>
  );
}
