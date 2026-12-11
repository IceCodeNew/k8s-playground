import { useState } from 'react';
import { adminApi } from '../lib/admin';
import { getObject, taintText, useCluster } from '../lib/cluster';
import { config } from '../lib/config';
import { t } from '../lib/i18n';
import { Badge, Button, Card } from './ui';

/**
 * ノードのラベル (playground から変えてよいキーだけ)・taint・cordon を seed (k3s/seed/nodes.json) と比べて、変わっているものを色で示す。
 * 「seed の値に戻す」は playground サーバーが admin として merge patch を送る (トレースに残る)
 */
export function NodeSeedDiff() {
  const cluster = useCluster();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { managedLabels, nodes } = config.seedNodes;
  let changed = 0;
  const rows = nodes.map((seed) => {
    const node = getObject(cluster, 'Node', seed.name);
    const labels = managedLabels.map((k) => {
      const now = node?.metadata.labels?.[k];
      const was = seed.labels[k];
      if (now !== was) changed++;
      return { k, now, was };
    });
    const taintsNow = (node?.spec?.taints ?? []).filter((x) => x.key !== 'node.kubernetes.io/unschedulable').map(taintText);
    const taintsSeed = seed.taints.map((x) => taintText(x));
    const taintsChanged = taintsNow.join() !== taintsSeed.join();
    const cordoned = !!node?.spec?.unschedulable;
    if (taintsChanged) changed++;
    if (cordoned) changed++;
    return { name: seed.name, labels, taintsNow, taintsSeed, taintsChanged, cordoned };
  });
  const reset = async () => {
    setBusy(true);
    setError(null);
    try {
      await adminApi('nodes/reset', 'POST');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-sm font-semibold">{t('ノードの設定 (seed との差分)', 'Node settings (diff against the seed)', '节点设置（与初始设置的差异）')}</h3>
        {changed > 0 ? <Badge color="amber">{t(`${changed} か所変更中`, `${changed} changed`, `${changed} 处改动`)}</Badge> : <Badge color="green">{t('seed のまま', 'as seeded', '与初始设置一致')}</Badge>}
        <span className="ml-auto">
          <Button small variant="secondary" disabled={busy || changed === 0} onClick={() => void reset()}>
            {busy ? t('戻しています…', 'Restoring…', '正在还原…') : t('seed の値に戻す', 'Restore seed values', '还原初始设置')}
          </Button>
        </span>
      </div>
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-slate-200 text-left text-slate-500">
            <th className="w-28 py-1 pr-2">{t('ノード', 'Node', '节点')}</th>
            {managedLabels.map((k) => (
              <th key={k} className="py-1 pr-2 font-mono font-normal">
                {k.replace('topology.kubernetes.io/', '')}
              </th>
            ))}
            <th className="py-1 pr-2">taints</th>
            <th className="w-20 py-1">cordon</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.name} className="border-b border-slate-100 align-top">
              <td className="py-1 pr-2 font-mono font-semibold">{r.name}</td>
              {r.labels.map((l) => (
                <td key={l.k} className={`py-1 pr-2 font-mono whitespace-nowrap ${l.now !== l.was ? 'bg-amber-50 text-amber-800' : ''}`} title={l.now !== l.was ? t(`seed: ${l.was ?? '(なし)'}`, `seed: ${l.was ?? '(none)'}`, `初始值：${l.was ?? '（无）'}`) : undefined}>
                  {l.now ?? '—'}
                </td>
              ))}
              <td className={`py-1 pr-2 font-mono text-[11px] ${r.taintsChanged ? 'bg-amber-50 text-amber-800' : ''}`} title={r.taintsChanged ? `${t('seed: ', 'seed: ', '初始值：')}${r.taintsSeed.join(', ') || '—'}` : undefined}>
                {r.taintsNow.length ? r.taintsNow.map((x) => <div key={x}>{x}</div>) : '—'}
              </td>
              <td className={`py-1 ${r.cordoned ? 'bg-amber-50 font-semibold text-amber-800' : ''}`}>{r.cordoned ? t('cordoned', 'cordoned', '不可调度') : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {error && <div className="mt-2 text-xs text-rose-700">{error}</div>}
    </Card>
  );
}
