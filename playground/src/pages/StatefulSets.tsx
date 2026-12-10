import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, Page, Section, Select, Step, inputBase } from '../components/ui';
import { KIND_INFO } from '../lib/catalog';
import { getObject, listOf, ownerOf, podReady, podStatusText, useCluster, type ClusterState, type K8sObject } from '../lib/cluster';
import { send } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { authRows, CT, kpath, kubeSpec, podProxyUrl, RES, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun } from '../lib/trace';

/** 起動のたびに /data/history に 1 行足し、そのディレクトリを httpd で配る。PVC が引き継がれれば行が増えていく */
const DB_CMD = 'echo "$(date -u +%T) start $(hostname)" >> /data/history; exec httpd -f -p 8080 -h /data';
const PVC_RE = /^data-db-\d+$/;

type StsOpts = { policy?: 'Parallel'; retention?: boolean; readinessPath?: string; selectorApp?: string };

function dbStatefulSet(o: StsOpts = {}): Manifest {
  return {
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: { name: 'db' },
    spec: {
      serviceName: 'db',
      replicas: 3,
      selector: { matchLabels: { app: o.selectorApp ?? 'db' } },
      ...(o.policy ? { podManagementPolicy: o.policy } : {}),
      ...(o.retention ? { persistentVolumeClaimRetentionPolicy: { whenScaled: 'Delete', whenDeleted: 'Delete' } } : {}),
      template: {
        metadata: { labels: { app: 'db' } },
        spec: {
          terminationGracePeriodSeconds: 1,
          containers: [
            {
              name: 'db',
              image: 'busybox:1.37',
              command: ['sh', '-c', DB_CMD],
              ports: [{ name: 'http', containerPort: 8080 }],
              readinessProbe: { httpGet: { path: o.readinessPath ?? '/history', port: 8080 }, periodSeconds: 2 },
              volumeMounts: [{ name: 'data', mountPath: '/data' }],
            },
          ],
        },
      },
      volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '16Mi' } } } }],
    },
  };
}

const DB_SERVICE: Manifest = {
  apiVersion: 'v1',
  kind: 'Service',
  metadata: { name: 'db', labels: { app: 'db' } },
  spec: { clusterIP: 'None', selector: { app: 'db' }, ports: [{ name: 'http', port: 8080, targetPort: 8080 }] },
};

function clientPod(script: string): Manifest {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: 'db-client' },
    spec: { terminationGracePeriodSeconds: 1, restartPolicy: 'Never', containers: [{ name: 'client', image: 'busybox:1.37', command: ['sh', '-c', script] }] },
  };
}

type CreatePreset = { id: string; ok: boolean; title: Text; explain: Text; opts: StsOpts };
const CREATE_PRESETS: CreatePreset[] = [
  {
    id: 'ordered',
    ok: true,
    title: { ja: 'db を作る (3 レプリカ・既定)', en: 'Create db (3 replicas, defaults)' },
    explain: {
      ja: '201。既定値が入る: podManagementPolicy OrderedReady、updateStrategy RollingUpdate (partition 0, maxUnavailable 1)、persistentVolumeClaimRetentionPolicy whenDeleted/whenScaled Retain。db-0 が Ready になった同じ秒に db-1 が作られ、db-2 も同様。実測では 1 つ約 4 秒 (大半は PV の用意待ち)、3 つで約 12 秒',
      en: '201. Defaults are filled in: podManagementPolicy OrderedReady, updateStrategy RollingUpdate (partition 0, maxUnavailable 1), persistentVolumeClaimRetentionPolicy whenDeleted/whenScaled Retain. db-1 is created in the same second db-0 turns Ready, likewise db-2. Measured: about 4 s each (mostly waiting for the PV), about 12 s for all three',
    },
    opts: {},
  },
  {
    id: 'parallel',
    ok: true,
    title: { ja: 'Parallel で作る', en: 'Create with Parallel' },
    explain: {
      ja: '201。podManagementPolicy: Parallel では Ready を待たない。実測では db-0・db-1・db-2 の Create Claim / Create Pod が同じ秒に出て、3 つとも同時に Pending → 約 5 秒後に Ready。この例は retention Delete 付きで、一時的な FailedUpdate "could not update claim data-db-2 for delete policy ownerRefs: Operation cannot be fulfilled on persistentvolumeclaims …" が出たが、再試行で PVC に ownerReferences が付いた',
      en: '201. With podManagementPolicy: Parallel nothing waits for Ready. Measured: Create Claim / Create Pod for db-0, db-1 and db-2 in the same second, all three Pending together, Ready about 5 s later. This preset also sets retention Delete; we saw a transient FailedUpdate "could not update claim data-db-2 for delete policy ownerRefs: Operation cannot be fulfilled on persistentvolumeclaims …", and the retry still put the ownerReferences on the PVCs',
    },
    opts: { policy: 'Parallel', retention: true },
  },
  {
    id: 'retention',
    ok: true,
    title: { ja: 'PVC を自動で消す設定で作る', en: 'Create with PVC auto-delete' },
    explain: {
      ja: '201。persistentVolumeClaimRetentionPolicy whenScaled/whenDeleted: Delete。PVC に StatefulSet db への ownerReferences が付き、Step 5 で減らすと PVC も消え、Step 7 で StatefulSet を消すと残りの PVC も消える (PV は Released → provisioner が削除)',
      en: '201. persistentVolumeClaimRetentionPolicy whenScaled/whenDeleted: Delete. The PVCs get ownerReferences to StatefulSet db; scaling down in Step 5 removes their PVCs, and deleting the StatefulSet in Step 7 removes the rest (PV goes Released → the provisioner deletes it)',
    },
    opts: { retention: true },
  },
  {
    id: 'stuck',
    ok: false,
    title: { ja: 'Ready にならない Pod (readiness /nope)', en: 'A Pod that never gets Ready (readiness /nope)' },
    explain: {
      ja: '201 だが db-0 が 0/1 Running のまま (kubelet Unhealthy "Readiness probe failed: HTTP probe failed with statuscode: 404")。OrderedReady なので db-1 はいつまでも作られない。status は replicas 1 / availableReplicas 0',
      en: '201, but db-0 stays 0/1 Running (kubelet Unhealthy "Readiness probe failed: HTTP probe failed with statuscode: 404"). With OrderedReady, db-1 is never created. status shows replicas 1 / availableReplicas 0',
    },
    opts: { readinessPath: '/nope', retention: true },
  },
  {
    id: 'mismatch',
    ok: false,
    title: { ja: 'selector がテンプレートに合わない', en: 'Selector does not match the template' },
    explain: {
      ja: '422 Invalid "spec.template.metadata.labels: Invalid value: {"app":"db"}: `selector` does not match template `labels`"。Deployment と同じ検証',
      en: '422 Invalid "spec.template.metadata.labels: Invalid value: {"app":"db"}: `selector` does not match template `labels`". Same validation as a Deployment',
    },
    opts: { selectorApp: 'dbx' },
  },
];

type DnsPreset = { id: string; ok: boolean; title: Text; explain: Text; script: string };
const DNS_PRESETS: DnsPreset[] = [
  {
    id: 'ok',
    ok: true,
    title: { ja: 'db と db-0.db を引く', en: 'Look up db and db-0.db' },
    explain: {
      ja: 'ログに: db.demo.svc.cluster.local は Pod の IP が Pod の数だけ (ClusterIP はない)、db-0.db.demo.svc.cluster.local は db-0 の IP 1 つ。wget http://db-0.db:8080/history は db-0 の history を返す (短い名前は search リストで補われる)',
      en: 'In the log: db.demo.svc.cluster.local returns one Pod IP per Pod (no ClusterIP); db-0.db.demo.svc.cluster.local returns db-0’s IP only. wget http://db-0.db:8080/history prints db-0’s history (the short name is completed by the search list)',
    },
    script: 'nslookup db.demo.svc.cluster.local; nslookup db-0.db.demo.svc.cluster.local; wget -q -T 3 -O- http://db-0.db:8080/history',
  },
  {
    id: 'missing',
    ok: false,
    title: { ja: 'いない番号 db-5 を引く', en: 'Look up a missing ordinal db-5' },
    explain: {
      ja: 'ログに "** server can\'t find db-5.db.demo.svc.cluster.local: NXDOMAIN" (2 回) と "wget: bad address \'db-5.db:8080\'"。名前があるのは今いる Pod の分だけ',
      en: 'The log shows "** server can\'t find db-5.db.demo.svc.cluster.local: NXDOMAIN" (twice) and "wget: bad address \'db-5.db:8080\'". Only existing Pods have names',
    },
    script: 'nslookup db-5.db.demo.svc.cluster.local; wget -T 3 -O- http://db-5.db:8080/history',
  },
];

type UpdatePreset = { id: string; ok: boolean; title: Text; explain: Text; contentType: string; body: (version: string) => unknown };
const UPDATE_PRESETS: UpdatePreset[] = [
  {
    id: 'partition',
    ok: true,
    title: { ja: 'テンプレート変更 + partition 2', en: 'Template change + partition 2' },
    explain: {
      ja: '200。新しい ControllerRevision ができ、番号が partition 以上の db-2 だけが消されて新しい版で作り直される。db-0・db-1 は古い版のまま。status は currentReplicas 2 / updatedReplicas 1、currentRevision と updateRevision が別の名前',
      en: '200. A new ControllerRevision appears; only db-2 (ordinal ≥ partition) is deleted and recreated from the new version. db-0 and db-1 stay on the old one. status: currentReplicas 2 / updatedReplicas 1, currentRevision and updateRevision differ',
    },
    contentType: CT.strategic,
    body: (version) => ({ spec: { updateStrategy: { rollingUpdate: { partition: 2 } }, template: { spec: { containers: [{ name: 'db', env: [{ name: 'VERSION', value: version }] }] } } } }),
  },
  {
    id: 'all',
    ok: true,
    title: { ja: 'partition 0 (残りも更新)', en: 'partition 0 (update the rest)' },
    explain: {
      ja: '200。db-1 → db-0 の順に 1 つずつ入れ替わる。次の Pod を消すのは前の Pod が Ready になってから。実測では約 6 秒で終わり、currentRevision = updateRevision になる',
      en: '200. db-1 then db-0 are replaced one at a time; the next Pod is deleted only after the previous one is Ready. Measured: done in about 6 s, currentRevision = updateRevision',
    },
    contentType: CT.merge,
    body: () => ({ spec: { updateStrategy: { rollingUpdate: { partition: 0 } } } }),
  },
  {
    id: 'fix',
    ok: true,
    title: { ja: '/nope を直す (止まった db の修理)', en: 'Fix /nope (repair a stuck db)' },
    explain: {
      ja: '200 で updateRevision は変わるが、Ready でない db-0 は入れ替わらない (実測 20 秒以上そのまま)。Step 4 で db-0 を手で消すと新しい版で作り直され、続いて db-1 が作られる',
      en: '200 and updateRevision changes, but the unready db-0 is not replaced (unchanged for 20 s+ in our run). Delete db-0 by hand in Step 4: it comes back from the new version, then db-1 is created',
    },
    contentType: CT.jsonPatch,
    body: () => [{ op: 'replace', path: '/spec/template/spec/containers/0/readinessProbe/httpGet/path', value: '/history' }],
  },
  {
    id: 'vct',
    ok: false,
    title: { ja: 'volumeClaimTemplates を 32Mi に', en: 'volumeClaimTemplates to 32Mi' },
    explain: {
      ja: '422 Invalid "spec.volumeClaimTemplates: Invalid value: [{"name":"data","Spec":{…"Requests":{"storage":"32Mi"}…}]: field is immutable"。PVC の雛形は作成後に変えられない',
      en: '422 Invalid "spec.volumeClaimTemplates: Invalid value: [{"name":"data","Spec":{…"Requests":{"storage":"32Mi"}…}]: field is immutable". The PVC template cannot change after creation',
    },
    contentType: CT.merge,
    body: () => ({ spec: { volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '32Mi' } } } }] } }),
  },
  {
    id: 'service',
    ok: false,
    title: { ja: 'serviceName を変える', en: 'Change serviceName' },
    explain: {
      ja: '422 Invalid "StatefulSet.apps "db" is invalid: spec.serviceName: Invalid value: "other": field is immutable"',
      en: '422 Invalid "StatefulSet.apps "db" is invalid: spec.serviceName: Invalid value: "other": field is immutable"',
    },
    contentType: CT.merge,
    body: () => ({ spec: { serviceName: 'other' } }),
  },
  {
    id: 'policy',
    ok: false,
    title: { ja: 'podManagementPolicy を変える', en: 'Change podManagementPolicy' },
    explain: {
      ja: '422 Invalid "StatefulSet.apps "db" is invalid: spec.podManagementPolicy: Invalid value: "Parallel": field is immutable"',
      en: '422 Invalid "StatefulSet.apps "db" is invalid: spec.podManagementPolicy: Invalid value: "Parallel": field is immutable"',
    },
    contentType: CT.merge,
    body: () => ({ spec: { podManagementPolicy: 'Parallel' } }),
  },
];

const ANATOMY: Array<{ field: string; what: Text; who: Text }> = [
  { field: 'spec.serviceName', what: { ja: 'Pod ごとの DNS 名に使う headless Service。Pod の spec.subdomain になる (変更不可)', en: 'The headless Service used for per-Pod DNS names; becomes the Pod’s spec.subdomain (immutable)' }, who: { ja: 'あなた', en: 'you' } },
  { field: 'spec.replicas', what: { ja: 'Pod の数。番号は 0 から replicas-1', en: 'Number of Pods; ordinals 0 … replicas-1' }, who: { ja: 'あなた (scale)', en: 'you (scale)' } },
  { field: 'spec.selector', what: { ja: '自分の Pod を数えるラベル。テンプレートのラベルに合うこと (変更不可)', en: 'Labels that count its Pods; must match the template labels (immutable)' }, who: { ja: 'あなた', en: 'you' } },
  { field: 'spec.template', what: { ja: 'Pod の雛形。変えると新しい ControllerRevision ができ、ローリングアップデートになる', en: 'The Pod template. Changing it creates a new ControllerRevision and a rolling update' }, who: { ja: 'あなた', en: 'you' } },
  { field: 'spec.volumeClaimTemplates', what: { ja: 'PVC の雛形。番号ごとに <名前>-<StatefulSet>-<番号> の PVC ができる (変更不可)', en: 'PVC templates; one PVC <name>-<statefulset>-<ordinal> per ordinal (immutable)' }, who: { ja: 'あなた', en: 'you' } },
  { field: 'spec.podManagementPolicy', what: { ja: 'OrderedReady (既定: 順番に、前が Ready になってから) / Parallel (変更不可)', en: 'OrderedReady (default: in order, after the previous is Ready) / Parallel (immutable)' }, who: { ja: 'あなた / 既定値', en: 'you / default' } },
  { field: 'spec.updateStrategy', what: { ja: 'RollingUpdate (partition 0, maxUnavailable 1 が既定)。partition 以上の番号だけ更新する', en: 'RollingUpdate (defaults partition 0, maxUnavailable 1); only ordinals ≥ partition are updated' }, who: { ja: 'あなた / 既定値', en: 'you / default' } },
  { field: 'spec.persistentVolumeClaimRetentionPolicy', what: { ja: 'whenScaled / whenDeleted: Retain (既定、PVC を残す) / Delete', en: 'whenScaled / whenDeleted: Retain (default, keep PVCs) / Delete' }, who: { ja: 'あなた / 既定値', en: 'you / default' } },
  { field: 'status.currentRevision / updateRevision', what: { ja: '今の版と目標の版 (ControllerRevision の名前)。更新が終わると同じになる', en: 'Current and target version (ControllerRevision names); equal when the update is done' }, who: { ja: 'statefulset-controller', en: 'statefulset-controller' } },
  { field: 'status.readyReplicas / currentReplicas / updatedReplicas', what: { ja: 'Ready の数 / 今の版の数 / 目標の版の数', en: 'Ready count / Pods on the current version / on the target version' }, who: { ja: 'statefulset-controller', en: 'statefulset-controller' } },
];

function pvNode(pv: K8sObject | undefined): string {
  const aff = pv?.spec?.nodeAffinity as { required?: { nodeSelectorTerms?: Array<{ matchExpressions?: Array<{ key: string; values?: string[] }> }> } } | undefined;
  return aff?.required?.nodeSelectorTerms?.[0]?.matchExpressions?.find((m) => m.key === 'kubernetes.io/hostname')?.values?.join(',') ?? '';
}

/** db の Pod と PVC / PV を 1 つの表に (番号ごとの「身元」がどこに保存されているか) */
function IdentityTable({ cluster }: { cluster: ClusterState }) {
  const pods = listOf(cluster, 'Pod').filter((p) => p.metadata.labels?.app === 'db');
  const pvcs = listOf(cluster, 'PersistentVolumeClaim').filter((c) => PVC_RE.test(c.metadata.name));
  const pvs = listOf(cluster, 'PersistentVolume');
  const ordinals = [...new Set([...pods.map((p) => p.metadata.name.replace(/^db-/, '')), ...pvcs.map((c) => c.metadata.name.replace(/^data-db-/, ''))])].sort((a, b) => Number(a) - Number(b));
  if (ordinals.length === 0) return <p className="text-xs text-slate-500">{t('db の Pod も PVC もまだない。', 'No db Pods or PVCs yet.')}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-slate-200 text-left text-slate-500">
            <th className="py-1 pr-2">Pod</th>
            <th className="py-1 pr-2">STATUS</th>
            <th className="py-1 pr-2">node / IP</th>
            <th className="py-1 pr-2">uid</th>
            <th className="py-1 pr-2">controller-revision-hash</th>
            <th className="py-1 pr-2">PVC</th>
            <th className="py-1 pr-2">selected-node</th>
            <th className="py-1 pr-2">{t('PV の node (nodeAffinity)', 'PV node (nodeAffinity)')}</th>
            <th className="py-1">{t('PVC の持ち主', 'PVC owner')}</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {ordinals.map((n) => {
            const pod = pods.find((p) => p.metadata.name === `db-${n}`);
            const pvc = pvcs.find((c) => c.metadata.name === `data-db-${n}`);
            const pv = pvs.find((v) => v.metadata.name === pvc?.spec?.volumeName);
            return (
              <tr key={n} className="border-b border-slate-100 align-top">
                <td className="py-1 pr-2 font-semibold">{pod ? pod.metadata.name : <span className="text-slate-400">({t('なし', 'none')})</span>}</td>
                <td className="py-1 pr-2">{pod ? <Badge color={podReady(pod) ? 'green' : 'amber'}>{podStatusText(pod)}</Badge> : ''}</td>
                <td className="py-1 pr-2">{pod ? `${pod.spec?.nodeName ?? 'Pending'} / ${pod.status?.podIP ?? '-'}` : ''}</td>
                <td className="py-1 pr-2">{pod?.metadata.uid?.slice(0, 8) ?? ''}</td>
                <td className="py-1 pr-2">{pod?.metadata.labels?.['controller-revision-hash'] ?? ''}</td>
                <td className="py-1 pr-2">{pvc ? `${pvc.metadata.name} (${pvc.status?.phase ?? '?'})` : <span className="text-slate-400">({t('なし', 'none')})</span>}</td>
                <td className="py-1 pr-2">{pvc?.metadata.annotations?.['volume.kubernetes.io/selected-node'] ?? ''}</td>
                <td className="py-1 pr-2">{pv ? `${pvNode(pv)} (${pv.status?.phase ?? '?'})` : ''}</td>
                <td className="py-1">{pvc ? (ownerOf(pvc) ? `StatefulSet/${ownerOf(pvc)?.name}` : t('なし (Retain)', 'none (Retain)')) : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const KINDS = ['StatefulSet', 'Pod', 'PersistentVolumeClaim', 'PersistentVolume', 'ControllerRevision', 'Event'];
const ERRORS: Array<{ err: string; cause: Text; fix: Text }> = [
  { err: '409 AlreadyExists', cause: { ja: '同じ名前の StatefulSet がある', en: 'A StatefulSet with that name exists' }, fix: { ja: '変えるなら PATCH、作り直すなら消してから', en: 'PATCH to change it, or delete it first' } },
  { err: '422 Invalid (`selector` does not match template `labels`)', cause: { ja: 'selector がテンプレートのラベルに合わない', en: 'The selector does not match the template labels' }, fix: { ja: 'テンプレートのラベルがセレクタを含むようにする', en: 'Make the template labels include the selector' } },
  {
    err: '422 Invalid (… field is immutable)',
    cause: { ja: 'volumeClaimTemplates・serviceName・podManagementPolicy・selector は作成後に変えられない', en: 'volumeClaimTemplates, serviceName, podManagementPolicy and selector cannot change after creation' },
    fix: { ja: 'StatefulSet を消して作り直す (Retain なら PVC は残る)。replicas・template・updateStrategy・retention・minReadySeconds は変えられる', en: 'Delete and recreate the StatefulSet (PVCs stay with Retain). replicas, template, updateStrategy, retention and minReadySeconds can change' },
  },
  {
    err: 'Readiness probe failed: HTTP probe failed with statuscode: 404',
    cause: { ja: 'db-0 が Ready にならず、OrderedReady で次の番号が作られない。テンプレートを直しても Ready でない Pod は入れ替わらない', en: 'db-0 never gets Ready, so OrderedReady never creates the next ordinal; fixing the template does not replace the unready Pod' },
    fix: { ja: 'テンプレートを直してから db-0 を手で消す', en: 'Fix the template, then delete db-0 by hand' },
  },
  { err: "NXDOMAIN / wget: bad address 'db-5.db:8080'", cause: { ja: 'その番号の Pod がいない', en: 'No Pod with that ordinal' }, fix: { ja: '今いる Pod の番号を使う (kubectl get pods -l app=db)', en: 'Use an ordinal that exists (kubectl get pods -l app=db)' } },
  {
    err: "FailedScheduling: 1 node(s) didn't match PersistentVolume's node affinity",
    cause: { ja: 'local-path の PV は 1 つのノードのディレクトリ。そのノードに置けない Pod は Pending', en: 'A local-path PV is a directory on one node; a Pod that cannot go there stays Pending' },
    fix: { ja: 'そのノードに置けるようにする (taint・nodeSelector を見直す)', en: 'Let the Pod go to that node (review taints and nodeSelectors)' },
  },
];

export function StatefulSets() {
  const cluster = useCluster();
  const fm = { key: 'fieldManager', value: 'playground', hint: t('managedFields に記録される書き手の名前', 'The writer name recorded in managedFields') };
  const [createId, setCreateId] = useState('ordered');
  const createPreset = CREATE_PRESETS.find((p) => p.id === createId) ?? CREATE_PRESETS[0];
  const [createOk, setCreateOk] = useState(true);
  const create = useRun();
  const anatomy = useRun();
  const [dnsId, setDnsId] = useState('ok');
  const dnsPreset = DNS_PRESETS.find((p) => p.id === dnsId) ?? DNS_PRESETS[0];
  const [dnsOk, setDnsOk] = useState(true);
  const dns = useRun();
  const del = useRun();
  const [victim, setVictim] = useState('db-1');
  const history = useRun();
  const [scaleTo, setScaleTo] = useState(1);
  const scale = useRun();
  const [updateId, setUpdateId] = useState('partition');
  const updatePreset = UPDATE_PRESETS.find((p) => p.id === updateId) ?? UPDATE_PRESETS[0];
  const [updateOk, setUpdateOk] = useState(true);
  const [version, setVersion] = useState('v2');
  const update = useRun();
  const remove = useRun();
  const [busy, setBusy] = useState(false);

  const sts = getObject(cluster, 'StatefulSet', 'db');
  const svc = getObject(cluster, 'Service', 'db');
  const client = getObject(cluster, 'Pod', 'db-client');
  const dbPods = listOf(cluster, 'Pod').filter((p) => p.metadata.labels?.app === 'db');
  const pvcs = listOf(cluster, 'PersistentVolumeClaim').filter((c) => PVC_RE.test(c.metadata.name));
  const victimName = dbPods.some((p) => p.metadata.name === victim) ? victim : (dbPods[0]?.metadata.name ?? '');
  const retention = sts?.spec?.persistentVolumeClaimRetentionPolicy as { whenScaled?: string; whenDeleted?: string } | undefined;
  const stsStatus = sts?.status as { currentRevision?: string; updateRevision?: string; currentReplicas?: number } | undefined;

  const createService = () => send(kubeSpec({ label: t('headless Service db を作成', 'Create headless Service db'), method: 'POST', path: kpath(RES.services), params: [fm], body: DB_SERVICE }));

  const cleanup = async () => {
    setBusy(true);
    try {
      await send(kubeSpec({ label: t('StatefulSet db を削除', 'Delete StatefulSet db'), method: 'DELETE', path: kpath(RES.statefulsets, 'db') }));
      await send(kubeSpec({ label: t('Service db を削除', 'Delete Service db'), method: 'DELETE', path: kpath(RES.services, 'db') }));
      await send(kubeSpec({ label: t('Pod db-client を削除', 'Delete Pod db-client'), method: 'DELETE', path: kpath(RES.pods, 'db-client') }));
      for (const c of pvcs) await send(kubeSpec({ label: t(`PVC ${c.metadata.name} を削除`, `Delete PVC ${c.metadata.name}`), method: 'DELETE', path: kpath(RES.pvcs, c.metadata.name) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title="StatefulSet"
      lead={t(
        <>
          <p>
            StatefulSet は、Pod に <strong>db-0, db-1, db-2 …</strong> という番号付きの名前と、番号ごとの <strong>PersistentVolumeClaim (PVC: ストレージの要求)</strong> を与えるワークロードです。Pod が消えても、同じ番号の
            Pod が同じ名前・同じ PVC で作り直されます。データベースのように「どの Pod が誰か」が大事なアプリに使います。
          </p>
          <p>
            このページでは namespace demo に headless Service <code>db</code>、StatefulSet <code>db</code> (PVC <code>data-db-N</code>)、クライアント Pod <code>db-client</code> を作り、番号順の作成、Pod
            ごとの DNS 名、PVC の引き継ぎ、スケール、ローリングアップデートを本物のクラスタで確かめます。各 Pod は起動のたびに PVC 上のファイル <code>/data/history</code> に 1 行足すので、データが残ったかが目で見えます。
          </p>
        </>,
        <>
          <p>
            A StatefulSet gives its Pods numbered names — <strong>db-0, db-1, db-2 …</strong> — and one <strong>PersistentVolumeClaim (PVC, a request for storage)</strong> per number. When a Pod disappears, the Pod with
            that number comes back with the same name and the same PVC. It is meant for apps such as databases where “which Pod is which” matters.
          </p>
          <p>
            This page creates a headless Service <code>db</code>, a StatefulSet <code>db</code> (PVCs <code>data-db-N</code>) and a client Pod <code>db-client</code> in namespace demo, and checks ordered creation,
            per-Pod DNS names, PVC reuse, scaling and rolling updates on the real cluster. Every Pod appends a line to <code>/data/history</code> on its PVC each time it starts, so you can see whether data survived.
          </p>
        </>,
      )}
    >
      <Section title={t('どこにいるか', 'Where it sits')}>
        <Card>
          <table className="w-full text-xs">
            <tbody>
              {['StatefulSet', 'ControllerRevision', 'PersistentVolumeClaim', 'PersistentVolume'].map((k) => (
                <tr key={k} className="border-b border-slate-100 align-top">
                  <td className="w-44 py-1 pr-2 font-mono font-semibold">{k}</td>
                  <td className="py-1 pr-2">{tr(KIND_INFO[k].what)}</td>
                  <td className="w-72 py-1 text-slate-500">{tr(KIND_INFO[k].actor)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-slate-600">
            {t(
              'つながり: StatefulSet → (statefulset-controller) → PVC data-db-N と Pod db-N → (default-scheduler) Pod をノードへ・PVC に selected-node を書く → (local-path-provisioner) そのノードのディレクトリで PV を作る → (persistentvolume-controller) PVC と PV を結ぶ → kubelet がマウントして起動。ReplicaSet は挟まらない。',
              'Chain: StatefulSet → (statefulset-controller) PVC data-db-N and Pod db-N → (default-scheduler) binds the Pod to a node and writes selected-node on the PVC → (local-path-provisioner) creates a PV as a directory on that node → (persistentvolume-controller) binds PVC and PV → the kubelet mounts it and starts the container. No ReplicaSet in between.',
            )}
          </p>
        </Card>
      </Section>

      <Step n={1} title={t('headless Service と StatefulSet を作る', 'Create the headless Service and the StatefulSet')} done={!!sts}>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Button small variant={svc ? 'secondary' : 'primary'} disabled={!!svc} onClick={() => void createService()}>
            {svc ? t('Service db あり', 'Service db exists') : t('headless Service db を作る', 'Create headless Service db')}
          </Button>
          <span className="text-xs text-slate-500">
            {t(
              'clusterIP: None の Service を "headless" と呼ぶ。仮想 IP を持たず、DNS が Pod の IP を直接返す。serviceName: db で StatefulSet と結ぶ (Pod の DNS 名に必要)',
              'A Service with clusterIP: None is called "headless": no virtual IP, DNS returns the Pod IPs directly. serviceName: db ties it to the StatefulSet (needed for the Pod DNS names)',
            )}
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          {CREATE_PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === createId ? 'primary' : 'secondary'} onClick={() => setCreateId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={createPreset.ok}>{tr(createPreset.explain)}</Expectation>
        {sts && createPreset.id !== 'mismatch' && (
          <Callout kind="info">
            {t(
              'StatefulSet db はもうあります。送ると 409 AlreadyExists "statefulsets.apps "db" already exists"。作り直すなら Step 7 で消してから (PVC が残っていれば、それが再利用される)。',
              'StatefulSet db already exists; sending returns 409 AlreadyExists "statefulsets.apps "db" already exists". Delete it in Step 7 first (leftover PVCs are reused).',
            )}
          </Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`StatefulSet db を作成 (${tr(createPreset.title)})`, `Create StatefulSet db (${tr(createPreset.title)})`), method: 'POST', path: kpath(RES.statefulsets), params: [fm], body: dbStatefulSet(createPreset.opts) })}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={(e) => {
            setCreateOk(createPreset.ok);
            create.finish(e);
          }}
        />
        {create.last && <ResultSummary entry={create.last.entry} expectOk={createOk} />}
        <ClusterBoard filter={(p) => p.metadata.labels?.app === 'db' || p.metadata.name === 'db-client'} title={t('db の Pod (ライブ)', 'db Pods (live)')} />
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('番号ごとの Pod・PVC・PV (ライブ)', 'Pod, PVC and PV per ordinal (live)')}</h3>
          <IdentityTable cluster={cluster} />
          <p className="mt-2 text-xs text-slate-500">
            {t(
              'local-path の PV はノード上のディレクトリ (/var/lib/rancher/k3s/storage/pvc-<uid>_<namespace>_<PVC 名>) で、nodeAffinity でそのノードに固定される。worker にあなたの taint があると全 Pod が同じノードに並ぶことがある (実測: worker-1 に NoSchedule があるとき全部 worker-2)。',
              'A local-path PV is a directory on a node (/var/lib/rancher/k3s/storage/pvc-<uid>_<namespace>_<PVC name>) pinned to that node by nodeAffinity. If you have a taint on a worker, all Pods may land on one node (measured: with NoSchedule on worker-1, all went to worker-2).',
            )}
          </p>
        </Card>
        {create.entries.length > 0 && (
          <Section title={t('この操作のシーケンス図', 'Sequence diagram of this action')}>
            <SequenceDiagram entries={create.entries} />
          </Section>
        )}
        {create.last && <ChangeFeed since={create.last.since} kinds={KINDS} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('誰が何をしたか (実測した Event、OrderedReady・3 レプリカ)', 'Who did what (measured Events, OrderedReady, 3 replicas)')}</h3>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-10 py-1 pr-2">{t('秒', 's')}</th>
                <th className="w-44 py-1 pr-2">{t('コンポーネント', 'Component')}</th>
                <th className="w-40 py-1 pr-2">reason</th>
                <th className="py-1">note</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {[
                ['0', 'statefulset-controller', 'SuccessfulCreate', 'Create Claim data-db-0 Pod db-0 in StatefulSet db success'],
                ['0', 'statefulset-controller', 'SuccessfulCreate', 'Create Pod db-0 in StatefulSet db successful'],
                ['0', 'persistentvolume-controller', 'WaitForFirstConsumer', 'waiting for first consumer to be created before binding'],
                ['0', 'persistentvolume-controller', 'ExternalProvisioning', "Waiting for a volume to be created either by the external provisioner 'rancher.io/local-path' or manually by the system administrator. …"],
                ['0', 'local-path-provisioner', 'Provisioning', 'External provisioner is provisioning volume for claim "probe-statefulsets/data-db-0"'],
                ['3', 'local-path-provisioner', 'ProvisioningSucceeded', 'Successfully provisioned volume pvc-de631d5d-…'],
                ['4', 'default-scheduler', 'Scheduled', 'Successfully assigned probe-statefulsets/db-0 to worker-2'],
                ['4', 'kubelet', 'Pulled / Created / Started', 'Container image "busybox:1.37" already present on machine … / Container created / Container started'],
                ['4', 'statefulset-controller', 'SuccessfulCreate', 'Create Claim data-db-1 Pod db-1 … / Create Pod db-1 in StatefulSet db successful'],
                ['9', 'statefulset-controller', 'SuccessfulCreate', 'Create Claim data-db-2 Pod db-2 … / Create Pod db-2 in StatefulSet db successful'],
              ].map(([sec, who, reason, note], i) => (
                <tr key={i} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2 text-slate-500">{sec}</td>
                  <td className="py-1 pr-2">{who}</td>
                  <td className="py-1 pr-2 font-semibold">{reason}</td>
                  <td className="py-1 break-all text-slate-700">{note}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-slate-600">
            {t(
              'PVC は local-path (WaitForFirstConsumer: 使う Pod のノードが決まるまで PV を作らない)。スケジューラが PVC に volume.kubernetes.io/selected-node を書き、provisioner がそのノードに PV を作る。provisioner の Event は reportingController "rancher.io/local-path_local-path-provisioner-…" で届き、ここでは local-path-provisioner のレーンに描く。',
              'The PVCs use local-path (WaitForFirstConsumer: no PV until the consuming Pod’s node is known). The scheduler writes volume.kubernetes.io/selected-node on the PVC and the provisioner creates the PV on that node. Its Events arrive with reportingController "rancher.io/local-path_local-path-provisioner-…", drawn here as the local-path-provisioner lane.',
            )}
          </p>
        </Card>
      </Step>

      <Step n={2} title={t('中身を見る (GET)', 'Look inside (GET)')}>
        <HttpExchange spec={kubeSpec({ label: t('StatefulSet db を取得', 'Get StatefulSet db'), path: kpath(RES.statefulsets, 'db') })} runId={anatomy.runId} disabled={!sts} sendLabel="GET" onResponse={anatomy.finish} />
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-72 py-1 pr-2">{t('フィールド', 'Field')}</th>
                <th className="py-1 pr-2">{t('意味', 'Meaning')}</th>
                <th className="w-40 py-1">{t('書くのは', 'Written by')}</th>
              </tr>
            </thead>
            <tbody>
              {ANATOMY.map((a) => (
                <tr key={a.field} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2 font-mono">{a.field}</td>
                  <td className="py-1 pr-2">{tr(a.what)}</td>
                  <td className="py-1">{tr(a.who)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3 className="mt-3 mb-1 text-sm font-semibold">{t('コントローラが Pod に付けるもの (実測)', 'What the controller puts on each Pod (measured)')}</h3>
          <ul className="list-disc space-y-1 pl-5 text-xs text-slate-700">
            <li>
              <code>statefulset.kubernetes.io/pod-name=db-0</code>, <code>apps.kubernetes.io/pod-index=0</code>, <code>controller-revision-hash=db-db4459548</code> {t('(テンプレートの版)', '(template version)')}
            </li>
            <li>
              <code>spec.hostname: db-0</code>, <code>spec.subdomain: db</code> {t('(serviceName から。DNS 名 db-0.db.demo.svc.cluster.local の元)', '(from serviceName; the source of the DNS name db-0.db.demo.svc.cluster.local)')}
            </li>
            <li>
              <code>volumes: data → persistentVolumeClaim.claimName: data-db-0</code> {t('(番号ごとに埋められる)', '(filled in per ordinal)')}
            </li>
            <li>
              <code>ownerReferences: StatefulSet/db (controller: true)</code> — {t('ReplicaSet を挟まず StatefulSet が直接の持ち主', 'owned directly by the StatefulSet, no ReplicaSet')}
            </li>
            <li>{t('PVC にはテンプレートのラベル app=db が付く。Retain (既定) のとき PVC に ownerReferences はない', 'PVCs carry the template label app=db. With Retain (default) PVCs have no ownerReferences')}</li>
          </ul>
        </Card>
      </Step>

      <Step n={3} title={t('Pod ごとの DNS 名 (headless Service)', 'Per-Pod DNS names (headless Service)')} done={client?.status?.phase === 'Succeeded'}>
        <div className="flex flex-wrap gap-2">
          {DNS_PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === dnsId ? 'primary' : 'secondary'} onClick={() => setDnsId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={dnsPreset.ok}>{tr(dnsPreset.explain)}</Expectation>
        {client && (
          <div className="flex items-center gap-2 text-xs text-slate-600">
            {t('db-client はもうある (restartPolicy Never の 1 回きりの Pod)。もう一度試すなら先に消す:', 'db-client already exists (a run-once Pod, restartPolicy Never). Delete it first to run again:')}
            <Button small variant="danger" onClick={() => void send(kubeSpec({ label: t('Pod db-client を削除', 'Delete Pod db-client'), method: 'DELETE', path: kpath(RES.pods, 'db-client') }), dns.runId)}>
              {t('db-client を削除', 'Delete db-client')}
            </Button>
          </div>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t('Pod db-client を作成', 'Create Pod db-client'), method: 'POST', path: kpath(RES.pods), params: [fm], body: clientPod(dnsPreset.script) })}
          runId={dns.runId}
          disabled={!svc}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={(e) => {
            setDnsOk(dnsPreset.ok);
            dns.finish(e);
          }}
        />
        {dns.last && <ResultSummary entry={dns.last.entry} expectOk={dnsOk} />}
        <p className="text-xs text-slate-500">{t('数秒で Completed になったら、ログを読む:', 'Once it shows Completed (a few seconds), read its log:')}</p>
        <HttpExchange spec={kubeSpec({ label: t('db-client のログ', 'db-client log'), path: kpath(RES.pods, 'db-client', 'log') })} runId={dns.runId} disabled={!client} sendLabel="GET log" onResponse={dns.finish} />
        <p className="text-xs text-slate-500">
          {t(
            'db-client の /etc/resolv.conf は "search demo.svc.cluster.local svc.cluster.local cluster.local" と ndots:5。だから db-0.db だけでも引ける。Pod の IP は作り直すと変わるが、名前 db-0.db は変わらない。',
            'db-client’s /etc/resolv.conf has "search demo.svc.cluster.local svc.cluster.local cluster.local" and ndots:5, so db-0.db alone resolves. A Pod’s IP changes when it is recreated; the name db-0.db does not.',
          )}
        </p>
      </Step>

      <Step n={4} title={t('Pod を消す: 同じ名前・同じ PVC で戻る', 'Delete a Pod: it returns with the same name and PVC')}>
        <Expectation ok>
          {t(
            '200 で Pod が返る (deletionGracePeriodSeconds 1)。古い Pod が消えてから statefulset-controller が同じ名前で作り直す (実測 3 秒、"Create Pod db-1 in StatefulSet db successful")。uid と Pod IP は新しく、PVC data-db-1 とノードは同じ。history には前の行と新しい行が並ぶ',
            '200 with the Pod (deletionGracePeriodSeconds 1). Once the old Pod is gone, statefulset-controller recreates it under the same name (3 s in our run, "Create Pod db-1 in StatefulSet db successful"). New uid and Pod IP, same PVC data-db-1 and same node. history shows the old line plus a new one',
          )}
        </Expectation>
        {dbPods.length > 0 ? (
          <Field label={t('消す Pod', 'Pod to delete')}>
            <Select value={victimName} onChange={setVictim} options={dbPods.map((p) => ({ value: p.metadata.name, label: `${p.metadata.name} (${p.spec?.nodeName ?? 'Pending'})` }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('先に Step 1 で db を作ってください。', 'Create db in Step 1 first.')}</Callout>
        )}
        <HttpExchange spec={kubeSpec({ label: t(`Pod ${victimName} を削除`, `Delete Pod ${victimName}`), method: 'DELETE', path: kpath(RES.pods, victimName || '(none)') })} runId={del.runId} disabled={!victimName} sendLabel={t('削除 (DELETE)', 'Delete (DELETE)')} onResponse={del.finish} />
        {del.entries.length > 0 && <SequenceDiagram entries={del.entries} />}
        <p className="text-xs text-slate-500">{t('PVC 上のファイルを API サーバーの Pod プロキシで読む (起動のたびに 1 行増える):', 'Read the file on the PVC through the API server’s pod proxy (one more line per start):')}</p>
        <HttpExchange
          spec={{ from: 'browser', to: 'kube-apiserver', label: t(`${victimName || 'db-0'} の /history`, `/history of ${victimName || 'db-0'}`), method: 'GET', url: podProxyUrl(victimName || 'db-0', 8080, 'history'), headers: authRows('admin') }}
          runId={history.runId}
          disabled={!victimName}
          sendLabel="GET /history"
          onResponse={history.finish}
        />
        <p className="text-xs text-slate-500">
          {t(
            '実測: "09:45:42 start db-1" → 削除後 "09:47:02 start db-1" が増えた。同じ PVC なので PV のノードに固定される。別のノードしか選べない Pod は "0/3 nodes are available: 1 node(s) didn\'t match PersistentVolume\'s node affinity, …" で Pending になった (nodeSelector で worker-1 を指定し、worker-2 の PV を使う Pod)。',
            'Measured: "09:45:42 start db-1", then "09:47:02 start db-1" after the delete. The same PVC means the Pod is pinned to the PV’s node: a Pod forced onto another node (nodeSelector worker-1, PV on worker-2) stayed Pending with "0/3 nodes are available: 1 node(s) didn\'t match PersistentVolume\'s node affinity, …".',
          )}
        </p>
      </Step>

      <Step n={5} title={t('スケール: 大きい番号から消え、PVC は残る', 'Scale: highest ordinal goes first, PVCs stay')} done={!!sts && (sts.spec?.replicas ?? 3) !== 3}>
        <Expectation ok>
          {retention?.whenScaled === 'Delete'
            ? t(
                '200 で Scale (status.replicas はまだ古い数)。減らすと db-2 → db-1 の順に 1 つずつ消え、whenScaled: Delete なので PVC data-db-2・data-db-1 も Pod のすぐあとに消える (PV は Released → 削除。PVC 削除の Event は出ない)',
                '200 with a Scale (status.replicas still old). Scaling down removes db-2 then db-1 one at a time; with whenScaled: Delete their PVCs data-db-2 and data-db-1 go right after the Pods (PV Released → deleted; no Event for the PVC deletion)',
              )
            : t(
                '200 で Scale (status.replicas はまだ古い数)。減らすと "Delete Pod db-2 …" → (db-2 が消えてから) "Delete Pod db-1 …"。PVC は全部 Bound のまま残る (whenScaled: Retain)。増やすと "Create Claim" は出ず、残っていた PVC がそのまま使われ、history に前の行が残っている',
                '200 with a Scale (status.replicas still old). Scaling down: "Delete Pod db-2 …", then (after db-2 is gone) "Delete Pod db-1 …". All PVCs stay Bound (whenScaled: Retain). Scaling up emits no "Create Claim": the leftover PVCs are reused and history still has the old lines',
              )}
        </Expectation>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="replicas">
            <input type="number" min={0} max={5} className={`${inputBase} w-24`} value={scaleTo} onChange={(e) => setScaleTo(Number(e.target.value))} />
          </Field>
          {sts && (
            <span className="pb-2 text-xs text-slate-500">
              {t('今の retention', 'Current retention')}: whenScaled {retention?.whenScaled ?? '-'} · whenDeleted {retention?.whenDeleted ?? '-'}
            </span>
          )}
        </div>
        <HttpExchange
          spec={kubeSpec({ label: t(`db を ${scaleTo} レプリカに`, `Scale db to ${scaleTo} replicas`), method: 'PATCH', path: kpath(RES.statefulsets, 'db', 'scale'), contentType: CT.merge, params: [fm], body: { spec: { replicas: scaleTo } } })}
          runId={scale.runId}
          disabled={!sts}
          sendLabel={t('scale (PATCH)', 'Scale (PATCH)')}
          onResponse={scale.finish}
        />
        {scale.last && <ChangeFeed since={scale.last.since} kinds={KINDS} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
      </Step>

      <Step n={6} title={t('ローリングアップデートと変えられないフィールド', 'Rolling update and immutable fields')} done={!!update.last && !!stsStatus?.currentRevision && stsStatus.currentRevision === stsStatus.updateRevision}>
        <div className="flex flex-wrap gap-2">
          {UPDATE_PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === updateId ? 'primary' : 'secondary'} onClick={() => setUpdateId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={updatePreset.ok}>{tr(updatePreset.explain)}</Expectation>
        {updatePreset.id === 'partition' && (
          <Field label={t('env VERSION の値 (前と同じ値ならテンプレートは変わらない)', 'env VERSION value (the same value as before changes nothing)')}>
            <input className={`${inputBase} w-32`} value={version} onChange={(e) => setVersion(e.target.value)} />
          </Field>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`StatefulSet db を変更 (${tr(updatePreset.title)})`, `Patch StatefulSet db (${tr(updatePreset.title)})`), method: 'PATCH', path: kpath(RES.statefulsets, 'db'), contentType: updatePreset.contentType, params: [fm], body: updatePreset.body(version) })}
          runId={update.runId}
          disabled={!sts}
          sendLabel="PATCH"
          onResponse={(e) => {
            setUpdateOk(updatePreset.ok);
            update.finish(e);
          }}
        />
        {update.last && <ResultSummary entry={update.last.entry} expectOk={updateOk} />}
        {sts && (
          <div className="flex flex-wrap gap-2 text-xs">
            <Badge color="slate">currentRevision {stsStatus?.currentRevision ?? '-'}</Badge>
            <Badge color={stsStatus?.updateRevision === stsStatus?.currentRevision ? 'slate' : 'indigo'}>updateRevision {stsStatus?.updateRevision ?? '-'}</Badge>
            <Badge color="slate">ControllerRevisions: {listOf(cluster, 'ControllerRevision').filter((r) => ownerOf(r)?.name === 'db' && ownerOf(r)?.kind === 'StatefulSet').map((r) => r.metadata.name).join(', ') || '-'}</Badge>
          </div>
        )}
        {update.entries.length > 0 && <SequenceDiagram entries={update.entries} />}
        <p className="text-xs text-slate-500">
          {t(
            '実測した順序: partition 2 で db-2 だけ (Delete 09:47:59 → Create 09:48:02)。partition 0 で db-1 (Delete 09:48:08 → Create 09:48:10) → db-0 (Delete 09:48:10 → Create 09:48:13)。Deployment と違い、余分な Pod (surge) は作らず「消してから同じ名前で作る」。テンプレートを最初の形に戻すと、版の名前も最初と同じ (db-db4459548) になった。',
            'Measured order: partition 2 → only db-2 (Delete 09:47:59 → Create 09:48:02). partition 0 → db-1 (Delete 09:48:08 → Create 09:48:10) → db-0 (Delete 09:48:10 → Create 09:48:13). Unlike a Deployment there is no extra (surge) Pod: delete, then create under the same name. Restoring the original template brought back the original revision name (db-db4459548).',
          )}
        </p>
      </Step>

      <Step n={7} title={t('StatefulSet を消す: PVC は残る', 'Delete the StatefulSet: the PVCs stay')} done={!sts && pvcs.length > 0}>
        <Expectation ok>
          {retention?.whenDeleted === 'Delete'
            ? t(
                '200 Status Success。Pod と PVC が一緒に Terminating になり、PVC が消え、PV は Released → 削除される (実測: 約 6 秒で全部なくなる)',
                '200 Status Success. Pods and PVCs go Terminating together, the PVCs disappear and the PVs go Released → deleted (measured: everything gone in about 6 s)',
              )
            : t(
                '200 Status Success。ガベージコレクタが Pod を全部同じ秒に消す (番号順ではない)。PVC data-db-* と PV は Bound のまま残る。同じ StatefulSet を作り直すと "Create Claim" なしで残った PVC が使われ、history の行も残っている',
                '200 Status Success. The garbage collector deletes all Pods in the same second (not in ordinal order). PVCs data-db-* and their PVs stay Bound. Recreating the same StatefulSet reuses them without "Create Claim", and the history lines are still there',
              )}
        </Expectation>
        <HttpExchange spec={kubeSpec({ label: t('StatefulSet db を削除', 'Delete StatefulSet db'), method: 'DELETE', path: kpath(RES.statefulsets, 'db') })} runId={remove.runId} disabled={!sts} sendLabel={t('削除 (DELETE)', 'Delete (DELETE)')} onResponse={remove.finish} />
        {remove.last && <ChangeFeed since={remove.last.since} kinds={KINDS} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
        <Card>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <Button small variant="danger" disabled={busy || (!sts && !svc && !client && pvcs.length === 0)} onClick={() => void cleanup()}>
              {busy ? t('片付け中…', 'Cleaning up…') : t('このページのものを全部消す', 'Delete everything from this page')}
            </Button>
            <span className="text-xs text-slate-500">
              {t('消すもの: StatefulSet db、Service db、Pod db-client、PVC', 'Deletes: StatefulSet db, Service db, Pod db-client, PVCs')} {pvcs.map((c) => c.metadata.name).join(', ') || 'data-db-*'}
              {t(' (PV は reclaimPolicy Delete なので provisioner が消す)', ' (PVs are removed by the provisioner: reclaimPolicy Delete)')}
            </span>
          </div>
        </Card>
      </Step>

      <Section title={t('Deployment との違い (実測)', 'Compared with a Deployment (measured)')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-40 py-1 pr-2" />
                <th className="py-1 pr-2">Deployment</th>
                <th className="py-1">StatefulSet</th>
              </tr>
            </thead>
            <tbody>
              {[
                [{ ja: 'Pod の名前', en: 'Pod names' }, { ja: 'web-<hash>-<ランダム 5 文字>', en: 'web-<hash>-<random 5 chars>' }, { ja: 'db-0, db-1, db-2 (番号)', en: 'db-0, db-1, db-2 (ordinals)' }],
                [{ ja: '間にいるもの', en: 'In between' }, { ja: 'ReplicaSet (テンプレートの版ごと)', en: 'ReplicaSet (one per template version)' }, { ja: 'なし。版は ControllerRevision に保存', en: 'None; versions are stored as ControllerRevisions' }],
                [{ ja: 'Pod を消すと', en: 'Delete a Pod' }, { ja: 'すぐに別の名前の Pod が作られる', en: 'A Pod with a new name is created at once' }, { ja: '古い Pod が消えてから同じ名前で作られる', en: 'The same name comes back after the old Pod is gone' }],
                [{ ja: '作る順番', en: 'Creation order' }, { ja: '全部同時', en: 'All at once' }, { ja: '番号順、前が Ready になってから (OrderedReady)', en: 'By ordinal, after the previous is Ready (OrderedReady)' }],
                [{ ja: '減らすと', en: 'Scale down' }, { ja: '新しい Pod から消える', en: 'Newest Pods go first' }, { ja: '大きい番号から 1 つずつ', en: 'Highest ordinal first, one at a time' }],
                [{ ja: 'ストレージ', en: 'Storage' }, { ja: 'volumeClaimTemplates がない (番号ごとの PVC は作らない)', en: 'No volumeClaimTemplates (no per-ordinal PVCs)' }, { ja: '番号ごとに PVC (volumeClaimTemplates)。既定では消えずに再利用', en: 'One PVC per ordinal (volumeClaimTemplates), kept and reused by default' }],
                [{ ja: '更新', en: 'Update' }, { ja: '新しい RS を足してから古いのを減らす (maxSurge 25%)', en: 'Adds a new RS, then shrinks the old one (maxSurge 25%)' }, { ja: '大きい番号から 1 つずつ消して作り直す。partition で途中止め', en: 'Deletes and recreates from the highest ordinal, one at a time; partition stops partway' }],
                [{ ja: 'DNS', en: 'DNS' }, { ja: 'Service 名 → ClusterIP', en: 'Service name → ClusterIP' }, { ja: 'db-0.db など Pod ごとの名前 (headless Service)', en: 'Per-Pod names like db-0.db (headless Service)' }],
              ].map(([k, d, s]) => (
                <tr key={k.en} className="border-b border-slate-100 align-top">
                  <td className="py-1 pr-2 font-semibold">{tr(k)}</td>
                  <td className="py-1 pr-2">{tr(d)}</td>
                  <td className="py-1">{tr(s)}</td>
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
                <th className="w-64 py-1 pr-2">{t('エラー', 'Error')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause')}</th>
                <th className="w-72 py-1">{t('対処', 'Fix')}</th>
              </tr>
            </thead>
            <tbody>
              {ERRORS.map((r) => (
                <tr key={r.err} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-2 font-mono">{r.err}</td>
                  <td className="py-1.5 pr-2">{tr(r.cause)}</td>
                  <td className="py-1.5">{tr(r.fix)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'The same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo get sts,pods,pvc -l app=db -o wide</code> — {t('PVC にも app=db が付いている', 'the PVCs carry app=db too')}
          </li>
          <li>
            <code>kubectl -n demo scale sts db --replicas=1</code> — {t('Step 5 と同じ PATCH …/statefulsets/db/scale', 'the same PATCH …/statefulsets/db/scale as Step 5')}
          </li>
          <li>
            <code>kubectl -n demo get controllerrevisions</code> — {t('テンプレートの版', 'template versions')}
          </li>
          <li>
            <code>kubectl -n demo logs db-client</code> — {t('Step 3 の GET …/pods/db-client/log', 'Step 3’s GET …/pods/db-client/log')}
          </li>
          <li>
            <code>kubectl -n demo delete pvc -l app=db</code> — {t('残った PVC を消す (データも消える)', 'delete leftover PVCs (the data goes too)')}
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/workloads/deployments">Deployment</Link> / <Link to="/workloads/replicasets">ReplicaSet</Link> — {t('番号も PVC もない、入れ替え可能な Pod の場合', 'interchangeable Pods without ordinals or PVCs')}
          </li>
          <li>
            <Link to="/labels/services">{t('Service と EndpointSlice', 'Services and EndpointSlices')}</Link> — {t('ClusterIP を持つふつうの Service', 'ordinary Services with a ClusterIP')}
          </li>
          <li>
            <Link to="/labels/ownership">{t('所有と養子縁組', 'Ownership and adoption')}</Link> — {t('ownerReferences とガベージコレクタ', 'ownerReferences and the garbage collector')}
          </li>
          <li>
            <Link to="/nodes/scheduling">{t('スケジューリング', 'Scheduling')}</Link> — {t('taint や nodeSelector と PV のノード固定が重なるとき', 'when taints and nodeSelectors meet PV node pinning')}
          </li>
          <li>
            <Link to="/workloads/rollout">{t('ローリングアップデート', 'Rolling updates')}</Link> — {t('Deployment の更新の進み方', 'how a Deployment update proceeds')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
