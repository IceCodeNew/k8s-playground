import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { handleAdmin, readSeedNodes } from './admin-routes.ts';
import { config, laneFor, TOKENS, toInternalUrl } from './config.ts';
import { t, setLangFromHeader } from './i18n.ts';
import { objectsOf, snapshot, startInformer, subscribeCluster } from './informer.ts';
import { KubeError, rawRequest, withDefaults } from './kube.ts';
import { addEntry, clearEntries, listEntries, subscribe, tracedFetch, tracedStream, type NewTraceEntry } from './trace.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function serveStatic(res: ServerResponse, pathname: string) {
  const root = path.resolve(config.staticDir);
  let file = path.resolve(root, '.' + decodeURIComponent(pathname));
  if (!file.startsWith(root)) return sendJson(res, 404, { error: 'not found' });
  try {
    if ((await stat(file)).isDirectory()) file = path.join(file, 'index.html');
  } catch {
    // SPA のルート (/labels/services など) は index.html を返す
    file = path.join(root, 'index.html');
  }
  try {
    const data = await readFile(file);
    const isAsset = file.includes(`${path.sep}assets${path.sep}`);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: t(`フロントエンドがビルドされていません (${root})。npm run build を実行してください`, `The frontend has not been built (${root}). Run npm run build`, `前端尚未构建（${root}）。请运行 npm run build`) });
  }
}

type SendInput = {
  from?: string;
  to?: string;
  label?: string;
  runId?: string;
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
};

const notAllowed = (url: string) =>
  t(
    `送信先は kube-apiserver (${config.kubePublicUrl}) と NodePort (${config.nodePortPublicUrl}) に限られます: ${url}`,
    `Requests may only go to the kube-apiserver (${config.kubePublicUrl}) or the NodePort (${config.nodePortPublicUrl}): ${url}`,
    `请求只能发送到 kube-apiserver（${config.kubePublicUrl}）或 NodePort（${config.nodePortPublicUrl}）：${url}`,
  );

let versionCache: string | null = null;

async function clusterVersion(): Promise<string | null> {
  if (versionCache) return versionCache;
  try {
    const r = await rawRequest({ method: 'GET', url: `${config.kubeInternalUrl}/version`, headers: withDefaults({ Authorization: `Bearer ${TOKENS.admin}` }) });
    if (r.status === 200) versionCache = (JSON.parse(r.text) as { gitVersion?: string }).gitVersion ?? null;
  } catch {
    // まだ起動中
  }
  return versionCache;
}

/** POST /api/stream: watch や log?follow=true を中継し、受け取った行をそのままブラウザに流す (NDJSON)。ブラウザが切ったら上流も切る */
async function relayStream(req: IncomingMessage, res: ServerResponse, input: SendInput) {
  const s = await tracedStream(
    {
      from: input.from || 'browser',
      to: input.to || laneFor(input.url),
      label: input.label || `${input.method ?? 'GET'} ${input.url}`,
      runId: input.runId,
      method: (input.method ?? 'GET').toUpperCase(),
      url: input.url,
      headers: input.headers,
    },
    (line) => res.write(line + '\n'),
  );
  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-trace-id': s.entry.id, 'x-upstream-status': String(s.status) });
  res.flushHeaders();
  req.on('close', () => s.close());
  res.on('close', () => s.close());
  await s.done;
  res.end();
}

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const { pathname } = url;
  const method = req.method ?? 'GET';
  // 画面の言語 (サーバーが作る文言に使う)。ヘッダーのない通信 (informer の記録など) は直前の言語のまま
  setLangFromHeader(req.headers['x-playground-lang']);

  if (!pathname.startsWith('/api/')) {
    if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
    return serveStatic(res, pathname);
  }

  const raw = method === 'GET' || method === 'HEAD' ? '' : await readBody(req);
  const json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

  switch (`${method} ${pathname}`) {
    case 'GET /api/config':
      return sendJson(res, 200, {
        kubeUrl: config.kubePublicUrl,
        nodePortUrl: config.nodePortPublicUrl,
        playgroundUrl: config.playgroundUrl,
        namespace: config.namespace,
        tokens: TOKENS,
        version: await clusterVersion(),
        seedNodes: await readSeedNodes(),
      });
    case 'GET /api/status': {
      try {
        const r = await rawRequest({ method: 'GET', url: `${config.kubeInternalUrl}/readyz`, headers: withDefaults({ Authorization: `Bearer ${TOKENS.admin}` }) });
        const nodes = objectsOf('Node').map((n) => ({
          name: n.metadata.name,
          ready: !!n.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'),
        }));
        return sendJson(res, 200, { apiserver: r.status === 200, nodes, version: await clusterVersion() });
      } catch (err) {
        return sendJson(res, 200, { apiserver: false, nodes: [], error: err instanceof Error ? err.message : String(err) });
      }
    }
    case 'POST /api/send': {
      const input = json as unknown as SendInput;
      if (!input.url || !toInternalUrl(input.url)) return sendJson(res, 400, { error: notAllowed(input.url) });
      const r = await tracedFetch({
        from: input.from || 'browser',
        to: input.to || laneFor(input.url),
        label: input.label || `${input.method ?? 'GET'} ${input.url}`,
        runId: input.runId,
        method: (input.method ?? 'GET').toUpperCase(),
        url: input.url,
        headers: input.headers,
        body: input.body,
      });
      return sendJson(res, 200, r.entry);
    }
    case 'POST /api/stream': {
      const input = json as unknown as SendInput;
      if (!input.url || !toInternalUrl(input.url)) return sendJson(res, 400, { error: notAllowed(input.url) });
      return relayStream(req, res, input);
    }
    case 'GET /api/trace':
      return sendJson(res, 200, { entries: listEntries() });
    case 'GET /api/trace/stream':
      return subscribe(res);
    case 'POST /api/trace': {
      const e = json as unknown as NewTraceEntry;
      return sendJson(res, 200, addEntry({ ...e, from: e.from || 'browser', to: e.to || 'kube-apiserver', kind: e.kind || 'note', label: e.label || '' }));
    }
    case 'DELETE /api/trace':
      clearEntries();
      return sendJson(res, 200, { cleared: true });
    case 'GET /api/cluster':
      return sendJson(res, 200, snapshot());
    case 'GET /api/cluster/stream':
      return subscribeCluster(res);
  }

  const admin = await handleAdmin(method, pathname);
  if (admin) return sendJson(res, admin.status, admin.body);
  return sendJson(res, 404, { error: 'not_found' });
}

const server = createServer((req, res) => {
  route(req, res).catch((err: unknown) => {
    const status = err instanceof KubeError ? err.status : 500;
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[${req.method} ${req.url}]`, message);
    if (!res.headersSent) sendJson(res, status, { error: message });
    else res.end();
  });
});

server.listen(config.port, () => {
  console.log(`Kubernetes Playground: ${config.playgroundUrl} (listening on :${config.port})`);
  console.log(`kube-apiserver: public=${config.kubePublicUrl} internal=${config.kubeInternalUrl} namespace=${config.namespace}`);
  startInformer();
});
