import { useEffect, useState, type ReactNode } from 'react';
import { t, tr, type Text } from '../lib/i18n';
import { Link } from '../lib/router';
import { RichText } from './RichText';

export function Page({ title, lead, children }: { title: string; lead?: ReactNode; children: ReactNode }) {
  return (
    <div className="mx-auto max-w-4xl space-y-8 px-6 py-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">{title}</h1>
        {lead && <div className="prose-kc max-w-3xl text-[15px] leading-relaxed text-slate-600">{lead}</div>}
      </header>
      {children}
    </div>
  );
}

export function Section({ title, children, aside }: { title: ReactNode; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-slate-900">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-lg border border-slate-200 bg-white p-4 ${className}`}>{children}</div>;
}

export function Step({ n, title, done, children, aside }: { n: number | string; title: ReactNode; done?: boolean; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="rounded-xl border border-slate-200 bg-white">
      <header className="flex items-center gap-3 px-5 pt-4">
        <span
          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${done ? 'bg-emerald-500 text-white' : 'bg-indigo-600 text-white'}`}
        >
          {done ? '✓' : n}
        </span>
        <h3 className="flex-1 text-base font-semibold text-slate-900">{title}</h3>
        {aside}
      </header>
      <div className="space-y-4 px-5 pt-3 pb-5">{children}</div>
    </section>
  );
}

/** 枠で囲まず、左の線の色で種類を分ける */
const CALLOUT_STYLE = {
  info: 'border-sky-300 bg-sky-50/70',
  tip: 'border-emerald-300 bg-emerald-50/70',
  warn: 'border-amber-400 bg-amber-50',
  danger: 'border-rose-400 bg-rose-50',
  /** kubectl やクラスタ側で確かめるところ */
  k8s: 'border-indigo-300 bg-indigo-50/60',
} as const;

export function Callout({ kind = 'info', title, children }: { kind?: keyof typeof CALLOUT_STYLE; title?: ReactNode; children: ReactNode }) {
  return (
    <div className={`prose-kc rounded-r-md border-l-[3px] px-4 py-2.5 text-sm leading-relaxed text-slate-700 ${CALLOUT_STYLE[kind]}`}>
      {title && <div className="mb-1 text-[13px] font-semibold text-slate-900">{title}</div>}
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
  if (error || !status) return <Badge color="red">{error ? t('通信エラー', 'Network error', '网络错误') : '—'}</Badge>;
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
      {copied ? t('コピーしました', 'Copied', '已复制') : (label ?? t('コピー', 'Copy', '复制'))}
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

/**
 * 実験の「予想」。文字列なら RichText で並べ直す (先頭のステータスをバッジに、文ごとに箇条書き、"…" を等幅に)。
 * JSX を渡したときはそのまま出す
 */
export function Expectation({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <div className={`rounded-r-md border-l-[3px] bg-slate-50 px-3.5 py-2.5 text-[13px] leading-relaxed text-slate-700 ${ok ? 'border-emerald-500' : 'border-rose-500'}`}>
      <div className="mb-1 flex items-baseline gap-2 text-xs font-semibold">
        <span className="text-slate-500">{t('予想', 'Expected', '预期结果')}</span>
        <span className={ok ? 'text-emerald-700' : 'text-rose-700'}>{ok ? t('✓ 成功する', '✓ succeeds', '✓ 成功') : t('✕ 拒否される', '✕ rejected', '✕ 被拒绝')}</span>
      </div>
      {typeof children === 'string' ? <RichText text={children} /> : <div className="prose-kc">{children}</div>}
    </div>
  );
}

/**
 * 実験の選択。成功する例と失敗する例を 2 段に分けて並べる (行の見出しが ✓ / ✕ を表すので、ボタンには付けない)
 */
export function PresetPicker({
  presets,
  value,
  onChange,
}: {
  presets: ReadonlyArray<{ id: string; ok: boolean; title: Text | string }>;
  value: string;
  onChange: (id: string) => void;
}) {
  const groups = [
    { ok: true, items: presets.filter((p) => p.ok) },
    { ok: false, items: presets.filter((p) => !p.ok) },
  ].filter((g) => g.items.length > 0);
  return (
    <div className="space-y-1.5">
      {groups.map((g) => (
        <div key={String(g.ok)} className="flex items-start gap-3">
          <span className={`w-20 shrink-0 pt-1 text-xs font-semibold ${g.ok ? 'text-emerald-700' : 'text-rose-700'}`}>{g.ok ? t('✓ 成功する', '✓ Succeeds', '✓ 成功') : t('✕ 失敗する', '✕ Fails', '✕ 失败')}</span>
          <div className="flex flex-wrap gap-1.5">
            {g.items.map((p) => (
              <button
                key={p.id}
                type="button"
                aria-pressed={p.id === value}
                onClick={() => onChange(p.id)}
                className={`rounded-full border px-3 py-1 text-xs transition-colors ${
                  p.id === value ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-slate-300 bg-white text-slate-700 hover:border-indigo-400 hover:text-indigo-700'
                }`}
              >
                {typeof p.title === 'string' ? p.title : tr(p.title)}
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** 箇条書き (説明文の外で使う。説明文の中なら prose-kc の ul でよい) */
export function Points({ items, className = '' }: { items: ReactNode[]; className?: string }) {
  return (
    <ul className={`kc-points prose-kc space-y-1.5 text-sm leading-relaxed text-slate-700 ${className}`}>
      {items.map((x, i) => (
        <li key={i} className="flex gap-2">
          <span aria-hidden className="mt-[0.6em] h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-300" />
          <span className="min-w-0">{x}</span>
        </li>
      ))}
    </ul>
  );
}

/** 補足 (クリックで開く)。本筋ではない詳しい話をたたんでおく */
export function More({ summary, children }: { summary?: ReactNode; children: ReactNode }) {
  return (
    <details className="text-sm">
      <summary className="text-[13px] font-medium text-indigo-700 hover:text-indigo-900">{summary ?? t('詳しく', 'More detail', '详情')}</summary>
      <div className="prose-kc mt-2 border-l-2 border-slate-200 pl-3 leading-relaxed text-slate-700">{children}</div>
    </details>
  );
}

/**
 * 用語やフィールドの一覧 (左に名前、右に説明)。列の多い表が狭い幅で潰れるところに使う。
 * meta は説明の下に小さく出す (書き手・既定値・GET した値など)
 */
/** 長いフィールド名 (spec.terminationGracePeriodSeconds など) は . と / のあとで折り返す */
function breakable(term: ReactNode): ReactNode {
  if (typeof term !== 'string') return term;
  return term.split(/(?<=[./])/).map((part, i) => (
    <span key={i}>
      {part}
      <wbr />
    </span>
  ));
}

export function FieldList({ rows }: { rows: Array<{ term: ReactNode; desc: ReactNode; meta?: ReactNode }> }) {
  return (
    <dl className="prose-kc @container divide-y divide-slate-100 text-sm">
      {rows.map((r, i) => (
        <div key={i} className="grid grid-cols-1 gap-x-4 gap-y-0.5 py-2 first:pt-0 last:pb-0 @md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
          <dt className="font-mono text-[12.5px] break-words text-slate-900">{breakable(r.term)}</dt>
          <dd className="min-w-0 text-slate-700">
            <div>{r.desc}</div>
            {r.meta && <div className="mt-0.5 text-xs text-slate-500">{r.meta}</div>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** 本文の下に添える小さな補足 (kubectl での同じ操作、実測の注記など) */
export function Note({ children }: { children: ReactNode }) {
  return <div className="prose-kc text-[13px] leading-relaxed text-slate-500">{children}</div>;
}

/** ページ末尾の「関連ページ」。囲まずにリンクと一言だけを並べる */
export function Related({ links }: { links: Array<{ to: string; label: ReactNode; why?: ReactNode }> }) {
  return (
    <nav className="border-t border-slate-200 pt-4">
      <div className="mb-2 text-xs font-semibold tracking-wide text-slate-500">{t('関連ページ', 'Related pages', '相关页面')}</div>
      <ul className="space-y-1.5 text-sm">
        {links.map((l) => (
          <li key={l.to} className="flex flex-wrap items-baseline gap-x-2">
            <Link to={l.to} className="font-medium text-indigo-700 hover:text-indigo-900">
              {l.label} →
            </Link>
            {l.why && <span className="prose-kc text-slate-600">{l.why}</span>}
          </li>
        ))}
      </ul>
    </nav>
  );
}
