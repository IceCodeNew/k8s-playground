import { useEffect, useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Note, Page, Related, Section, Step, useNow } from '../components/ui';
import { DEMO_IMAGE } from '../lib/catalog';
import { getObject, listOf, podStatusText, useCluster } from '../lib/cluster';
import { send } from '../lib/http';
import { t } from '../lib/i18n';
import { authRows, CT, kpath, kubeSpec, podProxyUrl, RES, type Manifest } from '../lib/kube';
import { useRun } from '../lib/trace';

const CM = 'app-config';
const PODS = ['cm-env', 'cm-vol'];
const FM = [{ key: 'fieldManager', value: 'playground' }];

const CM_ENV: Manifest = {
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { name: 'cm-env', labels: { app: 'cm-demo' } },
  spec: {
    containers: [
      {
        name: 'whoami',
        image: DEMO_IMAGE,
        args: ['--port=8080', '--name=$(GREETING)'],
        ports: [{ name: 'http', containerPort: 8080 }],
        env: [{ name: 'GREETING', valueFrom: { configMapKeyRef: { name: CM, key: 'greeting' } } }],
      },
    ],
  },
};

const CM_VOL: Manifest = {
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { name: 'cm-vol', labels: { app: 'cm-demo' } },
  spec: {
    containers: [
      {
        name: 'reader',
        image: 'busybox:1.37',
        command: ['sh', '-c', 'while true; do echo "$(date +%T) greeting=$(cat /config/greeting)"; sleep 3; done'],
        volumeMounts: [{ name: 'config', mountPath: '/config' }],
      },
    ],
    volumes: [{ name: 'config', configMap: { name: CM } }],
  },
};

export function Config() {
  const cluster = useCluster();
  const now = useNow(1000);
  const s1 = useRun();
  const s2 = useRun();
  const s3 = useRun();
  const s4 = useRun();
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [polling, setPolling] = useState(false);
  const [logText, setLogText] = useState('');
  const [busy, setBusy] = useState(false);
  const secondsSinceUpdate = updatedAt === null ? null : Math.max(0, Math.round((now - updatedAt) / 1000));

  const cm = getObject(cluster, 'ConfigMap', CM);
  const pods = PODS.map((n) => getObject(cluster, 'Pod', n));
  const events = listOf(cluster, 'Event')
    .filter((e) => e.regarding?.kind === 'Pod' && PODS.includes(e.regarding.name ?? '') && (e.type === 'Warning' || e.reason === 'Started'))
    .sort((a, b) => Date.parse(b.eventTime ?? b.deprecatedLastTimestamp ?? b.metadata.creationTimestamp ?? '') - Date.parse(a.eventTime ?? a.deprecatedLastTimestamp ?? a.metadata.creationTimestamp ?? ''))
    .slice(0, 8);
  const volRunning = pods[1]?.status?.phase === 'Running';

  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      void send(kubeSpec({ label: t('cm-vol のログ (3 秒ごと)', 'cm-vol log (every 3 s)', 'cm-vol 日志（每 3 秒）'), path: kpath(RES.pods, 'cm-vol', 'log'), params: [{ key: 'tailLines', value: '3' }] })).then((e) => setLogText(e.response?.body ?? e.error ?? ''));
    }, 3000);
    return () => clearInterval(timer);
  }, [polling]);

  const cleanup = async () => {
    setBusy(true);
    setPolling(false);
    try {
      for (const name of PODS) await send(kubeSpec({ label: t(`Pod ${name} を削除`, `Delete Pod ${name}`, `删除 Pod ${name}`), method: 'DELETE', path: kpath(RES.pods, name), params: [{ key: 'gracePeriodSeconds', value: '0' }] }));
      await send(kubeSpec({ label: t(`ConfigMap ${CM} を削除`, `Delete ConfigMap ${CM}`, `删除 ConfigMap ${CM}`), method: 'DELETE', path: kpath(RES.configmaps, CM) }));
      setUpdatedAt(null);
      setLogText('');
    } finally {
      setBusy(false);
    }
  };

  const podSpec = (m: Manifest) => kubeSpec({ label: t(`Pod ${m.metadata.name} を作成`, `Create Pod ${m.metadata.name}`, `创建 Pod ${m.metadata.name}`), method: 'POST', path: kpath(RES.pods), params: FM, body: m });

  return (
    <Page
      title={t('ConfigMap と名前の参照', 'ConfigMaps and name references', 'ConfigMap 与名称引用')}
      lead={t(
        <>
          <p>
            Pod は ConfigMap を<strong>名前で</strong>参照します。ところが API サーバーは、Pod を作るときにその名前の ConfigMap があるかを確かめません。名前を解決するのは、Pod を動かす段になったノードの{' '}
            <strong>kubelet</strong> です。
          </p>
          <p>
            このページでは、ConfigMap がないまま Pod を 2 つ (環境変数で使う / ファイルとしてマウントする) 作り、あとから ConfigMap を作ると何が起きるか、値を変えるとどちらに届くかを確かめます。
          </p>
        </>,
        <>
          <p>
            A Pod refers to a ConfigMap <strong>by name</strong>. Yet the API server does not check that a ConfigMap with that name exists when you create the Pod. The name is resolved later by the{' '}
            <strong>kubelet</strong> on the node, when it is about to run the Pod.
          </p>
          <p>
            This page creates two Pods (one using the ConfigMap as an environment variable, one mounting it as a file) while the ConfigMap is missing, then creates it, and checks which Pod sees a later change.
          </p>
        </>,
        <>
          <p>
            Pod <strong>按名称</strong>引用 ConfigMap。创建 Pod 时，API 服务器不会检查该名称对应的 ConfigMap 是否存在。节点上的 <strong>kubelet</strong> 准备运行 Pod 时才解析名称。
          </p>
          <p>
            先在 ConfigMap 不存在时创建两个 Pod。一个将配置用作环境变量，另一个将配置挂载为文件。随后创建 ConfigMap，再修改配置值，观察两个 Pod 分别读到什么。
          </p>
        </>,
      )}
    >
      <Card>
        <h3 className="mb-2 text-sm font-semibold">{t('状態 (ライブ)', 'State (live)', '实时状态')}</h3>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>{t(`ConfigMap ${CM}:`, `ConfigMap ${CM}:`, `ConfigMap ${CM}：`)}</span>
          {cm ? <Badge color="green">greeting={cm.data?.greeting ?? '—'}</Badge> : <Badge color="amber">{t('なし', 'missing', '缺失')}</Badge>}
          {PODS.map((n, i) => {
            const p = pods[i];
            const waiting = p?.status?.containerStatuses?.[0]?.state?.waiting;
            return (
              <span key={n} className="inline-flex items-center gap-1">
                <code>{n}</code>
                {p ? <Badge color={p.status?.phase === 'Running' ? 'green' : 'amber'}>{podStatusText(p)}</Badge> : <Badge>{t('なし', 'none', '无')}</Badge>}
                {waiting?.message && <code className="text-[11px] text-rose-700">{waiting.message}</code>}
              </span>
            );
          })}
        </div>
        {events.length > 0 && (
          <ul className="mt-2 space-y-0.5 font-mono text-[11px] break-all text-slate-700">
            {events.map((e) => (
              <li key={e.metadata.name}>
                <Badge color={e.type === 'Warning' ? 'red' : 'green'}>{e.reason}</Badge> {e.regarding?.name}: {e.note}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Step n={1} title={t('環境変数で参照する Pod (ConfigMap はまだない → 起動しない)', 'A Pod that reads it as an env var (no ConfigMap yet → does not start)', '通过环境变量引用 ConfigMap（ConfigMap 尚未创建，Pod 无法启动）')} done={!!pods[0]}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              env GREETING を configMapKeyRef app-config/greeting から取り、args の <code>--name=$(GREETING)</code> で whoami の名前にする。<code>$(VAR)</code> は kubelet がコンテナの env から展開する。
            </>,
            <>
              env GREETING comes from configMapKeyRef app-config/greeting, and the arg <code>--name=$(GREETING)</code> makes it whoami’s name. The kubelet expands <code>$(VAR)</code> from the container’s env.
            </>,
            <>
              环境变量 GREETING 取自 configMapKeyRef 指定的 app-config/greeting。参数 <code>--name=$(GREETING)</code> 将这个值用作 whoami 的名称。kubelet 从容器环境变量中取值，展开 <code>$(VAR)</code>。
            </>,
          )}
        </p>
        <Expectation ok={false}>
          {t(
            <>
              POST は <strong>201</strong> (名前の存在は確かめない)。そのあと kubelet がコンテナを作れず、STATUS は CreateContainerConfigError、state.waiting.message <code>configmap "app-config" not found</code>、Event
              Failed <code>Error: configmap "app-config" not found</code>
            </>,
            <>
              The POST returns <strong>201</strong> (the name is not checked). Then the kubelet cannot create the container: STATUS CreateContainerConfigError, state.waiting.message <code>configmap "app-config" not found</code>, Event
              Failed <code>Error: configmap "app-config" not found</code>
            </>,
            <>
              POST 返回 <strong>201</strong>，因为 API 服务器不会检查引用的名称。随后 kubelet 无法创建容器，STATUS 为 CreateContainerConfigError，state.waiting.message 为 <code>configmap "app-config" not found</code>，并出现 Failed Event <code>Error: configmap "app-config" not found</code>。
            </>,
          )}
        </Expectation>
        <HttpExchange spec={podSpec(CM_ENV)} runId={s1.runId} disabled={!!pods[0]} sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')} onResponse={s1.finish} />
        {s1.last && (
          <ResultSummary entry={s1.last.entry} expectOk>
            {t('HTTP は成功。失敗はこのあとノードで起きる (上の状態を見る)', 'The HTTP call succeeds. The failure happens later on the node (see the state above)', 'HTTP 请求成功。后续故障发生在节点上，可查看上方的实时状态。')}
          </ResultSummary>
        )}
        {s1.entries.length > 0 && <SequenceDiagram entries={s1.entries} />}
      </Step>

      <Step n={2} title={t('ファイルとしてマウントする Pod (起動しない)', 'A Pod that mounts it as a file (does not start)', '将配置挂载为文件（Pod 无法启动）')} done={!!pods[1]}>
        <p className="text-sm text-slate-600">
          {t(
            'busybox が 3 秒ごとに /config/greeting を読んで出力する。ConfigMap は volume config として /config にマウントする。',
            'busybox prints /config/greeting every 3 s. The ConfigMap is mounted at /config as the volume config.',
            'busybox 每 3 秒读取并输出 /config/greeting。ConfigMap 通过名为 config 的卷挂载到 /config。',
          )}
        </p>
        <Expectation ok={false}>
          {t(
            <>
              POST は 201。Pod は ContainerCreating のまま、kubelet の FailedMount <code>MountVolume.SetUp failed for volume "config" : configmap "app-config" not found</code>
            </>,
            <>
              The POST returns 201. The Pod stays ContainerCreating with the kubelet’s FailedMount <code>MountVolume.SetUp failed for volume "config" : configmap "app-config" not found</code>
            </>,
            <>
              POST 返回 201。Pod 停留在 ContainerCreating 状态，kubelet 报告 FailedMount，消息为 <code>MountVolume.SetUp failed for volume "config" : configmap "app-config" not found</code>。
            </>,
          )}
        </Expectation>
        <HttpExchange spec={podSpec(CM_VOL)} runId={s2.runId} disabled={!!pods[1]} sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')} onResponse={s2.finish} />
        {s2.last && <ResultSummary entry={s2.last.entry} expectOk />}
        {s2.entries.length > 0 && <SequenceDiagram entries={s2.entries} />}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'cm-demo'} title={t('app=cm-demo の Pod (ライブ)', 'Pods with app=cm-demo (live)', '带有 app=cm-demo 标签的 Pod（实时）')} showEmptyNodes={false} />
      </Step>

      <Step n={3} title={t('ConfigMap を作る', 'Create the ConfigMap', '创建 ConfigMap')} done={!!cm}>
        <Expectation ok>
          {t(
            '201。だれも Pod を作り直さないが、kubelet が再試行して名前が解決でき、約 12 秒以内に両方の Pod が起動する (実測)。cm-env の whoami は名前 hello を名乗る',
            '201. Nobody recreates the Pods, but the kubelets retry, the name now resolves, and both Pods start within about 12 s (measured). cm-env’s whoami calls itself hello',
            '201。kubelet 重试后找到 ConfigMap，两个 Pod 无需重建即可启动。实测在约 12 秒内启动，cm-env 中的 whoami 返回名称 hello。',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`ConfigMap ${CM} を作成`, `Create ConfigMap ${CM}`, `创建 ConfigMap ${CM}`), method: 'POST', path: kpath(RES.configmaps), params: FM, body: { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: CM }, data: { greeting: 'hello' } } })}
          runId={s3.runId}
          disabled={!!cm}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={s3.finish}
        />
        {s3.last && <ResultSummary entry={s3.last.entry} expectOk />}
        {s3.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action', '本次操作的时序图')}>
            <SequenceDiagram entries={s3.entries} />
          </Section>
        )}
        {s3.last && <ChangeFeed since={s3.last.since} kinds={['Pod', 'ConfigMap', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '请求发出后通过监视观察到的变化')} />}
        <h4 className="text-sm font-semibold">{t('2 つの Pod が見ている値', 'The value each Pod sees', '两个 Pod 各自读到的值')}</h4>
        <HttpExchange
          spec={{ from: 'browser', to: 'kube-apiserver', label: t('cm-env の whoami に聞く', 'Ask cm-env’s whoami', '查询 cm-env 中的 whoami'), method: 'GET', url: podProxyUrl('cm-env', 8080, 'api'), headers: authRows('admin') }}
          runId={s3.runId}
          disabled={pods[0]?.status?.phase !== 'Running'}
          sendLabel={t('cm-env /api (GET)', 'cm-env /api (GET)', 'cm-env /api（GET）')}
        >
          <p className="text-xs text-slate-500">{t('レスポンスの name を見る', 'Look at name in the response', '查看响应中的 name 字段。')}</p>
        </HttpExchange>
        <HttpExchange
          spec={kubeSpec({ label: t('cm-vol のログ', 'cm-vol log', 'cm-vol 日志'), path: kpath(RES.pods, 'cm-vol', 'log'), params: [{ key: 'tailLines', value: '3', hint: t('最後の 3 行だけ', 'only the last 3 lines', '仅最后 3 行') }] })}
          runId={s3.runId}
          disabled={!volRunning}
          sendLabel={t('cm-vol のログ (GET)', 'cm-vol log (GET)', '获取 cm-vol 日志（GET）')}
        />
      </Step>

      <Step n={4} title={t('値を変える (hello → bonjour)', 'Change the value (hello → bonjour)', '修改配置值（从 hello 改为 bonjour）')} done={cm?.data?.greeting === 'bonjour'}>
        <Expectation ok>
          {t(
            '200。cm-env は hello のまま (環境変数はコンテナ起動時に一度だけ決まる)。cm-vol がマウントしているファイルは、少し遅れて bonjour に変わる (実測で 58 秒後の回と、65 秒たってもまだ hello だった回がある。kubelet がファイルを書き直すのを待つ)',
            '200. cm-env still says hello (env vars are fixed once, when the container starts). The file cm-vol mounts changes to bonjour after a delay (one measured run took 58 s; in another it still said hello after 65 s — you wait for the kubelet to rewrite the file)',
            '200。cm-env 仍显示 hello，因为环境变量只在容器启动时设置一次。kubelet 重写挂载文件后，cm-vol 才会读到 bonjour。一次实测耗时 58 秒，另一次经过 65 秒仍读到 hello。',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`${CM} の greeting を bonjour に`, `Set ${CM} greeting to bonjour`, `将 ${CM} 的 greeting 改为 bonjour`), method: 'PATCH', path: kpath(RES.configmaps, CM), contentType: CT.merge, params: FM, body: { data: { greeting: 'bonjour' } } })}
          runId={s4.runId}
          disabled={!cm}
          sendLabel={t('PATCH', 'PATCH', 'PATCH')}
          onResponse={(e) => {
            setUpdatedAt(e.ts);
            s4.finish(e);
          }}
        />
        {s4.last && <ResultSummary entry={s4.last.entry} expectOk />}
        <Card>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Button small variant={polling ? 'danger' : 'secondary'} disabled={!volRunning} onClick={() => setPolling(!polling)}>
              {polling ? t('ログのポーリングを止める', 'Stop polling the log', '停止轮询日志') : t('3 秒ごとにログを取る', 'Poll the log every 3 s', '每 3 秒获取一次日志')}
            </Button>
            {secondsSinceUpdate !== null && (
              <Badge color="violet">
                {t(`更新から: ${secondsSinceUpdate}s`, `Since the update: ${secondsSinceUpdate}s`, `距更新已过 ${secondsSinceUpdate} 秒`)}
              </Badge>
            )}
            <span className="text-slate-500">{t('GET pods/cm-vol/log?tailLines=3 を繰り返す (トレースに残る)', 'repeats GET pods/cm-vol/log?tailLines=3 (shows up in the trace)', '重复发送 GET pods/cm-vol/log?tailLines=3，请求会记录在跟踪面板中。')}</span>
          </div>
          {logText && <pre className="mt-2 rounded bg-slate-900 p-2 font-mono text-[11px] text-slate-100">{logText}</pre>}
        </Card>
        <Note>
          {t(
            'cm-env の whoami に Step 3 でもう一度聞くと、ConfigMap を変えたあとでも hello のまま。新しい値を使わせるには Pod を作り直す。',
            'Ask cm-env’s whoami again in Step 3: it still says hello after the change. To pick up the new value, recreate the Pod.',
            '在第 3 步再次查询 cm-env 中的 whoami。修改 ConfigMap 后，它仍返回 hello。要使用新值，需重建 Pod。',
          )}
        </Note>
        {s4.last && <ChangeFeed since={s4.last.since} kinds={['ConfigMap', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '请求发出后通过监视观察到的变化')} />}
      </Step>

      <Section title={t('片付け', 'Clean up', '清理')}>
        <Card>
          <div className="flex items-center gap-2">
            <Button small variant="danger" disabled={busy || (!cm && pods.every((p) => !p))} onClick={() => void cleanup()}>
              {busy ? t('削除中…', 'Deleting…', '正在删除…') : t('cm-env・cm-vol・app-config を削除', 'Delete cm-env, cm-vol and app-config', '删除 cm-env、cm-vol 和 app-config')}
            </Button>
          </div>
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
                <td className="py-1.5 pr-2 font-mono break-all">CreateContainerConfigError: configmap "app-config" not found</td>
                <td className="py-1.5 pr-2">{t('env の configMapKeyRef が指す ConfigMap がない (kubelet がコンテナ作成時に気づく)', 'The ConfigMap named by an env configMapKeyRef is missing (the kubelet notices when creating the container)', '环境变量的 configMapKeyRef 指向的 ConfigMap 不存在。kubelet 在创建容器时才会发现。')}</td>
                <td className="py-1.5">{t('ConfigMap を作る (名前の綴りを確認)。Pod を作り直さなくても kubelet が再試行する', 'Create the ConfigMap (check the spelling). The kubelet retries without recreating the Pod', '检查名称拼写并创建 ConfigMap。kubelet 会重试，无需重建 Pod。')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono break-all">FailedMount: MountVolume.SetUp failed for volume "config" : configmap "app-config" not found</td>
                <td className="py-1.5 pr-2">{t('volume の configMap.name が指す ConfigMap がない。Pod は ContainerCreating のまま', 'The ConfigMap named by the volume’s configMap.name is missing. The Pod stays ContainerCreating', '卷的 configMap.name 指向的 ConfigMap 不存在。Pod 停留在 ContainerCreating 状态。')}</td>
                <td className="py-1.5">{t('ConfigMap を作る。マウントできた時点でコンテナが起動する', 'Create the ConfigMap. The container starts once the mount succeeds', '创建 ConfigMap。挂载成功后，容器会启动。')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 查看相同的结果')}>
        <ul>
          <li>
            <code>kubectl -n demo create configmap app-config --from-literal=greeting=hello</code>
          </li>
          <li>
            <code>kubectl -n demo get pods -l app=cm-demo</code> — {t('STATUS 列に CreateContainerConfigError / ContainerCreating', 'CreateContainerConfigError / ContainerCreating in STATUS', '在 STATUS 列查看 CreateContainerConfigError 或 ContainerCreating')}
          </li>
          <li>
            <code>kubectl -n demo describe pod cm-vol</code> — {t('FailedMount の Event', 'the FailedMount Event', '查看 FailedMount Event')}
          </li>
          <li>
            <code>kubectl -n demo logs cm-vol --tail=3 -f</code>
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/labels/map', label: t('関係マップ', 'Relation map', '关系图'), why: t('4 種類のつながりのうちの「名前の参照」', '“name references”, one of the four kinds of links', '四种关系中的名称引用') },
          { to: '/workloads/rollout', label: t('ローリングアップデート', 'Rolling updates', '滚动更新'), why: t('Deployment なら、テンプレートを変えると Pod が作り直される', 'with a Deployment, changing the template recreates the Pods', '修改 Deployment 的模板会替换 Pod') },
          { to: '/inspect/events', label: t('Event を読む', 'Reading Events', '查看 Event') },
        ]}
      />
    </Page>
  );
}
