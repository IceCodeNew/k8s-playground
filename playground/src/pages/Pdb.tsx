import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Page, Section, Select, Step, inputBase } from '../components/ui';
import { getObject, listOf, podReady, useCluster, type K8sObject } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, webDeployment } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun } from '../lib/trace';

const APP = 'pdb-demo';
const SELECTOR = { matchLabels: { app: APP } };
const FM = { key: 'fieldManager', value: 'playground' };

type PdbStatus = {
  currentHealthy?: number;
  desiredHealthy?: number;
  disruptionsAllowed?: number;
  expectedPods?: number;
  observedGeneration?: number;
  conditions?: Array<{ type: string; status: string; reason?: string }>;
};
type PdbSpecFields = { minAvailable?: number | string; maxUnavailable?: number | string; unhealthyPodEvictionPolicy?: string };

type BudgetPreset = { id: string; ok: boolean; field: 'minAvailable' | 'maxUnavailable' | 'both'; value: number | string; title: Text; explain: Text };

/** 実測: 3 Pod すべて Ready のときの status (facts-pdb.md) */
const BUDGETS: BudgetPreset[] = [
  { id: 'min50', ok: true, field: 'minAvailable', value: '50%', title: { ja: 'minAvailable 50%', en: 'minAvailable 50%' }, explain: { ja: '3 Pod で desiredHealthy 2 / disruptionsAllowed 1。3 × 50% = 1.5 は切り上げて 2 Pod 残す', en: 'With 3 Pods: desiredHealthy 2 / disruptionsAllowed 1. 3 × 50% = 1.5 rounds up to keep 2 Pods' } },
  { id: 'max50', ok: true, field: 'maxUnavailable', value: '50%', title: { ja: 'maxUnavailable 50%', en: 'maxUnavailable 50%' }, explain: { ja: '3 Pod で desiredHealthy 1 / disruptionsAllowed 2。こちらも 1.5 → 2 に切り上げなので「2 つまで減ってよい」になり、同じ 50% でも結果が違う', en: 'With 3 Pods: desiredHealthy 1 / disruptionsAllowed 2. 1.5 again rounds up to 2, so "2 may be down" — same 50%, different result' } },
  { id: 'min2', ok: true, field: 'minAvailable', value: 2, title: { ja: 'minAvailable 2', en: 'minAvailable 2' }, explain: { ja: '3 Pod で desiredHealthy 2 / disruptionsAllowed 1', en: 'With 3 Pods: desiredHealthy 2 / disruptionsAllowed 1' } },
  { id: 'max1', ok: true, field: 'maxUnavailable', value: 1, title: { ja: 'maxUnavailable 1', en: 'maxUnavailable 1' }, explain: { ja: '3 Pod で desiredHealthy 2 / disruptionsAllowed 1 (minAvailable 2 と同じ数になる)', en: 'With 3 Pods: desiredHealthy 2 / disruptionsAllowed 1 (the same numbers as minAvailable 2)' } },
  { id: 'min3', ok: true, field: 'minAvailable', value: 3, title: { ja: 'minAvailable 3 (余裕なし)', en: 'minAvailable 3 (no slack)' }, explain: { ja: '3 Pod で desiredHealthy 3 / disruptionsAllowed 0、condition DisruptionAllowed False reason InsufficientPods。このあと Eviction は 429', en: 'With 3 Pods: desiredHealthy 3 / disruptionsAllowed 0, condition DisruptionAllowed False reason InsufficientPods. Evictions now get 429' } },
  { id: 'both', ok: false, field: 'both', value: 1, title: { ja: '両方を書く', en: 'Set both' }, explain: { ja: '422 "… spec: Invalid value: {…}: minAvailable and maxUnavailable cannot be both set"。どちらか片方だけ (この実験は別名 pdb-demo-2 で POST する)', en: '422 "… spec: Invalid value: {…}: minAvailable and maxUnavailable cannot be both set". Use only one (this experiment POSTs a separate name, pdb-demo-2)' } },
];

type SecondPreset = { id: string; ok: boolean; title: Text; explain: Text; spec: Record<string, unknown> };
const SECOND: SecondPreset[] = [
  {
    id: 'empty',
    ok: true,
    title: { ja: 'どの Pod も選ばない PDB', en: 'A PDB that selects no Pods' },
    explain: { ja: '201。status は currentHealthy 0 / desiredHealthy 1 / disruptionsAllowed 0 / expectedPods 0、InsufficientPods。Event: NoPods "No matching pods found" (reportingController controllermanager)。何も守らないが、エラーにもならない', en: '201. status: currentHealthy 0 / desiredHealthy 1 / disruptionsAllowed 0 / expectedPods 0, InsufficientPods. Event: NoPods "No matching pods found" (reportingController controllermanager). It protects nothing, and it is not an error' },
    spec: { minAvailable: 1, selector: { matchLabels: { app: 'nothing' } } },
  },
  {
    id: 'overlap',
    ok: true,
    title: { ja: '同じ Pod を選ぶ 2 つ目の PDB', en: 'A second PDB over the same Pods' },
    explain: { ja: '201。作成は通るが、このあと pdb-demo の Pod を Eviction すると 500 "This pod has more than one PodDisruptionBudget, which the eviction subresource does not support." (Step 4 で試す)', en: '201. Creating it works, but evicting a pdb-demo Pod afterwards returns 500 "This pod has more than one PodDisruptionBudget, which the eviction subresource does not support." (try it in Step 4)' },
    spec: { maxUnavailable: 1, selector: SELECTOR },
  },
];

const FIELDS: Array<[string, Text, Text]> = [
  ['spec.selector', { ja: '守る Pod をラベルで選ぶ', en: 'Selects the Pods to protect by label' }, { ja: 'あなた', en: 'you' }],
  ['spec.minAvailable', { ja: '最低これだけは Ready で残す (数 or %)', en: 'Keep at least this many Ready (number or %)' }, { ja: 'あなた', en: 'you' }],
  ['spec.maxUnavailable', { ja: '同時にこれだけまで減ってよい (数 or %)。minAvailable と排他', en: 'At most this many may be down (number or %). Exclusive with minAvailable' }, { ja: 'あなた', en: 'you' }],
  ['spec.unhealthyPodEvictionPolicy', { ja: 'Ready でない Pod の退避を許す条件 (IfHealthyBudget / AlwaysAllow)。省略時はフィールド自体が無い', en: 'When not-Ready Pods may be evicted (IfHealthyBudget / AlwaysAllow). Omitted → the field is absent' }, { ja: 'あなた', en: 'you' }],
  ['status.expectedPods', { ja: 'セレクタに合う Pod の数', en: 'Number of Pods the selector matches' }, { ja: 'disruption-controller', en: 'disruption-controller' }],
  ['status.currentHealthy', { ja: 'そのうち Ready な数', en: 'How many of them are Ready' }, { ja: 'disruption-controller', en: 'disruption-controller' }],
  ['status.desiredHealthy', { ja: '残すべき Ready の数 (% を数に直した値)', en: 'Ready Pods that must remain (% turned into a number)' }, { ja: 'disruption-controller', en: 'disruption-controller' }],
  ['status.disruptionsAllowed', { ja: 'いま退避してよい数 = currentHealthy − desiredHealthy (0 未満は 0)', en: 'Evictions allowed now = currentHealthy − desiredHealthy (floored at 0)' }, { ja: 'disruption-controller / Eviction のたびに API サーバーが 1 減らす', en: 'disruption-controller; the API server decrements it on each eviction' }],
  ['status.observedGeneration', { ja: 'どの世代の spec を数えたか。spec を変えた直後は metadata.generation より小さい', en: 'Which spec generation was counted. Lags metadata.generation right after a spec change' }, { ja: 'disruption-controller', en: 'disruption-controller' }],
  ['status.conditions[DisruptionAllowed]', { ja: 'True reason SufficientPods / False reason InsufficientPods', en: 'True reason SufficientPods / False reason InsufficientPods' }, { ja: 'disruption-controller', en: 'disruption-controller' }],
];

const ERRORS: Array<[string, Text, Text]> = [
  ['429 TooManyRequests "Cannot evict pod as it would violate the pod\'s disruption budget." causes[DisruptionBudget] "The disruption budget pdb-demo needs 3 healthy pods and has 3 currently"', { ja: 'disruptionsAllowed が 0', en: 'disruptionsAllowed is 0' }, { ja: '待って再試行 (Pod が Ready に戻れば増える)、replicas を増やす、PDB を緩める', en: 'Wait and retry (it grows when Pods are Ready again), scale up, or relax the PDB' }],
  ['500 "This pod has more than one PodDisruptionBudget, which the eviction subresource does not support."', { ja: '1 つの Pod を 2 つの PDB が選んでいる', en: 'Two PDBs select the same Pod' }, { ja: 'PDB を 1 つにする (pdb-demo-2 を消す)', en: 'Keep one PDB (delete pdb-demo-2)' }],
  ['422 "… minAvailable and maxUnavailable cannot be both set"', { ja: 'spec に両方を書いた', en: 'Both fields in spec' }, { ja: 'どちらか片方だけにする', en: 'Use only one' }],
  ['429 "… needs 1 healthy pods and has 0 currently"', { ja: 'Ready な Pod が足りず、Ready でない Pod も退避できない (IfHealthyBudget)', en: 'Not enough Ready Pods, so not-Ready Pods cannot be evicted either (IfHealthyBudget)' }, { ja: 'unhealthyPodEvictionPolicy: AlwaysAllow', en: 'unhealthyPodEvictionPolicy: AlwaysAllow' }],
];

function evictionSpec(pod: string) {
  return kubeSpec({
    label: t(`Pod ${pod} を退避 (Eviction)`, `Evict Pod ${pod}`),
    method: 'POST',
    path: kpath(RES.pods, pod, 'eviction'),
    body: { apiVersion: 'policy/v1', kind: 'Eviction', metadata: { name: pod, namespace: 'demo' } },
  });
}

function pdbPatch(label: string, spec: Record<string, unknown>) {
  return kubeSpec({ label, method: 'PATCH', path: kpath(RES.pdbs, APP), contentType: CT.merge, params: [FM], body: { spec } });
}

export function Pdb() {
  const cluster = useCluster();
  const [msg, setMsg] = useState<string | null>(null);
  const budgetRun = useRun();
  const [budgetId, setBudgetId] = useState('min3');
  const budget = BUDGETS.find((b) => b.id === budgetId) ?? BUDGETS[0];
  const [budgetSentOk, setBudgetSentOk] = useState(true);
  const getRun = useRun();
  const scaleRun = useRun();
  const [scaleTo, setScaleTo] = useState(4);
  const evictRun = useRun();
  const [mode, setMode] = useState<'evict' | 'delete'>('evict');
  const [victim, setVictim] = useState('');
  const [evictSentOk, setEvictSentOk] = useState(true);
  const secondRun = useRun();
  const [secondId, setSecondId] = useState('empty');
  const second = SECOND.find((s) => s.id === secondId) ?? SECOND[0];

  const dep = getObject(cluster, 'Deployment', APP);
  const pdb = getObject(cluster, 'PodDisruptionBudget', APP);
  const pdb2 = getObject(cluster, 'PodDisruptionBudget', 'pdb-demo-2');
  const pods = listOf(cluster, 'Pod').filter((p) => p.metadata.labels?.app === APP && !p.metadata.deletionTimestamp);
  const victimName = pods.some((p) => p.metadata.name === victim) ? victim : (pods[0]?.metadata.name ?? '');
  const st = pdb?.status as PdbStatus | undefined;
  const allowed = st?.disruptionsAllowed ?? 0;
  const overlapping = !!pdb2 && (pdb2.spec?.selector as { matchLabels?: Record<string, string> } | undefined)?.matchLabels?.app === APP;
  const evictExpectOk = mode === 'delete' || !pdb || (!overlapping && allowed > 0);
  const template = dep?.spec?.template as { spec?: { containers?: Array<{ readinessProbe?: { tcpSocket?: unknown } }> } } | undefined;
  const probe = template?.spec?.containers?.[0]?.readinessProbe;
  const broken = !!probe?.tcpSocket;

  const action = async (label: string, run: () => Promise<unknown>) => {
    setMsg(null);
    try {
      await run();
    } catch (err) {
      setMsg(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const budgetSpec =
    budget.field === 'both'
      ? kubeSpec({ label: t('PDB pdb-demo-2 (両方指定) を作成', 'Create PDB pdb-demo-2 (both set)'), method: 'POST', path: kpath(RES.pdbs), params: [FM], body: { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', metadata: { name: 'pdb-demo-2' }, spec: { minAvailable: 1, maxUnavailable: 1, selector: SELECTOR } } })
      : pdb
        ? pdbPatch(t(`PDB ${APP} を ${budget.field} ${budget.value} に`, `Set PDB ${APP} ${budget.field} ${budget.value}`), {
            [budget.field]: budget.value,
            [budget.field === 'minAvailable' ? 'maxUnavailable' : 'minAvailable']: null,
          })
        : kubeSpec({
            label: t(`PDB ${APP} (${budget.field} ${budget.value}) を作成`, `Create PDB ${APP} (${budget.field} ${budget.value})`),
            method: 'POST',
            path: kpath(RES.pdbs),
            params: [FM],
            body: { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', metadata: { name: APP }, spec: { [budget.field]: budget.value, selector: SELECTOR } },
          });

  const evictSpec =
    mode === 'evict'
      ? evictionSpec(victimName || '(none)')
      : kubeSpec({ label: t(`Pod ${victimName} を DELETE`, `DELETE Pod ${victimName}`), method: 'DELETE', path: kpath(RES.pods, victimName || '(none)') });

  const createDep = () =>
    action(APP, () =>
      send(
        kubeSpec({
          label: t(`Deployment ${APP} を作成`, `Create Deployment ${APP}`),
          method: 'POST',
          path: kpath(RES.deployments),
          params: [FM],
          body: webDeployment({ name: APP, replicas: 3, selector: { app: APP }, podLabels: { app: APP }, podSpec: { terminationGracePeriodSeconds: 1 } }),
        }),
      ),
    );
  const setProbe = (bad: boolean) =>
    action('readiness', () =>
      send(
        kubeSpec({
          label: bad ? t('readinessProbe を壊す (tcpSocket 81)', 'Break readinessProbe (tcpSocket 81)') : t('readinessProbe を戻す (/health)', 'Restore readinessProbe (/health)'),
          method: 'PATCH',
          path: kpath(RES.deployments, APP),
          contentType: CT.jsonPatch,
          params: [FM],
          body: [{ op: 'replace', path: '/spec/template/spec/containers/0/readinessProbe', value: bad ? { tcpSocket: { port: 81 }, periodSeconds: 2 } : { httpGet: { path: '/health', port: 'http' }, periodSeconds: 2 } }],
        }),
      ),
    );
  const cleanup = () =>
    action('cleanup', async () => {
      for (const [ref, name] of [
        [RES.pdbs, 'pdb-demo-2'],
        [RES.pdbs, APP],
        [RES.deployments, APP],
      ] as const) {
        await send(kubeSpec({ label: t(`${name} を削除`, `Delete ${name}`), method: 'DELETE', path: kpath(ref, name) }));
      }
    });

  const unready = pods.filter((p) => !podReady(p));

  return (
    <Page
      title={t('PodDisruptionBudget (PDB)', 'PodDisruptionBudget (PDB)')}
      lead={t(
        <>
          <p>
            PodDisruptionBudget は「この Pod たちは、<strong>自発的な退避</strong>で同時にいくつまで減ってよいか」を宣言するオブジェクトです。ノードの保守 (drain) のように、Pod を
            <strong>Eviction API</strong> 経由で追い出すときに API サーバーが確かめます。普通の DELETE やノード障害は止めません。
          </p>
          <p>
            数を数えて status を書くのは kube-controller-manager の disruption-controller です。このページでは minAvailable / maxUnavailable の丸め方、status の読み方、Eviction の 201 と
            429、ちょっと変わったケースを、本物の API で確かめます。drain の中で PDB がどう効くかは <Link to="/nodes/maintenance">ノードの保守</Link> で扱います。
          </p>
        </>,
        <>
          <p>
            A PodDisruptionBudget declares “how many of these Pods may be down at once through <strong>voluntary evictions</strong>”. The API server checks it when a Pod is removed through the
            <strong> Eviction API</strong>, as node maintenance (drain) does. It does not stop a plain DELETE or a node failure.
          </p>
          <p>
            The disruption-controller inside kube-controller-manager counts Pods and writes the status. This page checks, on the real API, how minAvailable / maxUnavailable round, how to read the status,
            Eviction’s 201 vs 429, and a few odd cases. How a PDB behaves during a drain is covered in <Link to="/nodes/maintenance">Node maintenance</Link>.
          </p>
        </>,
      )}
    >
      <Step n={1} title={t(`守られる側: Deployment ${APP} (3 レプリカ)`, `The protected side: Deployment ${APP} (3 replicas)`)} done={!!dep}>
        <p className="text-sm text-slate-600">
          {t(
            `PDB は Pod をラベルで選ぶだけで、Deployment とは直接つながりません。ここでは app=${APP} の Pod を 3 つ作る Deployment を用意します (readinessProbe /health 付き、terminationGracePeriodSeconds 1)。`,
            `A PDB just selects Pods by label; it has no direct link to the Deployment. Here we create a Deployment with 3 Pods labelled app=${APP} (readinessProbe /health, terminationGracePeriodSeconds 1).`,
          )}
        </p>
        {!dep && <Button onClick={() => void createDep()}>{t(`Deployment ${APP} を作成`, `Create Deployment ${APP}`)}</Button>}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === APP} title={t(`app=${APP} の Pod (ライブ)`, `Pods with app=${APP} (live)`)} />
      </Step>

      <Step n={2} title={t('予算を宣言する: minAvailable と maxUnavailable', 'Declare the budget: minAvailable vs maxUnavailable')} done={!!pdb}>
        <p className="text-sm text-slate-600">
          {t(
            '値は整数かパーセントです。パーセントは Pod 数を掛けて切り上げられます。minAvailable 50% は「1.5 → 2 Pod 残す」、maxUnavailable 50% は「1.5 → 2 Pod まで減ってよい」なので、同じ 50% でも残る数が違います (下の値は 3 Pod すべて Ready のときの実測)。',
            'Values are integers or percentages. Percentages are multiplied by the Pod count and rounded up: minAvailable 50% means “1.5 → keep 2”, maxUnavailable 50% means “1.5 → up to 2 may go”, so the same 50% leaves different numbers (values below measured with 3 Ready Pods).',
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          {BUDGETS.map((b) => (
            <Button key={b.id} small variant={b.id === budgetId ? 'primary' : 'secondary'} onClick={() => setBudgetId(b.id)}>
              {b.ok ? '✅' : '❌'} {tr(b.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={budget.ok}>{tr(budget.explain)}</Expectation>
        {pdb && budget.field !== 'both' && (
          <p className="text-xs text-slate-500">
            {t('PDB はもうあるので merge patch で変えます。もう片方のフィールドは null で消します (両方あると 422)。', 'The PDB exists, so this is a merge patch; the other field is set to null to remove it (both → 422).')}
          </p>
        )}
        <HttpExchange
          spec={budgetSpec}
          runId={budgetRun.runId}
          onResponse={(e) => {
            setBudgetSentOk(budget.ok);
            budgetRun.finish(e);
          }}
        />
        {budgetRun.last && <ResultSummary entry={budgetRun.last.entry} expectOk={budgetSentOk} />}
        <PdbCard pdb={pdb} />
        {pdb && (
          <p className="text-xs text-slate-500">
            {t(
              'spec を変えた直後の PATCH の応答では metadata.generation 2 / status.observedGeneration 1 だった。約 2 秒後に disruption-controller が数え直して observedGeneration が追いつく。',
              'Right after a spec change the PATCH response showed metadata.generation 2 / status.observedGeneration 1. About 2 s later the disruption-controller recounted and observedGeneration caught up.',
            )}
          </p>
        )}
      </Step>

      <Section title={t('PDB の構造 (フィールドと、誰が書くか)', 'Anatomy (fields and who writes them)')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-56 py-1 pr-2">{t('フィールド', 'Field')}</th>
                <th className="py-1 pr-2">{t('意味', 'Meaning')}</th>
                <th className="w-48 py-1">{t('書くのは', 'Written by')}</th>
              </tr>
            </thead>
            <tbody>
              {FIELDS.map(([f, meaning, who]) => (
                <tr key={f} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2 font-mono">{f}</td>
                  <td className="py-1 pr-2">{tr(meaning)}</td>
                  <td className="py-1">{tr(who)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-slate-500">
            {t(
              'managedFields を見ると spec は作った人、status は manager "k3s" (subresource status)。k3s は kube-controller-manager を同じプロセスに埋め込んでいるため。',
              'In managedFields, spec belongs to whoever created it and status to manager "k3s" (subresource status), because k3s embeds kube-controller-manager in its own process.',
            )}
          </p>
        </Card>
        <HttpExchange spec={kubeSpec({ label: t(`PDB ${APP} を GET`, `GET PDB ${APP}`), path: kpath(RES.pdbs, APP) })} runId={getRun.runId} onResponse={getRun.finish} disabled={!pdb} />
      </Section>

      <Step n={3} title={t('Pod の数を変えると disruptionsAllowed が変わる', 'Scaling changes disruptionsAllowed')} done={!!dep && (dep.spec?.replicas ?? 3) !== 3}>
        <Expectation ok>
          {t(
            'minAvailable 3 のまま 4 レプリカにすると、約 10 秒後に currentHealthy 4 / desiredHealthy 3 / disruptionsAllowed 1 / expectedPods 4、SufficientPods になる。PDB を書き換えなくても、数えるのは今いる Pod',
            'Keeping minAvailable 3 and scaling to 4: about 10 s later currentHealthy 4 / desiredHealthy 3 / disruptionsAllowed 1 / expectedPods 4, SufficientPods. No PDB edit needed — it counts the Pods that exist now',
          )}
        </Expectation>
        <Field label="replicas">
          <input type="number" min={0} max={6} className={`${inputBase} w-24`} value={scaleTo} onChange={(e) => setScaleTo(Number(e.target.value))} />
        </Field>
        <HttpExchange
          spec={kubeSpec({ label: t(`${APP} を ${scaleTo} にスケール`, `Scale ${APP} to ${scaleTo}`), method: 'PATCH', path: kpath(RES.deployments, APP, 'scale'), contentType: CT.merge, params: [FM], body: { spec: { replicas: scaleTo } } })}
          runId={scaleRun.runId}
          disabled={!dep}
          onResponse={scaleRun.finish}
        />
        {scaleRun.last && <ResultSummary entry={scaleRun.last.entry} expectOk />}
        {scaleRun.last && <ChangeFeed since={scaleRun.last.since} kinds={['PodDisruptionBudget', 'ReplicaSet', 'Pod']} title={t('送ってからの変化', 'Changes since you sent')} />}
      </Step>

      <Step n={4} title={t('Eviction と DELETE', 'Eviction vs DELETE')} done={!!evictRun.last}>
        <p className="text-sm text-slate-600">
          {t(
            'Eviction は Pod のサブリソース pods/<名前>/eviction への POST で、本文は下の Eviction オブジェクトです。API サーバーは PDB を確かめ、余裕があれば Pod を消して disruptionsAllowed を 1 減らし、なければ 429 を返します。DELETE は PDB を一切見ません。',
            'An eviction is a POST to the Pod subresource pods/<name>/eviction with the Eviction object below as body. The API server checks the PDB: with room it deletes the Pod and decrements disruptionsAllowed, otherwise it returns 429. DELETE never looks at the PDB.',
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button small variant={mode === 'evict' ? 'primary' : 'secondary'} onClick={() => setMode('evict')}>
            {evictExpectOk || mode !== 'evict' ? '✅' : '❌'} {t('Eviction (POST)', 'Eviction (POST)')}
          </Button>
          <Button small variant={mode === 'delete' ? 'primary' : 'secondary'} onClick={() => setMode('delete')}>
            ✅ {t('ただの DELETE', 'Plain DELETE')}
          </Button>
        </div>
        <Expectation ok={evictExpectOk}>
          {mode === 'delete'
            ? t('200。PDB が disruptionsAllowed 0 でも消える (minAvailable 3 / 3 Pod で実測)。ReplicaSet がすぐ代わりを作るので、数秒後の status はまた currentHealthy 3', '200. It is deleted even with disruptionsAllowed 0 (measured with minAvailable 3 / 3 Pods). The ReplicaSet replaces it right away, so a few seconds later the status shows currentHealthy 3 again')
            : !pdb
              ? t('PDB が無いので 201 Status Success (何も守られていない)', 'No PDB, so 201 Status Success (nothing protects it)')
              : overlapping
                ? t('500 "This pod has more than one PodDisruptionBudget, which the eviction subresource does not support." (reason は無い)。DELETE なら 200 で消える', '500 "This pod has more than one PodDisruptionBudget, which the eviction subresource does not support." (no reason field). A DELETE still returns 200')
                : allowed > 0
                  ? t(`disruptionsAllowed ${allowed} なので 201 {"status":"Success","code":201}。直後の status は disruptionsAllowed が 1 減る。すぐ続けて送ると (実測: minAvailable 3 / 4 Pod) 429、代わりの Pod が Ready になる約 8 秒後にまた通る`, `disruptionsAllowed ${allowed}, so 201 {"status":"Success","code":201}. Right after, disruptionsAllowed is one lower. Sending again immediately (measured: minAvailable 3 / 4 Pods) gives 429; about 8 s later, once the replacement is Ready, it passes again`)
                  : t(`429 TooManyRequests "Cannot evict pod as it would violate the pod's disruption budget."、details.causes [{reason DisruptionBudget, message "The disruption budget ${APP} needs ${st?.desiredHealthy ?? 3} healthy pods and has ${st?.currentHealthy ?? 3} currently"}]`, `429 TooManyRequests "Cannot evict pod as it would violate the pod's disruption budget.", details.causes [{reason DisruptionBudget, message "The disruption budget ${APP} needs ${st?.desiredHealthy ?? 3} healthy pods and has ${st?.currentHealthy ?? 3} currently"}]`)}
        </Expectation>
        {pods.length > 0 && (
          <Field label={t('対象の Pod', 'Target Pod')}>
            <Select value={victimName} onChange={setVictim} options={pods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${podReady(p) ? 'Ready' : 'not Ready'})` }))} />
          </Field>
        )}
        <HttpExchange
          spec={evictSpec}
          runId={evictRun.runId}
          disabled={!victimName}
          onResponse={(e) => {
            setEvictSentOk(evictExpectOk);
            evictRun.finish(e);
          }}
        />
        {evictRun.last && <ResultSummary entry={evictRun.last.entry} expectOk={evictSentOk} />}
        {evictRun.entries.length > 0 && <SequenceDiagram entries={evictRun.entries} />}
        <p className="text-xs text-slate-500">
          {t(
            '退避専用の Event は出ない。見えるのは kubelet の Killing "Stopping container whoami" と、ReplicaSet が作る代わりの Pod。',
            'No eviction-specific Event appears. You see the kubelet’s Killing "Stopping container …" and the replacement Pod the ReplicaSet creates.',
          )}
        </p>
      </Step>

      <Step n={5} title={t('変わったケース: 空の PDB と、重なる PDB (pdb-demo-2)', 'Odd cases: an empty PDB and overlapping PDBs (pdb-demo-2)')} done={!!pdb2}>
        <div className="flex flex-wrap gap-2">
          {SECOND.map((s) => (
            <Button key={s.id} small variant={s.id === secondId ? 'primary' : 'secondary'} onClick={() => setSecondId(s.id)}>
              {s.ok ? '✅' : '❌'} {tr(s.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={second.ok}>{tr(second.explain)}</Expectation>
        {pdb2 && <Callout kind="warn">{t('pdb-demo-2 はもうあります。作り直すなら下の削除ボタンで消してから。', 'pdb-demo-2 already exists. Delete it below before creating another.')}</Callout>}
        <HttpExchange
          spec={kubeSpec({ label: t('PDB pdb-demo-2 を作成', 'Create PDB pdb-demo-2'), method: 'POST', path: kpath(RES.pdbs), params: [FM], body: { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', metadata: { name: 'pdb-demo-2' }, spec: second.spec } })}
          runId={secondRun.runId}
          onResponse={secondRun.finish}
        />
        {secondRun.last && <ResultSummary entry={secondRun.last.entry} expectOk={second.ok} />}
        {pdb2 && (
          <>
            <PdbCard pdb={pdb2} />
            <Button small variant="danger" onClick={() => void action('pdb-demo-2', () => send(kubeSpec({ label: t('PDB pdb-demo-2 を削除', 'Delete PDB pdb-demo-2'), method: 'DELETE', path: kpath(RES.pdbs, 'pdb-demo-2') })))}>
              {t('PDB pdb-demo-2 を削除', 'Delete PDB pdb-demo-2')}
            </Button>
          </>
        )}
      </Step>

      <Step n={6} title={t('Ready でない Pod: unhealthyPodEvictionPolicy', 'Pods that are not Ready: unhealthyPodEvictionPolicy')} done={broken}>
        <p className="text-sm text-slate-600">
          {t(
            'ロールアウトが失敗して Ready にならない Pod が残ると、それを退避できるかが問題になります。readinessProbe を必ず失敗する tcpSocket :81 に変えると、replicas 3 なら新しい Pod が 1 つ増えたまま止まります (4 Pod = Ready 3 + not Ready 1)。',
            'When a failed rollout leaves a Pod that never becomes Ready, the question is whether it can be evicted. Changing the readinessProbe to tcpSocket :81, which always fails, leaves one extra new Pod stuck with replicas 3 (4 Pods = 3 Ready + 1 not Ready).',
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button small disabled={!dep || broken} onClick={() => void setProbe(true)}>
            {t('① readinessProbe を壊す', '① Break readinessProbe')}
          </Button>
          <Button small variant="secondary" disabled={!pdb} onClick={() => void action('pdb', () => send(pdbPatch(t('minAvailable 3', 'minAvailable 3'), { minAvailable: 3, maxUnavailable: null })))}>
            minAvailable 3
          </Button>
          <Button small variant="secondary" disabled={!pdb} onClick={() => void action('pdb', () => send(pdbPatch(t('minAvailable 4', 'minAvailable 4'), { minAvailable: 4, maxUnavailable: null })))}>
            minAvailable 4
          </Button>
          <Button small variant="secondary" disabled={!pdb} onClick={() => void action('pdb', () => send(pdbPatch('AlwaysAllow', { unhealthyPodEvictionPolicy: 'AlwaysAllow' })))}>
            AlwaysAllow
          </Button>
          <Button small variant="secondary" disabled={!pdb} onClick={() => void action('pdb', () => send(pdbPatch(t('ポリシーを外す', 'Remove policy'), { unhealthyPodEvictionPolicy: null })))}>
            {t('ポリシーを外す', 'Remove policy')}
          </Button>
          <Button small variant="secondary" disabled={!broken} onClick={() => void setProbe(false)}>
            {t('readinessProbe を戻す', 'Restore readinessProbe')}
          </Button>
        </div>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="py-1 pr-2">{t('状態 (4 Pod = Ready 3 + not Ready 1)', 'State (4 Pods = 3 Ready + 1 not Ready)')}</th>
                <th className="py-1 pr-2">{t('Ready でない Pod を退避', 'Evict the not-Ready Pod')}</th>
                <th className="py-1">{t('Ready な Pod を退避', 'Evict a Ready Pod')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1 pr-2">minAvailable 3 · {t('ポリシー無し (IfHealthyBudget)', 'no policy (IfHealthyBudget)')} — currentHealthy 3 / desiredHealthy 3 / allowed 0</td>
                <td className="py-1 pr-2">201 {t('(Ready 数が予算を満たしているので許される)', '(the healthy count meets the budget, so it is allowed)')}</td>
                <td className="py-1">429</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1 pr-2">minAvailable 4 · IfHealthyBudget — currentHealthy 3 / desiredHealthy 4</td>
                <td className="py-1 pr-2 font-mono">429 "The disruption budget pdb-demo needs 4 healthy pods and has 3 currently"</td>
                <td className="py-1">429</td>
              </tr>
              <tr className="align-top">
                <td className="py-1 pr-2">minAvailable 4 · AlwaysAllow</td>
                <td className="py-1 pr-2">201 {t('(Ready でない Pod はいつでも退避できる)', '(not-Ready Pods can always be evicted)')}</td>
                <td className="py-1 font-mono">429 "… needs 4 healthy pods and has 3 currently"</td>
              </tr>
            </tbody>
          </table>
          <p className="mt-2 text-xs text-slate-500">
            {t(
              '退避した not Ready の Pod は ReplicaSet がまた作り直す (それも not Ready)。退避は Step 4 から送る。いま not Ready: ',
              'The ReplicaSet recreates an evicted not-Ready Pod (also not Ready). Send evictions from Step 4. Not Ready now: ',
            )}
            <span className="font-mono">{unready.map((p) => p.metadata.name).join(', ') || '—'}</span>
          </p>
        </Card>
      </Step>

      {msg && <Callout kind="danger">{msg}</Callout>}

      <Section title={t('後片付け', 'Cleanup')}>
        <p className="text-sm text-slate-600">{t(`PDB pdb-demo-2・PDB ${APP}・Deployment ${APP} (とその Pod) を削除します。`, `Deletes PDB pdb-demo-2, PDB ${APP} and Deployment ${APP} (with its Pods).`)}</p>
        <Button variant="danger" onClick={() => void cleanup()}>
          {t('このページのリソースを削除', 'Delete this page’s resources')}
        </Button>
      </Section>

      <Section title={t('エラーと原因 (実測)', 'Errors and causes (measured)')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="py-1 pr-2">{t('応答', 'Response')}</th>
                <th className="w-48 py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-56 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              {ERRORS.map(([e, cause, fix]) => (
                <tr key={e} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2 font-mono break-all">{e}</td>
                  <td className="py-1 pr-2">{tr(cause)}</td>
                  <td className="py-1">{tr(fix)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl では', 'With kubectl')}>
        <ul className="list-disc space-y-1 pl-5 font-mono text-xs">
          <li>kubectl -n demo create pdb {APP} --selector=app={APP} --min-available=3</li>
          <li>kubectl -n demo get pdb {APP} -o yaml</li>
          <li>kubectl drain &lt;node&gt; --ignore-daemonsets --delete-emptydir-data</li>
        </ul>
        <p className="mt-1 text-xs">
          {t('drain は cordon してから各 Pod に Eviction を送る (DELETE ではない) ので PDB が効く。', 'drain cordons and then sends an Eviction per Pod (not a DELETE), which is why the PDB applies.')}
        </p>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          <li>
            <Link to="/nodes/maintenance">{t('ノードの保守 — cordon / drain の中で PDB が退避を止める様子', 'Node maintenance — a PDB holding back a drain')}</Link>
          </li>
          <li>
            <Link to="/workloads/probes">{t('Probe — Ready / not Ready が決まる仕組み', 'Probes — how Ready / not Ready is decided')}</Link>
          </li>
          <li>
            <Link to="/labels/selectors">{t('ラベルセレクタ — PDB が Pod を選ぶ方法', 'Label selectors — how a PDB picks Pods')}</Link>
          </li>
        </ul>
      </Callout>
    </Page>
  );
}

function PdbCard({ pdb }: { pdb: K8sObject | undefined }) {
  if (!pdb) return null;
  const st = pdb.status as PdbStatus | undefined;
  const sp = (pdb.spec ?? {}) as PdbSpecFields;
  return (
    <Card>
      <div className="mb-1 text-sm font-semibold">
        {t(`PDB ${pdb.metadata.name} (ライブ)`, `PDB ${pdb.metadata.name} (live)`)}
      </div>
      <div className="flex flex-wrap gap-2 text-xs">
        {sp.minAvailable !== undefined && <Badge color="indigo">minAvailable {String(sp.minAvailable)}</Badge>}
        {sp.maxUnavailable !== undefined && <Badge color="indigo">maxUnavailable {String(sp.maxUnavailable)}</Badge>}
        {sp.unhealthyPodEvictionPolicy && <Badge color="indigo">{sp.unhealthyPodEvictionPolicy}</Badge>}
        <Badge>expectedPods {st?.expectedPods ?? '—'}</Badge>
        <Badge>currentHealthy {st?.currentHealthy ?? '—'}</Badge>
        <Badge>desiredHealthy {st?.desiredHealthy ?? '—'}</Badge>
        <Badge color={st?.disruptionsAllowed ? 'green' : 'red'}>disruptionsAllowed {st?.disruptionsAllowed ?? '—'}</Badge>
        <Badge>
          generation {pdb.metadata.generation ?? '—'} / observed {st?.observedGeneration ?? '—'}
        </Badge>
        {st?.conditions?.map((c) => (
          <Badge key={c.type} color={c.status === 'True' ? 'green' : 'amber'}>
            {c.type} {c.status} {c.reason}
          </Badge>
        ))}
      </div>
    </Card>
  );
}
