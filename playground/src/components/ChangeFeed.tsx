import type { ReactNode } from 'react';
import { useCluster, type Change, type ChangeDetail } from '../lib/cluster';
import { t } from '../lib/i18n';
import { Lane } from './TracePanel';

function detailText(d: ChangeDetail): ReactNode {
  switch (d.what) {
    case 'created':
      return d.owner ? t(`作成 (持ち主 ${d.owner.kind}/${d.owner.name})`, `created (owner ${d.owner.kind}/${d.owner.name})`, `已创建（所有者 ${d.owner.kind}/${d.owner.name}）`) : t('作成', 'created', '已创建');
    case 'deleted':
      return t('削除', 'deleted', '已删除');
    case 'bound':
      return t(`ノード ${d.node} に割り当て (spec.nodeName)`, `bound to node ${d.node} (spec.nodeName)`, `已分配到节点 ${d.node}（spec.nodeName）`);
    case 'ready':
      return `Ready=${d.ready ? 'True' : 'False'}`;
    case 'phase':
      return `phase ${d.from ?? '—'} → ${d.to ?? '—'}`;
    case 'restarts':
      return t(`コンテナを再起動 (${d.count} 回目)`, `container restarted (#${d.count})`, `容器已重启（第 ${d.count} 次）`);
    case 'terminating':
      return t('削除中 (deletionTimestamp が付いた)', 'terminating (deletionTimestamp set)', '正在终止（已设置 deletionTimestamp）');
    case 'labels':
      return `${t('ラベル', 'labels', '标签')} ${[...Object.entries(d.added).map(([k, v]) => `+${k}=${v}`), ...d.removed.map((k) => `-${k}`)].join(' ')}`;
    case 'owner':
      return t(`持ち主 ${d.from ?? '(なし)'} → ${d.to ?? '(なし)'}`, `owner ${d.from ?? '(none)'} → ${d.to ?? '(none)'}`, `所有者 ${d.from ?? '（无）'} → ${d.to ?? '（无）'}`);
    case 'replicas':
      return `replicas ${d.from ?? '—'} → ${d.to ?? '—'}`;
    case 'rsStatus':
      return `ready ${d.ready}/${d.replicas}`;
    case 'deployStatus':
      return `updated ${d.updated} · ready ${d.ready} · available ${d.available} / ${d.replicas}`;
    case 'generation':
      return t(`spec を変更 (generation ${d.from ?? '—'} → ${d.to ?? '—'})`, `spec changed (generation ${d.from ?? '—'} → ${d.to ?? '—'})`, `spec 已更改（generation ${d.from ?? '—'} → ${d.to ?? '—'}）`);
    case 'endpoints':
      return `ready [${d.ready.join(', ')}]${d.notReady.length ? ` · not ready [${d.notReady.join(', ')}]` : ''}`;
    case 'event':
      return (
        <>
          <span className={d.type === 'Warning' ? 'font-semibold text-amber-700' : 'font-semibold'}>{d.reason}</span>: {d.note}
        </>
      );
    case 'nodeReady':
      return `Ready=${d.status}${d.reason ? ` (${d.reason})` : ''}`;
    case 'taints':
      return `taints: ${d.taints.join(', ') || t('(なし)', '(none)', '（无）')}`;
    case 'unschedulable':
      return d.value ? t('cordon (spec.unschedulable=true)', 'cordoned (spec.unschedulable=true)', '已标记为不可调度（spec.unschedulable=true）') : t('uncordon', 'uncordoned', '已取消不可调度标记');
    case 'finalizers':
      return `finalizers: [${d.finalizers.join(', ')}]`;
    case 'status':
      return t('status を更新', 'status updated', 'status 已更新');
    case 'counts':
      return d.text;
    case 'selectedNode':
      return t(`スケジューラがノード ${d.node} を選んだ (volume.kubernetes.io/selected-node)`, `the scheduler picked node ${d.node} (volume.kubernetes.io/selected-node)`, `调度器选择了节点 ${d.node}（volume.kubernetes.io/selected-node）`);
    case 'modified':
      return t('更新', 'modified', '已更新');
  }
}

const TYPE_ICON: Record<Change['type'], string> = { ADDED: '＋', MODIFIED: '✎', DELETED: '✕' };

/**
 * informer の watch で見えた変化のフィード (新しい順)。
 * since (epoch ms) より後だけ、kinds / filter で絞れる。レーン名は Event の reportingController か、変化の中身から推定したもの
 */
export function ChangeFeed({ since, kinds, filter, max = 40, title }: { since?: number; kinds?: string[]; filter?: (c: Change) => boolean; max?: number; title?: ReactNode }) {
  const { changes } = useCluster();
  const list = changes
    .filter((c) => (since === undefined || c.ts >= since) && (!kinds || kinds.includes(c.kind)) && (!filter || filter(c)))
    .slice(-max)
    .reverse();
  const fmt = (ts: number) => new Date(ts).toLocaleTimeString(t('ja-JP', 'en-US', 'zh-CN'), { hour12: false }) + '.' + String(Math.floor(ts) % 1000).padStart(3, '0');
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/60">
      <div className="border-b border-slate-100 px-3 py-2 text-xs font-semibold text-slate-700">
        {title ?? t('watch で見えた変化 (新しい順)', 'Changes seen via watch (newest first)', '监视到的变化（最新在前）')}
        <span className="ml-2 font-normal text-slate-400">{list.length}</span>
      </div>
      <div className="max-h-[360px] overflow-y-auto">
        {list.length === 0 && <div className="px-3 py-3 text-xs text-slate-400">{t('(まだ変化はありません)', '(no changes yet)', '（暂无变化）')}</div>}
        {list.map((c) => (
          <div key={c.id} className="flash flex items-start gap-2 border-b border-slate-50 px-3 py-1.5 text-[11px]">
            <span className="shrink-0 font-mono text-slate-400">{fmt(c.ts)}</span>
            <span className="shrink-0">
              <Lane name={c.actor} />
            </span>
            <span className="shrink-0 text-slate-400">{TYPE_ICON[c.type]}</span>
            <span className="min-w-0 flex-1">
              <span className="font-mono font-semibold text-slate-800">
                {c.kind}/{c.name}
              </span>{' '}
              <span className="text-slate-600">
                {c.details.map((d, i) => (
                  <span key={i}>
                    {i > 0 && ' · '}
                    {detailText(d)}
                  </span>
                ))}
              </span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
