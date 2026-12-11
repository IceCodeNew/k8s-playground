import type { Row } from '../lib/http';
import { t } from '../lib/i18n';
import { looksLikeJwt } from '../lib/jwt';
import { openJwt } from './JwtModal';
import { inputBase } from './ui';

/** パラメータやヘッダーを 1 行ずつ編集する表。チェックを外した行は送らない */
export function RowsEditor({ rows, onChange, addLabel }: { rows: Row[]; onChange: (rows: Row[]) => void; addLabel?: string }) {
  const update = (i: number, patch: Partial<Row>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="space-y-1.5">
      {rows.map((r, i) => {
        const long = r.value.length > 70;
        return (
          <div key={i} className={r.enabled === false ? 'opacity-50' : ''}>
            <div className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-2"
                checked={r.enabled !== false}
                onChange={(e) => update(i, { enabled: e.target.checked })}
                title={t('チェックを外すと送らない', 'Uncheck to leave this out', '取消勾选后将不发送此项')}
              />
              <input className={`${inputBase} w-52 shrink-0 font-semibold`} value={r.key} onChange={(e) => update(i, { key: e.target.value })} />
              {long ? (
                <textarea className={`${inputBase} min-h-[3.2rem] min-w-0 flex-1 break-all`} rows={2} value={r.value} onChange={(e) => update(i, { value: e.target.value })} />
              ) : (
                <input className={`${inputBase} min-w-0 flex-1`} value={r.value} onChange={(e) => update(i, { value: e.target.value })} />
              )}
              {looksLikeJwt(r.value) && (
                <button type="button" onClick={() => openJwt(r.value)} className="mt-1 rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] text-white hover:bg-emerald-500">
                  JWT
                </button>
              )}
              <button
                type="button"
                className="mt-1 rounded px-1.5 text-slate-400 hover:bg-slate-100 hover:text-rose-600"
                title={t('行を削除', 'Remove row', '删除此行')}
                onClick={() => onChange(rows.filter((_, j) => j !== i))}
              >
                ×
              </button>
            </div>
            {r.hint && <div className="mt-0.5 ml-6 text-[11px] text-slate-500">{r.hint}</div>}
          </div>
        );
      })}
      <button type="button" className="ml-6 text-xs text-indigo-600 hover:text-indigo-800" onClick={() => onChange([...rows, { key: '', value: '' }])}>
        {addLabel ?? t('+ 追加', '+ Add', '+ 添加')}
      </button>
    </div>
  );
}
