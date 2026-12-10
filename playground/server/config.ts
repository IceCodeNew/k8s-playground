import { fileURLToPath } from 'node:url';

const trimSlash = (s: string) => s.replace(/\/+$/, '');

const kubePublicUrl = trimSlash(process.env.KUBE_PUBLIC_URL ?? 'https://127.0.0.1:6443');
const nodePortPublicUrl = trimSlash(process.env.NODEPORT_PUBLIC_URL ?? 'http://127.0.0.1:30080');

export const config = {
  port: Number(process.env.PORT ?? 3100),
  /** ブラウザから見た playground の URL */
  playgroundUrl: trimSlash(process.env.PLAYGROUND_URL ?? 'http://localhost:3100'),
  /** ブラウザ (とホストの kubectl) から見た kube-apiserver の URL。トレースにはこちらを記録する */
  kubePublicUrl,
  /** playground サーバーが実際に接続する kube-apiserver の URL (compose 内では https://control-plane:6443) */
  kubeInternalUrl: trimSlash(process.env.KUBE_INTERNAL_URL ?? kubePublicUrl),
  /** demo の NodePort Service (30080) をホストから開く URL */
  nodePortPublicUrl,
  /** playground サーバーから NodePort に接続する URL (compose 内では http://control-plane:30080) */
  nodePortInternalUrl: trimSlash(process.env.NODEPORT_INTERNAL_URL ?? nodePortPublicUrl),
  /** 実験に使う名前空間 (k3s/manifests/playground-seed.yaml で作る) */
  namespace: process.env.DEMO_NAMESPACE ?? 'demo',
  /** k3s が書き出す管理者の kubeconfig。kube-apiserver の CA 証明書をここから読む */
  kubeconfigFile: process.env.KUBECONFIG_FILE ?? fileURLToPath(new URL('../../kubeconfig/kubeconfig.yaml', import.meta.url)),
  /** ノードのラベル・taint を「seed の値に戻す」ときに読む (docker-compose.yml の k3s のフラグと同じ値) */
  seedNodesFile: process.env.SEED_NODES_FILE ?? fileURLToPath(new URL('../../k3s/seed/nodes.json', import.meta.url)),
  staticDir: process.env.STATIC_DIR ?? fileURLToPath(new URL('../dist', import.meta.url)),
};

/** k3s/tokens.csv と同じデモ用の固定トークン (kube-apiserver の --token-auth-file) */
export const TOKENS = {
  admin: process.env.ADMIN_TOKEN ?? 'admin-token',
  alice: process.env.ALICE_TOKEN ?? 'alice-token',
  bob: process.env.BOB_TOKEN ?? 'bob-token',
} as const;

export const USER_AGENT = 'k8s-playground/1.0';

/** 表示用 URL (127.0.0.1:6443 / 127.0.0.1:30080) をサーバーが実際に叩く URL (compose 内部名) に変換する。中継してよい宛先でなければ null */
export function toInternalUrl(url: string): string | null {
  if (url === config.kubePublicUrl || url.startsWith(config.kubePublicUrl + '/')) return config.kubeInternalUrl + url.slice(config.kubePublicUrl.length);
  if (url === config.nodePortPublicUrl || url.startsWith(config.nodePortPublicUrl + '/')) return config.nodePortInternalUrl + url.slice(config.nodePortPublicUrl.length);
  if (url.startsWith(config.kubeInternalUrl + '/') || url.startsWith(config.nodePortInternalUrl + '/')) return url;
  return null;
}

export function toPublicUrl(url: string): string {
  if (url.startsWith(config.kubeInternalUrl + '/') || url === config.kubeInternalUrl) return config.kubePublicUrl + url.slice(config.kubeInternalUrl.length);
  if (url.startsWith(config.nodePortInternalUrl + '/') || url === config.nodePortInternalUrl) return config.nodePortPublicUrl + url.slice(config.nodePortInternalUrl.length);
  return url;
}

/** URL からシーケンス図のレーン名を推定する */
export function laneFor(url: string): string {
  if (url.startsWith(config.nodePortPublicUrl) || url.startsWith(config.nodePortInternalUrl)) return 'nodeport';
  return 'kube-apiserver';
}
