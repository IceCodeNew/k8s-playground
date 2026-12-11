import { config, TOKENS } from './config.ts';
import { t, traceLabel, type Text } from './i18n.ts';
import { currentRun, tracedFetch, tracedStream, type TracedStream } from './trace.ts';

// 自作コントローラ (Website → Deployment + Service)。
// 「あるべき姿 (Website の spec) と現実 (Deployment / Service) を見比べて差を埋める」だけのループを、
// ServiceAccount website-controller の権限で動かす。送る HTTP はすべてトレースに website-controller のレーンで残る。
// 本物のコントローラ (controller-runtime など) と同じく、LIST → WATCH → ワークキュー (同じ名前はまとめる) → reconcile の形。

const ns = config.namespace;
const SA = 'website-controller';
const LANE = 'website-controller';
const FIELD_MANAGER = 'website-controller';
const IMAGE = 'traefik/whoami:v1.12.0';

const api = (path: string) => `${config.kubePublicUrl}${path}`;
const websitesPath = `/apis/example.com/v1/namespaces/${ns}/websites`;
const deploymentsPath = `/apis/apps/v1/namespaces/${ns}/deployments`;
const servicesPath = `/api/v1/namespaces/${ns}/services`;

type Website = {
  metadata: { name: string; uid: string; generation?: number; deletionTimestamp?: string };
  spec?: { message?: string; replicas?: number };
  status?: Record<string, unknown>;
};

type State = {
  running: boolean;
  startedAt?: number;
  reconciles: number;
  lastError?: string;
  lastReconcile?: { name: string; at: number; result: string };
};

const state: State = { running: false, reconciles: 0 };
let token: string | null = null;
let streams: TracedStream[] = [];
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const queue = new Set<string>();
let busy = false;

export type ControllerStatus = State & { serviceAccount: string; queue: string[] };

export function controllerStatus(): ControllerStatus {
  return { ...state, serviceAccount: `system:serviceaccount:${ns}:${SA}`, queue: [...queue] };
}

function headers(contentType?: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(contentType ? { 'Content-Type': contentType } : {}) };
}

function fail(message: string) {
  state.lastError = message;
}

/** ServiceAccount のトークンを TokenRequest API で発行する (playground が admin として依頼) */
async function issueToken(): Promise<boolean> {
  const r = await tracedFetch({
    from: 'playground',
    to: 'kube-apiserver',
    ...traceLabel(`${SA} の ServiceAccount トークンを発行 (TokenRequest)`, `Issue a ServiceAccount token for ${SA} (TokenRequest)`, `为 ${SA} 签发 ServiceAccount 令牌（TokenRequest）`),
    method: 'POST',
    url: api(`/api/v1/namespaces/${ns}/serviceaccounts/${SA}/token`),
    headers: { Authorization: `Bearer ${TOKENS.admin}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest', spec: { expirationSeconds: 3600 } }),
  });
  const tok = (r.json as { status?: { token?: string } } | undefined)?.status?.token;
  if (r.status !== 201 || !tok) {
    fail(t(`トークンを発行できません (${r.status})。ServiceAccount ${SA} を先に作ってください`, `Could not issue a token (${r.status}). Create the ServiceAccount ${SA} first`, `无法签发令牌（${r.status}）。请先创建 ServiceAccount ${SA}`));
    return false;
  }
  token = tok;
  return true;
}

function enqueue(name: string, delay = 400) {
  // 同じ名前の変化が続いたら 1 回にまとめる (ワークキューの重複排除)
  clearTimeout(timers.get(name));
  timers.set(
    name,
    setTimeout(() => {
      timers.delete(name);
      queue.add(name);
      void drain();
    }, delay),
  );
}

async function drain() {
  if (busy) return;
  busy = true;
  try {
    while (state.running && queue.size) {
      const [name] = queue;
      queue.delete(name);
      await reconcile(name);
    }
  } finally {
    busy = false;
  }
}

function desiredDeployment(w: Website) {
  const name = `website-${w.metadata.name}`;
  const labels = { app: name, website: w.metadata.name, 'app.kubernetes.io/managed-by': SA };
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name,
      namespace: ns,
      labels,
      ownerReferences: [{ apiVersion: 'example.com/v1', kind: 'Website', name: w.metadata.name, uid: w.metadata.uid, controller: true, blockOwnerDeletion: true }],
    },
    spec: {
      replicas: w.spec?.replicas ?? 2,
      selector: { matchLabels: { app: name } },
      template: {
        metadata: { labels },
        spec: {
          containers: [
            {
              name: 'whoami',
              image: IMAGE,
              args: ['--port=8080', `--name=${w.spec?.message ?? ''}`],
              ports: [{ name: 'http', containerPort: 8080 }],
              readinessProbe: { httpGet: { path: '/health', port: 'http' }, periodSeconds: 2 },
              resources: { requests: { cpu: '10m', memory: '16Mi' } },
            },
          ],
        },
      },
    },
  };
}

function desiredService(w: Website) {
  const name = `website-${w.metadata.name}`;
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name,
      namespace: ns,
      labels: { website: w.metadata.name, 'app.kubernetes.io/managed-by': SA },
      ownerReferences: [{ apiVersion: 'example.com/v1', kind: 'Website', name: w.metadata.name, uid: w.metadata.uid, controller: true, blockOwnerDeletion: true }],
    },
    spec: { selector: { app: name }, ports: [{ name: 'http', port: 80, targetPort: 'http' }] },
  };
}

/** 1 つの Website について、あるべき姿に合わせる */
async function reconcile(name: string) {
  state.reconciles++;
  // 画面の操作 (Website の作成など) から 20 秒以内なら、その操作の run に入れる。シーケンス図に「操作 → コントローラの反応」が続けて描かれる
  const runId = currentRun() ?? crypto.randomUUID();
  const get = await tracedFetch({
    from: LANE,
    to: 'kube-apiserver',
    ...traceLabel(`reconcile ${name}: Website を読む`, `reconcile ${name}: read the Website`, `调谐 ${name}：读取 Website`),
    runId,
    method: 'GET',
    url: api(`${websitesPath}/${name}`),
    headers: headers(),
  });
  if (get.status === 404) {
    state.lastReconcile = { name, at: Date.now(), result: t('Website がない (子は ownerReferences でガベージコレクタが消す)', 'Website is gone (the garbage collector removes the children via ownerReferences)', 'Website 不存在（子对象由垃圾收集器根据 ownerReferences 删除）') };
    return;
  }
  if (get.status !== 200) {
    fail(t(
      `GET website ${name}: ${get.status}`,
      `GET website ${name}: ${get.status}`,
      `GET website ${name} 失败：${get.status}`,
    ));
    state.lastReconcile = { name, at: Date.now(), result: `GET ${get.status}` };
    return;
  }
  const w = get.json as Website;
  if (w.metadata.deletionTimestamp) return;

  // Server-Side Apply: 子オブジェクトの「あるべき全体」を毎回宣言する。変化がなければ API サーバーは何も書かない
  const dep = desiredDeployment(w);
  const applied = await tracedFetch({
    from: LANE,
    to: 'kube-apiserver',
    ...traceLabel(`reconcile ${name}: Deployment ${dep.metadata.name} を apply`, `reconcile ${name}: apply Deployment ${dep.metadata.name}`, `调谐 ${name}：对 Deployment ${dep.metadata.name} 执行 apply`),
    runId,
    method: 'PATCH',
    url: api(`${deploymentsPath}/${dep.metadata.name}?fieldManager=${FIELD_MANAGER}&force=true`),
    headers: headers('application/apply-patch+yaml'),
    body: JSON.stringify(dep),
  });
  const svc = desiredService(w);
  const svcRes = await tracedFetch({
    from: LANE,
    to: 'kube-apiserver',
    ...traceLabel(`reconcile ${name}: Service ${svc.metadata.name} を apply`, `reconcile ${name}: apply Service ${svc.metadata.name}`, `调谐 ${name}：对 Service ${svc.metadata.name} 执行 apply`),
    runId,
    method: 'PATCH',
    url: api(`${servicesPath}/${svc.metadata.name}?fieldManager=${FIELD_MANAGER}&force=true`),
    headers: headers('application/apply-patch+yaml'),
    body: JSON.stringify(svc),
  });
  const depStatus = (applied.json as { status?: { readyReplicas?: number; replicas?: number } } | undefined)?.status;
  const ready = depStatus?.readyReplicas ?? 0;
  const want = dep.spec.replicas;
  const ok = applied.status < 300 && svcRes.status < 300;
  const status = {
    observedGeneration: w.metadata.generation,
    readyReplicas: ready,
    phase: !ok ? 'Error' : ready >= want ? 'Ready' : 'Progressing',
    url: `${config.kubePublicUrl}/api/v1/namespaces/${ns}/services/${svc.metadata.name}:http/proxy/`,
    message: ok ? `deployment/${dep.metadata.name} ${ready}/${want} ready` : `apply failed: deployment ${applied.status}, service ${svcRes.status}`,
  };
  const st = await tracedFetch({
    from: LANE,
    to: 'kube-apiserver',
    ...traceLabel(`reconcile ${name}: status を更新 (${status.phase})`, `reconcile ${name}: update status (${status.phase})`, `调谐 ${name}：更新 status（${status.phase}）`),
    runId,
    method: 'PATCH',
    url: api(`${websitesPath}/${name}/status?fieldManager=${FIELD_MANAGER}`),
    headers: headers('application/merge-patch+json'),
    body: JSON.stringify({ status }),
  });
  if (!ok || st.status >= 300) fail(t(
    `deployment ${applied.status}, service ${svcRes.status}, status ${st.status}`,
    `deployment ${applied.status}, service ${svcRes.status}, status ${st.status}`,
    `调谐失败（deployment ${applied.status}，service ${svcRes.status}，status ${st.status}）`,
  ));
  else state.lastError = undefined;
  state.lastReconcile = { name, at: Date.now(), result: `${status.phase} (${ready}/${want})${st.status >= 300 ? `, status ${st.status}` : ''}` };
}

type WatchEvent = { type: string; object: { metadata?: { name?: string; generation?: number; labels?: Record<string, string> }; status?: { readyReplicas?: number } } };

const lastGeneration = new Map<string, number | undefined>();
const lastReady = new Map<string, number | undefined>();

async function watch(path: string, name: { label: string; labelI18n: Text }, onEvent: (ev: WatchEvent) => void) {
  const s = await tracedStream(
    { from: LANE, to: 'kube-apiserver', ...name, method: 'GET', url: api(`${path}${path.includes('?') ? '&' : '?'}watch=1&timeoutSeconds=1800`), headers: headers() },
    (line) => {
      try {
        onEvent(JSON.parse(line) as WatchEvent);
      } catch {
        // 行の途中など
      }
    },
  );
  if (s.status !== 200) {
    fail(t(`${name.labelI18n.ja}: ${s.status} (権限か CRD を確認)`, `${name.labelI18n.en}: ${s.status} (check RBAC or the CRD)`, `${name.labelI18n['zh-CN']}：${s.status}（请检查 RBAC 或 CRD）`));
    return;
  }
  streams.push(s);
  void s.done.then(() => {
    streams = streams.filter((x) => x !== s);
    // タイムアウトで切れたら張り直す (止められた場合は張らない)
    if (state.running) void watch(path, name, onEvent);
  });
}

export async function startController(): Promise<ControllerStatus> {
  if (state.running) return controllerStatus();
  state.lastError = undefined;
  if (!(await issueToken())) return controllerStatus();
  state.running = true;
  state.startedAt = Date.now();
  lastGeneration.clear();
  lastReady.clear();

  // 1. LIST で今ある Website をすべて reconcile する (取りこぼし防止: watch を張る前の変化もここで拾う)
  const list = await tracedFetch({
    from: LANE,
    to: 'kube-apiserver',
    ...traceLabel('起動: Website を LIST', 'Start: LIST Websites', '启动：列出 Website（LIST）'),
    method: 'GET',
    url: api(websitesPath),
    headers: headers(),
  });
  if (list.status !== 200) {
    fail(t(`Website を LIST できません (${list.status})。CRD と Role を確認してください`, `Cannot LIST Websites (${list.status}). Check the CRD and the Role`, `无法列出 Website（LIST，${list.status}）。请检查 CRD 和 Role`));
    state.running = false;
    return controllerStatus();
  }
  for (const w of (list.json as { items?: Website[] }).items ?? []) {
    lastGeneration.set(w.metadata.name, w.metadata.generation);
    enqueue(w.metadata.name, 0);
  }
  // 2. Website の変化を watch。status だけの変化 (generation が同じ) は無視する (自分の status 更新で無限に回らないように)
  await watch(websitesPath, traceLabel('Website を watch', 'WATCH Websites', '对 Website 执行 Watch'), (ev) => {
    const name = ev.object.metadata?.name;
    if (!name || ev.type === 'BOOKMARK' || ev.type === 'ERROR') return;
    if (ev.type === 'DELETED') {
      lastGeneration.delete(name);
      return;
    }
    const gen = ev.object.metadata?.generation;
    if (ev.type === 'MODIFIED' && lastGeneration.get(name) === gen) return;
    lastGeneration.set(name, gen);
    enqueue(name);
  });
  // 3. 自分が作った Deployment を watch (消された・Ready の数が変わった → 持ち主の Website を reconcile)
  await watch(`${deploymentsPath}?labelSelector=${encodeURIComponent(`app.kubernetes.io/managed-by=${SA}`)}`, traceLabel('子の Deployment を watch', 'WATCH child Deployments', '对子 Deployment 执行 Watch'), (ev) => {
    const owner = ev.object.metadata?.labels?.website;
    const depName = ev.object.metadata?.name;
    if (!owner || !depName || ev.type === 'BOOKMARK' || ev.type === 'ERROR') return;
    const ready = ev.object.status?.readyReplicas;
    if (ev.type === 'MODIFIED' && lastReady.get(depName) === ready) return;
    lastReady.set(depName, ready);
    if (ev.type === 'ADDED') return;
    enqueue(owner);
  });
  return controllerStatus();
}

export function stopController(): ControllerStatus {
  state.running = false;
  for (const s of streams) s.close();
  streams = [];
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  queue.clear();
  token = null;
  return controllerStatus();
}
