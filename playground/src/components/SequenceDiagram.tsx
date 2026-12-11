import { t, tr } from '../lib/i18n';
import { LANE_ORDER, LANES } from '../lib/catalog';
import { entryLabel, type TraceEntry } from '../lib/trace';

type Event = { t: number; kind: 'req' | 'res'; entry: TraceEntry };

const COL_W = 150;
const ROW_H = 34;
const TOP = 46;

/** ざっくりした文字幅で SVG のラベルを切り詰める (日本語は全角幅) */
function fit(text: string, maxPx: number): string {
  let w = 0;
  let out = '';
  for (const ch of text) {
    w += ch.charCodeAt(0) > 255 ? 11 : 6.5;
    if (w > maxPx) return out + '…';
    out += ch;
  }
  return out;
}

function statusColor(e: TraceEntry): string {
  const s = e.response?.status;
  if (e.error || !s) return '#e11d48';
  if (s < 300) return '#059669';
  if (s < 400) return '#0284c7';
  if (s < 500) return '#d97706';
  return '#e11d48';
}

/**
 * トレースのエントリからシーケンス図を描く。
 * リクエストは開始時刻、レスポンスは終了時刻で並べるので、レスポンスの後に続く次のリクエスト (コントローラの reconcile など) も正しい順に並ぶ。
 */
export function SequenceDiagram({ entries, selectedId, onSelect }: { entries: TraceEntry[]; selectedId?: string; onSelect?: (e: TraceEntry) => void }) {
  if (!entries.length) return null;
  const present = new Set(entries.flatMap((e) => [e.from, e.to]));
  const lanes = [...LANE_ORDER.filter((l) => present.has(l)), ...[...present].filter((l) => !LANES[l])];
  const x = (lane: string) => lanes.indexOf(lane) * COL_W + COL_W / 2;
  const events: Event[] = entries
    .flatMap((entry): Event[] => {
      const req: Event = { t: entry.ts, kind: 'req', entry };
      if (entry.kind !== 'http') return [req];
      return [req, { t: entry.ts + (entry.durationMs ?? 0), kind: 'res', entry }];
    })
    // 同時刻なら先に終わったレスポンスを上に (次のリクエストはそのレスポンスを受けてから送られている)。同じ通信ならリクエストが先
    .sort((a, b) => a.t - b.t || (a.entry === b.entry ? (a.kind === 'req' ? -1 : 1) : a.kind === 'res' ? -1 : 1));
  const width = Math.max(lanes.length * COL_W, 320);
  const height = TOP + events.length * ROW_H + 12;

  return (
    <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white p-2">
      {/* 狭い画面では縮めて全体を見せる。ただし文字が読めなくなるほど (75% 未満) には縮めず、それ以上は横スクロール */}
      <svg viewBox={`0 0 ${width} ${height}`} style={{ maxWidth: width, minWidth: width * 0.75 }} className="h-auto w-full font-sans text-slate-700">
        <defs>
          <marker id="seq-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="context-stroke" />
          </marker>
        </defs>
        {lanes.map((l) => (
          <g key={l}>
            <rect x={x(l) - 62} y={6} width={124} height={26} rx={6} fill="#eef2ff" stroke="#c7d2fe" />
            <text x={x(l)} y={23} textAnchor="middle" fontSize={12} fontWeight={600} fill="#3730a3">
              {fit(LANES[l] ? tr(LANES[l].label) : l, 116)}
            </text>
            <line x1={x(l)} x2={x(l)} y1={34} y2={height - 4} stroke="#cbd5e1" strokeDasharray="4 4" />
          </g>
        ))}
        {events.map((ev, i) => {
          const e = ev.entry;
          const y = TOP + i * ROW_H + ROW_H / 2 + 6;
          const [a, b] = ev.kind === 'req' ? [e.from, e.to] : [e.to, e.from];
          const x1 = x(a);
          const x2 = x(b);
          // watch で観測した行 (コントローラ・kubelet が API に書いたこと) は青緑の点線
          const color = ev.kind === 'req' ? (e.kind === 'watch' ? '#0d9488' : '#334155') : statusColor(e);
          const label =
            ev.kind === 'req'
              ? entryLabel(e)
              : e.error
                ? t('通信エラー', 'network error', '网络错误')
                : `${e.response?.status ?? ''} ${(() => {
                    try {
                      const j = JSON.parse(e.response?.body ?? '') as { kind?: unknown; reason?: unknown };
                      return j.kind === 'Status' && typeof j.reason === 'string' ? j.reason : typeof j.kind === 'string' ? j.kind : '';
                    } catch {
                      return '';
                    }
                  })()}`;
          const span = Math.max(Math.abs(x2 - x1) - 12, 90);
          const selected = selectedId === e.id;
          return (
            <g key={`${e.id}-${ev.kind}`} className="cursor-pointer" onClick={() => onSelect?.(e)}>
              <title>{`${entryLabel(e)}\n${e.request?.method ?? ''} ${e.request?.url ?? ''}`}</title>
              {selected && <rect x={Math.min(x1, x2) - 6} y={y - 20} width={Math.abs(x2 - x1) + 12} height={28} fill="#fef3c7" rx={4} />}
              <line x1={x1} x2={x2} y1={y} y2={y} stroke="transparent" strokeWidth={14} />
              <line
                x1={x1}
                x2={x2 + (x2 > x1 ? -2 : 2)}
                y1={y}
                y2={y}
                stroke={color}
                strokeWidth={1.6}
                strokeDasharray={ev.kind === 'res' ? '5 4' : e.kind === 'watch' ? '2 3' : undefined}
                markerEnd="url(#seq-arrow)"
              />
              <text x={(x1 + x2) / 2} y={y - 6} textAnchor="middle" fontSize={11} fill={color} fontWeight={ev.kind === 'req' ? 500 : 600}>
                {fit(label, span)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
