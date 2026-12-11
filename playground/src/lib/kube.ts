// kube-apiserver に送るリクエストの組み立て。どのページもここを通すと、パス・認証・Content-Type の書き方がそろう。
import { DEMO_IMAGE, type IdentityId } from './catalog';
import { config } from './config';
import { responseJson, type Method, type RequestSpec, type Row } from './http';
import { t } from './i18n';
import type { TraceEntry } from './trace';

export type ResourceRef = { group?: string; version: string; resource: string; namespaced: boolean };

/** よく使うリソース。kpath(RES.pods, 'web-xxx') のように使う */
export const RES = {
  namespaces: { version: 'v1', resource: 'namespaces', namespaced: false },
  nodes: { version: 'v1', resource: 'nodes', namespaced: false },
  pods: { version: 'v1', resource: 'pods', namespaced: true },
  services: { version: 'v1', resource: 'services', namespaced: true },
  configmaps: { version: 'v1', resource: 'configmaps', namespaced: true },
  secrets: { version: 'v1', resource: 'secrets', namespaced: true },
  serviceaccounts: { version: 'v1', resource: 'serviceaccounts', namespaced: true },
  events: { group: 'events.k8s.io', version: 'v1', resource: 'events', namespaced: true },
  deployments: { group: 'apps', version: 'v1', resource: 'deployments', namespaced: true },
  replicasets: { group: 'apps', version: 'v1', resource: 'replicasets', namespaced: true },
  statefulsets: { group: 'apps', version: 'v1', resource: 'statefulsets', namespaced: true },
  daemonsets: { group: 'apps', version: 'v1', resource: 'daemonsets', namespaced: true },
  controllerrevisions: { group: 'apps', version: 'v1', resource: 'controllerrevisions', namespaced: true },
  jobs: { group: 'batch', version: 'v1', resource: 'jobs', namespaced: true },
  cronjobs: { group: 'batch', version: 'v1', resource: 'cronjobs', namespaced: true },
  pvcs: { version: 'v1', resource: 'persistentvolumeclaims', namespaced: true },
  pvs: { version: 'v1', resource: 'persistentvolumes', namespaced: false },
  storageclasses: { group: 'storage.k8s.io', version: 'v1', resource: 'storageclasses', namespaced: false },
  endpointslices: { group: 'discovery.k8s.io', version: 'v1', resource: 'endpointslices', namespaced: true },
  pdbs: { group: 'policy', version: 'v1', resource: 'poddisruptionbudgets', namespaced: true },
  roles: { group: 'rbac.authorization.k8s.io', version: 'v1', resource: 'roles', namespaced: true },
  rolebindings: { group: 'rbac.authorization.k8s.io', version: 'v1', resource: 'rolebindings', namespaced: true },
  clusterroles: { group: 'rbac.authorization.k8s.io', version: 'v1', resource: 'clusterroles', namespaced: false },
  leases: { group: 'coordination.k8s.io', version: 'v1', resource: 'leases', namespaced: true },
  crds: { group: 'apiextensions.k8s.io', version: 'v1', resource: 'customresourcedefinitions', namespaced: false },
  websites: { group: 'example.com', version: 'v1', resource: 'websites', namespaced: true },
  selfsubjectreviews: { group: 'authentication.k8s.io', version: 'v1', resource: 'selfsubjectreviews', namespaced: false },
  selfsubjectaccessreviews: { group: 'authorization.k8s.io', version: 'v1', resource: 'selfsubjectaccessreviews', namespaced: false },
  selfsubjectrulesreviews: { group: 'authorization.k8s.io', version: 'v1', resource: 'selfsubjectrulesreviews', namespaced: false },
} as const satisfies Record<string, ResourceRef>;

/**
 * API のパス。core (グループなし) は /api/v1/…、それ以外は /apis/<group>/<version>/…。
 * 名前空間付きのリソースは namespace (既定: demo) を入れる。sub はサブリソース (status / scale / log / eviction / proxy …)
 */
export function kpath(ref: ResourceRef, name?: string, sub?: string, namespace: string = config.namespace): string {
  const base = ref.group ? `/apis/${ref.group}/${ref.version}` : `/api/${ref.version}`;
  const nsPart = ref.namespaced ? `/namespaces/${namespace}` : '';
  return `${base}${nsPart}/${ref.resource}${name ? `/${name}` : ''}${sub ? `/${sub}` : ''}`;
}

/** ブラウザから見た kube-apiserver の URL (https://127.0.0.1:6443/…) */
export function kurl(path: string): string {
  return config.kubeUrl + path;
}

/** API サーバーの Service プロキシ: Service が選んだ Pod の 1 つに転送される */
export function serviceProxyUrl(service: string, port: string | number, path = ''): string {
  return kurl(`/api/v1/namespaces/${config.namespace}/services/${service}:${port}/proxy/${path.replace(/^\//, '')}`);
}

/** API サーバーの Pod プロキシ: 指定した Pod に転送される (ポートは番号で指定する。名前だと失敗した) */
export function podProxyUrl(pod: string, port: number, path = ''): string {
  return kurl(`/api/v1/namespaces/${config.namespace}/pods/${pod}:${port}/proxy/${path.replace(/^\//, '')}`);
}

export type Identity = IdentityId | 'none' | { token: string; label: string };

/** Authorization ヘッダーの行。'none' なら行なし (→ 401) */
export function authRows(identity: Identity = 'admin'): Row[] {
  if (identity === 'none') return [];
  if (typeof identity === 'object')
    return [{ key: 'Authorization', value: `Bearer ${identity.token}`, hint: t(`${identity.label} のトークン`, `${identity.label}'s token`, `${identity.label} 的令牌`) }];
  const hint: Record<IdentityId, string> = {
    admin: t('admin (system:masters) のデモ用トークン。k3s/tokens.csv', 'Demo token for admin (system:masters). k3s/tokens.csv', 'admin（system:masters）的演示令牌。k3s/tokens.csv'),
    alice: t('alice (developers グループ: demo で edit) のデモ用トークン', 'Demo token for alice (developers group: edit in demo)', 'alice 的演示令牌（developers 组，在 demo 名字空间中有 edit 权限）'),
    bob: t('bob (viewers グループ: demo で view) のデモ用トークン', 'Demo token for bob (viewers group: view in demo)', 'bob 的演示令牌（viewers 组，在 demo 名字空间中有 view 权限）'),
  };
  return [{ key: 'Authorization', value: `Bearer ${config.tokens[identity]}`, hint: hint[identity] }];
}

/** Content-Type。PATCH は種類でマージのしかたが変わる */
export const CT = {
  json: 'application/json',
  yaml: 'application/yaml',
  merge: 'application/merge-patch+json',
  strategic: 'application/strategic-merge-patch+json',
  jsonPatch: 'application/json-patch+json',
  apply: 'application/apply-patch+yaml',
} as const;

export function contentTypeRow(ct: string): Row {
  const hint: Record<string, string> = {
    [CT.json]: t('ボディは JSON (作成 POST・置き換え PUT)', 'The body is JSON (create with POST, replace with PUT)', '请求体为 JSON（用 POST 创建，用 PUT 替换）'),
    [CT.yaml]: t('ボディは YAML。API サーバーは YAML も受け付ける', 'The body is YAML. The API server accepts YAML too', '请求体为 YAML。API 服务器也接受 YAML'),
    [CT.merge]: t('JSON Merge Patch (RFC 7386): 書いたフィールドだけ上書き。null で削除。配列は丸ごと置き換え', 'JSON Merge Patch (RFC 7386): overwrite only the fields you write, null deletes, arrays are replaced whole', 'JSON Merge Patch（RFC 7386）：只覆盖写入的字段。null 表示删除。数组整体替换'),
    [CT.strategic]: t('Strategic Merge Patch: Kubernetes 独自。containers などの配列は name をキーにマージする', 'Strategic Merge Patch: Kubernetes-specific. Lists such as containers are merged by their name key', 'Strategic Merge Patch：Kubernetes 特有。containers 等数组以 name 为键合并'),
    [CT.jsonPatch]: t('JSON Patch (RFC 6902): op / path / value の操作列', 'JSON Patch (RFC 6902): a list of op / path / value operations', 'JSON Patch（RFC 6902）：操作列表，以 op、path 和 value 描述各项操作'),
    [CT.apply]: t('Server-Side Apply: 「自分が管理したいフィールドの全体」を宣言する。fieldManager が必須', 'Server-Side Apply: declare the whole set of fields you want to own. fieldManager is required', 'Server-Side Apply：声明要管理的全部字段。必须指定 fieldManager'),
  };
  return { key: 'Content-Type', value: ct, hint: hint[ct] };
}

/** kubectl get と同じ「表」(サーバー側で列を決める) で返してもらう Accept */
export const ACCEPT_TABLE = 'application/json;as=Table;v=v1;g=meta.k8s.io';

export type KubeSpecInput = {
  label: string;
  path: string;
  method?: Method;
  identity?: Identity;
  params?: Row[];
  /** オブジェクトなら 2 字下げの JSON にする。文字列ならそのまま */
  body?: unknown;
  contentType?: string;
  accept?: string;
  headers?: Row[];
  from?: string;
  to?: string;
};

/** kube-apiserver へのリクエストを組み立てる (HttpExchange の spec にそのまま渡せる) */
export function kubeSpec(input: KubeSpecInput): RequestSpec {
  const method = input.method ?? 'GET';
  const hasBody = input.body !== undefined && method !== 'GET';
  const headers: Row[] = [...authRows(input.identity ?? 'admin')];
  if (hasBody) headers.push(contentTypeRow(input.contentType ?? CT.json));
  if (input.accept) headers.push({ key: 'Accept', value: input.accept, hint: input.accept === ACCEPT_TABLE ? t('kubectl get と同じく、表 (Table) で返してもらう', 'Ask for a Table, as kubectl get does', '像 kubectl get 一样请求 API 服务器返回 Table') : undefined });
  if (input.headers) headers.push(...input.headers);
  return {
    from: input.from ?? 'browser',
    to: input.to ?? 'kube-apiserver',
    label: input.label,
    method,
    url: kurl(input.path),
    headers,
    params: input.params,
    ...(hasBody ? { body: typeof input.body === 'string' ? input.body : JSON.stringify(input.body, null, 2) } : {}),
  };
}

export type KubeStatus = { code: number; reason?: string; message?: string; causes?: Array<{ reason?: string; message?: string; field?: string }>; details?: Record<string, unknown> };

/** kube-apiserver のエラー (kind: Status) を読む。成功レスポンスなら null */
export function statusOf(entry: TraceEntry | null | undefined): KubeStatus | null {
  const json = responseJson<{ kind?: string; status?: string; code?: number; reason?: string; message?: string; details?: { causes?: KubeStatus['causes'] } & Record<string, unknown> }>(entry);
  if (!json || json.kind !== 'Status' || json.status === 'Success') return null;
  return { code: json.code ?? entry?.response?.status ?? 0, reason: json.reason, message: json.message, causes: json.details?.causes, details: json.details };
}

export type Manifest = { apiVersion: string; kind: string; metadata: { name: string; labels?: Record<string, string>; [k: string]: unknown }; spec?: Record<string, unknown>; [k: string]: unknown };

export type WebDeploymentOptions = {
  name?: string;
  replicas?: number;
  /** --name=<version> で whoami が名乗る値。テンプレートのラベル version にも入る */
  version?: string;
  /** Deployment 自身のラベル */
  labels?: Record<string, string>;
  /** spec.selector.matchLabels */
  selector?: Record<string, string>;
  /** Pod テンプレートのラベル (既定: selector + version) */
  podLabels?: Record<string, string>;
  image?: string;
  minReadySeconds?: number;
  /** readinessProbe (/health) を付けるか */
  readiness?: boolean;
  /** livenessProbe (/health) を付けるか */
  liveness?: boolean;
  /** Pod の spec に足すもの (nodeSelector / tolerations …) */
  podSpec?: Record<string, unknown>;
  /** Deployment の spec に足すもの (strategy / progressDeadlineSeconds …) */
  spec?: Record<string, unknown>;
};

/** デモアプリ (whoami) の Deployment。既定は web / 3 レプリカ / app=web / version=v1 */
export function webDeployment(o: WebDeploymentOptions = {}): Manifest {
  const name = o.name ?? 'web';
  const version = o.version ?? 'v1';
  const selector = o.selector ?? { app: name };
  const podLabels = o.podLabels ?? { ...selector, version };
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name, labels: o.labels ?? { app: name } },
    spec: {
      replicas: o.replicas ?? 3,
      ...(o.minReadySeconds ? { minReadySeconds: o.minReadySeconds } : {}),
      selector: { matchLabels: selector },
      ...(o.spec ?? {}),
      template: {
        metadata: { labels: podLabels },
        spec: {
          containers: [
            {
              name: 'whoami',
              image: o.image ?? DEMO_IMAGE,
              args: ['--port=8080', `--name=${version}`],
              ports: [{ name: 'http', containerPort: 8080 }],
              ...(o.readiness === false ? {} : { readinessProbe: { httpGet: { path: '/health', port: 'http' }, periodSeconds: 2 } }),
              ...(o.liveness ? { livenessProbe: { httpGet: { path: '/health', port: 'http' }, periodSeconds: 2, failureThreshold: 3 } } : {}),
              resources: { requests: { cpu: '10m', memory: '16Mi' } },
            },
          ],
          ...(o.podSpec ?? {}),
        },
      },
    },
  };
}

/** デモアプリの Service。既定は web / NodePort 30080 / selector app=web */
export function webService(o: { name?: string; selector?: Record<string, string>; type?: 'ClusterIP' | 'NodePort'; nodePort?: number } = {}): Manifest {
  const type = o.type ?? 'NodePort';
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: o.name ?? 'web' },
    spec: {
      type,
      selector: o.selector ?? { app: 'web' },
      ports: [{ name: 'http', port: 80, targetPort: 'http', ...(type === 'NodePort' ? { nodePort: o.nodePort ?? 30080 } : {}) }],
    },
  };
}
