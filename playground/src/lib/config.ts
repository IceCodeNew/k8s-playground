export type SeedNode = { name: string; role: string; labels: Record<string, string>; taints: Array<{ key: string; value?: string; effect: string }> };

export type AppConfig = {
  /** ブラウザ (とホストの kubectl) から見た kube-apiserver の URL */
  kubeUrl: string;
  /** demo の NodePort Service (30080) をホストから開く URL */
  nodePortUrl: string;
  playgroundUrl: string;
  /** 実験に使う名前空間 */
  namespace: string;
  /** k3s/tokens.csv のデモ用トークン */
  tokens: { admin: string; alice: string; bob: string };
  /** kube-apiserver の gitVersion (v1.37.3+k3s1) */
  version: string | null;
  /** k3s/seed/nodes.json (ノードのラベル・taint の初期値) */
  seedNodes: { managedLabels: string[]; nodes: SeedNode[] };
};

/** /api/config の値。描画前に loadConfig() で埋める */
export const config: AppConfig = {
  kubeUrl: '',
  nodePortUrl: '',
  playgroundUrl: '',
  namespace: 'demo',
  tokens: { admin: '', alice: '', bob: '' },
  version: null,
  seedNodes: { managedLabels: [], nodes: [] },
};

export async function loadConfig(): Promise<void> {
  const res = await fetch('/api/config');
  if (!res.ok) throw new Error(`/api/config → ${res.status}`);
  Object.assign(config, await res.json());
}
