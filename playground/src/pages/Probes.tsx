import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Page, Section, Select, Step } from '../components/ui';
import { getObject, listOf, podReady, podRestarts, podStatusText, useCluster } from '../lib/cluster';
import { responseJson, send, type RequestSpec } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { authRows, kpath, kubeSpec, podProxyUrl, RES, serviceProxyUrl, webDeployment, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun } from '../lib/trace';

/** Deployment live: livenessProbe /health (period 2, failureThreshold 3) と、TCP の readinessProbe */
function liveManifest(): Manifest {
  const m = webDeployment({ name: 'live', replicas: 1, readiness: false, liveness: true });
  const tpl = m.spec?.template as { spec: { containers: Array<Record<string, unknown>> } };
  tpl.spec.containers[0].readinessProbe = { tcpSocket: { port: 'http' }, periodSeconds: 2 };
  return m;
}

/** Pod プロキシで whoami の /health に書く (POST の本文がこれからの GET /health のステータスになる) */
function healthSpec(pod: string, code: string): RequestSpec {
  return {
    from: 'browser',
    to: 'kube-apiserver',
    label: `POST ${pod}/health ${code}`,
    method: 'POST',
    url: podProxyUrl(pod || '(none)', 8080, 'health'),
    headers: [...authRows('admin'), { key: 'Content-Type', value: 'text/plain', hint: t('whoami は本文の数字をそのまま /health のステータスにする', 'whoami uses the number in the body as the /health status') }],
    body: code,
  };
}

type Row3 = { aspect: Text; readiness: Text; liveness: Text };

const COMPARE: Row3[] = [
  { aspect: { ja: '誰が見るか', en: 'Who probes' }, readiness: { ja: 'そのノードの kubelet', en: 'The kubelet on that node' }, liveness: { ja: 'そのノードの kubelet', en: 'The kubelet on that node' } },
  {
    aspect: { ja: '失敗したら', en: 'On failure' },
    readiness: { ja: 'Pod の Ready condition を False にする。コンテナはそのまま動き続ける (RESTARTS 0)', en: 'Sets the Pod’s Ready condition to False. The container keeps running (RESTARTS 0)' },
    liveness: { ja: 'コンテナを止めて作り直す (restartCount が増える)', en: 'Kills and restarts the container (restartCount goes up)' },
  },
  {
    aspect: { ja: 'その結果', en: 'Consequence' },
    readiness: { ja: 'endpointslice-controller が EndpointSlice の ready を false にし、Service のトラフィックが来なくなる', en: 'endpointslice-controller sets ready:false in the EndpointSlice and Service traffic stops arriving' },
    liveness: { ja: 'メモリ上の状態は消える (whoami の /health も 200 に戻る)', en: 'In-memory state is lost (whoami’s /health is 200 again)' },
  },
  {
    aspect: { ja: 'よくある間違い', en: 'Typical mistakes' },
    readiness: { ja: '依存先 (DB など) の確認を入れて、依存先が落ちると全 Pod が一斉に外れる', en: 'Checking a dependency (a DB …) so that every Pod drops out at once when it goes down' },
    liveness: { ja: '起動が遅いアプリに短すぎる閾値を付けて再起動を繰り返す / readiness と同じ重い確認を入れる', en: 'Thresholds too short for a slow-starting app, causing restart loops / reusing a heavy readiness check' },
  },
];

export function Probes() {
  const cluster = useCluster();
  const traffic = useRun();
  const [answers, setAnswers] = useState<string[]>([]);
  const [trafficBusy, setTrafficBusy] = useState(false);
  const ready = useRun();
  const live = useRun();
  const logs = useRun();
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);

  const webPods = listOf(cluster, 'Pod').filter((p) => p.metadata.labels?.app === 'web' && !p.metadata.deletionTimestamp);
  const pod = webPods.some((p) => p.metadata.name === pick) ? pick : (webPods[0]?.metadata.name ?? '');
  const slices = listOf(cluster, 'EndpointSlice').filter((s) => s.metadata.labels?.['kubernetes.io/service-name'] === 'web');
  const endpointOf = (name: string) => slices.flatMap((s) => s.endpoints ?? []).find((e) => e.targetRef?.name === name);
  const liveDeploy = getObject(cluster, 'Deployment', 'live');
  const livePod = listOf(cluster, 'Pod').find((p) => p.metadata.labels?.app === 'live' && !p.metadata.deletionTimestamp);
  const livePodName = livePod?.metadata.name ?? '';
  const liveStatus = livePod?.status?.containerStatuses?.[0];

  const sendTraffic = async () => {
    setTrafficBusy(true);
    const got: string[] = [];
    try {
      let last = null;
      for (let i = 0; i < 6; i++) {
        last = await send(
          { from: 'browser', to: 'kube-apiserver', label: t(`Service web 経由 ${i + 1}/6`, `Through Service web ${i + 1}/6`), method: 'GET', url: serviceProxyUrl('web', 'http', 'api'), headers: authRows('admin') },
          traffic.runId,
        );
        got.push(responseJson<{ hostname?: string }>(last)?.hostname ?? `${last.response?.status ?? last.error}`);
        setAnswers([...got]);
      }
      if (last) traffic.finish(last);
    } finally {
      setTrafficBusy(false);
    }
  };

  const deleteLive = async () => {
    setBusy(true);
    try {
      await send(kubeSpec({ label: t('Deployment live を削除', 'Delete Deployment live'), method: 'DELETE', path: kpath(RES.deployments, 'live') }), live.runId);
    } finally {
      setBusy(false);
    }
  };

  const trafficButton = (
    <Button small onClick={() => void sendTraffic()} disabled={trafficBusy || webPods.length === 0}>
      {trafficBusy ? t('送信中…', 'Sending…') : t('Service 経由で 6 回送る', 'Send 6 requests through the Service')}
    </Button>
  );

  return (
    <Page
      title={t('readiness と liveness', 'Readiness and liveness')}
      lead={t(
        <>
          <p>
            「Pod が動いている」と「Pod にトラフィックを送ってよい」は別のことです。各ノードの <strong>kubelet</strong> がコンテナにプローブを送り、readiness が失敗すれば Pod を Ready から外し、liveness
            が失敗すればコンテナを再起動します。
          </p>
          <p>
            Ready が外れたあとトラフィックを止めるのは kubelet ではなく、Pod の condition を watch している endpointslice-controller です。このページでは whoami の /health をわざと失敗させて、その連鎖を見ます。
          </p>
        </>,
        <>
          <p>
            “The Pod is running” and “the Pod may receive traffic” are different things. The <strong>kubelet</strong> on each node probes the containers: a failing readiness probe takes the Pod out of Ready, a
            failing liveness probe restarts the container.
          </p>
          <p>
            Stopping traffic after Ready goes away is not the kubelet’s job but endpointslice-controller’s, which watches Pod conditions. This page makes whoami’s /health fail on purpose and follows that chain.
          </p>
        </>,
      )}
    >
      <RequireWeb service why={t('Service web 経由のトラフィックが、Ready でない Pod を避けるのを見ます。', 'You will watch traffic through Service web avoid Pods that are not Ready.')} />

      <Step n={1} title={t('トラフィックの基準を取る', 'Take a traffic baseline')} done={answers.length > 0}>
        <p className="text-sm text-slate-600">
          {t(
            'API サーバーの Service プロキシは、リクエストごとに Ready な endpoint を 1 つ選んで転送する。6 回送って、どの Pod (hostname = Pod 名) が答えたかを数える。',
            'The API server’s service proxy picks one ready endpoint per request. Send 6 requests and count which Pods (hostname = Pod name) answered.',
          )}
        </p>
        <Expectation ok>{t('6 回とも 200。答える Pod はばらつく (ランダムに選ばれる)', 'All 6 return 200. The answering Pods vary (picked at random)')}</Expectation>
        <div className="flex flex-wrap items-center gap-2">
          {trafficButton}
          <code className="text-xs text-slate-500">GET {serviceProxyUrl('web', 'http', 'api')}</code>
        </div>
        {answers.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {webPods.map((p) => {
              const n = answers.filter((a) => a === p.metadata.name).length;
              return (
                <Badge key={p.metadata.name} color={n > 0 ? 'green' : 'slate'}>
                  {p.metadata.name}: {n}
                </Badge>
              );
            })}
            {answers
              .filter((a) => !webPods.some((p) => p.metadata.name === a))
              .map((a, i) => (
                <Badge key={i} color="amber">
                  {a}
                </Badge>
              ))}
          </div>
        )}
        {traffic.entries.length > 0 && <SequenceDiagram entries={traffic.entries} />}
      </Step>

      <Step n={2} title={t('❌ readiness を失敗させる', '❌ Make readiness fail')}>
        {webPods.length > 0 && (
          <Field label={t('対象の Pod', 'Target Pod')}>
            <Select value={pod} onChange={setPick} options={webPods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${p.spec?.nodeName ?? 'Pending'})` }))} />
          </Field>
        )}
        <Expectation ok={false}>
          {t(
            <>
              POST は 200 (whoami が受け付けただけ)。そのあと kubelet が Unhealthy <code>Readiness probe failed: HTTP probe failed with statuscode: 500</code> を記録し、Pod は READY 0/1 だが Running のまま
              (RESTARTS 0)。conditions は Ready False / ContainersNotReady <code>containers with unready status: [whoami]</code>、EndpointSlice の endpoint は ready:false serving:false。Step 1
              をもう一度送ると、この Pod は選ばれない
            </>,
            <>
              The POST returns 200 (whoami merely accepted it). Then the kubelet records Unhealthy <code>Readiness probe failed: HTTP probe failed with statuscode: 500</code>; the Pod is READY 0/1 but still Running
              (RESTARTS 0). Conditions become Ready False / ContainersNotReady <code>containers with unready status: [whoami]</code> and the EndpointSlice endpoint turns ready:false serving:false. Re-run Step 1 and this
              Pod is never picked
            </>,
          )}
        </Expectation>
        <HttpExchange
          spec={healthSpec(pod, '500')}
          runId={ready.runId}
          disabled={!pod}
          sendLabel={t('/health を 500 にする', 'Make /health return 500')}
          onResponse={ready.finish}
        />
        <p className="text-xs text-slate-500">{t('元に戻す: 本文 200 を送ると約 3 秒で Ready に戻る (実測)。', 'To restore: send body 200 and the Pod is Ready again within about 3 s (measured).')}</p>
        <HttpExchange
          spec={healthSpec(pod, '200')}
          runId={ready.runId}
          disabled={!pod}
          sendLabel={t('/health を 200 に戻す', 'Restore /health to 200')}
          onResponse={ready.finish}
        />
        {ready.last && (
          <ResultSummary entry={ready.last.entry} expectOk>
            {t('HTTP の 200 は「whoami が値を覚えた」だけ。kubelet が次のプローブ (2 秒ごと) で気づくのを下の表で待つ。', 'The HTTP 200 only means whoami stored the value. Wait for the kubelet’s next probe (every 2 s) in the table below.')}
          </ResultSummary>
        )}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('Pod と EndpointSlice (ライブ)', 'Pods and EndpointSlice (live)')}</h3>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="py-1 pr-2">Pod</th>
                <th className="py-1 pr-2">READY</th>
                <th className="py-1 pr-2">STATUS</th>
                <th className="py-1 pr-2">RESTARTS</th>
                <th className="py-1 pr-2">{t('Ready condition', 'Ready condition')}</th>
                <th className="py-1">EndpointSlice</th>
              </tr>
            </thead>
            <tbody>
              {webPods.map((p) => {
                const rc = p.status?.conditions?.find((c) => c.type === 'Ready');
                const ep = endpointOf(p.metadata.name);
                const ok = podReady(p);
                return (
                  <tr key={p.metadata.name} className={`border-b border-slate-100 align-top ${p.metadata.name === pod ? 'bg-indigo-50' : ''}`}>
                    <td className="py-1 pr-2 font-mono">{p.metadata.name}</td>
                    <td className="py-1 pr-2">
                      <Badge color={ok ? 'green' : 'amber'}>{ok ? '1/1' : '0/1'}</Badge>
                    </td>
                    <td className="py-1 pr-2">{podStatusText(p)}</td>
                    <td className="py-1 pr-2">{podRestarts(p)}</td>
                    <td className="py-1 pr-2 font-mono text-[11px]">
                      {rc?.status} {rc?.reason}
                      {rc?.message && <div className="text-slate-500">{rc.message}</div>}
                    </td>
                    <td className="py-1 font-mono text-[11px]">
                      {ep ? `ready:${String(ep.conditions?.ready)} serving:${String(ep.conditions?.serving)}` : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
        <div className="flex flex-wrap items-center gap-2">
          {trafficButton}
          <span className="text-xs text-slate-500">{t('← もう一度送って、外れた Pod が答えないことを確かめる', '← send again and check the unready Pod never answers')}</span>
        </div>
        {ready.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action')}>
            <SequenceDiagram entries={ready.entries} />
          </Section>
        )}
        {ready.last && <ChangeFeed since={ready.last.since} kinds={['Pod', 'EndpointSlice', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
      </Step>

      <Step n={3} title={t('❌ liveness を失敗させる (Deployment live)', '❌ Make liveness fail (Deployment live)')} done={(liveStatus?.restartCount ?? 0) > 0}>
        <p className="text-sm text-slate-600">
          {t(
            'web とは別に、1 レプリカの Deployment live を作る。livenessProbe は httpGet /health (2 秒ごと、3 回失敗で再起動)、readinessProbe は TCP 接続だけを見る。',
            'Create a separate one-replica Deployment live. Its livenessProbe is httpGet /health (every 2 s, restart after 3 failures); its readinessProbe only checks a TCP connection.',
          )}
        </p>
        <Expectation ok>{t('201 Created', '201 Created')}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t('Deployment live を作成', 'Create Deployment live'), method: 'POST', path: kpath(RES.deployments), params: [{ key: 'fieldManager', value: 'playground' }], body: liveManifest() })}
          runId={live.runId}
          disabled={!!liveDeploy}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={live.finish}
        />
        <Expectation ok={false}>
          {t(
            <>
              POST は 200。kubelet が Unhealthy <code>Liveness probe failed: HTTP probe failed with statuscode: 503</code> を記録し、約 4 秒後に Killing <code>Container whoami failed liveness probe, will be restarted</code>
              。restartCount は 1、lastState.terminated は exitCode 2 / reason Error。再起動したコンテナの /health は 200 に戻る (whoami は値をメモリに持つだけなので)
            </>,
            <>
              The POST returns 200. The kubelet records Unhealthy <code>Liveness probe failed: HTTP probe failed with statuscode: 503</code> and about 4 s later Killing <code>Container whoami failed liveness probe, will be restarted</code>
              . restartCount becomes 1 and lastState.terminated is exitCode 2 / reason Error. The restarted container’s /health is 200 again (whoami keeps the value only in memory)
            </>,
          )}
        </Expectation>
        <HttpExchange spec={healthSpec(livePodName, '503')} runId={live.runId} disabled={!livePodName} sendLabel={t('/health を 503 にする', 'Make /health return 503')} onResponse={live.finish} />
        {live.last && <ResultSummary entry={live.last.entry} expectOk />}
        {livePod && (
          <Card>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <code className="font-semibold">{livePodName}</code>
              <Badge color={podReady(livePod) ? 'green' : 'amber'}>{podStatusText(livePod)}</Badge>
              <Badge color={(liveStatus?.restartCount ?? 0) > 0 ? 'red' : 'slate'}>restartCount {liveStatus?.restartCount ?? 0}</Badge>
              {liveStatus?.lastState?.terminated && (
                <Badge color="amber">
                  lastState.terminated exitCode {liveStatus.lastState.terminated.exitCode} reason {liveStatus.lastState.terminated.reason}
                </Badge>
              )}
            </div>
          </Card>
        )}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'live'} title={t('app=live の Pod (ライブ)', 'Pods with app=live (live)')} showEmptyNodes={false} />
        {live.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action')}>
            <SequenceDiagram entries={live.entries} />
          </Section>
        )}
        {live.last && <ChangeFeed since={live.last.since} kinds={['Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}

        <h4 className="text-sm font-semibold">{t('ログを見る: 今のコンテナと、前のコンテナ', 'Read the logs: current and previous container')}</h4>
        <Expectation ok>
          {t(
            <>
              tailLines=5 は今のコンテナのログ (<code>Starting up on port 8080</code> など)。previous=true は再起動前のコンテナのログで、<code>Update health check status code [503]</code> が残っている
            </>,
            <>
              tailLines=5 is the current container’s log (<code>Starting up on port 8080</code> …). previous=true is the log of the container before the restart, which still contains <code>Update health check status code [503]</code>
            </>,
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`${livePodName} のログ`, `Logs of ${livePodName}`), path: kpath(RES.pods, livePodName || '(none)', 'log'), params: [{ key: 'tailLines', value: '5', hint: t('最後の 5 行だけ', 'only the last 5 lines') }] })}
          runId={logs.runId}
          disabled={!livePodName}
          sendLabel={t('今のログ (GET)', 'Current log (GET)')}
          onResponse={logs.finish}
        />
        <HttpExchange
          spec={kubeSpec({
            label: t(`${livePodName} の前のコンテナのログ`, `Previous container log of ${livePodName}`),
            path: kpath(RES.pods, livePodName || '(none)', 'log'),
            params: [{ key: 'previous', value: 'true', hint: t('再起動する前のコンテナのログ (kubectl logs --previous)', 'the log of the container before the restart (kubectl logs --previous)') }],
          })}
          runId={logs.runId}
          disabled={!livePodName}
          sendLabel={t('前のログ (GET)', 'Previous log (GET)')}
          onResponse={logs.finish}
        />
        <div>
          <Button small variant="danger" disabled={!liveDeploy || busy} onClick={() => void deleteLive()}>
            {t('Deployment live を削除', 'Delete Deployment live')}
          </Button>
        </div>
      </Step>

      <Section title={t('readiness と liveness の比較', 'Readiness vs liveness')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-32 py-1 pr-2"></th>
                <th className="py-1 pr-2">readinessProbe</th>
                <th className="py-1">livenessProbe</th>
              </tr>
            </thead>
            <tbody>
              {COMPARE.map((r) => (
                <tr key={r.aspect.en} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-2 font-semibold">{tr(r.aspect)}</td>
                  <td className="py-1.5 pr-2">{tr(r.readiness)}</td>
                  <td className="py-1.5">{tr(r.liveness)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-72 py-1 pr-2">{t('エラー', 'Error')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">Readiness probe failed: HTTP probe failed with statuscode: 500</td>
                <td className="py-1.5 pr-2">{t('readinessProbe の URL が 200〜399 以外を返した', 'The readinessProbe URL returned something other than 200–399')}</td>
                <td className="py-1.5">{t('アプリ側を直す。その間 Pod は Service から外れるだけで、再起動はされない', 'Fix the app. Meanwhile the Pod is only removed from the Service, not restarted')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">Readiness probe failed: Get "http://10.42.1.2:8080/health": dial tcp 10.42.1.2:8080: connect: connection refused</td>
                <td className="py-1.5 pr-2">{t('起動直後でまだポートを開いていない (起動時によく出る)', 'Right after start, the port is not open yet (common during startup)')}</td>
                <td className="py-1.5">{t('すぐ Ready になるなら問題ない', 'Harmless if the Pod turns Ready soon after')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">Liveness probe failed: HTTP probe failed with statuscode: 503</td>
                <td className="py-1.5 pr-2">{t('livenessProbe の URL が失敗を返した', 'The livenessProbe URL returned a failure')}</td>
                <td className="py-1.5">{t('failureThreshold 回続くとコンテナが再起動される', 'After failureThreshold consecutive failures the container is restarted')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono break-all">Container whoami failed liveness probe, will be restarted</td>
                <td className="py-1.5 pr-2">{t('kubelet がコンテナを止める (Killing)', 'The kubelet kills the container (Killing)')}</td>
                <td className="py-1.5">{t('原因は前のコンテナのログ (previous=true) に残っている', 'The cause is in the previous container’s log (previous=true)')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo get pods -l app=web -w</code> — {t('READY 列が 0/1 になり、STATUS は Running のまま', 'READY turns 0/1 while STATUS stays Running')}
          </li>
          <li>
            <code>kubectl -n demo describe pod &lt;pod&gt;</code> — {t('Conditions と Unhealthy の Event', 'Conditions and the Unhealthy Events')}
          </li>
          <li>
            <code>kubectl -n demo get endpointslices -l kubernetes.io/service-name=web -o yaml</code>
          </li>
          <li>
            <code>kubectl -n demo logs &lt;pod&gt; --previous</code> — {t('?previous=true と同じ', 'same as ?previous=true')}
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/labels/services">{t('Service と EndpointSlice', 'Services and EndpointSlices')}</Link> — {t('endpoint の ready をトラフィックに変えるしくみ', 'how endpoint readiness turns into traffic')}
          </li>
          <li>
            <Link to="/workloads/rollout">{t('ローリングアップデート', 'Rolling updates')}</Link> — {t('ロールアウトは新しい Pod が Ready になるのを待つ', 'rollouts wait for new Pods to become Ready')}
          </li>
          <li>
            <Link to="/inspect/events">{t('Event を読む', 'Reading Events')}</Link>
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
