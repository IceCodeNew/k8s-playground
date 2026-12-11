import { Fragment, useState } from 'react';
import { t } from '../lib/i18n';
import { looksLikeJwt } from '../lib/jwt';
import { openJwt } from './JwtModal';

export function JsonView({ value, className = '' }: { value: unknown; className?: string }) {
  return (
    <pre className={`overflow-x-auto rounded-md bg-slate-900 p-3 font-mono text-xs leading-relaxed text-slate-100 ${className}`}>
      <JsonNode v={value} depth={0} />
    </pre>
  );
}

function JsonNode({ v, depth }: { v: unknown; depth: number }) {
  const pad = '  '.repeat(depth + 1);
  const close = '  '.repeat(depth);
  if (v === null || v === undefined) return <span className="text-slate-400">{String(v)}</span>;
  if (typeof v === 'string') return <JsonString s={v} />;
  if (typeof v === 'number') return <span className="text-amber-300">{v}</span>;
  if (typeof v === 'boolean') return <span className="text-violet-300">{String(v)}</span>;
  if (Array.isArray(v)) {
    if (v.length === 0) return <>[]</>;
    const scalar = v.every((x) => x === null || typeof x !== 'object');
    if (scalar && JSON.stringify(v).length < 80) {
      return (
        <>
          [
          {v.map((x, i) => (
            <Fragment key={i}>
              <JsonNode v={x} depth={depth} />
              {i < v.length - 1 ? ', ' : ''}
            </Fragment>
          ))}
          ]
        </>
      );
    }
    return (
      <>
        {'[\n'}
        {v.map((x, i) => (
          <Fragment key={i}>
            {pad}
            <JsonNode v={x} depth={depth + 1} />
            {i < v.length - 1 ? ',' : ''}
            {'\n'}
          </Fragment>
        ))}
        {close}]
      </>
    );
  }
  if (typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length === 0) return <>{'{}'}</>;
    return (
      <>
        {'{\n'}
        {entries.map(([k, x], i) => (
          <Fragment key={k}>
            {pad}
            <span className="text-sky-300">"{k}"</span>: <JsonNode v={x} depth={depth + 1} />
            {i < entries.length - 1 ? ',' : ''}
            {'\n'}
          </Fragment>
        ))}
        {close}
        {'}'}
      </>
    );
  }
  return <>{String(v)}</>;
}

function JsonString({ s }: { s: string }) {
  const [expanded, setExpanded] = useState(false);
  if (looksLikeJwt(s)) {
    return (
      <span className="text-emerald-300">
        "
        <button type="button" className="underline decoration-dotted hover:text-emerald-100" title={t('クリックで JWT をデコード', 'Click to decode the JWT', '点击解码 JWT')} onClick={() => openJwt(s)}>
          {s.slice(0, 24)}…{s.slice(-12)}
        </button>
        "{' '}
        <button type="button" onClick={() => openJwt(s)} className="rounded bg-emerald-700 px-1 text-[10px] text-white hover:bg-emerald-600">
          {t('JWT をデコード', 'Decode JWT', '解码 JWT')}
        </button>
      </span>
    );
  }
  if (s.length > 160 && !expanded) {
    const hiddenLength = s.length - 120;
    return (
      <span className="text-emerald-300">
        "{s.slice(0, 120)}
        <button type="button" onClick={() => setExpanded(true)} className="text-slate-400 hover:text-slate-200">
          {t(`…(+${hiddenLength}文字)`, `…(+${hiddenLength} chars)`, `…（+${hiddenLength} 个字符）`)}
        </button>
        "
      </span>
    );
  }
  return <span className="text-emerald-300">"{s}"</span>;
}
