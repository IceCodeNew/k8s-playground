import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { HttpExchange } from '../components/HttpExchange';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { Button, Callout, Card, Expectation, Page, Section, Step } from '../components/ui';
import { useCluster } from '../lib/cluster';
import { responseJson, send, type Row } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { contentTypeRow, CT, kpath, kubeSpec, RES, webDeployment } from '../lib/kube';
import { Link } from '../lib/router';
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
    title: { ja: 'strategic-merge-patch (containers を name でマージ)', en: 'strategic-merge-patch (containers merged by name)' },
    explain: {
      ja: '200。containers は name (whoami) をキーにマージされ、args だけ変わる。image や readinessProbe はそのまま残る (dryRun=All なので実際には保存されない)',
      en: '200. containers are merged by their name key (whoami), only args change; image and readinessProbe stay (dryRun=All, so nothing is stored)',
    },
    contentType: CT.strategic,
    body: () => STRATEGIC_BODY,
  },
  {
    id: 'merge',
    ok: false,
    title: { ja: 'merge-patch で同じボディ', en: 'merge-patch with the same body' },
    explain: {
      ja: '422 "Deployment.apps \\"web\\" is invalid: spec.template.spec.containers[0].image: Required value"。JSON Merge Patch は配列を丸ごと置き換えるので、containers が name と args だけになる',
      en: '422 "Deployment.apps \\"web\\" is invalid: spec.template.spec.containers[0].image: Required value". JSON Merge Patch replaces arrays whole, so containers is left with only name and args',
    },
    contentType: CT.merge,
    body: () => STRATEGIC_BODY,
  },
  {
    id: 'jsonPatch',
    ok: false,
    title: { ja: 'json-patch (test が失敗する)', en: 'json-patch (failing test op)' },
    explain: {
      ja: '422 "the server rejected our request due to an error in our request"。test 操作が合わないと、後ろの replace も含めて何も適用されない',
      en: '422 "the server rejected our request due to an error in our request". If the test op does not match, nothing is applied, including the replace after it',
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
    title: { ja: 'Content-Type: application/json で PATCH', en: 'PATCH with Content-Type: application/json' },
    explain: {
      ja: '415 UnsupportedMediaType "415: Unsupported Media Type"。PATCH はマージのしかたを Content-Type で選ぶので、ただの JSON では受け付けない',
      en: '415 UnsupportedMediaType "415: Unsupported Media Type". PATCH picks the merge strategy from Content-Type, so plain JSON is not accepted',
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
    title: { ja: 'team-a が replicas=3 を apply', en: 'team-a applies replicas=3' },
    explain: {
      ja: '200。team-a (operation Apply) が managedFields に加わり、spec.replicas の持ち主の 1 人になる (値が同じなので衝突しない)',
      en: '200. team-a (operation Apply) joins managedFields and becomes a co-owner of spec.replicas (same value, so no conflict)',
    },
    manager: 'team-a',
    replicas: 3,
  },
  {
    id: 'teamB',
    ok: false,
    title: { ja: 'team-b が replicas=5 を apply', en: 'team-b applies replicas=5' },
    explain: {
      ja: '409 Conflict "Apply failed with 2 conflicts: conflicts with \\"playground\\" using apps/v1: - .spec.replicas conflicts with \\"team-a\\": - .spec.replicas"。他の manager が持っている値を黙って上書きしない',
      en: '409 Conflict "Apply failed with 2 conflicts: conflicts with \\"playground\\" using apps/v1: - .spec.replicas conflicts with \\"team-a\\": - .spec.replicas". It refuses to silently overwrite values other managers own',
    },
    manager: 'team-b',
    replicas: 5,
  },
  {
    id: 'force',
    ok: true,
    title: { ja: 'team-b が force=true で apply', en: 'team-b applies with force=true' },
    explain: { ja: '200。team-b が spec.replicas の持ち主になる (他の manager から所有権を奪う)', en: '200. team-b takes ownership of spec.replicas (away from the other managers)' },
    manager: 'team-b',
    replicas: 5,
    force: true,
  },
  {
    id: 'noManager',
    ok: false,
    title: { ja: 'fieldManager なしで apply', en: 'Apply without fieldManager' },
    explain: {
      ja: '422 "PatchOptions.meta.k8s.io \\"\\" is invalid: fieldManager: Required value: is required for apply patch"。apply では「誰の宣言か」が必須',
      en: '422 "PatchOptions.meta.k8s.io \\"\\" is invalid: fieldManager: Required value: is required for apply patch". Apply requires saying whose declaration it is',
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
    title: { ja: 'dryRun=All で作成', en: 'Create with dryRun=All' },
    explain: {
      ja: '201。uid と creationTimestamp は入っているが resourceVersion が無い = 保存されていない。直後の GET は 404',
      en: '201 with a uid and creationTimestamp but no resourceVersion: it was not stored. A GET right after returns 404',
    },
    params: [{ key: 'dryRun', value: 'All' }],
    typo: false,
  },
  {
    id: 'typoDefault',
    ok: true,
    title: { ja: 'spec.replica (タイプミス): 既定', en: 'spec.replica (typo): default' },
    explain: { ja: '201 + 応答ヘッダー Warning: 299 - "unknown field \\"spec.replica\\""。知らないフィールドは捨てられ、警告だけ返る', en: '201 + response header Warning: 299 - "unknown field \\"spec.replica\\"". The unknown field is dropped and only a warning comes back' },
    params: [{ key: 'dryRun', value: 'All' }],
    typo: true,
  },
  {
    id: 'typoStrict',
    ok: false,
    title: { ja: 'spec.replica: fieldValidation=Strict', en: 'spec.replica: fieldValidation=Strict' },
    explain: {
      ja: '400 "Deployment in version \\"v1\\" cannot be handled as a Deployment: strict decoding error: unknown field \\"spec.replica\\""',
      en: '400 "Deployment in version \\"v1\\" cannot be handled as a Deployment: strict decoding error: unknown field \\"spec.replica\\""',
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
    title: { ja: 'spec.replica: fieldValidation=Ignore', en: 'spec.replica: fieldValidation=Ignore' },
    explain: { ja: '201、警告なし。黙って捨てられる', en: '201 and no warning. It is dropped silently' },
    params: [
      { key: 'dryRun', value: 'All' },
      { key: 'fieldValidation', value: 'Ignore' },
    ],
    typo: true,
  },
];

function PresetButtons<P extends { id: string; ok: boolean; title: Text }>({ presets, value, onChange }: { presets: P[]; value: string; onChange: (id: string) => void }) {
  return (
    <div className="flex flex-wrap gap-2">
      {presets.map((p) => (
        <Button key={p.id} small variant={p.id === value ? 'primary' : 'secondary'} onClick={() => onChange(p.id)}>
          {p.ok ? '✅' : '❌'} {tr(p.title)}
        </Button>
      ))}
    </div>
  );
}

function ManagersTable({ fields }: { fields: ManagedField[] }) {
  return (
    <Card>
      <h3 className="mb-1 text-sm font-semibold">{t('レスポンスの metadata.managedFields', 'metadata.managedFields in the response')}</h3>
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
          label: t('別の誰か: web に注釈を書く', 'Someone else: annotate web'),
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
        kubeSpec({ label: t('後片付け: web を 3 レプリカに戻す', 'Cleanup: scale web back to 3'), method: 'PATCH', path: kpath(RES.deployments, 'web', 'scale'), contentType: CT.merge, body: { spec: { replicas: 3 } }, params: [FM_PLAYGROUND] }),
        apply.runId,
      );
      apply.finish(e);
    } finally {
      setRestoring(false);
    }
  }

  const applyParams: Row[] = [
    ...(applyPreset.manager ? [{ key: 'fieldManager', value: applyPreset.manager, hint: t('この宣言の持ち主の名前。apply では必須', 'Owner name of this declaration; required for apply') }] : []),
    ...(applyPreset.force ? [{ key: 'force', value: 'true', hint: t('衝突しても他の manager から所有権を奪う', 'Take ownership from other managers despite conflicts') }] : []),
  ];
  const applyBody = `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: ${applyPreset.replicas}\n`;

  const valManifest = webDeployment({ name: dryName || 'web-dryrun' });
  const valBody = valPreset.typo ? { ...valManifest, spec: { ...valManifest.spec, replica: 2 } } : valManifest;
  const valParams: Row[] = valPreset.params.map((p) =>
    p.key === 'dryRun'
      ? { ...p, hint: t('検証・既定値の補完・admission まで全部通すが、保存しない', 'Runs validation, defaulting and admission, but does not store') }
      : { ...p, hint: t('知らないフィールドの扱い: Strict = 拒否 / Warn (既定) = 警告 / Ignore = 黙って捨てる', 'Unknown fields: Strict = reject / Warn (default) = warn / Ignore = drop silently') },
  );

  return (
    <Page
      title={t('更新の衝突と Server-Side Apply', 'Conflicts and Server-Side Apply')}
      lead={t(
        <>
          <p>
            API サーバーは、あなたとたくさんのコントローラが同時に書き込む<strong>共有データベース</strong>です。ロックはありません。代わりに resourceVersion による<strong>楽観的並行性制御</strong>と、フィールドごとの<strong>持ち主 (managedFields)</strong> で、他人の変更を黙って消さないようにしています。
          </p>
          <p>このページでは、古い版での上書き (409)、PATCH の種類による違い、Server-Side Apply の所有権の衝突、dry-run とフィールド検証を順に試します。</p>
        </>,
        <>
          <p>
            The API server is a <strong>shared database</strong> that you and many controllers write to at the same time. There are no locks. Instead, <strong>optimistic concurrency</strong> with resourceVersion and per-field <strong>owners (managedFields)</strong> keep anyone from silently wiping out someone else’s change.
          </p>
          <p>This page walks through overwriting from a stale version (409), how PATCH types differ, field ownership conflicts in Server-Side Apply, and dry-run plus field validation.</p>
        </>,
      )}
    >
      <RequireWeb why={t('このページの書き込みはすべて Deployment web に対して行います。', 'Every write on this page targets Deployment web.')} />

      <Step n={1} title={t('resourceVersion と 409 Conflict', 'resourceVersion and 409 Conflict')} done={putOk}>
        <p className="text-sm text-slate-600">{t('① GET して手元にコピーを持つ → ② 別の誰かが書く → ③ 古いコピーで PUT する、の順に進めます。', '① GET a copy → ② someone else writes → ③ PUT your stale copy.')}</p>
        <HttpExchange
          spec={kubeSpec({ label: t('① Deployment web を GET', '① GET Deployment web'), path: kpath(RES.deployments, 'web') })}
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
              {t('手元のコピーの resourceVersion', 'resourceVersion of your copy')}: <code className="font-semibold">{snapRv}</code> · spec.replicas {snapshot.spec?.replicas}
            </div>
            <div className="mt-2 flex items-center gap-2">
              <Button small variant="secondary" disabled={otherBusy || !web} onClick={() => void someoneElse()}>
                {t('② 別の誰かが変更する', '② Someone else changes it')}
              </Button>
              <span className="text-xs text-slate-500">
                {t('fieldManager=someone-else で annotations.note を merge-patch する', 'merge-patches annotations.note with fieldManager=someone-else')}
              </span>
            </div>
            {otherEntry && (
              <div className="mt-1 text-xs text-slate-600">
                {t('サーバー上の resourceVersion は', 'The resourceVersion on the server is now')} <code>{responseJson<DeployJson>(otherEntry)?.metadata?.resourceVersion}</code> ({t('手元は', 'yours is')} <code>{snapRv}</code>)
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
                  )
                : t('まだ誰も書いていなければ 200 (版が一致する)。② を押してから送ると 409 になる', 'If nobody has written yet, 200 (versions match). Press ② first to get the 409')}
            </Expectation>
            <HttpExchange
              spec={kubeSpec({ label: t(`③ 手元のコピーで PUT (replicas ${putReplicas})`, `③ PUT your copy (replicas ${putReplicas})`), method: 'PUT', path: kpath(RES.deployments, 'web'), body: putBody, params: [FM_PLAYGROUND] })}
              runId={occ.runId}
              sendLabel={t('置き換え (PUT)', 'Replace (PUT)')}
              onResponse={(e) => {
                occ.finish(e);
                if ((e.response?.status ?? 0) < 300) setPutOk(true);
              }}
            />
            {occ.last && occ.last.entry.request?.method === 'PUT' && <ResultSummary entry={occ.last.entry} expectOk={!otherEntry} />}
            <p className="text-xs text-slate-500">
              {t(
                '409 を受けたら、正しいやり方は「① をもう一度 GET して最新の版に変更を載せ直し、もう一度 PUT」。① を送り直すと ③ のボディが新しい resourceVersion で作り直されるので、そのまま送れば 200 になる。',
                'After a 409 the right move is “GET ① again, re-apply your change to the latest version, PUT again”. Re-sending ① rebuilds ③’s body with the new resourceVersion, so sending it then returns 200.',
              )}
            </p>
          </>
        )}
        <h3 className="mt-2 text-sm font-semibold">{t('PATCH でも前提条件にできる', 'PATCH can use it as a precondition too')}</h3>
        <Expectation ok={false}>
          {t(
            '409 Conflict (PUT と同じメッセージ)。merge-patch のボディに metadata.resourceVersion を入れると「この版のときだけ適用して」という前提条件になる。版を入れない PATCH は前提条件なしで最新に適用される',
            '409 Conflict (same message as the PUT). Putting metadata.resourceVersion in a merge-patch body makes it a precondition: “apply only if it is still this version”. A PATCH without it applies to whatever is latest',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t('resourceVersion 付き merge-patch', 'merge-patch with resourceVersion'),
            method: 'PATCH',
            path: kpath(RES.deployments, 'web'),
            contentType: CT.merge,
            body: { metadata: { resourceVersion: snapRv || '1' }, spec: { replicas: 3 } },
            params: [FM_PLAYGROUND],
          })}
          runId={occ.runId}
          disabled={!web}
          sendLabel={t('PATCH (前提条件つき)', 'PATCH (with precondition)')}
          onResponse={occ.finish}
        />
        {occ.last && occ.last.entry.request?.method === 'PATCH' && occ.last.entry.from === 'browser' && <ResultSummary entry={occ.last.entry} expectOk={false} />}
      </Step>

      <Step n={2} title={t('PATCH の種類', 'PATCH types')}>
        <PresetButtons presets={PATCH_PRESETS} value={patchId} onChange={setPatchId} />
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
            params: [FM_PLAYGROUND, { ...DRY_RUN, hint: t('クラスタは変えずに結果だけ見る', 'See the result without changing the cluster') }],
          })}
          runId={patch.runId}
          disabled={!web}
          sendLabel={t('PATCH (dry-run)', 'PATCH (dry-run)')}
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

      <Step n={3} title={t('Server-Side Apply とフィールドの持ち主', 'Server-Side Apply and field owners')}>
        <p className="text-sm text-slate-600">
          {t(
            'Server-Side Apply では「自分が管理したいフィールドだけ」を書いた宣言を送ります。API サーバーはフィールドごとに持ち主 (manager) を記録し、他の持ち主と違う値を書こうとすると 409 で止めます。順に送ってみましょう。',
            'With Server-Side Apply you send a declaration holding only the fields you want to manage. The API server records an owner (manager) per field and stops you with a 409 when you try to write a different value to a field someone else owns. Send them in order.',
          )}
        </p>
        <PresetButtons presets={APPLY_PRESETS} value={applyId} onChange={setApplyId} />
        {web && (web.spec?.replicas ?? 3) !== 3 && (applyId === 'teamA' || applyId === 'teamB') && (
          <Callout kind="warn">
            {t(
              `いま web の spec.replicas は ${web.spec?.replicas} です。team-a の apply (3) は「値が違う」ので、すでに持ち主 (playground など) がいる spec.replicas と衝突して 409 になります。予想どおりに試すなら、先に下の「後片付け: web を 3 レプリカに戻す」で 3 にしてください。`,
              `web’s spec.replicas is ${web.spec?.replicas} right now. team-a’s apply (3) is a different value, so it conflicts with the existing owner of spec.replicas (playground, …) and returns 409. To follow the expected path, first set it to 3 with “Cleanup: scale web back to 3” below.`,
            )}
          </Callout>
        )}
        <Expectation ok={applyPreset.ok}>{tr(applyPreset.explain)}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: `apply web replicas=${applyPreset.replicas} (${applyPreset.manager ?? '—'})`, method: 'PATCH', path: kpath(RES.deployments, 'web'), contentType: CT.apply, body: applyBody, params: applyParams })}
          runId={apply.runId}
          disabled={!web}
          sendLabel={t('apply (PATCH)', 'Apply (PATCH)')}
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
        <p className="text-xs text-slate-500">
          {t(
            'k3s ではコントローラ・kubelet が同じプロセスなので、status を書いた manager は "k3s" (operation Update, subresource status) になる。playground は fieldManager=playground で作ったので "playground"。',
            'In k3s the controllers and kubelets share one process, so whoever wrote status shows as "k3s" (operation Update, subresource status). The playground created it with fieldManager=playground, hence "playground".',
          )}
        </p>
        <div className="flex items-center gap-2">
          <Button small variant="secondary" disabled={restoring || !web || web.spec?.replicas === 3} onClick={() => void restore()}>
            {t('replicas を 3 に戻す', 'Restore replicas to 3')}
          </Button>
          <span className="text-xs text-slate-500">
            {t('今の replicas', 'Current replicas')}: {web?.spec?.replicas ?? '—'}
          </span>
        </div>
        {apply.last && <ChangeFeed since={apply.last.since} kinds={['Deployment', 'ReplicaSet', 'Pod']} title={t('送ってから見えた変化', 'Changes seen since you sent')} />}
      </Step>

      <Step n={4} title={t('dry-run とフィールド検証', 'Dry-run and field validation')}>
        <PresetButtons presets={VALIDATION_PRESETS} value={valId} onChange={setValId} />
        <Expectation ok={valPreset.ok}>{tr(valPreset.explain)}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t(`${valManifest.metadata.name} を作成 (dry-run)`, `Create ${valManifest.metadata.name} (dry-run)`), method: 'POST', path: kpath(RES.deployments), body: valBody, params: [FM_PLAYGROUND, ...valParams] })}
          runId={val.runId}
          sendLabel={t('作成 (POST, dry-run)', 'Create (POST, dry-run)')}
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
                      uid={md.uid ?? '—'} resourceVersion={md.resourceVersion ?? t('(なし)', '(none)')}
                    </div>
                  )}
                  <div className="font-mono">Warning: {warning ?? t('(なし)', '(none)')}</div>
                </>
              );
            })()}
          </ResultSummary>
        )}
        {valPreset.id === 'dryRun' && (
          <>
            <p className="text-xs text-slate-600">{t('本当に保存されていないか、同じ名前を GET して確かめます。', 'Check that it really was not stored by GETting the same name.')}</p>
            <HttpExchange spec={kubeSpec({ label: t(`${valManifest.metadata.name} を GET`, `GET ${valManifest.metadata.name}`), path: kpath(RES.deployments, valManifest.metadata.name) })} runId={val.runId} onResponse={val.finish} />
            {val.last && val.last.entry.request?.method === 'GET' && (
              <ResultSummary entry={val.last.entry} expectOk={false}>
                {t('404 NotFound なら、dry-run は何も残していない', 'A 404 NotFound means the dry-run left nothing behind')}
              </ResultSummary>
            )}
          </>
        )}
      </Step>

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
              {[
                {
                  err: '409 Conflict "the object has been modified"',
                  cause: t('送った resourceVersion (PUT のボディ / PATCH の前提条件) が古い。間に誰かが書いた', 'The resourceVersion you sent (PUT body / PATCH precondition) is stale: someone wrote in between'),
                  fix: t('GET し直して変更を載せ直す。前提が要らないなら resourceVersion を入れずに PATCH', 'GET again and re-apply; PATCH without resourceVersion if you need no precondition'),
                },
                {
                  err: '409 Conflict "Apply failed with 2 conflicts"',
                  cause: t('apply しようとしたフィールドを別の manager が違う値で持っている', 'Another manager owns a field you apply, with a different value'),
                  fix: t('そのフィールドを宣言から外す、持ち主と調整する、または force=true で奪う', 'Drop the field from your declaration, coordinate with its owner, or take it with force=true'),
                },
                { err: '415 Unsupported Media Type', cause: t('PATCH の Content-Type が patch の種類でない', 'The PATCH Content-Type is not a patch type'), fix: t('merge-patch+json / strategic-merge-patch+json / json-patch+json / apply-patch+yaml', 'merge-patch+json / strategic-merge-patch+json / json-patch+json / apply-patch+yaml') },
                {
                  err: '422 "containers[0].image: Required value"',
                  cause: t('merge-patch は配列を丸ごと置き換えるので、書かなかった項目が消えた', 'merge-patch replaces lists whole, so the fields you left out disappeared'),
                  fix: t('strategic-merge-patch (name でマージ) か Server-Side Apply を使う', 'Use strategic-merge-patch (merges by name) or Server-Side Apply'),
                },
                { err: '422 "fieldManager: Required value"', cause: t('apply に fieldManager が無い', 'Apply without fieldManager'), fix: t('?fieldManager=<名前> を付ける', 'Add ?fieldManager=<name>') },
                { err: '400 "strict decoding error: unknown field"', cause: t('fieldValidation=Strict で、知らないフィールドがある (タイプミス)', 'fieldValidation=Strict and an unknown field (a typo)'), fix: t('フィールド名を直す (kubectl explain で確認)', 'Fix the field name (check with kubectl explain)') },
              ].map((r) => (
                <tr key={r.err} className="border-b border-slate-100 align-top">
                  <td className="py-1.5 pr-2 font-mono">{r.err}</td>
                  <td className="py-1.5 pr-2">{r.cause}</td>
                  <td className="py-1.5">{r.fix}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl -n demo replace -f web.json</code> — PUT ({t('ファイルの resourceVersion が古いと 409', '409 if the file’s resourceVersion is stale')})
          </li>
          <li>
            <code>kubectl -n demo patch deploy web --type=strategic|merge|json -p '…'</code> — {t('Step 2 の 3 種類', 'the three types of Step 2')}
          </li>
          <li>
            <code>kubectl apply --server-side --field-manager=team-a -f web.yaml</code> / <code>--force-conflicts</code> — {t('Step 3', 'Step 3')}
          </li>
          <li>
            <code>kubectl -n demo get deploy web --show-managed-fields -o yaml</code> — {t('managedFields を見る', 'see managedFields')}
          </li>
          <li>
            <code>kubectl create -f web.yaml --dry-run=server --validate=strict</code> — {t('Step 4', 'Step 4')}
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/basics/watch">{t('Watch と resourceVersion', 'Watch and resourceVersion')}</Link> — {t('同じ resourceVersion が watch のカーソルにもなる', 'the same resourceVersion is also the watch cursor')}
          </li>
          <li>
            <Link to="/basics/resources">{t('すべては API オブジェクト', 'Everything is an API object')}</Link> — {t('REST の規則と kubectl の対応', 'REST rules and their kubectl equivalents')}
          </li>
          <li>
            <Link to="/extend/controller">{t('自作コントローラ', 'A home-made controller')}</Link> — {t('コントローラは SSA (force=true) で子の Deployment を書く', 'the controller writes its child Deployment with SSA (force=true)')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
