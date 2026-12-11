import type { ReactNode } from 'react';
import { t } from '../lib/i18n';
import { statusOf } from '../lib/kube';
import type { TraceEntry } from '../lib/trace';
import { useResponseShown } from './HttpExchange';
import { Badge } from './ui';

/**
 * 送った結果の要約: ステータス、kube-apiserver の Status (reason / message)、予想どおりだったか。
 * expectOk は 2xx を予想したかどうか。children に「次に試すこと」などを置く
 */
export function ResultSummary({ entry, expectOk, children }: { entry: TraceEntry; expectOk: boolean; children?: ReactNode }) {
  const status = entry.response?.status ?? 0;
  const ok = status >= 200 && status < 300;
  const st = statusOf(entry);
  const asExpected = ok === expectOk;
  // すぐ上のレスポンス表示に同じ message が出ているときは繰り返さない
  const shown = useResponseShown(entry.id);
  return (
    <div className={`rounded-r-md border-l-[3px] bg-white px-3.5 py-2.5 ring-1 ring-slate-200 ${asExpected ? 'border-emerald-500' : 'border-amber-500'}`}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-xs font-semibold text-slate-500">{t('結果', 'Result', '结果')}</span>
        {entry.error ? (
          <Badge color="red">{t('通信エラー', 'Network error', '网络错误')}</Badge>
        ) : (
          <Badge color={ok ? 'green' : 'amber'}>
            {status} {entry.response?.statusText}
          </Badge>
        )}
        {st?.reason && <code className="font-mono text-xs text-slate-600">{st.reason}</code>}
        <span className={`ml-auto text-xs font-semibold ${asExpected ? 'text-emerald-700' : 'text-amber-700'}`}>
          {asExpected ? t('✓ 予想どおり', '✓ as expected', '✓ 符合预期') : t('! 予想と違う', '! not what was expected', '! 与预期不符')}
        </span>
      </div>
      {!shown && (st?.message ?? entry.error) && <div className="mt-1 font-mono text-xs break-all text-slate-700">{st?.message ?? entry.error}</div>}
      {children && <div className="prose-kc mt-2 text-xs leading-relaxed text-slate-600">{children}</div>}
    </div>
  );
}
