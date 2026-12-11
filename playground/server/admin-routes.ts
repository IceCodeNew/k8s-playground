import { readFile } from 'node:fs/promises';
import { config, TOKENS } from './config.ts';
import { controllerStatus, startController, stopController } from './controller.ts';
import { traceLabel } from './i18n.ts';
import { objectsOf, type K8sObject } from './informer.ts';
import { kubeJson } from './kube.ts';
import { tracedFetch } from './trace.ts';

// 画面の「seed の値に戻す」「demo 名前空間を片付ける」「自作コントローラの開始/停止」。
// クラスタを変える操作はすべて playground レーンでトレースに残す (fieldManager=playground-admin)。

export type SeedNodes = {
  managedLabels: string[];
  nodes: Array<{ name: string; role: string; labels: Record<string, string>; taints: Array<{ key: string; value?: string; effect: string }> }>;
};

export async function readSeedNodes(): Promise<SeedNodes> {
  return JSON.parse(await readFile(config.seedNodesFile, 'utf8')) as SeedNodes;
}

const ns = config.namespace;
const api = (path: string) => `${config.kubePublicUrl}${path}`;
const admin = (contentType?: string): Record<string, string> => ({ Authorization: `Bearer ${TOKENS.admin}`, ...(contentType ? { 'Content-Type': contentType } : {}) });

/** seed (k3s/manifests/playground-seed.yaml) が作るもの。片付けでは残す */
const SEED_OBJECTS: Record<string, true> = { 'RoleBinding/developers-edit': true, 'RoleBinding/viewers-view': true, 'ServiceAccount/default': true, 'ConfigMap/kube-root-ca.crt': true };

/** 片付けの対象と、その削除 URL */
const RESET_KINDS: Array<{ kind: string; path: (name: string) => string }> = [
  { kind: 'Website', path: (n) => `/apis/example.com/v1/namespaces/${ns}/websites/${n}` },
  { kind: 'Deployment', path: (n) => `/apis/apps/v1/namespaces/${ns}/deployments/${n}` },
  { kind: 'StatefulSet', path: (n) => `/apis/apps/v1/namespaces/${ns}/statefulsets/${n}` },
  { kind: 'DaemonSet', path: (n) => `/apis/apps/v1/namespaces/${ns}/daemonsets/${n}` },
  { kind: 'CronJob', path: (n) => `/apis/batch/v1/namespaces/${ns}/cronjobs/${n}` },
  { kind: 'Job', path: (n) => `/apis/batch/v1/namespaces/${ns}/jobs/${n}` },
  { kind: 'ReplicaSet', path: (n) => `/apis/apps/v1/namespaces/${ns}/replicasets/${n}` },
  { kind: 'Pod', path: (n) => `/api/v1/namespaces/${ns}/pods/${n}` },
  { kind: 'Service', path: (n) => `/api/v1/namespaces/${ns}/services/${n}` },
  { kind: 'ConfigMap', path: (n) => `/api/v1/namespaces/${ns}/configmaps/${n}` },
  { kind: 'PodDisruptionBudget', path: (n) => `/apis/policy/v1/namespaces/${ns}/poddisruptionbudgets/${n}` },
  // StatefulSet の PVC は既定 (Retain) では StatefulSet を消しても残る。Pod が消えてから消す
  { kind: 'PersistentVolumeClaim', path: (n) => `/api/v1/namespaces/${ns}/persistentvolumeclaims/${n}` },
  { kind: 'Role', path: (n) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/roles/${n}` },
  { kind: 'RoleBinding', path: (n) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/rolebindings/${n}` },
  { kind: 'ServiceAccount', path: (n) => `/api/v1/namespaces/${ns}/serviceaccounts/${n}` },
];

/** informer が見ていない種類 (Secret) は LIST して片付ける */
const EXTRA_KINDS: Array<{ kind: string; list: string }> = [{ kind: 'Secret', list: `/api/v1/namespaces/${ns}/secrets` }];

async function resetDemo(): Promise<{ deleted: string[]; failed: string[] }> {
  stopController();
  const runId = crypto.randomUUID();
  const deleted: string[] = [];
  const failed: string[] = [];
  const del = async (kind: string, o: K8sObject, path: string) => {
    if (o.metadata.finalizers?.length) {
      await tracedFetch({
        from: 'playground',
        to: 'kube-apiserver',
        ...traceLabel(`片付け: ${kind} ${o.metadata.name} の finalizers を外す`, `Clean up: remove finalizers from ${kind} ${o.metadata.name}`, `清理：移除 ${kind} ${o.metadata.name} 的 finalizers`),
        runId,
        method: 'PATCH',
        url: api(`${path}?fieldManager=playground-admin`),
        headers: admin('application/merge-patch+json'),
        body: JSON.stringify({ metadata: { finalizers: null } }),
      });
    }
    const r = await tracedFetch({
      from: 'playground',
      to: 'kube-apiserver',
      ...traceLabel(`片付け: ${kind} ${o.metadata.name} を削除`, `Clean up: delete ${kind} ${o.metadata.name}`, `清理：删除 ${kind} ${o.metadata.name}`),
      runId,
      method: 'DELETE',
      // Job / CronJob の REST の既定は子を残す (orphan)。Pod まで消すために Background を指定する
      url: api(`${path}${kind === 'Job' || kind === 'CronJob' ? '?propagationPolicy=Background' : ''}`),
      headers: admin(),
    });
    (r.status < 300 || r.status === 404 ? deleted : failed).push(`${kind}/${o.metadata.name}`);
  };
  for (const k of RESET_KINDS) {
    for (const o of objectsOf(k.kind)) {
      if (o.metadata.namespace !== ns || SEED_OBJECTS[`${k.kind}/${o.metadata.name}`]) continue;
      // 持ち主がいるもの (Deployment の ReplicaSet、ReplicaSet の Pod) は持ち主を消せばガベージコレクタが消す
      if (o.metadata.ownerReferences?.length && !o.metadata.finalizers?.length) continue;
      await del(k.kind, o, k.path(o.metadata.name));
    }
  }
  for (const k of EXTRA_KINDS) {
    const list = await kubeJson<{ items: K8sObject[] }>('GET', k.list);
    for (const o of list.items) {
      if (o.metadata.ownerReferences?.length || (k.kind === 'Secret' && (o as { type?: string }).type === 'kubernetes.io/service-account-token')) continue;
      await del(k.kind, o, `${k.list}/${o.metadata.name}`);
    }
  }
  if (objectsOf('CustomResourceDefinition').length) {
    const r = await tracedFetch({
      from: 'playground',
      to: 'kube-apiserver',
      ...traceLabel('片付け: CRD websites.example.com を削除', 'Clean up: delete CRD websites.example.com', '清理：删除 CRD websites.example.com'),
      runId,
      method: 'DELETE',
      url: api('/apis/apiextensions.k8s.io/v1/customresourcedefinitions/websites.example.com'),
      headers: admin(),
    });
    (r.status < 300 || r.status === 404 ? deleted : failed).push('CustomResourceDefinition/websites.example.com');
  }
  return { deleted, failed };
}

async function resetNodes(): Promise<{ patched: string[]; failed: string[] }> {
  const seed = await readSeedNodes();
  const runId = crypto.randomUUID();
  const patched: string[] = [];
  const failed: string[] = [];
  for (const n of seed.nodes) {
    const labels = Object.fromEntries(seed.managedLabels.map((k) => [k, n.labels[k] ?? null]));
    const r = await tracedFetch({
      from: 'playground',
      to: 'kube-apiserver',
      ...traceLabel(`seed の値に戻す: Node ${n.name} (ラベル・taint・cordon)`, `Restore seed values: Node ${n.name} (labels, taints, cordon)`, `还原 Node ${n.name} 的初始设置（标签、污点和调度状态）`),
      runId,
      method: 'PATCH',
      url: api(`/api/v1/nodes/${n.name}?fieldManager=playground-admin`),
      headers: admin('application/merge-patch+json'),
      body: JSON.stringify({ metadata: { labels }, spec: { taints: n.taints.length ? n.taints : null, unschedulable: null } }),
    });
    (r.status < 300 ? patched : failed).push(n.name);
  }
  return { patched, failed };
}

export async function handleAdmin(method: string, pathname: string): Promise<{ status: number; body: unknown } | null> {
  switch (`${method} ${pathname}`) {
    case 'GET /api/admin/seed':
      return { status: 200, body: await readSeedNodes() };
    case 'POST /api/admin/nodes/reset':
      return { status: 200, body: await resetNodes() };
    case 'POST /api/admin/reset':
      return { status: 200, body: await resetDemo() };
    case 'GET /api/admin/controller':
      return { status: 200, body: controllerStatus() };
    case 'POST /api/admin/controller/start':
      return { status: 200, body: await startController() };
    case 'POST /api/admin/controller/stop':
      return { status: 200, body: stopController() };
  }
  return null;
}
