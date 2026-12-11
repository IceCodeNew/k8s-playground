import { useState } from 'react';
import { getObject, useCluster } from '../lib/cluster';
import { send } from '../lib/http';
import { t } from '../lib/i18n';
import { kpath, kubeSpec, RES, webDeployment, webService } from '../lib/kube';
import { Link } from '../lib/router';
import { Button, Callout } from './ui';

/**
 * 前提: デモアプリの Deployment web (と Service web) があること。無ければ「なぜ要るか」と作るボタンを出す。
 * 作るリクエストは playground サーバー経由で送り、トレースに残る (Step 1 で手で送るページもある)
 */
export function RequireWeb({ service = false, why }: { service?: boolean; why: string }) {
  const cluster = useCluster();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasDeploy = !!getObject(cluster, 'Deployment', 'web');
  const hasService = !!getObject(cluster, 'Service', 'web');
  if (hasDeploy && (!service || hasService)) return null;
  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      if (!hasDeploy) {
        const e = await send(kubeSpec({ label: t('前提: Deployment web を作成', 'Prerequisite: create Deployment web', '前提：创建 Deployment web'), method: 'POST', path: kpath(RES.deployments), params: [{ key: 'fieldManager', value: 'playground' }], body: webDeployment() }));
        if ((e.response?.status ?? 0) >= 300) throw new Error(`Deployment: ${e.response?.status} ${e.response?.body.slice(0, 200)}`);
      }
      if (service && !hasService) {
        const e = await send(kubeSpec({ label: t('前提: Service web を作成', 'Prerequisite: create Service web', '前提：创建 Service web'), method: 'POST', path: kpath(RES.services), params: [{ key: 'fieldManager', value: 'playground' }], body: webService() }));
        if ((e.response?.status ?? 0) >= 300) throw new Error(`Service: ${e.response?.status} ${e.response?.body.slice(0, 200)}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const missing = [!hasDeploy && 'Deployment web (whoami × 3)', service && !hasService && 'Service web (NodePort 30080)'].filter(Boolean).join(' + ');
  return (
    <Callout kind="info" title={t('このページの前提', 'Prerequisite for this page', '本页前提')}>
      <p>
        {t('まだありません: ', 'Missing: ', '缺少：')}<code>{missing}</code>{t('. ', '. ', '。')}{why}
      </p>
      <div className="mt-2 flex items-center gap-2">
        <Button small onClick={() => void create()} disabled={busy}>
          {busy ? t('作成中…', 'Creating…', '正在创建…') : t('作る (トレースに残る)', 'Create it (shows up in the trace)', '创建（会出现在 HTTP 跟踪中）')}
        </Button>
        <span className="text-xs">
          {t('中身を見ながら作るなら', 'To build it step by step, see', '如需逐步创建，请参阅')} <Link to="/basics/control-loop">{t('宣言と制御ループ', 'Desired state and control loops', '期望状态与控制回路')}</Link>
        </span>
      </div>
      {error && <div className="mt-1 text-xs text-rose-700">{error}</div>}
    </Callout>
  );
}
