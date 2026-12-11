import type { ReactNode } from 'react';
import { t } from '../lib/i18n';
import { age, listOf, nodeReady, ownerOf, podReady, podRestarts, podStatusText, taintText, useCluster, type K8sObject } from '../lib/cluster';
import { Badge, useNow, type BadgeColor } from './ui';

/** Pod に付く、表示しなくてよいラベル */
const HIDDEN_LABELS: Record<string, true> = { 'pod-template-hash': true, 'topology.kubernetes.io/zone': true };

/** ノードの見出しに出すラベル */
const NODE_LABELS = ['topology.kubernetes.io/zone', 'disktype', 'gpu'];

const BAD_STATUS = /Err|BackOff|Error|CreateContainerConfigError|OOMKilled|Failed|Unknown/;

export function podStatusColor(pod: K8sObject): BadgeColor {
  const s = podStatusText(pod);
  if (s === 'Terminating') return 'slate';
  if (BAD_STATUS.test(s)) return 'red';
  if (s === 'Running') return podReady(pod) ? 'green' : 'amber';
  if (s === 'Completed' || s === 'Succeeded') return 'slate';
  return 'sky';
}

export function PodCard({ pod, dim, ring, onClick }: { pod: K8sObject; dim?: boolean; ring?: boolean; onClick?: () => void }) {
  const owner = ownerOf(pod);
  const labels = Object.entries(pod.metadata.labels ?? {}).filter(([k]) => !HIDDEN_LABELS[k]);
  const restarts = podRestarts(pod);
  const ready = podReady(pod);
  return (
    <button
      type="button"
      onClick={onClick}
      title={pod.metadata.name}
      className={`w-full rounded-md border bg-white px-2 py-1.5 text-left text-[11px] shadow-sm transition-all ${ring ? 'border-indigo-500 ring-2 ring-indigo-300' : 'border-slate-200'} ${dim ? 'opacity-35' : ''} ${onClick ? 'hover:border-indigo-400' : 'cursor-default'}`}
    >
      <div className="flex items-center gap-1.5">
        <span className={`h-2 w-2 shrink-0 rounded-full ${ready ? 'bg-emerald-500' : 'bg-slate-300'}`} title={ready ? t('Ready', 'Ready', '就绪') : t('Not ready', 'Not ready', '未就绪')} />
        <span className="min-w-0 flex-1 truncate font-mono font-semibold text-slate-800">{pod.metadata.name}</span>
        <Badge color={podStatusColor(pod)}>{podStatusText(pod)}</Badge>
      </div>
      <div className="mt-1 flex flex-wrap gap-1">
        {labels.map(([k, v]) => (
          <span key={k} className="rounded bg-slate-100 px-1 font-mono text-[10px] text-slate-600">
            {k}={v}
          </span>
        ))}
      </div>
      <div className="mt-1 flex items-center gap-2 text-[10px] text-slate-500">
        <span className="truncate">{owner ? `${owner.kind} ${owner.name}` : t('持ち主なし (直接作った Pod)', 'no owner (bare Pod)', '无所有者（直接创建的 Pod）')}</span>
        {restarts > 0 && <span className="text-amber-700">↻ {restarts}</span>}
      </div>
    </button>
  );
}

function NodeHeader({ node, now }: { node: K8sObject; now: number }) {
  const ready = nodeReady(node);
  const lease = useCluster().objects[`Lease/kube-node-lease/${node.metadata.name}`];
  const renew = lease?.spec?.renewTime;
  return (
    <div className="space-y-1 rounded-t-md border-b border-slate-200 bg-slate-50 px-2 py-1.5">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <span className={`h-2.5 w-2.5 rounded-full ${ready === 'True' ? 'bg-emerald-500' : ready === 'False' ? 'bg-rose-500' : 'bg-amber-400'}`} />
        <span className="font-mono text-xs font-bold text-slate-800">{node.metadata.name}</span>
        <span className="text-[10px] text-slate-500">Ready={ready}</span>
        {renew && (
          <span className="ml-auto text-[10px] text-slate-400" title={t('Lease (kube-node-lease) の renewTime。kubelet のハートビート', 'Lease (kube-node-lease) renewTime: the kubelet heartbeat', 'kube-node-lease 命名空间中 Lease 的 renewTime。它记录 kubelet 的心跳')}>
            ♥ {age(renew, now)}
          </span>
        )}
      </div>
      <div className="flex flex-wrap gap-1">
        {NODE_LABELS.filter((k) => node.metadata.labels?.[k] !== undefined).map((k) => (
          <span key={k} className="rounded bg-white px-1 font-mono text-[10px] break-all text-slate-600 ring-1 ring-slate-200">
            {k.replace('topology.kubernetes.io/', '')}={node.metadata.labels?.[k]}
          </span>
        ))}
        {node.spec?.unschedulable && <Badge color="amber">SchedulingDisabled</Badge>}
        {(node.spec?.taints ?? [])
          .filter((x) => x.key !== 'node.kubernetes.io/unschedulable')
          .map((x) => (
            <span key={taintText(x)} className="rounded bg-rose-50 px-1 font-mono text-[10px] break-all text-rose-700 ring-1 ring-rose-200">
              {taintText(x).replace('node-role.kubernetes.io/', '')}
            </span>
          ))}
      </div>
    </div>
  );
}

/**
 * ノード × Pod のボード (informer の watch でライブ更新)。
 * filter で出す Pod を絞り、highlight を渡すと合う Pod を枠で囲んで、合わない Pod を薄くする
 */
export function ClusterBoard({
  filter,
  highlight,
  onPodClick,
  title,
  showEmptyNodes = true,
}: {
  filter?: (pod: K8sObject) => boolean;
  highlight?: (pod: K8sObject) => boolean;
  onPodClick?: (pod: K8sObject) => void;
  title?: ReactNode;
  showEmptyNodes?: boolean;
}) {
  const cluster = useCluster();
  const now = useNow(2000);
  const nodes = listOf(cluster, 'Node');
  const pods = listOf(cluster, 'Pod').filter((p) => !filter || filter(p));
  const pending = pods.filter((p) => !p.spec?.nodeName);
  const columns = nodes.filter((n) => showEmptyNodes || pods.some((p) => p.spec?.nodeName === n.metadata.name));
  return (
    <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/60 p-3">
      <div className="flex items-center gap-2 text-xs">
        <span className="font-semibold text-slate-700">{title ?? t('ノードと Pod (ライブ)', 'Nodes and Pods (live)', '节点和 Pod（实时）')}</span>
        <span className={`h-2 w-2 rounded-full ${cluster.connected ? 'bg-emerald-500' : 'bg-rose-500'}`} />
        <span className="text-slate-500">
          {cluster.connected ? t('informer の watch で自動更新', 'auto-updated by the informer’s watch', 'informer 监视资源并自动更新') : t('playground サーバーに再接続中…', 'reconnecting to the playground server…', '正在重新连接 playground 服务器…')}
        </span>
        <span className="ml-auto text-slate-400">
          {t('Pods: ', 'Pods: ', 'Pod：')}{pods.length}
          {highlight ? ` · ${t('合う: ', 'matching: ', '匹配：')}${pods.filter(highlight).length}` : ''}
        </span>
      </div>
      <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${columns.length + (pending.length ? 1 : 0)}, minmax(0, 1fr))` }}>
        {columns.map((n) => {
          const onNode = pods.filter((p) => p.spec?.nodeName === n.metadata.name);
          return (
            <div key={n.metadata.name} className="min-w-0 rounded-md border border-slate-200">
              <NodeHeader node={n} now={now} />
              <div className="space-y-1.5 p-1.5">
                {onNode.length === 0 && <div className="py-2 text-center text-[10px] text-slate-400">{t('(Pod なし)', '(no Pods)', '（无 Pod）')}</div>}
                {onNode.map((p) => (
                  <PodCard key={p.metadata.name} pod={p} ring={highlight?.(p)} dim={highlight ? !highlight(p) : false} onClick={onPodClick ? () => onPodClick(p) : undefined} />
                ))}
              </div>
            </div>
          );
        })}
        {pending.length > 0 && (
          <div className="min-w-0 rounded-md border border-dashed border-amber-300 bg-amber-50/40">
            <div className="border-b border-amber-200 px-2 py-1.5 text-xs font-bold text-amber-800">{t('未スケジュール (Pending)', 'Unscheduled (Pending)', '未调度（Pending）')}</div>
            <div className="space-y-1.5 p-1.5">
              {pending.map((p) => (
                <PodCard key={p.metadata.name} pod={p} ring={highlight?.(p)} dim={highlight ? !highlight(p) : false} onClick={onPodClick ? () => onPodClick(p) : undefined} />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
