import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import { buildRequest, responseJson, send, type BuiltRequest, type Method, type RequestSpec, type Row } from '../lib/http';
import { statusOf } from '../lib/kube';
import type { TraceEntry } from '../lib/trace';
import { toYaml } from '../lib/yaml';
import { JsonView } from './JsonView';
import { RowsEditor } from './RowsEditor';
import { Button, Callout, inputBase, StatusBadge } from './ui';

/** いま画面に出ている ResponseView のエントリ (結果の要約が同じ文言を繰り返さないように) */
const shownResponses = new Map<string, number>();
const shownListeners = new Set<() => void>();
const emitShown = () => shownListeners.forEach((l) => l());

export function useResponseShown(id: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      shownListeners.add(cb);
      return () => shownListeners.delete(cb);
    },
    () => (shownResponses.get(id) ?? 0) > 0,
  );
}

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
  // 長いマニフェストは欄の中でスクロールする (右下のつまみで広げられる)
  const rows = Math.min(Math.max(body.split('\n').length, 3), 14);
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2 text-xs">
        <span className="font-semibold text-slate-600">{t('ボディ', 'Body', '请求体')}</span>
        <code className="text-[11px] text-slate-500">{contentType || '—'}</code>
        {parsed && (parsed.ok ? <span className="text-emerald-700">✓ JSON</span> : <span className="text-rose-700">✗ JSON: {parsed.error}</span>)}
        {parsed?.ok && (
          <button type="button" className="ml-auto text-indigo-600 hover:text-indigo-800" onClick={() => setYaml(!yaml)}>
            {yaml ? t('JSON を編集', 'Edit JSON', '编辑 JSON') : t('YAML で見る (kubectl apply -f の形)', 'View as YAML (as for kubectl apply -f)', '查看 YAML（kubectl apply -f 的格式）')}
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
  // たたんだ項目のどれを開いているか (一度に 1 つ)
  const [panel, setPanel] = useState<'headers' | 'params' | 'raw' | null>(null);
  const toggle = (p: 'headers' | 'params' | 'raw') => setPanel(panel === p ? null : p);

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
  const headerCount = headers.filter((h) => h.enabled !== false).length;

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
    <div className="space-y-2.5">
      <div className="flex items-center gap-2">
        <span className={`rounded px-2 py-1 font-mono text-xs font-bold ${METHOD_STYLE[spec.method]}`}>{spec.method}</span>
        <input className={`${inputBase} min-w-0 flex-1`} value={url} onChange={(e) => setUrl(e.target.value)} />
        <Button onClick={() => void onSend()} disabled={sending || disabled}>
          {sending ? t('送信中…', 'Sending…', '正在发送…') : (sendLabel ?? t('送信', 'Send', '发送'))} ▶
        </Button>
      </div>
      {/* 誰として送るか (Authorization) と形式は、リクエスト行のすぐ下に常に見せる */}
      <div className="-mt-1 pl-1 font-mono text-[11px] break-all text-slate-400">
        {keyHeaders.map((h) => `${h.key}: ${h.value.length > 40 ? h.value.slice(0, 40) + '…' : h.value}`).join(' · ') || t('Authorization なし', 'no Authorization', '无 Authorization 请求头')}
      </div>
      {children}
      {params.length > 0 && (
        <div>
          <div className="mb-1 text-xs font-semibold text-slate-500">{t('クエリパラメータ', 'Query parameters', '查询参数')}</div>
          <RowsEditor rows={params} onChange={setParams} addLabel={t('+ パラメータを追加', '+ Add parameter', '+ 添加参数')} />
        </div>
      )}
      {spec.method !== 'GET' && body !== undefined && <BodyEditor body={body} onChange={setBody} contentType={contentType} />}
      {/* たたんである項目は 1 行に並べ、開いた中身はその下に出す */}
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-xs">
        <Disclosure open={panel === 'headers'} onClick={() => toggle('headers')}>
          {t(`ヘッダー (${headerCount})`, `Headers (${headerCount})`, `请求头（${headerCount}）`)}
        </Disclosure>
        {params.length === 0 && (
          <Disclosure open={panel === 'params'} onClick={() => toggle('params')}>
            {t('クエリパラメータ (なし)', 'Query parameters (none)', '查询参数（无）')}
          </Disclosure>
        )}
        {built && (
          <Disclosure open={panel === 'raw'} onClick={() => toggle('raw')}>
            {t('実際に送る HTTP リクエスト', 'The HTTP request that will be sent', '即将发送的 HTTP 请求')}
          </Disclosure>
        )}
      </div>
      {panel === 'headers' && <RowsEditor rows={headers} onChange={setHeaders} addLabel={t('+ ヘッダーを追加', '+ Add header', '+ 添加请求头')} />}
      {panel === 'params' && params.length === 0 && <RowsEditor rows={params} onChange={setParams} addLabel={t('+ パラメータを追加', '+ Add parameter', '+ 添加参数')} />}
      {panel === 'raw' && built && (
        <pre className="max-h-[420px] overflow-auto rounded-md bg-slate-100 p-3 font-mono text-[11px] break-all whitespace-pre-wrap text-slate-700">{rawHttp(built)}</pre>
      )}
      {error && <Callout kind="danger">{error}</Callout>}
      {entry && <ResponseView entry={entry} />}
    </div>
  );
}

function Disclosure({ open, onClick, children }: { open: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-expanded={open} onClick={onClick} className={`text-left font-semibold ${open ? 'text-slate-800' : 'text-slate-500 hover:text-slate-800'}`}>
      <span aria-hidden className={`mr-1 inline-block transition-transform ${open ? 'rotate-90' : ''}`}>
        ›
      </span>
      {children}
    </button>
  );
}

export function ResponseView({ entry }: { entry: TraceEntry }) {
  const json = responseJson(entry);
  const res = entry.response;
  const status = statusOf(entry);
  const warning = res?.headers.warning;
  useEffect(() => {
    shownResponses.set(entry.id, (shownResponses.get(entry.id) ?? 0) + 1);
    emitShown();
    return () => {
      const n = (shownResponses.get(entry.id) ?? 1) - 1;
      if (n > 0) shownResponses.set(entry.id, n);
      else shownResponses.delete(entry.id);
      emitShown();
    };
  }, [entry.id]);
  return (
    <div className="space-y-2 border-t border-slate-200 pt-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold text-slate-500">{t('レスポンス', 'Response', '响应')}</span>
        <StatusBadge status={res?.status} error={entry.error} />
        <span className="text-slate-500">{res?.statusText}</span>
        {typeof json?.kind === 'string' && <span className="font-mono text-slate-600">kind: {json.kind}</span>}
        {entry.durationMs !== undefined && <span className="text-slate-400">{Math.round(entry.durationMs)} ms</span>}
      </div>
      {entry.error && <Callout kind="danger">{entry.error}</Callout>}
      {status && (
        <div className={`rounded-md px-3 py-2 text-xs ${status.code >= 500 ? 'bg-rose-50 text-rose-950' : 'bg-amber-50 text-amber-950'}`}>
          <div className="font-semibold">
            {status.code} {status.reason ?? ''}
          </div>
          <div className="mt-0.5 font-mono break-all">{status.message}</div>
          {status.causes && status.causes.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {status.causes.map((c, i) => (
                <li key={i}>
                  · <code className="font-mono">{c.reason}</code> {c.field && <code className="font-mono">{c.field}</code>} {c.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {warning && (
        <div className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-950">
          <div className="font-semibold">{t('Warning ヘッダー (成功したが注意がある)', 'Warning header (succeeded, with a caveat)', 'Warning 响应头（请求成功，但带有警告）')}</div>
          <code className="font-mono break-all">{warning}</code>
        </div>
      )}
      {res &&
        (json !== undefined ? (
          status ? (
            // 失敗の Status は上に code・reason・message・causes を出したので、生の JSON はたたむ
            <details className="text-xs">
              <summary className="cursor-pointer font-semibold text-slate-500 hover:text-slate-800">{t('レスポンスボディ (JSON)', 'Response body (JSON)', '响应体（JSON）')}</summary>
              <JsonView value={json} className="mt-1 max-h-[360px] overflow-y-auto" />
            </details>
          ) : (
            <JsonView value={json} className="max-h-[360px] overflow-y-auto" />
          )
        ) : res.body ? (
          <pre className="max-h-[360px] overflow-auto rounded bg-slate-50 p-2 font-mono text-xs whitespace-pre-wrap">{res.body}</pre>
        ) : (
          <div className="text-xs text-slate-500">{t('(ボディなし)', '(no body)', '（无响应体）')}</div>
        ))}
      {res && (
        <details className="text-xs">
          <summary className="cursor-pointer font-semibold text-slate-500 hover:text-slate-800">{t('レスポンスヘッダー', 'Response headers', '响应头')}</summary>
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
