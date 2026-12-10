import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { HttpExchange } from '../components/HttpExchange';
import { JsonView } from '../components/JsonView';
import { ResultSummary } from '../components/ResultSummary';
import { Badge, Button, Callout, Card, Expectation, Page, Section, Step } from '../components/ui';
import { getObject, listOf, useCluster, type K8sObject } from '../lib/cluster';
import { t, tr, type Text } from '../lib/i18n';
import { ACCEPT_TABLE, CT, kpath, kubeSpec, RES, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun } from '../lib/trace';

const CRD_NAME = 'websites.example.com';
const FIELD_MANAGER = { key: 'fieldManager', value: 'playground', hint: { ja: 'managedFields に記録される書き手の名前', en: 'The writer name recorded in managedFields' } as Text };

/** CRD websites.example.com。自作コントローラのページも同じものを (自分のファイルの中で) 作る */
function websiteCrdManifest(): Manifest {
  return {
    apiVersion: 'apiextensions.k8s.io/v1',
    kind: 'CustomResourceDefinition',
    metadata: { name: CRD_NAME },
    spec: {
      group: 'example.com',
      scope: 'Namespaced',
      names: { kind: 'Website', plural: 'websites', singular: 'website', shortNames: ['ws'] },
      versions: [
        {
          name: 'v1',
          served: true,
          storage: true,
          subresources: { status: {} },
          additionalPrinterColumns: [
            { name: 'Replicas', type: 'integer', jsonPath: '.spec.replicas' },
            { name: 'Ready', type: 'integer', jsonPath: '.status.readyReplicas' },
            { name: 'Phase', type: 'string', jsonPath: '.status.phase' },
          ],
          schema: {
            openAPIV3Schema: {
              type: 'object',
              properties: {
                spec: {
                  type: 'object',
                  required: ['message'],
                  properties: {
                    message: { type: 'string', maxLength: 40 },
                    replicas: { type: 'integer', minimum: 1, maximum: 5, default: 2 },
                  },
                },
                status: {
                  type: 'object',
                  properties: {
                    readyReplicas: { type: 'integer' },
                    phase: { type: 'string' },
                    url: { type: 'string' },
                    observedGeneration: { type: 'integer' },
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      ],
    },
  };
}

type CreatePreset = { id: string; ok: boolean; title: Text; explain: Text; name: string; spec: Record<string, unknown>; dryRun?: boolean; strict?: boolean };

const CREATE_PRESETS: CreatePreset[] = [
  {
    id: 'hello',
    ok: true,
    title: { ja: 'Website hello を作る', en: 'Create Website hello' },
    explain: {
      ja: '201 Created。spec.replicas を書いていないのに 2 が入って返る (スキーマの default)。metadata.generation は 1',
      en: '201 Created. spec.replicas comes back as 2 although you did not write it (the schema default). metadata.generation is 1',
    },
    name: 'hello',
    spec: { message: 'hello from a CR' },
  },
  {
    id: 'big',
    ok: false,
    title: { ja: 'replicas 10 (最大 5)', en: 'replicas 10 (max 5)' },
    explain: {
      ja: '422 Invalid "Website.example.com \"big\" is invalid: spec.replicas: Invalid value: 10: spec.replicas in body should be less than or equal to 5"',
      en: '422 Invalid "Website.example.com \"big\" is invalid: spec.replicas: Invalid value: 10: spec.replicas in body should be less than or equal to 5"',
    },
    name: 'big',
    spec: { message: 'too many', replicas: 10 },
  },
  {
    id: 'two',
    ok: false,
    title: { ja: 'replicas "two" (文字列)', en: 'replicas "two" (a string)' },
    explain: {
      ja: '422 Invalid "spec.replicas: Invalid value: \"string\": spec.replicas in body must be of type integer: \"string\""',
      en: '422 Invalid "spec.replicas: Invalid value: \"string\": spec.replicas in body must be of type integer: \"string\""',
    },
    name: 'two',
    spec: { message: 'wrong type', replicas: 'two' },
  },
  {
    id: 'nomsg',
    ok: false,
    title: { ja: 'message がない (必須)', en: 'No message (required)' },
    explain: {
      ja: '422 Invalid "Website.example.com \"nomsg\" is invalid: spec.message: Required value"',
      en: '422 Invalid "Website.example.com \"nomsg\" is invalid: spec.message: Required value"',
    },
    name: 'nomsg',
    spec: { replicas: 1 },
  },
  {
    id: 'color',
    ok: true,
    title: { ja: '知らないフィールド spec.color (既定)', en: 'Unknown field spec.color (default)' },
    explain: {
      ja: '201 だが応答ヘッダーに Warning: unknown field "spec.color"。フィールドは捨てられる (pruning)。ここでは dryRun=All なので保存はされない',
      en: '201, but the response carries Warning: unknown field "spec.color" and the field is dropped (pruning). dryRun=All here, so nothing is stored',
    },
    name: 'colorful',
    spec: { message: 'with a color', color: 'red' },
    dryRun: true,
  },
  {
    id: 'strict',
    ok: false,
    title: { ja: 'spec.color + fieldValidation=Strict', en: 'spec.color + fieldValidation=Strict' },
    explain: {
      ja: '400 BadRequest "Website in version \"v1\" cannot be handled as a Website: strict decoding error: unknown field \"spec.color\""',
      en: '400 BadRequest "Website in version \"v1\" cannot be handled as a Website: strict decoding error: unknown field \"spec.color\""',
    },
    name: 'colorful',
    spec: { message: 'with a color', color: 'red' },
    strict: true,
  },
];

type StatusPreset = { id: string; title: Text; explain: Text; sub?: string; body: Record<string, unknown> };

const STATUS_PRESETS: StatusPreset[] = [
  {
    id: 'main',
    title: { ja: '本体に status を書く', en: 'Write status via the main resource' },
    explain: {
      ja: '200 だが status.phase は Hacked にならない。status サブリソースがある CRD では、本体への書き込みの status は無視される',
      en: '200, but status.phase does not become Hacked. With the status subresource, status in a write to the main resource is ignored',
    },
    body: { status: { phase: 'Hacked' } },
  },
  {
    id: 'status',
    title: { ja: '…/status に status を書く', en: 'Write status via …/status' },
    explain: {
      ja: '200 で status が変わる (phase Ready, readyReplicas 2)。generation は変わらない (status は「あるべき姿」ではないので)',
      en: '200 and status changes (phase Ready, readyReplicas 2). generation does not change (status is not the desired state)',
    },
    sub: 'status',
    body: { status: { phase: 'Ready', readyReplicas: 2 } },
  },
  {
    id: 'spec',
    title: { ja: '…/status で spec を書く', en: 'Write spec via …/status' },
    explain: {
      ja: '200 だが spec.message は変わらない。/status への書き込みでは status 以外は無視される',
      en: '200, but spec.message does not change. A write to /status ignores everything except status',
    },
    sub: 'status',
    body: { spec: { message: 'changed via status' } },
  },
];

function WebsiteCard({ w }: { w: K8sObject }) {
  const spec = w.spec ?? {};
  return (
    <div className="rounded-md border border-slate-200 p-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono font-semibold">Website {w.metadata.name}</span>
        <Badge color="indigo">generation {w.metadata.generation ?? '—'}</Badge>
        <Badge>replicas {String(spec.replicas ?? '—')}</Badge>
        <Badge color={w.status?.phase ? 'green' : 'slate'}>phase {w.status?.phase ?? '—'}</Badge>
        <Badge>ready {w.status?.readyReplicas ?? '—'}</Badge>
      </div>
      <div className="mt-1 font-mono text-slate-600">message: {String(spec.message ?? '—')}</div>
    </div>
  );
}

export function Crd() {
  const cluster = useCluster();
  const before = useRun();
  const crdRun = useRun();
  const disco = useRun();
  const create = useRun();
  const [createId, setCreateId] = useState('hello');
  const [createOk, setCreateOk] = useState(true);
  const status = useRun();
  const [statusId, setStatusId] = useState('main');
  const table = useRun();
  const del = useRun();

  const crd = getObject(cluster, 'CustomResourceDefinition', CRD_NAME);
  const established = crd?.status?.conditions?.find((c) => c.type === 'Established')?.status === 'True';
  const websites = listOf(cluster, 'Website');
  const hello = getObject(cluster, 'Website', 'hello');
  const cp = CREATE_PRESETS.find((p) => p.id === createId) ?? CREATE_PRESETS[0];
  const sp = STATUS_PRESETS.find((p) => p.id === statusId) ?? STATUS_PRESETS[0];

  const createParams = [
    { ...FIELD_MANAGER, hint: tr(FIELD_MANAGER.hint) },
    ...(cp.dryRun ? [{ key: 'dryRun', value: 'All', hint: t('検証だけして保存しない', 'Validate but do not store') }] : []),
    ...(cp.strict ? [{ key: 'fieldValidation', value: 'Strict', hint: t('知らないフィールドを警告ではなくエラーにする', 'Turn unknown fields into an error instead of a warning') }] : []),
  ];

  return (
    <Page
      title={t('CRD: 自分のリソース型', 'CRDs: your own resource type')}
      lead={t(
        <>
          <p>
            Deployment も Pod も、API サーバーから見れば「スキーマのある JSON をパスに保存するもの」です。CustomResourceDefinition (CRD) を 1 つ POST すると、<strong>同じ形の API</strong> (GET / LIST / WATCH / PATCH、検証、既定値、status サブリソース、kubectl get の表) が自分の型にも生えます。
          </p>
          <p>このページでは Website という型を作り、検証と status の分離を本物のリクエストで確かめます。動かす係 (コントローラ) は次のページで作ります。</p>
        </>,
        <>
          <p>
            To the API server, a Deployment or a Pod is just “schema-checked JSON stored at a path”. POST one CustomResourceDefinition (CRD) and your own type gets <strong>the same API</strong>: GET / LIST / WATCH / PATCH, validation, defaults, a status subresource and kubectl get tables.
          </p>
          <p>On this page you create a Website type and check validation and the status split with real requests. The thing that makes it run (a controller) comes on the next page.</p>
        </>,
      )}
    >
      <Step n={1} title={t('まだない型を GET する', 'GET a type that does not exist yet')} done={!!before.last}>
        <Expectation ok={false}>
          {t(
            '404 で、本文は JSON の Status ではなくただのテキスト "404 page not found"。API サーバーが知らないグループ (example.com) へのパスは、リソースの話になる前に「そんなパスはない」で終わる',
            '404, and the body is not a JSON Status but plain text "404 page not found". A path in a group the API server does not know (example.com) ends as “no such path” before it is about resources at all',
          )}
        </Expectation>
        {crd && <Callout kind="info">{t('CRD はもう登録済みなので、いま送ると 200 で Website の一覧が返ります。', 'The CRD is already registered, so sending now returns 200 with a Website list.')}</Callout>}
        <HttpExchange spec={kubeSpec({ label: t('Website を LIST (CRD 登録前)', 'LIST Websites (before the CRD)'), path: kpath(RES.websites) })} runId={before.runId} onResponse={before.finish} />
        {before.last && <ResultSummary entry={before.last.entry} expectOk={false} />}
      </Step>

      <Step n={2} title={t('CRD を登録する (POST)', 'Register the CRD (POST)')} done={established}>
        <Expectation ok>
          {t(
            '201 Created。0.5 秒もしないうちに conditions が NamesAccepted True (NoConflicts "no conflicts found") と Established True (InitialNamesAccepted "the initial names have been accepted") になり、/apis/example.com/v1 が使えるようになる',
            '201 Created. Within 0.5 s the conditions become NamesAccepted True (NoConflicts "no conflicts found") and Established True (InitialNamesAccepted "the initial names have been accepted"), and /apis/example.com/v1 starts working',
          )}
        </Expectation>
        <ul className="list-disc space-y-1 pl-5 text-xs text-slate-600">
          <li>{t('names: kind Website / plural websites (URL に入る) / singular website / shortNames ws (kubectl get ws)', 'names: kind Website / plural websites (in the URL) / singular website / shortNames ws (kubectl get ws)')}</li>
          <li>{t('schema: spec.message は 40 文字までの必須文字列、spec.replicas は 1〜5 の整数で既定値 2', 'schema: spec.message is a required string of up to 40 chars, spec.replicas an integer 1–5 defaulting to 2')}</li>
          <li>{t('subresources.status: status を別の入口 (…/status) に分ける。additionalPrinterColumns: kubectl get の列', 'subresources.status: status gets its own entry point (…/status). additionalPrinterColumns: the kubectl get columns')}</li>
          <li>{t('status に observedGeneration / message / url もあるのは、次のページのコントローラが書くため', 'status also has observedGeneration / message / url because the controller on the next page writes them')}</li>
        </ul>
        <HttpExchange
          spec={kubeSpec({ label: t(`CRD ${CRD_NAME} を作成`, `Create CRD ${CRD_NAME}`), method: 'POST', path: kpath(RES.crds), params: [{ ...FIELD_MANAGER, hint: tr(FIELD_MANAGER.hint) }], body: websiteCrdManifest() })}
          runId={crdRun.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={crdRun.finish}
        />
        {crdRun.last && <ResultSummary entry={crdRun.last.entry} expectOk />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t(`CustomResourceDefinition ${CRD_NAME} (ライブ)`, `CustomResourceDefinition ${CRD_NAME} (live)`)}</h3>
          {crd ? (
            <table className="w-full text-xs">
              <tbody>
                {(crd.status?.conditions ?? []).map((c) => (
                  <tr key={c.type} className="border-b border-slate-100 align-top">
                    <td className="w-40 py-1 pr-2 font-mono font-semibold">{c.type}</td>
                    <td className="w-16 py-1 pr-2">
                      <Badge color={c.status === 'True' ? 'green' : c.status === 'False' ? 'red' : 'amber'}>{c.status}</Badge>
                    </td>
                    <td className="w-44 py-1 pr-2 font-mono">{c.reason}</td>
                    <td className="py-1 text-slate-600">{c.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-xs text-slate-500">{t('まだありません。', 'Not there yet.')}</p>
          )}
        </Card>
        <p className="text-sm text-slate-600">{t('登録したら、ディスカバリ (API の目次) にも載ったことを確かめます。', 'Once registered, check that discovery (the API’s table of contents) lists it.')}</p>
        <Expectation ok>{t('200 の APIResourceList。resources に websites と websites/status が並ぶ', '200 APIResourceList, with websites and websites/status in resources')}</Expectation>
        <HttpExchange spec={kubeSpec({ label: t('example.com/v1 のディスカバリ', 'Discovery for example.com/v1'), path: '/apis/example.com/v1' })} runId={disco.runId} onResponse={disco.finish} />
        {disco.last && <ResultSummary entry={disco.last.entry} expectOk />}
      </Step>

      <Step n={3} title={t('Website を作る (検証と既定値)', 'Create a Website (validation and defaults)')} done={!!hello}>
        <div className="flex flex-wrap gap-2">
          {CREATE_PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === createId ? 'primary' : 'secondary'} onClick={() => setCreateId(p.id)}>
              {p.ok ? '✅' : '❌'} {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok={cp.ok}>{tr(cp.explain)}</Expectation>
        {!established && <Callout kind="warn">{t('先に Step 2 で CRD を登録してください (いまは 404 になります)。', 'Register the CRD in Step 2 first (it is a 404 right now).')}</Callout>}
        <HttpExchange
          spec={kubeSpec({
            label: t(`Website ${cp.name} を作成`, `Create Website ${cp.name}`),
            method: 'POST',
            path: kpath(RES.websites),
            params: createParams,
            body: { apiVersion: 'example.com/v1', kind: 'Website', metadata: { name: cp.name }, spec: cp.spec },
          })}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)')}
          onResponse={(e) => {
            setCreateOk(cp.ok);
            create.finish(e);
          }}
        />
        {create.last && (
          <ResultSummary entry={create.last.entry} expectOk={createOk}>
            {t('検証はスキーマ (openAPIV3Schema) から API サーバーが行う。検証のためのコードは 1 行も書いていない。', 'The API server validates from the schema (openAPIV3Schema). You wrote no validation code at all.')}
          </ResultSummary>
        )}
        {websites.length > 0 && (
          <div className="space-y-2">
            {websites.map((w) => (
              <WebsiteCard key={w.metadata.name} w={w} />
            ))}
          </div>
        )}
      </Step>

      <Step n={4} title={t('spec と status を分ける (status サブリソース)', 'Separate spec and status (the status subresource)')}>
        <div className="flex flex-wrap gap-2">
          {STATUS_PRESETS.map((p) => (
            <Button key={p.id} small variant={p.id === statusId ? 'primary' : 'secondary'} onClick={() => setStatusId(p.id)}>
              ✅ {tr(p.title)}
            </Button>
          ))}
        </div>
        <Expectation ok>{tr(sp.explain)}</Expectation>
        {!hello && <Callout kind="info">{t('先に Step 3 で Website hello を作ってください。', 'Create Website hello in Step 3 first.')}</Callout>}
        <HttpExchange
          spec={kubeSpec({
            label: t(`Website hello${sp.sub ? '/status' : ''} を PATCH`, `PATCH Website hello${sp.sub ? '/status' : ''}`),
            method: 'PATCH',
            path: kpath(RES.websites, 'hello', sp.sub),
            contentType: CT.merge,
            params: [{ ...FIELD_MANAGER, hint: tr(FIELD_MANAGER.hint) }],
            body: sp.body,
          })}
          runId={status.runId}
          disabled={!hello}
          sendLabel={t('PATCH', 'PATCH')}
          onResponse={status.finish}
        />
        {status.last && <ResultSummary entry={status.last.entry} expectOk />}
        {hello && (
          <div className="grid gap-3 md:grid-cols-2">
            <WebsiteCard w={hello} />
            <JsonView value={{ generation: hello.metadata.generation, spec: hello.spec, status: hello.status }} />
          </div>
        )}
        <p className="text-xs text-slate-600">
          {t(
            'なぜ分けるのか: spec は人が書く「あるべき姿」、status はコントローラが書く「観測した現実」。入口が別なので、RBAC で「status だけ書ける」権限を作れ、人の書き込みとコントローラの書き込みがぶつからない。generation は spec が変わったときだけ増えるので、コントローラは「自分の status 更新」と「人の変更」を見分けられる。',
            'Why split them: spec is the desired state people write, status is the observed reality a controller writes. Separate entry points let RBAC grant “status only”, and keep human and controller writes from colliding. generation only grows when spec changes, so a controller can tell its own status updates from human changes.',
          )}
        </p>
        {status.last && <ChangeFeed since={status.last.since} kinds={['Website']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent')} />}
      </Step>

      <Step n={5} title={t('kubectl get の表 (Table)', 'The kubectl get table')} done={!!table.last}>
        <Expectation ok>
          {t(
            '200 の kind Table。columnDefinitions は Name, Replicas, Ready, Phase (CRD の additionalPrinterColumns)。kubectl get ws もこの表を表示するだけなので、CRD を登録した直後から使える',
            '200 kind Table. columnDefinitions are Name, Replicas, Ready, Phase (the CRD’s additionalPrinterColumns). kubectl get ws just prints this table, so it works right after the CRD is registered',
          )}
        </Expectation>
        <HttpExchange spec={kubeSpec({ label: t('Website を表で LIST', 'LIST Websites as a Table'), path: kpath(RES.websites), accept: ACCEPT_TABLE })} runId={table.runId} onResponse={table.finish} />
        {table.last && <ResultSummary entry={table.last.entry} expectOk />}
      </Step>

      <Callout kind="warn" title={t('まだ何も動いていない', 'Nothing runs it yet')}>
        {t(
          <>
            Website hello を作っても Deployment も Pod も現れません。API サーバーは保存と検証をするだけで、「Website があるなら Deployment を用意する」差を埋める係がまだいないからです。それを作るのが <Link to="/extend/controller">自作コントローラ</Link> です。
          </>,
          <>
            Creating Website hello brings no Deployment and no Pods. The API server only stores and validates; nobody yet closes the gap “a Website exists, so a Deployment should too”. Building that is <Link to="/extend/controller">a home-made controller</Link>.
          </>,
        )}
      </Callout>

      <Section title={t('CRD を消す', 'Delete the CRD')}>
        <Expectation ok>
          {t(
            '200。CRD を消すと、その型のオブジェクト (すべての Website) も一緒に消える。自作コントローラのページでも使うので、試し終わってから',
            '200. Deleting the CRD deletes every object of that type (all Websites) as well. The controller page uses it too, so do this when you are done',
          )}
        </Expectation>
        {websites.length > 0 && (
          <Callout kind="danger">{t(`いま Website が ${websites.length} 個あります。すべて消えます。`, `There are ${websites.length} Websites now. All of them will be deleted.`)}</Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`CRD ${CRD_NAME} を削除`, `Delete CRD ${CRD_NAME}`), method: 'DELETE', path: kpath(RES.crds, CRD_NAME) })}
          runId={del.runId}
          disabled={!crd}
          sendLabel={t('CRD を削除', 'Delete the CRD')}
          onResponse={del.finish}
        />
        {del.last && <ResultSummary entry={del.last.entry} expectOk />}
      </Section>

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
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">404 page not found</td>
                <td className="py-1.5 pr-2">{t('グループ example.com を API サーバーが知らない (CRD がない)', 'The API server does not know the group example.com (no CRD)')}</td>
                <td className="py-1.5">{t('CRD を登録し、Established になるのを待つ', 'Register the CRD and wait for Established')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">422 should be less than or equal to 5</td>
                <td className="py-1.5 pr-2">{t('スキーマの maximum を超えた', 'Above the schema maximum')}</td>
                <td className="py-1.5">{t('1〜5 にする', 'Use 1–5')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">422 must be of type integer</td>
                <td className="py-1.5 pr-2">{t('型が違う ("two" は文字列)', 'Wrong type ("two" is a string)')}</td>
                <td className="py-1.5">{t('数値で書く', 'Write a number')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">422 spec.message: Required value</td>
                <td className="py-1.5 pr-2">{t('required のフィールドがない', 'A required field is missing')}</td>
                <td className="py-1.5">{t('spec.message を書く', 'Write spec.message')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">400 strict decoding error</td>
                <td className="py-1.5 pr-2">{t('fieldValidation=Strict で知らないフィールドがあった (既定なら Warning を付けて捨てる)', 'An unknown field with fieldValidation=Strict (by default it is dropped with a Warning)')}</td>
                <td className="py-1.5">{t('綴りを直すか、スキーマにフィールドを足す', 'Fix the spelling, or add the field to the schema')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl')}>
        <ul>
          <li>
            <code>kubectl get crd websites.example.com -o yaml</code> — {t('conditions と schema', 'conditions and schema')}
          </li>
          <li>
            <code>kubectl api-resources --api-group=example.com</code> — {t('ディスカバリに載った型', 'the type as listed in discovery')}
          </li>
          <li>
            <code>kubectl -n demo get ws</code> / <code>kubectl -n demo get website hello -o yaml</code>
          </li>
          <li>
            <code>kubectl explain website.spec</code> — {t('スキーマから説明が出る', 'documentation generated from the schema')}
          </li>
          <li>
            <code>kubectl -n demo patch website hello --subresource=status --type=merge -p '{'{"status":{"phase":"Ready"}}'}'</code>
          </li>
        </ul>
      </Callout>

      <Callout kind="info" title={t('関連ページ', 'Related pages')}>
        <ul>
          <li>
            <Link to="/extend/controller">{t('自作コントローラ', 'A home-made controller')}</Link> — {t('Website を実際に動かす', 'Make Websites actually run')}
          </li>
          <li>
            <Link to="/basics/resources">{t('API リソース', 'API resources')}</Link> — {t('どの型も同じ形のパスとオブジェクト', 'Every type has the same shape of path and object')}
          </li>
          <li>
            <Link to="/basics/writes">{t('書き込みの種類', 'Kinds of writes')}</Link> — {t('dryRun / fieldValidation / PATCH の種類', 'dryRun / fieldValidation / patch types')}
          </li>
          <li>
            <Link to="/access/rbac">{t('認証と認可 (RBAC)', 'Authentication and RBAC')}</Link> — {t('websites/status にだけ権限を付ける', 'Grant permission on websites/status only')}
          </li>
        </ul>
      </Callout>
    </Page>
  );
}
