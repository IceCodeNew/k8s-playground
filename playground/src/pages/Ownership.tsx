import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { JsonView } from '../components/JsonView';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Page, Section, Select, Step } from '../components/ui';
import { getObject, listOf, ownerOf, useCluster, type K8sObject } from '../lib/cluster';
import { send, type RequestSpec } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, webDeployment } from '../lib/kube';
import { Link } from '../lib/router';
import { selectorText } from '../lib/selector';
import { useRun } from '../lib/trace';

const FM = [{ key: 'fieldManager', value: 'playground' }];

type Policy = 'Orphan' | 'Foreground' | 'Background';

const CASCADE: Array<{ id: Policy; target: 'Deployment' | 'ReplicaSet'; title: Text; explain: Text }> = [
  {
    id: 'Orphan',
    target: 'Deployment',
    title: { ja: 'Deployment casc を Orphan で消す', en: 'Delete Deployment casc with Orphan' },
    explain: {
      ja: '200。レスポンスの metadata.finalizers は ["orphan"]。そのあと Deployment は消えるが、ReplicaSet と Pod は動き続け、ReplicaSet の ownerReferences が外される (持ち主なし)',
      en: '200. The response has metadata.finalizers ["orphan"]. Then the Deployment goes away, but the ReplicaSet and Pods keep running and the ReplicaSet’s ownerReferences are removed (no owner)',
    },
  },
  {
    id: 'Foreground',
    target: 'ReplicaSet',
    title: { ja: '残った ReplicaSet を Foreground で消す', en: 'Delete the leftover ReplicaSet with Foreground' },
    explain: {
      ja: '200。レスポンスの finalizers は ["foregroundDeletion"]。先に Pod が終了し、そのあと ReplicaSet が消える (約 2 秒)',
      en: '200. The response has finalizers ["foregroundDeletion"]. The Pods terminate first, then the ReplicaSet disappears (~2 s)',
    },
  },
  {
    id: 'Background',
    target: 'ReplicaSet',
    title: { ja: 'ReplicaSet を Background で消す (既定)', en: 'Delete a ReplicaSet with Background (default)' },
    explain: {
      ja: '200 {"kind":"Status","status":"Success"}。ReplicaSet はすぐ消え、ガベージコレクタがあとから Pod を消す。Deployment 配下の ReplicaSet なら deployment-controller が同じ名前で作り直す',
      en: '200 {"kind":"Status","status":"Success"}. The ReplicaSet goes at once and the garbage collector removes the Pods afterwards. If a Deployment owns it, deployment-controller recreates one with the same name',
    },
  },
];

type FinPreset = { id: string; ok: boolean; title: Text; explain: Text; spec: () => RequestSpec };

const FINALIZER: FinPreset[] = [
  {
    id: 'create',
    ok: true,
    title: { ja: 'ConfigMap protected を作る (finalizer 付き)', en: 'Create ConfigMap protected (with a finalizer)' },
    explain: { ja: '201。metadata.finalizers [example.com/keep-me]', en: '201. metadata.finalizers [example.com/keep-me]' },
    spec: () =>
      kubeSpec({
        label: 'Create ConfigMap protected',
        method: 'POST',
        path: kpath(RES.configmaps),
        params: FM,
        body: { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'protected', finalizers: ['example.com/keep-me'] }, data: { note: 'hello' } },
      }),
  },
  {
    id: 'delete',
    ok: true,
    title: { ja: '削除する', en: 'Delete it' },
    explain: {
      ja: '200 で ConfigMap が返る。deletionTimestamp が付き deletionGracePeriodSeconds 0。でも finalizer が残っているので消えず、GET で読める',
      en: '200 with the ConfigMap: deletionTimestamp set, deletionGracePeriodSeconds 0. The finalizer is still there, so it is not removed and GET still reads it',
    },
    spec: () => kubeSpec({ label: 'Delete ConfigMap protected', method: 'DELETE', path: kpath(RES.configmaps, 'protected') }),
  },
  {
    id: 'add',
    ok: false,
    title: { ja: '削除中に finalizer を足す', en: 'Add a finalizer while deleting' },
    explain: {
      ja: '422 "ConfigMap \"protected\" is invalid: metadata.finalizers: Forbidden: no new finalizers can be added if the object is being deleted, found new finalizers []string{\"example.com/another\"}"',
      en: '422 "ConfigMap \"protected\" is invalid: metadata.finalizers: Forbidden: no new finalizers can be added if the object is being deleted, found new finalizers []string{\"example.com/another\"}"',
    },
    spec: () =>
      kubeSpec({ label: 'Add finalizer to protected', method: 'PATCH', path: kpath(RES.configmaps, 'protected'), contentType: CT.merge, params: FM, body: { metadata: { finalizers: ['example.com/keep-me', 'example.com/another'] } } }),
  },
  {
    id: 'edit',
    ok: true,
    title: { ja: '削除中に data を変える', en: 'Edit data while deleting' },
    explain: { ja: '200。削除中でも中身の変更はできる (finalizer を持つコントローラが後片付けの状態を書けるように)', en: '200. Data can still change while deleting (so the controller owning the finalizer can record cleanup progress)' },
    spec: () => kubeSpec({ label: 'Edit data of protected', method: 'PATCH', path: kpath(RES.configmaps, 'protected'), contentType: CT.merge, params: FM, body: { data: { note: 'still editable' } } }),
  },
  {
    id: 'remove',
    ok: true,
    title: { ja: 'finalizer を外す', en: 'Remove the finalizer' },
    explain: { ja: '200。finalizers が空になった瞬間に API サーバーがオブジェクトを消す', en: '200. As soon as finalizers is empty the API server removes the object' },
    spec: () => kubeSpec({ label: 'Remove finalizers of protected', method: 'PATCH', path: kpath(RES.configmaps, 'protected'), contentType: CT.merge, params: FM, body: { metadata: { finalizers: null } } }),
  },
  {
    id: 'get',
    ok: false,
    title: { ja: 'もう一度 GET', en: 'GET it again' },
    explain: { ja: '404 NotFound。もう無い', en: '404 NotFound. It is gone' },
    spec: () => kubeSpec({ label: 'GET ConfigMap protected', path: kpath(RES.configmaps, 'protected') }),
  },
];

/** 4 種類のつながり */
const LINKS: Array<{ kind: string; example: string; writer: Text; reader: Text; when: Text }> = [
  {
    kind: 'ownerReferences',
    example: 'Pod → ReplicaSet → Deployment',
    writer: { ja: '作った / 養子にしたコントローラ (replicaset-controller など)', en: 'The controller that created or adopted it (replicaset-controller …)' },
    reader: { ja: 'ガベージコレクタ (連鎖削除)、コントローラ (自分のものか)', en: 'The garbage collector (cascading delete), controllers (is it mine?)' },
    when: { ja: 'オブジェクトに uid で保存される。持ち主が消えたとき GC が辿る', en: 'Stored on the object by uid. Followed by the GC when the owner goes' },
  },
  {
    kind: 'label selector',
    example: 'Service / ReplicaSet / PDB → Pod',
    writer: { ja: '人 (selector とラベルを書く)', en: 'People (they write the selector and the labels)' },
    reader: { ja: 'endpointslice-controller, replicaset-controller, disruption-controller …', en: 'endpointslice-controller, replicaset-controller, disruption-controller …' },
    when: { ja: '保存されない。各コントローラが watch のたびに評価し直す', en: 'Not stored. Each controller re-evaluates on every watch event' },
  },
  {
    kind: 'name reference',
    example: 'Pod → ConfigMap / Secret / ServiceAccount',
    writer: { ja: '人 (名前を書く)', en: 'People (they write the name)' },
    reader: { ja: 'kubelet など使う側', en: 'The consumer, such as the kubelet' },
    when: { ja: '作成時には確かめない。使う瞬間に引く (無ければ CreateContainerConfigError など)', en: 'Not checked at create time. Looked up when used (missing → CreateContainerConfigError etc.)' },
  },
  {
    kind: 'spec.nodeName',
    example: 'Pod → Node',
    writer: { ja: 'default-scheduler (binding)', en: 'default-scheduler (binding)' },
    reader: { ja: 'そのノードの kubelet (fieldSelector spec.nodeName で watch)', en: 'That node’s kubelet (watches with fieldSelector spec.nodeName)' },
    when: { ja: '一度だけ書かれ、以後変わらない', en: 'Written once, never changes afterwards' },
  },
];

function hasOwner(o: K8sObject): boolean {
  return !!o.metadata.ownerReferences?.length;
}

export function Ownership() {
  const cluster = useCluster();
  const pods = listOf(cluster, 'Pod');
  const webPods = pods.filter((p) => p.metadata.labels?.['pod-template-hash'] && (p.metadata.labels?.app === 'web' || !hasOwner(p)) && !p.metadata.labels?.track);
  const [pick, setPick] = useState('');
  const podName = webPods.some((p) => p.metadata.name === pick) ? pick : (webPods.find((p) => p.metadata.labels?.app === 'web')?.metadata.name ?? '');
  const pod = webPods.find((p) => p.metadata.name === podName);
  const rsName = ownerOf(pod ?? { kind: 'Pod', metadata: { name: '' } })?.name;
  const rs = rsName ? getObject(cluster, 'ReplicaSet', rsName) : undefined;
  const orphans = pods.filter((p) => p.metadata.labels?.['pod-template-hash'] && !hasOwner(p) && p.metadata.labels?.app !== 'casc');
  const [adoptPick, setAdoptPick] = useState('');
  const adoptName = orphans.some((p) => p.metadata.name === adoptPick) ? adoptPick : (orphans[0]?.metadata.name ?? '');

  const orphan = useRun();
  const adopt = useRun();
  const casc = useRun();
  const [policy, setPolicy] = useState<Policy>('Orphan');
  const cascPreset = CASCADE.find((c) => c.id === policy) ?? CASCADE[0];
  const cascDeploy = getObject(cluster, 'Deployment', 'casc');
  const cascRs = listOf(cluster, 'ReplicaSet').filter((r) => r.metadata.labels?.app === 'casc');
  const cascPods = pods.filter((p) => p.metadata.labels?.app === 'casc');
  const [cascRsPick, setCascRsPick] = useState('');
  const cascRsName = cascRs.some((r) => r.metadata.name === cascRsPick) ? cascRsPick : (cascRs[0]?.metadata.name ?? '');
  const fin = useRun();
  const [finId, setFinId] = useState('create');
  const finPreset = FINALIZER.find((f) => f.id === finId) ?? FINALIZER[0];
  const [finOk, setFinOk] = useState(true);
  const protectedCm = getObject(cluster, 'ConfigMap', 'protected');
  const [busy, setBusy] = useState(false);

  const cascTarget = cascPreset.target === 'Deployment' ? 'casc' : cascRsName;
  const cascSpec = kubeSpec({
    label: t(`${cascPreset.target} ${cascTarget} を削除 (${policy})`, `Delete ${cascPreset.target} ${cascTarget} (${policy})`),
    method: 'DELETE',
    path: cascPreset.target === 'Deployment' ? kpath(RES.deployments, 'casc') : kpath(RES.replicasets, cascTarget || '(none)'),
    body: { kind: 'DeleteOptions', apiVersion: 'v1', propagationPolicy: policy },
  });

  const cleanupCasc = async () => {
    setBusy(true);
    try {
      let last = null;
      if (cascDeploy) last = await send(kubeSpec({ label: 'Delete Deployment casc', method: 'DELETE', path: kpath(RES.deployments, 'casc') }), casc.runId);
      for (const r of cascRs) last = await send(kubeSpec({ label: `Delete ReplicaSet ${r.metadata.name}`, method: 'DELETE', path: kpath(RES.replicasets, r.metadata.name) }), casc.runId);
      for (const p of cascPods) last = await send(kubeSpec({ label: `Delete Pod ${p.metadata.name}`, method: 'DELETE', path: kpath(RES.pods, p.metadata.name) }), casc.runId);
      if (last) casc.finish(last);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title={t('所有と養子縁組', 'Ownership and adoption')}
      lead={t(
        <>
          <p>
            ReplicaSet が「自分の Pod」を数えるのはラベルセレクタです。ownerReferences はその結果を Pod に書き留めたメモで、ガベージコレクタが連鎖削除に使います。ラベルを外せば手放し (孤児)、戻せば引き取ります (養子縁組)。
          </p>
          <p>このページでは Pod のラベルを書き換えて ReplicaSet の反応を見たあと、削除の伝播 (Orphan / Foreground / Background) と finalizer を試します。</p>
        </>,
        <>
          <p>
            A ReplicaSet counts “its” Pods with a label selector. ownerReferences is a note of that result written onto the Pod, which the garbage collector uses for cascading deletes. Remove the label and it lets go (orphan); put it back and it takes the Pod back (adoption).
          </p>
          <p>Here you rewrite a Pod’s labels and watch the ReplicaSet react, then try deletion propagation (Orphan / Foreground / Background) and finalizers.</p>
        </>,
      )}
    >
      <RequireWeb why={t('ReplicaSet の持ち物として Deployment web の Pod が要ります。', 'You need Deployment web’s Pods for a ReplicaSet to own.')} />

      <Step n={1} title={t('Pod の持ち主とラベルを見る', 'Look at a Pod’s owner and labels')} done={!!pod}>
        {webPods.length > 0 ? (
          <Field label="Pod">
            <Select value={podName} onChange={setPick} options={webPods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name}${hasOwner(p) ? '' : ` (${t('持ち主なし', 'no owner')})`}` }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('web の Pod がまだありません。', 'No web Pods yet.')}</Callout>
        )}
        {pod && (
          <div className="grid gap-3 md:grid-cols-2">
            <Card>
              <h3 className="mb-1 text-sm font-semibold">metadata.ownerReferences</h3>
              {hasOwner(pod) ? <JsonView value={pod.metadata.ownerReferences} /> : <p className="text-xs text-rose-700">{t('なし (孤児)', 'none (orphan)')}</p>}
              <h3 className="mt-2 mb-1 text-sm font-semibold">metadata.labels</h3>
              <div className="flex flex-wrap gap-1">
                {Object.entries(pod.metadata.labels ?? {}).map(([k, v]) => (
                  <Badge key={k} color={k === 'pod-template-hash' ? 'indigo' : 'slate'}>
                    {k}={v}
                  </Badge>
                ))}
              </div>
            </Card>
            <Card>
              <h3 className="mb-1 text-sm font-semibold">ReplicaSet {rsName ?? '—'}</h3>
              {rs ? (
                <>
                  <p className="text-xs">
                    spec.selector: <code>{selectorText(rs.spec?.selector)}</code>
                  </p>
                  <p className="text-xs">
                    replicas {rs.spec?.replicas ?? 0} / ready {rs.status?.readyReplicas ?? 0}
                  </p>
                  <p className="mt-1 text-xs text-slate-600">
                    {t(
                      'RS 名 = <Deployment 名>-<pod-template-hash>。selector に pod-template-hash が入っているので、テンプレートの違う ReplicaSet どうしが同じ Pod を取り合わない。',
                      'RS name = <Deployment name>-<pod-template-hash>. The selector includes pod-template-hash, so ReplicaSets with different templates never fight over the same Pod.',
                    )}
                  </p>
                </>
              ) : (
                <p className="text-xs text-slate-500">{t('持ち主がいない', 'No owner')}</p>
              )}
            </Card>
          </div>
        )}
      </Step>

      <Step n={2} title={t('孤児にする: ラベル app を外す', 'Orphan it: remove the app label')} done={orphans.length > 0}>
        <Expectation ok>
          {t(
            '200。返ってくる Pod にはまだ ownerReferences がある。でも 3 秒以内に replicaset-controller が ownerReferences を外し (Pod は動き続ける。version と pod-template-hash は残る)、足りなくなった分を新しく作る (SuccessfulCreate)。EndpointSlice からも外れる',
            '200. The returned Pod still has ownerReferences. Within 3 s replicaset-controller removes them (the Pod keeps running; version and pod-template-hash stay) and creates a replacement (SuccessfulCreate). The EndpointSlice drops it too',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${podName} の app を外す`, `Remove app from Pod ${podName}`), method: 'PATCH', path: kpath(RES.pods, podName || '(none)'), contentType: CT.merge, params: FM, body: { metadata: { labels: { app: null } } } })}
          runId={orphan.runId}
          disabled={!pod || pod.metadata.labels?.app !== 'web'}
          sendLabel="PATCH"
          onResponse={orphan.finish}
        />
        {orphan.last && <ResultSummary entry={orphan.last.entry} expectOk />}
        <ClusterBoard filter={(p) => !!p.metadata.labels?.['pod-template-hash'] && p.metadata.labels?.app !== 'casc'} highlight={(p) => !hasOwner(p)} title={t('web の Pod (ハイライト = 持ち主なし)', 'web Pods (highlight = no owner)')} />
        {orphan.last && <ChangeFeed since={orphan.last.since} kinds={['Pod', 'ReplicaSet', 'EndpointSlice', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        {orphan.entries.length > 0 && <SequenceDiagram entries={orphan.entries} />}
      </Step>

      <Step n={3} title={t('養子にする: app=web を戻す', 'Adopt it: put app=web back')} done={!!adopt.last}>
        <Expectation ok>
          {t(
            '200。replicaset-controller は持ち主のいない合う Pod を見つけて ownerReferences を付け直す。すると 4 つになるので、いちばん新しい Pod を消す (SuccessfulDelete "Deleted pod: …")',
            '200. replicaset-controller finds a matching Pod without an owner and sets ownerReferences again. Now there are 4, so it deletes the newest Pod (SuccessfulDelete "Deleted pod: …")',
          )}
        </Expectation>
        {orphans.length > 0 ? (
          <Field label={t('持ち主のいない Pod', 'Pod without an owner')}>
            <Select value={adoptName} onChange={setAdoptPick} options={orphans.map((p) => ({ value: p.metadata.name, label: p.metadata.name }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('孤児の Pod がありません。先に Step 2 を。', 'No orphan Pod. Do Step 2 first.')}</Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${adoptName} に app=web`, `Set app=web on Pod ${adoptName}`), method: 'PATCH', path: kpath(RES.pods, adoptName || '(none)'), contentType: CT.merge, params: FM, body: { metadata: { labels: { app: 'web' } } } })}
          runId={adopt.runId}
          disabled={!adoptName}
          sendLabel="PATCH"
          onResponse={adopt.finish}
        />
        {adopt.last && <ResultSummary entry={adopt.last.entry} expectOk />}
        {adopt.last && <ChangeFeed since={adopt.last.since} kinds={['Pod', 'ReplicaSet', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        {adopt.entries.length > 0 && <SequenceDiagram entries={adopt.entries} />}
        <p className="text-xs text-slate-600">
          {t(
            'ReplicaSet は「どの Pod を作ったか」を覚えていません。毎回セレクタで数え直すので、手で作った Pod でもラベルが合えば数に入ります。',
            'A ReplicaSet does not remember which Pods it created. It recounts with its selector every time, so even a hand-made Pod counts if its labels match.',
          )}
        </p>
      </Step>

      <Step n={4} title={t('連鎖削除: propagationPolicy', 'Cascading delete: propagationPolicy')} done={!!casc.last}>
        <div className="flex flex-wrap items-center gap-2">
          <HttpExchange
            spec={kubeSpec({ label: t('使い捨ての Deployment casc を作成', 'Create throwaway Deployment casc'), method: 'POST', path: kpath(RES.deployments), params: FM, body: webDeployment({ name: 'casc', replicas: 2, selector: { app: 'casc' } }) })}
            runId={casc.runId}
            disabled={!!cascDeploy}
            sendLabel={t('casc を作る (POST)', 'Create casc (POST)')}
            onResponse={casc.finish}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          {CASCADE.map((c) => (
            <Button key={c.id} small variant={c.id === policy ? 'primary' : 'secondary'} onClick={() => setPolicy(c.id)}>
              ✅ {tr(c.title)}
            </Button>
          ))}
        </div>
        <Expectation ok>{tr(cascPreset.explain)}</Expectation>
        {cascPreset.target === 'ReplicaSet' && cascRs.length > 0 && (
          <Field label="ReplicaSet">
            <Select value={cascRsName} onChange={setCascRsPick} options={cascRs.map((r) => ({ value: r.metadata.name, label: `${r.metadata.name}${hasOwner(r) ? '' : ` (${t('持ち主なし', 'no owner')})`}` }))} />
          </Field>
        )}
        <HttpExchange spec={cascSpec} runId={casc.runId} disabled={cascPreset.target === 'Deployment' ? !cascDeploy : !cascRsName} sendLabel={t('削除 (DELETE)', 'Delete (DELETE)')} onResponse={casc.finish} />
        {casc.last && <ResultSummary entry={casc.last.entry} expectOk />}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge color={cascDeploy ? 'indigo' : 'slate'}>Deployment casc: {cascDeploy ? t('あり', 'exists') : t('なし', 'none')}</Badge>
          {cascRs.map((r) => (
            <Badge key={r.metadata.name} color={hasOwner(r) ? 'indigo' : 'amber'}>
              RS {r.metadata.name} {hasOwner(r) ? '' : `(${t('持ち主なし', 'no owner')})`}
            </Badge>
          ))}
          <Badge>Pods app=casc: {cascPods.length}</Badge>
          {(cascDeploy || cascRs.length > 0 || cascPods.length > 0) && (
            <Button small variant="danger" disabled={busy} onClick={() => void cleanupCasc()}>
              {t('casc の残りを全部消す', 'Delete all casc leftovers')}
            </Button>
          )}
        </div>
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'casc'} highlight={(p) => !hasOwner(p)} showEmptyNodes={false} title={t('app=casc の Pod (ハイライト = 持ち主なし)', 'Pods with app=casc (highlight = no owner)')} />
        {casc.last && <ChangeFeed since={casc.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        {casc.entries.length > 0 && <SequenceDiagram entries={casc.entries} />}
      </Step>

      <Step n={5} title={t('finalizer: 消えるのを待たせる', 'Finalizers: making deletion wait')} done={!!fin.last && !protectedCm}>
        <div className="flex flex-wrap gap-2">
          {FINALIZER.map((f) => (
            <Button key={f.id} small variant={f.id === finId ? 'primary' : 'secondary'} onClick={() => setFinId(f.id)}>
              {f.ok ? '✅' : '❌'} {tr(f.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={finPreset.ok}>{tr(finPreset.explain)}</Expectation>
        <HttpExchange
          spec={finPreset.spec()}
          runId={fin.runId}
          onResponse={(e) => {
            setFinOk(finPreset.ok);
            fin.finish(e);
          }}
        />
        {fin.last && <ResultSummary entry={fin.last.entry} expectOk={finOk} />}
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge color={protectedCm ? (protectedCm.metadata.deletionTimestamp ? 'amber' : 'green') : 'slate'}>
            ConfigMap protected: {protectedCm ? (protectedCm.metadata.deletionTimestamp ? t('削除中', 'being deleted') : t('あり', 'exists')) : t('なし', 'none')}
          </Badge>
          {protectedCm?.metadata.finalizers?.map((f) => <Badge key={f}>{f}</Badge>)}
        </div>
        <p className="text-xs text-slate-600">
          {t(
            'Foreground 削除の foregroundDeletion、Orphan の orphan も同じ finalizer のしくみです。finalizer を外すのは、その名前を担当するコントローラの仕事です (ここでは自分が担当)。',
            'foregroundDeletion (Foreground) and orphan (Orphan) are the same finalizer mechanism. Removing a finalizer is the job of the controller responsible for that name (here, you).',
          )}
        </p>
      </Step>

      <Section title={t('4 種類のつながり', 'The four kinds of links')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-32 py-1 pr-2">{t('つながり', 'Link')}</th>
                <th className="w-44 py-1 pr-2">{t('例', 'Example')}</th>
                <th className="py-1 pr-2">{t('誰が書く', 'Who writes')}</th>
                <th className="py-1 pr-2">{t('誰が読む', 'Who reads')}</th>
                <th className="py-1">{t('いつ解決される', 'When resolved')}</th>
              </tr>
            </thead>
            <tbody>
              {LINKS.map((l) => (
                <tr key={l.kind} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-2 font-mono">{l.kind}</td>
                  <td className="py-1.5 pr-2 font-mono">{l.example}</td>
                  <td className="py-1.5 pr-2">{tr(l.writer)}</td>
                  <td className="py-1.5 pr-2">{tr(l.reader)}</td>
                  <td className="py-1.5">{tr(l.when)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-xs">
            <Link to="/labels/map">{t('関係マップで、いまのクラスタのつながりを見る', 'See the current cluster’s links on the relation map')}</Link>
          </p>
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
                <td className="py-1.5 pr-2 font-mono break-all">422 metadata.finalizers: Forbidden: no new finalizers can be added if the object is being deleted</td>
                <td className="py-1.5 pr-2">{t('削除中 (deletionTimestamp あり) のオブジェクトに finalizer を足した', 'Added a finalizer to an object being deleted (deletionTimestamp set)')}</td>
                <td className="py-1.5">{t('finalizer は作成時か削除前に付ける', 'Add finalizers at creation or before deletion')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">404 configmaps &quot;protected&quot; not found</td>
                <td className="py-1.5 pr-2">{t('finalizer が空になり本当に消えた', 'Finalizers emptied, so it was really removed')}</td>
                <td className="py-1.5">{t('予想どおり', 'Expected')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono break-all">409 AlreadyExists</td>
                <td className="py-1.5 pr-2">{t('casc / protected がまだ残っている', 'casc / protected still exists')}</td>
                <td className="py-1.5">{t('後片付けのボタンで消す', 'Remove it with the clean-up button')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'Do the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo get pod &lt;pod&gt; -o jsonpath=&apos;{'{.metadata.ownerReferences}'}&apos;</code>
          </li>
          <li>
            <code>kubectl -n demo label pod &lt;pod&gt; app-</code> / <code>app=web</code> — {t('孤児にする / 戻す', 'orphan / adopt')}
          </li>
          <li>
            <code>kubectl -n demo delete deploy casc --cascade=orphan</code> (<code>foreground</code> / <code>background</code>)
          </li>
          <li>
            <code>kubectl -n demo patch cm protected --type=merge -p &apos;{'{"metadata":{"finalizers":null}}'}&apos;</code>
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/labels/selectors">{t('ラベルセレクタで絞り込む', 'Querying with label selectors')}</Link>
          </li>
          <li>
            <Link to="/labels/services">{t('Service と EndpointSlice', 'Services and EndpointSlices')}</Link>
          </li>
          <li>
            <Link to="/basics/control-loop">{t('宣言と制御ループ', 'Desired state and control loops')}</Link>
          </li>
          <li>
            <Link to="/extend/controller">{t('自作コントローラ', 'A home-made controller')}</Link> — {t('Website を消すと GC が子を消す', 'Deleting a Website lets the GC remove its children')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
