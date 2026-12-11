import { t, type Text } from './i18n';

export type DecodedJwt = {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  parts: [string, string, string];
};

const JWT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

export function looksLikeJwt(s: string): boolean {
  return JWT_RE.test(s.trim());
}

function b64urlJson(part: string): Record<string, unknown> {
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))) as Record<string, unknown>;
}

export function decodeJwt(raw: string | undefined | null): DecodedJwt | null {
  if (!raw || !looksLikeJwt(raw)) return null;
  const parts = raw.trim().split('.') as [string, string, string];
  try {
    return { header: b64urlJson(parts[0]), payload: b64urlJson(parts[1]), parts };
  } catch {
    return null;
  }
}

export const TIME_CLAIMS: Record<string, true> = { exp: true, iat: true, nbf: true };

export function fmtEpoch(sec: number): string {
  return new Date(sec * 1000).toLocaleString(t('ja-JP', 'en-US', 'zh-CN'), { hour12: false });
}

/** ServiceAccount トークン (TokenRequest API が発行する JWT) のクレームの意味 */
export const CLAIM_INFO: Record<string, Text> = {
  iss: { ja: '発行者 (kube-apiserver の --service-account-issuer)', en: 'Issuer (the kube-apiserver --service-account-issuer)', 'zh-CN': 'Issuer：kube-apiserver 的 --service-account-issuer' },
  sub: { ja: '主体。system:serviceaccount:<名前空間>:<名前> がそのままユーザー名になる', en: 'Subject. system:serviceaccount:<namespace>:<name> becomes the user name as is', 'zh-CN': 'Subject：system:serviceaccount:<namespace>:<name>，直接作为用户名' },
  aud: { ja: '受け取ってよい相手。既定は kube-apiserver 自身', en: 'Who may accept it. By default, the kube-apiserver itself', 'zh-CN': 'Audience：可以接受该令牌的一方，默认是 kube-apiserver 自身' },
  exp: { ja: '有効期限 (TokenRequest の expirationSeconds、最短 10 分)', en: 'Expiry (TokenRequest expirationSeconds, at least 10 minutes)', 'zh-CN': 'Expiration Time：由 TokenRequest 的 expirationSeconds 决定，最短 10 分钟' },
  iat: { ja: '発行時刻', en: 'Issued at', 'zh-CN': 'Issued At' },
  nbf: { ja: 'この時刻より前は無効', en: 'Not valid before', 'zh-CN': 'Not Before：早于此时间时令牌无效' },
  jti: { ja: 'トークンの ID。SelfSubjectReview の credential-id に出る', en: 'Token ID. Shows up as credential-id in SelfSubjectReview', 'zh-CN': 'JWT ID：SelfSubjectReview 的 credential-id 显示此值' },
  'kubernetes.io': { ja: 'Kubernetes 独自: 名前空間・ServiceAccount (と、Pod に結び付けたなら Pod / ノード)', en: 'Kubernetes-specific: namespace, ServiceAccount (and the Pod / node when bound to a Pod)', 'zh-CN': 'Kubernetes 专用的 claim，包含 namespace 和 serviceaccount。令牌绑定到 Pod 时，还包含 pod 和 node' },
};
