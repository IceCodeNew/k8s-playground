import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { JsonView } from '../components/JsonView';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, FieldList, Note, Page, PresetPicker, Related, Section, Select, Step } from '../components/ui';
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
    title: { ja: 'Deployment casc を Orphan で消す', en: 'Delete Deployment casc with Orphan', 'zh-CN': '使用 Orphan 删除 Deployment casc' },
    explain: {
      ja: '200。レスポンスの metadata.finalizers は ["orphan"]。そのあと Deployment は消えるが、ReplicaSet と Pod は動き続け、ReplicaSet の ownerReferences が外される (持ち主なし)',
      en: '200. The response has metadata.finalizers ["orphan"]. Then the Deployment goes away, but the ReplicaSet and Pods keep running and the ReplicaSet’s ownerReferences are removed (no owner)',
      'zh-CN': '200。响应的 metadata.finalizers 为 ["orphan"]。随后 Deployment 消失，ReplicaSet 和 Pod 继续运行，ReplicaSet 的 ownerReferences 被移除，因此没有所有者。',
    },
  },
  {
    id: 'Foreground',
    target: 'ReplicaSet',
    title: { ja: '残った ReplicaSet を Foreground で消す', en: 'Delete the leftover ReplicaSet with Foreground', 'zh-CN': '使用 Foreground 删除遗留的 ReplicaSet' },
    explain: {
      ja: '200。レスポンスの finalizers は ["foregroundDeletion"]。先に Pod が終了し、そのあと ReplicaSet が消える (約 2 秒)',
      en: '200. The response has finalizers ["foregroundDeletion"]. The Pods terminate first, then the ReplicaSet disappears (~2 s)',
      'zh-CN': '200。响应的 finalizers 为 ["foregroundDeletion"]。Pod 先终止，随后 ReplicaSet 消失，约需 2 秒。',
    },
  },
  {
    id: 'Background',
    target: 'ReplicaSet',
    title: { ja: 'ReplicaSet を Background で消す (既定)', en: 'Delete a ReplicaSet with Background (default)', 'zh-CN': '使用 Background（默认）删除 ReplicaSet' },
    explain: {
      ja: '200。`{"kind":"Status","status":"Success"}`。ReplicaSet はすぐ消え、ガベージコレクタがあとから Pod を消す。Deployment 配下の ReplicaSet なら deployment-controller が同じ名前で作り直す',
      en: '200. `{"kind":"Status","status":"Success"}`. The ReplicaSet goes at once and the garbage collector removes the Pods afterwards. If a Deployment owns it, deployment-controller recreates one with the same name',
      'zh-CN': '200。`{"kind":"Status","status":"Success"}`。ReplicaSet 立即消失，垃圾收集器随后删除 Pod。如果该 ReplicaSet 归某个 Deployment 所有，deployment-controller 会重建一个同名的 ReplicaSet。',
    },
  },
];
const CASCADE_PICKER = CASCADE.map((c) => ({ id: c.id, ok: true, title: c.title }));

type FinPreset = { id: string; ok: boolean; title: Text; explain: Text; spec: () => RequestSpec };

const FINALIZER: FinPreset[] = [
  {
    id: 'create',
    ok: true,
    title: { ja: 'ConfigMap protected を作る (finalizer 付き)', en: 'Create ConfigMap protected (with a finalizer)', 'zh-CN': '创建带 Finalizer 的 ConfigMap protected' },
    explain: { ja: '201。metadata.finalizers [example.com/keep-me]', en: '201. metadata.finalizers [example.com/keep-me]', 'zh-CN': '201。metadata.finalizers 为 [example.com/keep-me]。' },
    spec: () =>
      kubeSpec({
        label: t('Create ConfigMap protected', 'Create ConfigMap protected', '创建 ConfigMap protected'),
        method: 'POST',
        path: kpath(RES.configmaps),
        params: FM,
        body: { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'protected', finalizers: ['example.com/keep-me'] }, data: { note: 'hello' } },
      }),
  },
  {
    id: 'delete',
    ok: true,
    title: { ja: '削除する', en: 'Delete it', 'zh-CN': '删除此对象' },
    explain: {
      ja: '200 で ConfigMap が返る。deletionTimestamp が付き deletionGracePeriodSeconds 0。でも finalizer が残っているので消えず、GET で読める',
      en: '200 with the ConfigMap: deletionTimestamp set, deletionGracePeriodSeconds 0. The finalizer is still there, so it is not removed and GET still reads it',
      'zh-CN': '返回 200 和 ConfigMap，deletionTimestamp 已设置，deletionGracePeriodSeconds 为 0。Finalizer 仍然存在，因此对象尚未移除，仍可用 GET 读取。',
    },
    spec: () => kubeSpec({ label: t('Delete ConfigMap protected', 'Delete ConfigMap protected', '删除 ConfigMap protected'), method: 'DELETE', path: kpath(RES.configmaps, 'protected') }),
  },
  {
    id: 'add',
    ok: false,
    title: { ja: '削除中に finalizer を足す', en: 'Add a finalizer while deleting', 'zh-CN': '删除期间添加 Finalizer' },
    explain: {
      ja: '422 "ConfigMap \\"protected\\" is invalid: metadata.finalizers: Forbidden: no new finalizers can be added if the object is being deleted, found new finalizers []string{\\"example.com/another\\"}"',
      en: '422 "ConfigMap \\"protected\\" is invalid: metadata.finalizers: Forbidden: no new finalizers can be added if the object is being deleted, found new finalizers []string{\\"example.com/another\\"}"',
      'zh-CN': '422 "ConfigMap \\"protected\\" is invalid: metadata.finalizers: Forbidden: no new finalizers can be added if the object is being deleted, found new finalizers []string{\\"example.com/another\\"}"',
    },
    spec: () =>
      kubeSpec({ label: t('Add finalizer to protected', 'Add finalizer to protected', '为 protected 添加 Finalizer'), method: 'PATCH', path: kpath(RES.configmaps, 'protected'), contentType: CT.merge, params: FM, body: { metadata: { finalizers: ['example.com/keep-me', 'example.com/another'] } } }),
  },
  {
    id: 'edit',
    ok: true,
    title: { ja: '削除中に data を変える', en: 'Edit data while deleting', 'zh-CN': '删除期间编辑 data' },
    explain: { ja: '200。削除中でも中身の変更はできる (finalizer を持つコントローラが後片付けの状態を書けるように)', en: '200. Data can still change while deleting (so the controller owning the finalizer can record cleanup progress)', 'zh-CN': '200。删除期间仍可更改 data，因此负责 Finalizer 的控制器可以记录清理进度。' },
    spec: () => kubeSpec({ label: t('Edit data of protected', 'Edit data of protected', '编辑 protected 的 data'), method: 'PATCH', path: kpath(RES.configmaps, 'protected'), contentType: CT.merge, params: FM, body: { data: { note: 'still editable' } } }),
  },
  {
    id: 'remove',
    ok: true,
    title: { ja: 'finalizer を外す', en: 'Remove the finalizer', 'zh-CN': '移除 Finalizer' },
    explain: { ja: '200。finalizers が空になった瞬間に API サーバーがオブジェクトを消す', en: '200. As soon as finalizers is empty the API server removes the object', 'zh-CN': '200。finalizers 为空后，API 服务器立即移除对象。' },
    spec: () => kubeSpec({ label: t('Remove finalizers of protected', 'Remove finalizers of protected', '移除 protected 的 Finalizer'), method: 'PATCH', path: kpath(RES.configmaps, 'protected'), contentType: CT.merge, params: FM, body: { metadata: { finalizers: null } } }),
  },
  {
    id: 'get',
    ok: false,
    title: { ja: 'もう一度 GET', en: 'GET it again', 'zh-CN': '再次用 GET 读取' },
    explain: { ja: '404 NotFound。もう無い', en: '404 NotFound. It is gone', 'zh-CN': '404 NotFound。对象已移除。' },
    spec: () => kubeSpec({ label: 'GET ConfigMap protected', path: kpath(RES.configmaps, 'protected') }),
  },
];

/** 4 種類のつながり */
const LINKS: Array<{ kind: Text; example: string; writer: Text; reader: Text; when: Text }> = [
  {
    kind: { ja: 'ownerReferences', en: 'ownerReferences', 'zh-CN': '所有者引用（ownerReferences）' },
    example: 'Pod → ReplicaSet → Deployment',
    writer: { ja: '作った / 養子にしたコントローラ (replicaset-controller など)', en: 'The controller that created or adopted it (replicaset-controller …)', 'zh-CN': '创建或收养该对象的控制器，如 replicaset-controller' },
    reader: { ja: 'ガベージコレクタ (連鎖削除)、コントローラ (自分のものか)', en: 'The garbage collector (cascading delete), controllers (is it mine?)', 'zh-CN': '垃圾收集器用它执行级联删除，控制器用它判断对象是否归自己所有' },
    when: { ja: 'オブジェクトに uid で保存される。持ち主が消えたとき GC が辿る', en: 'Stored on the object by uid. Followed by the GC when the owner goes', 'zh-CN': '对象中按 uid 保存所有者引用。所有者消失时，垃圾收集器沿引用查找依赖对象。' },
  },
  {
    kind: { ja: 'label selector', en: 'label selector', 'zh-CN': '标签选择器' },
    example: 'Service / ReplicaSet / PDB → Pod',
    writer: { ja: '人 (selector とラベルを書く)', en: 'People (they write the selector and the labels)', 'zh-CN': '用户编写选择器并设置标签' },
    reader: { ja: 'endpointslice-controller, replicaset-controller, disruption-controller …', en: 'endpointslice-controller, replicaset-controller, disruption-controller …', 'zh-CN': 'endpointslice-controller、replicaset-controller、disruption-controller 等' },
    when: { ja: '保存されない。各コントローラが watch のたびに評価し直す', en: 'Not stored. Each controller re-evaluates on every watch event', 'zh-CN': '不保存匹配结果。每收到一个监视事件，控制器都会重新计算。' },
  },
  {
    kind: { ja: 'name reference', en: 'name reference', 'zh-CN': '名称引用' },
    example: 'Pod → ConfigMap / Secret / ServiceAccount',
    writer: { ja: '人 (名前を書く)', en: 'People (they write the name)', 'zh-CN': '用户填写名称' },
    reader: { ja: 'kubelet など使う側', en: 'The consumer, such as the kubelet', 'zh-CN': '使用方，例如 kubelet' },
    when: { ja: '作成時には確かめない。使う瞬間に引く (無ければ CreateContainerConfigError など)', en: 'Not checked at create time. Looked up when used (missing → CreateContainerConfigError etc.)', 'zh-CN': '创建时不检查，使用时查找。找不到对象时会出现 CreateContainerConfigError 等错误。' },
  },
  {
    kind: { ja: 'spec.nodeName', en: 'spec.nodeName', 'zh-CN': 'spec.nodeName' },
    example: 'Pod → Node',
    writer: { ja: 'default-scheduler (binding)', en: 'default-scheduler (binding)', 'zh-CN': 'default-scheduler（绑定）' },
    reader: { ja: 'そのノードの kubelet (fieldSelector spec.nodeName で watch)', en: 'That node’s kubelet (watches with fieldSelector spec.nodeName)', 'zh-CN': '该节点的 kubelet（使用 fieldSelector spec.nodeName 监视）' },
    when: { ja: '一度だけ書かれ、以後変わらない', en: 'Written once, never changes afterwards', 'zh-CN': '只写入一次，此后不再更改' },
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
    label: t(`${cascPreset.target} ${cascTarget} を削除 (${policy})`, `Delete ${cascPreset.target} ${cascTarget} (${policy})`, `删除 ${cascPreset.target} ${cascTarget}（${policy}）`),
    method: 'DELETE',
    path: cascPreset.target === 'Deployment' ? kpath(RES.deployments, 'casc') : kpath(RES.replicasets, cascTarget || '(none)'),
    body: { kind: 'DeleteOptions', apiVersion: 'v1', propagationPolicy: policy },
  });

  const cleanupCasc = async () => {
    setBusy(true);
    try {
      let last = null;
      if (cascDeploy) last = await send(kubeSpec({ label: t('Delete Deployment casc', 'Delete Deployment casc', '删除 Deployment casc'), method: 'DELETE', path: kpath(RES.deployments, 'casc') }), casc.runId);
      for (const r of cascRs) last = await send(kubeSpec({ label: t(`Delete ReplicaSet ${r.metadata.name}`, `Delete ReplicaSet ${r.metadata.name}`, `删除 ReplicaSet ${r.metadata.name}`), method: 'DELETE', path: kpath(RES.replicasets, r.metadata.name) }), casc.runId);
      for (const p of cascPods) last = await send(kubeSpec({ label: t(`Delete Pod ${p.metadata.name}`, `Delete Pod ${p.metadata.name}`, `删除 Pod ${p.metadata.name}`), method: 'DELETE', path: kpath(RES.pods, p.metadata.name) }), casc.runId);
      if (last) casc.finish(last);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title={t('所有と養子縁組', 'Ownership and adoption', '属主关系与收养')}
      lead={t(
        <>
          <p>
            ReplicaSet が「自分の Pod」を数えるのはラベルセレクタです。ownerReferences はその結果を Pod に書き留めたメモで、ガベージコレクタが連鎖削除に使います。ラベルを外せば手放し (孤児)、戻せば引き取ります (養子縁組)。
          </p>
          <p>このページでは次を試します。</p>
          <ul>
            <li>Pod のラベルを書き換えて ReplicaSet の反応を見る</li>
            <li>削除の伝播 (Orphan / Foreground / Background)</li>
            <li>finalizer</li>
          </ul>
        </>,
        <>
          <p>
            A ReplicaSet counts “its” Pods with a label selector. ownerReferences is a note of that result written onto the Pod, which the garbage collector uses for cascading deletes. Remove the label and it lets go (orphan); put it back and it takes the Pod back (adoption).
          </p>
          <p>Here you try:</p>
          <ul>
            <li>rewriting a Pod’s labels and watching the ReplicaSet react</li>
            <li>deletion propagation (Orphan / Foreground / Background)</li>
            <li>finalizers</li>
          </ul>
        </>,
        <>
          <p>
            ReplicaSet 用标签选择器统计自己管理的 Pod，并把所有者引用写入 Pod 的 ownerReferences。垃圾收集器根据这些引用执行级联删除。移除匹配标签后，ReplicaSet 会释放该 Pod，使它成为孤立对象。恢复标签后，ReplicaSet 会收养它。
          </p>
          <p>按顺序完成以下实验。</p>
          <ul>
            <li>修改 Pod 的标签，观察 ReplicaSet 如何响应</li>
            <li>比较删除传播策略（Orphan、Foreground、Background）</li>
            <li>观察 Finalizer 如何延迟删除</li>
          </ul>
        </>,
      )}
    >
      <RequireWeb why={t('ReplicaSet の持ち物として Deployment web の Pod が要ります。', 'You need Deployment web’s Pods for a ReplicaSet to own.', 'Deployment web 必须先创建 Pod，ReplicaSet 才有对象可管理。')} />

      <Step n={1} title={t('Pod の持ち主とラベルを見る', 'Look at a Pod’s owner and labels', '查看 Pod 的所有者与标签')} done={!!pod}>
        {webPods.length > 0 ? (
          <Field label="Pod">
            <Select value={podName} onChange={setPick} options={webPods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name}${hasOwner(p) ? '' : ` (${t('持ち主なし', 'no owner', '无所有者')})`}` }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('web の Pod がまだありません。', 'No web Pods yet.', '尚无 web 的 Pod。')}</Callout>
        )}
        {pod && (
          <div className="grid gap-3 md:grid-cols-2">
            <Card>
              <h3 className="mb-1 text-sm font-semibold">metadata.ownerReferences</h3>
              {hasOwner(pod) ? <JsonView value={pod.metadata.ownerReferences} /> : <p className="text-xs text-rose-700">{t('なし (孤児)', 'none (orphan)', '无（孤立对象）')}</p>}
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
                    {t('replicas ', 'replicas ', '副本数 ')}{rs.spec?.replicas ?? 0}{t(' / ready ', ' / ready ', '，就绪 ')}{rs.status?.readyReplicas ?? 0}
                  </p>
                  <p className="mt-1 text-xs text-slate-600">
                    {t(
                      'RS 名 = <Deployment 名>-<pod-template-hash>。selector に pod-template-hash が入っているので、テンプレートの違う ReplicaSet どうしが同じ Pod を取り合わない。',
                      'RS name = <Deployment name>-<pod-template-hash>. The selector includes pod-template-hash, so ReplicaSets with different templates never fight over the same Pod.',
                      'ReplicaSet 名称为 <Deployment name>-<pod-template-hash>。选择器包含 pod-template-hash，因此模板不同的 ReplicaSet 不会争夺同一个 Pod。',
                    )}
                  </p>
                </>
              ) : (
                <p className="text-xs text-slate-500">{t('持ち主がいない', 'No owner', '无所有者')}</p>
              )}
            </Card>
          </div>
        )}
      </Step>

      <Step n={2} title={t('孤児にする: ラベル app を外す', 'Orphan it: remove the app label', '移除 app 标签，使 Pod 成为孤立对象')} done={orphans.length > 0}>
        <Expectation ok>
          {t(
            '200。返ってくる Pod にはまだ ownerReferences がある。でも 3 秒以内に replicaset-controller が ownerReferences を外し (Pod は動き続ける。version と pod-template-hash は残る)、足りなくなった分を新しく作る (SuccessfulCreate)。EndpointSlice からも外れる',
            '200. The returned Pod still has ownerReferences. Within 3 s replicaset-controller removes them (the Pod keeps running; version and pod-template-hash stay) and creates a replacement (SuccessfulCreate). The EndpointSlice drops it too',
            '200。返回的 Pod 仍有 ownerReferences。3 秒内，replicaset-controller 会移除这些引用，并创建一个替代 Pod（SuccessfulCreate）。原 Pod 继续运行，version 和 pod-template-hash 标签保留，但它会从 EndpointSlice 中移除。',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${podName} の app を外す`, `Remove app from Pod ${podName}`, `移除 Pod ${podName} 的 app 标签`), method: 'PATCH', path: kpath(RES.pods, podName || '(none)'), contentType: CT.merge, params: FM, body: { metadata: { labels: { app: null } } } })}
          runId={orphan.runId}
          disabled={!pod || pod.metadata.labels?.app !== 'web'}
          sendLabel="PATCH"
          onResponse={orphan.finish}
        />
        {orphan.last && <ResultSummary entry={orphan.last.entry} expectOk />}
        <ClusterBoard filter={(p) => !!p.metadata.labels?.['pod-template-hash'] && p.metadata.labels?.app !== 'casc'} highlight={(p) => !hasOwner(p)} title={t('web の Pod (ハイライト = 持ち主なし)', 'web Pods (highlight = no owner)', 'web 的 Pod（高亮项无所有者）')} />
        {orphan.last && <ChangeFeed since={orphan.last.since} kinds={['Pod', 'ReplicaSet', 'EndpointSlice', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送后通过监视看到的变更')} />}
        {orphan.entries.length > 0 && <SequenceDiagram entries={orphan.entries} />}
      </Step>

      <Step n={3} title={t('養子にする: app=web を戻す', 'Adopt it: put app=web back', '恢复 app=web，让 ReplicaSet 收养 Pod')} done={!!adopt.last}>
        <Expectation ok>
          {t(
            '200。replicaset-controller は持ち主のいない合う Pod を見つけて ownerReferences を付け直す。すると 4 つになるので、いちばん新しい Pod を消す (SuccessfulDelete "Deleted pod: …")',
            '200. replicaset-controller finds a matching Pod without an owner and sets ownerReferences again. Now there are 4, so it deletes the newest Pod (SuccessfulDelete "Deleted pod: …")',
            '200。replicaset-controller 找到匹配且无所有者的 Pod，重新设置 ownerReferences。此时共有 4 个 Pod，所以控制器会删除最新的一个（SuccessfulDelete "Deleted pod: …"）。',
          )}
        </Expectation>
        {orphans.length > 0 ? (
          <Field label={t('持ち主のいない Pod', 'Pod without an owner', '无所有者的 Pod')}>
            <Select value={adoptName} onChange={setAdoptPick} options={orphans.map((p) => ({ value: p.metadata.name, label: p.metadata.name }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('孤児の Pod がありません。先に Step 2 を。', 'No orphan Pod. Do Step 2 first.', '没有孤儿 Pod。请先完成第 2 步。')}</Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`Pod ${adoptName} に app=web`, `Set app=web on Pod ${adoptName}`, `为 Pod ${adoptName} 设置 app=web`), method: 'PATCH', path: kpath(RES.pods, adoptName || '(none)'), contentType: CT.merge, params: FM, body: { metadata: { labels: { app: 'web' } } } })}
          runId={adopt.runId}
          disabled={!adoptName}
          sendLabel="PATCH"
          onResponse={adopt.finish}
        />
        {adopt.last && <ResultSummary entry={adopt.last.entry} expectOk />}
        {adopt.last && <ChangeFeed since={adopt.last.since} kinds={['Pod', 'ReplicaSet', 'Event']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送后通过监视看到的变更')} />}
        {adopt.entries.length > 0 && <SequenceDiagram entries={adopt.entries} />}
        <Note>
          {t(
            'ReplicaSet は「どの Pod を作ったか」を覚えていません。毎回セレクタで数え直すので、手で作った Pod でもラベルが合えば数に入ります。',
            'A ReplicaSet does not remember which Pods it created. It recounts with its selector every time, so even a hand-made Pod counts if its labels match.',
            'ReplicaSet 每次都用选择器重新计数。即使是手动创建的 Pod，只要标签匹配，也会计入。',
          )}
        </Note>
      </Step>

      <Step n={4} title={t('連鎖削除: propagationPolicy', 'Cascading delete: propagationPolicy', '级联删除：propagationPolicy')} done={!!casc.last}>
        <div className="flex flex-wrap items-center gap-2">
          <HttpExchange
            spec={kubeSpec({ label: t('使い捨ての Deployment casc を作成', 'Create throwaway Deployment casc', '创建临时 Deployment casc'), method: 'POST', path: kpath(RES.deployments), params: FM, body: webDeployment({ name: 'casc', replicas: 2, selector: { app: 'casc' } }) })}
            runId={casc.runId}
            disabled={!!cascDeploy}
            sendLabel={t('casc を作る (POST)', 'Create casc (POST)', '创建 casc（POST）')}
            onResponse={casc.finish}
          />
        </div>
        <PresetPicker presets={CASCADE_PICKER} value={policy} onChange={(id) => setPolicy(id as Policy)} />
        <Expectation ok>{tr(cascPreset.explain)}</Expectation>
        {cascPreset.target === 'ReplicaSet' && cascRs.length > 0 && (
          <Field label="ReplicaSet">
            <Select value={cascRsName} onChange={setCascRsPick} options={cascRs.map((r) => ({ value: r.metadata.name, label: `${r.metadata.name}${hasOwner(r) ? '' : ` (${t('持ち主なし', 'no owner', '无所有者')})`}` }))} />
          </Field>
        )}
        <HttpExchange spec={cascSpec} runId={casc.runId} disabled={cascPreset.target === 'Deployment' ? !cascDeploy : !cascRsName} sendLabel={t('削除 (DELETE)', 'Delete (DELETE)', '删除（DELETE）')} onResponse={casc.finish} />
        {casc.last && <ResultSummary entry={casc.last.entry} expectOk />}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge color={cascDeploy ? 'indigo' : 'slate'}>Deployment casc: {cascDeploy ? t('あり', 'exists', '存在') : t('なし', 'none', '无')}</Badge>
          {cascRs.map((r) => (
            <Badge key={r.metadata.name} color={hasOwner(r) ? 'indigo' : 'amber'}>
              {t('RS', 'RS', 'ReplicaSet')} {r.metadata.name} {hasOwner(r) ? '' : `(${t('持ち主なし', 'no owner', '无所有者')})`}
            </Badge>
          ))}
          <Badge>{t('Pods app=casc: ', 'Pods app=casc: ', 'app=casc 的 Pod：')}{cascPods.length}</Badge>
          {(cascDeploy || cascRs.length > 0 || cascPods.length > 0) && (
            <Button small variant="danger" disabled={busy} onClick={() => void cleanupCasc()}>
              {t('casc の残りを全部消す', 'Delete all casc leftovers', '删除 casc 的所有遗留对象')}
            </Button>
          )}
        </div>
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'casc'} highlight={(p) => !hasOwner(p)} showEmptyNodes={false} title={t('app=casc の Pod (ハイライト = 持ち主なし)', 'Pods with app=casc (highlight = no owner)', 'app=casc 的 Pod（高亮项无所有者）')} />
        {casc.last && <ChangeFeed since={casc.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '发送后通过监视看到的变更')} />}
        {casc.entries.length > 0 && <SequenceDiagram entries={casc.entries} />}
      </Step>

      <Step n={5} title={t('finalizer: 消えるのを待たせる', 'Finalizers: making deletion wait', 'Finalizer 如何延迟删除')} done={!!fin.last && !protectedCm}>
        <PresetPicker presets={FINALIZER} value={finId} onChange={setFinId} />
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
            ConfigMap protected: {protectedCm ? (protectedCm.metadata.deletionTimestamp ? t('削除中', 'being deleted', '删除中') : t('あり', 'exists', '存在')) : t('なし', 'none', '无')}
          </Badge>
          {protectedCm?.metadata.finalizers?.map((f) => <Badge key={f}>{f}</Badge>)}
        </div>
        <Note>
          {t(
            'Foreground 削除の foregroundDeletion、Orphan の orphan も同じ finalizer のしくみです。finalizer を外すのは、その名前を担当するコントローラの仕事です (ここでは自分が担当)。',
            'foregroundDeletion (Foreground) and orphan (Orphan) are the same finalizer mechanism. Removing a finalizer is the job of the controller responsible for that name (here, you).',
            'foregroundDeletion（Foreground）和 orphan（Orphan）使用相同的 Finalizer 机制。相应的控制器负责移除 Finalizer。在此实验中，请手动移除。',
          )}
        </Note>
      </Step>

      <Section title={t('4 種類のつながり', 'The four kinds of links', '四种对象关系')}>
        <Card>
          <FieldList
            rows={LINKS.map((l) => ({
              term: tr(l.kind),
              desc: (
                <>
                  <code>{l.example}</code>
                  <div className="mt-0.5">
                    {t('いつ解決される', 'When resolved', '何时解析')}: {tr(l.when)}
                  </div>
                </>
              ),
              meta: (
                <>
                  {t('誰が書く', 'Who writes', '谁写入')}: {tr(l.writer)}
                  <br />
                  {t('誰が読む', 'Who reads', '谁读取')}: {tr(l.reader)}
                </>
              ),
            }))}
          />
        </Card>
        <Note>
          <Link to="/labels/map">{t('関係マップで、いまのクラスタのつながりを見る', 'See the current cluster’s links on the relation map', '在关系图中查看当前集群的对象关系')}</Link>
        </Note>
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
                <td className="py-1.5 pr-2 font-mono break-all">422 metadata.finalizers: Forbidden: no new finalizers can be added if the object is being deleted</td>
                <td className="py-1.5 pr-2">{t('削除中 (deletionTimestamp あり) のオブジェクトに finalizer を足した', 'Added a finalizer to an object being deleted (deletionTimestamp set)', '试图为删除中的对象添加 Finalizer（deletionTimestamp 已设置）')}</td>
                <td className="py-1.5">{t('finalizer は作成時か削除前に付ける', 'Add finalizers at creation or before deletion', '在创建时或删除前添加 Finalizer')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">404 configmaps &quot;protected&quot; not found</td>
                <td className="py-1.5 pr-2">{t('finalizer が空になり本当に消えた', 'Finalizers emptied, so it was really removed', 'Finalizer 已清空，对象已移除')}</td>
                <td className="py-1.5">{t('予想どおり', 'Expected', '符合预期')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono break-all">409 AlreadyExists</td>
                <td className="py-1.5 pr-2">{t('casc / protected がまだ残っている', 'casc / protected still exists', 'casc 或 protected 仍然存在')}</td>
                <td className="py-1.5">{t('後片付けのボタンで消す', 'Remove it with the clean-up button', '使用清理按钮删除对象')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'Do the same with kubectl', '用 kubectl 执行相同操作')}>
        <ul>
          <li>
            <code>kubectl -n demo get pod &lt;pod&gt; -o jsonpath=&apos;{'{.metadata.ownerReferences}'}&apos;</code>
          </li>
          <li>
            <code>kubectl -n demo label pod &lt;pod&gt; app-</code> / <code>app=web</code> — {t('孤児にする / 戻す', 'orphan / adopt', '释放和收养')}
          </li>
          <li>
            <code>kubectl -n demo delete deploy casc --cascade=orphan</code> (<code>foreground</code> / <code>background</code>)
          </li>
          <li>
            <code>kubectl -n demo patch cm protected --type=merge -p &apos;{'{"metadata":{"finalizers":null}}'}&apos;</code>
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/labels/selectors', label: t('ラベルセレクタで絞り込む', 'Querying with label selectors', '用标签选择器查询') },
          { to: '/labels/services', label: t('Service と EndpointSlice', 'Services and EndpointSlices', 'Service 与 EndpointSlice') },
          { to: '/basics/control-loop', label: t('宣言と制御ループ', 'Desired state and control loops', '期望状态与控制回路') },
          { to: '/extend/controller', label: t('自作コントローラ', 'A home-made controller', '编写控制器'), why: t('Website を消すと GC が子を消す', 'Deleting a Website lets the GC remove its children', '删除 Website 后，垃圾收集器会移除它的依赖对象') },
        ]}
      />
    </Page>
  );
}
