import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Note, Page, Related, Section, Select, Step } from '../components/ui';
import { getObject, listOf, podReady, podRestarts, podStatusText, useCluster } from '../lib/cluster';
import { responseJson, send, type RequestSpec } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { authRows, kpath, kubeSpec, podProxyUrl, RES, serviceProxyUrl, webDeployment, type Manifest } from '../lib/kube';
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
    headers: [...authRows('admin'), { key: 'Content-Type', value: 'text/plain', hint: t('whoami は本文の数字をそのまま /health のステータスにする', 'whoami uses the number in the body as the /health status', 'whoami 使用请求体中的数字作为 /health 的状态码') }],
    body: code,
  };
}

type Row3 = { aspect: Text; readiness: Text; liveness: Text };

const COMPARE: Row3[] = [
  { aspect: { ja: '誰が見るか', en: 'Who probes', 'zh-CN': '由谁探测' }, readiness: { ja: 'そのノードの kubelet', en: 'The kubelet on that node', 'zh-CN': '节点上的 kubelet' }, liveness: { ja: 'そのノードの kubelet', en: 'The kubelet on that node', 'zh-CN': '节点上的 kubelet' } },
  {
    aspect: { ja: '失敗したら', en: 'On failure', 'zh-CN': '失败后' },
    readiness: { ja: 'Pod の Ready condition を False にする。コンテナはそのまま動き続ける (RESTARTS 0)', en: 'Sets the Pod’s Ready condition to False. The container keeps running (RESTARTS 0)', 'zh-CN': '将 Pod 的 Ready 状况设为 False。容器继续运行（RESTARTS 0）' },
    liveness: { ja: 'コンテナを止めて作り直す (restartCount が増える)', en: 'Kills and restarts the container (restartCount goes up)', 'zh-CN': '停止并重启容器（restartCount 增加）' },
  },
  {
    aspect: { ja: 'その結果', en: 'Consequence', 'zh-CN': '结果' },
    readiness: { ja: 'endpointslice-controller が EndpointSlice の ready を false にし、Service のトラフィックが来なくなる', en: 'endpointslice-controller sets ready:false in the EndpointSlice and Service traffic stops arriving', 'zh-CN': 'endpointslice-controller 将 EndpointSlice 中的 ready 设为 false，Service 不再向该 Pod 转发流量' },
    liveness: { ja: 'メモリ上の状態は消える (whoami の /health も 200 に戻る)', en: 'In-memory state is lost (whoami’s /health is 200 again)', 'zh-CN': '内存中的状态丢失（whoami 的 /health 也恢复为 200）' },
  },
  {
    aspect: { ja: 'よくある間違い', en: 'Typical mistakes', 'zh-CN': '常见错误' },
    readiness: { ja: '依存先 (DB など) の確認を入れて、依存先が落ちると全 Pod が一斉に外れる', en: 'Checking a dependency (a DB …) so that every Pod drops out at once when it goes down', 'zh-CN': '在就绪探针中检查依赖项（如数据库）。依赖项故障时，所有 Pod 都会同时停止接收 Service 流量。' },
    liveness: { ja: '起動が遅いアプリに短すぎる閾値を付けて再起動を繰り返す / readiness と同じ重い確認を入れる', en: 'Thresholds too short for a slow-starting app, causing restart loops / reusing a heavy readiness check', 'zh-CN': '给启动缓慢的应用设置过短的探测时限，导致反复重启。复用开销较大的就绪探测也是常见错误。' },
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
          { from: 'browser', to: 'kube-apiserver', label: t(`Service web 経由 ${i + 1}/6`, `Through Service web ${i + 1}/6`, `通过 Service web 发送请求（${i + 1}/6）`), method: 'GET', url: serviceProxyUrl('web', 'http', 'api'), headers: authRows('admin') },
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
      await send(kubeSpec({ label: t('Deployment live を削除', 'Delete Deployment live', '删除 Deployment live'), method: 'DELETE', path: kpath(RES.deployments, 'live') }), live.runId);
    } finally {
      setBusy(false);
    }
  };

  const trafficButton = (
    <Button small onClick={() => void sendTraffic()} disabled={trafficBusy || webPods.length === 0}>
      {trafficBusy ? t('送信中…', 'Sending…', '正在发送…') : t('Service 経由で 6 回送る', 'Send 6 requests through the Service', '通过 Service 发送 6 次请求')}
    </Button>
  );

  return (
    <Page
      title={t('readiness と liveness', 'Readiness and liveness', '就绪探针和存活探针')}
      lead={t(
        <>
          <p>
            「Pod が動いている」と「Pod にトラフィックを送ってよい」は別のことです。各ノードの <strong>kubelet</strong> がコンテナにプローブを送ります。
          </p>
          <ul>
            <li>readiness が失敗すれば Pod を Ready から外す</li>
            <li>liveness が失敗すればコンテナを再起動する</li>
          </ul>
          <p>
            Ready が外れたあとトラフィックを止めるのは kubelet ではなく、Pod の condition を watch している endpointslice-controller です。このページでは whoami の /health をわざと失敗させて、その連鎖を見ます。
          </p>
        </>,
        <>
          <p>
            “The Pod is running” and “the Pod may receive traffic” are different things. The <strong>kubelet</strong> on each node probes the containers:
          </p>
          <ul>
            <li>a failing readiness probe takes the Pod out of Ready</li>
            <li>a failing liveness probe restarts the container</li>
          </ul>
          <p>
            Stopping traffic after Ready goes away is not the kubelet’s job but endpointslice-controller’s, which watches Pod conditions. This page makes whoami’s /health fail on purpose and follows that chain.
          </p>
        </>,
        <>
          <p>
            即使 Pod 正在运行，也要通过就绪探测才能接收流量。节点上的 <strong>kubelet</strong> 会检查容器。
          </p>
          <ul>
            <li>就绪探针失败时，kubelet 将 Pod 标记为未就绪</li>
            <li>存活探针失败时，kubelet 会重启容器</li>
          </ul>
          <p>
            endpointslice-controller 监视 Pod 的状况。Pod 未就绪时，它会更新 EndpointSlice，使 Service 不再向该 Pod 转发流量。让 whoami 的 /health 返回失败状态码，观察这些变化。
          </p>
        </>,
      )}
    >
      <RequireWeb service why={t('Service web 経由のトラフィックが、Ready でない Pod を避けるのを見ます。', 'You will watch traffic through Service web avoid Pods that are not Ready.', '观察经由 Service web 的流量如何避开未就绪的 Pod。')} />

      <Step n={1} title={t('トラフィックの基準を取る', 'Take a traffic baseline', '建立流量基线')} done={answers.length > 0}>
        <p className="text-sm text-slate-600">
          {t(
            'API サーバーの Service プロキシは、リクエストごとに Ready な endpoint を 1 つ選んで転送する。6 回送って、どの Pod (hostname = Pod 名) が答えたかを数える。',
            'The API server’s service proxy picks one ready endpoint per request. Send 6 requests and count which Pods (hostname = Pod name) answered.',
            'API 服务器的 Service 代理为每个请求选择一个就绪的端点，再转发请求。发送 6 次请求，统计哪些 Pod（hostname 等于 Pod 名称）作出了响应。',
          )}
        </p>
        <Expectation ok>{t('6 回とも 200。答える Pod はばらつく (ランダムに選ばれる)', 'All 6 return 200. The answering Pods vary (picked at random)', '6 次请求都返回 200。响应的 Pod 会随机变化。')}</Expectation>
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

      <Step n={2} title={t('readiness を失敗させる', 'Make readiness fail', '使就绪探针失败')}>
        {webPods.length > 0 && (
          <Field label={t('対象の Pod', 'Target Pod', '目标 Pod')}>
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
            <>
              POST 返回 200，表示 whoami 已接受请求。随后 kubelet 记录 Unhealthy <code>Readiness probe failed: HTTP probe failed with statuscode: 500</code>，Pod 的 READY 变为 0/1，但仍处于 Running 状态（RESTARTS 0）。Conditions 为 Ready False / ContainersNotReady <code>containers with unready status: [whoami]</code>，EndpointSlice 中该端点变为 ready:false serving:false。再次执行第 1 步时，这个 Pod 不会被选中。
            </>,
          )}
        </Expectation>
        <HttpExchange
          spec={healthSpec(pod, '500')}
          runId={ready.runId}
          disabled={!pod}
          sendLabel={t('/health を 500 にする', 'Make /health return 500', '将 /health 改为返回 500')}
          onResponse={ready.finish}
        />
        <Note>{t('元に戻す: 本文 200 を送ると約 3 秒で Ready に戻る (実測)。', 'To restore: send body 200 and the Pod is Ready again within about 3 s (measured).', '发送以 200 为请求体的请求后，实测 Pod 约 3 秒恢复 Ready。')}</Note>
        <HttpExchange
          spec={healthSpec(pod, '200')}
          runId={ready.runId}
          disabled={!pod}
          sendLabel={t('/health を 200 に戻す', 'Restore /health to 200', '将 /health 恢复为 200')}
          onResponse={ready.finish}
        />
        {ready.last && (
          <ResultSummary entry={ready.last.entry} expectOk>
            {t('HTTP の 200 は「whoami が値を覚えた」だけ。kubelet が次のプローブ (2 秒ごと) で気づくのを下の表で待つ。', 'The HTTP 200 only means whoami stored the value. Wait for the kubelet’s next probe (every 2 s) in the table below.', 'HTTP 200 只说明 whoami 保存了该值。kubelet 每 2 秒探测一次，可在下方表格查看下一次探测的结果。')}
          </ResultSummary>
        )}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('Pod と EndpointSlice (ライブ)', 'Pods and EndpointSlice (live)', 'Pod 与 EndpointSlice（实时）')}</h3>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="py-1 pr-2">Pod</th>
                <th className="py-1 pr-2">READY</th>
                <th className="py-1 pr-2">STATUS</th>
                <th className="py-1 pr-2">RESTARTS</th>
                <th className="py-1 pr-2">{t('Ready condition', 'Ready condition', 'Ready 状况')}</th>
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
          <span className="text-xs text-slate-500">{t('← もう一度送って、外れた Pod が答えないことを確かめる', '← send again and check the unready Pod never answers', '再次发送，确认未就绪的 Pod 不再响应')}</span>
        </div>
        {ready.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action', '本次操作的时序图')}>
            <SequenceDiagram entries={ready.entries} />
          </Section>
        )}
        {ready.last && <ChangeFeed since={ready.last.since} kinds={['Pod', 'EndpointSlice', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '请求发出后通过监视观察到的变化')} />}
      </Step>

      <Step n={3} title={t('liveness を失敗させる (Deployment live)', 'Make liveness fail (Deployment live)', '使存活探针失败（Deployment live）')} done={(liveStatus?.restartCount ?? 0) > 0}>
        <p className="text-sm text-slate-600">
          {t(
            'web とは別に、1 レプリカの Deployment live を作る。livenessProbe は httpGet /health (2 秒ごと、3 回失敗で再起動)、readinessProbe は TCP 接続だけを見る。',
            'Create a separate one-replica Deployment live. Its livenessProbe is httpGet /health (every 2 s, restart after 3 failures); its readinessProbe only checks a TCP connection.',
            '另外创建一个单副本 Deployment live。livenessProbe 为 httpGet /health（每 2 秒一次，连续失败 3 次后重启），readinessProbe 仅检查 TCP 连接。',
          )}
        </p>
        <Expectation ok>{t('201 Created', '201 Created', '201 Created')}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t('Deployment live を作成', 'Create Deployment live', '创建 Deployment live'), method: 'POST', path: kpath(RES.deployments), params: [{ key: 'fieldManager', value: 'playground' }], body: liveManifest() })}
          runId={live.runId}
          disabled={!!liveDeploy}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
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
            <>
              POST 返回 200。kubelet 记录 Unhealthy <code>Liveness probe failed: HTTP probe failed with statuscode: 503</code>，约 4 秒后记录 Killing <code>Container whoami failed liveness probe, will be restarted</code>。restartCount 变为 1，lastState.terminated 为 exitCode 2 / reason Error。重启后的容器 /health 恢复为 200，因为 whoami 只把值保存在内存中。
            </>,
          )}
        </Expectation>
        <HttpExchange spec={healthSpec(livePodName, '503')} runId={live.runId} disabled={!livePodName} sendLabel={t('/health を 503 にする', 'Make /health return 503', '将 /health 改为返回 503')} onResponse={live.finish} />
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
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'live'} title={t('app=live の Pod (ライブ)', 'Pods with app=live (live)', '带有 app=live 标签的 Pod（实时）')} showEmptyNodes={false} />
        {live.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action', '本次操作的时序图')}>
            <SequenceDiagram entries={live.entries} />
          </Section>
        )}
        {live.last && <ChangeFeed since={live.last.since} kinds={['Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '请求发出后通过监视观察到的变化')} />}

        <h4 className="text-sm font-semibold">{t('ログを見る: 今のコンテナと、前のコンテナ', 'Read the logs: current and previous container', '查看当前容器和上一个容器的日志')}</h4>
        <Expectation ok>
          {t(
            <>
              tailLines=5 は今のコンテナのログ (<code>Starting up on port 8080</code> など)。previous=true は再起動前のコンテナのログで、<code>Update health check status code [503]</code> が残っている
            </>,
            <>
              tailLines=5 is the current container’s log (<code>Starting up on port 8080</code> …). previous=true is the log of the container before the restart, which still contains <code>Update health check status code [503]</code>
            </>,
            <>
              tailLines=5 获取当前容器的日志（如 <code>Starting up on port 8080</code>）。previous=true 获取重启前容器的日志，其中保留了 <code>Update health check status code [503]</code>。
            </>,
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`${livePodName} のログ`, `Logs of ${livePodName}`, `${livePodName} 的日志`), path: kpath(RES.pods, livePodName || '(none)', 'log'), params: [{ key: 'tailLines', value: '5', hint: t('最後の 5 行だけ', 'only the last 5 lines', '仅最后 5 行') }] })}
          runId={logs.runId}
          disabled={!livePodName}
          sendLabel={t('今のログ (GET)', 'Current log (GET)', '当前日志（GET）')}
          onResponse={logs.finish}
        />
        <HttpExchange
          spec={kubeSpec({
            label: t(`${livePodName} の前のコンテナのログ`, `Previous container log of ${livePodName}`, `${livePodName} 上一个容器的日志`),
            path: kpath(RES.pods, livePodName || '(none)', 'log'),
            params: [{ key: 'previous', value: 'true', hint: t('再起動する前のコンテナのログ (kubectl logs --previous)', 'the log of the container before the restart (kubectl logs --previous)', '重启前容器的日志（kubectl logs --previous）') }],
          })}
          runId={logs.runId}
          disabled={!livePodName}
          sendLabel={t('前のログ (GET)', 'Previous log (GET)', '上一个容器的日志（GET）')}
          onResponse={logs.finish}
        />
        <div>
          <Button small variant="danger" disabled={!liveDeploy || busy} onClick={() => void deleteLive()}>
            {t('Deployment live を削除', 'Delete Deployment live', '删除 Deployment live')}
          </Button>
        </div>
      </Step>

      <Section title={t('readiness と liveness の比較', 'Readiness vs liveness', '就绪探针和存活探针对比')}>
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

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-72 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '处理方法')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">Readiness probe failed: HTTP probe failed with statuscode: 500</td>
                <td className="py-1.5 pr-2">{t('readinessProbe の URL が 200〜399 以外を返した', 'The readinessProbe URL returned something other than 200–399', 'readinessProbe 的 URL 返回了 200 至 399 以外的状态码')}</td>
                <td className="py-1.5">{t('アプリ側を直す。その間 Pod は Service から外れるだけで、再起動はされない', 'Fix the app. Meanwhile the Pod is only removed from the Service, not restarted', '修复应用。在此期间，Pod 只会从 Service 中移除，不会被重启。')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">Readiness probe failed: Get "http://10.42.1.2:8080/health": dial tcp 10.42.1.2:8080: connect: connection refused</td>
                <td className="py-1.5 pr-2">{t('起動直後でまだポートを開いていない (起動時によく出る)', 'Right after start, the port is not open yet (common during startup)', '刚启动时端口尚未开放，启动阶段常见。')}</td>
                <td className="py-1.5">{t('すぐ Ready になるなら問題ない', 'Harmless if the Pod turns Ready soon after', '如果 Pod 随后很快变为 Ready，则没有影响。')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">Liveness probe failed: HTTP probe failed with statuscode: 503</td>
                <td className="py-1.5 pr-2">{t('livenessProbe の URL が失敗を返した', 'The livenessProbe URL returned a failure', 'livenessProbe 探测的 URL 返回了表示失败的状态码')}</td>
                <td className="py-1.5">{t('failureThreshold 回続くとコンテナが再起動される', 'After failureThreshold consecutive failures the container is restarted', '连续失败达到 failureThreshold 次后，容器会被重启。')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono break-all">Container whoami failed liveness probe, will be restarted</td>
                <td className="py-1.5 pr-2">{t('kubelet がコンテナを止める (Killing)', 'The kubelet kills the container (Killing)', 'kubelet 停止容器（Killing）')}</td>
                <td className="py-1.5">{t('原因は前のコンテナのログ (previous=true) に残っている', 'The cause is in the previous container’s log (previous=true)', '原因保留在上一个容器的日志中（previous=true）')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 查看相同的结果')}>
        <ul>
          <li>
            <code>kubectl -n demo get pods -l app=web -w</code> — {t('READY 列が 0/1 になり、STATUS は Running のまま', 'READY turns 0/1 while STATUS stays Running', 'READY 变为 0/1，STATUS 保持 Running')}
          </li>
          <li>
            <code>kubectl -n demo describe pod &lt;pod&gt;</code> — {t('Conditions と Unhealthy の Event', 'Conditions and the Unhealthy Events', '查看 Conditions 和 Unhealthy Event')}
          </li>
          <li>
            <code>kubectl -n demo get endpointslices -l kubernetes.io/service-name=web -o yaml</code>
          </li>
          <li>
            <code>kubectl -n demo logs &lt;pod&gt; --previous</code> — {t('?previous=true と同じ', 'same as ?previous=true', '与 ?previous=true 相同')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/labels/services', label: t('Service と EndpointSlice', 'Services and EndpointSlices', 'Service 与 EndpointSlice'), why: t('endpoint の ready をトラフィックに変えるしくみ', 'how endpoint readiness turns into traffic', '端点的就绪状态如何影响 Service 转发流量') },
          { to: '/workloads/rollout', label: t('ローリングアップデート', 'Rolling updates', '滚动更新'), why: t('ロールアウトは新しい Pod が Ready になるのを待つ', 'rollouts wait for new Pods to become Ready', '滚动更新会等待新 Pod 进入 Ready 状态') },
          { to: '/inspect/events', label: t('Event を読む', 'Reading Events', '查看 Event') },
        ]}
      />
    </Page>
  );
}
