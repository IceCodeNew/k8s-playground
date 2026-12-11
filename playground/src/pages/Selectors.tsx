import { useState } from 'react';
import { ClusterBoard } from '../components/ClusterBoard';
import { HttpExchange } from '../components/HttpExchange';
import { RequireWeb } from '../components/RequireWeb';
import { ResultSummary } from '../components/ResultSummary';
import { SequenceDiagram } from '../components/SequenceDiagram';
import { Badge, Button, Callout, Card, Expectation, Field, FieldList, Note, Page, Points, PresetPicker, Related, Section, Select, Step, inputClass } from '../components/ui';
import { getObject, listOf, useCluster, type K8sObject } from '../lib/cluster';
import { send, responseJson } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, webDeployment } from '../lib/kube';
import { matchesRequirements, parseSelector } from '../lib/selector';
import { useRun, type TraceEntry } from '../lib/trace';

type SelPreset = { id: string; ok: boolean; selector: string; explain: Text };

/** Step 1: labelSelector。結果とエラー文は k3s v1.37.3 で実測したもの */
const LABEL_PRESETS: SelPreset[] = [
  { id: 'eq', ok: true, selector: 'app=web', explain: { ja: '200。app=web を持つ Pod だけが返る (web の 3 つ。web-canary があればそれも)', en: '200. Only Pods labeled app=web come back (the 3 web Pods, plus web-canary if it exists)', 'zh-CN': '200。只返回带 app=web 标签的 Pod，包括 3 个 web Pod，以及已创建的 web-canary Pod。' } },
  { id: 'and', ok: true, selector: 'app=web,version=v1', explain: { ja: '200。カンマは AND。version=v2 の canary は外れる', en: '200. A comma means AND. The version=v2 canary drops out', 'zh-CN': '200。逗号表示逻辑与，因此 version=v2 的金丝雀 Pod 不匹配。' } },
  { id: 'in', ok: true, selector: 'app in (web,api)', explain: { ja: '200。集合ベース: 値がリストのどれかなら合う', en: '200. Set-based: matches if the value is one of the list', 'zh-CN': '200。集合式匹配，只要标签值在列表中即可。' } },
  { id: 'notrack', ok: true, selector: '!track', explain: { ja: '200。track ラベルを「持たない」Pod。canary (track=canary) だけ外れる', en: '200. Pods that do NOT have a track label. Only the canary (track=canary) drops out', 'zh-CN': '200。匹配没有 track 标签的 Pod，只有带 track=canary 的金丝雀 Pod 不匹配。' } },
  { id: 'notin', ok: true, selector: 'version notin (v2)', explain: { ja: '200。version が v2 でない Pod。version ラベルが無い Pod も合う', en: '200. Pods whose version is not v2. Pods without a version label match too', 'zh-CN': '200。匹配 version 不为 v2 的 Pod，也匹配没有 version 标签的 Pod。' } },
  { id: 'comma', ok: false, selector: 'app=web,,', explain: { ja: "400 BadRequest \"found ',', expected: identifier after ','\"", en: "400 BadRequest \"found ',', expected: identifier after ','\"", 'zh-CN': '400 BadRequest "found \',\', expected: identifier after \',\'"' } },
  { id: 'inparen', ok: false, selector: 'app in web', explain: { ja: "400 \"unable to parse requirement: found 'web' expected: '('\"", en: "400 \"unable to parse requirement: found 'web' expected: '('\"", 'zh-CN': '400 "unable to parse requirement: found \'web\' expected: \'(\'"' } },
  { id: 'space', ok: false, selector: 'app=we b', explain: { ja: "400 \"found 'b', expected: ',' or 'end of string'\"", en: "400 \"found 'b', expected: ',' or 'end of string'\"", 'zh-CN': '400 "found \'b\', expected: \',\' or \'end of string\'"' } },
];

/** Step 2: fieldSelector */
const FIELD_PRESETS: SelPreset[] = [
  { id: 'node', ok: true, selector: 'spec.nodeName=worker-1', explain: { ja: '200。worker-1 に割り当てられた Pod だけ', en: '200. Only Pods bound to worker-1', 'zh-CN': '200。只匹配已绑定到 worker-1 的 Pod。' } },
  { id: 'running', ok: true, selector: 'status.phase=Running', explain: { ja: '200。phase が Running の Pod', en: '200. Pods whose phase is Running', 'zh-CN': '200。匹配 phase 为 Running 的 Pod。' } },
  { id: 'notrunning', ok: true, selector: 'status.phase!=Running', explain: { ja: '200。Running 以外 (Pending / Succeeded / Failed …)。無ければ items は空', en: '200. Anything but Running (Pending / Succeeded / Failed …). Empty items if none', 'zh-CN': '200。匹配非 Running 的 Pod，如 Pending、Succeeded 或 Failed。没有匹配项时 items 为空。' } },
  { id: 'labels', ok: false, selector: 'metadata.labels.app=web', explain: { ja: '400 "field label not supported: metadata.labels.app"。fieldSelector で使えるフィールドはリソースごとに決まった少数だけ。ラベルは labelSelector で', en: '400 "field label not supported: metadata.labels.app". Only a few fields per resource are supported by fieldSelector; use labelSelector for labels', 'zh-CN': '400 "field label not supported: metadata.labels.app"。每种资源只有少数字段支持 fieldSelector。按标签筛选时使用 labelSelector。' } },
];

/** 誰がどこでセレクタを評価するか */
const EVALUATORS: Array<{ who: string; sel: Text; what: Text }> = [
  { who: 'replicaset-controller', sel: { ja: 'ReplicaSet spec.selector (app=web,pod-template-hash=…)', en: 'ReplicaSet spec.selector (app=web,pod-template-hash=…)', 'zh-CN': 'ReplicaSet 的 spec.selector（app=web,pod-template-hash=…）' }, what: { ja: '合う Pod を数え、足りなければ作り、多ければ消す。持ち主のいない合う Pod は養子にする', en: 'Counts matching Pods, creates or deletes to reach replicas, adopts matching Pods without an owner', 'zh-CN': '统计匹配的 Pod，创建或删除 Pod 以达到 replicas 指定的数量，并收养匹配且没有所有者的 Pod' } },
  { who: 'endpointslice-controller', sel: { ja: 'Service spec.selector (ラベルの map)', en: 'Service spec.selector (a label map)', 'zh-CN': 'Service 的 spec.selector（标签映射）' }, what: { ja: '合う Pod の IP を EndpointSlice に書く。Service 自体は Pod を知らない', en: 'Writes the IPs of matching Pods into EndpointSlices. The Service itself does not know the Pods', 'zh-CN': '将匹配的 Pod 的 IP 地址写入 EndpointSlice。Service 本身不记录这些 Pod。' } },
  { who: 'disruption-controller', sel: { ja: 'PodDisruptionBudget spec.selector', en: 'PodDisruptionBudget spec.selector', 'zh-CN': 'PodDisruptionBudget 的 spec.selector' }, what: { ja: '合う Pod の健康数を数え disruptionsAllowed を計算する (eviction が参照)', en: 'Counts healthy matching Pods and computes disruptionsAllowed (read by evictions)', 'zh-CN': '统计匹配且健康的 Pod，并计算驱逐操作所读取的 disruptionsAllowed' } },
  { who: 'deployment-controller', sel: { ja: 'Deployment spec.selector (作成後は変更不可)', en: 'Deployment spec.selector (immutable after creation)', 'zh-CN': 'Deployment 的 spec.selector（创建后不可更改）' }, what: { ja: '自分の ReplicaSet を探す。変えようとすると 422 "field is immutable"', en: 'Finds its ReplicaSets. Changing it returns 422 "field is immutable"', 'zh-CN': '查找此 Deployment 的 ReplicaSet。尝试修改会返回 422 "field is immutable"。' } },
  { who: 'default-scheduler', sel: { ja: 'Pod の nodeSelector / affinity (ノードのラベル)', en: 'Pod nodeSelector / affinity (node labels)', 'zh-CN': 'Pod 的 nodeSelector 和 affinity（节点标签）' }, what: { ja: 'Pod を置けるノードを絞り込む。ノードのラベルを変えれば Pending の Pod がすぐ置かれる', en: 'Filters the nodes a Pod may go to. Changing node labels schedules Pending Pods right away', 'zh-CN': '筛选可运行 Pod 的节点。更改节点标签后，满足条件的 Pending Pod 会立即获得调度。' } },
];

type ListResult = { names: string[]; entry: TraceEntry; selector: string };

function itemNames(entry: TraceEntry): string[] {
  return (responseJson<{ items?: K8sObject[] }>(entry)?.items ?? []).map((i) => i.metadata.name);
}

/** PresetPicker 用: 入力欄の値 (selector) そのものを id にして選択状態を保つ */
function pickerOf(presets: SelPreset[]) {
  return presets.map((p) => ({ id: p.selector, ok: p.ok, title: p.selector }));
}
const LABEL_PICKER = pickerOf(LABEL_PRESETS);
const FIELD_PICKER = pickerOf(FIELD_PRESETS);

export function Selectors() {
  const cluster = useCluster();
  const pods = listOf(cluster, 'Pod');
  const canary = getObject(cluster, 'Deployment', 'web-canary');
  const [busy, setBusy] = useState(false);
  const setup = useRun();

  const [labelSel, setLabelSel] = useState('app=web');
  const labelPreset = LABEL_PRESETS.find((p) => p.selector === labelSel);
  const [labelOk, setLabelOk] = useState(true);
  const [labelResult, setLabelResult] = useState<ListResult | null>(null);
  const list = useRun();

  const [fieldSel, setFieldSel] = useState('spec.nodeName=worker-1');
  const fieldPreset = FIELD_PRESETS.find((p) => p.selector === fieldSel);
  const [fieldOk, setFieldOk] = useState(true);
  const [fieldResult, setFieldResult] = useState<ListResult | null>(null);
  const field = useRun();

  const node = useRun();
  const [nodeNames, setNodeNames] = useState<string[] | null>(null);

  const syntax = useRun();
  const [podPick, setPodPick] = useState('');
  const podName = pods.some((p) => p.metadata.name === podPick) ? podPick : (pods[0]?.metadata.name ?? '');

  const reqs = parseSelector(labelSel);
  const preview = reqs ? pods.filter((p) => matchesRequirements(p.metadata.labels, reqs)).map((p) => p.metadata.name) : null;
  const server = labelResult && labelResult.selector === labelSel && !labelResult.entry.error && (labelResult.entry.response?.status ?? 0) < 300 ? labelResult.names : null;
  const compareNames = [...new Set([...(preview ?? []), ...(server ?? [])])].sort();

  const canaryCreate = async () => {
    setBusy(true);
    try {
      const e = await send(
        kubeSpec({
          label: t('Deployment web-canary を作成', 'Create Deployment web-canary', '创建 Deployment web-canary'),
          method: 'POST',
          path: kpath(RES.deployments),
          params: [{ key: 'fieldManager', value: 'playground' }],
          body: webDeployment({ name: 'web-canary', replicas: 1, version: 'v2', selector: { app: 'web', track: 'canary' } }),
        }),
        setup.runId,
      );
      setup.finish(e);
    } finally {
      setBusy(false);
    }
  };
  const canaryDelete = async () => {
    setBusy(true);
    try {
      setup.finish(await send(kubeSpec({ label: t('Deployment web-canary を削除', 'Delete Deployment web-canary', '删除 Deployment web-canary'), method: 'DELETE', path: kpath(RES.deployments, 'web-canary') }), setup.runId));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title={t('ラベルセレクタで絞り込む', 'Querying with label selectors', '用标签选择算符查询')}
      lead={t(
        <>
          <p>
            ラベルはオブジェクトに付いた<strong>ただの文字列の組</strong>で、セレクタはそれに対する<strong>問い合わせ</strong>です。「Service と Pod の結び付き」はどこにも保存されていません。コントローラが問い合わせを繰り返し評価し、そのつど結果を作り直しています。
          </p>
          <p>このページでは同じ問い合わせを自分で API に送り、書き方の規則と、評価する側 (コントローラ / scheduler) を確かめます。</p>
        </>,
        <>
          <p>
            Labels are <strong>just string pairs</strong> on objects, and a selector is a <strong>query</strong> over them. The “link” between a Service and its Pods is stored nowhere: controllers evaluate the query over and over and rebuild the result each time.
          </p>
          <p>On this page you send the same queries to the API yourself and check the syntax rules and who evaluates them (controllers / the scheduler).</p>
        </>,
        <>
          <p>
            标签是对象上的<strong>字符串键值对</strong>，标签选择算符用这些标签<strong>查询对象</strong>。Service 和 Pod 之间没有持久化的关联，控制器每次计算选择结果时都会重新查询。
          </p>
          <p>向 API 服务器发送同样的查询，验证语法规则，并查看控制器和调度器在何处使用选择算符。</p>
        </>,
      )}
    >
      <RequireWeb why={t('セレクタで絞り込む対象として、app=web,version=v1 の Pod が 3 つ要ります。', 'You need three Pods labeled app=web,version=v1 to query.', '查询需要 3 个带 app=web,version=v1 标签的 Pod。')} />

      <Card>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-semibold">{t('見分ける相手を足す', 'Add something to tell apart', '添加不同标签的 Pod 以便比较')}:</span>
          <code className="text-xs">{t('Deployment web-canary (app=web, track=canary, version=v2, 1 replica)', 'Deployment web-canary (app=web, track=canary, version=v2, 1 replica)', 'Deployment web-canary（app=web, track=canary, version=v2，1 个副本）')}</code>
          {canary ? (
            <Button small variant="danger" disabled={busy} onClick={() => void canaryDelete()}>
              {t('web-canary を削除', 'Delete web-canary', '删除 web-canary')}
            </Button>
          ) : (
            <Button small disabled={busy} onClick={() => void canaryCreate()}>
              {t('web-canary を作る', 'Create web-canary', '创建 web-canary')}
            </Button>
          )}
          {setup.last && <Badge color={(setup.last.entry.response?.status ?? 0) < 300 ? 'green' : 'amber'}>{setup.last.entry.response?.status ?? setup.last.entry.error}</Badge>}
        </div>
      </Card>

      <Step n={1} title={t('labelSelector で Pod を LIST する', 'LIST Pods with labelSelector', '用 labelSelector 列出 Pod')} done={!!server}>
        <PresetPicker presets={LABEL_PICKER} value={labelSel} onChange={setLabelSel} />
        <Field label="labelSelector" hint={t('自由に書き換えられる。ボードのハイライトはブラウザ側の下見で、決めるのは API サーバー', 'Edit freely. The board highlight is a browser-side preview; the API server decides', '可以直接编辑。集群视图的高亮是浏览器预览，实际结果由 API 服务器决定。')}>
          <input className={`${inputClass} font-mono`} value={labelSel} onChange={(e) => setLabelSel(e.target.value)} />
        </Field>
        {labelPreset ? (
          <Expectation ok={labelPreset.ok}>{tr(labelPreset.explain)}</Expectation>
        ) : (
          <Expectation ok={reqs !== null}>{reqs ? t('ブラウザの下見では読めた。API サーバーの判定を見よう', 'The browser preview could parse it. See what the API server says', '浏览器预览已解析该选择算符。发送请求查看 API 服务器的结果。') : t('ブラウザの下見では読めなかった。API サーバーのエラー文を見よう', 'The browser preview could not parse it. See the API server’s error text', '浏览器预览无法解析该选择算符。发送请求查看 API 服务器的错误消息。')}</Expectation>
        )}
        <HttpExchange
          spec={kubeSpec({
            label: t(`Pod を LIST (${labelSel})`, `LIST Pods (${labelSel})`, `列出 Pod（${labelSel}）`),
            path: kpath(RES.pods),
            params: [{ key: 'labelSelector', value: labelSel, hint: t('kubectl get pods -l と同じ。URL エンコードされて送られる', 'Same as kubectl get pods -l. Sent URL-encoded', '与 kubectl get pods -l 等效，发送前会对参数值做 URL 编码') }],
          })}
          runId={list.runId}
          sendLabel={t('LIST (GET)', 'LIST (GET)', '列出（GET）')}
          onResponse={(e) => {
            setLabelOk(labelPreset?.ok ?? reqs !== null);
            setLabelResult({ names: itemNames(e), entry: e, selector: labelSel });
            list.finish(e);
          }}
        />
        {list.last && <ResultSummary entry={list.last.entry} expectOk={labelOk} />}
        <ClusterBoard highlight={reqs ? (p) => matchesRequirements(p.metadata.labels, reqs) : undefined} title={t('demo の Pod (ハイライト = ブラウザの下見)', 'Pods in demo (highlight = browser preview)', 'demo 中的 Pod（高亮项为浏览器预览）')} />
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('下見 (ブラウザ) と API サーバーの答え', 'Preview (browser) vs the API server’s answer', '浏览器预览与 API 服务器响应')}</h3>
          {!server && <p className="text-xs text-slate-500">{t('この labelSelector で送ると、API サーバーが返した Pod 名と並べて表示します。', 'Send with this labelSelector to compare against the Pod names the API server returned.', '使用这个 labelSelector 发送请求，再比较 API 服务器返回的 Pod 名称。')}</p>}
          {compareNames.length > 0 && (
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <th className="py-1 pr-2">Pod</th>
                  <th className="w-28 py-1 pr-2">{t('下見', 'Preview', '预览')}</th>
                  <th className="w-28 py-1">{t('API サーバー', 'API server', 'API 服务器')}</th>
                </tr>
              </thead>
              <tbody className="font-mono">
                {compareNames.map((n) => (
                  <tr key={n} className="border-b border-slate-100">
                    <td className="py-1 pr-2">{n}</td>
                    <td className="py-1 pr-2">{preview?.includes(n) ? '✓' : '—'}</td>
                    <td className="py-1">{server ? (server.includes(n) ? '✓' : '—') : '?'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {server && preview && server.length !== preview.length && (
            <p className="mt-1 text-xs text-amber-700">{t('食い違いがあります。下見はライブの store から計算するので、送った瞬間とずれることがあります。正しいのは API サーバーの答えです。', 'They differ. The preview is computed from the live store and may lag the moment you sent; the API server’s answer is the truth.', '结果有差异。预览根据实时存储计算，可能与发送时的状态有时间差。以 API 服务器的响应为准。')}</p>
          )}
        </Card>
        <Points
          items={[
            t('等価: key=value / key==value / key!=value (!= はキーが無いものにも合う)', 'Equality: key=value / key==value / key!=value (!= also matches objects without the key)', '等值比较：key=value / key==value / key!=value（!= 也匹配缺少该键的对象）'),
            t('集合: key in (a,b) / key notin (a,b) / key (持つ) / !key (持たない)', 'Set: key in (a,b) / key notin (a,b) / key (has it) / !key (does not have it)', '集合匹配：key in (a,b) / key notin (a,b) / key（存在）/ !key（不存在）'),
            t('カンマはすべて AND。OR は無い (同じキーなら in で代用)', 'Every comma is AND. There is no OR (use in for one key)', '逗号表示逻辑与。语法不支持逻辑或，匹配同一个键的多个值时可用 in。'),
          ]}
        />
      </Step>

      <Step n={2} title={t('fieldSelector: ラベル以外の決まったフィールド', 'fieldSelector: a few fixed fields other than labels', 'fieldSelector 只支持少量固定字段，不支持标签')} done={!!fieldResult}>
        <PresetPicker presets={FIELD_PICKER} value={fieldSel} onChange={setFieldSel} />
        <Field label="fieldSelector">
          <input className={`${inputClass} font-mono`} value={fieldSel} onChange={(e) => setFieldSel(e.target.value)} />
        </Field>
        {fieldPreset && <Expectation ok={fieldPreset.ok}>{tr(fieldPreset.explain)}</Expectation>}
        <HttpExchange
          spec={kubeSpec({
            label: t(`Pod を LIST (${fieldSel})`, `LIST Pods (${fieldSel})`, `列出 Pod（${fieldSel}）`),
            path: kpath(RES.pods),
            params: [{ key: 'fieldSelector', value: fieldSel, hint: t('kubectl get pods --field-selector と同じ。kubelet も spec.nodeName=<自分> で自分の Pod を watch している', 'Same as kubectl get pods --field-selector. kubelets watch their own Pods with spec.nodeName=<self>', '与 kubectl get pods --field-selector 等效。kubelet 使用 spec.nodeName=<self> 监视分配给自己的 Pod。') }],
          })}
          runId={field.runId}
          sendLabel={t('LIST (GET)', 'LIST (GET)', '列出（GET）')}
          onResponse={(e) => {
            setFieldOk(fieldPreset?.ok ?? true);
            setFieldResult({ names: itemNames(e), entry: e, selector: fieldSel });
            field.finish(e);
          }}
        />
        {field.last && (
          <ResultSummary entry={field.last.entry} expectOk={fieldOk}>
            {fieldResult && (fieldResult.entry.response?.status ?? 0) < 300 && (
              <div className="mt-1 flex flex-wrap gap-1 text-xs">
                {fieldResult.names.length ? fieldResult.names.map((n) => <Badge key={n}>{n}</Badge>) : <span className="text-slate-500">items: []</span>}
              </div>
            )}
          </ResultSummary>
        )}
      </Step>

      <Step n={3} title={t('ノードにもラベルがある', 'Nodes have labels too', 'Node 也有标签')} done={!!nodeNames}>
        <Expectation ok>
          {t('200。disktype=ssd を持つのは worker-1 だけ (seed のラベル)。scheduler の nodeSelector はこのラベルを見る', '200. Only worker-1 has disktype=ssd (seed label). The scheduler’s nodeSelector looks at these labels', '200。只有 worker-1 带有预设标签 disktype=ssd。调度器在处理 nodeSelector 时会检查这些标签。')}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t('Node を LIST (disktype=ssd)', 'LIST Nodes (disktype=ssd)', '列出 Node（disktype=ssd）'), path: kpath(RES.nodes), params: [{ key: 'labelSelector', value: 'disktype=ssd' }] })}
          runId={node.runId}
          sendLabel={t('LIST (GET)', 'LIST (GET)', '列出（GET）')}
          onResponse={(e) => {
            setNodeNames(itemNames(e));
            node.finish(e);
          }}
        />
        {node.last && (
          <ResultSummary entry={node.last.entry} expectOk>
            {nodeNames && <div className="mt-1 text-xs">{nodeNames.map((n) => <Badge key={n} color="indigo">{n}</Badge>)}</div>}
          </ResultSummary>
        )}
        <Note>
          {t(
            <>
              ノードのラベル <code>topology.kubernetes.io/zone</code> は、Pod がノードに割り当てられた時点で Pod のラベルにもコピーされます (worker-1 の Pod → zone-a、worker-2 → zone-b。Kubernetes 1.37 で既定で有効)。上のボードの Pod ラベルで確かめられます。
            </>,
            <>
              The node label <code>topology.kubernetes.io/zone</code> is copied onto the Pod’s labels when the Pod is bound (worker-1 Pods → zone-a, worker-2 → zone-b; on by default in Kubernetes 1.37). Check the Pod labels on the board above.
            </>,
            <>
              将 Pod 绑定到节点时，节点的 <code>topology.kubernetes.io/zone</code> 标签会复制到 Pod 上（worker-1 上的 Pod 对应 zone-a，worker-2 对应 zone-b），Kubernetes 1.37 默认启用。可在上方的集群视图查看 Pod 标签。
            </>,
          )}
        </Note>
      </Step>

      <Step n={4} title={t('ラベルの書式: 値に使える文字', 'Label syntax: allowed characters', '标签语法与允许的字符')} done={!!syntax.last}>
        <Expectation ok={false}>
          {t(
            '422 "metadata.labels: Invalid value: \\"front end!\\": a valid label must be an empty string or consist of alphanumeric characters, \'-\', \'_\' or \'.\', and must start and end with an alphanumeric character …"。空白と ! は使えないので保存されない (dryRun は不要)',
            '422 "metadata.labels: Invalid value: \\"front end!\\": a valid label must be an empty string or consist of alphanumeric characters, \'-\', \'_\' or \'.\', and must start and end with an alphanumeric character …". Spaces and ! are not allowed, so nothing is stored (no dryRun needed)',
            '422 "metadata.labels: Invalid value: \\"front end!\\": a valid label must be an empty string or consist of alphanumeric characters, \'-\', \'_\' or \'.\', and must start and end with an alphanumeric character …"。空格和 ! 无效，API 服务器不会保存对象，因此无需使用 dryRun。',
          )}
        </Expectation>
        {pods.length > 0 ? (
          <Field label={t('ラベルを付けようとする Pod', 'Pod to label', '要添加标签的 Pod')}>
            <Select value={podName} onChange={setPodPick} options={pods.map((p) => ({ value: p.metadata.name, label: p.metadata.name }))} />
          </Field>
        ) : (
          <Callout kind="info">{t('Pod がありません。上の前提で web を作ってください。', 'No Pods. Create web with the prerequisite above.', '没有 Pod。请先在上方完成创建 web 的前置步骤。')}</Callout>
        )}
        <HttpExchange
          spec={kubeSpec({
            label: t(`Pod ${podName} に不正なラベル`, `Invalid label on Pod ${podName}`, `为 Pod ${podName} 设置无效标签`),
            method: 'PATCH',
            path: kpath(RES.pods, podName || '(none)'),
            contentType: CT.merge,
            params: [{ key: 'fieldManager', value: 'playground' }],
            body: { metadata: { labels: { tier: 'front end!' } } },
          })}
          runId={syntax.runId}
          disabled={!podName}
          sendLabel={t('PATCH', 'PATCH', 'PATCH')}
          onResponse={syntax.finish}
        />
        {syntax.last && <ResultSummary entry={syntax.last.entry} expectOk={false} />}
        {syntax.entries.length > 0 && <SequenceDiagram entries={syntax.entries} />}
        <Points
          items={[
            t('値: 空文字か、英数字・- _ . からなり先頭と末尾が英数字 (正規表現はエラー文のとおり)', 'Value: empty, or alphanumerics plus - _ . starting and ending with an alphanumeric (regex as in the error text)', '标签值可以为空，也可以使用字母、数字和 - _ .，但首尾必须是字母或数字。正则表达式见错误消息。'),
            t('キー: 任意の接頭辞 (DNS 名) + / + 名前。kubernetes.io/ や k8s.io/ の接頭辞は Kubernetes 自身が使う', 'Key: an optional prefix (DNS name) + / + name. The kubernetes.io/ and k8s.io/ prefixes are used by Kubernetes itself', '标签键由名称和可选前缀组成，前缀是 DNS 名称，用 / 分隔。Kubernetes 自身使用 kubernetes.io/ 和 k8s.io/ 前缀。'),
            t('任意の文字列を載せたいならラベルではなく annotations (セレクタでは引けない)', 'For arbitrary strings use annotations instead (not selectable)', '任意字符串可写入注解，选择算符无法按注解筛选对象。'),
          ]}
        />
      </Step>

      <Section title={t('誰がどこでセレクタを評価するか', 'Who evaluates selectors where', '选择算符由谁计算、在哪里计算')}>
        <Card>
          <FieldList rows={EVALUATORS.map((r) => ({ term: r.who, desc: tr(r.what), meta: tr(r.sel) }))} />
        </Card>
        <Note>
          {t(
            'どれも「ラベルを持つ側」は相手を知りません。Pod のラベルを変えれば、次の評価で各コントローラの答えが変わるだけです。多対多に見えるのは、独立した問い合わせがたまたま同じ Pod を選んでいるからです。',
            'In every case the labeled side knows nothing about who selects it. Change a Pod’s labels and each controller’s answer simply changes on its next evaluation. It looks many-to-many because independent queries happen to pick the same Pods.',
            '带标签的对象无需知道谁选择它。修改 Pod 的标签后，各控制器会在下次查询时得出新的结果。多个独立查询可以选中同一批 Pod，因此看起来像多对多关系。',
          )}
        </Note>
      </Section>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-72 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-56 py-1">{t('対処', 'Fix', '处理方法')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">400 found &apos;,&apos;, expected: identifier after &apos;,&apos;</td>
                <td className="py-1.5 pr-2">{t('カンマの後に要件が無い', 'Nothing after a comma', '逗号后缺少条件')}</td>
                <td className="py-1.5">{t('余分なカンマを消す', 'Remove the extra comma', '删除多余的逗号')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">400 unable to parse requirement: found &apos;web&apos; expected: &apos;(&apos;</td>
                <td className="py-1.5 pr-2">{t('in / notin の値を括弧で囲んでいない', 'in / notin values not in parentheses', 'in 或 notin 的值未用括号括起')}</td>
                <td className="py-1.5">
                  <code>app in (web)</code>
                </td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">400 found &apos;b&apos;, expected: &apos;,&apos; or &apos;end of string&apos;</td>
                <td className="py-1.5 pr-2">{t('値に空白', 'A space in a value', '值中含空格')}</td>
                <td className="py-1.5">{t('ラベル値に空白は使えない', 'Label values cannot contain spaces', '标签值不能包含空格')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono break-all">400 field label not supported: metadata.labels.app</td>
                <td className="py-1.5 pr-2">{t('fieldSelector でラベルを指定した', 'Labels used in a fieldSelector', '在 fieldSelector 中使用了标签')}</td>
                <td className="py-1.5">{t('labelSelector を使う', 'Use labelSelector', '使用 labelSelector')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono break-all">422 metadata.labels: Invalid value: &quot;front end!&quot;</td>
                <td className="py-1.5 pr-2">{t('ラベル値に使えない文字', 'Characters not allowed in a label value', '标签值中含不允许的字符')}</td>
                <td className="py-1.5">{t('英数字と - _ . にする。自由な文字列は annotations へ', 'Use alphanumerics and - _ . ; put free text in annotations', '使用字母、数字和 - _ .。自由文本应写入注解。')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="k8s" title={t('kubectl で同じことをする', 'Do the same with kubectl', '用 kubectl 执行相同操作')}>
        <ul>
          <li>
            <code>kubectl -n demo get pods -l &apos;app=web,version notin (v2)&apos; --show-labels</code>
          </li>
          <li>
            <code>kubectl -n demo get pods --field-selector spec.nodeName=worker-1</code>
          </li>
          <li>
            <code>kubectl get nodes -l disktype=ssd -L topology.kubernetes.io/zone</code>
          </li>
          <li>
            <code>kubectl -n demo label pod &lt;pod&gt; tier=front</code> / <code>tier-</code> {t('で外す', 'removes it', '删除该标签')}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/labels/services', label: t('Service と EndpointSlice', 'Services and EndpointSlices', 'Service 与 EndpointSlice'), why: t('セレクタが通信先を決める', 'A selector decides where traffic goes', '选择算符决定流量去向') },
          { to: '/labels/ownership', label: t('所有と養子縁組', 'Ownership and adoption', '所有权与收养'), why: t('ラベルを外すと ReplicaSet が手放す', 'Remove a label and the ReplicaSet lets go', '移除标签后，ReplicaSet 会释放该 Pod') },
          { to: '/nodes/scheduling', label: t('スケジューリング', 'Scheduling', '调度'), why: t('ノードのラベルと nodeSelector', 'Node labels and nodeSelector', '节点标签与 nodeSelector') },
          { to: '/labels/map', label: t('関係マップ', 'Relation map', '关系图') },
        ]}
      />
    </Page>
  );
}
