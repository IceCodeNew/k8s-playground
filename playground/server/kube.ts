import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { config, TOKENS, USER_AGENT } from './config.ts';

// kube-apiserver への HTTPS。証明書は k3s が作った CA で検証する (kubeconfig の certificate-authority-data)。
// Node の fetch は独自 CA を渡せないので node:https で送る。

export type RawResponse = { status: number; statusText: string; headers: Record<string, string>; text: string };

export type KubeRequest = { method: string; url: string; headers?: Record<string, string>; body?: string };

let agentCache: { mtimeMs: number; agent: https.Agent } | null = null;

/** CA は kubeconfig から読む。クラスタを作り直すと CA が変わるので、ファイルの更新時刻が変わったら読み直す */
function kubeAgent(): https.Agent {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(config.kubeconfigFile).mtimeMs;
  } catch {
    throw new Error(`kubeconfig not found (${config.kubeconfigFile}); k3s may still be starting`);
  }
  if (agentCache?.mtimeMs === mtimeMs) return agentCache.agent;
  const m = readFileSync(config.kubeconfigFile, 'utf8').match(/certificate-authority-data:\s*([A-Za-z0-9+/=]+)/);
  if (!m) throw new Error(`certificate-authority-data is missing in ${config.kubeconfigFile}`);
  agentCache?.agent.destroy();
  agentCache = { mtimeMs, agent: new https.Agent({ keepAlive: true, ca: Buffer.from(m[1], 'base64').toString('utf8') }) };
  return agentCache.agent;
}

/** 送るヘッダー。User-Agent が無ければ付ける (?fieldManager= を省いたときの managedFields の manager 名になる) */
export function withDefaults(headers: Record<string, string> | undefined): Record<string, string> {
  const out = { ...(headers ?? {}) };
  if (!Object.keys(out).some((k) => k.toLowerCase() === 'user-agent')) out['User-Agent'] = USER_AGENT;
  return out;
}

function open(req: KubeRequest): Promise<http.IncomingMessage> {
  const url = new URL(req.url);
  const isHttps = url.protocol === 'https:';
  const body = req.method === 'GET' || req.method === 'HEAD' || req.body === undefined ? undefined : Buffer.from(req.body, 'utf8');
  const { promise, resolve, reject } = Promise.withResolvers<http.IncomingMessage>();
  const r = (isHttps ? https : http).request(
    url,
    {
      method: req.method,
      headers: { ...req.headers, ...(body ? { 'Content-Length': String(body.length) } : {}) },
      ...(isHttps ? { agent: kubeAgent() } : {}),
    },
    resolve,
  );
  r.on('error', reject);
  r.setTimeout(30000, () => r.destroy(new Error('timeout (30s)')));
  if (body) r.write(body);
  r.end();
  return promise;
}

function flatHeaders(res: http.IncomingMessage): Record<string, string> {
  return Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v ?? '')]));
}

/** 1 回の HTTP リクエスト (kube-apiserver か NodePort)。リダイレクトは追わない */
export async function rawRequest(req: KubeRequest): Promise<RawResponse> {
  const res = await open(req);
  const chunks: Buffer[] = [];
  for await (const c of res) chunks.push(c as Buffer);
  return { status: res.statusCode ?? 0, statusText: res.statusMessage ?? '', headers: flatHeaders(res), text: Buffer.concat(chunks).toString('utf8') };
}

export type StreamHandle = { status: number; statusText: string; headers: Record<string, string>; close: () => void; done: Promise<void> };

/** watch や log?follow=true のように終わらないレスポンスを 1 行ずつ受け取る */
export async function streamLines(req: KubeRequest, onLine: (line: string) => void): Promise<StreamHandle> {
  const res = await open(req);
  res.socket?.setTimeout(0);
  let buf = '';
  const { promise: done, resolve } = Promise.withResolvers<void>();
  res.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });
  const finish = () => {
    if (buf) onLine(buf);
    buf = '';
    resolve();
  };
  res.on('end', finish);
  res.on('close', finish);
  res.on('error', finish);
  return { status: res.statusCode ?? 0, statusText: res.statusMessage ?? '', headers: flatHeaders(res), close: () => res.destroy(), done };
}

export class KubeError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/** playground サーバー自身が admin トークンで呼ぶ (トレースに残さない内部用: 状態の確認・informer・seed の読み出し) */
export async function kubeJson<T = Record<string, unknown>>(method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<T> {
  const res = await rawRequest({
    method,
    url: config.kubeInternalUrl + path,
    headers: withDefaults({ Authorization: `Bearer ${TOKENS.admin}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': contentType } : {}) }),
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json: unknown;
  try {
    json = res.text ? JSON.parse(res.text) : undefined;
  } catch {
    json = undefined;
  }
  if (res.status >= 400) {
    const message = (json as { message?: string } | undefined)?.message ?? (res.text.slice(0, 200) || `HTTP ${res.status}`);
    throw new KubeError(res.status, message, json);
  }
  return json as T;
}
