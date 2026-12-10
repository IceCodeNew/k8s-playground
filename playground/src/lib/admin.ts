import { langHeader } from './i18n';

/**
 * playground サーバーの管理用 API (/api/admin/*): seed の取得、demo 名前空間の片付け、ノードを seed に戻す、自作コントローラの開始/停止。
 * path は /api/admin/ より後ろ (例: 'reset', 'controller/start')。失敗したらサーバーの error メッセージで例外にする。
 */
export async function adminApi<T>(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`/api/admin/${path}`, {
    method,
    headers: { ...langHeader(), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = (text ? JSON.parse(text) : undefined) as (T & { error?: string }) | undefined;
  if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
  return json as T;
}
