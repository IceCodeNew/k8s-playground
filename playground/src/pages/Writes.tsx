import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { HttpExchange } from '../components/HttpExchange';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { Button, Callout, Card, Expectation, FieldList, Note, Page, PresetPicker, Related, Section, Step } from '../components/ui';
import { useCluster } from '../lib/cluster';
import { responseJson, send, type Row } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { contentTypeRow, CT, kpath, kubeSpec, RES, webDeployment } from '../lib/kube';
import type { TraceEntry } from '../lib/trace';
import { useRun } from '../lib/trace';

type ManagedField = { manager?: string; operation?: string; subresource?: string; time?: string };
type DeployJson = { metadata?: { resourceVersion?: string; managedFields?: ManagedField[] } & Record<string, unknown>; spec?: { replicas?: number } & Record<string, unknown> } & Record<string, unknown>;

const FM_PLAYGROUND: Row = { key: 'fieldManager', value: 'playground', hint: 'managedFields' };
const DRY_RUN: Row = { key: 'dryRun', value: 'All', hint: '' };

// ---- Step 2: patch の種類 ----
type PatchPreset = { id: string; ok: boolean; title: Text; explain: Text; contentType: string; body: () => unknown };
const STRATEGIC_BODY = { spec: { template: { spec: { containers: [{ name: 'whoami', args: ['--port=8080', '--name=patched'] }] } } } };
const PATCH_PRESETS: PatchPreset[] = [
  {
    id: 'strategic',
    ok: true,
    title: { ja: 'strategic-merge-patch (containers を name でマージ)', en: 'strategic-merge-patch (containers merged by name)', 'zh-CN': 'strategic-merge-patch（按名称合并容器）' },
    explain: {
      ja: '200。containers は name (whoami) をキーにマージされ、args だけ変わる。image や readinessProbe はそのまま残る (dryRun=All なので実際には保存されない)',
      en: '200. containers are merged by their name key (whoami), only args change; image and readinessProbe stay (dryRun=All, so nothing is stored)',
      'zh-CN': '200。containers 按 name 键合并（whoami），只改动 args，保留 image 和 readinessProbe。dryRun=All 表示不会保存变更。',
    },
    contentType: CT.strategic,
    body: () => STRATEGIC_BODY,
  },
  {
    id: 'merge',
    ok: false,
    title: { ja: 'merge-patch で同じボディ', en: 'merge-patch with the same body', 'zh-CN': '用同样的请求体发送 merge-patch' },
    explain: {
      ja: '422 "Deployment.apps \\"web\\" is invalid: spec.template.spec.containers[0].image: Required value"。JSON Merge Patch は配列を丸ごと置き換えるので、containers が name と args だけになる',
      en: '422 "Deployment.apps \\"web\\" is invalid: spec.template.spec.containers[0].image: Required value". JSON Merge Patch replaces arrays whole, so containers is left with only name and args',
      'zh-CN': '422 "Deployment.apps \\"web\\" is invalid: spec.template.spec.containers[0].image: Required value"。JSON Merge Patch 会替换整个数组，因此 containers 中只剩 name 和 args。',
    },
    contentType: CT.merge,
    body: () => STRATEGIC_BODY,
  },
  {
    id: 'jsonPatch',
    ok: false,
    title: { ja: 'json-patch (test が失敗する)', en: 'json-patch (failing test op)', 'zh-CN': 'json-patch（test 操作失败）' },
    explain: {
      ja: '422 "the server rejected our request due to an error in our request"。test 操作が合わないと、後ろの replace も含めて何も適用されない',
      en: '422 "the server rejected our request due to an error in our request". If the test op does not match, nothing is applied, including the replace after it',
      'zh-CN': '422 "the server rejected our request due to an error in our request"。test 操作不匹配时，整份补丁都不会应用，包括随后的 replace 操作。',
    },
    contentType: CT.jsonPatch,
    body: () => [
      { op: 'test', path: '/spec/replicas', value: 99 },
      { op: 'replace', path: '/spec/replicas', value: 4 },
    ],
  },
  {
    id: 'json',
    ok: false,
    title: { ja: 'Content-Type: application/json で PATCH', en: 'PATCH with Content-Type: application/json', 'zh-CN': '用 Content-Type: application/json 发送 PATCH' },
    explain: {
      ja: '415 UnsupportedMediaType "415: Unsupported Media Type"。PATCH はマージのしかたを Content-Type で選ぶので、ただの JSON では受け付けない',
      en: '415 UnsupportedMediaType "415: Unsupported Media Type". PATCH picks the merge strategy from Content-Type, so plain JSON is not accepted',
      'zh-CN': '415 UnsupportedMediaType "415: Unsupported Media Type"。PATCH 根据 Content-Type 选择合并策略，因此不接受普通 JSON。',
    },
    contentType: CT.json,
    body: () => ({ spec: { replicas: 4 } }),
  },
];

// ---- Step 3: Server-Side Apply ----
type ApplyPreset = { id: string; ok: boolean; title: Text; explain: Text; manager: string | null; replicas: number; force?: boolean };
const APPLY_PRESETS: ApplyPreset[] = [
  {
    id: 'teamA',
    ok: true,
    title: { ja: 'team-a が replicas=3 を apply', en: 'team-a applies replicas=3', 'zh-CN': 'team-a 应用 replicas=3' },
    explain: {
      ja: '200。team-a (operation Apply) が managedFields に加わり、spec.replicas の持ち主の 1 人になる (値が同じなので衝突しない)',
      en: '200. team-a (operation Apply) joins managedFields and becomes a co-owner of spec.replicas (same value, so no conflict)',
      'zh-CN': '200。managedFields 新增 team-a（operation 为 Apply），它成为 spec.replicas 的共同所有者。值相同，所以没有冲突。',
    },
    manager: 'team-a',
    replicas: 3,
  },
  {
    id: 'teamB',
    ok: false,
    title: { ja: 'team-b が replicas=5 を apply', en: 'team-b applies replicas=5', 'zh-CN': 'team-b 应用 replicas=5' },
    explain: {
      ja: '409 Conflict "Apply failed with 2 conflicts: conflicts with \\"playground\\" using apps/v1: - .spec.replicas conflicts with \\"team-a\\": - .spec.replicas"。他の manager が持っている値を黙って上書きしない',
      en: '409 Conflict "Apply failed with 2 conflicts: conflicts with \\"playground\\" using apps/v1: - .spec.replicas conflicts with \\"team-a\\": - .spec.replicas". It refuses to silently overwrite values other managers own',
      'zh-CN': '409 Conflict "Apply failed with 2 conflicts: conflicts with \\"playground\\" using apps/v1: - .spec.replicas conflicts with \\"team-a\\": - .spec.replicas"。API 服务器拒绝覆盖其他字段管理者拥有的值。',
    },
    manager: 'team-b',
    replicas: 5,
  },
  {
    id: 'force',
    ok: true,
    title: { ja: 'team-b が force=true で apply', en: 'team-b applies with force=true', 'zh-CN': 'team-b 使用 force=true 应用' },
    explain: { ja: '200。team-b が spec.replicas の持ち主になる (他の manager から所有権を奪う)', en: '200. team-b takes ownership of spec.replicas (away from the other managers)', 'zh-CN': '200。spec.replicas 的所有权从其他字段管理者转移到 team-b。' },
    manager: 'team-b',
    replicas: 5,
    force: true,
  },
  {
    id: 'noManager',
    ok: false,
    title: { ja: 'fieldManager なしで apply', en: 'Apply without fieldManager', 'zh-CN': '应用时省略 fieldManager' },
    explain: {
      ja: '422 "PatchOptions.meta.k8s.io \\"\\" is invalid: fieldManager: Required value: is required for apply patch"。apply では「誰の宣言か」が必須',
      en: '422 "PatchOptions.meta.k8s.io \\"\\" is invalid: fieldManager: Required value: is required for apply patch". Apply requires saying whose declaration it is',
      'zh-CN': '422 "PatchOptions.meta.k8s.io \\"\\" is invalid: fieldManager: Required value: is required for apply patch"。应用时必须指定声明的所有者。',
    },
    manager: null,
    replicas: 3,
  },
];

// ---- Step 4: dry-run / field validation ----
type ValidationPreset = { id: string; ok: boolean; title: Text; explain: Text; params: Row[]; typo: boolean };
const VALIDATION_PRESETS: ValidationPreset[] = [
  {
    id: 'dryRun',
    ok: true,
    title: { ja: 'dryRun=All で作成', en: 'Create with dryRun=All', 'zh-CN': '用 dryRun=All 创建' },
    explain: {
      ja: '201。uid と creationTimestamp は入っているが resourceVersion が無い = 保存されていない。直後の GET は 404',
      en: '201 with a uid and creationTimestamp but no resourceVersion: it was not stored. A GET right after returns 404',
      'zh-CN': '返回 201 以及 uid 和 creationTimestamp。对象未保存，因此没有 resourceVersion。随后的 GET 返回 404。',
    },
    params: [{ key: 'dryRun', value: 'All' }],
    typo: false,
  },
  {
    id: 'typoDefault',
    ok: true,
    title: { ja: 'spec.replica (タイプミス): 既定', en: 'spec.replica (typo): default', 'zh-CN': 'spec.replica（拼写错误）：默认行为' },
    explain: { ja: '201 + 応答ヘッダー Warning: 299 - "unknown field \\"spec.replica\\""。知らないフィールドは捨てられ、警告だけ返る', en: '201 + response header Warning: 299 - "unknown field \\"spec.replica\\"". The unknown field is dropped and only a warning comes back', 'zh-CN': '返回 201，响应头包含 Warning: 299 - "unknown field \\"spec.replica\\""。服务器丢弃未知字段，只返回警告。' },
    params: [{ key: 'dryRun', value: 'All' }],
    typo: true,
  },
  {
    id: 'typoStrict',
    ok: false,
    title: { ja: 'spec.replica: fieldValidation=Strict', en: 'spec.replica: fieldValidation=Strict', 'zh-CN': 'spec.replica：fieldValidation=Strict' },
    explain: {
      ja: '400 "Deployment in version \\"v1\\" cannot be handled as a Deployment: strict decoding error: unknown field \\"spec.replica\\""',
      en: '400 "Deployment in version \\"v1\\" cannot be handled as a Deployment: strict decoding error: unknown field \\"spec.replica\\""',
      'zh-CN': '400 "Deployment in version \\"v1\\" cannot be handled as a Deployment: strict decoding error: unknown field \\"spec.replica\\""',
    },
    params: [
      { key: 'dryRun', value: 'All' },
      { key: 'fieldValidation', value: 'Strict' },
    ],
    typo: true,
  },
  {
    id: 'typoIgnore',
    ok: true,
    title: { ja: 'spec.replica: fieldValidation=Ignore', en: 'spec.replica: fieldValidation=Ignore', 'zh-CN': 'spec.replica：fieldValidation=Ignore' },
    explain: { ja: '201、警告なし。黙って捨てられる', en: '201 and no warning. It is dropped silently', 'zh-CN': '返回 201。服务器丢弃未知字段，不发出警告。' },
    params: [
      { key: 'dryRun', value: 'All' },
      { key: 'fieldValidation', value: 'Ignore' },
    ],
    typo: true,
  },
];

function ManagersTable({ fields }: { fields: ManagedField[] }) {
  return (
    <Card>
      <h3 className="mb-1 text-sm font-semibold">{t('レスポンスの metadata.managedFields', 'metadata.managedFields in the response', '响应中的 metadata.managedFields')}</h3>
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-slate-200 text-left text-slate-500">
            <th className="py-1 pr-2">manager</th>
            <th className="py-1 pr-2">operation</th>
            <th className="py-1 pr-2">subresource</th>
            <th className="py-1">time</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {fields.map((f, i) => (
            <tr key={i} className={`border-b border-slate-100 ${f.operation === 'Apply' ? 'bg-indigo-50' : ''}`}>
              <td className="py-0.5 pr-2 font-semibold">{f.manager}</td>
              <td className="py-0.5 pr-2">{f.operation}</td>
              <td className="py-0.5 pr-2">{f.subresource ?? ''}</td>
              <td className="py-0.5">{f.time}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

export function Writes() {
  const cluster = useCluster();
  const web = cluster.objects['Deployment/demo/web'];

  // Step 1
  const occ = useRun();
  const [snapshot, setSnapshot] = useState<DeployJson | null>(null);
  const [otherBusy, setOtherBusy] = useState(false);
  const [otherEntry, setOtherEntry] = useState<TraceEntry | null>(null);
  const [putOk, setPutOk] = useState(false);

  // Step 2
  const patch = useRun();
  const [patchId, setPatchId] = useState('strategic');
  const patchPreset = PATCH_PRESETS.find((p) => p.id === patchId) ?? PATCH_PRESETS[0];
  const [patchOk, setPatchOk] = useState(true);

  // Step 3
  const apply = useRun();
  const [applyId, setApplyId] = useState('teamA');
  const applyPreset = APPLY_PRESETS.find((p) => p.id === applyId) ?? APPLY_PRESETS[0];
  const [applyOk, setApplyOk] = useState(true);
  const [managers, setManagers] = useState<ManagedField[] | null>(null);

  // Step 4
  const val = useRun();
  const [valId, setValId] = useState('dryRun');
  const valPreset = VALIDATION_PRESETS.find((p) => p.id === valId) ?? VALIDATION_PRESETS[0];
  const [valOk, setValOk] = useState(true);
  const [dryName, setDryName] = useState('');

  const [restoring, setRestoring] = useState(false);

  const snapRv = snapshot?.metadata?.resourceVersion ?? '';
  const putReplicas = (snapshot?.spec?.replicas ?? 3) === 4 ? 3 : 4;
  const putBody = snapshot ? { ...snapshot, metadata: { ...snapshot.metadata, managedFields: undefined }, spec: { ...snapshot.spec, replicas: putReplicas } } : null;

  async function someoneElse() {
    setOtherBusy(true);
    try {
      const e = await send(
        kubeSpec({
          label: t('別の誰か: web に注釈を書く', 'Someone else: annotate web', '其他写入者：修改 web 的注解'),
          method: 'PATCH',
          path: kpath(RES.deployments, 'web'),
          contentType: CT.merge,
          body: { metadata: { annotations: { note: `changed at ${new Date().toISOString()}` } } },
          params: [{ key: 'fieldManager', value: 'someone-else' }],
          from: 'playground',
        }),
        occ.runId,
      );
      occ.finish(e);
      setOtherEntry(e);
    } finally {
      setOtherBusy(false);
    }
  }

  async function restore() {
    setRestoring(true);
    try {
      const e = await send(
        kubeSpec({ label: t('後片付け: web を 3 レプリカに戻す', 'Cleanup: scale web back to 3', '清理：将 web 恢复为 3 个副本'), method: 'PATCH', path: kpath(RES.deployments, 'web', 'scale'), contentType: CT.merge, body: { spec: { replicas: 3 } }, params: [FM_PLAYGROUND] }),
        apply.runId,
      );
      apply.finish(e);
    } finally {
      setRestoring(false);
    }
  }

  const applyParams: Row[] = [
    ...(applyPreset.manager ? [{ key: 'fieldManager', value: applyPreset.manager, hint: t('この宣言の持ち主の名前。apply では必須', 'Owner name of this declaration; required for apply', '此声明的所有者名称，应用时必填') }] : []),
    ...(applyPreset.force ? [{ key: 'force', value: 'true', hint: t('衝突しても他の manager から所有権を奪う', 'Take ownership from other managers despite conflicts', '即使发生冲突，也取得其他字段管理者的所有权') }] : []),
  ];
  const applyBody = `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: ${applyPreset.replicas}\n`;

  const valManifest = webDeployment({ name: dryName || 'web-dryrun' });
  const valBody = valPreset.typo ? { ...valManifest, spec: { ...valManifest.spec, replica: 2 } } : valManifest;
  const valParams: Row[] = valPreset.params.map((p) =>
    p.key === 'dryRun'
      ? { ...p, hint: t('検証・既定値の補完・admission まで全部通すが、保存しない', 'Runs validation, defaulting and admission, but does not store', '执行校验、填充默认值和准入处理，但不保存') }
      : { ...p, hint: t('知らないフィールドの扱い: Strict = 拒否 / Warn (既定) = 警告 / Ignore = 黙って捨てる', 'Unknown fields: Strict = reject / Warn (default) = warn / Ignore = drop silently', '未知字段的处理方式：Strict 拒绝，Warn（默认）发出警告，Ignore 直接丢弃') },
  );

  return (
    <Page
      title={t('更新の衝突と Server-Side Apply', 'Conflicts and Server-Side Apply', '更新冲突与服务器端应用')}
      lead={t(
        <>
          <p>
            API サーバーは、あなたとたくさんのコントローラが同時に書き込む<strong>共有データベース</strong>です。ロックはありません。代わりに resourceVersion による<strong>楽観的並行性制御</strong>と、フィールドごとの<strong>持ち主 (managedFields)</strong> で、他人の変更を黙って消さないようにしています。
          </p>
          <p>このページでは、次の 4 つを順に試します。</p>
          <ul>
            <li>古い版での上書き (409)</li>
            <li>PATCH の種類による違い</li>
            <li>Server-Side Apply の所有権の衝突</li>
            <li>dry-run とフィールド検証</li>
          </ul>
        </>,
        <>
          <p>
            The API server is a <strong>shared database</strong> that you and many controllers write to at the same time. There are no locks. Instead, <strong>optimistic concurrency</strong> with resourceVersion and per-field <strong>owners (managedFields)</strong> keep anyone from silently wiping out someone else’s change.
          </p>
          <p>This page walks through:</p>
          <ul>
            <li>overwriting from a stale version (409)</li>
            <li>how PATCH types differ</li>
            <li>field ownership conflicts in Server-Side Apply</li>
            <li>dry-run plus field validation</li>
          </ul>
        </>,
        <>
          <p>
            API 服务器是用户和多个控制器同时写入的<strong>共享数据库</strong>。它无需加锁，通过 resourceVersion 实现<strong>乐观并发控制</strong>，并在 managedFields 中记录各<strong>字段的所有者</strong>，防止其他写入者的改动被无声覆盖。
          </p>
          <p>本页包含以下实验。</p>
          <ul>
            <li>用过期版本覆盖对象（409）</li>
            <li>比较不同的 PATCH 类型</li>
            <li>观察服务器端应用中的字段所有权冲突</li>
            <li>试运行和字段校验</li>
          </ul>
        </>,
      )}
    >
      <RequireWeb why={t('このページの書き込みはすべて Deployment web に対して行います。', 'Every write on this page targets Deployment web.', '本页的所有写入都以 Deployment web 为目标。')} />

      <Step n={1} title={t('resourceVersion と 409 Conflict', 'resourceVersion and 409 Conflict', 'resourceVersion 与 409 Conflict')} done={putOk}>
        <p className="text-sm text-slate-600">{t('① GET して手元にコピーを持つ → ② 別の誰かが書く → ③ 古いコピーで PUT する、の順に進めます。', '① GET a copy → ② someone else writes → ③ PUT your stale copy.', '① 用 GET 复制对象 → ② 其他写入者修改对象 → ③ 用 PUT 提交旧副本。')}</p>
        <HttpExchange
          spec={kubeSpec({ label: t('① Deployment web を GET', '① GET Deployment web', '① GET Deployment web'), path: kpath(RES.deployments, 'web') })}
          runId={occ.runId}
          disabled={!web}
          onResponse={(e) => {
            occ.finish(e);
            const json = responseJson<DeployJson>(e);
            if (json?.metadata?.resourceVersion) {
              setSnapshot(json);
              setOtherEntry(null);
            }
          }}
        />
        {snapshot && (
          <Card>
            <div className="text-xs">
              {t('手元のコピーの resourceVersion', 'resourceVersion of your copy', '本地副本的 resourceVersion')}: <code className="font-semibold">{snapRv}</code> · spec.replicas {snapshot.spec?.replicas}
            </div>
            <div className="mt-2 flex items-center gap-2">
              <Button small variant="secondary" disabled={otherBusy || !web} onClick={() => void someoneElse()}>
                {t('② 別の誰かが変更する', '② Someone else changes it', '② 由其他写入者修改对象')}
              </Button>
              <span className="text-xs text-slate-500">
                {t('fieldManager=someone-else で annotations.note を merge-patch する', 'merge-patches annotations.note with fieldManager=someone-else', '用 fieldManager=someone-else 发送 JSON Merge Patch，修改 annotations.note')}
              </span>
            </div>
            {otherEntry && (
              <div className="mt-1 text-xs text-slate-600">
                {t('サーバー上の resourceVersion は', 'The resourceVersion on the server is now', '服务器当前的 resourceVersion 为')} <code>{responseJson<DeployJson>(otherEntry)?.metadata?.resourceVersion}</code> ({t('手元は', 'yours is', '本地副本的版本为')} <code>{snapRv}</code>)
              </div>
            )}
          </Card>
        )}
        {putBody && (
          <>
            <Expectation ok={!otherEntry}>
              {otherEntry
                ? t(
                    '409 Conflict "Operation cannot be fulfilled on deployments.apps \\"web\\": the object has been modified; please apply your changes to the latest version and try again"。ボディの metadata.resourceVersion がサーバーの今の版と違う',
                    '409 Conflict "Operation cannot be fulfilled on deployments.apps \\"web\\": the object has been modified; please apply your changes to the latest version and try again". The body’s metadata.resourceVersion differs from the server’s current one',
                    '409 Conflict "Operation cannot be fulfilled on deployments.apps \\"web\\": the object has been modified; please apply your changes to the latest version and try again"。请求体中的 metadata.resourceVersion 与服务器上的当前版本不同。',
                  )
                : t('まだ誰も書いていなければ 200 (版が一致する)。② を押してから送ると 409 になる', 'If nobody has written yet, 200 (versions match). Press ② first to get the 409', '如果尚无其他写入，版本相同，返回 200。先点击 ② 可触发 409。')}
            </Expectation>
            <HttpExchange
              spec={kubeSpec({ label: t(`③ 手元のコピーで PUT (replicas ${putReplicas})`, `③ PUT your copy (replicas ${putReplicas})`, `③ PUT 本地副本（replicas ${putReplicas}）`), method: 'PUT', path: kpath(RES.deployments, 'web'), body: putBody, params: [FM_PLAYGROUND] })}
              runId={occ.runId}
              sendLabel={t('置き換え (PUT)', 'Replace (PUT)', '替换（PUT）')}
              onResponse={(e) => {
                occ.finish(e);
                if ((e.response?.status ?? 0) < 300) setPutOk(true);
              }}
            />
            {occ.last && occ.last.entry.request?.method === 'PUT' && <ResultSummary entry={occ.last.entry} expectOk={!otherEntry} />}
            <Note>
              {t(
                '409 を受けたら、正しいやり方は「① をもう一度 GET して最新の版に変更を載せ直し、もう一度 PUT」。① を送り直すと ③ のボディが新しい resourceVersion で作り直されるので、そのまま送れば 200 になる。',
                'After a 409 the right move is “GET ① again, re-apply your change to the latest version, PUT again”. Re-sending ① rebuilds ③’s body with the new resourceVersion, so sending it then returns 200.',
                '收到 409 后，重新发送 ① 的 GET，再对最新版本应用改动并提交 PUT。重新发送 ① 会用新的 resourceVersion 构造 ③ 的请求体，此时再发送 ③ 会返回 200。',
              )}
            </Note>
          </>
        )}
        <h3 className="mt-2 text-sm font-semibold">{t('PATCH でも前提条件にできる', 'PATCH can use it as a precondition too', 'PATCH 也可将版本用作前置条件')}</h3>
        <Expectation ok={false}>
          {t(
            '409 Conflict (PUT と同じメッセージ)。merge-patch のボディに metadata.resourceVersion を入れると「この版のときだけ適用して」という前提条件になる。版を入れない PATCH は前提条件なしで最新に適用される',
            '409 Conflict (same message as the PUT). Putting metadata.resourceVersion in a merge-patch body makes it a precondition: “apply only if it is still this version”. A PATCH without it applies to whatever is latest',
            '409 Conflict（消息与 PUT 相同）。在 merge-patch 请求体中加入 metadata.resourceVersion，可要求服务器仅在版本仍匹配时应用补丁。省略此字段的 PATCH 直接修改最新版本。',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('resourceVersion 付き merge-patch', 'merge-patch with resourceVersion', '带 resourceVersion 的 merge-patch'),
            method: 'PATCH',
            path: kpath(RES.deployments, 'web'),
            contentType: CT.merge,
            body: { metadata: { resourceVersion: snapRv || '1' }, spec: { replicas: 3 } },
            params: [FM_PLAYGROUND],
          })}
          runId={occ.runId}
          disabled={!web}
          sendLabel={t('PATCH (前提条件つき)', 'PATCH (with precondition)', 'PATCH（带前置条件）')}
          onResponse={occ.finish}
        />
        {occ.last && occ.last.entry.request?.method === 'PATCH' && occ.last.entry.from === 'browser' && <ResultSummary entry={occ.last.entry} expectOk={false} />}
      </Step>

      <Step n={2} title={t('PATCH の種類', 'PATCH types', 'PATCH 类型')}>
        <PresetPicker presets={PATCH_PRESETS} value={patchId} onChange={setPatchId} />
        <Expectation ok={patchPreset.ok}>{tr(patchPreset.explain)}</Expectation>
        <div className="rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600">
          <code>{patchPreset.contentType}</code> — {contentTypeRow(patchPreset.contentType).hint}
        </div>
        <HttpExchange
          spec={kubeSpec({
            label: `PATCH web (${patchPreset.contentType})`,
            method: 'PATCH',
            path: kpath(RES.deployments, 'web'),
            contentType: patchPreset.contentType,
            body: patchPreset.body(),
            params: [FM_PLAYGROUND, { ...DRY_RUN, hint: t('クラスタは変えずに結果だけ見る', 'See the result without changing the cluster', '预览结果，无需更改集群') }],
          })}
          runId={patch.runId}
          disabled={!web}
          sendLabel={t('PATCH (dry-run)', 'PATCH (dry-run)', 'PATCH（试运行）')}
          onResponse={(e) => {
            setPatchOk(patchPreset.ok);
            patch.finish(e);
          }}
        />
        {patch.last && (
          <ResultSummary entry={patch.last.entry} expectOk={patchOk}>
            {(() => {
              const c = responseJson<{ spec?: { template?: { spec?: { containers?: Array<{ name: string; image?: string; args?: string[]; readinessProbe?: unknown }> } } } }>(patch.last.entry)?.spec?.template?.spec?.containers?.[0];
              return c ? (
                <span className="font-mono">
                  {c.name}: image={c.image} args={JSON.stringify(c.args)} readinessProbe={c.readinessProbe ? '✓' : '—'}
                </span>
              ) : null;
            })()}
          </ResultSummary>
        )}
      </Step>

      <Step n={3} title={t('Server-Side Apply とフィールドの持ち主', 'Server-Side Apply and field owners', '服务器端应用与字段所有权')}>
        <p className="text-sm text-slate-600">
          {t(
            'Server-Side Apply では「自分が管理したいフィールドだけ」を書いた宣言を送ります。API サーバーはフィールドごとに持ち主 (manager) を記録し、他の持ち主と違う値を書こうとすると 409 で止めます。順に送ってみましょう。',
            'With Server-Side Apply you send a declaration holding only the fields you want to manage. The API server records an owner (manager) per field and stops you with a 409 when you try to write a different value to a field someone else owns. Send them in order.',
            '服务器端应用的声明只包含要管理的字段。API 服务器为每个字段记录管理者（manager）。如果尝试将其他管理者拥有的字段改为不同的值，服务器会返回 409。按顺序发送请求。',
          )}
        </p>
        <PresetPicker presets={APPLY_PRESETS} value={applyId} onChange={setApplyId} />
        {web && (web.spec?.replicas ?? 3) !== 3 && (applyId === 'teamA' || applyId === 'teamB') && (
          <Callout kind="warn">
            {t(
              `いま web の spec.replicas は ${web.spec?.replicas} です。team-a の apply (3) は「値が違う」ので、すでに持ち主 (playground など) がいる spec.replicas と衝突して 409 になります。予想どおりに試すなら、先に下の「後片付け: web を 3 レプリカに戻す」で 3 にしてください。`,
              `web’s spec.replicas is ${web.spec?.replicas} right now. team-a’s apply (3) is a different value, so it conflicts with the existing owner of spec.replicas (playground, …) and returns 409. To follow the expected path, first set it to 3 with “Cleanup: scale web back to 3” below.`,
              `web 当前的 spec.replicas 为 ${web.spec?.replicas}。team-a 应用的值为 3，与当前值不同，因此会与 spec.replicas 的现有所有者（playground 等）冲突并返回 409。要复现实验的预期结果，先点击下方的“清理：将 web 恢复为 3 个副本”。`,
            )}
          </Callout>
        )}
        <Expectation ok={applyPreset.ok}>{tr(applyPreset.explain)}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`apply web replicas=${applyPreset.replicas} (${applyPreset.manager ?? '—'})`, `apply web replicas=${applyPreset.replicas} (${applyPreset.manager ?? '—'})`, `为 web 应用 replicas=${applyPreset.replicas}（${applyPreset.manager ?? '—'}）`), method: 'PATCH', path: kpath(RES.deployments, 'web'), contentType: CT.apply, body: applyBody, params: applyParams })}
          runId={apply.runId}
          disabled={!web}
          sendLabel={t('apply (PATCH)', 'Apply (PATCH)', '应用（PATCH）')}
          onResponse={(e) => {
            setApplyOk(applyPreset.ok);
            apply.finish(e);
            const m = responseJson<DeployJson>(e)?.metadata?.managedFields;
            if (m) setManagers(m);
          }}
        />
        {apply.last && (
          <ResultSummary entry={apply.last.entry} expectOk={applyOk}>
            {apply.last.entry.response?.status === 409 && (
              <pre className="font-mono whitespace-pre-wrap">{responseJson<{ message?: string }>(apply.last.entry)?.message}</pre>
            )}
          </ResultSummary>
        )}
        {managers && <ManagersTable fields={managers} />}
        <Note>
          {t(
            'k3s ではコントローラ・kubelet が同じプロセスなので、status を書いた manager は "k3s" (operation Update, subresource status) になる。playground は fieldManager=playground で作ったので "playground"。',
            'In k3s the controllers and kubelets share one process, so whoever wrote status shows as "k3s" (operation Update, subresource status). The playground created it with fieldManager=playground, hence "playground".',
            '在 k3s 中，控制器和 kubelet 共用一个进程，因此 status 的写入者显示为 "k3s"（operation 为 Update，subresource 为 status）。本实验创建对象时指定了 fieldManager=playground，因此还会显示 "playground"。',
          )}
        </Note>
        <div className="flex items-center gap-2">
          <Button small variant="secondary" disabled={restoring || !web || web.spec?.replicas === 3} onClick={() => void restore()}>
            {t('replicas を 3 に戻す', 'Restore replicas to 3', '将副本数恢复到 3')}
          </Button>
          <span className="text-xs text-slate-500">
            {t('今の replicas', 'Current replicas', '当前副本数')}: {web?.spec?.replicas ?? '—'}
          </span>
        </div>
        {apply.last && <ChangeFeed since={apply.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod']} title={t('送ってから見えた変化', 'Changes seen since you sent', '发送后观测到的变更')} />}
      </Step>

      <Step n={4} title={t('dry-run とフィールド検証', 'Dry-run and field validation', '试运行与字段校验')}>
        <PresetPicker presets={VALIDATION_PRESETS} value={valId} onChange={setValId} />
        <Expectation ok={valPreset.ok}>{tr(valPreset.explain)}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`${valManifest.metadata.name} を作成 (dry-run)`, `Create ${valManifest.metadata.name} (dry-run)`, `创建 ${valManifest.metadata.name}（试运行）`), method: 'POST', path: kpath(RES.deployments), body: valBody, params: [FM_PLAYGROUND, ...valParams] })}
          runId={val.runId}
          sendLabel={t('作成 (POST, dry-run)', 'Create (POST, dry-run)', '创建（POST，试运行）')}
          onResponse={(e) => {
            setValOk(valPreset.ok);
            val.finish(e);
            const json = responseJson<{ metadata?: { name?: string } }>(e);
            if (e.request?.method === 'POST' && json?.metadata?.name) setDryName(json.metadata.name);
          }}
        />
        {val.last && val.last.entry.request?.method === 'POST' && (
          <ResultSummary entry={val.last.entry} expectOk={valOk}>
            {(() => {
              const md = responseJson<{ metadata?: { uid?: string; resourceVersion?: string } }>(val.last.entry)?.metadata;
              const warning = Object.entries(val.last.entry.response?.headers ?? {}).find(([k]) => k.toLowerCase() === 'warning')?.[1];
              return (
                <>
                  {md && (
                    <div className="font-mono">
                      uid={md.uid ?? '—'} resourceVersion={md.resourceVersion ?? t('(なし)', '(none)', '（无）')}
                    </div>
                  )}
                  <div className="font-mono">Warning: {warning ?? t('(なし)', '(none)', '（无）')}</div>
                </>
              );
            })()}
          </ResultSummary>
        )}
        {valPreset.id === 'dryRun' && (
          <>
            <p className="text-xs text-slate-600">{t('本当に保存されていないか、同じ名前を GET して確かめます。', 'Check that it really was not stored by GETting the same name.', '用 GET 读取同名对象，确认服务器没有保存它。')}</p>
            <HttpExchange spec={kubeSpec({ label: t(`${valManifest.metadata.name} を GET`, `GET ${valManifest.metadata.name}`, `GET ${valManifest.metadata.name}`), path: kpath(RES.deployments, valManifest.metadata.name) })} runId={val.runId} onResponse={val.finish} />
            {val.last && val.last.entry.request?.method === 'GET' && (
              <ResultSummary entry={val.last.entry} expectOk={false}>
                {t('404 NotFound なら、dry-run は何も残していない', 'A 404 NotFound means the dry-run left nothing behind', '返回 404 NotFound 表示试运行未保存对象')}
              </ResultSummary>
            )}
          </>
        )}
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <FieldList
            rows={[
                {
                  err: '409 Conflict "the object has been modified"',
                  cause: t('送った resourceVersion (PUT のボディ / PATCH の前提条件) が古い。間に誰かが書いた', 'The resourceVersion you sent (PUT body / PATCH precondition) is stale: someone wrote in between', '发送的 resourceVersion 已过期（PUT 请求体或 PATCH 前置条件），因为期间有其他写入'),
                  fix: t('GET し直して変更を載せ直す。前提が要らないなら resourceVersion を入れずに PATCH', 'GET again and re-apply; PATCH without resourceVersion if you need no precondition', '重新发送 GET，再应用改动。如果无需检查版本，发送不含 resourceVersion 的 PATCH'),
                },
                {
                  err: '409 Conflict "Apply failed with 2 conflicts"',
                  cause: t('apply しようとしたフィールドを別の manager が違う値で持っている', 'Another manager owns a field you apply, with a different value', '另一个字段管理者拥有要应用的字段，且字段值不同'),
                  fix: t('そのフィールドを宣言から外す、持ち主と調整する、または force=true で奪う', 'Drop the field from your declaration, coordinate with its owner, or take it with force=true', '从声明中移除该字段、与字段所有者协调，或用 force=true 取得所有权'),
                },
                { err: '415 Unsupported Media Type', cause: t('PATCH の Content-Type が patch の種類でない', 'The PATCH Content-Type is not a patch type', 'PATCH 的 Content-Type 不是补丁类型'), fix: t('merge-patch+json / strategic-merge-patch+json / json-patch+json / apply-patch+yaml', 'merge-patch+json / strategic-merge-patch+json / json-patch+json / apply-patch+yaml', 'merge-patch+json / strategic-merge-patch+json / json-patch+json / apply-patch+yaml') },
                {
                  err: '422 "containers[0].image: Required value"',
                  cause: t('merge-patch は配列を丸ごと置き換えるので、書かなかった項目が消えた', 'merge-patch replaces lists whole, so the fields you left out disappeared', 'merge-patch 会替换整个列表，因此省略的字段随旧列表一起删除'),
                  fix: t('strategic-merge-patch (name でマージ) か Server-Side Apply を使う', 'Use strategic-merge-patch (merges by name) or Server-Side Apply', '使用 strategic-merge-patch（按名称合并）或服务器端应用'),
                },
                { err: '422 "fieldManager: Required value"', cause: t('apply に fieldManager が無い', 'Apply without fieldManager', '应用时省略 fieldManager'), fix: t('?fieldManager=<名前> を付ける', 'Add ?fieldManager=<name>', '添加 ?fieldManager=<name>') },
                { err: '400 "strict decoding error: unknown field"', cause: t('fieldValidation=Strict で、知らないフィールドがある (タイプミス)', 'fieldValidation=Strict and an unknown field (a typo)', '使用了 fieldValidation=Strict，请求中含未知字段（拼写错误）'), fix: t('フィールド名を直す (kubectl explain で確認)', 'Fix the field name (check with kubectl explain)', '修正字段名（可用 kubectl explain 核对）') },
            ].map((r) => ({
              term: r.err,
              desc: r.cause,
              meta: (
                <>
                  {t('対処', 'Fix', '处理方法')}: {r.fix}
                </>
              ),
            }))}
          />
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 验证')}>
        <ul>
          <li>
            <code>kubectl -n demo replace -f web.json</code> — PUT ({t('ファイルの resourceVersion が古いと 409', '409 if the file’s resourceVersion is stale', '文件中的 resourceVersion 过期时返回 409')})
          </li>
          <li>
            <code>kubectl -n demo patch deploy web --type=strategic|merge|json -p '…'</code> — {t('Step 2 の 3 種類', 'the three types of Step 2', '第 2 步的三种类型')}
          </li>
          <li>
            <code>kubectl apply --server-side --field-manager=team-a -f web.yaml</code> / <code>--force-conflicts</code> — {t('Step 3', 'Step 3', '第 3 步')}
          </li>
          <li>
            <code>kubectl -n demo get deploy web --show-managed-fields -o yaml</code> — {t('managedFields を見る', 'see managedFields', '查看 managedFields')}
          </li>
          <li>
            <code>kubectl create -f web.yaml --dry-run=server --validate=strict</code> — {t('Step 4', 'Step 4', '第 4 步')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/basics/watch', label: t('Watch と resourceVersion', 'Watch and resourceVersion', 'Watch 与 resourceVersion'), why: t('同じ resourceVersion が watch のカーソルにもなる', 'the same resourceVersion is also the watch cursor', '同一个 resourceVersion 也可用作监视游标') },
          { to: '/basics/resources', label: t('すべては API オブジェクト', 'Everything is an API object', '一切都是 API 对象'), why: t('REST の規則と kubectl の対応', 'REST rules and their kubectl equivalents', 'REST 规则及对应的 kubectl 命令') },
          { to: '/extend/controller', label: t('自作コントローラ', 'A home-made controller', '编写控制器'), why: t('コントローラは SSA (force=true) で子の Deployment を書く', 'the controller writes its child Deployment with SSA (force=true)', '控制器用服务器端应用写入下属的 Deployment（force=true）') },
        ]}
      />
    </Page>
  );
}
