import { useState, useSyncExternalStore } from 'react';
import { langHeader, tr } from './i18n';

// server/trace.ts と同じ形
export type TraceRequest = {
  method: string;
  url: string;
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
  ts: number;
  runId?: string;
  from: string;
  to: string;
  /** watch: クラスタ内のコンポーネントが API に書いたこと (Event オブジェクトや watch で見えた変化) */
  kind: 'http' | 'redirect' | 'incoming' | 'note' | 'watch';
  label: string;
  /** サーバーが作ったラベルの両言語 (watch・コントローラ・片付けの行)。あればこちらを今の言語で表示する */
  labelI18n?: { ja: string; en: string };
  request?: TraceRequest;
  response?: TraceResponse;
  durationMs?: number;
  error?: string;
  /** watch: 元になったオブジェクト (Event など) */
  object?: unknown;
  /** 終わらないレスポンス (watch / log?follow) を受信中 */
  streaming?: boolean;
};

/** 表示用のラベル (サーバーが両言語を持たせた行は今の言語で) */
export const entryLabel = (e: TraceEntry) => (e.labelI18n ? tr(e.labelI18n) : e.label);

/** watch の行が何についての行か: Event なら regarding、watch で見えた変化ならそのオブジェクトの名前 */
export function watchSubject(e: TraceEntry): string | undefined {
  const o = e.object as { regarding?: { name?: string }; name?: string } | undefined;
  return o?.regarding?.name ?? o?.name;
}

let entries: TraceEntry[] = [];
const listeners = new Set<() => void>();
let started = false;

function emit() {
  listeners.forEach((l) => l());
}

/** サーバーは 500 件で古いものから捨てる。画面側も同じ上限にする (長く開いていてもメモリが増え続けないように) */
const MAX_ENTRIES = 500;

function merge(incoming: TraceEntry[]) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  for (const e of incoming) byId.set(e.id, e);
  entries = [...byId.values()].sort((a, b) => a.ts - b.ts).slice(-MAX_ENTRIES);
  emit();
}

function start() {
  if (started) return;
  started = true;
  const es = new EventSource('/api/trace/stream');
  es.addEventListener('entry', (ev) => merge([JSON.parse((ev as MessageEvent<string>).data) as TraceEntry]));
  es.addEventListener('clear', () => {
    entries = [];
    emit();
  });
  void fetch('/api/trace')
    .then((r) => r.json() as Promise<{ entries: TraceEntry[] }>)
    .then((d) => merge(d.entries));
}

function subscribe(cb: () => void) {
  start();
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** トレース全件 (古い順)。SSE で自動更新される */
export function useTrace(): TraceEntry[] {
  return useSyncExternalStore(subscribe, () => entries);
}

/** ブラウザ側で起きたこと (リダイレクトなど) をトレースに記録する */
export async function addTrace(entry: Partial<TraceEntry> & { label: string }): Promise<TraceEntry> {
  const res = await fetch('/api/trace', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...langHeader() },
    body: JSON.stringify(entry),
  });
  const saved = (await res.json()) as TraceEntry;
  merge([saved]);
  return saved;
}

export async function clearTrace() {
  await fetch('/api/trace', { method: 'DELETE' });
}

export function newRunId(): string {
  return crypto.randomUUID();
}

export type Run = { id: string; since: number; entry: TraceEntry };

/**
 * 1 つの実験 (HttpExchange) の「回」を管理する。runId を HttpExchange に渡し、onResponse で finish(entry) を呼ぶ。
 * 送ってから 20 秒間にクラスタ内で観測した Event なども同じ runId になるので、entries がそのままシーケンス図になる。
 * since は ChangeFeed の since に渡す (送った時刻 = 1 回目のリクエストの開始時刻)
 */
export function useRun(): { runId: string; last: Run | null; entries: TraceEntry[]; finish: (entry: TraceEntry) => void } {
  const [runId, setRunId] = useState(newRunId);
  const [last, setLast] = useState<Run | null>(null);
  const all = useTrace();
  const finish = (entry: TraceEntry) => {
    setLast({ id: runId, since: entry.ts, entry });
    setRunId(newRunId());
  };
  return { runId, last, entries: last ? all.filter((e) => e.runId === last.id) : [], finish };
}
