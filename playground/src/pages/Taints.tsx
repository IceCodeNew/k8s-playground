import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { NodeSeedDiff } from '../components/NodeSeedDiff';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Page, Section, Step } from '../components/ui';
import { DEMO_IMAGE } from '../lib/catalog';
import { getObject, listOf, podStatusText, taintText, useCluster, type Change, type K8sObject, type Toleration } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
import { newRunId, useRun } from '../lib/trace';

const CP_KEY = 'node-role.kubernetes.io/control-plane';
const CP_TAINT = { key: CP_KEY, effect: 'NoSchedule' };
const CP_TOL: Toleration = { key: CP_KEY, operator: 'Exists', effect: 'NoSchedule' };

/** worker-1 に利用者の NoSchedule taint があったとき (facts-taints) */
const MSG_W1_TAINTED =
  "0/3 nodes are available: 1 node(s) didn't match Pod's node affinity/selector, 2 node(s) had untolerated taint(s). preemption: 0/3 nodes are available: 3 Preemption is not helpful for scheduling.";
/** seed のノード (ワーカーに taint なし) のとき (k8s-facts) */
const MSG_SEED =
  "0/3 nodes are available: 1 node(s) had untolerated taint(s), 2 node(s) didn't match Pod's node affinity/selector. preemption: 0/3 nodes are available: 3 Preemption is not helpful for scheduling.";

const ERR_EXISTS_VALUE = 'spec.tolerations[0].operator: Invalid value: "true": value must be empty when `operator` is \'Exists\'';
const ERR_SECONDS = "spec.tolerations[0].effect: Invalid value: \"NoSchedule\": effect must be 'NoExecute' when `tolerationSeconds` is set";
const ERR_NO_KEY = 'spec.tolerations[0].operator: Invalid value: "Equal": operator must be Exists when `key` is empty, which means "match all values and all keys"';
const ERR_EFFECT = 'spec.tolerations[0].effect: Unsupported value: "NoRun": supported values: "NoSchedule", "PreferNoSchedule", "NoExecute"';
const ERR_MODIFY = 'spec.tolerations: Forbidden: existing toleration can not be modified except its tolerationSeconds';

const POD_NAMES = ['tol-exact', 'tol-all', 'tol-key-only', 'tol-equal-empty', 'tol-wrong-effect', 'tol-wrong-value', 'tol-none', 'tol-exists-value', 'tol-seconds', 'tol-te-none', 'tol-te-20s', 'tol-te-forever'];
const DEPLOY_NAMES = ['tol-spread', 'tol-pref'];
const isTol = (name: string) => name.startsWith('tol-');

/** control-plane に nodeSelector で固定した whoami の Pod (終了猶予 1 秒) */
function tolPod(name: string, tolerations?: Toleration[]): Manifest {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, labels: { app: 'tol-test' } },
    spec: {
      terminationGracePeriodSeconds: 1,
      nodeSelector: { 'kubernetes.io/hostname': 'control-plane' },
      containers: [{ name: 'whoami', image: DEMO_IMAGE, args: ['--port=8080'] }],
      ...(tolerations ? { tolerations } : {}),
    },
  };
}

/** control-plane の taint だけを許容する Deployment (nodeSelector なし) */
function tolDeployment(name: string, replicas: number): Manifest {
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name, labels: { app: name } },
    spec: {
      replicas,
      selector: { matchLabels: { app: name } },
      template: {
        metadata: { labels: { app: name } },
        spec: { terminationGracePeriodSeconds: 1, tolerations: [CP_TOL], containers: [{ name: 'whoami', image: DEMO_IMAGE, args: ['--port=8080'] }] },
      },
    },
  };
}

/** control-plane の taint 一覧を丸ごと置き換える merge patch (control-plane 自身の taint を必ず繰り返す) */
function cpTaintSpec(label: string, extra: Array<{ key: string; value: string; effect: string }>) {
  return kubeSpec({
    label,
    method: 'PATCH',
    path: kpath(RES.nodes, 'control-plane'),
    contentType: CT.merge,
    params: [{ key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される書き手の名前', 'The writer name recorded in managedFields') }],
    body: { spec: { taints: [CP_TAINT, ...extra] } },
  });
}

type Preset = { id: string; ok: boolean; title: Text; explain: Text; manifest: Manifest; invalid?: boolean };

const scheduledText = (name: string): Text => ({
  ja: `201。default-scheduler が同じ秒のうちに Scheduled "Successfully assigned demo/${name} to control-plane"、kubelet が約 1 秒で Started`,
  en: `201. default-scheduler writes Scheduled "Successfully assigned demo/${name} to control-plane" within the same second; kubelet Started about 1 s later`,
});
const pendingText = (why: Text): Text => ({
  ja: `201 で保存されるが Pending。${why.ja}。FailedScheduling のメッセージは下の「数の読み方」を参照`,
  en: `Stored with 201 but stays Pending. ${why.en}. For the FailedScheduling message see “Reading the counts” below`,
});

const PRESETS: Preset[] = [
  {
    id: 'exact',
    ok: true,
    title: { ja: 'key + Exists + effect', en: 'key + Exists + effect' },
    explain: scheduledText('tol-exact'),
    manifest: tolPod('tol-exact', [CP_TOL]),
  },
  {
    id: 'all',
    ok: true,
    title: { ja: 'Exists だけ (key なし)', en: 'Exists only (no key)' },
    explain: {
      ja: `${scheduledText('tol-all').ja}。key を省いた Exists は「すべての taint を許容」。しかもこの Pod だけは既定の toleration が足されず、spec.tolerations は [{"operator":"Exists"}] のまま`,
      en: `${scheduledText('tol-all').en}. Exists without a key tolerates every taint. This Pod alone gets no default tolerations: spec.tolerations stays [{"operator":"Exists"}]`,
    },
    manifest: tolPod('tol-all', [{ operator: 'Exists' }]),
  },
  {
    id: 'key-only',
    ok: true,
    title: { ja: 'key + Exists (effect なし)', en: 'key + Exists (no effect)' },
    explain: { ja: `${scheduledText('tol-key-only').ja}。effect を省くとその key のすべての effect に合う`, en: `${scheduledText('tol-key-only').en}. Without an effect it matches every effect of that key` },
    manifest: tolPod('tol-key-only', [{ key: CP_KEY, operator: 'Exists' }]),
  },
  {
    id: 'equal-empty',
    ok: true,
    title: { ja: 'Equal で value なし', en: 'Equal without a value' },
    explain: {
      ja: `${scheduledText('tol-equal-empty').ja}。control-plane の taint には value がない (空) ので、空の value と Equal で一致する`,
      en: `${scheduledText('tol-equal-empty').en}. The control-plane taint has no value (empty), so Equal with an empty value matches`,
    },
    manifest: tolPod('tol-equal-empty', [{ key: CP_KEY, operator: 'Equal', effect: 'NoSchedule' }]),
  },
  {
    id: 'wrong-effect',
    ok: false,
    title: { ja: 'effect 違い (NoExecute)', en: 'Wrong effect (NoExecute)' },
    explain: pendingText({ ja: 'key は合っているが effect が NoExecute なので NoSchedule の taint は許容されない', en: 'The key matches but the effect is NoExecute, so the NoSchedule taint is not tolerated' }),
    manifest: tolPod('tol-wrong-effect', [{ key: CP_KEY, operator: 'Exists', effect: 'NoExecute' }]),
  },
  {
    id: 'wrong-value',
    ok: false,
    title: { ja: 'Equal value "true" (taint にない値)', en: 'Equal value "true" (not on the taint)' },
    explain: pendingText({ ja: 'taint の value は空なので Equal "true" は一致しない (ノードのラベルの値 "true" と混同しやすい)', en: 'The taint’s value is empty, so Equal "true" does not match (easy to confuse with the node label value "true")' }),
    manifest: tolPod('tol-wrong-value', [{ key: CP_KEY, operator: 'Equal', value: 'true', effect: 'NoSchedule' }]),
  },
  {
    id: 'none',
    ok: false,
    title: { ja: 'toleration なし', en: 'No toleration' },
    explain: pendingText({ ja: 'nodeSelector で選べるのは control-plane だけで、その taint を許容していない', en: 'The nodeSelector only allows control-plane, and its taint is not tolerated' }),
    manifest: tolPod('tol-none'),
  },
  {
    id: 'exists-value',
    ok: false,
    invalid: true,
    title: { ja: 'Exists に value を付ける', en: 'Exists with a value' },
    explain: { ja: `422 Invalid。Pod は作られない: "Pod \\"tol-exists-value\\" is invalid: ${ERR_EXISTS_VALUE}"`, en: `422 Invalid, no Pod is created: "Pod \\"tol-exists-value\\" is invalid: ${ERR_EXISTS_VALUE}"` },
    manifest: tolPod('tol-exists-value', [{ key: CP_KEY, operator: 'Exists', value: 'true', effect: 'NoSchedule' }]),
  },
  {
    id: 'seconds',
    ok: false,
    invalid: true,
    title: { ja: 'NoSchedule に tolerationSeconds', en: 'tolerationSeconds on NoSchedule' },
    explain: { ja: `422 Invalid: "Pod \\"tol-seconds\\" is invalid: ${ERR_SECONDS}" — 秒数は「いつまで居てよいか」なので NoExecute 専用`, en: `422 Invalid: "Pod \\"tol-seconds\\" is invalid: ${ERR_SECONDS}" — the seconds mean “how long you may stay”, so they are NoExecute-only` },
    manifest: tolPod('tol-seconds', [{ ...CP_TOL, tolerationSeconds: 30 }]),
  },
];

/** tol-* の Pod / Deployment / ReplicaSet、それらについての Event、control-plane の変化、TaintManagerEviction */
function aboutTol(c: Change) {
  if (c.kind === 'Node') return c.name === 'control-plane';
  if (isTol(c.name)) return true;
  return c.details.some((d) => d.what === 'event' && (isTol(d.regarding.name) || d.reason === 'TaintManagerEviction'));
}

function Diagram() {
  return (
    <svg viewBox="0 0 640 120" className="w-full max-w-3xl">
      <rect x={10} y={15} width={250} height={90} rx={10} fill="#f1f5f9" stroke="#94a3b8" />
      <text x={135} y={38} textAnchor="middle" fontSize={13} fontWeight={600} fill="#1e293b">
        Node control-plane
      </text>
      <rect x={30} y={52} width={210} height={36} rx={6} fill="#fee2e2" stroke="#f87171" />
      <text x={135} y={74} textAnchor="middle" fontSize={11} fill="#7f1d1d">
        taint {t('(拒む)', '(repels)')}: control-plane:NoSchedule
      </text>
      <path d="M270 60 l90 0 m-8 -6 l8 6 l-8 6" stroke="#64748b" fill="none" strokeWidth={1.5} />
      <text x={315} y={50} textAnchor="middle" fontSize={10} fill="#475569">
        {t('合えば通す', 'pass if match')}
      </text>
      <rect x={380} y={15} width={250} height={90} rx={10} fill="#ecfdf5" stroke="#94a3b8" />
      <text x={505} y={38} textAnchor="middle" fontSize={13} fontWeight={600} fill="#1e293b">
        Pod
      </text>
      <rect x={400} y={52} width={210} height={36} rx={6} fill="#dcfce7" stroke="#4ade80" />
      <text x={505} y={74} textAnchor="middle" fontSize={11} fill="#14532d">
        toleration {t('(許容)', '(tolerates)')}: Exists NoSchedule
      </text>
    </svg>
  );
}

function FieldTable({ rows }: { rows: Array<[string, string, string]> }) {
  return (
    <table className="w-full text-xs">
      <thead>
        <tr className="border-b border-slate-200 text-left text-slate-500">
          <th className="w-40 py-1 pr-2">{t('フィールド', 'Field')}</th>
          <th className="py-1 pr-2">{t('意味', 'Meaning')}</th>
          <th className="w-32 py-1">{t('書き手', 'Written by')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([f, m, w]) => (
          <tr key={f} className="border-b border-slate-100 align-top">
            <td className="py-1.5 pr-2 font-mono">{f}</td>
            <td className="py-1.5 pr-2">{m}</td>
            <td className="py-1.5">{w}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const tolText = (x: Toleration) =>
  [x.key ?? '(any key)', x.operator ?? 'Equal', x.value !== undefined ? `"${x.value}"` : '', x.effect ?? '(any effect)', x.tolerationSeconds !== undefined ? `${x.tolerationSeconds}s` : ''].filter(Boolean).join(' ');

/** Pod ごとの置き場所と PodScheduled の理由 */
function PodTable({ pods }: { pods: K8sObject[] }) {
  if (pods.length === 0) return <p className="text-xs text-slate-400">{t('まだ Pod はありません', 'No Pods yet')}</p>;
  return (
    <ul className="space-y-1.5 text-xs">
      {pods.map((p) => {
        const c = p.status?.conditions?.find((x) => x.type === 'PodScheduled');
        return (
          <li key={p.metadata.name} className="rounded border border-slate-100 p-2">
            <span className="font-mono font-semibold">{p.metadata.name}</span> <Badge color={p.spec?.nodeName ? 'green' : 'amber'}>{p.spec?.nodeName ?? 'Pending'}</Badge> <span className="text-slate-500">{podStatusText(p)}</span>
            <div className="mt-1 font-mono text-[11px] text-slate-600">tolerations: {(p.spec?.tolerations ?? []).map(tolText).join(' · ') || '—'}</div>
            {c?.status === 'False' && <div className="mt-1 font-mono text-[11px] break-all text-amber-700">PodScheduled=False {c.reason} — {c.message}</div>}
          </li>
        );
      })}
    </ul>
  );
}

export function Taints() {
  const cluster = useCluster();
  const [presetId, setPresetId] = useState('exact');
  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
  const getNode = useRun();
  const create = useRun();
  const [fixMode, setFixMode] = useState<'add' | 'replace'>('add');
  const fix = useRun();
  const spread = useRun();
  const pref = useRun();
  const prefDeploy = useRun();
  const noexec = useRun();
  const restore = useRun();
  const [busy, setBusy] = useState(false);

  const cp = getObject(cluster, 'Node', 'control-plane');
  const cpTaints = cp?.spec?.taints ?? [];
  const tolPods = listOf(cluster, 'Pod').filter((p) => isTol(p.metadata.name));
  const matchPods = tolPods.filter((p) => p.metadata.labels?.app === 'tol-test' && !p.metadata.name.startsWith('tol-te-'));
  const tePods = tolPods.filter((p) => p.metadata.name.startsWith('tol-te-'));
  const ownedBy = (deploy: string) => tolPods.filter((p) => p.metadata.labels?.app === deploy);
  const perNode = (pods: K8sObject[]) => {
    const m: Record<string, number> = {};
    for (const p of pods) m[p.spec?.nodeName ?? 'Pending'] = (m[p.spec?.nodeName ?? 'Pending'] ?? 0) + 1;
    return Object.entries(m)
      .map(([n, c]) => `${n}: ${c}`)
      .join(' · ');
  };
  const workersTainted = ['worker-1', 'worker-2'].filter((n) => (getObject(cluster, 'Node', n)?.spec?.taints ?? []).some((x) => x.effect === 'NoSchedule'));
  const sample = getObject(cluster, 'Pod', 'tol-none') ?? matchPods[0];
  const existing = [...POD_NAMES.filter((n) => getObject(cluster, 'Pod', n)), ...DEPLOY_NAMES.filter((n) => getObject(cluster, 'Deployment', n))];

  const m = preset.manifest;
  const createSpec = kubeSpec({
    label: t(`Pod ${m.metadata.name} を作成`, `Create Pod ${m.metadata.name}`),
    method: 'POST',
    path: kpath(RES.pods),
    params: [{ key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される書き手の名前', 'The writer name recorded in managedFields') }],
    body: m,
  });
  const fixSpec =
    fixMode === 'add'
      ? kubeSpec({
          label: t('Pending の tol-none に toleration を足す', 'Add a toleration to Pending tol-none'),
          method: 'PATCH',
          path: kpath(RES.pods, 'tol-none'),
          contentType: CT.strategic,
          params: [{ key: 'fieldManager', value: 'playground' }],
          body: { spec: { tolerations: [CP_TOL] } },
        })
      : kubeSpec({
          label: t('tol-exact の toleration を空にする', 'Empty the tolerations of tol-exact'),
          method: 'PATCH',
          path: kpath(RES.pods, 'tol-exact'),
          contentType: CT.jsonPatch,
          params: [{ key: 'fieldManager', value: 'playground' }],
          body: [{ op: 'replace', path: '/spec/tolerations', value: [] }],
        });
  const postDeploy = (name: string, replicas: number) =>
    kubeSpec({ label: t(`Deployment ${name} を作成`, `Create Deployment ${name}`), method: 'POST', path: kpath(RES.deployments), params: [{ key: 'fieldManager', value: 'playground' }], body: tolDeployment(name, replicas) });

  const createTePods = async () => {
    setBusy(true);
    const runId = newRunId();
    const evict = (sec?: number): Toleration => ({ key: 'evict', operator: 'Exists', effect: 'NoExecute', ...(sec !== undefined ? { tolerationSeconds: sec } : {}) });
    const pods: Array<[string, Toleration[]]> = [
      ['tol-te-none', [CP_TOL]],
      ['tol-te-20s', [CP_TOL, evict(20)]],
      ['tol-te-forever', [CP_TOL, evict()]],
    ];
    try {
      for (const [name, tols] of pods) {
        if (getObject(cluster, 'Pod', name)) continue;
        await send(kubeSpec({ label: t(`Pod ${name} を作成`, `Create Pod ${name}`), method: 'POST', path: kpath(RES.pods), params: [{ key: 'fieldManager', value: 'playground' }], body: tolPod(name, tols) }), runId);
      }
    } finally {
      setBusy(false);
    }
  };

  const cleanup = async () => {
    setBusy(true);
    const runId = newRunId();
    try {
      for (const n of DEPLOY_NAMES.filter((x) => getObject(cluster, 'Deployment', x))) {
        await send(kubeSpec({ label: t(`Deployment ${n} を削除`, `Delete Deployment ${n}`), method: 'DELETE', path: kpath(RES.deployments, n) }), runId);
      }
      for (const n of POD_NAMES.filter((x) => getObject(cluster, 'Pod', x))) {
        await send(kubeSpec({ label: t(`Pod ${n} を削除`, `Delete Pod ${n}`), method: 'DELETE', path: kpath(RES.pods, n) }), runId);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title={t('taint と toleration', 'Taints and tolerations')}
      lead={t(
        <>
          <p>
            <strong>taint</strong> (汚れ) はノードに付ける「この印を許容できない Pod はお断り」という札で、<strong>toleration</strong> (許容) は Pod 側の「その札は気にしません」という宣言です。判断するのは、新しく置くときは
            default-scheduler、もう動いている Pod を追い出すときは taint-eviction-controller です。
          </p>
          <p>このページでは、もともと control-plane に付いている taint を使って toleration の一致ルールを 1 つずつ確かめ、最後にノードへ taint を足して PreferNoSchedule と NoExecute の効き方を見ます。</p>
        </>,
        <>
          <p>
            A <strong>taint</strong> is a mark on a Node meaning “Pods that do not tolerate this are refused”, and a <strong>toleration</strong> is the Pod saying “that mark does not bother me”. default-scheduler applies them when
            placing new Pods; taint-eviction-controller applies them to Pods already running.
          </p>
          <p>Here you use the taint control-plane already has to check the matching rules one by one, then add taints to the node to see how PreferNoSchedule and NoExecute behave.</p>
        </>,
      )}
    >
      <Section title={t('taint と toleration の形', 'Anatomy')}>
        <Card>
          <Diagram />
          <div className="mt-3 grid gap-4 lg:grid-cols-2">
            <div>
              <h3 className="mb-1 text-sm font-semibold">{t('Node の spec.taints[]', 'Node spec.taints[]')}</h3>
              <FieldTable
                rows={[
                  ['key / value', t('札の名前と値。value は省略できる (control-plane の taint には value がない)', 'Name and value of the mark. value is optional (the control-plane taint has none)'), t('あなた / コントローラ', 'you / controllers')],
                  [
                    'effect',
                    t('NoSchedule: 新しく置かない。PreferNoSchedule: なるべく置かない。NoExecute: 置かない + 動いている Pod も追い出す', 'NoSchedule: do not place. PreferNoSchedule: avoid if possible. NoExecute: do not place, and evict running Pods'),
                    t('あなた / コントローラ', 'you / controllers'),
                  ],
                  [
                    'timeAdded',
                    t('付いた時刻。cordon で node controller が付ける unschedulable の taint には入る。control-plane の taint や、PATCH で足した NoExecute の taint には入っていなかった', 'When it was added. Present on the unschedulable taint the node controller adds on cordon; absent on the control-plane taint and on a NoExecute taint added by PATCH'),
                    t('コントローラ', 'controllers'),
                  ],
                ]}
              />
            </div>
            <div>
              <h3 className="mb-1 text-sm font-semibold">{t('Pod の spec.tolerations[]', 'Pod spec.tolerations[]')}</h3>
              <FieldTable
                rows={[
                  ['key', t('どの taint か。省略すると (operator Exists のとき) すべての taint に合う', 'Which taint. Omitted (with operator Exists) it matches every taint'), t('あなた', 'you')],
                  ['operator', t('Equal (既定): value も一致が必要。Exists: key があれば value は問わない (value を書くと 422)', 'Equal (default): value must match too. Exists: any value (writing a value is a 422)'), t('あなた', 'you')],
                  ['value', t('Equal のときに比べる値', 'The value compared by Equal'), t('あなた', 'you')],
                  ['effect', t('どの effect に合うか。省略するとすべての effect', 'Which effect it matches. Omitted: all effects'), t('あなた', 'you')],
                  [
                    'tolerationSeconds',
                    t('NoExecute の taint が付いてから何秒まで居てよいか。NoExecute 専用 (他の effect では 422)。省略すると居続ける', 'How long the Pod may stay after a NoExecute taint appears. NoExecute only (422 otherwise). Omitted: stay forever'),
                    t('あなた / admission', 'you / admission'),
                  ],
                ]}
              />
            </div>
          </div>
          <p className="mt-3 text-xs text-slate-600">
            {t('control-plane の taint (ライブ): ', 'control-plane taints (live): ')}
            <span className="font-mono">{cpTaints.map(taintText).join(', ') || '—'}</span>
          </p>
          <p className="mt-1 text-xs text-slate-600">
            {t(
              '既定の toleration: admission (DefaultTolerationSeconds) が、ほぼすべての Pod に node.kubernetes.io/not-ready と node.kubernetes.io/unreachable を Exists NoExecute tolerationSeconds 300 で足す。toleration を自分で書いた Pod にも足される。例外は {operator: Exists} (全部許容) の Pod で、何も足されなかった。',
              'Default tolerations: admission (DefaultTolerationSeconds) appends node.kubernetes.io/not-ready and node.kubernetes.io/unreachable, Exists NoExecute tolerationSeconds 300, to almost every Pod — also to Pods that list their own tolerations. The exception was the {operator: Exists} (tolerate all) Pod: nothing was appended.',
            )}
          </p>
          {sample && (
            <p className="mt-1 font-mono text-[11px] text-slate-600">
              {sample.metadata.name}: {(sample.spec?.tolerations ?? []).map(tolText).join(' · ')}
            </p>
          )}
        </Card>
        <Expectation ok>
          {t(
            '200。spec.taints は [{"key":"node-role.kubernetes.io/control-plane","effect":"NoSchedule"}] — value も timeAdded もない。ノードのラベル node-role.kubernetes.io/control-plane="true" とは別物',
            '200. spec.taints is [{"key":"node-role.kubernetes.io/control-plane","effect":"NoSchedule"}] — no value, no timeAdded. It is separate from the node label node-role.kubernetes.io/control-plane="true"',
          )}
        </Expectation>
        <HttpExchange spec={kubeSpec({ label: t('Node control-plane を取得', 'Get Node control-plane'), path: kpath(RES.nodes, 'control-plane') })} runId={getNode.runId} sendLabel={t('取得 (GET)', 'Get (GET)')} onResponse={getNode.finish} />
      </Section>

      <Step n={1} title={t('一致ルール: control-plane の taint を許容できるか', 'Matching rules: does it tolerate the control-plane taint?')} done={matchPods.some((p) => !!p.spec?.nodeName)}>
        <p className="text-sm text-slate-600">
          {t(
            'どの Pod も nodeSelector kubernetes.io/hostname=control-plane で control-plane に固定し、toleration だけを変えます。ノードには何も書き込みません。',
            'Every Pod is pinned to control-plane with nodeSelector kubernetes.io/hostname=control-plane; only the toleration changes. Nothing is written to the node.',
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === presetId ? 'primary' : 'secondary'} onClick={() => setPresetId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={preset.ok}>{tr(preset.explain)}</Expectation>
        <HttpExchange spec={createSpec} runId={create.runId} sendLabel={t('作成 (POST)', 'Create (POST)')} onResponse={create.finish} />
        {create.last && (
          <ResultSummary entry={create.last.entry} expectOk={!preset.invalid}>
            {t('201 は「保存された」だけ。置けたかどうかは下の PodScheduled と Event (Scheduled / FailedScheduling) を見る。', '201 only means “stored”. Whether it was placed shows in PodScheduled and the Events (Scheduled / FailedScheduling) below.')}
          </ResultSummary>
        )}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('tol-* の Pod (ライブ)', 'tol-* Pods (live)')}</h3>
          <PodTable pods={matchPods} />
        </Card>
        {create.entries.length > 0 && <SequenceDiagram entries={create.entries} />}
        <Card>
          <h3 className="mb-1 text-sm font-semibold">{t('数の読み方', 'Reading the counts')}</h3>
          <p className="text-xs text-slate-600">
            {t(
              'FailedScheduling は「どのノードがどの理由で落ちたか」を数える。同じ Pod でも、ワーカーに taint があるかどうかで数が変わる。',
              'FailedScheduling counts which node failed for which reason. The same Pod gets different counts depending on whether the workers are tainted.',
            )}
          </p>
          <ul className="mt-1 space-y-1 text-xs">
            <li>
              <Badge color={workersTainted.length === 0 ? 'green' : 'slate'}>{t('ワーカーに taint なし (seed)', 'Workers untainted (seed)')}</Badge> <span className="font-mono break-all">{MSG_SEED}</span>
            </li>
            <li>
              <Badge color={workersTainted.length > 0 ? 'green' : 'slate'}>{t('worker-1 に NoSchedule の taint あり', 'worker-1 has a NoSchedule taint')}</Badge> <span className="font-mono break-all">{MSG_W1_TAINTED}</span>
            </li>
          </ul>
          <p className="mt-1 text-xs text-slate-500">
            {t('いま NoSchedule の taint があるワーカー: ', 'Workers with a NoSchedule taint now: ')}
            <span className="font-mono">{workersTainted.join(', ') || '—'}</span>
            {t(' — 2 つめは worker-1 に maintenance=true:NoSchedule があったときの実測で、worker-1 は「ラベル違い」ではなく「taint」の側に数えられた。', ' — the second was measured with worker-1 tainted maintenance=true:NoSchedule; worker-1 was counted under “taint”, not under “selector”.')}
          </p>
        </Card>
      </Step>

      <Step n={2} title={t('あとから toleration を足す', 'Add a toleration afterwards')} done={!!getObject(cluster, 'Pod', 'tol-none')?.spec?.nodeName}>
        <p className="text-sm text-slate-600">
          {t('Pod の spec はほとんど変更できませんが、toleration の追加だけは許されています。Step 1 の ❌ toleration なし (tol-none) が Pending のときに試します。', 'A Pod’s spec is mostly immutable, but adding tolerations is allowed. Try it while ❌ No toleration (tol-none) from Step 1 is Pending.')}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button small variant={fixMode === 'add' ? 'primary' : 'secondary'} onClick={() => setFixMode('add')}>
            ✅ {t('tol-none に追加 (strategic merge)', 'Add to tol-none (strategic merge)')}
          </Button>
          <Button small variant={fixMode === 'replace' ? 'primary' : 'secondary'} onClick={() => setFixMode('replace')}>
            ❌ {t('tol-exact の toleration を空にする', 'Empty tol-exact’s tolerations')}
          </Button>
        </div>
        <Expectation ok={fixMode === 'add'}>
          {fixMode === 'add'
            ? t(
                '200。toleration は「新しいもの + 既定の 2 つ」になる。default-scheduler は同じ秒のうちに Scheduled "Successfully assigned demo/tol-none to control-plane"、約 1 秒後に Started',
                '200. tolerations become the new one plus the two defaults. default-scheduler writes Scheduled "Successfully assigned demo/tol-none to control-plane" within the same second; Started about 1 s later',
              )
            : t(`422 Invalid: "Pod \\"tol-exact\\" is invalid: ${ERR_MODIFY}" — 既存の toleration は消せない`, `422 Invalid: "Pod \\"tol-exact\\" is invalid: ${ERR_MODIFY}" — existing tolerations cannot be removed`)}
        </Expectation>
        {fixMode === 'add' && !getObject(cluster, 'Pod', 'tol-none') && <Callout kind="info">{t('先に Step 1 で ❌ toleration なし を作ってください。', 'Create ❌ No toleration in Step 1 first.')}</Callout>}
        {fixMode === 'replace' && !getObject(cluster, 'Pod', 'tol-exact') && <Callout kind="info">{t('先に Step 1 で ✅ key + Exists + effect を作ってください。', 'Create ✅ key + Exists + effect in Step 1 first.')}</Callout>}
        <HttpExchange spec={fixSpec} runId={fix.runId} sendLabel={t('送る (PATCH)', 'Send (PATCH)')} onResponse={fix.finish} />
        {fix.last && <ResultSummary entry={fix.last.entry} expectOk={fixMode === 'add'} />}
        {fix.entries.length > 0 && <SequenceDiagram entries={fix.entries} />}
      </Step>

      <Step n={3} title={t('許容 ≠ 引き寄せ', 'Tolerating ≠ attracting')} done={ownedBy('tol-spread').length > 0}>
        <p className="text-sm text-slate-600">
          {t(
            'toleration は「その taint があっても置いてよい」と言うだけで、「そのノードに置け」とは言いません。nodeSelector なしで control-plane の taint を許容する Deployment を 6 レプリカで作ります。',
            'A toleration only says “you may place me despite that taint”, not “place me there”. Create a 6-replica Deployment that tolerates the control-plane taint, without a nodeSelector.',
          )}
        </p>
        <Expectation ok>
          {t(
            '201。Pod は control-plane と taint のないワーカーに散らばる。実測 (worker-1 に利用者の maintenance taint があったとき): control-plane 3 / worker-2 3、8 秒以内に全部 Running。control-plane に集まったりはしない',
            '201. The Pods spread over control-plane and the untainted workers. Measured (with the user’s maintenance taint on worker-1): control-plane 3 / worker-2 3, all Running within 8 s. They do not gather on control-plane',
          )}
        </Expectation>
        <HttpExchange spec={postDeploy('tol-spread', 6)} runId={spread.runId} sendLabel={t('作成 (POST)', 'Create (POST)')} onResponse={spread.finish} />
        {spread.last && <ResultSummary entry={spread.last.entry} expectOk />}
        <p className="text-xs text-slate-600">
          {t('tol-spread のノード別 (ライブ): ', 'tol-spread per node (live): ')}
          <span className="font-mono">{perNode(ownedBy('tol-spread')) || '—'}</span>
        </p>
        <p className="text-xs text-slate-500">
          {t('特定のノードだけに置きたいなら、toleration に加えて nodeSelector / nodeAffinity も書く (Step 1 の Pod がそれ)。', 'To place Pods only on particular nodes, add a nodeSelector / nodeAffinity besides the toleration (as the Step 1 Pods do).')}
        </p>
      </Step>

      <Section title={t('ここからノードに書き込みます', 'From here on you write to the node')}>
        <Callout kind="warn">
          {t(
            'Step 4・5 は control-plane の spec.taints を書き換えます。merge patch は配列を丸ごと置き換えるので、本文には control-plane 自身の taint も必ず入れています (消すとふつうの Pod も control-plane に置かれるようになる)。終わったら各 Step の「control-plane の taint を戻す」か、下の「seed の値に戻す」で戻してください。',
            'Steps 4 and 5 rewrite control-plane’s spec.taints. A merge patch replaces the whole array, so the body always repeats control-plane’s own taint (dropping it would let ordinary Pods land on control-plane). Restore afterwards with “Restore control-plane taints” or “Restore seed values” below.',
          )}
        </Callout>
        <NodeSeedDiff />
      </Section>

      <Step n={4} title={t('PreferNoSchedule: なるべく避ける', 'PreferNoSchedule: avoid if possible')} done={ownedBy('tol-pref').length > 0}>
        <Expectation ok>{t('200。control-plane の taint が 2 つになる: control-plane:NoSchedule と pref=yes:PreferNoSchedule', '200. control-plane now has two taints: control-plane:NoSchedule and pref=yes:PreferNoSchedule')}</Expectation>
        <HttpExchange spec={cpTaintSpec(t('control-plane に pref=yes:PreferNoSchedule', 'Taint control-plane pref=yes:PreferNoSchedule'), [{ key: 'pref', value: 'yes', effect: 'PreferNoSchedule' }])} runId={pref.runId} sendLabel={t('taint を付ける (PATCH)', 'Add taint (PATCH)')} onResponse={pref.finish} />
        {pref.last && <ResultSummary entry={pref.last.entry} expectOk />}
        <Expectation ok>
          {t(
            '201。Step 3 と同じ形の Deployment tol-pref (control-plane:NoSchedule だけ許容、6 レプリカ)。実測では置けるノードが control-plane と worker-2 のとき、taint なしなら 3 / 3 だったのが、PreferNoSchedule を足すと 6 個すべて worker-2、control-plane は 0 になった。ただの好みなので、ほかに置けるノードがなければ PreferNoSchedule のノードにも置かれる',
            '201. Deployment tol-pref, shaped like Step 3 (tolerates only control-plane:NoSchedule, 6 replicas). Measured with control-plane and worker-2 as the feasible nodes: 3 / 3 without the taint, and with PreferNoSchedule all 6 on worker-2, 0 on control-plane. It is only a preference: with no other feasible node, Pods still land on the PreferNoSchedule node',
          )}
        </Expectation>
        <HttpExchange spec={postDeploy('tol-pref', 6)} runId={prefDeploy.runId} sendLabel={t('作成 (POST)', 'Create (POST)')} onResponse={prefDeploy.finish} />
        {prefDeploy.last && <ResultSummary entry={prefDeploy.last.entry} expectOk />}
        <p className="text-xs text-slate-600">
          {t('tol-pref のノード別 (ライブ): ', 'tol-pref per node (live): ')}
          <span className="font-mono">{perNode(ownedBy('tol-pref')) || '—'}</span>
        </p>
      </Step>

      <Step n={5} title={t('NoExecute: 動いている Pod を追い出す', 'NoExecute: evict running Pods')} done={tePods.length > 0 && cpTaints.some((x) => x.effect === 'NoExecute')}>
        <p className="text-sm text-slate-600">
          {t(
            'まず control-plane に 3 つの Pod を置きます。どれも control-plane:NoSchedule は許容し、NoExecute の taint evict については tol-te-none: 許容しない / tol-te-20s: 20 秒だけ許容 / tol-te-forever: ずっと許容 です。',
            'First put three Pods on control-plane. All tolerate control-plane:NoSchedule; for the NoExecute taint evict, tol-te-none: not tolerated / tol-te-20s: tolerated for 20 s / tol-te-forever: tolerated forever.',
          )}
        </p>
        <div className="flex items-center gap-2">
          <Button small variant="secondary" disabled={busy || tePods.length === 3} onClick={() => void createTePods()}>
            {t('tol-te-none / tol-te-20s / tol-te-forever を作る', 'Create tol-te-none / tol-te-20s / tol-te-forever')}
          </Button>
        </div>
        <Card>
          <PodTable pods={tePods} />
        </Card>
        <Expectation ok>
          {t(
            '200。taint-eviction-controller の TaintManagerEviction "Marking for deletion Pod demo/tol-te-none" が同じ秒に出て kubelet が Killing。tol-te-20s はちょうど 20 秒後に同じ Event。tol-te-forever は taint を外すまで動き続ける。control-plane で動いていた kube-system の CoreDNS も同じ秒に追い出され、replicaset-controller がすぐ作り直して worker-2 で約 5 秒後に Running になった (kube-system なのでこの画面の Event には出ない)',
            '200. taint-eviction-controller emits TaintManagerEviction "Marking for deletion Pod demo/tol-te-none" in the same second and kubelet kills it. tol-te-20s gets the same Event exactly 20 s later. tol-te-forever keeps running until the taint is removed. CoreDNS in kube-system, running on control-plane, was evicted in the same second too; replicaset-controller recreated it at once and it was Running on worker-2 about 5 s later (kube-system, so its Events do not appear here)',
          )}
        </Expectation>
        <HttpExchange spec={cpTaintSpec(t('control-plane に evict=now:NoExecute', 'Taint control-plane evict=now:NoExecute'), [{ key: 'evict', value: 'now', effect: 'NoExecute' }])} runId={noexec.runId} sendLabel={t('taint を付ける (PATCH)', 'Add taint (PATCH)')} onResponse={noexec.finish} />
        {noexec.last && <ResultSummary entry={noexec.last.entry} expectOk />}
        {noexec.entries.length > 0 && <SequenceDiagram entries={noexec.entries} />}
        <p className="text-xs text-slate-500">
          {t(
            '追い出された Pod は素の Pod なので戻ってこない (Deployment の Pod なら ReplicaSet が別のノードに作り直す)。この PATCH は Step 4 の pref taint も上書きで消す。',
            'The evicted Pods are bare Pods, so they do not come back (Deployment Pods would be recreated elsewhere by the ReplicaSet). This PATCH also overwrites the pref taint from Step 4.',
          )}
        </p>
        <Expectation ok>{t('200。control-plane の taint が control-plane:NoSchedule だけに戻る (seed と同じ)', '200. control-plane is back to just control-plane:NoSchedule (same as the seed)')}</Expectation>
        <HttpExchange spec={cpTaintSpec(t('control-plane の taint を戻す', 'Restore control-plane taints'), [])} runId={restore.runId} sendLabel={t('戻す (PATCH)', 'Restore (PATCH)')} onResponse={restore.finish} />
        {restore.last && <ResultSummary entry={restore.last.entry} expectOk />}
      </Step>

      <Section title={t('ライブ表示', 'Live views')}>
        <ClusterBoard filter={(p) => isTol(p.metadata.name)} title={t('tol-* の Pod (ライブ)', 'tol-* Pods (live)')} />
        <ChangeFeed kinds={['Pod', 'Event', 'Node', 'Deployment', 'ReplicaSet']} filter={aboutTol} max={40} title={t('tol-* と control-plane の変化 (TaintManagerEviction を含む)', 'Changes to tol-* and control-plane (incl. TaintManagerEviction)')} />
        <div className="flex flex-wrap items-center gap-2">
          <Button small variant="danger" disabled={busy || existing.length === 0} onClick={() => void cleanup()}>
            {t('このページの Pod と Deployment を消す', 'Delete this page’s Pods and Deployments')}
          </Button>
          <span className="text-xs text-slate-500">
            {t('対象: Pod tol-exact … tol-te-forever と Deployment tol-spread / tol-pref のうち、いまあるもの: ', 'Targets: Pods tol-exact … tol-te-forever and Deployments tol-spread / tol-pref that exist now: ')}
            <span className="font-mono">{existing.join(', ') || '—'}</span>
          </span>
        </div>
      </Section>

      <Section title={t('自動で付く taint と、それを許容する Pod', 'Taints added automatically, and who tolerates them')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-72 py-1 pr-2">taint / toleration</th>
                <th className="py-1 pr-2">{t('いつ・誰が (実測)', 'When / who (measured)')}</th>
                <th className="w-40 py-1">{t('詳しく', 'More')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">node.kubernetes.io/unschedulable:NoSchedule</td>
                <td className="py-1.5 pr-2">{t('cordon (spec.unschedulable=true) すると約 2 秒で node controller が付ける。timeAdded 付き', 'Added by the node controller about 2 s after a cordon (spec.unschedulable=true), with timeAdded')}</td>
                <td className="py-1.5">
                  <Link to="/nodes/maintenance">{t('ノードの保守', 'Node maintenance')}</Link>
                </td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">node.kubernetes.io/unreachable:NoSchedule + :NoExecute</td>
                <td className="py-1.5 pr-2">
                  {t(
                    'ノードが応答しなくなり、最後の Lease 更新から約 52 秒で node-controller が付ける。既定の toleration (300 秒) の Pod は 5 分間そのまま。tolerationSeconds 30 の Pod は taint の 31 秒後に TaintManagerEviction',
                    'Added by node-controller about 52 s after the node’s last Lease renewal. Pods with the default toleration (300 s) were untouched for 5 minutes; Pods with tolerationSeconds 30 got TaintManagerEviction 31 s after the taint',
                  )}
                </td>
                <td className="py-1.5">
                  <Link to="/nodes/failure">{t('ノード障害', 'Node failure')}</Link>
                </td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">not-ready / unreachable Exists NoExecute 300s</td>
                <td className="py-1.5 pr-2">{t('admission が Pod 作成時に足す既定の toleration (上の「形」を参照)', 'Default tolerations added by admission when a Pod is created (see Anatomy above)')}</td>
                <td className="py-1.5">—</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">DaemonSet Pod: not-ready / unreachable NoExecute ({t('秒数なし', 'no seconds')}), disk-/memory-/pid-pressure, unschedulable NoSchedule</td>
                <td className="py-1.5 pr-2">
                  {t(
                    'daemonset-controller が足す (すべて Exists)。だから cordon したノードにも DaemonSet の Pod は作り直される (5 秒後に Running)。ただし自分で許容していない NoSchedule の taint のノードには置かない',
                    'Added by daemonset-controller (all Exists). That is why DaemonSet Pods are recreated even on a cordoned node (Running 5 s later). But nodes with a NoSchedule taint they do not tolerate get none',
                  )}
                </td>
                <td className="py-1.5">
                  <Link to="/workloads/daemonsets">DaemonSet</Link>
                </td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">CoreDNS: CriticalAddonsOnly Exists, control-plane Exists NoSchedule</td>
                <td className="py-1.5 pr-2">{t('k3s の CoreDNS の toleration。control-plane の taint を許容するので control-plane にも置かれうる (Step 5 で追い出されたのはそのため)', 'Tolerations of k3s’s CoreDNS. It tolerates the control-plane taint, so it may run there (which is why Step 5 evicted it)')}</td>
                <td className="py-1.5">—</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-96 py-1 pr-2">{t('メッセージ (実測)', 'Message (measured)')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-56 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['N node(s) had untolerated taint(s)', t('Pod がそのノードの taint を許容していない (effect 違い・value 違いも含む)', 'The Pod does not tolerate that node’s taint (incl. wrong effect or value)'), t('key / operator / value / effect を taint に合わせる', 'Match key / operator / value / effect to the taint')],
                  [`422 ${ERR_EXISTS_VALUE}`, t('Exists は value を比べないので書けない', 'Exists compares no value, so none may be given'), t('value を消すか operator Equal にする', 'Drop the value or use operator Equal')],
                  [`422 ${ERR_SECONDS}`, t('tolerationSeconds は NoExecute 専用', 'tolerationSeconds is NoExecute-only'), t('effect NoExecute にするか秒数を消す', 'Use effect NoExecute or drop the seconds')],
                  [`422 ${ERR_NO_KEY}`, t('key を省けるのは「全部許容」の Exists だけ', 'Only the tolerate-all Exists may omit the key'), t('key を書く', 'Give a key')],
                  [`422 ${ERR_EFFECT}`, t('effect は 3 種類だけ', 'There are only three effects'), 'NoSchedule / PreferNoSchedule / NoExecute'],
                  [`422 ${ERR_MODIFY}`, t('動いている Pod の toleration は追加しかできない', 'A Pod’s tolerations can only be added to'), t('Pod を作り直す (Deployment ならテンプレートを変える)', 'Recreate the Pod (for a Deployment, change the template)')],
                ] as Array<[string, string, string]>
              ).map(([err, cause, fixText]) => (
                <tr key={err} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-2 font-mono break-all">{err}</td>
                  <td className="py-1.5 pr-2">{cause}</td>
                  <td className="py-1.5">{fixText}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことを', 'The same with kubectl')}>
        <ul>
          <li>
            <code>kubectl get node control-plane -o jsonpath='{'{.spec.taints}'}'</code>
          </li>
          <li>
            <code>kubectl -n demo get pod tol-none -o jsonpath='{'{.spec.tolerations}'}'</code> — {t('既定の toleration も見える', 'shows the default tolerations too')}
          </li>
          <li>
            <code>kubectl -n demo describe pod tol-none</code> — {t('Events に FailedScheduling', 'FailedScheduling under Events')}
          </li>
          <li>
            <code>kubectl taint node control-plane pref=yes:PreferNoSchedule</code> / <code>kubectl taint node control-plane pref-</code>
          </li>
          <li>
            <code>kubectl taint node control-plane evict=now:NoExecute</code> / <code>kubectl taint node control-plane evict-</code>
          </li>
          <li>
            <code>kubectl -n demo delete deploy tol-spread tol-pref; kubectl -n demo delete pod -l app=tol-test</code>
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/nodes/scheduling">{t('スケジューリング', 'Scheduling')}</Link> — {t('taint はスケジューラのフィルタの 1 つ。nodeSelector・リソースと合わせた判断', 'taints are one of the scheduler’s filters, alongside nodeSelector and resources')}
          </li>
          <li>
            <Link to="/nodes/node">Node</Link> — {t('spec.taints を持つオブジェクトそのもの', 'the object that holds spec.taints')}
          </li>
          <li>
            <Link to="/nodes/maintenance">{t('ノードの保守', 'Node maintenance')}</Link> — {t('cordon・drain と、NoExecute で Deployment の Pod が移る様子', 'cordon, drain, and Deployment Pods moving on NoExecute')}
          </li>
          <li>
            <Link to="/nodes/failure">{t('ノード障害', 'Node failure')}</Link> — {t('unreachable の taint と tolerationSeconds', 'the unreachable taint and tolerationSeconds')}
          </li>
          <li>
            <Link to="/workloads/daemonsets">DaemonSet</Link> — {t('ノードごとに 1 つ、追加の toleration 付き', 'one per node, with extra tolerations')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
