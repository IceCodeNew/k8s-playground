import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Note, Page, PresetPicker, Related, Section, Step } from '../components/ui';
import { DEMO_IMAGE } from '../lib/catalog';
import { getObject, listOf, ownerOf, useCluster } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES } from '../lib/kube';
import { useRun, type Run, type TraceEntry } from '../lib/trace';

const BAD_IMAGE = 'traefik/whoami:v9.9.9';
const FM = [{ key: 'fieldManager', value: 'playground' }];

type StrategyPreset = { id: string; title: Text; explain: Text; maxSurge: number | string; maxUnavailable: number | string };

/** Step 2 の戦略。どちらも成功する (HTTP は 200)。違いはバーの動き方 */
const STRATEGIES: StrategyPreset[] = [
  {
    id: 'surge',
    title: { ja: 'maxSurge 1 / maxUnavailable 0', en: 'maxSurge 1 / maxUnavailable 0', 'zh-CN': 'maxSurge 1 / maxUnavailable 0' },
    explain: {
      ja: '先に新しい Pod を 1 つ足してから古い Pod を減らす。合計は一時的に replicas + 1 になり、利用可能な数は replicas を下回らない',
      en: 'Add one new Pod first, then remove an old one. The total briefly becomes replicas + 1 and the available count never drops below replicas',
      'zh-CN': '先添加 1 个新 Pod，再移除 1 个旧 Pod。Pod 总数会暂时达到 replicas + 1，可用数始终至少为 replicas',
    },
    maxSurge: 1,
    maxUnavailable: 0,
  },
  {
    id: 'unavailable',
    title: { ja: 'maxSurge 0 / maxUnavailable 1', en: 'maxSurge 0 / maxUnavailable 1', 'zh-CN': 'maxSurge 0 / maxUnavailable 1' },
    explain: {
      ja: '先に古い Pod を 1 つ減らしてから新しい Pod を足す。合計は replicas を超えないが、一時的に利用可能な数が 1 つ減る',
      en: 'Remove one old Pod first, then add a new one. The total never exceeds replicas, but the available count briefly drops by one',
      'zh-CN': '先移除 1 个旧 Pod，再添加 1 个新 Pod。Pod 总数最多为 replicas，可用数会暂时减少 1 个',
    },
    maxSurge: 0,
    maxUnavailable: 1,
  },
];

function Bar({ label, value, max, color }: { label: string; value: number; max: number; color: string }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div className="flex items-center gap-2 text-[11px]">
      <span className="w-20 shrink-0 text-slate-500">{label}</span>
      <div className="h-2.5 flex-1 rounded bg-slate-100">
        <div className={`h-2.5 rounded ${color} transition-all duration-500`} style={{ width: `${pct}%` }} />
      </div>
      <span className="w-6 text-right font-mono">{value}</span>
    </div>
  );
}

/** web の ReplicaSet ごとの数と、Deployment の conditions (ライブ) */
function RolloutPanel() {
  const cluster = useCluster();
  const web = getObject(cluster, 'Deployment', 'web');
  const rsList = listOf(cluster, 'ReplicaSet')
    .filter((r) => ownerOf(r)?.kind === 'Deployment' && ownerOf(r)?.name === 'web')
    .sort((a, b) => Number(b.metadata.annotations?.['deployment.kubernetes.io/revision'] ?? 0) - Number(a.metadata.annotations?.['deployment.kubernetes.io/revision'] ?? 0));
  if (!web) return null;
  const max = Math.max(4, (web.spec?.replicas ?? 3) + 1);
  const strategy = web.spec?.strategy as { type?: string; rollingUpdate?: { maxSurge?: number | string; maxUnavailable?: number | string } } | undefined;
  const containers = (web.spec?.template as { spec?: { containers?: Array<{ name: string; image?: string; args?: string[] }> } } | undefined)?.spec?.containers ?? [];
  return (
    <Card>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold">Deployment web</span>
        <Badge>replicas {web.spec?.replicas ?? 0}</Badge>
        <Badge>minReadySeconds {String(web.spec?.minReadySeconds ?? 0)}</Badge>
        <Badge>progressDeadlineSeconds {String(web.spec?.progressDeadlineSeconds ?? '—')}</Badge>
        <Badge color="violet">
          {strategy?.type ?? '—'} {t('surge', 'surge', '额外副本上限')} {String(strategy?.rollingUpdate?.maxSurge ?? '—')} / {t('unavail', 'unavail', '不可用副本上限')} {String(strategy?.rollingUpdate?.maxUnavailable ?? '—')}
        </Badge>
        {containers.map((c) => (
          <code key={c.name} className="text-[11px] text-slate-600">
            {c.image} {(c.args ?? []).join(' ')}
          </code>
        ))}
      </div>
      <div className="mb-3 flex flex-wrap gap-2 text-xs">
        {['Available', 'Progressing'].map((type) => {
          const c = web.status?.conditions?.find((x) => x.type === type);
          return (
            <div key={type} className="rounded border border-slate-200 px-2 py-1">
              <Badge color={c?.status === 'True' ? 'green' : c ? 'red' : 'slate'}>
                {type} {c?.status ?? '—'}
              </Badge>{' '}
              <code className="text-[11px]">{c?.reason}</code>
              {c?.message && <div className="font-mono text-[11px] break-all text-slate-600">{c.message}</div>}
            </div>
          );
        })}
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        {rsList.map((r) => {
          const rev = r.metadata.annotations?.['deployment.kubernetes.io/revision'];
          const hist = r.metadata.annotations?.['deployment.kubernetes.io/revision-history'];
          const active = (r.spec?.replicas ?? 0) > 0;
          return (
            <div key={r.metadata.name} className={`rounded border p-2 ${active ? 'border-indigo-300' : 'border-slate-200 opacity-60'}`}>
              <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs">
                <code className="font-semibold">{r.metadata.name}</code>
                <Badge color="indigo">revision {rev ?? '?'}</Badge>
                {hist && <Badge color="amber">revision-history {hist}</Badge>}
                <Badge>version={r.metadata.labels?.version ?? '—'}</Badge>
              </div>
              <Bar label="spec" value={r.spec?.replicas ?? 0} max={max} color="bg-slate-400" />
              <Bar label="status" value={r.status?.replicas ?? 0} max={max} color="bg-sky-400" />
              <Bar label={t('ready', 'ready', '就绪')} value={r.status?.readyReplicas ?? 0} max={max} color="bg-emerald-400" />
              <Bar label={t('available', 'available', '可用')} value={r.status?.availableReplicas ?? 0} max={max} color="bg-emerald-600" />
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function Trace({ run, title }: { run: { last: Run | null; entries: TraceEntry[] }; title: string }) {
  if (!run.last) return null;
  return (
    <>
      {run.entries.length > 0 && (
        <Section title={title}>
          <SequenceDiagram entries={run.entries} />
        </Section>
      )}
      <ChangeFeed since={run.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '请求发出后通过监视观察到的变化')} />
    </>
  );
}

export function Rollout() {
  const cluster = useCluster();
  const web = getObject(cluster, 'Deployment', 'web');
  const s0 = useRun();
  const s1 = useRun();
  const s2 = useRun();
  const s3 = useRun();
  const s4 = useRun();
  const [strategyId, setStrategyId] = useState('surge');
  const strategy = STRATEGIES.find((s) => s.id === strategyId) ?? STRATEGIES[0];
  const [nextVersion, setNextVersion] = useState('v3');
  const [busy, setBusy] = useState(false);
  const [cleanupMsg, setCleanupMsg] = useState<string | null>(null);

  const patchSpec = (label: string, body: unknown, ct: string = CT.strategic) =>
    kubeSpec({ label, method: 'PATCH', path: kpath(RES.deployments, 'web'), contentType: ct, params: FM, body });

  const templateFor = (version: string, image?: string) => ({
    metadata: { labels: { version } },
    spec: { containers: [{ name: 'whoami', ...(image ? { image } : {}), args: ['--port=8080', `--name=${version}`] }] },
  });

  const cleanup = async () => {
    setBusy(true);
    setCleanupMsg(null);
    try {
      const e = await send(
        patchSpec(t('web を初期マニフェストに戻す', 'Restore web to the initial manifest', '将 web 恢复为初始清单'), {
          spec: {
            minReadySeconds: null,
            progressDeadlineSeconds: 600,
            strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } },
            template: { metadata: { labels: { app: 'web', version: 'v1' } }, spec: { containers: [{ name: 'whoami', image: DEMO_IMAGE, args: ['--port=8080', '--name=v1'] }] } },
          },
        }),
      );
      setCleanupMsg(`${e.response?.status ?? e.error ?? ''}`);
    } catch (err) {
      setCleanupMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title={t('ローリングアップデートとロールバック', 'Rolling updates and rollback', '滚动更新与回滚')}
      lead={t(
        <>
          <p>
            Deployment の Pod テンプレートを変えると、deployment-controller は<strong>新しい ReplicaSet</strong>を作り、新旧 2 つの ReplicaSet の replicas を少しずつ付け替えます。止まらずに入れ替える
            (ローリングアップデート) のは、この「2 つの数を動かす」ループです。
          </p>
          <p>このページでは、ReplicaSet ごとの数をバーでライブ表示しながら、本物のクラスタで次を試します。</p>
          <ul>
            <li>新バージョン</li>
            <li>戦略の違い</li>
            <li>壊れたイメージ</li>
            <li>ロールバック — 特別な命令ではなく、テンプレートを元に戻すだけ</li>
          </ul>
        </>,
        <>
          <p>
            When you change a Deployment’s Pod template, deployment-controller creates a <strong>new ReplicaSet</strong> and gradually shifts replicas from the old ReplicaSet to the new one. A rolling update is
            just this loop moving two numbers.
          </p>
          <p>This page shows each ReplicaSet’s counts as live bars while you try, on a real cluster:</p>
          <ul>
            <li>a new version</li>
            <li>different strategies</li>
            <li>a broken image</li>
            <li>a rollback — not a special command either: you put the template back</li>
          </ul>
        </>,
        <>
          <p>
            修改 Deployment 的 Pod 模板后，deployment-controller 会创建<strong>新的 ReplicaSet</strong>，然后逐步减少旧 ReplicaSet 的 replicas，并增加新 ReplicaSet 的 replicas。控制器循环调整这两个数值，让 Pod 在服务持续运行时逐步替换。
          </p>
          <p>在真实集群中操作时，可通过条形图实时查看各 ReplicaSet 的副本数。</p>
          <ul>
            <li>发布新版本</li>
            <li>切换更新策略</li>
            <li>指定无法拉取的镜像</li>
            <li>恢复原模板以回滚</li>
          </ul>
        </>,
      )}
    >
      <RequireWeb why={t('このページは Deployment web のテンプレートを書き換えて、ReplicaSet の入れ替わりを見ます。', 'This page rewrites the template of Deployment web and watches the ReplicaSets swap.', '修改 Deployment web 的模板，观察新旧 ReplicaSet 如何交替。')} />

      <Section title={t('web の ReplicaSet (ライブ)', 'ReplicaSets of web (live)', 'web 的 ReplicaSet（实时）')} aside={<span className="text-xs text-slate-500">{t('revision の新しい順', 'newest revision first', '按 revision 从新到旧排列')}</span>}>
        <RolloutPanel />
      </Section>

      <Step n={0} title={t('見える速さにする (minReadySeconds 5)', 'Make it watchable (minReadySeconds 5)', '放慢更新速度（minReadySeconds 为 5）')} done={Number(web?.spec?.minReadySeconds ?? 0) >= 5}>
        <p className="text-sm text-slate-600">
          {t(
            'whoami はすぐ起動するので、そのままだとロールアウトは約 2 秒で終わってしまう。minReadySeconds は「Ready になってからこの秒数たって初めて available と数える」設定。',
            'whoami starts instantly, so a rollout finishes in about 2 s. minReadySeconds means “count a Pod as available only after it has been Ready this long”.',
            'whoami 启动很快，滚动更新约 2 秒就会结束。minReadySeconds 指定 Pod 连续处于 Ready 状态多少秒后才计为可用。',
          )}
        </p>
        <Note>{t('実測: 5 にすると 3 レプリカの入れ替えに約 16 秒かかり、available が ready より 5 秒遅れて増える。', 'Measured: with 5, swapping 3 replicas takes about 16 s and available lags ready by 5 s.', '实测将该值设为 5 后，替换 3 个副本约需 16 秒，可用数比就绪数晚 5 秒增加。')}</Note>
        <Expectation ok>{t('200。テンプレートは変わらないので新しい ReplicaSet はできない', '200. The template does not change, so no new ReplicaSet appears', '200。模板保持原样，因此不会创建新的 ReplicaSet。')}</Expectation>
        <HttpExchange
          spec={patchSpec(t('web に minReadySeconds 5', 'Set minReadySeconds 5 on web', '将 web 的 minReadySeconds 设为 5'), { spec: { minReadySeconds: 5 } }, CT.merge)}
          runId={s0.runId}
          disabled={!web}
          sendLabel={t('PATCH', 'PATCH', 'PATCH')}
          onResponse={s0.finish}
        />
        {s0.last && <ResultSummary entry={s0.last.entry} expectOk />}
      </Step>

      <Step n={1} title={t('新しいバージョン (v2) を出す', 'Ship a new version (v2)', '发布新版本（v2）')} done={!!s1.last}>
        <Expectation ok>
          {t(
            <>
              200。テンプレートのハッシュが変わるので新しい ReplicaSet (revision 2) ができる。deployment-controller の Event は <code>Scaled up replica set web-… from 0 to 1</code>、<code>Scaled down replica set web-… from 3 to 2</code>
              … の繰り返し。既定の戦略は RollingUpdate maxUnavailable 25% / maxSurge 25% (実測)
            </>,
            <>
              200. The template hash changes, so a new ReplicaSet (revision 2) appears. deployment-controller’s Events repeat <code>Scaled up replica set web-… from 0 to 1</code>, <code>Scaled down replica set web-… from 3 to 2</code>
              … The default strategy is RollingUpdate maxUnavailable 25% / maxSurge 25% (measured)
            </>,
            <>
              返回 200。模板的哈希发生变化，因此会创建新的 ReplicaSet（revision 2）。deployment-controller 反复记录扩缩容 Event，例如 <code>Scaled up replica set web-… from 0 to 1</code> 和 <code>Scaled down replica set web-… from 3 to 2</code>。实测使用默认策略 RollingUpdate，maxUnavailable 为 25%，maxSurge 为 25%。
            </>,
          )}
        </Expectation>
        <Note>
          {t(
            'Strategic Merge Patch なので containers は name (whoami) をキーにマージされ、image や readinessProbe はそのまま残る。同じボディを merge-patch で送ると containers が丸ごと置き換わり 422 になる。',
            'This is a Strategic Merge Patch, so containers merge by name (whoami) and image and readinessProbe stay. The same body as a merge-patch replaces the whole containers list and returns 422.',
            'Strategic Merge Patch 按 name（whoami）合并 containers 条目，保留 image 和 readinessProbe。使用 merge-patch 发送同一请求体会替换整个 containers 列表，API 服务器会返回 422。',
          )}
        </Note>
        <HttpExchange spec={patchSpec(t('web を v2 に', 'Roll web to v2', '将 web 更新到 v2'), { spec: { template: templateFor('v2') } })} runId={s1.runId} disabled={!web} sendLabel={t('PATCH', 'PATCH', 'PATCH')} onResponse={s1.finish} />
        {s1.last && <ResultSummary entry={s1.last.entry} expectOk />}
        <Trace run={s1} title={t('v2 へのロールアウトのシーケンス図', 'Sequence diagram of the v2 rollout', '更新到 v2 的时序图')} />
      </Step>

      <Step n={2} title={t('戦略を変えて入れ替える', 'Swap with a different strategy', '更换策略后滚动更新')}>
        <PresetPicker presets={STRATEGIES.map((s) => ({ id: s.id, ok: true, title: s.title }))} value={strategyId} onChange={setStrategyId} />
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-slate-500">{t('次のバージョン:', 'Next version:', '下一个版本：')}</span>
          {['v3', 'v4', 'v5'].map((v) => (
            <Button key={v} small variant={v === nextVersion ? 'primary' : 'ghost'} onClick={() => setNextVersion(v)}>
              {v}
            </Button>
          ))}
        </div>
        <Expectation ok>
          {tr(strategy.explain)}
          {t('。200 のあと、上のバーで新旧の数の動き方を比べる (正確な順序は測っていないので、自分の目で確かめる)', '. After the 200, compare how the bars move (the exact sequence was not measured: see for yourself)', '。收到 200 响应后，观察上方条形图，比较新旧副本数变化的先后顺序。')}
        </Expectation>
        <HttpExchange
          spec={patchSpec(t(`戦略 ${tr(strategy.title)} で ${nextVersion} に`, `Roll to ${nextVersion} with ${tr(strategy.title)}`, `使用 ${tr(strategy.title)} 策略更新到 ${nextVersion}`), {
            spec: { strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: strategy.maxSurge, maxUnavailable: strategy.maxUnavailable } }, template: templateFor(nextVersion) },
          })}
          runId={s2.runId}
          disabled={!web}
          sendLabel={t('PATCH', 'PATCH', 'PATCH')}
          onResponse={s2.finish}
        >
          <p className="text-xs text-slate-500">{t('同じバージョンを 2 回送ってもテンプレートは変わらないので何も起きない。毎回バージョンを変える。', 'Sending the same version twice changes nothing in the template, so nothing happens. Pick a new version each time.', '连续发送相同版本会保留原模板，从而跳过更新。每次请选择不同的版本。')}</p>
        </HttpExchange>
        {s2.last && <ResultSummary entry={s2.last.entry} expectOk />}
        <Trace run={s2} title={t('この入れ替えのシーケンス図', 'Sequence diagram of this swap', '本次更新的时序图')} />
      </Step>

      <Step n={3} title={t('存在しないイメージを出す (失敗する)', 'Ship an image that does not exist (fails)', '发布不存在的镜像（更新失败）')}>
        <Expectation ok={false}>
          {t(
            <>
              PATCH 自体は 200 (API サーバーはイメージが存在するか確かめない)。新しい ReplicaSet は maxSurge の分 1 Pod だけ作り、古い 3 Pod は Ready のまま。新 Pod は ErrImagePull ↔ ImagePullBackOff を繰り返す。progressDeadlineSeconds
              15 秒後、Progressing が False / ProgressDeadlineExceeded <code>ReplicaSet "web-…" has timed out progressing.</code> になる。Available は True のまま (サービスは止まらない)
            </>,
            <>
              The PATCH itself returns 200 (the API server does not check that the image exists). The new ReplicaSet creates only 1 Pod (maxSurge) and the old 3 Pods stay Ready. The new Pod cycles ErrImagePull ↔
              ImagePullBackOff. After progressDeadlineSeconds (15 s) Progressing turns False / ProgressDeadlineExceeded <code>ReplicaSet "web-…" has timed out progressing.</code> Available stays True (the service keeps running)
            </>,
            <>
              PATCH 返回 200，因为 API 服务器不会检查镜像是否存在。受 maxSurge 限制，新的 ReplicaSet 只创建 1 个 Pod，原有 3 个 Pod 仍处于 Ready 状态。新 Pod 在 ErrImagePull 和 ImagePullBackOff 之间反复切换。达到 progressDeadlineSeconds（15 秒）后，Progressing 变为 False，原因为 ProgressDeadlineExceeded，消息为 <code>ReplicaSet "web-…" has timed out progressing.</code>。Available 仍为 True，服务继续运行。
            </>,
          )}
        </Expectation>
        <Note>
          {t(
            '注: 1 Pod だけ・古い 3 Pod は残る、は既定の戦略 (25% / 25%) で測った結果。Step 2 で戦略を変えたなら、Pod の数は変わりうる。',
            'Note: “only 1 new Pod, old 3 stay” was measured with the default strategy (25% / 25%). If you changed the strategy in Step 2, the counts may differ.',
            '实测使用默认策略（25% / 25%）时只创建 1 个新 Pod，保留原有 3 个 Pod。如果在第 2 步更换过策略，Pod 数量可能不同。',
          )}
        </Note>
        <HttpExchange
          spec={patchSpec(t(`web のイメージを ${BAD_IMAGE} に`, `Set web’s image to ${BAD_IMAGE}`, `将 web 的镜像改为 ${BAD_IMAGE}`), {
            spec: { progressDeadlineSeconds: 15, template: { spec: { containers: [{ name: 'whoami', image: BAD_IMAGE }] } } },
          })}
          runId={s3.runId}
          disabled={!web}
          sendLabel={t('PATCH', 'PATCH', 'PATCH')}
          onResponse={s3.finish}
        />
        {s3.last && (
          <ResultSummary entry={s3.last.entry} expectOk>
            {t('HTTP は成功。失敗するのはこのあとの kubelet のイメージ取得と、ロールアウトの進行', 'The HTTP call succeeds. What fails is the kubelet’s image pull afterwards, and the rollout’s progress', 'HTTP 请求成功。随后 kubelet 无法拉取镜像，滚动更新停滞。')}
          </ResultSummary>
        )}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'web'} title={t('app=web の Pod (ライブ)', 'Pods with app=web (live)', '带有 app=web 标签的 Pod（实时）')} showEmptyNodes={false} />
        <Trace run={s3} title={t('壊れたロールアウトのシーケンス図', 'Sequence diagram of the broken rollout', '更新失败的时序图')} />
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('kubelet が書いた Event (実測)', 'Events written by the kubelet (measured)', 'kubelet 记录的 Event（实测）')}</h3>
          <ul className="space-y-1 font-mono text-[11px] break-all text-slate-700">
            <li>
              <b>Failed</b> Failed to pull image "traefik/whoami:v9.9.9": rpc error: code = NotFound desc = failed to pull and unpack image "docker.io/traefik/whoami:v9.9.9": failed to resolve reference
              "docker.io/traefik/whoami:v9.9.9": docker.io/traefik/whoami:v9.9.9: not found
            </li>
            <li>
              <b>Failed</b> Error: ErrImagePull / Error: ImagePullBackOff
            </li>
            <li>
              <b>BackOff</b> Back-off pulling image "traefik/whoami:v9.9.9"
            </li>
          </ul>
        </Card>
      </Step>

      <Step n={4} title={t('ロールバック (テンプレートを戻す)', 'Roll back (put the template back)', '回滚（恢复模板）')}>
        <Expectation ok>
          {t(
            <>
              200。テンプレートが壊す前と同じになるので、同じハッシュの<strong>古い ReplicaSet が再利用</strong>される (新しく作られない)。その revision が一番新しい番号になり、注釈{' '}
              <code>deployment.kubernetes.io/revision-history</code> に前の番号が残る。壊れた ReplicaSet は 0 に縮む (実測)
            </>,
            <>
              200. The template matches the one before the break, so the <strong>old ReplicaSet with the same hash is reused</strong> (no new one). Its revision becomes the newest number and the annotation{' '}
              <code>deployment.kubernetes.io/revision-history</code> keeps the previous number. The broken ReplicaSet scales to 0 (measured)
            </>,
            <>
              返回 200。模板恢复到更新失败前的内容，控制器会<strong>复用哈希相同的旧 ReplicaSet</strong>。该 ReplicaSet 的 revision 更新为最新编号，注解 <code>deployment.kubernetes.io/revision-history</code> 保留原编号。实测失败的 ReplicaSet 缩容到 0 个副本。
            </>,
          )}
        </Expectation>
        <HttpExchange
          spec={patchSpec(t(`web のイメージを ${DEMO_IMAGE} に戻す`, `Put web’s image back to ${DEMO_IMAGE}`, `将 web 的镜像恢复为 ${DEMO_IMAGE}`), { spec: { template: { spec: { containers: [{ name: 'whoami', image: DEMO_IMAGE }] } } } })}
          runId={s4.runId}
          disabled={!web}
          sendLabel={t('PATCH', 'PATCH', 'PATCH')}
          onResponse={s4.finish}
        />
        {s4.last && <ResultSummary entry={s4.last.entry} expectOk />}
        <Trace run={s4} title={t('ロールバックのシーケンス図', 'Sequence diagram of the rollback', '回滚的时序图')} />
        <Callout kind="tip" title={t('kubectl rollout undo は何をするか', 'What kubectl rollout undo does', 'kubectl rollout undo 的工作原理')}>
          {t(
            'kubectl rollout undo は、指定した (既定は 1 つ前の) revision の ReplicaSet から Pod テンプレートを読み、Deployment のテンプレートにコピーして書き戻す。つまりここで手でやったのと同じ「テンプレートを戻す」で、そのあとの入れ替えはいつもの deployment-controller のループ。',
            'kubectl rollout undo reads the Pod template from the ReplicaSet of the chosen revision (the previous one by default) and copies it back into the Deployment’s template. It is the same “put the template back” you just did by hand; the swap afterwards is the usual deployment-controller loop.',
            'kubectl rollout undo 读取指定 revision（默认是上一个）对应 ReplicaSet 的 Pod 模板，再将它写回 Deployment。这与手动恢复模板的操作相同。之后，deployment-controller 通过常规控制回路替换 Pod。',
          )}
        </Callout>
      </Step>

      <Section title={t('片付け', 'Clean up', '清理')}>
        <Card>
          <p className="mb-2 text-sm text-slate-600">
            {t(
              'web をこの playground の初期マニフェスト (v1 テンプレート、minReadySeconds なし、progressDeadlineSeconds 600、戦略 25% / 25%) に戻す。テンプレートが v1 に戻るので、もう一度ロールアウトが走る。',
              'Restore web to this playground’s initial manifest (v1 template, no minReadySeconds, progressDeadlineSeconds 600, strategy 25% / 25%). The template goes back to v1, so one more rollout runs.',
              '将 web 恢复为本实验的初始清单（v1 模板，无 minReadySeconds，progressDeadlineSeconds 为 600，策略为 25% / 25%）。模板恢复到 v1 后会再触发一次滚动更新。',
            )}
          </p>
          <div className="flex items-center gap-2">
            <Button small variant="secondary" disabled={!web || busy} onClick={() => void cleanup()}>
              {busy ? t('送信中…', 'Sending…', '正在发送…') : t('初期マニフェストに戻す', 'Restore the initial manifest', '恢复初始清单')}
            </Button>
            {cleanupMsg && <span className="font-mono text-xs">{cleanupMsg}</span>}
          </div>
        </Card>
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-48 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '处理方法')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">ErrImagePull / ImagePullBackOff</td>
                <td className="py-1.5 pr-2 font-mono break-all">docker.io/traefik/whoami:v9.9.9: not found</td>
                <td className="py-1.5">{t('イメージ名・タグを直す、またはテンプレートを戻す (ロールバック)', 'Fix the image name / tag, or put the template back (roll back)', '修正镜像名称或标签，或恢复模板以回滚。')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">Progressing False ProgressDeadlineExceeded</td>
                <td className="py-1.5 pr-2 font-mono break-all">ReplicaSet "web-69ffbd8d95" has timed out progressing.</td>
                <td className="py-1.5">{t('progressDeadlineSeconds の間に新しい ReplicaSet が進まなかった。自動では戻らないので、原因を直すかロールバックする', 'The new ReplicaSet made no progress within progressDeadlineSeconds. Nothing rolls back automatically: fix the cause or roll back', '新的 ReplicaSet 在 progressDeadlineSeconds 内没有取得进展。Deployment 不会自动回滚，需要修复故障或手动回滚。')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">422 Invalid (containers[0].image)</td>
                <td className="py-1.5 pr-2 font-mono break-all">spec.template.spec.containers[0].image: Required value</td>
                <td className="py-1.5">{t('merge-patch は containers 配列を丸ごと置き換える。Strategic Merge Patch (name でマージ) を使う', 'A merge-patch replaces the whole containers list. Use a Strategic Merge Patch (merges by name)', 'merge-patch 会替换整个 containers 列表。改用按 name 合并的 Strategic Merge Patch。')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 查看相同的结果')}>
        <ul>
          <li>
            <code>kubectl -n demo set image deploy/web whoami=traefik/whoami:v9.9.9</code> — {t('Step 3 と同じテンプレート変更', 'the same template change as Step 3', '执行与第 3 步相同的模板修改')}
          </li>
          <li>
            <code>kubectl -n demo rollout status deploy/web</code> — {t('Progressing condition を見て待つ', 'waits on the Progressing condition', '监视 Progressing 状况并等待更新完成')}
          </li>
          <li>
            <code>kubectl -n demo rollout history deploy/web</code> — {t('ReplicaSet の revision 注釈の一覧', 'lists the ReplicaSets’ revision annotations', '列出 ReplicaSet 的 revision 注解')}
          </li>
          <li>
            <code>kubectl -n demo rollout undo deploy/web</code> — {t('1 つ前の revision のテンプレートを書き戻す', 'writes back the previous revision’s template', '写回上一个 revision 的模板')}
          </li>
          <li>
            <code>kubectl -n demo get rs -l app=web -L version</code>
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/basics/control-loop', label: t('宣言と制御ループ', 'Desired state and control loops', '期望状态与控制回路'), why: t('Deployment → ReplicaSet → Pod の連鎖', 'the Deployment → ReplicaSet → Pod chain', 'Deployment → ReplicaSet → Pod 的控制关系') },
          { to: '/workloads/probes', label: t('readiness と liveness', 'Readiness and liveness', '就绪探针和存活探针'), why: t('「Ready」を誰がどう決めるか (ロールアウトはこれを待つ)', 'who decides “Ready” and how (rollouts wait for it)', '滚动更新会等待新 Pod 就绪。') },
          { to: '/basics/writes', label: t('書き込みの種類', 'Kinds of writes', '写入方式'), why: t('merge-patch と Strategic Merge Patch の違い', 'merge-patch vs Strategic Merge Patch', '比较 merge-patch 与 Strategic Merge Patch') },
          { to: '/labels/ownership', label: t('所有と養子縁組', 'Ownership and adoption', '属主关系与收养'), why: t('pod-template-hash ラベルで新旧の Pod を分ける', 'the pod-template-hash label separates old and new Pods', 'pod-template-hash 标签用于区分新旧 Pod') },
        ]}
      />
    </Page>
  );
}
