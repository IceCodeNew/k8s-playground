import { useEffect, useSyncExternalStore } from 'react';
import { t } from '../lib/i18n';
import { JwtView } from './JwtView';

let current: string | null = null;
const listeners = new Set<() => void>();

function set(raw: string | null) {
  current = raw;
  listeners.forEach((l) => l());
}

/** どこからでも JWT の中身をモーダルで開く */
export function openJwt(raw: string) {
  set(raw.trim());
}

export function JwtModal() {
  const raw = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
  useEffect(() => {
    if (!raw) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && set(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [raw]);
  if (!raw) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-6" onClick={() => set(null)}>
      <div className="w-full max-w-4xl rounded-lg bg-white shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h2 className="font-semibold text-slate-900">{t('JWT の中身', 'Inside the JWT', 'JWT 内容')}</h2>
          <button type="button" onClick={() => set(null)} className="rounded px-2 py-1 text-slate-500 hover:bg-slate-100">
            {t('閉じる (Esc)', 'Close (Esc)', '关闭（Esc）')}
          </button>
        </div>
        <div className="p-4">
          <JwtView raw={raw} />
        </div>
      </div>
    </div>
  );
}
