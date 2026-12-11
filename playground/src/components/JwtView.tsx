import { t, tr } from '../lib/i18n';
import { CLAIM_INFO, decodeJwt, fmtEpoch, TIME_CLAIMS } from '../lib/jwt';
import { JsonView } from './JsonView';
import { Badge, Callout, CopyButton, useNow } from './ui';

/** JWT (ServiceAccount トークン) の 3 つの部分とクレームの意味。署名の検証はしない (kube-apiserver が検証する) */
export function JwtView({ raw }: { raw: string }) {
  const now = useNow(1000);
  const jwt = decodeJwt(raw);
  if (!jwt) return <Callout kind="warn">{t('JWT として読めません', 'This cannot be decoded as a JWT', '无法解码为 JWT')}</Callout>;
  const exp = typeof jwt.payload.exp === 'number' ? jwt.payload.exp : undefined;
  const left = exp !== undefined ? Math.round(exp - now / 1000) : undefined;
  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Badge color="violet">alg: {String(jwt.header.alg)}</Badge>
        {typeof jwt.header.kid === 'string' && <Badge>kid: {jwt.header.kid.slice(0, 16)}…</Badge>}
        {left !== undefined && <Badge color={left > 0 ? 'green' : 'red'}>{left > 0 ? t(`残り ${Math.floor(left / 60)} 分`, `${Math.floor(left / 60)} min left`, `剩余 ${Math.floor(left / 60)} 分钟`) : t('期限切れ', 'expired', '已过期')}</Badge>}
        <CopyButton text={raw} />
      </div>
      <div className="rounded-md bg-slate-100 p-2 font-mono text-[11px] break-all">
        <span className="text-rose-600">{jwt.parts[0]}</span>.<span className="text-violet-600">{jwt.parts[1]}</span>.<span className="text-sky-600">{jwt.parts[2]}</span>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <div>
          <div className="mb-1 font-semibold text-slate-600">{t('ヘッダー', 'Header', 'Header')}</div>
          <JsonView value={jwt.header} />
        </div>
        <div>
          <div className="mb-1 font-semibold text-slate-600">{t('ペイロード (クレーム)', 'Payload (claims)', 'Payload（claims）')}</div>
          <JsonView value={jwt.payload} />
        </div>
      </div>
      <table className="w-full">
        <tbody>
          {Object.entries(jwt.payload).map(([k, v]) => (
            <tr key={k} className="border-b border-slate-100 align-top">
              <td className="w-32 py-1 pr-2 font-mono font-semibold">{k}</td>
              <td className="py-1 pr-2 font-mono break-all">{TIME_CLAIMS[k] && typeof v === 'number' ? `${v} (${fmtEpoch(v)})` : typeof v === 'object' ? JSON.stringify(v) : String(v)}</td>
              <td className="w-[40%] py-1 text-slate-500">{CLAIM_INFO[k] && tr(CLAIM_INFO[k])}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
