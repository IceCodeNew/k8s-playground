import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Page, Section, Select, Step, useNow } from '../components/ui';
import { age, getObject, listOf, ownerOf, useCluster, type K8sObject } from '../lib/cluster';
import { KIND_INFO } from '../lib/catalog';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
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
    title: { ja: '順番に 3 回 (job-once)', en: '3 runs in a row (job-once)' },
    explain: {
      ja: '201、status は {}。job-controller が Pod を 1 つずつ作る (実測 09:45:37 → :42 → :47)。3 つ成功した 15 秒後に Complete。API サーバーが backoffLimit: 6・selector (controller-uid)・Pod テンプレートのラベルを足して返す',
      en: '201 with status {}. job-controller creates one Pod at a time (measured 09:45:37 → :42 → :47) and the Job is Complete 15 s later after 3 successes. The API server adds backoffLimit: 6, a selector (controller-uid) and Pod template labels',
    },
    manifest: () => jobManifest('job-once', { completions: 3, parallelism: 1 }, WORK),
  },
  {
    id: 'par',
    ok: true,
    title: { ja: '3 つ同時に (job-par)', en: '3 at once (job-par)' },
    explain: {
      ja: '201。parallelism 3 なので SuccessfulCreate が同じ秒に 3 つ。同じ仕事が 5 秒で Complete (順番だと 15 秒)',
      en: '201. With parallelism 3 there are three SuccessfulCreate in the same second. The same work is Complete in 5 s (15 s in a row)',
    },
    manifest: () => jobManifest('job-par', { completions: 3, parallelism: 3 }, WORK),
  },
  {
    id: 'always',
    ok: false,
    title: { ja: 'restartPolicy: Always', en: 'restartPolicy: Always' },
    explain: {
      ja: '422 Invalid "spec.template.spec.restartPolicy: Required value: valid values: \"OnFailure\", \"Never\""。終わったら再起動する Pod は「終わる」ことがないので Job には使えない。restartPolicy を省略しても同じ 422',
      en: '422 Invalid "spec.template.spec.restartPolicy: Required value: valid values: \"OnFailure\", \"Never\"". A Pod that restarts when done never finishes, so a Job cannot use it. Omitting restartPolicy gives the same 422',
    },
    manifest: () => jobManifest('job-fail', {}, 'echo hi', 'Always'),
  },
  {
    id: 'fail',
    ok: true,
    fails: true,
    title: { ja: '失敗するコマンド (Never, backoffLimit 2)', en: 'Failing command (Never, backoffLimit 2)' },
    explain: {
      ja: '201 で作られるが Job は失敗する。restartPolicy Never なので失敗のたびに新しい Pod: 0 秒・10 秒後・さらに 20 秒後の 3 つ (= backoffLimit + 1)。約 34 秒後に Warning BackoffLimitExceeded "Job has reached the specified backoff limit"、conditions は FailureTarget と Failed。失敗した Pod は残るのでログを読める',
      en: '201, but the Job fails. With restartPolicy Never each failure gets a new Pod: at 0 s, 10 s later, then 20 s later — 3 Pods (= backoffLimit + 1). After about 34 s: Warning BackoffLimitExceeded "Job has reached the specified backoff limit"; conditions FailureTarget and Failed. The failed Pods stay, so you can read their logs',
    },
    manifest: () => jobManifest('job-fail', { backoffLimit: 2 }, 'echo failing; exit 1'),
  },
  {
    id: 'onfailure',
    ok: true,
    fails: true,
    title: { ja: '失敗するコマンド (OnFailure)', en: 'Failing command (OnFailure)' },
    explain: {
      ja: '201。Pod は 1 つだけで、kubelet が同じ Pod の中でコンテナを再起動する (BackOff "Back-off restarting failed container …")。約 14 秒後に job-controller がその Pod を消し (SuccessfulDelete)、BackoffLimitExceeded。Pod ごと消えるのでログも残らない',
      en: '201. Only one Pod; kubelet restarts the container inside it (BackOff "Back-off restarting failed container …"). About 14 s later job-controller deletes that Pod (SuccessfulDelete) and reports BackoffLimitExceeded. The Pod is gone, and its logs with it',
    },
    manifest: () => jobManifest('job-fail', { backoffLimit: 2 }, 'echo failing; exit 1', 'OnFailure'),
  },
  {
    id: 'deadline',
    ok: true,
    fails: true,
    title: { ja: '時間切れ (activeDeadlineSeconds 10)', en: 'Time limit (activeDeadlineSeconds 10)' },
    explain: {
      ja: '201。sleep 60 の Pod が動き出して 10 秒後に job-controller が Pod を消し (SuccessfulDelete、kubelet は Killing)、Warning DeadlineExceeded "Job was active longer than specified deadline"。conditions は FailureTarget → Failed (reason DeadlineExceeded)',
      en: '201. 10 s after the sleep-60 Pod starts, job-controller deletes it (SuccessfulDelete; kubelet: Killing) and reports Warning DeadlineExceeded "Job was active longer than specified deadline". Conditions FailureTarget → Failed (reason DeadlineExceeded)',
    },
    manifest: () => jobManifest('job-fail', { activeDeadlineSeconds: 10 }, 'sleep 60'),
  },
  {
    id: 'ttl',
    ok: true,
    title: { ja: '終わったら自動で消える (ttlSecondsAfterFinished 15)', en: 'Delete itself when done (ttlSecondsAfterFinished 15)' },
    explain: {
      ja: '201。3 秒ほどで Complete、その約 15 秒後に Job も Pod も消える (実測: completionTime 09:46:00、09:46:12 にはあり 09:46:15 には 404)。この削除の Event は記録されなかった',
      en: '201. Complete in about 3 s; about 15 s later the Job and its Pod are gone (measured: completionTime 09:46:00, present at 09:46:12, 404 at 09:46:15). No Event was recorded for this deletion',
    },
    manifest: () => jobManifest('job-ttl', { ttlSecondsAfterFinished: 15 }, 'echo done'),
  },
];

const CRON_PRESETS: Preset[] = [
  {
    id: 'tick',
    ok: true,
    title: { ja: '毎分 (* * * * *)', en: 'Every minute (* * * * *)' },
    explain: {
      ja: '201。concurrencyPolicy: Allow・suspend: false が足される。次の「分の 0 秒」に cronjob-controller が Job cron-tick-<分> を作り (SuccessfulCreate "Created job cron-tick-29948266")、3 秒後に SawCompletedJob。完了した Job は新しい 2 つだけ残る (successfulJobsHistoryLimit 2)',
      en: '201. concurrencyPolicy: Allow and suspend: false are added. At the next “second 0 of a minute” cronjob-controller creates Job cron-tick-<minute> (SuccessfulCreate "Created job cron-tick-29948266") and 3 s later SawCompletedJob. Only the 2 newest finished Jobs are kept (successfulJobsHistoryLimit 2)',
    },
    manifest: () => cronManifest(),
  },
  {
    id: 'forbid',
    ok: true,
    title: { ja: '100 秒かかる仕事 + Forbid', en: '100 s of work + Forbid' },
    explain: {
      ja: '201。前の Job が動いている間は新しい Job を作らない (Event JobAlreadyActive "Not starting job because prior execution is running and concurrency policy is Forbid")。前の Job が終わった時点で、逃した直近の回が遅れて始まる (実測 09:49 の回が 09:49:42 に開始)',
      en: '201. While the previous Job runs, no new Job is created (Event JobAlreadyActive "Not starting job because prior execution is running and concurrency policy is Forbid"). When it finishes, the latest missed run starts late (measured: the 09:49 run started at 09:49:42)',
    },
    manifest: () => cronManifest({ concurrencyPolicy: 'Forbid', command: 'sleep 100' }),
  },
  {
    id: 'badschedule',
    ok: false,
    title: { ja: 'フィールドが 4 つの schedule', en: 'A 4-field schedule' },
    explain: {
      ja: '422 Invalid "spec.schedule: Invalid value: \"* * * *\": expected exactly 5 fields, found 4: [* * * *]"。分・時・日・月・曜日の 5 つが必要 ("61 * * * *" なら "end of range (61) above maximum (59): 61")',
      en: '422 Invalid "spec.schedule: Invalid value: \"* * * *\": expected exactly 5 fields, found 4: [* * * *]". Five fields are required: minute, hour, day, month, weekday ("61 * * * *" gives "end of range (61) above maximum (59): 61")',
    },
    manifest: () => cronManifest({ schedule: '* * * *' }),
  },
  {
    id: 'badpolicy',
    ok: false,
    title: { ja: 'concurrencyPolicy: Sometimes', en: 'concurrencyPolicy: Sometimes' },
    explain: {
      ja: '422 Invalid "spec.concurrencyPolicy: Unsupported value: \"Sometimes\": supported values: \"Allow\", \"Forbid\", \"Replace\""',
      en: '422 Invalid "spec.concurrencyPolicy: Unsupported value: \"Sometimes\": supported values: \"Allow\", \"Forbid\", \"Replace\""',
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
          <th className="w-40 py-1 pr-2">{t('コンポーネント', 'Component')}</th>
          <th className="w-44 py-1 pr-2">reason</th>
          <th className="py-1">{t('note (Event の本文)', 'note (Event text)')}</th>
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
  const fieldManager = { key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される書き手の名前', 'The writer name recorded in managedFields') };

  const suspended = cron?.spec?.suspend === true;
  const nextRun = cron && !suspended ? nextMinuteRun(cron.spec?.schedule, now) : null;
  const cronStatus = (cron?.status ?? {}) as { lastScheduleTime?: string; lastSuccessfulTime?: string; active?: Array<{ name?: string }> };
  const jobTemplate = (cron?.spec?.jobTemplate as { spec?: Record<string, unknown> } | undefined)?.spec;

  const deleteJob = (name: string, runId: string) => send(kubeSpec({ label: t(`Job ${name} を削除 (Background)`, `Delete Job ${name} (Background)`), method: 'DELETE', path: kpath(RES.jobs, name), params: [{ key: 'propagationPolicy', value: 'Background' }] }), runId);

  const cleanup = async () => {
    setCleaning(true);
    const runId = newRunId();
    try {
      if (cron) await send(kubeSpec({ label: t(`CronJob ${CRON} を削除`, `Delete CronJob ${CRON}`), method: 'DELETE', path: kpath(RES.cronjobs, CRON), params: [{ key: 'propagationPolicy', value: 'Background' }] }), runId);
      for (const name of jobNames.filter((n) => JOB_NAMES.includes(n) || n === MANUAL)) await deleteJob(name, runId);
      for (const p of orphans) await send(kubeSpec({ label: t(`Pod ${p.metadata.name} を削除`, `Delete Pod ${p.metadata.name}`), method: 'DELETE', path: kpath(RES.pods, p.metadata.name) }), runId);
    } finally {
      setCleaning(false);
    }
  };

  return (
    <Page
      title={t('Job と CronJob', 'Job and CronJob')}
      lead={t(
        <>
          <p>
            Deployment の Pod は「動き続けること」が目的ですが、<strong>Job</strong> の Pod は「最後まで走って成功すること」が目的です。Job は成功した Pod の数を数え、決めた回数 (completions) に届いたら終わります。失敗したら作り直し、上限を超えたら Job ごと失敗にします。
          </p>
          <p>
            <strong>CronJob</strong> は時刻表 (cron 形式) に従って Job を作るだけのオブジェクトです。CronJob → Job → Pod と、それぞれ別のコントローラ (cronjob-controller・job-controller) が 1 段ずつ作ります。このページでは両方を demo 名前空間で実際に動かします。
          </p>
        </>,
        <>
          <p>
            A Deployment’s Pods are meant to keep running; a <strong>Job</strong>’s Pods are meant to run to the end and succeed. A Job counts successful Pods and finishes when the count reaches completions. Failed Pods are replaced, and past a limit the whole Job fails.
          </p>
          <p>
            A <strong>CronJob</strong> only creates Jobs on a (cron-format) schedule. CronJob → Job → Pod: separate controllers (cronjob-controller, job-controller) each create one level. This page runs both for real in namespace demo.
          </p>
        </>,
      )}
    >
      <Card>
        <ul className="space-y-1 text-sm">
          {(['Job', 'CronJob'] as const).map((k) => (
            <li key={k}>
              <Badge color="indigo">{k}</Badge> {tr(KIND_INFO[k].what)} — <span className="text-slate-500">{t('動かすのは', 'acted on by')} {tr(KIND_INFO[k].actor)}</span>
            </li>
          ))}
          <li className="text-xs text-slate-500">
            {t(
              '用語: completions = 必要な成功の数、parallelism = 同時に動かす Pod の上限、backoffLimit = 許す失敗の数。cron 形式 = 「分 時 日 月 曜日」の 5 つのフィールドで時刻を表す書き方',
              'Terms: completions = how many successes are needed, parallelism = how many Pods may run at once, backoffLimit = how many failures are allowed. Cron format = five fields “minute hour day month weekday” describing times',
            )}
          </li>
        </ul>
      </Card>

      <Step n={1} title={t('Job を作る (POST)', 'Create a Job (POST)')} done={jobs.some((j) => JOB_NAMES.includes(j.metadata.name))}>
        <div className="flex flex-wrap gap-2">
          {JOB_PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === jobPresetId ? 'primary' : 'secondary'} onClick={() => setJobPresetId(p.id)}>
              {p.ok ? (p.fails ? '💥' : '✅') : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <p className="text-xs text-slate-500">{t('✅ 成功する Job / 💥 作れるが Job が失敗する / ❌ API サーバーが拒否する', '✅ the Job succeeds / 💥 created, but the Job fails / ❌ rejected by the API server')}</p>
        <Expectation ok={jobPreset.ok}>{tr(jobPreset.explain)}</Expectation>
        {exists && jobPreset.ok && (
          <Callout kind="warn">
            {t(`Job ${jm.metadata.name} はもうあります。このまま送ると 409 になります。`, `Job ${jm.metadata.name} already exists; sending now returns 409.`)}{' '}
            <Button small variant="secondary" onClick={() => void deleteJob(jm.metadata.name, newRunId())}>
              {t(`${jm.metadata.name} を消す (Background)`, `Delete ${jm.metadata.name} (Background)`)}
            </Button>
          </Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`Job ${jm.metadata.name} を作成`, `Create Job ${jm.metadata.name}`), method: 'POST', path: kpath(RES.jobs), params: [fieldManager], body: jm })}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={(e) => {
            setSentOk(jobPreset.ok);
            create.finish(e);
          }}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={sentOk} />}
      </Step>

      <Step n={2} title={t('job-controller が数えるのを見る', 'Watch job-controller count')} done={jobs.some((j) => j.status?.conditions?.some((c) => c.status === 'True' && (c.type === 'Complete' || c.type === 'Failed')))}>
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('このページの Job (ライブ)', 'This page’s Jobs (live)')}</h3>
          {jobs.length === 0 ? (
            <p className="text-xs text-slate-500">{t('まだありません。', 'None yet.')}</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <th className="py-1 pr-2">Job</th>
                  <th className="py-1 pr-2">completions / parallelism</th>
                  <th className="py-1 pr-2">status</th>
                  <th className="py-1 pr-2">conditions (True)</th>
                  <th className="py-1">{t('経過', 'Age')}</th>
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
        <ClusterBoard filter={(p) => isPageJob(p.metadata.labels?.[JOB_LABEL])} title={t('Job の Pod (ラベル batch.kubernetes.io/job-name、ライブ)', 'Job Pods (label batch.kubernetes.io/job-name, live)')} showEmptyNodes={false} />
        {create.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action')}>
            <SequenceDiagram entries={create.entries} />
          </Section>
        )}
        {create.last && <ChangeFeed since={create.last.since} kinds={['Job', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('誰が何をしたか (k3s v1.37.3 で実測した Event)', 'Who did what (Events measured on k3s v1.37.3)')}</h3>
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
              )}
            </li>
            <li>
              {t(
                '動いている Pod には finalizer batch.kubernetes.io/job-tracking が付く。終わった Pod では外れていた (job-controller が結果を数え終えた印)。終わった Pod は消されずに残る (Succeeded / Failed)',
                'Running Pods carry the finalizer batch.kubernetes.io/job-tracking; on finished Pods it was gone (job-controller has counted the result). Finished Pods are kept (Succeeded / Failed)',
              )}
            </li>
            <li>
              {t(
                'Never で失敗した Pod の作り直しは間隔が延びる (実測 10 秒 → 20 秒)。OnFailure では同じ Pod の中で kubelet が再起動する',
                'With Never, failed Pods are replaced with growing delays (measured 10 s → 20 s). With OnFailure kubelet restarts the container inside the same Pod',
              )}
            </li>
          </ul>
        </Card>
      </Step>

      <Step n={3} title={t('Job の中身を読む (GET)', 'Read a Job (GET)')}>
        {jobNames.length > 0 ? (
          <Field label="Job">
            <Select value={inspectTarget} onChange={setInspectName} options={jobNames.map((n) => ({ value: n, label: n }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('先に Step 1 で Job を作ってください。', 'Create a Job in Step 1 first.')}</Callout>
        )}
        <HttpExchange spec={kubeSpec({ label: t(`Job ${inspectTarget} を取得`, `Get Job ${inspectTarget}`), path: kpath(RES.jobs, inspectTarget || '(none)') })} runId={inspect.runId} disabled={!inspectTarget} sendLabel={t('取得 (GET)', 'Get (GET)')} onResponse={inspect.finish} />
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-64 py-1 pr-2">{t('フィールド', 'Field')}</th>
                <th className="py-1 pr-2">{t('意味', 'Meaning')}</th>
                <th className="w-36 py-1">{t('書くのは', 'Written by')}</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['spec.completions / parallelism', { ja: '必要な成功の数 / 同時に動かす上限 (省略時はどちらも 1)', en: 'Successes needed / max Pods at once (both 1 when omitted)' }, { ja: 'あなた', en: 'you' }],
                  ['spec.backoffLimit', { ja: '許す失敗の数。省略時 6', en: 'Failures allowed; 6 when omitted' }, { ja: 'あなた (既定は API サーバー)', en: 'you (default: API server)' }],
                  ['spec.activeDeadlineSeconds', { ja: 'Job 全体の制限時間。超えたら Pod を消して DeadlineExceeded', en: 'Time limit for the whole Job; past it the Pods are deleted (DeadlineExceeded)' }, { ja: 'あなた', en: 'you' }],
                  ['spec.ttlSecondsAfterFinished', { ja: '終わってから何秒で Job (と Pod) を消すか', en: 'Seconds after finishing before the Job (and Pods) are deleted' }, { ja: 'あなた', en: 'you' }],
                  ['spec.template.spec.restartPolicy', { ja: 'Never (失敗 → 新しい Pod) か OnFailure (同じ Pod で再起動)。Always は不可', en: 'Never (failure → new Pod) or OnFailure (restart in the same Pod). Always is not allowed' }, { ja: 'あなた', en: 'you' }],
                  ['spec.selector, template labels', { ja: 'batch.kubernetes.io/controller-uid=<Job の uid>。job-name ラベルも付く', en: 'batch.kubernetes.io/controller-uid=<Job uid>, plus job-name labels' }, { ja: 'API サーバー', en: 'API server' }],
                  ['status.active / ready / succeeded / failed', { ja: '今動いている数と、数え終えた成功・失敗', en: 'Pods running now, and counted successes / failures' }, { ja: 'job-controller', en: 'job-controller' }],
                  ['status.conditions', { ja: 'SuccessCriteriaMet + Complete、または FailureTarget + Failed', en: 'SuccessCriteriaMet + Complete, or FailureTarget + Failed' }, { ja: 'job-controller', en: 'job-controller' }],
                  ['status.startTime / completionTime', { ja: '開始・完了の時刻 (失敗した Job に completionTime はない)', en: 'Start / completion time (no completionTime on a failed Job)' }, { ja: 'job-controller', en: 'job-controller' }],
                ] as Array<[string, Text, Text]>
              ).map(([field, meaning, who]) => (
                <tr key={field} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2 font-mono">{field}</td>
                  <td className="py-1 pr-2">{tr(meaning)}</td>
                  <td className="py-1">{tr(who)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Step>

      <Step n={4} title={t('Job を消す: Pod はどうなる?', 'Delete a Job: what happens to its Pods?')}>
        <div className="flex flex-wrap gap-2">
          <Button small variant={delMode === 'default' ? 'primary' : 'secondary'} onClick={() => setDelMode('default')}>
            ⚠️ {t('propagationPolicy なし', 'No propagationPolicy')}
          </Button>
          <Button small variant={delMode === 'background' ? 'primary' : 'secondary'} onClick={() => setDelMode('background')}>
            ✅ propagationPolicy=Background
          </Button>
        </div>
        <Expectation ok>
          {delMode === 'default'
            ? t(
                '200 で Job が返る (finalizers ["orphan"]) と同時に Warning ヘッダ: 299 "child pods are preserved by default when jobs are deleted; set propagationPolicy=Background to remove them or set propagationPolicy=Orphan to suppress this warning"。Job は消えるが Pod は残り、ownerReferences が外れた「孤児」になる',
                '200 with the Job (finalizers ["orphan"]) and a Warning header: 299 "child pods are preserved by default when jobs are deleted; set propagationPolicy=Background to remove them or set propagationPolicy=Orphan to suppress this warning". The Job goes away but its Pods stay as orphans without ownerReferences',
              )
            : t(
                '200 で {"kind":"Status","status":"Success"} が返り、Warning はなし。ガベージコレクタが Pod も消す (実測 1 秒以内)。kubectl delete job もこれと同じ propagationPolicy: Background を送る',
                '200 with {"kind":"Status","status":"Success"}, no Warning. The garbage collector deletes the Pods too (measured within 1 s). kubectl delete job sends this same propagationPolicy: Background',
              )}
        </Expectation>
        {jobNames.length > 0 && (
          <Field label={t('消す Job', 'Job to delete')}>
            <Select value={delTarget} onChange={setDelName} options={jobNames.map((n) => ({ value: n, label: n }))} />
          </Field>
        )}
        <HttpExchange
          spec={kubeSpec({
            label: t(`Job ${delTarget} を削除`, `Delete Job ${delTarget}`),
            method: 'DELETE',
            path: kpath(RES.jobs, delTarget || '(none)'),
            params: delMode === 'background' ? [{ key: 'propagationPolicy', value: 'Background', hint: t('持ち主を消したら、持ち物 (Pod) もガベージコレクタに消させる', 'Have the garbage collector delete the dependents (Pods) too') }] : [],
          })}
          runId={del.runId}
          disabled={!delTarget}
          sendLabel={t('削除 (DELETE)', 'Delete (DELETE)')}
          onResponse={del.finish}
        />
        {del.last && <ResultSummary entry={del.last.entry} expectOk />}
        {orphans.length > 0 && (
          <Callout kind="warn" title={t('持ち主のいない Job の Pod', 'Job Pods without an owner')}>
            <span className="font-mono text-xs">{orphans.map((p) => p.metadata.name).join(', ')}</span> — {t('job-name ラベルは残っているが、もうどの Job も数えていない。下の片付けボタンで消せる', 'they still carry the job-name label, but no Job counts them any more. The cleanup button below deletes them')}
          </Callout>
        )}
        {del.last && <ChangeFeed since={del.last.since} kinds={['Job', 'Pod']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
      </Step>

      <Step n={5} title={t('CronJob を作る: 毎分 Job が生まれる', 'Create a CronJob: a Job every minute')} done={cronJobs.length > 0}>
        <div className="flex flex-wrap gap-2">
          {CRON_PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === cronPresetId ? 'primary' : 'secondary'} onClick={() => setCronPresetId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={cronPreset.ok}>{tr(cronPreset.explain)}</Expectation>
        {cron && cronPreset.ok && <Callout kind="warn">{t(`CronJob ${CRON} はもうあります (送ると 409)。作り直すなら下の片付けで消してから。`, `CronJob ${CRON} already exists (sending returns 409). Delete it with the cleanup below to start over.`)}</Callout>}
        <HttpExchange
          spec={kubeSpec({ label: t(`CronJob ${CRON} を作成`, `Create CronJob ${CRON}`), method: 'POST', path: kpath(RES.cronjobs), params: [fieldManager], body: cm })}
          runId={cronRun.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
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
                  {t('次の実行まで', 'Next run in')} {Math.max(0, Math.ceil((nextRun - now) / 1000))}s → {CRON}-{Math.floor(nextRun / 60000)}
                </Badge>
              ) : (
                <Badge>{t('この schedule のカウントダウンは非対応', 'No countdown for this schedule')}</Badge>
              )}
              <span className="text-xs text-slate-500">
                lastScheduleTime {cronStatus.lastScheduleTime ?? '-'} · lastSuccessfulTime {cronStatus.lastSuccessfulTime ?? '-'} · active {(cronStatus.active ?? []).map((a) => a.name).join(', ') || '-'}
              </span>
            </div>
            <p className="mt-2 text-xs text-slate-500">
              {t(
                'Job 名の数字は「予定時刻を Unix 時刻の分で表したもの」(29948266 × 60 秒 = 2026-12-10T09:46:00Z)。Job には annotation batch.kubernetes.io/cronjob-scheduled-timestamp も付く',
                'The number in the Job name is the scheduled time in minutes since the Unix epoch (29948266 × 60 s = 2026-12-10T09:46:00Z). Jobs also get the annotation batch.kubernetes.io/cronjob-scheduled-timestamp',
              )}
            </p>
          </Card>
        )}
        {cronRun.last && <ChangeFeed since={cronRun.last.since} kinds={['CronJob', 'Job', 'Pod', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('cronjob-controller の Event (実測)', 'cronjob-controller Events (measured)')}</h3>
          <EventTable
            rows={[
              ['cronjob-controller', 'SuccessfulCreate', 'Created job cron-tick-29948266'],
              ['cronjob-controller', 'SawCompletedJob', 'Saw completed job: cron-tick-29948266, condition: Complete'],
              ['cronjob-controller', 'SuccessfulDelete', 'Deleted job cron-tick-29948266'],
              ['cronjob-controller', 'JobAlreadyActive', 'Not starting job because prior execution is running and concurrency policy is Forbid'],
              ['cronjob-controller', 'UnexpectedJob (Warning)', 'Saw a job that the controller did not create or forgot: cron-tick-manual'],
            ]}
          />
          <h3 className="mt-3 mb-2 text-sm font-semibold">concurrencyPolicy ({t('前の Job がまだ動いているとき', 'when the previous Job is still running')})</h3>
          <ul className="list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>
              <strong>Allow</strong> ({t('既定', 'default')}) — {t('気にせず次の Job を作る', 'creates the next Job regardless')}
            </li>
            <li>
              <strong>Forbid</strong> — {t('作らない (JobAlreadyActive)。前が終わった時点で直近の 1 回だけが遅れて始まり、それより前に逃した回は飛ばされる (実測: 09:50 の回は実行されず、09:51 の回が 09:51:26 に開始)', 'does not create it (JobAlreadyActive). When the previous one finishes, only the latest missed run starts late; earlier missed runs are skipped (measured: the 09:50 run never ran; the 09:51 run started at 09:51:26)')}
            </li>
            <li>
              <strong>Replace</strong> — {t('前の Job を消してから新しい Job を作る (同じ秒に SuccessfulDelete → SuccessfulCreate)。消された Job の Pod も消える', 'deletes the previous Job, then creates the new one (SuccessfulDelete → SuccessfulCreate in the same second). The replaced Job’s Pods are deleted too')}
            </li>
            <li>
              {t('履歴: successfulJobsHistoryLimit (既定 3)・failedJobsHistoryLimit (既定 1) を超えた古い Job は cronjob-controller が消す', 'History: old Jobs beyond successfulJobsHistoryLimit (default 3) / failedJobsHistoryLimit (default 1) are deleted by cronjob-controller')}
            </li>
          </ul>
        </Card>
      </Step>

      <Step n={6} title={t('止める・手で起こす', 'Suspend and run by hand')}>
        {!cron && <Callout kind="info">{t('先に Step 5 で CronJob cron-tick を作ってください。', 'Create CronJob cron-tick in Step 5 first.')}</Callout>}
        <h3 className="text-sm font-semibold">{suspended ? t('再開する (suspend: false)', 'Resume (suspend: false)') : t('止める (suspend: true)', 'Suspend (suspend: true)')}</h3>
        <Expectation ok>
          {suspended
            ? t(
                '200。逃した回のうち直近の 1 回分の Job がすぐに作られる (実測: 09:53:21 に再開 → 同じ秒に cron-tick-29948273。09:52 の回は作られない)。そのあとは毎分に戻る',
                '200. A Job for the most recent missed run is created at once (measured: resumed 09:53:21 → cron-tick-29948273 in the same second; no Job for 09:52). Then it is back to every minute',
              )
            : t(
                '200。次の分から Job が作られなくなる。すでに動いている Job は止まらず最後まで走る。suspend したことの Event は出ない',
                '200. From the next minute on no Jobs are created. Jobs already running are not stopped and run to the end. No Event is recorded for suspending',
              )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`CronJob ${CRON} の suspend を ${!suspended} に`, `Set suspend=${!suspended} on CronJob ${CRON}`), method: 'PATCH', path: kpath(RES.cronjobs, CRON), contentType: CT.merge, params: [fieldManager], body: { spec: { suspend: !suspended } } })}
          runId={ops.runId}
          disabled={!cron}
          sendLabel={t('PATCH を送る', 'Send PATCH')}
          onResponse={ops.finish}
        />
        <h3 className="text-sm font-semibold">{t(`テンプレートから手で Job を起こす (${MANUAL})`, `Start a Job from the template by hand (${MANUAL})`)}</h3>
        <p className="text-sm text-slate-600">
          {t(
            <>
              <code>kubectl create job {MANUAL} --from=cronjob/{CRON} -v=8</code> は CronJob を GET し、jobTemplate を写した Job を <code>POST …/jobs?fieldManager=kubectl-create&amp;fieldValidation=Strict</code> で送ります。付け足すのは annotation <code>cronjob.kubernetes.io/instantiate: manual</code> と、CronJob を持ち主にする ownerReference だけです。同じものを JSON で送ります。
            </>,
            <>
              <code>kubectl create job {MANUAL} --from=cronjob/{CRON} -v=8</code> GETs the CronJob and POSTs a Job copied from its jobTemplate to <code>POST …/jobs?fieldManager=kubectl-create&amp;fieldValidation=Strict</code>. All it adds is the annotation <code>cronjob.kubernetes.io/instantiate: manual</code> and an ownerReference to the CronJob. Here you send the same as JSON.
            </>,
          )}
        </p>
        <Expectation ok>
          {t(
            '201。job-controller が Pod を作って走らせる。cronjob-controller は自分で作っていない Job として Warning UnexpectedJob "Saw a job that the controller did not create or forgot: cron-tick-manual" を出すが、履歴の数には入れる (新しい Job が終わると SuccessfulDelete "Deleted job cron-tick-manual")',
            '201. job-controller creates and runs a Pod. cronjob-controller reports Warning UnexpectedJob "Saw a job that the controller did not create or forgot: cron-tick-manual" since it did not create it, yet counts it in the history (when newer Jobs finish: SuccessfulDelete "Deleted job cron-tick-manual")',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t(`${CRON} から Job ${MANUAL} を作成`, `Create Job ${MANUAL} from ${CRON}`),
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
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={ops.finish}
        />
        {ops.last && <ResultSummary entry={ops.last.entry} expectOk />}
        {ops.entries.length > 0 && <SequenceDiagram entries={ops.entries} />}
      </Step>

      <Section title={t('片付け', 'Cleanup')}>
        <Card>
          <p className="text-sm text-slate-600">
            {t(
              `CronJob ${CRON} を消し (その Job と Pod もまとめて消える。CronJob の削除は既定でも連鎖し、Warning も出ない)、次に Job ${[...JOB_NAMES, MANUAL].join(' / ')} を propagationPolicy=Background で消し、最後に持ち主のいなくなった Job の Pod を消します。`,
              `Deletes CronJob ${CRON} (its Jobs and Pods go with it; deleting a CronJob cascades even by default, without a Warning), then Jobs ${[...JOB_NAMES, MANUAL].join(' / ')} with propagationPolicy=Background, then any orphaned Job Pods.`,
            )}
          </p>
          <div className="mt-2 flex items-center gap-2">
            <Button variant="danger" small disabled={cleaning || (!cron && jobs.length === 0 && orphans.length === 0)} onClick={() => void cleanup()}>
              {cleaning ? t('削除中…', 'Deleting…') : t('このページのリソースを削除', 'Delete this page’s resources')}
            </Button>
            <span className="text-xs text-slate-500">
              CronJob {cron ? 1 : 0} · Job {jobs.length} · {t('孤児 Pod', 'orphan Pods')} {orphans.length}
            </span>
          </div>
        </Card>
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-56 py-1 pr-2">{t('エラー', 'Error')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['422 spec.template.spec.restartPolicy: Required value: valid values: "OnFailure", "Never"', { ja: 'restartPolicy が Always か省略', en: 'restartPolicy is Always or omitted' }, { ja: 'Never か OnFailure を書く', en: 'Set Never or OnFailure' }],
                  ['422 spec.schedule: … expected exactly 5 fields, found 4', { ja: 'cron 形式のフィールド数が違う', en: 'Wrong number of cron fields' }, { ja: '分 時 日 月 曜日 の 5 つにする', en: 'Use five fields: minute hour day month weekday' }],
                  ['422 spec.schedule: … end of range (61) above maximum (59)', { ja: '値が範囲外', en: 'A value is out of range' }, { ja: '分は 0–59', en: 'Minutes are 0–59' }],
                  ['422 spec.concurrencyPolicy: Unsupported value', { ja: 'Allow / Forbid / Replace 以外', en: 'Not Allow / Forbid / Replace' }, { ja: '3 つのどれかにする', en: 'Use one of the three' }],
                  ['422 metadata.ownerReferences[0].uid: Required value: must not be empty', { ja: '持ち主 (CronJob) の uid が空', en: 'The owner (CronJob) uid is empty' }, { ja: 'CronJob を GET して uid を写す', en: 'GET the CronJob and copy its uid' }],
                  ['409 AlreadyExists', { ja: '同じ名前の Job / CronJob がある', en: 'A Job / CronJob with that name exists' }, { ja: '消してから作り直す (Step 4 / 片付け)', en: 'Delete it first, then recreate (Step 4 / cleanup)' }],
                  ['Warning 299 child pods are preserved by default …', { ja: 'propagationPolicy なしで Job を消した → Pod が孤児で残る', en: 'Deleted a Job without propagationPolicy → its Pods stay as orphans' }, { ja: 'propagationPolicy=Background を付ける', en: 'Add propagationPolicy=Background' }],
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

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'The same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo get jobs,cronjobs,pods</code>
          </li>
          <li>
            <code>kubectl -n demo logs -l batch.kubernetes.io/job-name=job-fail</code> — {t('失敗した Pod のログ (Never なら Pod が残っている)', 'logs of the failed Pods (they remain with Never)')}
          </li>
          <li>
            <code>kubectl -n demo create job {MANUAL} --from=cronjob/{CRON}</code> — {t('Step 6 と同じ', 'same as Step 6')}
          </li>
          <li>
            <code>kubectl -n demo patch cronjob {CRON} -p '{'{"spec":{"suspend":true}}'}'</code>
          </li>
          <li>
            <code>kubectl -n demo delete job job-once</code> — {t('kubectl は propagationPolicy: Background を送るので Pod も消える', 'kubectl sends propagationPolicy: Background, so the Pods go too')}
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/workloads/pods">Pods</Link> — {t('Job が作る Pod そのもの (restartPolicy・終了コード)', 'the Pods a Job creates (restartPolicy, exit codes)')}
          </li>
          <li>
            <Link to="/labels/ownership">{t('所有と養子縁組', 'Ownership and adoption')}</Link> — {t('ownerReferences と propagationPolicy', 'ownerReferences and propagationPolicy')}
          </li>
          <li>
            <Link to="/basics/control-loop">{t('宣言と制御ループ', 'Desired state and control loops')}</Link> — {t('job-controller も同じ「差を埋める」ループ', 'job-controller is the same “close the gap” loop')}
          </li>
          <li>
            <Link to="/inspect/events">Events</Link> — {t('コントローラが残す Event を読む', 'read the Events controllers leave')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
