import type { ReactNode } from 'react';
import { t } from '../lib/i18n';
import { statusOf } from '../lib/kube';
import type { TraceEntry } from '../lib/trace';
import { Badge, Card } from './ui';

/**
 * 送った結果の要約: ステータス、kube-apiserver の Status (reason / message)、予想どおりだったか。
 * expectOk は 2xx を予想したかどうか。children に「次に試すこと」などを置く
 */
export function ResultSummary({ entry, expectOk, children }: { entry: TraceEntry; expectOk: boolean; children?: ReactNode }) {
  const status = entry.response?.status ?? 0;
  const ok = status >= 200 && status < 300;
  const st = statusOf(entry);
  const asExpected = ok === expectOk;
  return (
    <Card className={asExpected ? 'border-emerald-300' : 'border-amber-300'}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-semibold">{t('結果', 'Result')}:</span>
        {entry.error ? (
          <Badge color="red">{t('通信エラー', 'Network error')}</Badge>
        ) : (
          <Badge color={ok ? 'green' : 'amber'}>
            {status} {entry.response?.statusText}
          </Badge>
        )}
        {st?.reason && <code className="text-xs">{st.reason}</code>}
        <span className={asExpected ? 'text-emerald-700' : 'text-amber-700'}>{asExpected ? t('✅ 予想どおり', '✅ as expected') : t('⚠️ 予想と違う', '⚠️ not what was expected')}</span>
      </div>
      {(st?.message ?? entry.error) && <div className="mt-1 font-mono text-xs break-all text-slate-700">{st?.message ?? entry.error}</div>}
      {children && <div className="mt-2 text-xs text-slate-600">{children}</div>}
    </Card>
  );
}
