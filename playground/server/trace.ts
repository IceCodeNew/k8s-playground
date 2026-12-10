import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { toInternalUrl, toPublicUrl } from './config.ts';
import type { Bilingual } from './i18n.ts';
import { rawRequest, streamLines, withDefaults } from './kube.ts';

export type TraceRequest = {
  method: string;
  /** ブラウザから見た URL (127.0.0.1:6443 / 127.0.0.1:30080) */
  url: string;
  /** サーバーが実際に接続した URL (compose 内部名)。url と同じなら省略 */
  actualUrl?: string;
  headers: Record<string, string>;
  body?: string;
};

export type TraceResponse = {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
};

export type TraceEntry = {
  id: string;
  /** 開始時刻 (epoch ms、ミリ秒未満まで) */
  ts: number;
  runId?: string;
  from: string;
  to: string;
  /** http: playground が送った HTTP / watch: クラスタ内のコンポーネントが API に書いたこと (Event オブジェクトや watch で見えた変化) / note: 補足 */
  kind: 'http' | 'redirect' | 'incoming' | 'note' | 'watch';
  label: string;
  /** サーバーが作ったラベルの両言語 (画面側はこちらを優先して今の言語で表示する) */
  labelI18n?: Bilingual;
  request?: TraceRequest;
  response?: TraceResponse;
  durationMs?: number;
  error?: string;
  /** watch: 元になったオブジェクト (Event など) */
  object?: unknown;
  /** 終わらないレスポンス (watch / log?follow) を受信中 */
  streaming?: boolean;
};

export type NewTraceEntry = Omit<TraceEntry, 'id' | 'ts'> & { ts?: number };

const MAX_ENTRIES = 500;
const MAX_BODY = 256 * 1024;
const entries: TraceEntry[] = [];
const subscribers = new Set<ServerResponse>();

function broadcast(event: string, data: unknown) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of subscribers) res.write(frame);
}

export const truncate = (text: string) => (text.length > MAX_BODY ? text.slice(0, MAX_BODY) + '\n…(truncated)' : text);

export function addEntry(input: NewTraceEntry): TraceEntry {
  const entry: TraceEntry = { ...input, id: randomUUID(), ts: input.ts ?? performance.timeOrigin + performance.now() };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
  broadcast('entry', entry);
  return entry;
}

/** 受信中のストリームなど、記録済みのエントリを書き換える (UI は id で上書きする) */
export function updateEntry(id: string, patch: Partial<TraceEntry>): TraceEntry | undefined {
  const entry = entries.find((e) => e.id === id);
  if (!entry) return undefined;
  Object.assign(entry, patch);
  broadcast('entry', entry);
  return entry;
}

export function listEntries(): TraceEntry[] {
  return entries;
}

export function clearEntries() {
  entries.length = 0;
  broadcast('clear', {});
}

export function subscribe(res: ServerResponse) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
  res.write(': connected\n\n');
  subscribers.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  res.on('close', () => {
    clearInterval(ping);
    subscribers.delete(res);
  });
}

// 「いまの操作」: UI が runId 付きで送ってから 20 秒間に起きたクラスタ内の変化 (watch エントリ) を同じ runId にまとめ、シーケンス図に載せる
const RUN_WINDOW_MS = 20000;
let activeRun: { id: string; until: number } | null = null;

export function markRun(runId: string | undefined) {
  if (runId) activeRun = { id: runId, until: Date.now() + RUN_WINDOW_MS };
}

export function currentRun(): string | undefined {
  return activeRun && activeRun.until > Date.now() ? activeRun.id : undefined;
}

export type TracedFetchInput = {
  from: string;
  to: string;
  label: string;
  labelI18n?: Bilingual;
  runId?: string;
  method: string;
  /** 表示用 URL (https://127.0.0.1:6443/...) か内部 URL。どちらでもよい */
  url: string;
  headers?: Record<string, string>;
  body?: string;
};

export type TracedResult = { entry: TraceEntry; status: number; text: string; json: unknown };

/**
 * kube-apiserver や NodePort への HTTP 呼び出しを実行し、リクエスト/レスポンスをトレースに記録する。
 * 送り先は compose 内部の URL に読み替えるが、記録はブラウザから見える URL で残す。
 */
export async function tracedFetch(input: TracedFetchInput): Promise<TracedResult> {
  const publicUrl = toPublicUrl(input.url);
  const actualUrl = toInternalUrl(publicUrl) ?? input.url;
  const headers = withDefaults(input.headers);
  const hasBody = input.method !== 'GET' && input.method !== 'HEAD' && input.body !== undefined;
  const request: TraceRequest = {
    method: input.method,
    url: publicUrl,
    ...(actualUrl !== publicUrl ? { actualUrl } : {}),
    headers,
    ...(hasBody ? { body: input.body } : {}),
  };
  markRun(input.runId);
  // シーケンス図で「レスポンス → 次のリクエスト」の順序を正しく並べるため、開始時刻と所要時間はミリ秒未満まで持つ
  const t0 = performance.now();
  const started = performance.timeOrigin + t0;
  try {
    const res = await rawRequest({ method: input.method, url: actualUrl, headers, body: hasBody ? input.body : undefined });
    const response: TraceResponse = { status: res.status, statusText: res.statusText, headers: res.headers, body: truncate(res.text) };
    const entry = addEntry({
      ts: started,
      runId: input.runId,
      from: input.from,
      to: input.to,
      kind: 'http',
      label: input.label,
      labelI18n: input.labelI18n,
      request,
      response,
      durationMs: performance.now() - t0,
    });
    let json: unknown = undefined;
    if (res.text) {
      try {
        json = JSON.parse(res.text);
      } catch {
        json = undefined;
      }
    }
    return { entry, status: res.status, text: res.text, json };
  } catch (err) {
    const message = err instanceof Error ? `${err.message}${err.cause ? ` (${String(err.cause)})` : ''}` : String(err);
    const entry = addEntry({
      ts: started,
      runId: input.runId,
      from: input.from,
      to: input.to,
      kind: 'http',
      label: input.label,
      labelI18n: input.labelI18n,
      request,
      durationMs: performance.now() - t0,
      error: message,
    });
    return { entry, status: 0, text: '', json: undefined };
  }
}

export type TracedStream = { entry: TraceEntry; status: number; close: () => void; done: Promise<void> };

/** watch の 1 行はオブジェクト全体 (数 KB) なので、トレースには最新 30 行だけ残す (画面側はストリームを直接受け取る) */
const STREAM_KEEP_LINES = 30;

/**
 * watch や log?follow=true のような終わらないレスポンスを 1 行ずつ受け取りながら、トレースのエントリを「受信中」で残す。
 * 受け取った行は最新 30 行までをレスポンスボディとして 1 秒ごとに書き換え、終わったら streaming: false にする。
 */
export async function tracedStream(input: TracedFetchInput, onLine: (line: string) => void): Promise<TracedStream> {
  const publicUrl = toPublicUrl(input.url);
  const actualUrl = toInternalUrl(publicUrl) ?? input.url;
  const headers = withDefaults(input.headers);
  const request: TraceRequest = { method: input.method, url: publicUrl, ...(actualUrl !== publicUrl ? { actualUrl } : {}), headers };
  markRun(input.runId);
  const t0 = performance.now();
  const started = performance.timeOrigin + t0;
  const lines: string[] = [];
  let entry: TraceEntry | undefined;
  let dirty = false;
  const flush = () => {
    if (!entry || !dirty) return;
    dirty = false;
    updateEntry(entry.id, { response: { ...entry.response!, body: truncate(lines.join('\n')) } });
  };
  const timer = setInterval(flush, 1000);
  try {
    const h = await streamLines({ method: input.method, url: actualUrl, headers }, (line) => {
      lines.push(line);
      if (lines.length > STREAM_KEEP_LINES) lines.shift();
      dirty = true;
      onLine(line);
    });
    entry = addEntry({
      ts: started,
      runId: input.runId,
      from: input.from,
      to: input.to,
      kind: 'http',
      label: input.label,
      labelI18n: input.labelI18n,
      request,
      response: { status: h.status, statusText: h.statusText, headers: h.headers, body: '' },
      streaming: true,
    });
    const done = h.done.then(() => {
      clearInterval(timer);
      dirty = true;
      flush();
      updateEntry(entry!.id, { streaming: false, durationMs: performance.now() - t0 });
    });
    return { entry, status: h.status, close: h.close, done };
  } catch (err) {
    clearInterval(timer);
    const message = err instanceof Error ? err.message : String(err);
    entry = addEntry({ ts: started, runId: input.runId, from: input.from, to: input.to, kind: 'http', label: input.label, labelI18n: input.labelI18n, request, durationMs: performance.now() - t0, error: message });
    return { entry, status: 0, close: () => {}, done: Promise.resolve() };
  }
}
