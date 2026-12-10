import { langHeader } from './i18n';
import type { TraceEntry } from './trace';

/** 編集できるパラメータ / ヘッダーの 1 行 */
export type Row = {
  key: string;
  value: string;
  /** false なら送らない (チェックボックスで切り替え) */
  enabled?: boolean;
  /** 行の下に出す説明 */
  hint?: string;
};

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type RequestSpec = {
  /** シーケンス図のレーン: 誰が送るか */
  from: string;
  /** 送り先のレーン。省略時は URL から推定 (kube-apiserver / nodeport) */
  to?: string;
  /** トレースに出す名前 */
  label: string;
  method: Method;
  url: string;
  headers?: Row[];
  /** クエリパラメータ。どのメソッドでも URL に付く (labelSelector / fieldManager / dryRun / propagationPolicy …) */
  params?: Row[];
  /** リクエストボディ (JSON / YAML をそのまま送る)。GET では送らない */
  body?: string;
};

export type BuiltRequest = { method: string; url: string; headers: Record<string, string>; body?: string };

const active = (rows: Row[] | undefined) => (rows ?? []).filter((r) => r.enabled !== false && r.key);

export function buildRequest(spec: RequestSpec): BuiltRequest {
  const headers = Object.fromEntries(active(spec.headers).map((r) => [r.key, r.value]));
  const query = new URLSearchParams(active(spec.params).map((r) => [r.key, r.value])).toString();
  const url = query ? `${spec.url}${spec.url.includes('?') ? '&' : '?'}${query}` : spec.url;
  return { method: spec.method, url, headers, ...(spec.method !== 'GET' && spec.body !== undefined ? { body: spec.body } : {}) };
}

/** playground サーバー経由で kube-apiserver / NodePort に送る。結果はトレースにも残る */
export async function send(spec: RequestSpec, runId?: string): Promise<TraceEntry> {
  const built = buildRequest(spec);
  const res = await fetch('/api/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...langHeader() },
    body: JSON.stringify({ ...built, from: spec.from, to: spec.to, label: spec.label, runId }),
  });
  const json = (await res.json()) as TraceEntry & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

export type StreamResult = { status: number; traceId: string | null };

/**
 * watch=1 や log?follow=true のような終わらないリクエストを playground サーバー経由で送り、受け取った行を 1 行ずつ渡す。
 * signal で止める (止めるとサーバーも kube-apiserver との接続を切る)。トレースには「受信中」のエントリが残る
 */
export async function stream(spec: RequestSpec, onLine: (line: string) => void, signal: AbortSignal, runId?: string): Promise<StreamResult> {
  const built = buildRequest(spec);
  const res = await fetch('/api/stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...langHeader() },
    body: JSON.stringify({ ...built, from: spec.from, to: spec.to, label: spec.label, runId }),
    signal,
  });
  if (!res.ok || !res.body) {
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(json.error ?? `HTTP ${res.status}`);
  }
  const result: StreamResult = { status: Number(res.headers.get('x-upstream-status') ?? 0), traceId: res.headers.get('x-trace-id') };
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line) onLine(line);
      }
    }
  } catch (err) {
    if (!signal.aborted) throw err;
  }
  if (buf) onLine(buf);
  return result;
}

/** レスポンスボディを JSON として読む (JSON でなければ undefined) */
export function responseJson<T = Record<string, unknown>>(entry: TraceEntry | null | undefined): T | undefined {
  const body = entry?.response?.body;
  if (!body) return undefined;
  try {
    return JSON.parse(body) as T;
  } catch {
    return undefined;
  }
}
