import { useState } from 'react';
import { ChangeFeed } from '../components/ChangeFeed';
import { HttpExchange } from '../components/HttpExchange';
import { JsonView } from '../components/JsonView';
import { ResultSummary } from '../components/ResultSummary';
import { Badge, Callout, Card, Expectation, FieldList, Page, Points, PresetPicker, Related, Section, Step } from '../components/ui';
import { getObject, listOf, useCluster, type K8sObject } from '../lib/cluster';
import { t, tr, type Text } from '../lib/i18n';
import { ACCEPT_TABLE, CT, kpath, kubeSpec, RES, type Manifest } from '../lib/kube';
import { Link } from '../lib/router';
import { useRun } from '../lib/trace';

const CRD_NAME = 'websites.example.com';
const FIELD_MANAGER = { key: 'fieldManager', value: 'playground', hint: { ja: 'managedFields に記録される書き手の名前', en: 'The writer name recorded in managedFields', 'zh-CN': 'managedFields 中记录的写入者名称' } as Text };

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
    title: { ja: 'Website hello を作る', en: 'Create Website hello', 'zh-CN': '创建 Website hello' },
    explain: {
      ja: '201 Created。spec.replicas を書いていないのに 2 が入って返る (スキーマの default)。metadata.generation は 1',
      en: '201 Created. spec.replicas comes back as 2 although you did not write it (the schema default). metadata.generation is 1',
      'zh-CN': '201 Created。请求中未写 spec.replicas，响应中却包含 2，该值来自模式中的默认值。metadata.generation 为 1。',
    },
    name: 'hello',
    spec: { message: 'hello from a CR' },
  },
  {
    id: 'big',
    ok: false,
    title: { ja: 'replicas 10 (最大 5)', en: 'replicas 10 (max 5)', 'zh-CN': 'replicas 为 10（最大 5）' },
    explain: {
      ja: '422 Invalid "Website.example.com \"big\" is invalid: spec.replicas: Invalid value: 10: spec.replicas in body should be less than or equal to 5"',
      en: '422 Invalid "Website.example.com \"big\" is invalid: spec.replicas: Invalid value: 10: spec.replicas in body should be less than or equal to 5"',
      'zh-CN': '422 Invalid "Website.example.com \"big\" is invalid: spec.replicas: Invalid value: 10: spec.replicas in body should be less than or equal to 5"',
    },
    name: 'big',
    spec: { message: 'too many', replicas: 10 },
  },
  {
    id: 'two',
    ok: false,
    title: { ja: 'replicas "two" (文字列)', en: 'replicas "two" (a string)', 'zh-CN': 'replicas 为 "two"（字符串）' },
    explain: {
      ja: '422 Invalid "spec.replicas: Invalid value: \"string\": spec.replicas in body must be of type integer: \"string\""',
      en: '422 Invalid "spec.replicas: Invalid value: \"string\": spec.replicas in body must be of type integer: \"string\""',
      'zh-CN': '422 Invalid "spec.replicas: Invalid value: \"string\": spec.replicas in body must be of type integer: \"string\""',
    },
    name: 'two',
    spec: { message: 'wrong type', replicas: 'two' },
  },
  {
    id: 'nomsg',
    ok: false,
    title: { ja: 'message がない (必須)', en: 'No message (required)', 'zh-CN': '缺少 message（必填）' },
    explain: {
      ja: '422 Invalid "Website.example.com \"nomsg\" is invalid: spec.message: Required value"',
      en: '422 Invalid "Website.example.com \"nomsg\" is invalid: spec.message: Required value"',
      'zh-CN': '422 Invalid "Website.example.com \"nomsg\" is invalid: spec.message: Required value"',
    },
    name: 'nomsg',
    spec: { replicas: 1 },
  },
  {
    id: 'color',
    ok: true,
    title: { ja: '知らないフィールド spec.color (既定)', en: 'Unknown field spec.color (default)', 'zh-CN': '未知字段 spec.color（默认行为）' },
    explain: {
      ja: '201 だが応答ヘッダーに Warning: unknown field "spec.color"。フィールドは捨てられる (pruning)。ここでは dryRun=All なので保存はされない',
      en: '201, but the response carries Warning: unknown field "spec.color" and the field is dropped (pruning). dryRun=All here, so nothing is stored',
      'zh-CN': '201，但响应头包含 Warning: unknown field "spec.color"，该字段已被丢弃（pruning）。本页使用 dryRun=All，因此不会保存。',
    },
    name: 'colorful',
    spec: { message: 'with a color', color: 'red' },
    dryRun: true,
  },
  {
    id: 'strict',
    ok: false,
    title: { ja: 'spec.color + fieldValidation=Strict', en: 'spec.color + fieldValidation=Strict', 'zh-CN': 'spec.color + fieldValidation=Strict' },
    explain: {
      ja: '400 BadRequest "Website in version \"v1\" cannot be handled as a Website: strict decoding error: unknown field \"spec.color\""',
      en: '400 BadRequest "Website in version \"v1\" cannot be handled as a Website: strict decoding error: unknown field \"spec.color\""',
      'zh-CN': '400 BadRequest "Website in version \"v1\" cannot be handled as a Website: strict decoding error: unknown field \"spec.color\""',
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
    title: { ja: '本体に status を書く', en: 'Write status via the main resource', 'zh-CN': '通过主资源写入 status' },
    explain: {
      ja: '200 だが status.phase は Hacked にならない。status サブリソースがある CRD では、本体への書き込みの status は無視される',
      en: '200, but status.phase does not become Hacked. With the status subresource, status in a write to the main resource is ignored',
      'zh-CN': '200，但 status.phase 不会变为 Hacked。对于具有 status 子资源的 CRD，通过主资源写入的 status 会被忽略。',
    },
    body: { status: { phase: 'Hacked' } },
  },
  {
    id: 'status',
    title: { ja: '…/status に status を書く', en: 'Write status via …/status', 'zh-CN': '通过 …/status 写入 status' },
    explain: {
      ja: '200 で status が変わる (phase Ready, readyReplicas 2)。generation は変わらない (status は「あるべき姿」ではないので)',
      en: '200 and status changes (phase Ready, readyReplicas 2). generation does not change (status is not the desired state)',
      'zh-CN': '返回 200，status 发生变化（phase 为 Ready，readyReplicas 为 2）。generation 不变，因为 status 不是期望状态。',
    },
    sub: 'status',
    body: { status: { phase: 'Ready', readyReplicas: 2 } },
  },
  {
    id: 'spec',
    title: { ja: '…/status で spec を書く', en: 'Write spec via …/status', 'zh-CN': '通过 …/status 写入 spec' },
    explain: {
      ja: '200 だが spec.message は変わらない。/status への書き込みでは status 以外は無視される',
      en: '200, but spec.message does not change. A write to /status ignores everything except status',
      'zh-CN': '200，但 spec.message 不变。向 /status 写入时，除 status 外的内容都会被忽略。',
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
        <Badge>{t('ready', 'ready', '就绪')} {w.status?.readyReplicas ?? '—'}</Badge>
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
    ...(cp.dryRun ? [{ key: 'dryRun', value: 'All', hint: t('検証だけして保存しない', 'Validate but do not store', '仅校验，不保存') }] : []),
    ...(cp.strict ? [{ key: 'fieldValidation', value: 'Strict', hint: t('知らないフィールドを警告ではなくエラーにする', 'Turn unknown fields into an error instead of a warning', '将未知字段从警告改为错误') }] : []),
  ];

  return (
    <Page
      title={t('CRD: 自分のリソース型', 'CRDs: your own resource type', '自定义资源定义（CRD）')}
      lead={t(
        <>
          <p>Deployment も Pod も、API サーバーから見れば「スキーマのある JSON をパスに保存するもの」です。CustomResourceDefinition (CRD) を 1 つ POST すると、<strong>同じ形の API</strong> が自分の型にも生えます。</p>
          <ul>
            <li>GET / LIST / WATCH / PATCH</li>
            <li>検証、既定値</li>
            <li>status サブリソース</li>
            <li>kubectl get の表</li>
          </ul>
          <p>このページでは Website という型を作り、検証と status の分離を本物のリクエストで確かめます。動かす係 (コントローラ) は次のページで作ります。</p>
        </>,
        <>
          <p>To the API server, a Deployment or a Pod is just “schema-checked JSON stored at a path”. POST one CustomResourceDefinition (CRD) and your own type gets <strong>the same API</strong>:</p>
          <ul>
            <li>GET / LIST / WATCH / PATCH</li>
            <li>validation, defaults</li>
            <li>a status subresource</li>
            <li>kubectl get tables</li>
          </ul>
          <p>On this page you create a Website type and check validation and the status split with real requests. The thing that makes it run (a controller) comes on the next page.</p>
        </>,
        <>
          <p>API 服务器按模式校验 Deployment 和 Pod 的 JSON，再将对象存入对应路径。使用 POST 注册 CustomResourceDefinition（CRD）后，自定义类型就能使用<strong>同样的 API 能力</strong>。</p>
          <ul>
            <li>GET / LIST / WATCH / PATCH</li>
            <li>校验、默认值</li>
            <li>status 子资源</li>
            <li>kubectl get 表格</li>
          </ul>
          <p>创建 Website 类型后，发送实际请求，观察字段校验以及 status 如何独立写入。下一页会添加控制器，使 Website 按声明运行。</p>
        </>,
      )}
    >
      <Step n={1} title={t('まだない型を GET する', 'GET a type that does not exist yet', '对尚未注册的类型发送 GET 请求')} done={!!before.last}>
        <Expectation ok={false}>
          {t(
            '404 で、本文は JSON の Status ではなくただのテキスト "404 page not found"。API サーバーが知らないグループ (example.com) へのパスは、リソースの話になる前に「そんなパスはない」で終わる',
            '404, and the body is not a JSON Status but plain text "404 page not found". A path in a group the API server does not know (example.com) ends as “no such path” before it is about resources at all',
            '404。API 服务器尚未注册 example.com 组，因此找不到对应的 API 路径。响应体为纯文本 "404 page not found"。',
          )}
        </Expectation>
        {crd && <Callout kind="info">{t('CRD はもう登録済みなので、いま送ると 200 で Website の一覧が返ります。', 'The CRD is already registered, so sending now returns 200 with a Website list.', 'CRD 已注册。现在发送请求会返回 200 和 Website 列表。')}</Callout>}
        <HttpExchange spec={kubeSpec({ label: t('Website を LIST (CRD 登録前)', 'LIST Websites (before the CRD)', '列出 Website（CRD 注册前）'), path: kpath(RES.websites) })} runId={before.runId} onResponse={before.finish} />
        {before.last && <ResultSummary entry={before.last.entry} expectOk={false} />}
      </Step>

      <Step n={2} title={t('CRD を登録する (POST)', 'Register the CRD (POST)', '注册 CRD（POST）')} done={established}>
        <Expectation ok>
          {t(
            '201 Created。0.5 秒もしないうちに conditions が NamesAccepted True (NoConflicts "no conflicts found") と Established True (InitialNamesAccepted "the initial names have been accepted") になり、/apis/example.com/v1 が使えるようになる',
            '201 Created. Within 0.5 s the conditions become NamesAccepted True (NoConflicts "no conflicts found") and Established True (InitialNamesAccepted "the initial names have been accepted"), and /apis/example.com/v1 starts working',
            '201 Created。不到 0.5 秒，conditions 变为 NamesAccepted True（NoConflicts "no conflicts found"）和 Established True（InitialNamesAccepted "the initial names have been accepted"），/apis/example.com/v1 随即可用。',
          )}
        </Expectation>
        <Points
          items={[
            t('names: kind Website / plural websites (URL に入る) / singular website / shortNames ws (kubectl get ws)', 'names: kind Website / plural websites (in the URL) / singular website / shortNames ws (kubectl get ws)', 'names：kind Website、plural websites（用于 URL）、singular website、shortNames ws（kubectl get ws）'),
            t('schema: spec.message は 40 文字までの必須文字列、spec.replicas は 1〜5 の整数で既定値 2', 'schema: spec.message is a required string of up to 40 chars, spec.replicas an integer 1–5 defaulting to 2', 'schema：spec.message 为最长 40 个字符的必填字符串，spec.replicas 为 1 至 5 的整数，默认值为 2'),
            t('subresources.status: status を別の入口 (…/status) に分ける。additionalPrinterColumns: kubectl get の列', 'subresources.status: status gets its own entry point (…/status). additionalPrinterColumns: the kubectl get columns', 'subresources.status 为 status 提供独立入口（…/status）。additionalPrinterColumns 定义 kubectl get 显示的列。'),
            t('status に observedGeneration / message / url もあるのは、次のページのコントローラが書くため', 'status also has observedGeneration / message / url because the controller on the next page writes them', 'status 中还包含 observedGeneration、message 和 url，供下一页的控制器写入。'),
          ]}
        />
        <HttpExchange
          spec={kubeSpec({ label: t(`CRD ${CRD_NAME} を作成`, `Create CRD ${CRD_NAME}`, `创建 CRD ${CRD_NAME}`), method: 'POST', path: kpath(RES.crds), params: [{ ...FIELD_MANAGER, hint: tr(FIELD_MANAGER.hint) }], body: websiteCrdManifest() })}
          runId={crdRun.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={crdRun.finish}
        />
        {crdRun.last && <ResultSummary entry={crdRun.last.entry} expectOk />}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t(`CustomResourceDefinition ${CRD_NAME} (ライブ)`, `CustomResourceDefinition ${CRD_NAME} (live)`, `CustomResourceDefinition ${CRD_NAME}（实时）`)}</h3>
          {crd ? (
            <FieldList
              rows={(crd.status?.conditions ?? []).map((c) => ({
                term: c.type,
                desc: c.message,
                meta: (
                  <>
                    <Badge color={c.status === 'True' ? 'green' : c.status === 'False' ? 'red' : 'amber'}>{c.status}</Badge> <span className="font-mono">{c.reason}</span>
                  </>
                ),
              }))}
            />
          ) : (
            <p className="text-xs text-slate-500">{t('まだありません。', 'Not there yet.', '尚未创建。')}</p>
          )}
        </Card>
        <p className="text-sm text-slate-600">{t('登録したら、ディスカバリ (API の目次) にも載ったことを確かめます。', 'Once registered, check that discovery (the API’s table of contents) lists it.', '注册后，确认 API 发现（API 目录）中也列出了该类型。')}</p>
        <Expectation ok>{t('200 の APIResourceList。resources に websites と websites/status が並ぶ', '200 APIResourceList, with websites and websites/status in resources', '200 APIResourceList，resources 中包含 websites 和 websites/status。')}</Expectation>
        <HttpExchange spec={kubeSpec({ label: t('example.com/v1 のディスカバリ', 'Discovery for example.com/v1', 'example.com/v1 的 API 发现'), path: '/apis/example.com/v1' })} runId={disco.runId} onResponse={disco.finish} />
        {disco.last && <ResultSummary entry={disco.last.entry} expectOk />}
      </Step>

      <Step n={3} title={t('Website を作る (検証と既定値)', 'Create a Website (validation and defaults)', '创建 Website（校验与默认值）')} done={!!hello}>
        <PresetPicker presets={CREATE_PRESETS} value={createId} onChange={setCreateId} />
        <Expectation ok={cp.ok}>{tr(cp.explain)}</Expectation>
        {!established && <Callout kind="warn">{t('先に Step 2 で CRD を登録してください (いまは 404 になります)。', 'Register the CRD in Step 2 first (it is a 404 right now).', '请先在第 2 步注册 CRD。注册前，请求会返回 404。')}</Callout>}
        <HttpExchange
          spec={kubeSpec({
            label: t(`Website ${cp.name} を作成`, `Create Website ${cp.name}`, `创建 Website ${cp.name}`),
            method: 'POST',
            path: kpath(RES.websites),
            params: createParams,
            body: { apiVersion: 'example.com/v1', kind: 'Website', metadata: { name: cp.name }, spec: cp.spec },
          })}
          runId={create.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={(e) => {
            setCreateOk(cp.ok);
            create.finish(e);
          }}
        />
        {create.last && (
          <ResultSummary entry={create.last.entry} expectOk={createOk}>
            {t('検証はスキーマ (openAPIV3Schema) から API サーバーが行う。検証のためのコードは 1 行も書いていない。', 'The API server validates from the schema (openAPIV3Schema). You wrote no validation code at all.', 'API 服务器根据 openAPIV3Schema 中的模式校验请求，无需编写任何校验代码。')}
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

      <Step n={4} title={t('spec と status を分ける (status サブリソース)', 'Separate spec and status (the status subresource)', '分离 spec 与 status（status 子资源）')}>
        <PresetPicker presets={STATUS_PRESETS.map((p) => ({ id: p.id, ok: true, title: p.title }))} value={statusId} onChange={setStatusId} />
        <Expectation ok>{tr(sp.explain)}</Expectation>
        {!hello && <Callout kind="info">{t('先に Step 3 で Website hello を作ってください。', 'Create Website hello in Step 3 first.', '请先在第 3 步创建 Website hello。')}</Callout>}
        <HttpExchange
          spec={kubeSpec({
            label: t(`Website hello${sp.sub ? '/status' : ''} を PATCH`, `PATCH Website hello${sp.sub ? '/status' : ''}`, `PATCH Website hello${sp.sub ? '/status' : ''}`),
            method: 'PATCH',
            path: kpath(RES.websites, 'hello', sp.sub),
            contentType: CT.merge,
            params: [{ ...FIELD_MANAGER, hint: tr(FIELD_MANAGER.hint) }],
            body: sp.body,
          })}
          runId={status.runId}
          disabled={!hello}
          sendLabel={t('PATCH', 'PATCH', 'PATCH')}
          onResponse={status.finish}
        />
        {status.last && <ResultSummary entry={status.last.entry} expectOk />}
        {hello && (
          <div className="grid gap-3 md:grid-cols-2">
            <WebsiteCard w={hello} />
            <JsonView value={{ generation: hello.metadata.generation, spec: hello.spec, status: hello.status }} />
          </div>
        )}
        <p className="text-sm text-slate-600">{t('なぜ分けるのか:', 'Why split them:', '分离 spec 与 status 的原因')}</p>
        <Points
          items={[
            t('spec は人が書く「あるべき姿」、status はコントローラが書く「観測した現実」。', 'spec is the desired state people write, status is the observed reality a controller writes.', '用户在 spec 中声明期望状态。控制器在 status 中记录观测到的实际状态。'),
            t('入口が別なので、RBAC で「status だけ書ける」権限を作れ、人の書き込みとコントローラの書き込みがぶつからない。', 'Separate entry points let RBAC grant “status only”, and keep human and controller writes from colliding.', '入口分离后，可以通过 RBAC 授予仅写入 status 的权限，避免人工写入与控制器写入冲突。'),
            t('generation は spec が変わったときだけ増えるので、コントローラは「自分の status 更新」と「人の変更」を見分けられる。', 'generation only grows when spec changes, so a controller can tell its own status updates from human changes.', 'generation 仅在 spec 变化时增加，因此控制器可以区分自身对 status 的更新与人工修改。'),
          ]}
        />
        {status.last && <ChangeFeed since={status.last.since} kinds={['Website']} title={t('送ってから watch で見えた変化', 'Changes seen via watch since you sent', '请求发出后通过监视观察到的变化')} />}
      </Step>

      <Step n={5} title={t('kubectl get の表 (Table)', 'The kubectl get table', 'kubectl get 表')} done={!!table.last}>
        <Expectation ok>
          {t(
            '200 の kind Table。columnDefinitions は Name, Replicas, Ready, Phase (CRD の additionalPrinterColumns)。kubectl get ws もこの表を表示するだけなので、CRD を登録した直後から使える',
            '200 kind Table. columnDefinitions are Name, Replicas, Ready, Phase (the CRD’s additionalPrinterColumns). kubectl get ws just prints this table, so it works right after the CRD is registered',
            '返回 200，响应的 kind 为 Table。columnDefinitions 包含 Name、Replicas、Ready 和 Phase，其中自定义列由 CRD 的 additionalPrinterColumns 定义。kubectl get ws 直接显示该表，因此注册 CRD 后即可使用。',
          )}
        </Expectation>
        <HttpExchange spec={kubeSpec({ label: t('Website を表で LIST', 'LIST Websites as a Table', '以表形式列出 Website'), path: kpath(RES.websites), accept: ACCEPT_TABLE })} runId={table.runId} onResponse={table.finish} />
        {table.last && <ResultSummary entry={table.last.entry} expectOk />}
      </Step>

      <Callout kind="warn" title={t('まだ何も動いていない', 'Nothing runs it yet', 'Website 需要控制器')}>
        {t(
          <>
            Website hello を作っても Deployment も Pod も現れません。API サーバーは保存と検証をするだけで、「Website があるなら Deployment を用意する」差を埋める係がまだいないからです。それを作るのが <Link to="/extend/controller">自作コントローラ</Link> です。
          </>,
          <>
            Creating Website hello brings no Deployment and no Pods. The API server only stores and validates; nobody yet closes the gap “a Website exists, so a Deployment should too”. Building that is <Link to="/extend/controller">a home-made controller</Link>.
          </>,
          <>
            API 服务器校验并保存 Website hello。要根据 Website 创建 Deployment 和 Pod，还需要<Link to="/extend/controller">编写控制器</Link>。
          </>,
        )}
      </Callout>

      <Section title={t('CRD を消す', 'Delete the CRD', '删除 CRD')}>
        <Expectation ok>
          {t(
            '200。CRD を消すと、その型のオブジェクト (すべての Website) も一緒に消える。自作コントローラのページでも使うので、試し終わってから',
            '200. Deleting the CRD deletes every object of that type (all Websites) as well. The controller page uses it too, so do this when you are done',
            '200。删除 CRD 时，该类型的所有对象（所有 Website）也会一并删除。编写控制器一节也会使用该 CRD，请在完成实验后再删除。',
          )}
        </Expectation>
        {websites.length > 0 && (
          <Callout kind="danger">{t(`いま Website が ${websites.length} 個あります。すべて消えます。`, `There are ${websites.length} Websites now. All of them will be deleted.`, `删除 CRD 会同时删除现有的 ${websites.length} 个 Website。`)}</Callout>
        )}
        <HttpExchange
          spec={kubeSpec({ label: t(`CRD ${CRD_NAME} を削除`, `Delete CRD ${CRD_NAME}`, `删除 CRD ${CRD_NAME}`), method: 'DELETE', path: kpath(RES.crds, CRD_NAME) })}
          runId={del.runId}
          disabled={!crd}
          sendLabel={t('CRD を削除', 'Delete the CRD', '删除 CRD')}
          onResponse={del.finish}
        />
        {del.last && <ResultSummary entry={del.last.entry} expectOk />}
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-48 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '处理方法')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">404 page not found</td>
                <td className="py-1.5 pr-2">{t('グループ example.com を API サーバーが知らない (CRD がない)', 'The API server does not know the group example.com (no CRD)', 'API 服务器不认识 example.com 组，因为 CRD 尚未注册。')}</td>
                <td className="py-1.5">{t('CRD を登録し、Established になるのを待つ', 'Register the CRD and wait for Established', '注册 CRD 并等待 Established。')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">422 should be less than or equal to 5</td>
                <td className="py-1.5 pr-2">{t('スキーマの maximum を超えた', 'Above the schema maximum', '超出模式的 maximum 限制')}</td>
                <td className="py-1.5">{t('1〜5 にする', 'Use 1–5', '改为 1 至 5')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">422 must be of type integer</td>
                <td className="py-1.5 pr-2">{t('型が違う ("two" は文字列)', 'Wrong type ("two" is a string)', '类型错误，"two" 是字符串')}</td>
                <td className="py-1.5">{t('数値で書く', 'Write a number', '改用数字')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">422 spec.message: Required value</td>
                <td className="py-1.5 pr-2">{t('required のフィールドがない', 'A required field is missing', '缺少 required 中声明的必填字段')}</td>
                <td className="py-1.5">{t('spec.message を書く', 'Write spec.message', '写入 spec.message')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">400 strict decoding error</td>
                <td className="py-1.5 pr-2">{t('fieldValidation=Strict で知らないフィールドがあった (既定なら Warning を付けて捨てる)', 'An unknown field with fieldValidation=Strict (by default it is dropped with a Warning)', 'fieldValidation=Strict 时存在未知字段。默认情况下会附带 Warning 并丢弃该字段。')}</td>
                <td className="py-1.5">{t('綴りを直すか、スキーマにフィールドを足す', 'Fix the spelling, or add the field to the schema', '修正拼写，或将字段加入模式。')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 查看相同的结果')}>
        <ul>
          <li>
            <code>kubectl get crd websites.example.com -o yaml</code> — {t('conditions と schema', 'conditions and schema', 'conditions 与 schema')}
          </li>
          <li>
            <code>kubectl api-resources --api-group=example.com</code> — {t('ディスカバリに載った型', 'the type as listed in discovery', 'API 发现中列出的类型')}
          </li>
          <li>
            <code>kubectl -n demo get ws</code> / <code>kubectl -n demo get website hello -o yaml</code>
          </li>
          <li>
            <code>kubectl explain website.spec</code> — {t('スキーマから説明が出る', 'documentation generated from the schema', '根据模式生成的说明')}
          </li>
          <li>
            <code>kubectl -n demo patch website hello --subresource=status --type=merge -p '{'{"status":{"phase":"Ready"}}'}'</code>
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/extend/controller', label: t('自作コントローラ', 'A home-made controller', '编写控制器'), why: t('Website を実際に動かす', 'Make Websites actually run', '让 Website 实际运行') },
          { to: '/basics/resources', label: t('API リソース', 'API resources', 'API 资源'), why: t('どの型も同じ形のパスとオブジェクト', 'Every type has the same shape of path and object', '了解各资源类型共用的路径和对象结构') },
          { to: '/basics/writes', label: t('書き込みの種類', 'Kinds of writes', '写入方式'), why: t('dryRun / fieldValidation / PATCH の種類', 'dryRun / fieldValidation / patch types', 'dryRun、fieldValidation 与 PATCH 类型') },
          { to: '/access/rbac', label: t('認証と認可 (RBAC)', 'Authentication and RBAC', '身份验证与鉴权（RBAC）'), why: t('websites/status にだけ権限を付ける', 'Grant permission on websites/status only', '仅对 websites/status 授予权限') },
        ]}
      />
    </Page>
  );
}
