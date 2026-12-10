import { useEffect, useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';

export function Page({ title, lead, children }: { title: string; lead?: ReactNode; children: ReactNode }) {
  return (
    <div className="mx-auto max-w-5xl space-y-6 px-6 py-8">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold text-slate-900">{title}</h1>
        {lead && <div className="prose-kc text-sm leading-relaxed text-slate-600">{lead}</div>}
      </header>
      {children}
    </div>
  );
}

export function Section({ title, children, aside }: { title: ReactNode; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-lg border border-slate-200 bg-white p-4 shadow-sm ${className}`}>{children}</div>;
}

export function Step({ n, title, done, children, aside }: { n: number | string; title: ReactNode; done?: boolean; children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white shadow-sm">
      <div className="flex items-center gap-3 border-b border-slate-100 px-4 py-3">
        <span
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-bold ${
            done ? 'bg-emerald-500 text-white' : 'bg-indigo-600 text-white'
          }`}
        >
          {done ? '✓' : n}
        </span>
        <h3 className="flex-1 font-semibold text-slate-900">{title}</h3>
        {aside}
      </div>
      <div className="space-y-3 p-4">{children}</div>
    </div>
  );
}

const CALLOUT_STYLE = {
  info: 'border-sky-200 bg-sky-50 text-sky-900',
  tip: 'border-emerald-200 bg-emerald-50 text-emerald-900',
  warn: 'border-amber-200 bg-amber-50 text-amber-900',
  danger: 'border-rose-200 bg-rose-50 text-rose-900',
  /** kubectl やクラスタ側で確かめるところ */
  k8s: 'border-indigo-200 bg-indigo-50 text-indigo-900',
} as const;

const CALLOUT_ICON = { info: 'ℹ️', tip: '💡', warn: '⚠️', danger: '⛔', k8s: '☸️' } as const;

export function Callout({ kind = 'info', title, children }: { kind?: keyof typeof CALLOUT_STYLE; title?: ReactNode; children: ReactNode }) {
  return (
    <div className={`prose-kc rounded-lg border px-4 py-3 text-sm leading-relaxed ${CALLOUT_STYLE[kind]}`}>
      {title && (
        <div className="mb-1 font-semibold">
          {CALLOUT_ICON[kind]} {title}
        </div>
      )}
      {children}
    </div>
  );
}

const BADGE_STYLE = {
  slate: 'bg-slate-100 text-slate-700',
  indigo: 'bg-indigo-100 text-indigo-700',
  green: 'bg-emerald-100 text-emerald-700',
  amber: 'bg-amber-100 text-amber-800',
  red: 'bg-rose-100 text-rose-700',
  sky: 'bg-sky-100 text-sky-700',
  violet: 'bg-violet-100 text-violet-700',
} as const;

export type BadgeColor = keyof typeof BADGE_STYLE;

export function Badge({ children, color = 'slate', title }: { children: ReactNode; color?: BadgeColor; title?: string }) {
  return (
    <span title={title} className={`inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap ${BADGE_STYLE[color]}`}>
      {children}
    </span>
  );
}

export function StatusBadge({ status, error }: { status?: number; error?: string }) {
  if (error || !status) return <Badge color="red">{error ? t('通信エラー', 'Network error') : '—'}</Badge>;
  const color: BadgeColor = status < 300 ? 'green' : status < 400 ? 'sky' : status < 500 ? 'amber' : 'red';
  return <Badge color={color}>{status}</Badge>;
}

const BUTTON_STYLE = {
  primary: 'bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-indigo-300',
  secondary: 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:text-slate-400',
  danger: 'bg-rose-600 text-white hover:bg-rose-700 disabled:bg-rose-300',
  ghost: 'text-slate-600 hover:bg-slate-100 disabled:text-slate-300',
} as const;

export function Button({
  children,
  onClick,
  variant = 'primary',
  disabled,
  small,
  title,
  type = 'button',
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: keyof typeof BUTTON_STYLE;
  disabled?: boolean;
  small?: boolean;
  title?: string;
  type?: 'button' | 'submit';
}) {
  return (
    <button
      type={type}
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed ${
        small ? 'px-2 py-1 text-xs' : 'px-3 py-1.5 text-sm'
      } ${BUTTON_STYLE[variant]}`}
    >
      {children}
    </button>
  );
}

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="shrink-0 rounded px-1.5 py-0.5 text-xs whitespace-nowrap text-slate-500 hover:bg-slate-100 hover:text-slate-800"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? t('コピーしました', 'Copied') : (label ?? t('コピー', 'Copy'))}
    </button>
  );
}

export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-indigo-600 underline underline-offset-2 hover:text-indigo-800">
      {children}
      <span className="ml-0.5 text-xs">↗</span>
    </a>
  );
}

/** 一定間隔で現在時刻を返す (有効期限のカウントダウン用) */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function Field({ label, children, hint }: { label: ReactNode; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-semibold text-slate-600">{label}</span>
      {children}
      {hint && <span className="block text-xs text-slate-500">{hint}</span>}
    </label>
  );
}

/** 幅を指定しない入力欄の見た目。横並びで幅を決めるときに使う */
export const inputBase =
  'rounded-md border border-slate-300 bg-white px-2 py-1.5 font-mono text-xs text-slate-800 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 focus:outline-none';

export const inputClass = `w-full ${inputBase}`;

export function Select({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: Array<{ value: string; label: string }> }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={`${inputClass} font-sans text-sm`}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** チップ型の複数選択 (scope / audience) */
export function Chips({
  options,
  selected,
  onToggle,
  locked = [],
}: {
  options: Array<{ value: string; title?: string }>;
  selected: string[];
  onToggle: (v: string) => void;
  locked?: string[];
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const isLocked = locked.includes(o.value);
        const on = isLocked || selected.includes(o.value);
        return (
          <button
            key={o.value}
            type="button"
            title={o.title}
            disabled={isLocked}
            onClick={() => onToggle(o.value)}
            className={`rounded-full border px-2.5 py-0.5 font-mono text-xs transition-colors ${
              on ? 'border-indigo-500 bg-indigo-600 text-white' : 'border-slate-300 bg-white text-slate-700 hover:border-indigo-400'
            } ${isLocked ? 'opacity-60' : ''}`}
          >
            {o.value}
          </button>
        );
      })}
    </div>
  );
}

/** 実験の「予想」と結果 */
export function Expectation({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <div className={`rounded-md border px-3 py-2 text-xs ${ok ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-rose-200 bg-rose-50 text-rose-900'}`}>
      <span className="font-semibold">
        {t('予想', 'Expected')}: {ok ? t('✅ 成功する', '✅ succeeds') : t('❌ 拒否される', '❌ rejected')}
      </span>{' '}
      — {children}
    </div>
  );
}
