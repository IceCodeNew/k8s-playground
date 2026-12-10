import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Page, Section, Step } from '../components/ui';
import { DEMO_IMAGE } from '../lib/catalog';
import { getObject, listOf, ownerOf, useCluster } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun, type Run, type TraceEntry } from '../lib/trace';

const BAD_IMAGE = 'traefik/whoami:v9.9.9';
const FM = [{ key: 'fieldManager', value: 'playground' }];

type StrategyPreset = { id: string; title: Text; explain: Text; maxSurge: number | string; maxUnavailable: number | string };

/** Step 2 の戦略。どちらも成功する (HTTP は 200)。違いはバーの動き方 */
const STRATEGIES: StrategyPreset[] = [
  {
    id: 'surge',
    title: { ja: 'maxSurge 1 / maxUnavailable 0', en: 'maxSurge 1 / maxUnavailable 0' },
    explain: {
      ja: '先に新しい Pod を 1 つ足してから古い Pod を減らす。合計は一時的に replicas + 1 になり、利用可能な数は replicas を下回らない',
      en: 'Add one new Pod first, then remove an old one. The total briefly becomes replicas + 1 and the available count never drops below replicas',
    },
    maxSurge: 1,
    maxUnavailable: 0,
  },
  {
    id: 'unavailable',
    title: { ja: 'maxSurge 0 / maxUnavailable 1', en: 'maxSurge 0 / maxUnavailable 1' },
    explain: {
      ja: '先に古い Pod を 1 つ減らしてから新しい Pod を足す。合計は replicas を超えないが、一時的に利用可能な数が 1 つ減る',
      en: 'Remove one old Pod first, then add a new one. The total never exceeds replicas, but the available count briefly drops by one',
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
          {strategy?.type ?? '—'} surge {String(strategy?.rollingUpdate?.maxSurge ?? '—')} / unavail {String(strategy?.rollingUpdate?.maxUnavailable ?? '—')}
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
              <Bar label="ready" value={r.status?.readyReplicas ?? 0} max={max} color="bg-emerald-400" />
              <Bar label="available" value={r.status?.availableReplicas ?? 0} max={max} color="bg-emerald-600" />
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
      <ChangeFeed since={run.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />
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
        patchSpec(t('web を初期マニフェストに戻す', 'Restore web to the initial manifest'), {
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
      title={t('ローリングアップデートとロールバック', 'Rolling updates and rollback')}
      lead={t(
        <>
          <p>
            Deployment の Pod テンプレートを変えると、deployment-controller は<strong>新しい ReplicaSet</strong>を作り、新旧 2 つの ReplicaSet の replicas を少しずつ付け替えます。止まらずに入れ替える
            (ローリングアップデート) のは、この「2 つの数を動かす」ループです。
          </p>
          <p>
            このページでは、ReplicaSet ごとの数をバーでライブ表示しながら、新バージョン・戦略の違い・壊れたイメージ・ロールバックを本物のクラスタで試します。ロールバックも特別な命令ではなく、テンプレートを元に戻すだけです。
          </p>
        </>,
        <>
          <p>
            When you change a Deployment’s Pod template, deployment-controller creates a <strong>new ReplicaSet</strong> and gradually shifts replicas from the old ReplicaSet to the new one. A rolling update is
            just this loop moving two numbers.
          </p>
          <p>
            This page shows each ReplicaSet’s counts as live bars while you try a new version, different strategies, a broken image and a rollback on a real cluster. Rolling back is not a special command
            either: you put the template back.
          </p>
        </>,
      )}
    >
      <RequireWeb why={t('このページは Deployment web のテンプレートを書き換えて、ReplicaSet の入れ替わりを見ます。', 'This page rewrites the template of Deployment web and watches the ReplicaSets swap.')} />

      <Section title={t('web の ReplicaSet (ライブ)', 'ReplicaSets of web (live)')} aside={<span className="text-xs text-slate-500">{t('revision の新しい順', 'newest revision first')}</span>}>
        <RolloutPanel />
      </Section>

      <Step n={0} title={t('見える速さにする (minReadySeconds 5)', 'Make it watchable (minReadySeconds 5)')} done={Number(web?.spec?.minReadySeconds ?? 0) >= 5}>
        <p className="text-sm text-slate-600">
          {t(
            'whoami はすぐ起動するので、そのままだとロールアウトは約 2 秒で終わってしまう。minReadySeconds は「Ready になってからこの秒数たって初めて available と数える」設定。5 にすると 3 レプリカの入れ替えに約 16 秒かかり、available が ready より 5 秒遅れて増える (実測)。',
            'whoami starts instantly, so a rollout finishes in about 2 s. minReadySeconds means “count a Pod as available only after it has been Ready this long”. With 5, swapping 3 replicas takes about 16 s and available lags ready by 5 s (measured).',
          )}
        </p>
        <Expectation ok>{t('200。テンプレートは変わらないので新しい ReplicaSet はできない', '200. The template does not change, so no new ReplicaSet appears')}</Expectation>
        <HttpExchange
          spec={patchSpec(t('web に minReadySeconds 5', 'Set minReadySeconds 5 on web'), { spec: { minReadySeconds: 5 } }, CT.merge)}
          runId={s0.runId}
          disabled={!web}
          sendLabel={t('PATCH', 'PATCH')}
          onResponse={s0.finish}
        />
        {s0.last && <ResultSummary entry={s0.last.entry} expectOk />}
      </Step>

      <Step n={1} title={t('✅ 新しいバージョン (v2) を出す', '✅ Ship a new version (v2)')} done={!!s1.last}>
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
          )}
        </Expectation>
        <p className="text-xs text-slate-500">
          {t(
            'Strategic Merge Patch なので containers は name (whoami) をキーにマージされ、image や readinessProbe はそのまま残る。同じボディを merge-patch で送ると containers が丸ごと置き換わり 422 になる。',
            'This is a Strategic Merge Patch, so containers merge by name (whoami) and image and readinessProbe stay. The same body as a merge-patch replaces the whole containers list and returns 422.',
          )}
        </p>
        <HttpExchange spec={patchSpec(t('web を v2 に', 'Roll web to v2'), { spec: { template: templateFor('v2') } })} runId={s1.runId} disabled={!web} sendLabel={t('PATCH', 'PATCH')} onResponse={s1.finish} />
        {s1.last && <ResultSummary entry={s1.last.entry} expectOk />}
        <Trace run={s1} title={t('v2 へのロールアウトのシーケンス図', 'Sequence diagram of the v2 rollout')} />
      </Step>

      <Step n={2} title={t('戦略を変えて入れ替える', 'Swap with a different strategy')}>
        <div className="flex flex-wrap gap-2">
          {STRATEGIES.map((s) => (
            <Button key={s.id} small variant={s.id === strategyId ? 'primary' : 'secondary'} onClick={() => setStrategyId(s.id)}>
              ✅ {tr(s.title)}
            </Button>
          ))}
          <span className="ml-2 text-xs text-slate-500">{t('次のバージョン', 'Next version')}:</span>
          {['v3', 'v4', 'v5'].map((v) => (
            <Button key={v} small variant={v === nextVersion ? 'primary' : 'ghost'} onClick={() => setNextVersion(v)}>
              {v}
            </Button>
          ))}
        </div>
        <Expectation ok>
          {tr(strategy.explain)}
          {t('。200 のあと、上のバーで新旧の数の動き方を比べる (正確な順序は測っていないので、自分の目で確かめる)', '. After the 200, compare how the bars move (the exact sequence was not measured: see for yourself)')}
        </Expectation>
        <HttpExchange
          spec={patchSpec(t(`戦略 ${tr(strategy.title)} で ${nextVersion} に`, `Roll to ${nextVersion} with ${tr(strategy.title)}`), {
            spec: { strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: strategy.maxSurge, maxUnavailable: strategy.maxUnavailable } }, template: templateFor(nextVersion) },
          })}
          runId={s2.runId}
          disabled={!web}
          sendLabel={t('PATCH', 'PATCH')}
          onResponse={s2.finish}
        >
          <p className="text-xs text-slate-500">{t('同じバージョンを 2 回送ってもテンプレートは変わらないので何も起きない。毎回バージョンを変える。', 'Sending the same version twice changes nothing in the template, so nothing happens. Pick a new version each time.')}</p>
        </HttpExchange>
        {s2.last && <ResultSummary entry={s2.last.entry} expectOk />}
        <Trace run={s2} title={t('この入れ替えのシーケンス図', 'Sequence diagram of this swap')} />
      </Step>

      <Step n={3} title={t('❌ 存在しないイメージを出す', '❌ Ship an image that does not exist')}>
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
          )}
        </Expectation>
        <p className="text-xs text-slate-500">
          {t(
            '注: 1 Pod だけ・古い 3 Pod は残る、は既定の戦略 (25% / 25%) で測った結果。Step 2 で戦略を変えたなら、Pod の数は変わりうる。',
            'Note: “only 1 new Pod, old 3 stay” was measured with the default strategy (25% / 25%). If you changed the strategy in Step 2, the counts may differ.',
          )}
        </p>
        <HttpExchange
          spec={patchSpec(t(`web のイメージを ${BAD_IMAGE} に`, `Set web’s image to ${BAD_IMAGE}`), {
            spec: { progressDeadlineSeconds: 15, template: { spec: { containers: [{ name: 'whoami', image: BAD_IMAGE }] } } },
          })}
          runId={s3.runId}
          disabled={!web}
          sendLabel={t('PATCH', 'PATCH')}
          onResponse={s3.finish}
        />
        {s3.last && (
          <ResultSummary entry={s3.last.entry} expectOk>
            {t('HTTP は成功。失敗するのはこのあとの kubelet のイメージ取得と、ロールアウトの進行', 'The HTTP call succeeds. What fails is the kubelet’s image pull afterwards, and the rollout’s progress')}
          </ResultSummary>
        )}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'web'} title={t('app=web の Pod (ライブ)', 'Pods with app=web (live)')} showEmptyNodes={false} />
        <Trace run={s3} title={t('壊れたロールアウトのシーケンス図', 'Sequence diagram of the broken rollout')} />
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('kubelet が書いた Event (実測)', 'Events written by the kubelet (measured)')}</h3>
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

      <Step n={4} title={t('ロールバック (テンプレートを戻す)', 'Roll back (put the template back)')}>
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
          )}
        </Expectation>
        <HttpExchange
          spec={patchSpec(t(`web のイメージを ${DEMO_IMAGE} に戻す`, `Put web’s image back to ${DEMO_IMAGE}`), { spec: { template: { spec: { containers: [{ name: 'whoami', image: DEMO_IMAGE }] } } } })}
          runId={s4.runId}
          disabled={!web}
          sendLabel={t('PATCH', 'PATCH')}
          onResponse={s4.finish}
        />
        {s4.last && <ResultSummary entry={s4.last.entry} expectOk />}
        <Trace run={s4} title={t('ロールバックのシーケンス図', 'Sequence diagram of the rollback')} />
        <Callout kind="tip" title={t('kubectl rollout undo は何をするか', 'What kubectl rollout undo does')}>
          {t(
            'kubectl rollout undo は、指定した (既定は 1 つ前の) revision の ReplicaSet から Pod テンプレートを読み、Deployment のテンプレートにコピーして書き戻す。つまりここで手でやったのと同じ「テンプレートを戻す」で、そのあとの入れ替えはいつもの deployment-controller のループ。',
            'kubectl rollout undo reads the Pod template from the ReplicaSet of the chosen revision (the previous one by default) and copies it back into the Deployment’s template. It is the same “put the template back” you just did by hand; the swap afterwards is the usual deployment-controller loop.',
          )}
        </Callout>
      </Step>

      <Section title={t('片付け', 'Clean up')}>
        <Card>
          <p className="mb-2 text-sm text-slate-600">
            {t(
              'web をこの playground の初期マニフェスト (v1 テンプレート、minReadySeconds なし、progressDeadlineSeconds 600、戦略 25% / 25%) に戻す。テンプレートが v1 に戻るので、もう一度ロールアウトが走る。',
              'Restore web to this playground’s initial manifest (v1 template, no minReadySeconds, progressDeadlineSeconds 600, strategy 25% / 25%). The template goes back to v1, so one more rollout runs.',
            )}
          </p>
          <div className="flex items-center gap-2">
            <Button small variant="secondary" disabled={!web || busy} onClick={() => void cleanup()}>
              {busy ? t('送信中…', 'Sending…') : t('初期マニフェストに戻す', 'Restore the initial manifest')}
            </Button>
            {cleanupMsg && <span className="font-mono text-xs">{cleanupMsg}</span>}
          </div>
        </Card>
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-48 py-1 pr-2">{t('エラー', 'Error')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">ErrImagePull / ImagePullBackOff</td>
                <td className="py-1.5 pr-2 font-mono break-all">docker.io/traefik/whoami:v9.9.9: not found</td>
                <td className="py-1.5">{t('イメージ名・タグを直す、またはテンプレートを戻す (ロールバック)', 'Fix the image name / tag, or put the template back (roll back)')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">Progressing False ProgressDeadlineExceeded</td>
                <td className="py-1.5 pr-2 font-mono break-all">ReplicaSet "web-69ffbd8d95" has timed out progressing.</td>
                <td className="py-1.5">{t('progressDeadlineSeconds の間に新しい ReplicaSet が進まなかった。自動では戻らないので、原因を直すかロールバックする', 'The new ReplicaSet made no progress within progressDeadlineSeconds. Nothing rolls back automatically: fix the cause or roll back')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">422 Invalid (containers[0].image)</td>
                <td className="py-1.5 pr-2 font-mono break-all">spec.template.spec.containers[0].image: Required value</td>
                <td className="py-1.5">{t('merge-patch は containers 配列を丸ごと置き換える。Strategic Merge Patch (name でマージ) を使う', 'A merge-patch replaces the whole containers list. Use a Strategic Merge Patch (merges by name)')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo set image deploy/web whoami=traefik/whoami:v9.9.9</code> — {t('Step 3 と同じテンプレート変更', 'the same template change as Step 3')}
          </li>
          <li>
            <code>kubectl -n demo rollout status deploy/web</code> — {t('Progressing condition を見て待つ', 'waits on the Progressing condition')}
          </li>
          <li>
            <code>kubectl -n demo rollout history deploy/web</code> — {t('ReplicaSet の revision 注釈の一覧', 'lists the ReplicaSets’ revision annotations')}
          </li>
          <li>
            <code>kubectl -n demo rollout undo deploy/web</code> — {t('1 つ前の revision のテンプレートを書き戻す', 'writes back the previous revision’s template')}
          </li>
          <li>
            <code>kubectl -n demo get rs -l app=web -L version</code>
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/basics/control-loop">{t('宣言と制御ループ', 'Desired state and control loops')}</Link> — {t('Deployment → ReplicaSet → Pod の連鎖', 'the Deployment → ReplicaSet → Pod chain')}
          </li>
          <li>
            <Link to="/workloads/probes">{t('readiness と liveness', 'Readiness and liveness')}</Link> — {t('「Ready」を誰がどう決めるか (ロールアウトはこれを待つ)', 'who decides “Ready” and how (rollouts wait for it)')}
          </li>
          <li>
            <Link to="/basics/writes">{t('書き込みの種類', 'Kinds of writes')}</Link> — {t('merge-patch と Strategic Merge Patch の違い', 'merge-patch vs Strategic Merge Patch')}
          </li>
          <li>
            <Link to="/labels/ownership">{t('所有と養子縁組', 'Ownership and adoption')}</Link> — {t('pod-template-hash ラベルで新旧の Pod を分ける', 'the pod-template-hash label separates old and new Pods')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
