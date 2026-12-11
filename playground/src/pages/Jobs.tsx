import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, FieldList, Note, Page, PresetPicker, Related, Section, Select, Step, useNow } from '../components/ui';
import { age, getObject, listOf, ownerOf, useCluster, type K8sObject } from '../lib/cluster';
import { KIND_INFO } from '../lib/catalog';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, type Manifest } from '../lib/kube';
import { newRunId, useRun } from '../lib/trace';

// このページが demo に作るもの (片付けボタンはこれだけを消す)
const JOB_NAMES = ['job-once', 'job-par', 'job-fail', 'job-ttl'];
const CRON = 'cron-tick';
const MANUAL = 'cron-tick-manual';
const JOB_LABEL = 'batch.kubernetes.io/job-name';

/** このページの Job か (cron-tick が作る cron-tick-<分> と、手で起こした cron-tick-manual も含む) */
const isPageJob = (name: string | undefined) => !!name && (JOB_NAMES.includes(name) || name.startsWith(`${CRON}-`));

function jobManifest(name: string, spec: Record<string, unknown>, command: string, restartPolicy = 'Never'): Manifest {
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name },
    spec: { ...spec, template: { spec: { restartPolicy, terminationGracePeriodSeconds: 1, containers: [{ name: 'work', image: 'busybox:1.37', command: ['sh', '-c', command] }] } } },
  };
}

function cronManifest(o: { schedule?: string; concurrencyPolicy?: string; command?: string } = {}): Manifest {
  return {
    apiVersion: 'batch/v1',
    kind: 'CronJob',
    metadata: { name: CRON },
    spec: {
      schedule: o.schedule ?? '* * * * *',
      ...(o.concurrencyPolicy ? { concurrencyPolicy: o.concurrencyPolicy } : {}),
      successfulJobsHistoryLimit: 2,
      failedJobsHistoryLimit: 1,
      jobTemplate: { spec: { template: { spec: { restartPolicy: 'Never', terminationGracePeriodSeconds: 1, containers: [{ name: 'tick', image: 'busybox:1.37', command: ['sh', '-c', o.command ?? 'date; echo tick'] }] } } } },
    },
  };
}

type Preset = { id: string; ok: boolean; fails?: boolean; title: Text; explain: Text; manifest: () => Manifest };

const WORK = 'echo working; sleep 2; echo done';

const JOB_PRESETS: Preset[] = [
  {
    id: 'once',
    ok: true,
    title: { ja: '順番に 3 回 (job-once)', en: '3 runs in a row (job-once)', 'zh-CN': '连续运行 3 次（job-once）' },
    explain: {
      ja: '201、status は {}。job-controller が Pod を 1 つずつ作る (実測 09:45:37 → :42 → :47)。3 つ成功した 15 秒後に Complete。API サーバーが backoffLimit: 6・selector (controller-uid)・Pod テンプレートのラベルを足して返す',
      en: '201 with status {}. job-controller creates one Pod at a time (measured 09:45:37 → :42 → :47) and the Job is Complete 15 s later after 3 successes. The API server adds backoffLimit: 6, a selector (controller-uid) and Pod template labels',
      'zh-CN': '201，status 为 {}。job-controller 一次创建一个 Pod（实测 09:45:37 → :42 → :47），3 次成功后在 15 秒后 Job 变为 Complete。API 服务器会添加 backoffLimit: 6、标签选择算符（controller-uid）和 Pod 模板标签',
    },
    manifest: () => jobManifest('job-once', { completions: 3, parallelism: 1 }, WORK),
  },
  {
    id: 'par',
    ok: true,
    title: { ja: '3 つ同時に (job-par)', en: '3 at once (job-par)', 'zh-CN': '同时运行 3 个（job-par）' },
    explain: {
      ja: '201。parallelism 3 なので SuccessfulCreate が同じ秒に 3 つ。同じ仕事が 5 秒で Complete (順番だと 15 秒)',
      en: '201. With parallelism 3 there are three SuccessfulCreate in the same second. The same work is Complete in 5 s (15 s in a row)',
      'zh-CN': '201。parallelism 为 3 时，同一秒内出现三次 SuccessfulCreate。同样的工作在 5 秒内完成（连续运行时需 15 秒）',
    },
    manifest: () => jobManifest('job-par', { completions: 3, parallelism: 3 }, WORK),
  },
  {
    id: 'always',
    ok: false,
    title: { ja: 'restartPolicy: Always', en: 'restartPolicy: Always', 'zh-CN': 'restartPolicy: Always' },
    explain: {
      ja: '422 Invalid "spec.template.spec.restartPolicy: Required value: valid values: \"OnFailure\", \"Never\""。終わったら再起動する Pod は「終わる」ことがないので Job には使えない。restartPolicy を省略しても同じ 422',
      en: '422 Invalid "spec.template.spec.restartPolicy: Required value: valid values: \"OnFailure\", \"Never\"". A Pod that restarts when done never finishes, so a Job cannot use it. Omitting restartPolicy gives the same 422',
      'zh-CN': '422 Invalid "spec.template.spec.restartPolicy: Required value: valid values: \\"OnFailure\\", \\"Never\\""。完成后会重启的 Pod 永远不会结束，因此 Job 不能使用。省略 restartPolicy 也会返回相同的 422',
    },
    manifest: () => jobManifest('job-fail', {}, 'echo hi', 'Always'),
  },
  {
    id: 'fail',
    ok: true,
    fails: true,
    title: { ja: '失敗するコマンド (Never, backoffLimit 2)', en: 'Failing command (Never, backoffLimit 2)', 'zh-CN': '失败的命令（Never，backoffLimit 2）' },
    explain: {
      ja: '201 で作られるが Job は失敗する。restartPolicy Never なので失敗のたびに新しい Pod: 0 秒・10 秒後・さらに 20 秒後の 3 つ (= backoffLimit + 1)。約 34 秒後に Warning BackoffLimitExceeded "Job has reached the specified backoff limit"、conditions は FailureTarget と Failed。失敗した Pod は残るのでログを読める',
      en: '201, but the Job fails. With restartPolicy Never each failure gets a new Pod: at 0 s, 10 s later, then 20 s later — 3 Pods (= backoffLimit + 1). After about 34 s: Warning BackoffLimitExceeded "Job has reached the specified backoff limit"; conditions FailureTarget and Failed. The failed Pods stay, so you can read their logs',
      'zh-CN': '201，但 Job 失败。restartPolicy 为 Never 时，每次失败都会创建新 Pod：0 秒、10 秒后、再 20 秒后——共 3 个 Pod（= backoffLimit + 1）。约 34 秒后：Warning BackoffLimitExceeded "Job has reached the specified backoff limit"；条件为 FailureTarget 和 Failed。失败的 Pod 会保留，可以读取其日志',
    },
    manifest: () => jobManifest('job-fail', { backoffLimit: 2 }, 'echo failing; exit 1'),
  },
  {
    id: 'onfailure',
    ok: true,
    fails: true,
    title: { ja: '失敗するコマンド (OnFailure)', en: 'Failing command (OnFailure)', 'zh-CN': '失败的命令（OnFailure）' },
    explain: {
      ja: '201。Pod は 1 つだけで、kubelet が同じ Pod の中でコンテナを再起動する (BackOff "Back-off restarting failed container …")。約 14 秒後に job-controller がその Pod を消し (SuccessfulDelete)、BackoffLimitExceeded。Pod ごと消えるのでログも残らない',
      en: '201. Only one Pod; kubelet restarts the container inside it (BackOff "Back-off restarting failed container …"). About 14 s later job-controller deletes that Pod (SuccessfulDelete) and reports BackoffLimitExceeded. The Pod is gone, and its logs with it',
      'zh-CN': '201。只有一个 Pod；kubelet 在其中重启容器（BackOff "Back-off restarting failed container …"）。约 14 秒后 job-controller 删除该 Pod（SuccessfulDelete）并报告 BackoffLimitExceeded。Pod 消失，日志也随之消失',
    },
    manifest: () => jobManifest('job-fail', { backoffLimit: 2 }, 'echo failing; exit 1', 'OnFailure'),
  },
  {
    id: 'deadline',
    ok: true,
    fails: true,
    title: { ja: '時間切れ (activeDeadlineSeconds 10)', en: 'Time limit (activeDeadlineSeconds 10)', 'zh-CN': '时间限制（activeDeadlineSeconds 10）' },
    explain: {
      ja: '201。sleep 60 の Pod が動き出して 10 秒後に job-controller が Pod を消し (SuccessfulDelete、kubelet は Killing)、Warning DeadlineExceeded "Job was active longer than specified deadline"。conditions は FailureTarget → Failed (reason DeadlineExceeded)',
      en: '201. 10 s after the sleep-60 Pod starts, job-controller deletes it (SuccessfulDelete; kubelet: Killing) and reports Warning DeadlineExceeded "Job was active longer than specified deadline". Conditions FailureTarget → Failed (reason DeadlineExceeded)',
      'zh-CN': '201。sleep-60 Pod 启动 10 秒后，job-controller 删除它（SuccessfulDelete；kubelet：Killing），并报告 Warning DeadlineExceeded "Job was active longer than specified deadline"。条件依次为 FailureTarget → Failed（reason DeadlineExceeded）',
    },
    manifest: () => jobManifest('job-fail', { activeDeadlineSeconds: 10 }, 'sleep 60'),
  },
  {
    id: 'ttl',
    ok: true,
    title: { ja: '終わったら自動で消える (ttlSecondsAfterFinished 15)', en: 'Delete itself when done (ttlSecondsAfterFinished 15)', 'zh-CN': '完成后删除自身（ttlSecondsAfterFinished 15）' },
    explain: {
      ja: '201。3 秒ほどで Complete、その約 15 秒後に Job も Pod も消える (実測: completionTime 09:46:00、09:46:12 にはあり 09:46:15 には 404)。この削除の Event は記録されなかった',
      en: '201. Complete in about 3 s; about 15 s later the Job and its Pod are gone (measured: completionTime 09:46:00, present at 09:46:12, 404 at 09:46:15). No Event was recorded for this deletion',
      'zh-CN': '201。约 3 秒后 Complete；约 15 秒后 Job 及其 Pod 消失（实测：completionTime 09:46:00，09:46:12 仍存在，09:46:15 返回 404）。此删除操作没有记录 Event',
    },
    manifest: () => jobManifest('job-ttl', { ttlSecondsAfterFinished: 15 }, 'echo done'),
  },
];

const CRON_PRESETS: Preset[] = [
  {
    id: 'tick',
    ok: true,
    title: { ja: '毎分 (* * * * *)', en: 'Every minute (* * * * *)', 'zh-CN': '每分钟（* * * * *）' },
    explain: {
      ja: '201。concurrencyPolicy: Allow・suspend: false が足される。次の「分の 0 秒」に cronjob-controller が Job cron-tick-<分> を作り (SuccessfulCreate "Created job cron-tick-29948266")、3 秒後に SawCompletedJob。完了した Job は新しい 2 つだけ残る (successfulJobsHistoryLimit 2)',
      en: '201. concurrencyPolicy: Allow and suspend: false are added. At the next “second 0 of a minute” cronjob-controller creates Job cron-tick-<minute> (SuccessfulCreate "Created job cron-tick-29948266") and 3 s later SawCompletedJob. Only the 2 newest finished Jobs are kept (successfulJobsHistoryLimit 2)',
      'zh-CN': '201。会添加 concurrencyPolicy: Allow 和 suspend: false。在下一个“每分钟的第 0 秒”，cronjob-controller 创建 Job cron-tick-<分钟>（SuccessfulCreate "Created job cron-tick-29948266"），3 秒后产生 SawCompletedJob。只保留最新的 2 个已完成 Job（successfulJobsHistoryLimit 2）',
    },
    manifest: () => cronManifest(),
  },
  {
    id: 'forbid',
    ok: true,
    title: { ja: '100 秒かかる仕事 + Forbid', en: '100 s of work + Forbid', 'zh-CN': '100 秒的工作 + Forbid' },
    explain: {
      ja: '201。前の Job が動いている間は新しい Job を作らない (Event JobAlreadyActive "Not starting job because prior execution is running and concurrency policy is Forbid")。前の Job が終わった時点で、逃した直近の回が遅れて始まる (実測 09:49 の回が 09:49:42 に開始)',
      en: '201. While the previous Job runs, no new Job is created (Event JobAlreadyActive "Not starting job because prior execution is running and concurrency policy is Forbid"). When it finishes, the latest missed run starts late (measured: the 09:49 run started at 09:49:42)',
      'zh-CN': '201。前一个 Job 运行期间不会创建新 Job（Event JobAlreadyActive "Not starting job because prior execution is running and concurrency policy is Forbid"）。前一个结束后，最近一次错过的运行会延迟启动（实测：09:49 的运行在 09:49:42 启动）',
    },
    manifest: () => cronManifest({ concurrencyPolicy: 'Forbid', command: 'sleep 100' }),
  },
  {
    id: 'badschedule',
    ok: false,
    title: { ja: 'フィールドが 4 つの schedule', en: 'A 4-field schedule', 'zh-CN': '只有 4 个字段的 schedule' },
    explain: {
      ja: '422 Invalid "spec.schedule: Invalid value: \"* * * *\": expected exactly 5 fields, found 4: [* * * *]"。分・時・日・月・曜日の 5 つが必要 ("61 * * * *" なら "end of range (61) above maximum (59): 61")',
      en: '422 Invalid "spec.schedule: Invalid value: \"* * * *\": expected exactly 5 fields, found 4: [* * * *]". Five fields are required: minute, hour, day, month, weekday ("61 * * * *" gives "end of range (61) above maximum (59): 61")',
      'zh-CN': '422 Invalid "spec.schedule: Invalid value: \\"* * * *\\": expected exactly 5 fields, found 4: [* * * *]"。需要 5 个字段：分钟、小时、日、月、星期（"61 * * * *" 会得到 "end of range (61) above maximum (59): 61"）',
    },
    manifest: () => cronManifest({ schedule: '* * * *' }),
  },
  {
    id: 'badpolicy',
    ok: false,
    title: { ja: 'concurrencyPolicy: Sometimes', en: 'concurrencyPolicy: Sometimes', 'zh-CN': 'concurrencyPolicy: Sometimes' },
    explain: {
      ja: '422 Invalid "spec.concurrencyPolicy: Unsupported value: \"Sometimes\": supported values: \"Allow\", \"Forbid\", \"Replace\""',
      en: '422 Invalid "spec.concurrencyPolicy: Unsupported value: \"Sometimes\": supported values: \"Allow\", \"Forbid\", \"Replace\""',
      'zh-CN': '422 Invalid "spec.concurrencyPolicy: Unsupported value: \\"Sometimes\\": supported values: \\"Allow\\", \\"Forbid\\", \\"Replace\\""',
    },
    manifest: () => cronManifest({ concurrencyPolicy: 'Sometimes' }),
  },
];

/** 分のフィールドだけを使う schedule (残り 4 つが *) の次の実行時刻。それ以外は null (カウントダウンを出さない) */
function nextMinuteRun(schedule: string | undefined, now: number): number | null {
  const f = (schedule ?? '').trim().split(/\s+/);
  if (f.length !== 5 || f.slice(1).some((x) => x !== '*')) return null;
  const mins = new Set<number>();
  for (const part of f[0].split(',')) {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const from = m[1] === '*' ? 0 : Number(m[1]);
    const to = m[1] === '*' ? 59 : m[2] !== undefined ? Number(m[2]) : m[3] !== undefined ? 59 : from;
    const stepBy = m[3] !== undefined ? Number(m[3]) : 1;
    if (stepBy < 1 || to > 59) return null;
    for (let i = from; i <= to; i += stepBy) mins.add(i);
  }
  let ts = Math.floor(now / 60000) * 60000 + 60000;
  for (let i = 0; i < 61; i++, ts += 60000) if (mins.has(new Date(ts).getUTCMinutes())) return ts;
  return null;
}

/** Job の status を 1 行に (フィールド名は API のまま) */
function jobCounts(j: K8sObject): string {
  const s = j.status ?? {};
  const n = (k: string) => (typeof s[k] === 'number' ? (s[k] as number) : 0);
  return `active ${n('active')} · ready ${n('ready')} · succeeded ${n('succeeded')} · failed ${n('failed')}`;
}

function EventTable({ rows }: { rows: string[][] }) {
  return (
    <table className="w-full text-xs">
      <thead>
        <tr className="border-b border-slate-200 text-left text-slate-500">
          <th className="w-40 py-1 pr-2">{t('コンポーネント', 'Component', '组件')}</th>
          <th className="w-44 py-1 pr-2">reason</th>
          <th className="py-1">{t('note (Event の本文)', 'note (Event text)', 'note（Event 正文）')}</th>
        </tr>
      </thead>
      <tbody className="font-mono">
        {rows.map(([who, reason, note]) => (
          <tr key={reason + note} className="border-b border-slate-100 align-top">
            <td className="py-1 pr-2">{who}</td>
            <td className="py-1 pr-2 font-semibold">{reason}</td>
            <td className="py-1 break-all text-slate-700">{note}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Jobs() {
  const cluster = useCluster();
  const now = useNow(1000);
  const [jobPresetId, setJobPresetId] = useState('once');
  const jobPreset = JOB_PRESETS.find((p) => p.id === jobPresetId) ?? JOB_PRESETS[0];
  const [cronPresetId, setCronPresetId] = useState('tick');
  const cronPreset = CRON_PRESETS.find((p) => p.id === cronPresetId) ?? CRON_PRESETS[0];
  const create = useRun();
  const [sentOk, setSentOk] = useState(true);
  const inspect = useRun();
  const [inspectName, setInspectName] = useState('');
  const del = useRun();
  const [delMode, setDelMode] = useState<'default' | 'background'>('default');
  const [delName, setDelName] = useState('');
  const cronRun = useRun();
  const [cronSentOk, setCronSentOk] = useState(true);
  const ops = useRun();
  const [cleaning, setCleaning] = useState(false);

  const jobs = listOf(cluster, 'Job').filter((j) => isPageJob(j.metadata.name));
  const jobNames = jobs.map((j) => j.metadata.name);
  const cron = getObject(cluster, 'CronJob', CRON);
  const cronJobs = jobs.filter((j) => ownerOf(j)?.kind === 'CronJob');
  const pagePods = listOf(cluster, 'Pod').filter((p) => isPageJob(p.metadata.labels?.[JOB_LABEL]));
  const orphans = pagePods.filter((p) => !ownerOf(p));
  const pick = (want: string) => (jobNames.includes(want) ? want : (jobNames[0] ?? ''));
  const inspectTarget = pick(inspectName);
  const delTarget = pick(delName);

  const jm = jobPreset.manifest();
  const exists = jobNames.includes(jm.metadata.name);
  const cm = cronPreset.manifest();
  const fieldManager = { key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される書き手の名前', 'The writer name recorded in managedFields', '记录在 managedFields 中的写入方名称') };

  const suspended = cron?.spec?.suspend === true;
  const nextRun = cron && !suspended ? nextMinuteRun(cron.spec?.schedule, now) : null;
  const cronStatus = (cron?.status ?? {}) as { lastScheduleTime?: string; lastSuccessfulTime?: string; active?: Array<{ name?: string }> };
  const jobTemplate = (cron?.spec?.jobTemplate as { spec?: Record<string, unknown> } | undefined)?.spec;

  const deleteJob = (name: string, runId: string) => send(kubeSpec({ label: t(`Job ${name} を削除 (Background)`, `Delete Job ${name} (Background)`, `删除 Job ${name}（Background）`), method: 'DELETE', path: kpath(RES.jobs, name), params: [{ key: 'propagationPolicy', value: 'Background' }] }), runId);

  const cleanup = async () => {
    setCleaning(true);
    const runId = newRunId();
    try {
      if (cron) await send(kubeSpec({ label: t(`CronJob ${CRON} を削除`, `Delete CronJob ${CRON}`, `删除 CronJob ${CRON}`), method: 'DELETE', path: kpath(RES.cronjobs, CRON), params: [{ key: 'propagationPolicy', value: 'Background' }] }), runId);
      for (const name of jobNames.filter((n) => JOB_NAMES.includes(n) || n === MANUAL)) await deleteJob(name, runId);
      for (const p of orphans) await send(kubeSpec({ label: t(`Pod ${p.metadata.name} を削除`, `Delete Pod ${p.metadata.name}`, `删除 Pod ${p.metadata.name}`), method: 'DELETE', path: kpath(RES.pods, p.metadata.name) }), runId);
    } finally {
      setCleaning(false);
    }
  };

  return (
    <Page
      title={t('Job と CronJob', 'Job and CronJob', 'Job 与 CronJob')}
      lead={t(
        <>
          <p>
            Deployment の Pod は「動き続けること」が目的ですが、<strong>Job</strong> の Pod は「最後まで走って成功すること」が目的です。
          </p>
          <ul>
            <li>Job は成功した Pod の数を数え、決めた回数 (completions) に届いたら終わる</li>
            <li>失敗したら作り直し、上限を超えたら Job ごと失敗にする</li>
            <li>
              <strong>CronJob</strong> は時刻表 (cron 形式) に従って Job を作るだけ。CronJob → Job → Pod と、それぞれ別のコントローラ (cronjob-controller・job-controller) が 1 段ずつ作る
            </li>
          </ul>
          <p>このページでは両方を demo 名前空間で実際に動かします。</p>
        </>,
        <>
          <p>A Deployment’s Pods are meant to keep running; a <strong>Job</strong>’s Pods are meant to run to the end and succeed.</p>
          <ul>
            <li>A Job counts successful Pods and finishes when the count reaches completions</li>
            <li>Failed Pods are replaced, and past a limit the whole Job fails</li>
            <li>
              A <strong>CronJob</strong> only creates Jobs on a (cron-format) schedule. CronJob → Job → Pod: separate controllers (cronjob-controller, job-controller) each create one level
            </li>
          </ul>
          <p>This page runs both for real in namespace demo.</p>
        </>,
        <>
                  <p>Deployment 的 Pod 以持续运行作为目标；而 <strong>Job</strong> 的 Pod 以运行到结束并成功作为目标。</p>
                  <ul>
                    <li>Job 统计成功的 Pod 数，达到设定次数（completions）后结束</li>
                    <li>失败的 Pod 会重建；超过上限后整个 Job 失败</li>
                    <li>
                      <strong>CronJob</strong> 只按照时间表（cron 格式）创建 Job。CronJob → Job → Pod，各层由不同的控制器（cronjob-controller、job-controller）逐级创建
                    </li>
                  </ul>
                  <p>本页在名字空间 demo 中实际运行这两种资源。</p>
        </>,
      )}
    >
      <Card>
        <ul className="space-y-1 text-sm">
          {(['Job', 'CronJob'] as const).map((k) => (
            <li key={k}>
              <Badge color="indigo">{k}</Badge> {tr(KIND_INFO[k].what)} — <span className="text-slate-500">{t('動かすのは', 'acted on by', '操作方')} {tr(KIND_INFO[k].actor)}</span>
            </li>
          ))}
        </ul>
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-slate-500">
          <li>{t('completions = 必要な成功の数', 'completions = how many successes are needed', 'completions = 需要成功多少次')}</li>
          <li>{t('parallelism = 同時に動かす Pod の上限', 'parallelism = how many Pods may run at once', 'parallelism = 允许同时运行多少个 Pod')}</li>
          <li>{t('backoffLimit = 許す失敗の数', 'backoffLimit = how many failures are allowed', 'backoffLimit = 允许失败多少次')}</li>
          <li>{t('cron 形式 = 「分 時 日 月 曜日」の 5 つのフィールドで時刻を表す書き方', 'Cron format = five fields “minute hour day month weekday” describing times', 'Cron 格式 = 描述时间的五个字段“分钟 小时 日 月 星期”')}</li>
        </ul>
      </Card>

      <Step n={1} title={t('Job を作る (POST)', 'Create a Job (POST)', '创建 Job（POST）')} done={jobs.some((j) => JOB_NAMES.includes(j.metadata.name))}>
        <PresetPicker
          presets={JOB_PRESETS.map((p) => ({ id: p.id, ok: p.ok, title: p.fails ? { ja: `${p.title.ja} (Job は失敗)`, en: `${p.title.en} (Job fails)`, 'zh-CN': `${p.title['zh-CN']}（Job 失败）` } : p.title }))}
          value={jobPresetId}
          onChange={setJobPresetId}
        />
        <Note>{t('成功する = API が受け付ける (うち「Job は失敗」は作れるが Job が失敗する) / 失敗する = API サーバーが拒否する', 'Succeeds = accepted by the API (those marked (Job fails) are created, but the Job fails) / Fails = rejected by the API server', '成功 = API 接受（标记为（Job 失败）的项会创建，但 Job 最终失败）/ 失败 = 被 API 服务器拒绝')}</Note>
        <Expectation ok={jobPreset.ok}>{tr(jobPreset.explain)}</Expectation>
        {exists && jobPreset.ok && (
          <Callout kind="warn">
            {t(`Job ${jm.metadata.name} はもうあります。このまま送ると 409 になります。`, `Job ${jm.metadata.name} already exists; sending now returns 409.`, `Job ${jm.metadata.name} 已存在，现在发送会返回 409。`)}{' '}
            <Button small variant="secondary" onClick={() => void deleteJob(jm.metadata.name, newRunId())}>
              {t(`${jm.metadata.name} を消す (Background)`, `Delete ${jm.metadata.name} (Background)`, `删除 ${jm.metadata.name}（Background）`)}
            </Button>
          </Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`Job ${jm.metadata.name} を作成`, `Create Job ${jm.metadata.name}`, `创建 Job ${jm.metadata.name}`), method: 'POST', path: kpath(RES.jobs), params: [fieldManager], body: jm })}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={(e) => {
            setSentOk(jobPreset.ok);
            create.finish(e);
          }}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={sentOk} />}
      </Step>

      <Step n={2} title={t('job-controller が数えるのを見る', 'Watch job-controller count', '观察 job-controller 的计数')} done={jobs.some((j) => j.status?.conditions?.some((c) => c.status === 'True' && (c.type === 'Complete' || c.type === 'Failed')))}>
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('このページの Job (ライブ)', 'This page’s Jobs (live)', '本页的 Job（实时）')}</h3>
          {jobs.length === 0 ? (
            <p className="text-xs text-slate-500">{t('まだありません。', 'None yet.', '暂无。')}</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <th className="py-1 pr-2">Job</th>
                  <th className="py-1 pr-2">completions / parallelism</th>
                  <th className="py-1 pr-2">status</th>
                  <th className="py-1 pr-2">conditions (True)</th>
                  <th className="py-1">{t('経過', 'Age', '已存在时间')}</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((j) => {
                  const conds = (j.status?.conditions ?? []).filter((c) => c.status === 'True');
                  return (
                    <tr key={j.metadata.name} className="border-b border-slate-100 align-top">
                      <td className="py-1 pr-2 font-mono">
                        {j.metadata.name}
                        {ownerOf(j) && <span className="ml-1 text-slate-400">← {ownerOf(j)?.kind}</span>}
                      </td>
                      <td className="py-1 pr-2 font-mono">
                        {String(j.spec?.completions ?? '-')} / {String(j.spec?.parallelism ?? '-')}
                      </td>
                      <td className="py-1 pr-2 font-mono">{jobCounts(j)}</td>
                      <td className="py-1 pr-2">
                        {conds.map((c) => (
                          <Badge key={c.type} color={c.type === 'Complete' || c.type === 'SuccessCriteriaMet' ? 'green' : 'red'} title={c.message}>
                            {c.type}
                            {c.reason ? ` (${c.reason})` : ''}
                          </Badge>
                        ))}
                      </td>
                      <td className="py-1">{age(j.metadata.creationTimestamp, now)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
        <ClusterBoard filter={(p) => isPageJob(p.metadata.labels?.[JOB_LABEL])} title={t('Job の Pod (ラベル batch.kubernetes.io/job-name、ライブ)', 'Job Pods (label batch.kubernetes.io/job-name, live)', 'Job 的 Pod（标签 batch.kubernetes.io/job-name，实时）')} showEmptyNodes={false} />
        {create.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action', '此操作的时序图')}>
            <SequenceDiagram entries={create.entries} />
          </Section>
        )}
        {create.last && <ChangeFeed since={create.last.since} kinds={['Job', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送后通过监视看到的变化')} />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('誰が何をしたか (k3s v1.37.3 で実測した Event)', 'Who did what (Events measured on k3s v1.37.3)', '谁做了什么（在 k3s v1.37.3 上实测的 Event）')}</h3>
          <EventTable
            rows={[
              ['job-controller', 'SuccessfulCreate', 'Created pod: job-par-79hsg'],
              ['job-controller', 'Completed', 'Job completed'],
              ['job-controller', 'BackoffLimitExceeded (Warning)', 'Job has reached the specified backoff limit'],
              ['job-controller', 'SuccessfulDelete', 'Deleted pod: job-deadline-9fbhn'],
              ['job-controller', 'DeadlineExceeded (Warning)', 'Job was active longer than specified deadline'],
              ['kubelet', 'BackOff (Warning)', 'Back-off restarting failed container work in pod job-onfail-t4ksf_…'],
            ]}
          />
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>
              {t(
                '成功時の conditions は SuccessCriteriaMet と Complete の 2 つ (どちらも reason CompletionsReached "Reached expected number of succeeded pods")。失敗時は先に FailureTarget、続いて Failed が付く (時間切れの実測では Pod を消してから 3 秒後)',
                'On success there are two conditions, SuccessCriteriaMet and Complete (both reason CompletionsReached "Reached expected number of succeeded pods"). On failure FailureTarget comes first, then Failed (in the deadline measurement, 3 s after the Pod was deleted)',
                '成功时有两个条件：SuccessCriteriaMet 和 Complete（两者的 reason 均为 CompletionsReached "Reached expected number of succeeded pods"）。失败时先出现 FailureTarget，随后是 Failed（在超时实测中，Pod 删除 3 秒后出现）',
              )}
            </li>
            <li>
              {t(
                '動いている Pod には finalizer batch.kubernetes.io/job-tracking が付く。終わった Pod では外れていた (job-controller が結果を数え終えた印)。終わった Pod は消されずに残る (Succeeded / Failed)',
                'Running Pods carry the finalizer batch.kubernetes.io/job-tracking; on finished Pods it was gone (job-controller has counted the result). Finished Pods are kept (Succeeded / Failed)',
                '运行中的 Pod 带有 finalizer batch.kubernetes.io/job-tracking；已结束的 Pod 上该 finalizer 已消失（job-controller 已统计结果）。已结束的 Pod 会保留（Succeeded / Failed）',
              )}
            </li>
            <li>
              {t(
                'Never で失敗した Pod の作り直しは間隔が延びる (実測 10 秒 → 20 秒)。OnFailure では同じ Pod の中で kubelet が再起動する',
                'With Never, failed Pods are replaced with growing delays (measured 10 s → 20 s). With OnFailure kubelet restarts the container inside the same Pod',
                '使用 Never 时，失败的 Pod 会以递增间隔重建（实测 10 秒 → 20 秒）。使用 OnFailure 时，kubelet 在同一个 Pod 中重启容器',
              )}
            </li>
          </ul>
        </Card>
      </Step>

      <Step n={3} title={t('Job の中身を読む (GET)', 'Read a Job (GET)', '读取 Job（GET）')}>
        {jobNames.length > 0 ? (
          <Field label="Job">
            <Select value={inspectTarget} onChange={setInspectName} options={jobNames.map((n) => ({ value: n, label: n }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('先に Step 1 で Job を作ってください。', 'Create a Job in Step 1 first.', '先在第 1 步创建 Job。')}</Callout>
        )}
        <HttpExchange spec={kubeSpec({ label: t(`Job ${inspectTarget} を取得`, `Get Job ${inspectTarget}`, `获取 Job ${inspectTarget}`), path: kpath(RES.jobs, inspectTarget || '(none)') })} runId={inspect.runId} disabled={!inspectTarget} sendLabel={t('取得 (GET)', 'Get (GET)', '获取（GET）')} onResponse={inspect.finish} />
        <Card>
          <FieldList
            rows={(
              [
                ['spec.completions / parallelism', { ja: '必要な成功の数 / 同時に動かす上限 (省略時はどちらも 1)', en: 'Successes needed / max Pods at once (both 1 when omitted)', 'zh-CN': '需要的成功次数 / 同时运行的最大 Pod 数（省略时均为 1）' }, { ja: 'あなた', en: 'you', 'zh-CN': '你' }],
                ['spec.backoffLimit', { ja: '許す失敗の数。省略時 6', en: 'Failures allowed; 6 when omitted', 'zh-CN': '允许的失败次数；省略时为 6' }, { ja: 'あなた (既定は API サーバー)', en: 'you (default: API server)', 'zh-CN': '你（默认值由 API 服务器填充）' }],
                ['spec.activeDeadlineSeconds', { ja: 'Job 全体の制限時間。超えたら Pod を消して DeadlineExceeded', en: 'Time limit for the whole Job; past it the Pods are deleted (DeadlineExceeded)', 'zh-CN': '整个 Job 的时间限制；超过后 Pod 会被删除（DeadlineExceeded）' }, { ja: 'あなた', en: 'you', 'zh-CN': '你' }],
                ['spec.ttlSecondsAfterFinished', { ja: '終わってから何秒で Job (と Pod) を消すか', en: 'Seconds after finishing before the Job (and Pods) are deleted', 'zh-CN': '完成后经过多少秒删除 Job（及其 Pod）' }, { ja: 'あなた', en: 'you', 'zh-CN': '你' }],
                ['spec.template.spec.restartPolicy', { ja: 'Never (失敗 → 新しい Pod) か OnFailure (同じ Pod で再起動)。Always は不可', en: 'Never (failure → new Pod) or OnFailure (restart in the same Pod). Always is not allowed', 'zh-CN': 'Never（失败后创建新 Pod）或 OnFailure（在同一 Pod 中重启）。不允许 Always' }, { ja: 'あなた', en: 'you', 'zh-CN': '你' }],
                ['spec.selector, template labels', { ja: 'batch.kubernetes.io/controller-uid=<Job の uid>。job-name ラベルも付く', en: 'batch.kubernetes.io/controller-uid=<Job uid>, plus job-name labels', 'zh-CN': 'batch.kubernetes.io/controller-uid=<Job uid>，以及 job-name 标签' }, { ja: 'API サーバー', en: 'API server', 'zh-CN': 'API 服务器' }],
                ['status.active / ready / succeeded / failed', { ja: '今動いている数と、数え終えた成功・失敗', en: 'Pods running now, and counted successes / failures', 'zh-CN': '当前运行的 Pod，以及已统计的成功 / 失败次数' }, { ja: 'job-controller', en: 'job-controller', 'zh-CN': 'job-controller' }],
                ['status.conditions', { ja: 'SuccessCriteriaMet + Complete、または FailureTarget + Failed', en: 'SuccessCriteriaMet + Complete, or FailureTarget + Failed', 'zh-CN': 'SuccessCriteriaMet + Complete，或 FailureTarget + Failed' }, { ja: 'job-controller', en: 'job-controller', 'zh-CN': 'job-controller' }],
                ['status.startTime / completionTime', { ja: '開始・完了の時刻 (失敗した Job に completionTime はない)', en: 'Start / completion time (no completionTime on a failed Job)', 'zh-CN': '开始 / 完成时间（失败的 Job 没有 completionTime）' }, { ja: 'job-controller', en: 'job-controller', 'zh-CN': 'job-controller' }],
              ] as Array<[string, Text, Text]>
            ).map(([field, meaning, who]) => ({ term: field, desc: tr(meaning), meta: <>{t('書くのは', 'Written by', '写入方')}: {tr(who)}</> }))}
          />
        </Card>
      </Step>

      <Step n={4} title={t('Job を消す: Pod はどうなる?', 'Delete a Job: what happens to its Pods?', '删除 Job：其 Pod 会怎样？')}>
        <div className="flex flex-wrap gap-2">
          <Button small variant={delMode === 'default' ? 'primary' : 'secondary'} onClick={() => setDelMode('default')}>
            {t('propagationPolicy なし (Pod が残る)', 'No propagationPolicy (Pods stay)', '不带 propagationPolicy（Pod 保留）')}
          </Button>
          <Button small variant={delMode === 'background' ? 'primary' : 'secondary'} onClick={() => setDelMode('background')}>
            propagationPolicy=Background
          </Button>
        </div>
        <Expectation ok>
          {delMode === 'default'
            ? t(
                '200 で Job が返る (finalizers ["orphan"]) と同時に Warning ヘッダ: 299 "child pods are preserved by default when jobs are deleted; set propagationPolicy=Background to remove them or set propagationPolicy=Orphan to suppress this warning"。Job は消えるが Pod は残り、ownerReferences が外れた「孤児」になる',
                '200 with the Job (finalizers ["orphan"]) and a Warning header: 299 "child pods are preserved by default when jobs are deleted; set propagationPolicy=Background to remove them or set propagationPolicy=Orphan to suppress this warning". The Job goes away but its Pods stay as orphans without ownerReferences',
                '返回 200 和 Job（finalizers ["orphan"]），同时带有 Warning 响应头：299 "child pods are preserved by default when jobs are deleted; set propagationPolicy=Background to remove them or set propagationPolicy=Orphan to suppress this warning"。Job 被删除，但 Pod 保留下来，成为没有 ownerReferences 的“孤儿”',
              )
            : t(
                '200 で {"kind":"Status","status":"Success"} が返り、Warning はなし。ガベージコレクタが Pod も消す (実測 1 秒以内)。kubectl delete job もこれと同じ propagationPolicy: Background を送る',
                '200 with {"kind":"Status","status":"Success"}, no Warning. The garbage collector deletes the Pods too (measured within 1 s). kubectl delete job sends this same propagationPolicy: Background',
                '返回 200 和 {"kind":"Status","status":"Success"}，没有 Warning。垃圾回收器会一并删除 Pod（实测 1 秒内）。kubectl delete job 发送的也是相同的 propagationPolicy: Background',
              )}
        </Expectation>
        {jobNames.length > 0 && (
          <Field label={t('消す Job', 'Job to delete', '要删除的 Job')}>
            <Select value={delTarget} onChange={setDelName} options={jobNames.map((n) => ({ value: n, label: n }))} />
          </Field>
        )}
        <HttpExchange
          spec={kubeSpec({
            label: t(`Job ${delTarget} を削除`, `Delete Job ${delTarget}`, `删除 Job ${delTarget}`),
            method: 'DELETE',
            path: kpath(RES.jobs, delTarget || '(none)'),
            params: delMode === 'background' ? [{ key: 'propagationPolicy', value: 'Background', hint: t('持ち主を消したら、持ち物 (Pod) もガベージコレクタに消させる', 'Have the garbage collector delete the dependents (Pods) too', '让垃圾回收器同时删除从属对象（Pod）') }] : [],
          })}
          runId={del.runId}
          disabled={!delTarget}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)', '删除（DELETE）')}
          onResponse={del.finish}
        />
        {del.last && <ResultSummary entry={del.last.entry} expectOk />}
        {orphans.length > 0 && (
          <Callout kind="warn" title={t('持ち主のいない Job の Pod', 'Job Pods without an owner', '没有属主的 Job Pod')}>
            <span className="font-mono text-xs">{orphans.map((p) => p.metadata.name).join(', ')}</span> — {t('job-name ラベルは残っているが、もうどの Job も数えていない。下の片付けボタンで消せる', 'they still carry the job-name label, but no Job counts them any more. The cleanup button below deletes them', '它们仍带有 job-name 标签，但已没有 Job 统计它们。下方的清理按钮可以删除它们')}
          </Callout>
        )}
        {del.last && <ChangeFeed since={del.last.since} kinds={['Job', 'Pod']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送后通过监视看到的变化')} />}
      </Step>

      <Step n={5} title={t('CronJob を作る: 毎分 Job が生まれる', 'Create a CronJob: a Job every minute', '创建 CronJob：每分钟创建一个 Job')} done={cronJobs.length > 0}>
        <PresetPicker presets={CRON_PRESETS} value={cronPresetId} onChange={setCronPresetId} />
        <Expectation ok={cronPreset.ok}>{tr(cronPreset.explain)}</Expectation>
        {cron && cronPreset.ok && <Callout kind="warn">{t(`CronJob ${CRON} はもうあります (送ると 409)。作り直すなら下の片付けで消してから。`, `CronJob ${CRON} already exists (sending returns 409). Delete it with the cleanup below to start over.`, `CronJob ${CRON} 已存在（发送会返回 409）。使用下方的清理删除它以重新开始。`)}</Callout>}
        <HttpExchange
          spec={kubeSpec({ label: t(`CronJob ${CRON} を作成`, `Create CronJob ${CRON}`, `创建 CronJob ${CRON}`), method: 'POST', path: kpath(RES.cronjobs), params: [fieldManager], body: cm })}
          runId={cronRun.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={(e) => {
            setCronSentOk(cronPreset.ok);
            cronRun.finish(e);
          }}
        />
        {cronRun.last && <ResultSummary entry={cronRun.last.entry} expectOk={cronSentOk} />}
        {cron && (
          <Card>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="font-mono">
                {CRON} · schedule <strong>{cron.spec?.schedule}</strong>
              </span>
              {suspended ? (
                <Badge color="amber">suspend: true</Badge>
              ) : nextRun ? (
                <Badge color="indigo">
                  {t('次の実行まで', 'Next run in', '下次运行倒计时')} {Math.max(0, Math.ceil((nextRun - now) / 1000))}s → {CRON}-{Math.floor(nextRun / 60000)}
                </Badge>
              ) : (
                <Badge>{t('この schedule のカウントダウンは非対応', 'No countdown for this schedule', '此 schedule 不支持倒计时')}</Badge>
              )}
              <span className="text-xs text-slate-500">
                lastScheduleTime {cronStatus.lastScheduleTime ?? '-'} · lastSuccessfulTime {cronStatus.lastSuccessfulTime ?? '-'} · active {(cronStatus.active ?? []).map((a) => a.name).join(', ') || '-'}
              </span>
            </div>
            <div className="mt-2">
              <Note>
                {t(
                  'Job 名の数字は「予定時刻を Unix 時刻の分で表したもの」(29948266 × 60 秒 = 2026-12-10T09:46:00Z)。Job には annotation batch.kubernetes.io/cronjob-scheduled-timestamp も付く',
                  'The number in the Job name is the scheduled time in minutes since the Unix epoch (29948266 × 60 s = 2026-12-10T09:46:00Z). Jobs also get the annotation batch.kubernetes.io/cronjob-scheduled-timestamp',
                  'Job 名称中的数字是计划时间距 Unix 纪元的分钟数（29948266 × 60 秒 = 2026-12-10T09:46:00Z）。Job 还会获得注解 batch.kubernetes.io/cronjob-scheduled-timestamp',
                )}
              </Note>
            </div>
          </Card>
        )}
        {cronRun.last && <ChangeFeed since={cronRun.last.since} kinds={['CronJob', 'Job', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送后通过监视看到的变化')} />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('cronjob-controller の Event (実測)', 'cronjob-controller Events (measured)', 'cronjob-controller 的 Event（实测）')}</h3>
          <EventTable
            rows={[
              ['cronjob-controller', 'SuccessfulCreate', 'Created job cron-tick-29948266'],
              ['cronjob-controller', 'SawCompletedJob', 'Saw completed job: cron-tick-29948266, condition: Complete'],
              ['cronjob-controller', 'SuccessfulDelete', 'Deleted job cron-tick-29948266'],
              ['cronjob-controller', 'JobAlreadyActive', 'Not starting job because prior execution is running and concurrency policy is Forbid'],
              ['cronjob-controller', 'UnexpectedJob (Warning)', 'Saw a job that the controller did not create or forgot: cron-tick-manual'],
            ]}
          />
          <h3 className="mt-3 mb-2 text-sm font-semibold">concurrencyPolicy ({t('前の Job がまだ動いているとき', 'when the previous Job is still running', '前一个 Job 仍在运行时')})</h3>
          <ul className="list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>
              <strong>Allow</strong> ({t('既定', 'default', '默认')}) — {t('気にせず次の Job を作る', 'creates the next Job regardless', '无论前一个是否运行，都创建下一个 Job')}
            </li>
            <li>
              <strong>Forbid</strong> — {t('作らない (JobAlreadyActive)。前が終わった時点で直近の 1 回だけが遅れて始まり、それより前に逃した回は飛ばされる (実測: 09:50 の回は実行されず、09:51 の回が 09:51:26 に開始)', 'does not create it (JobAlreadyActive). When the previous one finishes, only the latest missed run starts late; earlier missed runs are skipped (measured: the 09:50 run never ran; the 09:51 run started at 09:51:26)', '不创建（JobAlreadyActive）。前一个结束后，只有最近一次错过的运行会延迟启动，更早错过的运行会被跳过（实测：09:50 的运行没有执行，09:51 的运行在 09:51:26 启动）')}
            </li>
            <li>
              <strong>Replace</strong> — {t('前の Job を消してから新しい Job を作る (同じ秒に SuccessfulDelete → SuccessfulCreate)。消された Job の Pod も消える', 'deletes the previous Job, then creates the new one (SuccessfulDelete → SuccessfulCreate in the same second). The replaced Job’s Pods are deleted too', '删除前一个 Job，再创建新的（同一秒内 SuccessfulDelete → SuccessfulCreate）。被替换的 Job 的 Pod 也会删除')}
            </li>
            <li>
              {t('履歴: successfulJobsHistoryLimit (既定 3)・failedJobsHistoryLimit (既定 1) を超えた古い Job は cronjob-controller が消す', 'History: old Jobs beyond successfulJobsHistoryLimit (default 3) / failedJobsHistoryLimit (default 1) are deleted by cronjob-controller', '历史：超过 successfulJobsHistoryLimit（默认 3）/ failedJobsHistoryLimit（默认 1）的旧 Job 会被 cronjob-controller 删除')}
            </li>
          </ul>
        </Card>
      </Step>

      <Step n={6} title={t('止める・手で起こす', 'Suspend and run by hand', '暂停与手动运行')}>
        {!cron && <Callout kind="info">{t('先に Step 5 で CronJob cron-tick を作ってください。', 'Create CronJob cron-tick in Step 5 first.', '先在第 5 步创建 CronJob cron-tick。')}</Callout>}
        <h3 className="text-sm font-semibold">{suspended ? t('再開する (suspend: false)', 'Resume (suspend: false)', '恢复（suspend: false）') : t('止める (suspend: true)', 'Suspend (suspend: true)', '暂停（suspend: true）')}</h3>
        <Expectation ok>
          {suspended
            ? t(
                '200。逃した回のうち直近の 1 回分の Job がすぐに作られる (実測: 09:53:21 に再開 → 同じ秒に cron-tick-29948273。09:52 の回は作られない)。そのあとは毎分に戻る',
                '200. A Job for the most recent missed run is created at once (measured: resumed 09:53:21 → cron-tick-29948273 in the same second; no Job for 09:52). Then it is back to every minute',
                '200。最近一次错过的运行会立即创建对应的 Job（实测：09:53:21 恢复 → 同一秒创建 cron-tick-29948273；09:52 的运行没有创建）。之后恢复为每分钟运行',
              )
            : t(
                '200。次の分から Job が作られなくなる。すでに動いている Job は止まらず最後まで走る。suspend したことの Event は出ない',
                '200. From the next minute on no Jobs are created. Jobs already running are not stopped and run to the end. No Event is recorded for suspending',
                '200。从下一分钟起不再创建 Job。已在运行的 Job 不会停止，会运行到结束。暂停不会记录 Event',
              )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`CronJob ${CRON} の suspend を ${!suspended} に`, `Set suspend=${!suspended} on CronJob ${CRON}`, `将 CronJob ${CRON} 的 suspend 设为 ${!suspended}`), method: 'PATCH', path: kpath(RES.cronjobs, CRON), contentType: CT.merge, params: [fieldManager], body: { spec: { suspend: !suspended } } })}
          runId={ops.runId}
          disabled={!cron}
          sendLabel={t('PATCH を送る', 'Send PATCH', '发送 PATCH')}
          onResponse={ops.finish}
        />
        <h3 className="text-sm font-semibold">{t(`テンプレートから手で Job を起こす (${MANUAL})`, `Start a Job from the template by hand (${MANUAL})`, `根据模板手动启动 Job（${MANUAL}）`)}</h3>
        <p className="text-sm text-slate-600">
          {t(
            <>
              <code>kubectl create job {MANUAL} --from=cronjob/{CRON} -v=8</code> は CronJob を GET し、jobTemplate を写した Job を <code>POST …/jobs?fieldManager=kubectl-create&amp;fieldValidation=Strict</code> で送ります。付け足すのは annotation <code>cronjob.kubernetes.io/instantiate: manual</code> と、CronJob を持ち主にする ownerReference だけです。同じものを JSON で送ります。
            </>,
            <>
              <code>kubectl create job {MANUAL} --from=cronjob/{CRON} -v=8</code> GETs the CronJob and POSTs a Job copied from its jobTemplate to <code>POST …/jobs?fieldManager=kubectl-create&amp;fieldValidation=Strict</code>. All it adds is the annotation <code>cronjob.kubernetes.io/instantiate: manual</code> and an ownerReference to the CronJob. Here you send the same as JSON.
            </>,
            <>
                          <code>kubectl create job {MANUAL} --from=cronjob/{CRON} -v=8</code> 会 GET CronJob，并将根据其 jobTemplate 复制的 Job 以 <code>POST …/jobs?fieldManager=kubectl-create&amp;fieldValidation=Strict</code> 发送。它只额外添加注解 <code>cronjob.kubernetes.io/instantiate: manual</code> 和指向 CronJob 的 ownerReference。这里用 JSON 发送相同内容。
            </>,
          )}
        </p>
        <Expectation ok>
          {t(
            '201。job-controller が Pod を作って走らせる。cronjob-controller は自分で作っていない Job として Warning UnexpectedJob "Saw a job that the controller did not create or forgot: cron-tick-manual" を出すが、履歴の数には入れる (新しい Job が終わると SuccessfulDelete "Deleted job cron-tick-manual")',
            '201. job-controller creates and runs a Pod. cronjob-controller reports Warning UnexpectedJob "Saw a job that the controller did not create or forgot: cron-tick-manual" since it did not create it, yet counts it in the history (when newer Jobs finish: SuccessfulDelete "Deleted job cron-tick-manual")',
            '201。job-controller 创建并运行 Pod。cronjob-controller 将其视为不是自己创建的 Job，发出 Warning UnexpectedJob "Saw a job that the controller did not create or forgot: cron-tick-manual"，但仍将其计入历史（有更新的 Job 完成时：SuccessfulDelete "Deleted job cron-tick-manual"）',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t(`${CRON} から Job ${MANUAL} を作成`, `Create Job ${MANUAL} from ${CRON}`, `从 ${CRON} 创建 Job ${MANUAL}`),
            method: 'POST',
            path: kpath(RES.jobs),
            params: [fieldManager],
            body: {
              apiVersion: 'batch/v1',
              kind: 'Job',
              metadata: {
                name: MANUAL,
                annotations: { 'cronjob.kubernetes.io/instantiate': 'manual' },
                ownerReferences: [{ apiVersion: 'batch/v1', kind: 'CronJob', name: CRON, uid: cron?.metadata.uid ?? '', controller: true }],
              },
              spec: jobTemplate ?? {},
            },
          })}
          runId={ops.runId}
          disabled={!cron}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={ops.finish}
        />
        {ops.last && <ResultSummary entry={ops.last.entry} expectOk />}
        {ops.entries.length > 0 && <SequenceDiagram entries={ops.entries} />}
      </Step>

      <Section title={t('片付け', 'Cleanup', '清理')}>
        <Card>
          <p className="text-sm text-slate-600">
            {t(
              `CronJob ${CRON} を消し (その Job と Pod もまとめて消える。CronJob の削除は既定でも連鎖し、Warning も出ない)、次に Job ${[...JOB_NAMES, MANUAL].join(' / ')} を propagationPolicy=Background で消し、最後に持ち主のいなくなった Job の Pod を消します。`,
              `Deletes CronJob ${CRON} (its Jobs and Pods go with it; deleting a CronJob cascades even by default, without a Warning), then Jobs ${[...JOB_NAMES, MANUAL].join(' / ')} with propagationPolicy=Background, then any orphaned Job Pods.`,
              `删除 CronJob ${CRON}（其 Job 和 Pod 会一并删除；删除 CronJob 默认也会级联，且不产生 Warning），然后以 propagationPolicy=Background 删除 Job ${[...JOB_NAMES, MANUAL].join(' / ')}，最后删除没有属主的 Job Pod。`,
            )}
          </p>
          <div className="mt-2 flex items-center gap-2">
            <Button variant="danger" small disabled={cleaning || (!cron && jobs.length === 0 && orphans.length === 0)} onClick={() => void cleanup()}>
              {cleaning ? t('削除中…', 'Deleting…', '正在删除…') : t('このページのリソースを削除', 'Delete this page’s resources', '删除本页的资源')}
            </Button>
            <span className="text-xs text-slate-500">
              CronJob {cron ? 1 : 0} · Job {jobs.length} · {t('孤児 Pod', 'orphan Pods', '孤儿 Pod')} {orphans.length}
            </span>
          </div>
        </Card>
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-56 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '解决方法')}</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['422 spec.template.spec.restartPolicy: Required value: valid values: "OnFailure", "Never"', { ja: 'restartPolicy が Always か省略', en: 'restartPolicy is Always or omitted', 'zh-CN': 'restartPolicy 为 Always 或未设置' }, { ja: 'Never か OnFailure を書く', en: 'Set Never or OnFailure', 'zh-CN': '设为 Never 或 OnFailure' }],
                  ['422 spec.schedule: … expected exactly 5 fields, found 4', { ja: 'cron 形式のフィールド数が違う', en: 'Wrong number of cron fields', 'zh-CN': 'cron 字段数量错误' }, { ja: '分 時 日 月 曜日 の 5 つにする', en: 'Use five fields: minute hour day month weekday', 'zh-CN': '使用五个字段：分钟 小时 日 月 星期' }],
                  ['422 spec.schedule: … end of range (61) above maximum (59)', { ja: '値が範囲外', en: 'A value is out of range', 'zh-CN': '某个值超出范围' }, { ja: '分は 0–59', en: 'Minutes are 0–59', 'zh-CN': '分钟为 0–59' }],
                  ['422 spec.concurrencyPolicy: Unsupported value', { ja: 'Allow / Forbid / Replace 以外', en: 'Not Allow / Forbid / Replace', 'zh-CN': '不是 Allow / Forbid / Replace' }, { ja: '3 つのどれかにする', en: 'Use one of the three', 'zh-CN': '从这三个值中选择' }],
                  ['422 metadata.ownerReferences[0].uid: Required value: must not be empty', { ja: '持ち主 (CronJob) の uid が空', en: 'The owner (CronJob) uid is empty', 'zh-CN': '属主（CronJob）的 uid 为空' }, { ja: 'CronJob を GET して uid を写す', en: 'GET the CronJob and copy its uid', 'zh-CN': 'GET CronJob 并复制其 uid' }],
                  ['409 AlreadyExists', { ja: '同じ名前の Job / CronJob がある', en: 'A Job / CronJob with that name exists', 'zh-CN': '同名 Job / CronJob 已存在' }, { ja: '消してから作り直す (Step 4 / 片付け)', en: 'Delete it first, then recreate (Step 4 / cleanup)', 'zh-CN': '先删除，再重新创建（第 4 步 / 清理）' }],
                  ['Warning 299 child pods are preserved by default …', { ja: 'propagationPolicy なしで Job を消した → Pod が孤児で残る', en: 'Deleted a Job without propagationPolicy → its Pods stay as orphans', 'zh-CN': '删除 Job 时未指定 propagationPolicy → 其 Pod 作为孤儿保留' }, { ja: 'propagationPolicy=Background を付ける', en: 'Add propagationPolicy=Background', 'zh-CN': '添加 propagationPolicy=Background' }],
                ] as Array<[string, Text, Text]>
              ).map(([err, cause, fix]) => (
                <tr key={err} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-2 font-mono">{err}</td>
                  <td className="py-1.5 pr-2">{tr(cause)}</td>
                  <td className="py-1.5">{tr(fix)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'The same with kubectl', '使用 kubectl 查看相同结果')}>
        <ul>
          <li>
            <code>kubectl -n demo get jobs,cronjobs,pods</code>
          </li>
          <li>
            <code>kubectl -n demo logs -l batch.kubernetes.io/job-name=job-fail</code> — {t('失敗した Pod のログ (Never なら Pod が残っている)', 'logs of the failed Pods (they remain with Never)', '失败 Pod 的日志（使用 Never 时它们会保留）')}
          </li>
          <li>
            <code>kubectl -n demo create job {MANUAL} --from=cronjob/{CRON}</code> — {t('Step 6 と同じ', 'same as Step 6', '与第 6 步相同')}
          </li>
          <li>
            <code>kubectl -n demo patch cronjob {CRON} -p '{'{"spec":{"suspend":true}}'}'</code>
          </li>
          <li>
            <code>kubectl -n demo delete job job-once</code> — {t('kubectl は propagationPolicy: Background を送るので Pod も消える', 'kubectl sends propagationPolicy: Background, so the Pods go too', 'kubectl 会发送 propagationPolicy: Background，因此 Pod 也会删除')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/workloads/pods', label: 'Pods', why: t('Job が作る Pod そのもの (restartPolicy・終了コード)', 'the Pods a Job creates (restartPolicy, exit codes)', 'Job 创建的 Pod（restartPolicy、退出码）') },
          { to: '/labels/ownership', label: t('所有と養子縁組', 'Ownership and adoption', '所有权与收养'), why: t('ownerReferences と propagationPolicy', 'ownerReferences and propagationPolicy', 'ownerReferences 与 propagationPolicy') },
          { to: '/basics/control-loop', label: t('宣言と制御ループ', 'Desired state and control loops', '期望状态与控制回路'), why: t('job-controller も同じ「差を埋める」ループ', 'job-controller is the same “close the gap” loop', 'job-controller 也使用同一个“缩小差距”循环') },
          { to: '/inspect/events', label: 'Events', why: t('コントローラが残す Event を読む', 'read the Events controllers leave', '读取控制器留下的 Event') },
        ]}
      />
    </Page>
  );
}
