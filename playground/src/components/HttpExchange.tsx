import { useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import { buildRequest, responseJson, send, type BuiltRequest, type Method, type RequestSpec, type Row } from '../lib/http';
import { statusOf } from '../lib/kube';
import type { TraceEntry } from '../lib/trace';
import { toYaml } from '../lib/yaml';
import { JsonView } from './JsonView';
import { RowsEditor } from './RowsEditor';
import { Button, Callout, inputBase, StatusBadge } from './ui';

export const METHOD_STYLE: Record<Method, string> = {
  GET: 'bg-sky-100 text-sky-800',
  POST: 'bg-amber-100 text-amber-800',
  PUT: 'bg-orange-100 text-orange-800',
  PATCH: 'bg-violet-100 text-violet-800',
  DELETE: 'bg-rose-100 text-rose-800',
};

export function rawHttp(b: BuiltRequest): string {
  const u = new URL(b.url);
  const lines = [`${b.method} ${u.pathname}${u.search} HTTP/1.1`, `Host: ${u.host}`, ...Object.entries(b.headers).map(([k, v]) => `${k}: ${v}`)];
  return lines.join('\n') + (b.body !== undefined ? `\n\n${b.body}` : '');
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** ボディの編集欄。JSON なら読めるかどうかと YAML での見た目を出す */
function BodyEditor({ body, onChange, contentType }: { body: string; onChange: (v: string) => void; contentType: string }) {
  const [yaml, setYaml] = useState(false);
  const looksJson = /^\s*[[{]/.test(body);
  const parsed = looksJson ? parseJson(body) : null;
  const rows = Math.min(Math.max(body.split('\n').length, 3), 22);
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2 text-xs">
        <span className="font-semibold text-slate-600">{t('ボディ', 'Body')}</span>
        <code className="text-[11px] text-slate-500">{contentType || '—'}</code>
        {parsed && (parsed.ok ? <span className="text-emerald-700">✓ JSON</span> : <span className="text-rose-700">✗ JSON: {parsed.error}</span>)}
        {parsed?.ok && (
          <button type="button" className="ml-auto text-indigo-600 hover:text-indigo-800" onClick={() => setYaml(!yaml)}>
            {yaml ? t('JSON を編集', 'Edit JSON') : t('YAML で見る (kubectl apply -f の形)', 'View as YAML (as for kubectl apply -f)')}
          </button>
        )}
      </div>
      {yaml && parsed?.ok ? (
        <pre className="max-h-[480px] overflow-auto rounded-md border border-slate-300 bg-slate-50 p-2 font-mono text-[11px] leading-relaxed text-slate-800">{toYaml(parsed.value)}</pre>
      ) : (
        <textarea className={`${inputBase} w-full leading-relaxed`} rows={rows} spellCheck={false} value={body} onChange={(e) => onChange(e.target.value)} />
      )}
    </div>
  );
}

/**
 * 送る前に中身を見て・編集できる HTTP リクエスト。
 * 親が spec を変えると編集内容はリセットされる。
 */
export function HttpExchange({
  spec,
  runId,
  onResponse,
  sendLabel,
  disabled,
  children,
}: {
  spec: RequestSpec;
  runId?: string;
  onResponse?: (entry: TraceEntry, json: Record<string, unknown> | undefined) => void;
  sendLabel?: string;
  disabled?: boolean;
  /** 送信ボタンの下に置く補足 */
  children?: ReactNode;
}) {
  const specKey = JSON.stringify(spec);
  const [base, setBase] = useState(specKey);
  const [url, setUrl] = useState(spec.url);
  const [params, setParams] = useState<Row[]>(spec.params ?? []);
  const [headers, setHeaders] = useState<Row[]>(spec.headers ?? []);
  const [body, setBody] = useState(spec.body);
  const [entry, setEntry] = useState<TraceEntry | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (specKey !== base) {
    setBase(specKey);
    setUrl(spec.url);
    setParams(spec.params ?? []);
    setHeaders(spec.headers ?? []);
    setBody(spec.body);
    setEntry(null);
    setError(null);
  }

  const current: RequestSpec = { ...spec, url, params, headers, body };
  let built: BuiltRequest | null = null;
  try {
    built = buildRequest(current);
  } catch {
    built = null;
  }
  const contentType = headers.find((h) => h.enabled !== false && h.key.toLowerCase() === 'content-type')?.value ?? '';
  const keyHeaders = headers.filter((h) => h.enabled !== false && ['authorization', 'content-type', 'accept'].includes(h.key.toLowerCase()));

  async function onSend() {
    setSending(true);
    setError(null);
    try {
      const e = await send(current, runId);
      setEntry(e);
      onResponse?.(e, responseJson(e));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className={`rounded px-2 py-1 font-mono text-xs font-bold ${METHOD_STYLE[spec.method]}`}>{spec.method}</span>
        <input className={`${inputBase} min-w-0 flex-1`} value={url} onChange={(e) => setUrl(e.target.value)} />
        <Button onClick={() => void onSend()} disabled={sending || disabled}>
          {sending ? t('送信中…', 'Sending…') : (sendLabel ?? t('送信', 'Send'))} ▶
        </Button>
      </div>
      {children}
      {params.length > 0 ? (
        <div>
          <div className="mb-1 text-xs font-semibold text-slate-600">{t('クエリパラメータ', 'Query parameters')}</div>
          <RowsEditor rows={params} onChange={setParams} addLabel={t('+ パラメータを追加', '+ Add parameter')} />
        </div>
      ) : (
        <details className="text-xs">
          <summary className="cursor-pointer font-semibold text-slate-600">{t('クエリパラメータ (なし)', 'Query parameters (none)')}</summary>
          <div className="mt-2">
            <RowsEditor rows={params} onChange={setParams} addLabel={t('+ パラメータを追加', '+ Add parameter')} />
          </div>
        </details>
      )}
      {spec.method !== 'GET' && body !== undefined && <BodyEditor body={body} onChange={setBody} contentType={contentType} />}
      <details className="text-xs">
        <summary className="cursor-pointer font-semibold text-slate-600">
          {t('ヘッダー', 'Headers')} ({headers.filter((h) => h.enabled !== false).length}){' '}
          <span className="font-mono font-normal text-slate-500">
            {keyHeaders.map((h) => `${h.key}: ${h.value.length > 40 ? h.value.slice(0, 40) + '…' : h.value}`).join(' · ') || t('Authorization なし', 'no Authorization')}
          </span>
        </summary>
        <div className="mt-2">
          <RowsEditor rows={headers} onChange={setHeaders} addLabel={t('+ ヘッダーを追加', '+ Add header')} />
        </div>
      </details>
      {built && (
        <details className="text-xs">
          <summary className="cursor-pointer font-semibold text-slate-600">{t('実際に送る HTTP リクエスト', 'The HTTP request that will be sent')}</summary>
          <pre className="mt-2 max-h-[420px] overflow-auto rounded-md bg-slate-100 p-3 font-mono text-[11px] break-all whitespace-pre-wrap text-slate-700">{rawHttp(built)}</pre>
        </details>
      )}
      {error && <Callout kind="danger">{error}</Callout>}
      {entry && <ResponseView entry={entry} />}
    </div>
  );
}

export function ResponseView({ entry }: { entry: TraceEntry }) {
  const json = responseJson(entry);
  const res = entry.response;
  const status = statusOf(entry);
  const warning = res?.headers.warning;
  return (
    <div className="space-y-2 rounded-md border border-slate-200 bg-slate-50 p-3">
      <div className="flex items-center gap-2 text-xs">
        <span className="font-semibold text-slate-600">{t('レスポンス', 'Response')}</span>
        <StatusBadge status={res?.status} error={entry.error} />
        <span className="text-slate-500">{res?.statusText}</span>
        {typeof json?.kind === 'string' && <span className="font-mono text-slate-600">kind: {json.kind}</span>}
        {entry.durationMs !== undefined && <span className="text-slate-400">{Math.round(entry.durationMs)} ms</span>}
      </div>
      {entry.error && <Callout kind="danger">{entry.error}</Callout>}
      {status && (
        <Callout kind="warn" title={`${status.code} ${status.reason ?? ''}`}>
          <div className="font-mono text-xs break-all">{status.message}</div>
          {status.causes && status.causes.length > 0 && (
            <ul className="mt-1 text-xs">
              {status.causes.map((c, i) => (
                <li key={i}>
                  <code>{c.reason}</code> {c.field && <code>{c.field}</code>} {c.message}
                </li>
              ))}
            </ul>
          )}
        </Callout>
      )}
      {warning && (
        <Callout kind="warn" title={t('Warning ヘッダー (成功したが注意がある)', 'Warning header (succeeded, with a caveat)')}>
          <code className="break-all">{warning}</code>
        </Callout>
      )}
      {res &&
        (json !== undefined ? (
          <JsonView value={json} className="max-h-[480px] overflow-y-auto" />
        ) : res.body ? (
          <pre className="max-h-[480px] overflow-auto rounded bg-white p-2 font-mono text-xs whitespace-pre-wrap">{res.body}</pre>
        ) : (
          <div className="text-xs text-slate-500">{t('(ボディなし)', '(no body)')}</div>
        ))}
      {res && (
        <details className="text-xs">
          <summary className="cursor-pointer text-slate-600">{t('レスポンスヘッダー', 'Response headers')}</summary>
          <table className="mt-1 w-full font-mono text-[11px]">
            <tbody>
              {Object.entries(res.headers).map(([k, v]) => (
                <tr key={k} className="border-b border-slate-200 align-top">
                  <td className="py-0.5 pr-2 font-semibold whitespace-nowrap">{k}</td>
                  <td className="py-0.5 break-all">{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}
