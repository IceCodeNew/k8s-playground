import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Page, Section, Select, Step, inputBase, type BadgeColor } from '../components/ui';
import { getObject, listOf, podRestarts, podStatusText, useCluster, type ContainerStatus, type K8sObject } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { ACCEPT_TABLE, CT, kpath, kubeSpec, RES, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun } from '../lib/trace';

// 実測: local://facts-containers.md (namespace probe-containers で同じマニフェストを流した結果)

const BUSYBOX = 'busybox:1.37';
const WHOAMI = 'traefik/whoami:v1.12.0';

function pod(name: string, spec: Record<string, unknown>): Manifest {
  return { apiVersion: 'v1', kind: 'Pod', metadata: { name }, spec: { terminationGracePeriodSeconds: 1, ...spec } };
}

function qosPod(name: string, resources: Record<string, unknown>): Manifest {
  return pod(name, { containers: [{ name: 'app', image: WHOAMI, resources }] });
}

type Group = 'share' | 'init' | 'state' | 'args' | 'qos';

const GROUPS: Array<{ id: Group; title: Text }> = [
  { id: 'share', title: { ja: '共有', en: 'Sharing' } },
  { id: 'init', title: { ja: 'init とサイドカー', en: 'Init & sidecars' } },
  { id: 'state', title: { ja: '状態と理由', en: 'States & reasons' } },
  { id: 'args', title: { ja: 'command / args', en: 'command / args' } },
  { id: 'qos', title: { ja: 'resources と QoS', en: 'resources & QoS' } },
];

type Preset = { id: string; group: Group; ok: boolean; title: Text; explain: Text; manifest: () => Manifest };

const PRESETS: Preset[] = [
  {
    id: 'duo',
    group: 'share',
    ok: true,
    title: { ja: 'ctr-duo: 3 コンテナでネットワークとボリュームを共有', en: 'ctr-duo: 3 containers sharing network and a volume' },
    explain: {
      ja: '201。12 秒後の時点で READY 3/3 Running。client のログに whoami の JSON ("host":"localhost:8080"、remoteAddr 127.0.0.1:…、hostname は Pod 名) が出る = 同じ Pod のコンテナには localhost で届く。reader のログに [reader] {…} が出る = client が emptyDir に書いたファイルを reader が読める',
      en: '201. READY 3/3 Running when checked 12 s later. client’s log shows whoami’s JSON ("host":"localhost:8080", remoteAddr 127.0.0.1:…, hostname = the Pod name): containers in one Pod reach each other on localhost. reader’s log shows [reader] {…}: the file client wrote into the emptyDir is visible to reader',
    },
    manifest: () =>
      pod('ctr-duo', {
        volumes: [{ name: 'shared', emptyDir: {} }],
        containers: [
          { name: 'web', image: WHOAMI, args: ['--port=8080', '--name=duo'], ports: [{ containerPort: 8080, name: 'http' }] },
          {
            name: 'client',
            image: BUSYBOX,
            command: ['sh', '-c', 'while true; do wget -qO- http://localhost:8080/api | tee -a /data/answers.txt; sleep 5; done'],
            volumeMounts: [{ name: 'shared', mountPath: '/data' }],
          },
          {
            name: 'reader',
            image: BUSYBOX,
            command: ['sh', '-c', 'touch /data/answers.txt; tail -f /data/answers.txt | while read line; do echo "[reader] $line"; done'],
            volumeMounts: [{ name: 'shared', mountPath: '/data', readOnly: true }],
          },
        ],
      }),
  },
  {
    id: 'init',
    group: 'init',
    ok: true,
    title: { ja: 'ctr-init: init コンテナが先に終わる', en: 'ctr-init: the init container finishes first' },
    explain: {
      ja: '201。STATUS は Init:0/1 (READY 0/1) が約 5 秒 → Running 1/1。app のログは "app sees: done-by-step1" = init コンテナが終わってから app が起動した。PodInitializing は init のあと app のイメージを pull している間だけ見える (キャッシュ済みなら Init:0/1 から Running に直行)',
      en: '201. STATUS Init:0/1 (READY 0/1) for about 5 s → Running 1/1. app’s log says "app sees: done-by-step1": app started only after the init container finished. PodInitializing shows only while the app image is pulled after the inits (cached image: straight from Init:0/1 to Running)',
    },
    manifest: () =>
      pod('ctr-init', {
        volumes: [{ name: 'shared', emptyDir: {} }],
        initContainers: [
          { name: 'step1', image: BUSYBOX, command: ['sh', '-c', 'echo step1 start; sleep 5; echo done-by-step1 > /data/ready.txt; echo step1 end'], volumeMounts: [{ name: 'shared', mountPath: '/data' }] },
        ],
        containers: [{ name: 'app', image: BUSYBOX, command: ['sh', '-c', 'echo app sees: $(cat /data/ready.txt); sleep 3600'], volumeMounts: [{ name: 'shared', mountPath: '/data' }] }],
      }),
  },
  {
    id: 'init-fail',
    group: 'init',
    ok: false,
    title: { ja: 'ctr-init-fail: init コンテナが exit 1', en: 'ctr-init-fail: the init container exits 1' },
    explain: {
      ja: '201 だが phase は Pending のまま。STATUS Init:Error、RESTARTS が 1 (2s ago) → 2 → 3 … と増える (init の再実行は約 +1 s、+13 s、+35 s、+71 s と間隔が倍に)。app は一度も起動せず state.waiting.reason PodInitializing。Initialized=False ContainersNotInitialized "containers with incomplete status: [check]"',
      en: '201, but phase stays Pending. STATUS Init:Error, RESTARTS goes 1 (2s ago) → 2 → 3 … (reruns at about +1 s, +13 s, +35 s, +71 s, doubling). app never starts: state.waiting.reason PodInitializing. Initialized=False ContainersNotInitialized "containers with incomplete status: [check]"',
    },
    manifest: () =>
      pod('ctr-init-fail', {
        initContainers: [{ name: 'check', image: BUSYBOX, command: ['sh', '-c', 'echo checking database...; exit 1'] }],
        containers: [{ name: 'app', image: WHOAMI }],
      }),
  },
  {
    id: 'sidecar',
    group: 'init',
    ok: true,
    title: { ja: 'ctr-sidecar: ネイティブサイドカー', en: 'ctr-sidecar: a native sidecar' },
    explain: {
      ja: '201。Init:0/1 → 1 秒以内に 2/2 Running。READY はサイドカーも数える。initContainerStatuses の log-shipper は started: true で running のまま (普通の init コンテナは terminated Completed)。log-shipper のログに [shipper] request N',
      en: '201. Init:0/1 → 2/2 Running within a second. READY counts the sidecar. In initContainerStatuses, log-shipper stays running with started: true (a normal init container ends terminated Completed). log-shipper’s log shows [shipper] request N',
    },
    manifest: () =>
      pod('ctr-sidecar', {
        volumes: [{ name: 'logs', emptyDir: {} }],
        initContainers: [
          {
            name: 'log-shipper',
            image: BUSYBOX,
            restartPolicy: 'Always',
            command: ['sh', '-c', 'touch /logs/app.log; tail -f /logs/app.log | while read l; do echo "[shipper] $l"; done'],
            volumeMounts: [{ name: 'logs', mountPath: '/logs' }],
          },
        ],
        containers: [{ name: 'app', image: BUSYBOX, command: ['sh', '-c', 'i=0; while true; do i=$((i+1)); echo "request $i" >> /logs/app.log; sleep 3; done'], volumeMounts: [{ name: 'logs', mountPath: '/logs' }] }],
      }),
  },
  {
    id: 'badimage',
    group: 'state',
    ok: false,
    title: { ja: 'ctr-badimage: 存在しないタグ', en: 'ctr-badimage: a tag that does not exist' },
    explain: {
      ja: '201 (API サーバーはイメージの存在を確かめない)。ContainerCreating → 約 2 秒で ErrImagePull → 約 18 秒で ImagePullBackOff → 以後交互。RESTARTS は 0 のまま (コンテナは一度も起動していない)。メッセージの最後は "docker.io/traefik/whoami:v9.9.9-nope: not found"',
      en: '201 (the API server does not check that images exist). ContainerCreating → ErrImagePull after about 2 s → ImagePullBackOff after about 18 s → alternating. RESTARTS stays 0 (the container never started). The message ends in "docker.io/traefik/whoami:v9.9.9-nope: not found"',
    },
    manifest: () => pod('ctr-badimage', { containers: [{ name: 'app', image: 'traefik/whoami:v9.9.9-nope' }] }),
  },
  {
    id: 'crash',
    group: 'state',
    ok: false,
    title: { ja: 'ctr-crash: 起動して 1 秒で exit 3', en: 'ctr-crash: exits 3 one second after start' },
    explain: {
      ja: '201。Running → Error (exitCode 3) → 再起動の繰り返し。再起動は約 +3 s、+18 s、+46 s、+94 s、+180 s (back-off 10s → 20s → 40s → 1m20s)。STATUS は待ち時間の大半で Error、再起動の少し前だけ CrashLoopBackOff (message "back-off 1m20s restarting failed container=app pod=…")',
      en: '201. Running → Error (exitCode 3) → restarts over and over, at about +3 s, +18 s, +46 s, +94 s, +180 s (back-off 10s → 20s → 40s → 1m20s). STATUS shows Error most of the wait and CrashLoopBackOff only shortly before a restart (message "back-off 1m20s restarting failed container=app pod=…")',
    },
    manifest: () => pod('ctr-crash', { containers: [{ name: 'app', image: BUSYBOX, command: ['sh', '-c', 'echo starting; sleep 1; echo giving up; exit 3'] }] }),
  },
  {
    id: 'oom',
    group: 'state',
    ok: false,
    title: { ja: 'ctr-oom: limit 32Mi で 100Mi 使う', en: 'ctr-oom: uses 100Mi under a 32Mi limit' },
    explain: {
      ja: '201、qosClass Burstable (memory しか書いていない)。10 秒以内に 0/1 OOMKilled、exitCode 137 (= 128 + SIGKILL の 9)、phase Failed (restartPolicy Never)。ログは "allocating 100Mi" だけで "survived" は出ない。OOM 専用の Event はない',
      en: '201, qosClass Burstable (only memory is set). Within 10 s 0/1 OOMKilled, exitCode 137 (= 128 + SIGKILL 9), phase Failed (restartPolicy Never). The log has only "allocating 100Mi", never "survived". There is no OOM-specific Event',
    },
    manifest: () =>
      pod('ctr-oom', {
        restartPolicy: 'Never',
        containers: [
          { name: 'hog', image: BUSYBOX, command: ['sh', '-c', 'echo allocating 100Mi; head -c 100m /dev/zero | tail; echo survived'], resources: { requests: { memory: '32Mi' }, limits: { memory: '32Mi' } } },
        ],
      }),
  },
  {
    id: 'done',
    group: 'state',
    ok: true,
    title: { ja: 'ctr-done: 1 回だけ動いて exit 0', en: 'ctr-done: runs once and exits 0' },
    explain: {
      ja: '201。0/1 Completed、phase Succeeded、state.terminated { exitCode 0, reason Completed }、ログ "hello"。restartPolicy Never なので再起動しない (exit 7 なら Error / phase Failed)',
      en: '201. 0/1 Completed, phase Succeeded, state.terminated { exitCode 0, reason Completed }, log "hello". restartPolicy Never, so no restart (exit 7 would give Error / phase Failed)',
    },
    manifest: () => pod('ctr-done', { restartPolicy: 'Never', containers: [{ name: 'once', image: BUSYBOX, command: ['sh', '-c', 'echo hello; exit 0'] }] }),
  },
  {
    id: 'args',
    group: 'args',
    ok: true,
    title: { ja: 'ctr-args: command / args と $(VAR)', en: 'ctr-args: command / args and $(VAR)' },
    explain: {
      ja: '201。1/4 NotReady (whoami 以外の 3 つは終わって Completed)。echo のログは "greeting=hello missing=$(NOPE) escaped=$(GREETING) shellvar=$GREETING"、shell は "shell sees hello and hello"、default (command なし) は CMD の sh がすぐ終わって空、whoami は args だけ替えて ENTRYPOINT /whoami のまま "Starting up on port 8081"',
      en: '201. 1/4 NotReady (all but whoami finish as Completed). echo logs "greeting=hello missing=$(NOPE) escaped=$(GREETING) shellvar=$GREETING", shell logs "shell sees hello and hello", default (no command) runs CMD sh which exits at once with an empty log, whoami only replaces args and keeps ENTRYPOINT /whoami: "Starting up on port 8081"',
    },
    manifest: () =>
      pod('ctr-args', {
        restartPolicy: 'Never',
        containers: [
          { name: 'echo', image: BUSYBOX, command: ['echo'], args: ['greeting=$(GREETING)', 'missing=$(NOPE)', 'escaped=$$(GREETING)', 'shellvar=$GREETING'], env: [{ name: 'GREETING', value: 'hello' }] },
          { name: 'shell', image: BUSYBOX, command: ['sh', '-c', 'echo shell sees $GREETING and $(GREETING)'], env: [{ name: 'GREETING', value: 'hello' }] },
          { name: 'default', image: BUSYBOX },
          { name: 'whoami', image: WHOAMI, args: ['--port=8081', '--name=$(NAME)'], env: [{ name: 'NAME', value: 'from-env' }] },
        ],
      }),
  },
  {
    id: 'qos-be',
    group: 'qos',
    ok: true,
    title: { ja: 'ctr-qos-be: resources なし', en: 'ctr-qos-be: no resources' },
    explain: { ja: '201。POST の応答の時点で status.qosClass: BestEffort', en: '201. The POST response already has status.qosClass: BestEffort' },
    manifest: () => qosPod('ctr-qos-be', {}),
  },
  {
    id: 'qos-burst',
    group: 'qos',
    ok: true,
    title: { ja: 'ctr-qos-burst: requests だけ', en: 'ctr-qos-burst: requests only' },
    explain: { ja: '201、status.qosClass: Burstable', en: '201, status.qosClass: Burstable' },
    manifest: () => qosPod('ctr-qos-burst', { requests: { cpu: '50m', memory: '32Mi' } }),
  },
  {
    id: 'qos-guar',
    group: 'qos',
    ok: true,
    title: { ja: 'ctr-qos-guar: requests = limits', en: 'ctr-qos-guar: requests = limits' },
    explain: {
      ja: '201、status.qosClass: Guaranteed。cpu と memory の両方で requests = limits のときだけ。limits だけ書いても requests が limits からコピーされて Guaranteed になる (Step 5 の resize に使う)',
      en: '201, status.qosClass: Guaranteed, only when requests = limits for both cpu and memory. Writing only limits also gives Guaranteed: requests are copied from limits (Step 5 resizes this Pod)',
    },
    manifest: () => qosPod('ctr-qos-guar', { requests: { cpu: '50m', memory: '32Mi' }, limits: { cpu: '50m', memory: '32Mi' } }),
  },
  {
    id: 'qos-bad',
    group: 'qos',
    ok: false,
    title: { ja: 'ctr-qos-bad: requests > limits', en: 'ctr-qos-bad: requests > limits' },
    explain: {
      ja: '422 Invalid "Pod \\"ctr-qos-bad\\" is invalid: [spec.containers[0].resources.requests: Invalid value: \\"100m\\": must be less than or equal to cpu limit of 50m, spec.containers[0].resources.requests: Invalid value: \\"64Mi\\": must be less than or equal to memory limit of 32Mi]"',
      en: '422 Invalid "Pod \\"ctr-qos-bad\\" is invalid: [spec.containers[0].resources.requests: Invalid value: \\"100m\\": must be less than or equal to cpu limit of 50m, spec.containers[0].resources.requests: Invalid value: \\"64Mi\\": must be less than or equal to memory limit of 32Mi]"',
    },
    manifest: () => qosPod('ctr-qos-bad', { requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '50m', memory: '32Mi' } }),
  },
];

/** このページが demo に作る Pod の名前 (片付けはこの名前だけを消す) */
const PAGE_PODS = PRESETS.map((p) => p.manifest().metadata.name);

type Resources = { requests?: Record<string, string>; limits?: Record<string, string> };
type CtrKind = 'init' | 'sidecar' | 'app' | 'ephemeral';
type CtrRow = { name: string; kind: CtrKind; status?: ContainerStatus & { resources?: Resources } };

/** spec の順 (init → app → ephemeral) にコンテナを並べ、status を名前で引く (status は名前順に並ぶため) */
function containerRows(p: K8sObject): CtrRow[] {
  const st = p.status;
  const find = (list: ContainerStatus[] | undefined, name: string) => list?.find((c) => c.name === name);
  const eph = (p.spec?.ephemeralContainers as Array<{ name: string }> | undefined) ?? [];
  const ephSt = st?.ephemeralContainerStatuses as ContainerStatus[] | undefined;
  return [
    ...(p.spec?.initContainers ?? []).map((c): CtrRow => ({ name: c.name, kind: c.restartPolicy === 'Always' ? 'sidecar' : 'init', status: find(st?.initContainerStatuses, c.name) })),
    ...(p.spec?.containers ?? []).map((c): CtrRow => ({ name: c.name, kind: 'app', status: find(st?.containerStatuses, c.name) })),
    ...eph.map((c): CtrRow => ({ name: c.name, kind: 'ephemeral', status: find(ephSt, c.name) })),
  ];
}

const KIND_LABEL: Record<CtrKind, Text> = {
  init: { ja: 'init', en: 'init' },
  sidecar: { ja: 'サイドカー', en: 'sidecar' },
  app: { ja: 'アプリ', en: 'app' },
  ephemeral: { ja: 'エフェメラル', en: 'ephemeral' },
};

function stateOf(cs: CtrRow['status']): { label: string; color: BadgeColor; message?: string } {
  const s = cs?.state;
  if (s?.running) return { label: 'running', color: 'green' };
  if (s?.terminated) {
    const r = s.terminated.reason ?? '';
    return { label: `terminated: ${r} (exit ${s.terminated.exitCode ?? '?'})`, color: s.terminated.exitCode === 0 ? 'slate' : 'red', message: s.terminated.message };
  }
  if (s?.waiting) return { label: `waiting: ${s.waiting.reason ?? ''}`, color: 'amber', message: s.waiting.message };
  return { label: '—', color: 'slate' };
}

/** 選んだ Pod のコンテナごとの state / restartCount / ready (informer のライブの値) */
function ContainerPanel({ p }: { p: K8sObject }) {
  const rows = containerRows(p);
  return (
    <Card>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <span className="font-mono font-semibold">{p.metadata.name}</span>
        <Badge color="indigo">STATUS {podStatusText(p)}</Badge>
        <Badge>phase {p.status?.phase ?? '—'}</Badge>
        <Badge color="violet">qosClass {p.status?.qosClass ?? '—'}</Badge>
        <Badge>RESTARTS {podRestarts(p)}</Badge>
        <span className="text-slate-500">{p.spec?.nodeName ?? 'Pending'}</span>
      </div>
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-slate-200 text-left text-slate-500">
            <th className="w-28 py-1 pr-2">{t('種類', 'Kind')}</th>
            <th className="w-28 py-1 pr-2">name</th>
            <th className="py-1 pr-2">state</th>
            <th className="w-16 py-1 pr-2">ready</th>
            <th className="w-16 py-1 pr-2">started</th>
            <th className="w-20 py-1">restartCount</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const s = stateOf(r.status);
            const last = r.status?.lastState?.terminated;
            return (
              <tr key={r.kind + r.name} className="border-b border-slate-100 align-top">
                <td className="py-1 pr-2">{tr(KIND_LABEL[r.kind])}</td>
                <td className="py-1 pr-2 font-mono">{r.name}</td>
                <td className="py-1 pr-2">
                  <Badge color={s.color}>{s.label}</Badge>
                  {s.message && <div className="mt-0.5 font-mono break-all text-slate-600">{s.message}</div>}
                  {last && <div className="mt-0.5 text-slate-500">lastState: {last.reason} (exit {last.exitCode ?? '?'})</div>}
                </td>
                <td className="py-1 pr-2 font-mono">{String(r.status?.ready ?? '—')}</td>
                <td className="py-1 pr-2 font-mono">{String(r.status?.started ?? '—')}</td>
                <td className="py-1 font-mono">{r.status?.restartCount ?? '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Card>
  );
}

type TableResult = { columns: string[]; cells: unknown[] };

const ANATOMY: Array<{ field: string; meaning: Text; who: Text }> = [
  { field: 'spec.containers[].image', meaning: { ja: '動かすイメージ。存在するかは API サーバーは見ない', en: 'The image to run. The API server does not check it exists' }, who: { ja: 'あなた', en: 'you' } },
  { field: 'command / args', meaning: { ja: 'イメージの ENTRYPOINT / CMD を置き換える。$(VAR) は env から展開', en: 'Replace the image’s ENTRYPOINT / CMD. $(VAR) expands from env' }, who: { ja: 'あなた', en: 'you' } },
  { field: 'resources.requests / limits', meaning: { ja: 'スケジュールに使う量 / 上限。変えるのは /resize だけ', en: 'Amount used for scheduling / the cap. Changed only via /resize' }, who: { ja: 'あなた', en: 'you' } },
  { field: 'spec.volumes + volumeMounts', meaning: { ja: 'Pod のボリュームを各コンテナのどこに見せるか', en: 'Where each container sees the Pod’s volumes' }, who: { ja: 'あなた', en: 'you' } },
  { field: 'spec.initContainers[]', meaning: { ja: 'アプリより先に順番に動いて終わる。restartPolicy: Always ならサイドカー', en: 'Run one by one and finish before the apps. restartPolicy: Always makes it a sidecar' }, who: { ja: 'あなた', en: 'you' } },
  { field: 'spec.ephemeralContainers[]', meaning: { ja: 'あとから足すデバッグ用コンテナ。/ephemeralcontainers からだけ', en: 'Debug containers added later, only via /ephemeralcontainers' }, who: { ja: 'あなた (kubectl debug)', en: 'you (kubectl debug)' } },
  { field: 'status.containerStatuses[]', meaning: { ja: 'state (waiting / running / terminated と reason)、lastState、restartCount、ready、適用済みの resources', en: 'state (waiting / running / terminated with reason), lastState, restartCount, ready, applied resources' }, who: { ja: 'kubelet', en: 'kubelet' } },
  { field: 'status.initContainerStatuses[]', meaning: { ja: 'init / サイドカーの同じ情報', en: 'The same for init containers / sidecars' }, who: { ja: 'kubelet', en: 'kubelet' } },
  { field: 'status.qosClass', meaning: { ja: 'BestEffort / Burstable / Guaranteed。POST の応答にもう入っている', en: 'BestEffort / Burstable / Guaranteed. Already in the POST response' }, who: { ja: 'API サーバー (作成時)', en: 'API server (at creation)' } },
];

type LogPreset = 'none' | 'ok' | 'nope';
type DebugPreset = 'ps' | 'wget' | 'change';
type ResizePreset = 'cpu' | 'memory' | 'qos' | 'huge' | 'plain';

const RESIZE: Record<ResizePreset, { ok: boolean; title: Text; explain: Text; body: Resources }> = {
  cpu: {
    ok: true,
    title: { ja: 'cpu 50m → 100m', en: 'cpu 50m → 100m' },
    explain: {
      ja: '200。応答の spec は 100m だが status.containerStatuses[0].resources はまだ 50m、metadata.generation が 1 増える。1 秒以内に status も 100m、observedGeneration が追いつく。restartCount 0 のまま。kubelet の Event ResizeStarted / ResizeCompleted "Pod resize completed: {…}"',
      en: '200. The response spec says 100m but status.containerStatuses[0].resources is still 50m, and metadata.generation goes up by 1. Within a second status says 100m and observedGeneration catches up. restartCount stays 0. kubelet Events ResizeStarted / ResizeCompleted "Pod resize completed: {…}"',
    },
    body: { requests: { cpu: '100m' }, limits: { cpu: '100m' } },
  },
  memory: {
    ok: true,
    title: { ja: 'memory 32Mi → 64Mi', en: 'memory 32Mi → 64Mi' },
    explain: { ja: '200。3 秒以内に status に反映、restartCount 0 のまま。Event ResizeStarted / ResizeCompleted', en: '200. Reflected in status within 3 s, restartCount stays 0. Events ResizeStarted / ResizeCompleted' },
    body: { requests: { memory: '64Mi' }, limits: { memory: '64Mi' } },
  },
  qos: {
    ok: false,
    title: { ja: 'requests ≠ limits にする', en: 'Make requests ≠ limits' },
    explain: {
      ja: '422 Invalid "Pod \\"ctr-qos-guar\\" is invalid: spec: Invalid value: \\"Guaranteed\\": Pod QOS Class may not change as a result of resizing"',
      en: '422 Invalid "Pod \\"ctr-qos-guar\\" is invalid: spec: Invalid value: \\"Guaranteed\\": Pod QOS Class may not change as a result of resizing"',
    },
    body: { requests: { cpu: '50m' }, limits: { cpu: '100m' } },
  },
  huge: {
    ok: false,
    title: { ja: 'cpu 64 (ノードは 18)', en: 'cpu 64 (nodes have 18)' },
    explain: {
      ja: '403 Forbidden "pods \\"ctr-qos-guar\\" is forbidden: node didn\'t have enough allocatable resources: cpu, requested: 64000, allocatable: 18000"。その場で断られ、spec は変わらない',
      en: '403 Forbidden "pods \\"ctr-qos-guar\\" is forbidden: node didn\'t have enough allocatable resources: cpu, requested: 64000, allocatable: 18000". Rejected on the spot; spec unchanged',
    },
    body: { requests: { cpu: '64' }, limits: { cpu: '64' } },
  },
  plain: {
    ok: false,
    title: { ja: '/resize を使わず Pod を PATCH', en: 'PATCH the Pod without /resize' },
    explain: {
      ja: '422 "pod updates may not change fields other than `spec.containers[*].image`, …"。resources は /resize サブリソースからしか変えられない',
      en: '422 "pod updates may not change fields other than `spec.containers[*].image`, …". resources change only through the /resize subresource',
    },
    body: { requests: { cpu: '200m' }, limits: { cpu: '200m' } },
  },
};

export function Containers() {
  const cluster = useCluster();
  const [group, setGroup] = useState<Group>('share');
  const [presetId, setPresetId] = useState('duo');
  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
  const create = useRun();
  const [sentOk, setSentOk] = useState(true);

  const pagePods = listOf(cluster, 'Pod').filter((p) => PAGE_PODS.includes(p.metadata.name));
  const [pick, setPick] = useState('');
  const selected = pagePods.find((p) => p.metadata.name === pick) ?? pagePods.find((p) => p.metadata.name === preset.manifest().metadata.name) ?? pagePods[0];
  const look = useRun();
  const [asTable, setAsTable] = useState(true);
  const [table, setTable] = useState<TableResult | null>(null);

  const logs = useRun();
  const [logPreset, setLogPreset] = useState<LogPreset>('none');
  const [logCtr, setLogCtr] = useState('');
  const logPodRows = selected ? containerRows(selected) : [];
  const logContainer = logPodRows.some((r) => r.name === logCtr) ? logCtr : (logPodRows.find((r) => r.kind === 'app' && r.name !== 'web')?.name ?? logPodRows[0]?.name ?? '');

  const duo = getObject(cluster, 'Pod', 'ctr-duo');
  const debug = useRun();
  const [debugPreset, setDebugPreset] = useState<DebugPreset>('ps');
  const [debugName, setDebugName] = useState('debugger');
  const existingEph = duo ? containerRows(duo).filter((r) => r.kind === 'ephemeral') : [];

  const guar = getObject(cluster, 'Pod', 'ctr-qos-guar');
  const resize = useRun();
  const [resizePreset, setResizePreset] = useState<ResizePreset>('cpu');
  const [resizeSentOk, setResizeSentOk] = useState(true);
  const guarSpec = guar?.spec?.containers?.[0]?.resources;
  const guarStatus = guar ? (guar.status?.containerStatuses?.[0] as (ContainerStatus & { resources?: Resources }) | undefined) : undefined;

  const [busy, setBusy] = useState(false);
  const cleanup = async () => {
    setBusy(true);
    try {
      for (const p of pagePods) await send(kubeSpec({ label: t(`Pod ${p.metadata.name} を削除`, `Delete Pod ${p.metadata.name}`), method: 'DELETE', path: kpath(RES.pods, p.metadata.name) }), create.runId);
    } finally {
      setBusy(false);
    }
  };

  const m = preset.manifest();
  const createSpec = kubeSpec({
    label: t(`Pod ${m.metadata.name} を作成`, `Create Pod ${m.metadata.name}`),
    method: 'POST',
    path: kpath(RES.pods),
    params: [{ key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される「誰が書いたか」の名前', 'The "who wrote this" name recorded in managedFields') }],
    body: m,
  });

  const selName = selected?.metadata.name ?? '(none)';
  const debugBody =
    debugPreset === 'change'
      ? { spec: { ephemeralContainers: [{ name: existingEph[0]?.name ?? debugName, image: 'busybox:1.36.1' }] } }
      : {
          spec: {
            ephemeralContainers: [
              debugPreset === 'ps'
                ? { name: debugName, image: BUSYBOX, command: ['sh', '-c', 'ps; ls /proc/1/root/'], securityContext: { capabilities: { add: ['SYS_PTRACE'] } }, targetContainerName: 'web' }
                : { name: debugName, image: BUSYBOX, command: ['sh', '-c', 'wget -qO- http://localhost:8080/api'], targetContainerName: 'web' },
            ],
          },
        };

  const rz = RESIZE[resizePreset];

  return (
    <Page
      title={t('コンテナ', 'Containers')}
      lead={t(
        <>
          <p>
            コンテナは 1 つのイメージから起動したプロセスで、Kubernetes では必ず <strong>Pod</strong> の中で動きます。同じ Pod のコンテナは同じノードに置かれ、<strong>ネットワーク (IP と localhost)</strong>
            と、宣言した<strong>ボリューム</strong>を共有します。コンテナを起動し、状態を status に書くのはそのノードの kubelet です。
          </p>
          <p>
            このページでは名前空間 demo に <code>ctr-</code> で始まる小さな Pod を作り、共有、init コンテナとサイドカー、状態と理由 (CrashLoopBackOff や OOMKilled)、command / args、QoS、デバッグ用コンテナ、実行中のリサイズを本物のクラスタで確かめます。
          </p>
        </>,
        <>
          <p>
            A container is a process started from one image, and in Kubernetes it always runs inside a <strong>Pod</strong>. Containers in one Pod land on the same node and share the <strong>network (IP and localhost)</strong> and the{' '}
            <strong>volumes</strong> you declare. The kubelet on that node starts them and writes their state into status.
          </p>
          <p>
            This page creates small Pods named <code>ctr-…</code> in namespace demo and checks, on the real cluster: sharing, init containers and sidecars, states and reasons (CrashLoopBackOff, OOMKilled), command / args, QoS, debug containers and resizing a running container.
          </p>
        </>,
      )}
    >
      <Section title={t('Pod の中のコンテナ', 'Containers inside a Pod')}>
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <svg viewBox="0 0 360 200" className="w-full" role="img" aria-label={t('Pod ctr-duo の図', 'Diagram of Pod ctr-duo')}>
              <rect x="8" y="8" width="344" height="184" rx="10" fill="#eef2ff" stroke="#6366f1" />
              <text x="20" y="28" fontSize="12" fontWeight="600" fill="#3730a3">
                Pod ctr-duo
              </text>
              <text x="340" y="28" fontSize="10" textAnchor="end" fill="#4338ca">
                {t('IP 1 つ・localhost 共有', 'one IP · shared localhost')}
              </text>
              {[
                { x: 20, name: 'web', sub: 'whoami :8080' },
                { x: 132, name: 'client', sub: 'wget localhost' },
                { x: 244, name: 'reader', sub: 'tail /data' },
              ].map((c) => (
                <g key={c.name}>
                  <rect x={c.x} y="44" width="96" height="56" rx="6" fill="white" stroke="#94a3b8" />
                  <text x={c.x + 48} y="68" fontSize="12" textAnchor="middle" fontFamily="monospace">
                    {c.name}
                  </text>
                  <text x={c.x + 48} y="86" fontSize="9" textAnchor="middle" fill="#64748b">
                    {c.sub}
                  </text>
                </g>
              ))}
              <path d="M132 72 L118 72" stroke="#0d9488" strokeWidth="2" markerEnd="url(#ctr-arrow)" />
              <defs>
                <marker id="ctr-arrow" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto">
                  <path d="M0 0 L8 4 L0 8 z" fill="#0d9488" />
                </marker>
              </defs>
              <rect x="132" y="140" width="208" height="36" rx="6" fill="#fef3c7" stroke="#d97706" />
              <text x="236" y="162" fontSize="11" textAnchor="middle" fill="#92400e">
                emptyDir /data
              </text>
              <line x1="180" y1="100" x2="200" y2="140" stroke="#d97706" strokeDasharray="3 2" />
              <line x1="292" y1="100" x2="272" y2="140" stroke="#d97706" strokeDasharray="3 2" />
              <text x="68" y="160" fontSize="10" textAnchor="middle" fill="#64748b">
                {t('kubelet が起動', 'started by kubelet')}
              </text>
            </svg>
          </Card>
          <Card>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <th className="py-1 pr-2">{t('フィールド', 'Field')}</th>
                  <th className="py-1 pr-2">{t('意味', 'Meaning')}</th>
                  <th className="w-24 py-1">{t('書く人', 'Written by')}</th>
                </tr>
              </thead>
              <tbody>
                {ANATOMY.map((a) => (
                  <tr key={a.field} className="border-b border-slate-100 align-top">
                    <td className="py-1 pr-2 font-mono">{a.field}</td>
                    <td className="py-1 pr-2">{tr(a.meaning)}</td>
                    <td className="py-1">{tr(a.who)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </div>
      </Section>

      <Step n={1} title={t('コンテナを持つ Pod を作る (POST)', 'Create a Pod with containers (POST)')} done={pagePods.length > 0}>
        <div className="flex flex-wrap gap-2">
          {GROUPS.map((g) => (
            <Button
              key={g.id}
              small
              variant={g.id === group ? 'primary' : 'secondary'}
              onClick={() => {
                setGroup(g.id);
                setPresetId(PRESETS.find((p) => p.group === g.id)?.id ?? 'duo');
              }}
            >
              {tr(g.title)}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          {PRESETS.filter((p) => p.group === group).map((p) => (
            <Button key={p.id} small variant={p.id === presetId ? 'primary' : 'secondary'} onClick={() => setPresetId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        {pagePods.some((p) => p.metadata.name === m.metadata.name) && (
          <Callout kind="info">
            {t(`Pod ${m.metadata.name} はもうあります。送ると 409 AlreadyExists になります。作り直すなら下の「片付け」で消してから。`, `Pod ${m.metadata.name} already exists; sending returns 409 AlreadyExists. To start over, delete it with “Clean up” below first.`)}
          </Callout>
        )}
        <HttpExchange
          spec={createSpec}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={(e) => {
            setSentOk(preset.ok);
            setPick(m.metadata.name);
            create.finish(e);
          }}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={sentOk} />}
      </Step>

      <Step n={2} title={t('コンテナの状態を見る', 'Look at the container states')}>
        <p className="text-sm text-slate-600">
          {t(
            'kubelet はコンテナごとに state (waiting / running / terminated と reason) を status に書きます。下の表は informer が受け取ったライブの値です。kubectl get pods の STATUS 列はこれをまとめた 1 語で、サーバー側の表 (Table) で返してもらうと kubectl と同じ文字が見えます。',
            'The kubelet writes a state per container (waiting / running / terminated with a reason) into status. The table below is the live value the informer receives. kubectl get pods’ STATUS column is a one-word summary of it; ask the server for a Table to see exactly what kubectl shows.',
          )}
        </p>
        {pagePods.length > 0 ? (
          <Field label={t('Pod', 'Pod')}>
            <Select value={selected?.metadata.name ?? ''} onChange={setPick} options={pagePods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${podStatusText(p)})` }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('先に Step 1 で Pod を作ってください。', 'Create a Pod in Step 1 first.')}</Callout>
        )}
        {selected && <ContainerPanel p={selected} />}
        <div className="flex gap-2">
          <Button small variant={asTable ? 'primary' : 'secondary'} onClick={() => setAsTable(true)}>
            {t('表 (kubectl get と同じ)', 'Table (as kubectl get)')}
          </Button>
          <Button small variant={asTable ? 'secondary' : 'primary'} onClick={() => setAsTable(false)}>
            JSON
          </Button>
        </div>
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${selName} を GET`, `GET Pod ${selName}`), path: kpath(RES.pods, selName), accept: asTable ? ACCEPT_TABLE : undefined })}
          runId={look.runId}
          disabled={!selected}
          onResponse={(e, json) => {
            look.finish(e);
            const cols = (json?.columnDefinitions as Array<{ name: string }> | undefined)?.map((c) => c.name);
            const row = (json?.rows as Array<{ cells: unknown[] }> | undefined)?.[0];
            setTable(cols && row ? { columns: cols, cells: row.cells } : null);
          }}
        />
        {table && (
          <Card>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  {table.columns.map((c) => (
                    <th key={c} className="py-1 pr-2">
                      {c.toUpperCase()}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr className="font-mono">
                  {table.cells.map((c, i) => (
                    <td key={i} className="py-1 pr-2">
                      {String(c)}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </Card>
        )}
        <ClusterBoard filter={(p) => PAGE_PODS.includes(p.metadata.name)} title={t('このページの Pod (ライブ)', 'This page’s Pods (live)')} showEmptyNodes={false} />
        {create.entries.length > 0 && (
          <Section title={t('作成してからのシーケンス図', 'Sequence diagram since you created')}>
            <SequenceDiagram entries={create.entries} />
          </Section>
        )}
        {create.last && <ChangeFeed since={create.last.since} kinds={['Pod', 'Event']} filter={(c) => c.name.startsWith('ctr-')} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('状態と理由 (k3s v1.37.3 で実測)', 'States and reasons (measured on k3s v1.37.3)')}</h3>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-40 py-1 pr-2">STATUS / reason</th>
                <th className="w-32 py-1 pr-2">state</th>
                <th className="py-1">{t('いつ・実測した値', 'When / what we measured')}</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['ContainerCreating', 'waiting', { ja: 'ノードに割り当てられ、kubelet がコンテナを用意している間 (イメージ pull を含む)', en: 'Bound to a node while the kubelet prepares the container (including the image pull)' }],
                  ['Init:0/1 → Init:1/2', 'waiting (app)', { ja: 'init コンテナが順番に動いている。app の state.waiting.reason は PodInitializing', en: 'Init containers running one by one. app’s state.waiting.reason is PodInitializing' }],
                  ['PodInitializing', 'waiting', { ja: 'init が全部終わり、app のイメージを pull している間 (実測 約 3 秒)', en: 'All inits done, app image being pulled (about 3 s measured)' }],
                  ['ErrImagePull / ImagePullBackOff', 'waiting', { ja: 'pull に失敗 / 次の pull まで待っている。交互に出る。restartCount 0', en: 'Pull failed / waiting for the next pull. They alternate. restartCount 0' }],
                  ['Error', 'terminated', { ja: 'exit コードが 0 以外 (exit 3 → exitCode 3)', en: 'Non-zero exit (exit 3 → exitCode 3)' }],
                  ['CrashLoopBackOff', 'waiting', { ja: '再起動の back-off 待ち。STATUS に出るのは待ち時間の一部だけ、残りは Error', en: 'Waiting out the restart back-off. Shown only for part of the wait; Error the rest' }],
                  ['Completed', 'terminated', { ja: 'exit 0。restartPolicy Never なら phase Succeeded', en: 'exit 0. With restartPolicy Never, phase Succeeded' }],
                  ['OOMKilled', 'terminated', { ja: 'memory limit を超えてカーネルに殺された。exitCode 137', en: 'Killed by the kernel for exceeding the memory limit. exitCode 137' }],
                  ['StartError', 'terminated', { ja: 'command が見つからない (ech0) → exitCode 128、"exec: \\"ech0\\": executable file not found in $PATH"', en: 'command not found (ech0) → exitCode 128, "exec: \\"ech0\\": executable file not found in $PATH"' }],
                  ['NotReady', '—', { ja: 'Pod の一部のコンテナだけが終わった (ctr-args の 1/4)', en: 'Only some containers of the Pod have finished (ctr-args, 1/4)' }],
                ] as Array<[string, string, Text]>
              ).map(([status, state, when]) => (
                <tr key={status} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2 font-mono font-semibold">{status}</td>
                  <td className="py-1 pr-2 font-mono">{state}</td>
                  <td className="py-1">{tr(when)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Step>

      <Step n={3} title={t('コンテナごとのログ (GET pods/<p>/log)', 'Logs per container (GET pods/<p>/log)')}>
        <div className="flex flex-wrap gap-2">
          {(
            [
              ['none', false, { ja: 'container を付けない', en: 'Without container' }],
              ['ok', true, { ja: 'container を指定', en: 'With container' }],
              ['nope', false, { ja: 'ないコンテナ名', en: 'Unknown container' }],
            ] as Array<[LogPreset, boolean, Text]>
          ).map(([id, ok, title]) => (
            <Button key={id} small variant={id === logPreset ? 'primary' : 'secondary'} onClick={() => setLogPreset(id)}>
              {ok ? '✅' : '❌'} {tr(title)}
            </Button>
          ))}
        </div>
        <Expectation ok={logPreset === 'ok'}>
          {logPreset === 'none' &&
            t(
              `コンテナが 2 つ以上なら 400 BadRequest "a container name must be specified for pod ${selName}, choose one of: [${logPodRows.map((r) => r.name).join(' ')}]" (エフェメラルコンテナも並ぶ)。API は既定のコンテナを選ばない (kubectl logs は自分で 1 つ目を選び "Defaulted container …" と出す)。1 つだけなら 200`,
              `With 2+ containers, 400 BadRequest "a container name must be specified for pod ${selName}, choose one of: [${logPodRows.map((r) => r.name).join(' ')}]" (ephemeral containers are listed too). The API never picks a default (kubectl logs picks the first one itself and prints "Defaulted container …"). With one container, 200`,
            )}
          {logPreset === 'ok' &&
            t(
              `200 でテキスト。まだ起動していないコンテナなら 400 "container \\"…\\" in pod \\"${selName}\\" is waiting to start: …" (PodInitializing / image can't be pulled)`,
              `200 with text. If the container has not started yet, 400 "container \\"…\\" in pod \\"${selName}\\" is waiting to start: …" (PodInitializing / image can't be pulled)`,
            )}
          {logPreset === 'nope' && `400 BadRequest "container nope is not valid for pod ${selName}"`}
        </Expectation>
        {logPreset === 'ok' && logPodRows.length > 0 && (
          <Field label="container">
            <Select value={logContainer} onChange={setLogCtr} options={logPodRows.map((r) => ({ value: r.name, label: `${r.name} (${tr(KIND_LABEL[r.kind])})` }))} />
          </Field>
        )}
        <HttpExchange
          spec={kubeSpec({
            label: t(`Pod ${selName} のログ`, `Logs of Pod ${selName}`),
            path: kpath(RES.pods, selName, 'log'),
            params: [
              { key: 'container', value: logPreset === 'nope' ? 'nope' : logContainer, enabled: logPreset !== 'none', hint: t('どのコンテナのログか。複数コンテナの Pod では必須', 'Which container’s log. Required for multi-container Pods') },
              { key: 'tailLines', value: '5', hint: t('最後の 5 行だけ', 'Only the last 5 lines') },
            ],
          })}
          runId={logs.runId}
          disabled={!selected}
          onResponse={logs.finish}
        />
        {logs.last && <ResultSummary entry={logs.last.entry} expectOk={logPreset === 'ok'} />}
      </Step>

      <Step n={4} title={t('デバッグ用コンテナを足す (ephemeralcontainers)', 'Add a debug container (ephemeralcontainers)')} done={existingEph.length > 0}>
        <p className="text-sm text-slate-600">
          {t(
            <>
              whoami のイメージにはシェルも <code>cat</code> もないので、<code>kubectl exec ctr-duo -c web -- cat …</code> は "exec: \"cat\": executable file not found in $PATH" で失敗します。<code>kubectl debug</code>{' '}
              は道具入りのイメージを<strong>エフェメラルコンテナ</strong>として動いている Pod に足します。送るのは <code>PATCH …/pods/ctr-duo/ephemeralcontainers</code> (Content-Type application/strategic-merge-patch+json) です。
            </>,
            <>
              The whoami image has no shell and no <code>cat</code>, so <code>kubectl exec ctr-duo -c web -- cat …</code> fails with "exec: \"cat\": executable file not found in $PATH". <code>kubectl debug</code> adds an image with tools
              to the running Pod as an <strong>ephemeral container</strong>. It sends <code>PATCH …/pods/ctr-duo/ephemeralcontainers</code> (Content-Type application/strategic-merge-patch+json).
            </>,
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          {(
            [
              ['ps', true, { ja: 'web のプロセスを見る (ps)', en: 'See web’s processes (ps)' }],
              ['wget', true, { ja: 'localhost:8080 を叩く', en: 'Call localhost:8080' }],
              ['change', false, { ja: '足したものを変える', en: 'Change an existing one' }],
            ] as Array<[DebugPreset, boolean, Text]>
          ).map(([id, ok, title]) => (
            <Button key={id} small variant={id === debugPreset ? 'primary' : 'secondary'} onClick={() => setDebugPreset(id)}>
              {ok ? '✅' : '❌'} {tr(title)}
            </Button>
          ))}
        </div>
        <Expectation ok={debugPreset !== 'change'}>
          {debugPreset === 'ps' &&
            t(
              '200 で Pod が返る。targetContainerName: web なので web のプロセスが見え、ログ (Step 3 で container に名前を指定) の ps に "1 root 0:00 /whoami --port=8080 --name=duo"、ls /proc/1/root/ に web のファイルシステム。READY は 3/3 のまま (エフェメラルコンテナは数えない)',
              '200 with the Pod. With targetContainerName: web you see web’s processes: the log (Step 3, pick it as container) shows "1 root 0:00 /whoami --port=8080 --name=duo" in ps, and ls /proc/1/root/ lists web’s filesystem. READY stays 3/3 (ephemeral containers are not counted)',
            )}
          {debugPreset === 'wget' && t('200。ログに whoami の JSON ("host":"localhost:8080"、remoteAddr 127.0.0.1:…) = 同じネットワーク名前空間', '200. Its log shows whoami’s JSON ("host":"localhost:8080", remoteAddr 127.0.0.1:…): the same network namespace')}
          {debugPreset === 'change' &&
            t(
              `422 Invalid "Pod \\"ctr-duo\\" is invalid: spec.ephemeralContainers: Forbidden: existing ephemeral containers \\"${existingEph[0]?.name ?? debugName}\\" may not be changed" と差分。消すこともできない ("may not be removed")。Pod を消すまで残る`,
              `422 Invalid "Pod \\"ctr-duo\\" is invalid: spec.ephemeralContainers: Forbidden: existing ephemeral containers \\"${existingEph[0]?.name ?? debugName}\\" may not be changed" plus a diff. Removing is refused too ("may not be removed"). They stay until the Pod is deleted`,
            )}
        </Expectation>
        {!duo && <Callout kind="info">{t('Step 1 の「共有」で ctr-duo を作ってから。', 'Create ctr-duo under “Sharing” in Step 1 first.')}</Callout>}
        {debugPreset !== 'change' && (
          <Field label={t('コンテナ名 (毎回変える)', 'Container name (use a new one each time)')} hint={existingEph.length > 0 ? t(`もうある: ${existingEph.map((r) => r.name).join(', ')}`, `Already there: ${existingEph.map((r) => r.name).join(', ')}`) : undefined}>
            <input className={`${inputBase} w-48 font-mono`} value={debugName} onChange={(e) => setDebugName(e.target.value)} />
          </Field>
        )}
        <HttpExchange
          spec={kubeSpec({
            label: t('ctr-duo にエフェメラルコンテナを足す', 'Add an ephemeral container to ctr-duo'),
            method: 'PATCH',
            path: kpath(RES.pods, 'ctr-duo', 'ephemeralcontainers'),
            contentType: CT.strategic,
            params: [{ key: 'fieldManager', value: 'playground' }],
            body: debugBody,
          })}
          runId={debug.runId}
          disabled={!duo || (debugPreset === 'change' && existingEph.length === 0)}
          sendLabel={t('追加 (PATCH)', 'Add (PATCH)')}
          onResponse={(e) => {
            setPick('ctr-duo');
            setLogPreset('ok');
            if (debugPreset !== 'change') setLogCtr(debugName);
            debug.finish(e);
          }}
        />
        {debug.last && <ResultSummary entry={debug.last.entry} expectOk={debugPreset !== 'change'} />}
        <p className="text-xs text-slate-500">
          {t(
            <>
              <code>kubectl debug ctr-duo --image=busybox:1.37 --target=web -c debugger -v=8 -- sh -c 'ps'</code> の本文は同じ形に <code>"securityContext":{'{"capabilities":{"add":["SYS_PTRACE"]}}'}</code> と{' '}
              <code>"terminationMessagePolicy":"File"</code> が付いたものです。普通の <code>PATCH …/pods/ctr-duo</code> で spec.ephemeralContainers を書くと 422 (pod updates may not change fields …)。
            </>,
            <>
              <code>kubectl debug ctr-duo --image=busybox:1.37 --target=web -c debugger -v=8 -- sh -c 'ps'</code> sends the same shape plus <code>"securityContext":{'{"capabilities":{"add":["SYS_PTRACE"]}}'}</code> and{' '}
              <code>"terminationMessagePolicy":"File"</code>. Writing spec.ephemeralContainers with a plain <code>PATCH …/pods/ctr-duo</code> gives 422 (pod updates may not change fields …).
            </>,
          )}
        </p>
      </Step>

      <Step n={5} title={t('動いたままリソースを変える (resize)', 'Resize a running container (resize)')} done={!!guarSpec && guarSpec.requests?.cpu !== '50m'}>
        <p className="text-sm text-slate-600">
          {t(
            'Pod の spec はほとんど変えられませんが、コンテナの requests / limits は resize サブリソースから変えられます。kubelet がその場で適用し、コンテナは再起動しません。ただし QoS クラスが変わる変更は断られます。',
            'A Pod’s spec is nearly immutable, but a container’s requests / limits can change through the resize subresource. The kubelet applies it in place without restarting the container. Changes that would alter the QoS class are refused.',
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          {(Object.keys(RESIZE) as ResizePreset[]).map((id) => (
            <Button key={id} small variant={id === resizePreset ? 'primary' : 'secondary'} onClick={() => setResizePreset(id)}>
              {RESIZE[id].ok ? '✅' : '❌'} {tr(RESIZE[id].title)}
            </Button>
          ))}
        </div>
        <Expectation ok={rz.ok}>{tr(rz.explain)}</Expectation>
        {!guar && <Callout kind="info">{t('Step 1 の「resources と QoS」で ctr-qos-guar を作ってから。', 'Create ctr-qos-guar under “resources & QoS” in Step 1 first.')}</Callout>}
        <HttpExchange
          spec={kubeSpec({
            label: t('ctr-qos-guar の resources を変える', 'Change ctr-qos-guar’s resources'),
            method: 'PATCH',
            path: kpath(RES.pods, 'ctr-qos-guar', resizePreset === 'plain' ? undefined : 'resize'),
            contentType: CT.strategic,
            params: [{ key: 'fieldManager', value: 'playground' }],
            body: { spec: { containers: [{ name: 'app', resources: rz.body }] } },
          })}
          runId={resize.runId}
          disabled={!guar}
          sendLabel={t('変更 (PATCH)', 'Change (PATCH)')}
          onResponse={(e) => {
            setResizeSentOk(rz.ok);
            resize.finish(e);
          }}
        />
        {resize.last && <ResultSummary entry={resize.last.entry} expectOk={resizeSentOk} />}
        {guar && (
          <Card>
            <table className="w-full text-xs">
              <tbody className="font-mono">
                <tr className="border-b border-slate-100">
                  <td className="w-72 py-1 pr-2 text-slate-500">spec.containers[0].resources ({t('宣言', 'desired')})</td>
                  <td className="py-1">{JSON.stringify(guarSpec ?? {})}</td>
                </tr>
                <tr className="border-b border-slate-100">
                  <td className="py-1 pr-2 text-slate-500">status.containerStatuses[0].resources ({t('適用済み', 'applied')})</td>
                  <td className="py-1">{JSON.stringify(guarStatus?.resources ?? {})}</td>
                </tr>
                <tr className="border-b border-slate-100">
                  <td className="py-1 pr-2 text-slate-500">generation / status.observedGeneration</td>
                  <td className="py-1">
                    {guar.metadata.generation ?? '—'} / {guar.status?.observedGeneration ?? '—'}
                  </td>
                </tr>
                <tr>
                  <td className="py-1 pr-2 text-slate-500">restartCount · qosClass</td>
                  <td className="py-1">
                    {guarStatus?.restartCount ?? '—'} · {guar.status?.qosClass ?? '—'}
                  </td>
                </tr>
              </tbody>
            </table>
          </Card>
        )}
        {resize.entries.length > 0 && <SequenceDiagram entries={resize.entries} />}
      </Step>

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
              {(
                [
                  ['400 a container name must be specified', { ja: '複数コンテナの Pod のログを container なしで取った', en: 'Fetched logs of a multi-container Pod without container' }, { ja: '?container=<名前> を付ける (kubectl logs -c)', en: 'Add ?container=<name> (kubectl logs -c)' }],
                  ['400 … is waiting to start', { ja: 'そのコンテナはまだ起動していない (PodInitializing / image can’t be pulled)', en: 'That container has not started yet (PodInitializing / image can’t be pulled)' }, { ja: 'Step 2 で state を見る', en: 'Check its state in Step 2' }],
                  ['ErrImagePull / ImagePullBackOff', { ja: 'イメージ名やタグの間違い ("…: not found")', en: 'Wrong image name or tag ("…: not found")' }, { ja: 'image を直す (Pod の image は PATCH できる)', en: 'Fix image (a Pod’s image can be PATCHed)' }],
                  ['CrashLoopBackOff / Error', { ja: 'プロセスが 0 以外で終わり、再起動を繰り返している', en: 'The process exits non-zero and keeps being restarted' }, { ja: 'ログを見る。lastState.terminated.exitCode が手がかり', en: 'Read the log; lastState.terminated.exitCode is the clue' }],
                  ['OOMKilled (137)', { ja: 'memory limit を超えた', en: 'Exceeded the memory limit' }, { ja: 'limit を上げる (resize) か使用量を減らす', en: 'Raise the limit (resize) or use less' }],
                  ['Init:Error', { ja: 'init コンテナが失敗し、アプリが起動しない', en: 'An init container fails, so the apps never start' }, { ja: 'ログ ?container=<init の名前>', en: 'Logs ?container=<init name>' }],
                  ['422 must be less than or equal to cpu limit', { ja: 'requests が limits より大きい', en: 'requests larger than limits' }, { ja: 'requests ≤ limits にする', en: 'Make requests ≤ limits' }],
                  ['422 Pod QOS Class may not change', { ja: 'resize で QoS クラスが変わる', en: 'The resize would change the QoS class' }, { ja: 'requests と limits の関係を保つ', en: 'Keep the requests / limits relation' }],
                  ['403 node didn’t have enough allocatable resources', { ja: 'resize の量がノードに収まらない', en: 'The resized amount does not fit on the node' }, { ja: '要求を小さくする', en: 'Ask for less' }],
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

      <Section title={t('片付け', 'Clean up')}>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <Button variant="danger" onClick={() => void cleanup()} disabled={busy || pagePods.length === 0}>
            {busy ? t('削除中…', 'Deleting…') : t(`このページの Pod を削除 (${pagePods.length})`, `Delete this page’s Pods (${pagePods.length})`)}
          </Button>
          <span className="text-xs text-slate-500">
            {t('消すのはこの名前の Pod だけ: ', 'Deletes only Pods with these names: ')}
            <code>{PAGE_PODS.join(', ')}</code>
          </span>
        </div>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo logs ctr-duo -c client --tail=5</code> — {t('-c がないと 1 つ目のコンテナ (Defaulted container "web" …)', 'without -c: the first container (Defaulted container "web" …)')}
          </li>
          <li>
            <code>kubectl -n demo get pod ctr-crash -w</code> — {t('Error と CrashLoopBackOff が入れ替わるのが見える', 'watch Error and CrashLoopBackOff take turns')}
          </li>
          <li>
            <code>kubectl -n demo get pod ctr-oom -o jsonpath='{'{.status.containerStatuses[0].state}'}'</code>
          </li>
          <li>
            <code>kubectl -n demo debug ctr-duo -it --image=busybox:1.37 --target=web -- sh</code>
          </li>
          <li>
            <code>kubectl -n demo patch pod ctr-qos-guar --subresource resize -p '{'{"spec":{"containers":[{"name":"app","resources":{"requests":{"cpu":"100m"},"limits":{"cpu":"100m"}}}]}}'}'</code>
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/workloads/pods">{t('Pod', 'Pods')}</Link> — {t('コンテナを包む単位、phase と conditions', 'The unit around containers, phase and conditions')}
          </li>
          <li>
            <Link to="/workloads/probes">{t('Probe', 'Probes')}</Link> — {t('kubelet が ready を決め、liveness で再起動するしくみ', 'How the kubelet decides ready and restarts on liveness failure')}
          </li>
          <li>
            <Link to="/workloads/config">{t('ConfigMap と設定', 'ConfigMaps and config')}</Link> — {t('env と ボリュームで設定を渡す', 'Passing settings via env and volumes')}
          </li>
          <li>
            <Link to="/nodes/scheduling">{t('スケジューリング', 'Scheduling')}</Link> — {t('requests はノード選びに使われる (requests cpu 64 は Insufficient cpu で Pending)', 'requests drive node choice (requests cpu 64 stays Pending with Insufficient cpu)')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
