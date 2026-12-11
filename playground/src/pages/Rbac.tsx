import { useState } from 'react';
import { HttpExchange } from '../components/HttpExchange';
import { JsonView } from '../components/JsonView';
import { JwtView } from '../components/JwtView';
import { ResultSummary } from '../components/ResultSummary';
import { Badge, Button, Callout, Card, Expectation, Field, FieldList, Note, Page, PresetPicker, Related, Section, Select, Step, inputBase } from '../components/ui';
import { listOf, useCluster } from '../lib/cluster';
import { send, responseJson } from '../lib/http';
import { t, tr, type Text } from '../lib/i18n';
import { CT, kpath, kubeSpec, RES, type Identity } from '../lib/kube';
import { useRun } from '../lib/trace';

type SaToken = { token: string; label: string };
type UserInfo = { username?: string; uid?: string; groups?: string[]; extra?: Record<string, string[]> };
type ResourceRule = { verbs?: string[]; apiGroups?: string[]; resources?: string[]; resourceNames?: string[] };
type NonResourceRule = { verbs?: string[]; nonResourceURLs?: string[] };

const SEED_BINDINGS = ['developers-edit', 'viewers-view'];
const FM = { key: 'fieldManager', value: 'playground' };
const RBAC_GROUP = 'rbac.authorization.k8s.io';

/** identity picker の値 → kubeSpec の identity */
function toIdentity(key: string, tokens: SaToken[]): Identity {
  if (key === 'admin' || key === 'alice' || key === 'bob' || key === 'none') return key;
  return tokens.find((x) => x.label === key) ?? 'none';
}

type AccessPreset = { id: string; ok: boolean; identity: 'admin' | 'alice' | 'bob' | 'none'; title: Text; explain: Text; path: string };

const ACCESS_PRESETS: AccessPreset[] = [
  {
    id: 'admin-secrets',
    ok: true,
    identity: 'admin',
    title: { ja: 'admin: demo の Secret 一覧', en: 'admin: list Secrets in demo', 'zh-CN': 'admin：列出 demo 中的 Secret' },
    explain: { ja: '200。admin は system:masters グループなので RBAC を見ずに通る', en: '200. admin is in system:masters, which passes without looking at RBAC', 'zh-CN': '200。admin 属于 system:masters 组，不经过 RBAC 检查，直接通过。' },
    path: kpath(RES.secrets),
  },
  {
    id: 'alice-secrets',
    ok: true,
    identity: 'alice',
    title: { ja: 'alice: demo の Secret 一覧', en: 'alice: list Secrets in demo', 'zh-CN': 'alice：列出 demo 中的 Secret' },
    explain: { ja: '200。ClusterRole edit には Secret の読み書きが含まれる', en: '200. ClusterRole edit includes reading and writing Secrets', 'zh-CN': '200。ClusterRole edit 包含 Secret 的读写权限。' },
    path: kpath(RES.secrets),
  },
  {
    id: 'bob-secrets',
    ok: false,
    identity: 'bob',
    title: { ja: 'bob: demo の Secret 一覧', en: 'bob: list Secrets in demo', 'zh-CN': 'bob：列出 demo 中的 Secret' },
    explain: {
      ja: '403 Forbidden "secrets is forbidden: User \"bob\" cannot list resource \"secrets\" in API group \"\" in the namespace \"demo\""。view は Secret を含まない (bob も Pod の一覧なら 200)',
      en: '403 Forbidden "secrets is forbidden: User \"bob\" cannot list resource \"secrets\" in API group \"\" in the namespace \"demo\"". view excludes Secrets (bob gets 200 for Pods)',
      'zh-CN': '403 Forbidden "secrets is forbidden: User \"bob\" cannot list resource \"secrets\" in API group \"\" in the namespace \"demo\""。view 不包含 Secret，但 bob 列出 Pod 时返回 200。',
    },
    path: kpath(RES.secrets),
  },
  {
    id: 'none-secrets',
    ok: false,
    identity: 'none',
    title: { ja: 'トークンなし: demo の Secret 一覧', en: 'No token: list Secrets in demo', 'zh-CN': '无令牌：列出 demo 中的 Secret' },
    explain: {
      ja: '401 Unauthorized (message "Unauthorized")。誰なのか分からないので、権限の話にすらならない。間違ったトークンでも同じ 401',
      en: '401 Unauthorized (message "Unauthorized"). Nobody knows who you are, so permissions never come up. A wrong token gives the same 401',
      'zh-CN': '401 Unauthorized（message 为 "Unauthorized"）。服务器无法识别调用者，因此不会进入权限判断。使用错误的令牌也会返回同样的 401。',
    },
    path: kpath(RES.secrets),
  },
  {
    id: 'alice-nodes',
    ok: false,
    identity: 'alice',
    title: { ja: 'alice: ノード一覧', en: 'alice: list Nodes', 'zh-CN': 'alice：列出 Node' },
    explain: {
      ja: '403 "nodes is forbidden: User \"alice\" cannot list resource \"nodes\" in API group \"\" at the cluster scope"。RoleBinding は名前空間の中にしか効かない',
      en: '403 "nodes is forbidden: User \"alice\" cannot list resource \"nodes\" in API group \"\" at the cluster scope". A RoleBinding only works inside its namespace',
      'zh-CN': '403 "nodes is forbidden: User \"alice\" cannot list resource \"nodes\" in API group \"\" at the cluster scope"。RoleBinding 只在其命名空间内生效。',
    },
    path: kpath(RES.nodes),
  },
  {
    id: 'alice-kube-system',
    ok: false,
    identity: 'alice',
    title: { ja: 'alice: kube-system の Pod 一覧', en: 'alice: list Pods in kube-system', 'zh-CN': 'alice：列出 kube-system 中的 Pod' },
    explain: {
      ja: '403 "pods is forbidden: User \"alice\" cannot list resource \"pods\" in API group \"\" in the namespace \"kube-system\""。edit は demo でだけ',
      en: '403 "pods is forbidden: User \"alice\" cannot list resource \"pods\" in API group \"\" in the namespace \"kube-system\"". edit applies in demo only',
      'zh-CN': '403 "pods is forbidden: User \"alice\" cannot list resource \"pods\" in API group \"\" in the namespace \"kube-system\""。edit 仅在 demo 中生效。',
    },
    path: kpath(RES.pods, undefined, undefined, 'kube-system'),
  },
];

type GrantPreset = { id: string; ok: boolean; identity: 'admin' | 'alice' | 'bob'; title: Text; explain: Text; method: 'POST' | 'PATCH'; path: string; body: unknown; contentType?: string; dryRun?: boolean };

const podDeleterBinding = (name: string) => ({
  apiVersion: `${RBAC_GROUP}/v1`,
  kind: 'RoleBinding',
  metadata: { name },
  subjects: [{ kind: 'User', apiGroup: RBAC_GROUP, name: 'bob' }],
  roleRef: { kind: 'Role', apiGroup: RBAC_GROUP, name: 'pod-deleter' },
});

const GRANT_PRESETS: GrantPreset[] = [
  {
    id: 'role',
    ok: true,
    identity: 'admin',
    title: { ja: 'admin: Role pod-deleter を作る', en: 'admin: create Role pod-deleter', 'zh-CN': 'admin：创建 Role pod-deleter' },
    explain: { ja: '201。pods に delete だけを許す Role。Role は「何ができるか」の一覧で、まだ誰にも付いていない', en: '201. A Role allowing only delete on pods. A Role is a list of “what may be done”; nobody has it yet', 'zh-CN': '201。该 Role 仅允许对 pods 执行 delete。Role 只是“可以执行哪些操作”的列表，尚未绑定到任何人。' },
    method: 'POST',
    path: kpath(RES.roles),
    body: { apiVersion: `${RBAC_GROUP}/v1`, kind: 'Role', metadata: { name: 'pod-deleter' }, rules: [{ apiGroups: [''], resources: ['pods'], verbs: ['delete'] }] },
  },
  {
    id: 'binding',
    ok: true,
    identity: 'admin',
    title: { ja: 'admin: bob に結びつける (RoleBinding)', en: 'admin: bind it to bob (RoleBinding)', 'zh-CN': 'admin：将其绑定到 bob（RoleBinding）' },
    explain: {
      ja: '201。このあと Step 3 で bob の「delete pods」を聞くと allowed true、reason "RBAC: allowed by RoleBinding \"bob-pod-deleter/demo\" of Role \"pod-deleter\" to User \"bob\""。view はそのまま残る (RBAC は足し算だけ)',
      en: '201. Asking bob’s “delete pods” in Step 3 now gives allowed true with reason "RBAC: allowed by RoleBinding \"bob-pod-deleter/demo\" of Role \"pod-deleter\" to User \"bob\"". view stays (RBAC only adds)',
      'zh-CN': '201。此时在第 3 步查询 bob 的“delete pods”会得到 allowed true，reason 为 "RBAC: allowed by RoleBinding \"bob-pod-deleter/demo\" of Role \"pod-deleter\" to User \"bob\""。view 仍然保留，因为 RBAC 权限可以叠加。',
    },
    method: 'POST',
    path: kpath(RES.rolebindings),
    body: podDeleterBinding('bob-pod-deleter'),
  },
  {
    id: 'alice-rb',
    ok: false,
    identity: 'alice',
    title: { ja: 'alice が RoleBinding を作る', en: 'alice creates a RoleBinding', 'zh-CN': 'alice 创建 RoleBinding' },
    explain: {
      ja: '403 "rolebindings.rbac.authorization.k8s.io is forbidden: User \"alice\" cannot create resource \"rolebindings\" in API group \"rbac.authorization.k8s.io\" in the namespace \"demo\""。edit は RBAC のオブジェクトを含まない',
      en: '403 "rolebindings.rbac.authorization.k8s.io is forbidden: User \"alice\" cannot create resource \"rolebindings\" in API group \"rbac.authorization.k8s.io\" in the namespace \"demo\"". edit does not include RBAC objects',
      'zh-CN': '403 "rolebindings.rbac.authorization.k8s.io is forbidden: User \"alice\" cannot create resource \"rolebindings\" in API group \"rbac.authorization.k8s.io\" in the namespace \"demo\""。edit 不授予操作 RBAC 对象的权限。',
    },
    method: 'POST',
    path: kpath(RES.rolebindings),
    body: podDeleterBinding('bob-by-alice'),
  },
  {
    id: 'bob-crb',
    ok: false,
    identity: 'bob',
    title: { ja: 'bob が自分を cluster-admin にする', en: 'bob makes himself cluster-admin', 'zh-CN': 'bob 将自己设为 cluster-admin' },
    explain: {
      ja: '403 "clusterrolebindings.rbac.authorization.k8s.io is forbidden: User \"bob\" cannot create resource \"clusterrolebindings\" in API group \"rbac.authorization.k8s.io\" at the cluster scope"',
      en: '403 "clusterrolebindings.rbac.authorization.k8s.io is forbidden: User \"bob\" cannot create resource \"clusterrolebindings\" in API group \"rbac.authorization.k8s.io\" at the cluster scope"',
      'zh-CN': '403 "clusterrolebindings.rbac.authorization.k8s.io is forbidden: User \"bob\" cannot create resource \"clusterrolebindings\" in API group \"rbac.authorization.k8s.io\" at the cluster scope"',
    },
    method: 'POST',
    path: `/apis/${RBAC_GROUP}/v1/clusterrolebindings`,
    body: {
      apiVersion: `${RBAC_GROUP}/v1`,
      kind: 'ClusterRoleBinding',
      metadata: { name: 'bob-cluster-admin' },
      subjects: [{ kind: 'User', apiGroup: RBAC_GROUP, name: 'bob' }],
      roleRef: { kind: 'ClusterRole', apiGroup: RBAC_GROUP, name: 'cluster-admin' },
    },
  },
  {
    id: 'roleref',
    ok: false,
    identity: 'admin',
    title: { ja: 'viewers-view の roleRef を edit に変える', en: 'Change viewers-view’s roleRef to edit', 'zh-CN': '将 viewers-view 的 roleRef 改为 edit' },
    explain: {
      ja: '422 "RoleBinding.rbac.authorization.k8s.io \"viewers-view\" is invalid: roleRef: Invalid value: {\"APIGroup\":\"rbac.authorization.k8s.io\",\"Kind\":\"ClusterRole\",\"Name\":\"edit\"}: field is immutable"。変えるなら作り直す。dryRun=All なので seed は変わらない',
      en: '422 "RoleBinding.rbac.authorization.k8s.io \"viewers-view\" is invalid: roleRef: Invalid value: {\"APIGroup\":\"rbac.authorization.k8s.io\",\"Kind\":\"ClusterRole\",\"Name\":\"edit\"}: field is immutable". Recreate it instead. dryRun=All, so the seed is untouched',
      'zh-CN': '422 "RoleBinding.rbac.authorization.k8s.io \"viewers-view\" is invalid: roleRef: Invalid value: {\"APIGroup\":\"rbac.authorization.k8s.io\",\"Kind\":\"ClusterRole\",\"Name\":\"edit\"}: field is immutable"。要更改 roleRef，请重建 RoleBinding。dryRun=All 跳过保存，初始绑定保持原样。',
    },
    method: 'PATCH',
    path: kpath(RES.rolebindings, 'viewers-view'),
    contentType: CT.merge,
    body: { roleRef: { apiGroup: RBAC_GROUP, kind: 'ClusterRole', name: 'edit' } },
    dryRun: true,
  },
  {
    id: 'missing-role',
    ok: true,
    identity: 'admin',
    title: { ja: '存在しない Role への RoleBinding', en: 'RoleBinding to a missing Role', 'zh-CN': '创建指向不存在的 Role 的 RoleBinding' },
    explain: {
      ja: '201 で受け付けられる (dryRun=All なので保存はしない)。RBAC は Role があるかを確かめない。名前で参照しているだけで、Role を後から作れば効き始める',
      en: '201, accepted (dryRun=All, so not stored). RBAC does not check that the Role exists. It is only a name reference; create the Role later and it starts working',
      'zh-CN': '201，服务器已接受请求。dryRun=All 跳过保存。RoleBinding 按名称引用 Role，创建绑定时不会检查 Role 是否存在。只要绑定已保存，随后创建 Role 即可使它生效。',
    },
    method: 'POST',
    path: kpath(RES.rolebindings),
    body: {
      apiVersion: `${RBAC_GROUP}/v1`,
      kind: 'RoleBinding',
      metadata: { name: 'bob-ghost' },
      subjects: [{ kind: 'User', apiGroup: RBAC_GROUP, name: 'bob' }],
      roleRef: { kind: 'Role', apiGroup: RBAC_GROUP, name: 'does-not-exist' },
    },
    dryRun: true,
  },
];

type OrderPreset = { id: string; method: 'GET' | 'DELETE'; title: Text; explain: Text };

const ORDER_PRESETS: OrderPreset[] = [
  {
    id: 'delete',
    method: 'DELETE',
    title: { ja: 'bob: DELETE pods/nope', en: 'bob: DELETE pods/nope', 'zh-CN': 'bob：DELETE pods/nope' },
    explain: {
      ja: '403 "pods \"nope\" is forbidden: User \"bob\" cannot delete resource \"pods\" in API group \"\" in the namespace \"demo\""。nope は存在しないのに 404 ではない。認可はオブジェクトを探す前に行われる (pod-deleter を付けた後なら 404)',
      en: '403 "pods \"nope\" is forbidden: User \"bob\" cannot delete resource \"pods\" in API group \"\" in the namespace \"demo\"". nope does not exist, yet it is not a 404: authorization happens before the lookup (after binding pod-deleter it becomes 404)',
      'zh-CN': '403 "pods \"nope\" is forbidden: User \"bob\" cannot delete resource \"pods\" in API group \"\" in the namespace \"demo\""。鉴权先于对象查找，因此即使 nope 不存在，请求也先因权限不足返回 403。绑定 pod-deleter 后，鉴权会通过，随后因对象不存在而返回 404。',
    },
  },
  {
    id: 'get',
    method: 'GET',
    title: { ja: 'bob: GET pods/nope', en: 'bob: GET pods/nope', 'zh-CN': 'bob：GET pods/nope' },
    explain: { ja: '404 NotFound "pods \"nope\" not found"。view で get は許されるので、認可を通ってから探して、ない', en: '404 NotFound "pods \"nope\" not found". view allows get, so it passes authorization, then the lookup finds nothing', 'zh-CN': '404 NotFound "pods \"nope\" not found"。view 允许 get，因此请求通过鉴权。API 服务器随后查找对象，但找不到 nope。' },
  },
];

export function Rbac() {
  const cluster = useCluster();
  const [tokens, setTokens] = useState<SaToken[]>([]);
  const idOptions = [
    { value: 'admin', label: 'admin (system:masters)' },
    { value: 'alice', label: 'alice (developers)' },
    { value: 'bob', label: 'bob (viewers)' },
    { value: 'none', label: t('なし (トークンなし)', 'none (no token)', '无（未提供令牌）') },
    ...tokens.map((x) => ({ value: x.label, label: x.label })),
  ];

  const who = useRun();
  const [whoId, setWhoId] = useState('alice');
  const access = useRun();
  const [accessId, setAccessId] = useState('admin-secrets');
  const [accessOk, setAccessOk] = useState(true);
  const ssar = useRun();
  const [ssarId, setSsarId] = useState('bob');
  const [verb, setVerb] = useState('delete');
  const [resource, setResource] = useState('pods');
  const [group, setGroup] = useState('');
  const [namespace, setNamespace] = useState('demo');
  const rules = useRun();
  const grant = useRun();
  const [grantId, setGrantId] = useState('role');
  const [grantOk, setGrantOk] = useState(true);
  const order = useRun();
  const [orderId, setOrderId] = useState('delete');
  const sa = useRun();
  const [ttl, setTtl] = useState(3600);
  const [ttlOk, setTtlOk] = useState(true);
  const [saToken, setSaToken] = useState('');
  const saUse = useRun();
  const [busy, setBusy] = useState(false);

  const ap = ACCESS_PRESETS.find((p) => p.id === accessId) ?? ACCESS_PRESETS[0];
  const gp = GRANT_PRESETS.find((p) => p.id === grantId) ?? GRANT_PRESETS[0];
  const op = ORDER_PRESETS.find((p) => p.id === orderId) ?? ORDER_PRESETS[0];

  const whoInfo = responseJson<{ status?: { userInfo?: UserInfo } }>(who.last?.entry)?.status?.userInfo;
  const ssarStatus = responseJson<{ status?: { allowed?: boolean; denied?: boolean; reason?: string } }>(ssar.last?.entry)?.status;
  const rulesStatus = responseJson<{ status?: { incomplete?: boolean; resourceRules?: ResourceRule[]; nonResourceRules?: NonResourceRule[] } }>(rules.last?.entry)?.status;

  const roles = listOf(cluster, 'Role');
  const bindings = listOf(cluster, 'RoleBinding');
  const readerSa = cluster.objects['ServiceAccount/demo/reader'];
  const created = bindings.filter((b) => !SEED_BINDINGS.includes(b.metadata.name));
  const podDeleter = roles.find((r) => r.metadata.name === 'pod-deleter');

  async function cleanupGrants() {
    setBusy(true);
    try {
      const names = new Set(['bob-pod-deleter', ...bindings.map((b) => b.metadata.name).filter((n) => n.startsWith('bob-'))]);
      for (const name of names) await send(kubeSpec({ label: t(`RoleBinding ${name} を削除`, `Delete RoleBinding ${name}`, `删除 RoleBinding ${name}`), method: 'DELETE', path: kpath(RES.rolebindings, name) }));
      await send(kubeSpec({ label: t('Role pod-deleter を削除', 'Delete Role pod-deleter', '删除 Role pod-deleter'), method: 'DELETE', path: kpath(RES.roles, 'pod-deleter') }));
    } finally {
      setBusy(false);
    }
  }

  async function cleanupSa() {
    setBusy(true);
    try {
      await send(kubeSpec({ label: t('ServiceAccount reader を削除', 'Delete ServiceAccount reader', '删除 ServiceAccount reader'), method: 'DELETE', path: kpath(RES.serviceaccounts, 'reader') }));
      setTokens((xs) => xs.filter((x) => x.label !== 'sa:reader'));
      setSaToken('');
    } finally {
      setBusy(false);
    }
  }

  const ruleCell = (xs: string[] | undefined) => (xs && xs.length > 0 ? xs.join(', ') : '—');

  return (
    <Page
      title={t('認証と認可 (RBAC)', 'Authentication and RBAC', '身份认证与鉴权（RBAC）')}
      lead={t(
        <>
          <p>kube-apiserver はリクエストごとに 2 つのことを順に確かめます。失敗すると、それぞれ 401 と 403 になります。</p>
          <ul>
            <li>
              <strong>認証</strong> — あなたは誰か: トークンからユーザー名とグループを決める (失敗 → 401)
            </li>
            <li>
              <strong>認可</strong> — その人はこの動詞をこのリソースに使ってよいか: RBAC (失敗 → 403)
            </li>
          </ul>
          <p>このページでは 4 つの ID で同じリクエストを送り比べ、権限を足し、ServiceAccount のトークンを発行して、その違いを本物の応答で確かめます。</p>
        </>,
        <>
          <p>For every request kube-apiserver checks two things in order. Failing them gives 401 and 403 respectively.</p>
          <ul>
            <li>
              <strong>authentication</strong> — who are you: turn the token into a username and groups (fails → 401)
            </li>
            <li>
              <strong>authorization</strong> — may that person use this verb on this resource: RBAC (fails → 403)
            </li>
          </ul>
          <p>On this page you send the same request as four identities, add a permission and issue a ServiceAccount token, and see the difference in real responses.</p>
        </>,
        <>
          <p>kube-apiserver 先对请求执行身份认证，再鉴权。</p>
          <ul>
            <li><strong>身份认证</strong>从令牌中确定调用者的用户名和所属组。认证失败时返回 401。</li>
            <li><strong>鉴权</strong>使用 RBAC 判断调用者能否对指定资源执行该动词。鉴权失败时返回 403。</li>
          </ul>
          <p>使用 4 种身份发送相同请求，再添加权限并签发 ServiceAccount 令牌，对比实际响应。</p>
        </>,
      )}
    >
      <Card>
        <h3 className="mb-2 text-sm font-semibold">{t('このページの ID', 'Identities on this page', '本页使用的身份')}</h3>
        <FieldList
          rows={[
            ['admin', 'admin-token', 'system:masters', t('RBAC を通らずに何でもできる', 'Skips RBAC; can do anything', '不经过 RBAC，可执行任何操作')],
            ['alice', 'alice-token', 'developers', t('RoleBinding developers-edit → ClusterRole edit (demo だけ)', 'RoleBinding developers-edit → ClusterRole edit (demo only)', 'RoleBinding developers-edit → ClusterRole edit（仅 demo）')],
            ['bob', 'bob-token', 'viewers', t('RoleBinding viewers-view → ClusterRole view (demo だけ)', 'RoleBinding viewers-view → ClusterRole view (demo only)', 'RoleBinding viewers-view → ClusterRole view（仅 demo）')],
            ['none', '—', '—', t('Authorization ヘッダーなし → 401', 'No Authorization header → 401', '不发送 Authorization 请求头 → 401')],
            ...tokens.map((x) => [x.label, t('このページで発行', 'issued on this page', '在本页中签发'), 'system:serviceaccounts', t('ServiceAccount のトークン (JWT)', 'A ServiceAccount token (JWT)', 'ServiceAccount 令牌（JWT）')]),
          ].map(([id, tok, groups, what]) => ({
            term: id,
            desc: what,
            meta: (
              <>
                {t('トークン', 'token', '令牌')} <span className="font-mono">{tok}</span> · {t('グループ', 'groups', '组')} <span className="font-mono">{groups}</span>
              </>
            ),
          }))}
        />
      </Card>

      <Step n={1} title={t('私は誰? (SelfSubjectReview)', 'Who am I? (SelfSubjectReview)', '我是谁？（SelfSubjectReview）')} done={!!whoInfo}>
        <Field label={t('ID', 'Identity', '身份')}>
          <Select value={whoId} onChange={setWhoId} options={idOptions} />
        </Field>
        <Expectation ok={whoId !== 'none'}>
          {whoId === 'none'
            ? t('401 Unauthorized。トークンがないと「私は誰?」すら聞けない (k3s は匿名アクセスを切っている)', '401 Unauthorized. Without a token you cannot even ask “who am I?” (k3s has anonymous access off)', '401 Unauthorized。没有令牌时，连“我是谁？”都无法查询。k3s 已关闭匿名访问。')
            : t(
                '201 で status.userInfo が返る。例: alice → username "alice", groups ["developers","system:authenticated"]。admin → ["system:masters","system:authenticated"]。認証を通った人には必ず system:authenticated が付く',
                '201 with status.userInfo. E.g. alice → username "alice", groups ["developers","system:authenticated"]; admin → ["system:masters","system:authenticated"]. Everyone who authenticates gets system:authenticated',
                '返回 201，响应中包含 status.userInfo。例如，alice → username "alice"，groups ["developers","system:authenticated"]；admin → ["system:masters","system:authenticated"]。通过身份认证的调用者都属于 system:authenticated 组。',
              )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t(`${whoId} として SelfSubjectReview`, `SelfSubjectReview as ${whoId}`, `以 ${whoId} 身份执行 SelfSubjectReview`),
            method: 'POST',
            path: kpath(RES.selfsubjectreviews),
            identity: toIdentity(whoId, tokens),
            body: { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' },
          })}
          runId={who.runId}
          sendLabel={t('聞く (POST)', 'Ask (POST)', '查询（POST）')}
          onResponse={who.finish}
        />
        {who.last && <ResultSummary entry={who.last.entry} expectOk={whoId !== 'none'} />}
        {whoInfo && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge color="indigo">username: {whoInfo.username}</Badge>
            {(whoInfo.groups ?? []).map((g) => (
              <Badge key={g} color={g === 'system:authenticated' ? 'slate' : 'violet'}>
                {g}
              </Badge>
            ))}
            {whoInfo.extra && <JsonView value={whoInfo.extra} />}
          </div>
        )}
      </Step>

      <Step n={2} title={t('同じリクエストを別の ID で', 'The same request as different identities', '使用不同身份发送相同请求')}>
        <PresetPicker presets={ACCESS_PRESETS} value={accessId} onChange={setAccessId} />
        <Expectation ok={ap.ok}>{tr(ap.explain)}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: tr(ap.title), path: ap.path, identity: ap.identity })}
          runId={access.runId}
          sendLabel={t('一覧 (GET)', 'List (GET)', '列出（GET）')}
          onResponse={(e) => {
            setAccessOk(ap.ok);
            access.finish(e);
          }}
        />
        {access.last && <ResultSummary entry={access.last.entry} expectOk={accessOk} />}
        <Callout kind="tip" title={t('401 と 403 の違い', '401 vs 403', '401 与 403 的区别')}>
          <ul>
            <li>
              {t(
                <>
                  <strong>401 = 「あなたは誰?」</strong>: トークンがない・間違っている (認証の失敗)。
                </>,
                <>
                  <strong>401 = “who are you?”</strong>: the token is missing or wrong (authentication failed).
                </>,
                <>
                  令牌缺失或有误时，身份认证失败并返回 <strong>401</strong>。
                </>,
              )}
            </li>
            <li>
              {t(
                <>
                  <strong>403 = 「あなたは分かったが、それは許されていない」</strong>: 認証は通り、RBAC が拒否した。
                </>,
                <>
                  <strong>403 = “I know who you are, but that is not allowed”</strong>: authentication passed and RBAC refused.
                </>,
                <>
                  身份认证通过后，如果 RBAC 拒绝请求，就会返回 <strong>403</strong>。
                </>,
              )}
            </li>
          </ul>
          <p>
            {t(
              '403 の message には User 名・動詞・リソース・API グループ・名前空間 (または at the cluster scope) が全部入っているので、どの Role を足せばよいかが読み取れます。',
              'A 403 message carries the user, verb, resource, API group and namespace (or “at the cluster scope”), so it tells you which Role is missing.',
              '403 的 message 包含用户名、动词、资源、API 组和命名空间（或 at the cluster scope），据此可以判断缺少哪个 Role。',
            )}
          </p>
        </Callout>
      </Step>

      <Step n={3} title={t('やってよいか聞く (can-i)', 'Ask before acting (can-i)', '先询问能否执行（can-i）')}>
        <div className="grid gap-3 md:grid-cols-5">
          <Field label={t('ID', 'Identity', '身份')}>
            <Select value={ssarId} onChange={setSsarId} options={idOptions.filter((o) => o.value !== 'none')} />
          </Field>
          <Field label="verb">
            <input className={`${inputBase} w-full`} value={verb} onChange={(e) => setVerb(e.target.value)} />
          </Field>
          <Field label="resource">
            <input className={`${inputBase} w-full`} value={resource} onChange={(e) => setResource(e.target.value)} />
          </Field>
          <Field label="group" hint={t('core は空', 'empty for core', '核心 API 组留空')}>
            <input className={`${inputBase} w-full`} value={group} onChange={(e) => setGroup(e.target.value)} />
          </Field>
          <Field label="namespace" hint={t('空ならクラスタ全体', 'empty = cluster scope', '命名空间留空表示集群作用域')}>
            <input className={`${inputBase} w-full`} value={namespace} onChange={(e) => setNamespace(e.target.value)} />
          </Field>
        </div>
        <Expectation ok>
          {t(
            '201 で status.allowed が返る。bob の delete pods → {allowed:false} (reason なし)。alice の create deployments (group apps) → allowed true、reason "RBAC: allowed by RoleBinding \"developers-edit/demo\" of ClusterRole \"edit\" to Group \"developers\""。どの RoleBinding が許したかまで分かる',
            '201 with status.allowed. bob delete pods → {allowed:false} (no reason). alice create deployments (group apps) → allowed true, reason "RBAC: allowed by RoleBinding \"developers-edit/demo\" of ClusterRole \"edit\" to Group \"developers\"". It even names the RoleBinding that allowed it',
            '返回 201，响应中包含 status.allowed。bob 执行 delete pods → {allowed:false}，没有 reason。alice 执行 create deployments（group 为 apps）→ allowed true，reason 为 "RBAC: allowed by RoleBinding \"developers-edit/demo\" of ClusterRole \"edit\" to Group \"developers\""。响应还会指出是哪个 RoleBinding 授予了权限。',
          )}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: t(`${ssarId} は ${verb} ${resource} できる?`, `Can ${ssarId} ${verb} ${resource}?`, `${ssarId} 能否 ${verb} ${resource}？`),
            method: 'POST',
            path: kpath(RES.selfsubjectaccessreviews),
            identity: toIdentity(ssarId, tokens),
            body: { apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview', spec: { resourceAttributes: { verb, resource, group, ...(namespace ? { namespace } : {}) } } },
          })}
          runId={ssar.runId}
          sendLabel={t('聞く (POST)', 'Ask (POST)', '查询（POST）')}
          onResponse={ssar.finish}
        />
        {ssar.last && <ResultSummary entry={ssar.last.entry} expectOk />}
        {ssarStatus && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge color={ssarStatus.allowed ? 'green' : 'red'}>allowed: {String(!!ssarStatus.allowed)}</Badge>
            {ssarStatus.reason && <code className="break-all">{ssarStatus.reason}</code>}
          </div>
        )}
        <p className="text-sm text-slate-600">{t('1 つずつ聞く代わりに、「demo で bob ができること全部」も聞けます。', 'Instead of asking one by one, you can also ask for “everything bob can do in demo”.', '除了逐个查询，还可以查询“bob 在 demo 中能执行的全部操作”。')}</p>
        <Expectation ok>{t('201。status.incomplete false、resourceRules 15 行 (selfsubject* の create、configmaps / pods / services … の get/list/watch など) と nonResourceRules', '201. status.incomplete false, 15 resourceRules (create on selfsubject*, get/list/watch on configmaps / pods / services …) plus nonResourceRules', '201。status.incomplete 为 false，resourceRules 有 15 行（对 selfsubject* 的 create，对 configmaps、pods、services 等的 get/list/watch），另有 nonResourceRules。')}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t('bob が demo でできること (SelfSubjectRulesReview)', 'What bob can do in demo (SelfSubjectRulesReview)', 'bob 在 demo 中能执行哪些操作（SelfSubjectRulesReview）'), method: 'POST', path: kpath(RES.selfsubjectrulesreviews), identity: 'bob', body: { apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectRulesReview', spec: { namespace: 'demo' } } })}
          runId={rules.runId}
          sendLabel={t('聞く (POST)', 'Ask (POST)', '查询（POST）')}
          onResponse={rules.finish}
        />
        {rules.last && <ResultSummary entry={rules.last.entry} expectOk />}
        {rulesStatus?.resourceRules && (
          <Card>
            <h3 className="mb-2 text-sm font-semibold">
              {t(`resourceRules (${rulesStatus.resourceRules.length} 行)`, `resourceRules (${rulesStatus.resourceRules.length} rows)`, `resourceRules（${rulesStatus.resourceRules.length} 行）`)} <Badge>incomplete: {String(!!rulesStatus.incomplete)}</Badge>
            </h3>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-500">
                  <th className="w-48 py-1 pr-2">verbs</th>
                  <th className="w-40 py-1 pr-2">apiGroups</th>
                  <th className="py-1 pr-2">resources</th>
                  <th className="w-28 py-1">resourceNames</th>
                </tr>
              </thead>
              <tbody className="font-mono">
                {rulesStatus.resourceRules.map((r, i) => (
                  <tr key={i} className="border-b border-slate-100 align-top">
                    <td className="py-1 pr-2">{ruleCell(r.verbs)}</td>
                    <td className="py-1 pr-2">{(r.apiGroups ?? []).map((g) => (g === '' ? '""' : g)).join(', ')}</td>
                    <td className="py-1 pr-2 break-all">{ruleCell(r.resources)}</td>
                    <td className="py-1">{ruleCell(r.resourceNames)}</td>
                  </tr>
                ))}
                {(rulesStatus.nonResourceRules ?? []).map((r, i) => (
                  <tr key={`n${i}`} className="border-b border-slate-100 align-top text-slate-500">
                    <td className="py-1 pr-2">{ruleCell(r.verbs)}</td>
                    <td className="py-1 pr-2">nonResourceURLs</td>
                    <td className="py-1 pr-2 break-all" colSpan={2}>
                      {ruleCell(r.nonResourceURLs)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}
      </Step>

      <Step n={4} title={t('権限を足す (Role + RoleBinding)', 'Grant a permission (Role + RoleBinding)', '添加权限（Role 与 RoleBinding）')} done={!!podDeleter && bindings.some((b) => b.metadata.name === 'bob-pod-deleter')}>
        <PresetPicker presets={GRANT_PRESETS} value={grantId} onChange={setGrantId} />
        <Expectation ok={gp.ok}>{tr(gp.explain)}</Expectation>
        <HttpExchange
          spec={kubeSpec({
            label: tr(gp.title),
            method: gp.method,
            path: gp.path,
            identity: gp.identity,
            contentType: gp.contentType,
            params: [FM, ...(gp.dryRun ? [{ key: 'dryRun', value: 'All', hint: t('検証だけして保存しない', 'Validate but do not store', '仅校验，不保存') }] : [])],
            body: gp.body,
          })}
          runId={grant.runId}
          sendLabel={t('送る', 'Send', '发送')}
          onResponse={(e) => {
            setGrantOk(gp.ok);
            grant.finish(e);
          }}
        />
        {grant.last && (
          <ResultSummary entry={grant.last.entry} expectOk={grantOk}>
            {t('付けたあとは Step 3 で bob / delete / pods / demo を聞き直してみてください。', 'After granting, ask bob / delete / pods / demo again in Step 3.', '添加权限后，请在第 3 步再次查询 bob / delete / pods / demo。')}
          </ResultSummary>
        )}
        <Card>
          <h3 className="mb-2 text-sm font-semibold">{t('demo の Role と RoleBinding (ライブ)', 'Roles and RoleBindings in demo (live)', 'demo 中的 Role 与 RoleBinding（实时）')}</h3>
          <div className="space-y-1 text-xs">
            {bindings.map((b) => (
              <div key={b.metadata.name} className={`flex flex-wrap items-center gap-2 rounded px-2 py-1 ${SEED_BINDINGS.includes(b.metadata.name) ? '' : 'bg-amber-50'}`}>
                <Badge color={SEED_BINDINGS.includes(b.metadata.name) ? 'slate' : 'amber'}>{SEED_BINDINGS.includes(b.metadata.name) ? t('seed', 'seed', '初始绑定') : t('追加', 'added', '新增')}</Badge>
                <span className="font-mono font-semibold">RoleBinding {b.metadata.name}</span>
                <span className="font-mono text-slate-600">
                  {(b.subjects ?? []).map((s) => `${s.kind} ${s.name}`).join(', ')} → {b.roleRef?.kind} {b.roleRef?.name}
                </span>
              </div>
            ))}
            {roles.map((r) => (
              <div key={r.metadata.name} className="flex flex-wrap items-center gap-2 rounded bg-amber-50 px-2 py-1">
                <Badge color="amber">{t('追加', 'added', '新增')}</Badge>
                <span className="font-mono font-semibold">Role {r.metadata.name}</span>
                <span className="font-mono text-slate-600">{(r.rules ?? []).map((x) => `${(x.resources ?? []).join(',')}: ${(x.verbs ?? []).join(',')}`).join(' / ')}</span>
              </div>
            ))}
          </div>
        </Card>
        <Button variant="secondary" small disabled={busy || (!podDeleter && created.every((b) => !b.metadata.name.startsWith('bob-')))} onClick={() => void cleanupGrants()}>
          {t('pod-deleter と bob-* の RoleBinding を削除', 'Delete pod-deleter and the bob-* RoleBindings', '删除 pod-deleter 和 bob-* 的 RoleBinding')}
        </Button>
      </Step>

      <Step n={5} title={t('確かめる順番: 認可が先、探すのは後', 'Order of checks: authorize first, look up later', '鉴权先于对象查找')}>
        <PresetPicker presets={ORDER_PRESETS.map((p) => ({ id: p.id, ok: false, title: p.title }))} value={orderId} onChange={setOrderId} />
        <Expectation ok={false}>{tr(op.explain)}</Expectation>
        <HttpExchange spec={kubeSpec({ label: tr(op.title), method: op.method, path: kpath(RES.pods, 'nope'), identity: 'bob' })} runId={order.runId} sendLabel={op.method} onResponse={order.finish} />
        {order.last && <ResultSummary entry={order.last.entry} expectOk={false} />}
        <Note>
          {t(
            '権限のない人には「ある / ない」すら教えない、という順番です。だから 403 は「そのオブジェクトがある」ことを意味しません。',
            'Someone without permission is not even told whether the object exists. So a 403 does not mean the object is there.',
            '无权限的调用者无法得知对象是否存在。因此，403 并不表示对象存在。',
          )}
        </Note>
      </Step>

      <Step n={6} title={t('ServiceAccount: Pod やプログラムの ID', 'ServiceAccount: an identity for Pods and programs', '服务账号（ServiceAccount）：Pod 和程序使用的身份')} done={!!saToken}>
        <p className="text-sm text-slate-600">
          {t(
            'ユーザー (alice / bob) は Kubernetes の外 (ここではトークンファイル) で決まりますが、ServiceAccount は API のオブジェクトです。作って、トークンを発行し (TokenRequest)、それで API を呼びます。',
            'Users (alice / bob) are defined outside Kubernetes (a token file here), but a ServiceAccount is an API object. You create it, issue a token (TokenRequest), and call the API with it.',
            '用户 alice 和 bob 在 Kubernetes 之外定义，本实验使用令牌文件。ServiceAccount 是 Kubernetes API 对象。创建 ServiceAccount 后，通过 TokenRequest 签发令牌，再用令牌调用 API。',
          )}
        </p>
        <Expectation ok>{t('201。名前空間 demo に ServiceAccount reader ができる (409 ならもうある)', '201. ServiceAccount reader appears in demo (409 means it already exists)', '201。命名空间 demo 中创建了 ServiceAccount reader。若返回 409，表示该对象已存在。')}</Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t('ServiceAccount reader を作成', 'Create ServiceAccount reader', '创建 ServiceAccount reader'), method: 'POST', path: kpath(RES.serviceaccounts), params: [FM], body: { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'reader' } } })}
          runId={sa.runId}
          sendLabel={t('作成 (POST)', 'Create (POST)', '创建（POST）')}
          onResponse={sa.finish}
        />
        <Field label="expirationSeconds" hint={t('60 にすると 422 (10 分未満は不可)', '60 gives 422 (under 10 minutes is refused)', '设为 60 会返回 422，因为有效期不能少于 10 分钟。')}>
          <div className="flex flex-wrap items-start gap-3">
            <input type="number" className={`${inputBase} w-28`} value={ttl} onChange={(e) => setTtl(Number(e.target.value))} />
            <PresetPicker
              presets={[
                { id: '3600', ok: true, title: '3600' },
                { id: '60', ok: false, title: '60' },
              ]}
              value={String(ttl)}
              onChange={(id) => setTtl(Number(id))}
            />
          </div>
        </Field>
        <Expectation ok={ttl >= 600}>
          {ttl >= 600
            ? t(
                '201 TokenRequest。status.token が JWT。ペイロードは aud ["https://kubernetes.default.svc.cluster.local","k3s"]、iss "https://kubernetes.default.svc.cluster.local"、sub "system:serviceaccount:demo:reader"、kubernetes.io {namespace, serviceaccount {name, uid}}、exp/iat/nbf/jti',
                '201 TokenRequest. status.token is a JWT whose payload has aud ["https://kubernetes.default.svc.cluster.local","k3s"], iss "https://kubernetes.default.svc.cluster.local", sub "system:serviceaccount:demo:reader", kubernetes.io {namespace, serviceaccount {name, uid}} and exp/iat/nbf/jti',
                '201 TokenRequest。status.token 为 JWT，其 payload 包含 aud ["https://kubernetes.default.svc.cluster.local","k3s"]、iss "https://kubernetes.default.svc.cluster.local"、sub "system:serviceaccount:demo:reader"、kubernetes.io {namespace, serviceaccount {name, uid}} 以及 exp/iat/nbf/jti。',
              )
            : t('422 "spec.expirationSeconds: Invalid value: 60: may not specify a duration less than 10 minutes"', '422 "spec.expirationSeconds: Invalid value: 60: may not specify a duration less than 10 minutes"', '422 "spec.expirationSeconds: Invalid value: 60: may not specify a duration less than 10 minutes"')}
        </Expectation>
        <HttpExchange
          spec={kubeSpec({ label: t('reader のトークンを発行 (TokenRequest)', 'Issue a token for reader (TokenRequest)', '为 reader 签发令牌（TokenRequest）'), method: 'POST', path: kpath(RES.serviceaccounts, 'reader', 'token'), body: { apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest', spec: { expirationSeconds: ttl } } })}
          runId={sa.runId}
          disabled={!readerSa}
          sendLabel={t('発行 (POST)', 'Issue (POST)', '签发（POST）')}
          onResponse={(e) => {
            setTtlOk(ttl >= 600);
            sa.finish(e);
            const tok = responseJson<{ status?: { token?: string } }>(e)?.status?.token;
            if (tok) {
              setSaToken(tok);
              setTokens((xs) => [...xs.filter((x) => x.label !== 'sa:reader'), { label: 'sa:reader', token: tok }]);
            }
          }}
        />
        {sa.last && <ResultSummary entry={sa.last.entry} expectOk={sa.last.entry.request?.url.endsWith('/token') ? ttlOk : true} />}
        {saToken && (
          <>
            <JwtView raw={saToken} />
            <Note>{t('ID の選択肢に sa:reader が加わりました。Step 1 で聞けば username は system:serviceaccount:demo:reader。', 'sa:reader is now in the identity pickers. Ask in Step 1 and the username is system:serviceaccount:demo:reader.', 'sa:reader 已加入身份选项。在第 1 步查询时，username 为 system:serviceaccount:demo:reader。')}</Note>
            <Expectation ok={false}>
              {t(
                '403 "pods is forbidden: User \"system:serviceaccount:demo:reader\" cannot list resource \"pods\" …"。認証は通った (誰かは分かった) が、reader にはまだ何の Role も付いていない',
                '403 "pods is forbidden: User \"system:serviceaccount:demo:reader\" cannot list resource \"pods\" …". Authentication worked (we know who it is), but reader has no Role yet',
                '403 "pods is forbidden: User \"system:serviceaccount:demo:reader\" cannot list resource \"pods\" …"。身份认证已通过，但尚未为 reader 绑定任何 Role。',
              )}
            </Expectation>
            <HttpExchange spec={kubeSpec({ label: t('reader として Pod を一覧', 'List Pods as reader', '以 reader 身份列出 Pod'), path: kpath(RES.pods), identity: { token: saToken, label: 'sa:reader' } })} runId={saUse.runId} onResponse={saUse.finish} />
            {saUse.last && <ResultSummary entry={saUse.last.entry} expectOk={false} />}
          </>
        )}
        <Button variant="secondary" small disabled={busy || !readerSa} onClick={() => void cleanupSa()}>
          {t('ServiceAccount reader を削除', 'Delete ServiceAccount reader', '删除 ServiceAccount reader')}
        </Button>
      </Step>

      <Section title={t('エラーの意味', 'What the errors mean', '错误说明')}>
        <Card>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-slate-500">
                <th className="w-40 py-1 pr-2">{t('エラー', 'Error', '错误')}</th>
                <th className="py-1 pr-2">{t('原因', 'Cause', '原因')}</th>
                <th className="w-64 py-1">{t('対処', 'Fix', '处理方法')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">401 Unauthorized</td>
                <td className="py-1.5 pr-2">{t('誰か分からない: トークンがない・間違い・期限切れ。/version や /healthz でも同じ', 'Unknown caller: token missing, wrong or expired. Same even for /version and /healthz', '令牌缺失、错误或过期，服务器无法识别调用者。访问 /version 或 /healthz 时也会返回此错误。')}</td>
                <td className="py-1.5">{t('正しい Authorization: Bearer <token> を付ける', 'Send a valid Authorization: Bearer <token>', '发送有效的 Authorization: Bearer <token>')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">403 Forbidden</td>
                <td className="py-1.5 pr-2">{t('誰かは分かったが RBAC が許していない。message に User / 動詞 / リソース / 名前空間が入る', 'Known caller, but RBAC does not allow it. The message names user / verb / resource / namespace', '已识别调用者，但 RBAC 不允许该操作。message 中包含用户、动词、资源、命名空间。')}</td>
                <td className="py-1.5">{t('必要なルールを持つ Role を RoleBinding で付ける (権限のある人が)', 'Have someone with permission bind a Role with the needed rule', '由具备权限的用户通过 RoleBinding 绑定包含所需规则的 Role')}</td>
              </tr>
              <tr className="border-b border-slate-100 align-top">
                <td className="py-1.5 pr-2 font-mono">404 NotFound</td>
                <td className="py-1.5 pr-2">{t('認可は通ったが、オブジェクトがない', 'Authorized, but the object does not exist', '鉴权通过，但对象不存在。')}</td>
                <td className="py-1.5">{t('名前と名前空間を確かめる', 'Check the name and namespace', '检查名称和命名空间。')}</td>
              </tr>
              <tr className="align-top">
                <td className="py-1.5 pr-2 font-mono">422 Invalid</td>
                <td className="py-1.5 pr-2">{t('roleRef の変更 (field is immutable)、TokenRequest の期限が 10 分未満', 'Changing roleRef (field is immutable), or a TokenRequest under 10 minutes', '修改 roleRef（field is immutable），或 TokenRequest 的有效期少于 10 分钟')}</td>
                <td className="py-1.5">{t('RoleBinding は消して作り直す。expirationSeconds は 600 以上', 'Delete and recreate the RoleBinding; use expirationSeconds ≥ 600', '删除并重新创建 RoleBinding。将 expirationSeconds 设为至少 600。')}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      </Section>

      <Callout kind="warn" title={t('system:masters は RBAC を通らない', 'system:masters bypasses RBAC', 'system:masters 不经过 RBAC')}>
        {t(
          'admin (system:masters) が何でもできるのは、cluster-admin が付いているからではなく、このグループが認可の判定そのものを飛ばすからです。RoleBinding を消しても止められません。普段使いの ID には使わないのが原則です。',
          'admin (system:masters) can do anything not because cluster-admin is bound, but because this group skips the authorization decision itself. Deleting RoleBindings cannot stop it. As a rule, do not use it as an everyday identity.',
          'admin 属于 system:masters 组，可以直接跳过鉴权并执行任何操作。即使删除 RoleBinding，这个组的特权也会保留。日常操作应使用其他身份。',
        )}
      </Callout>

      <Callout kind="k8s" title={t('kubectl で同じものを見る', 'See the same with kubectl', '用 kubectl 查看相同的结果')}>
        <ul>
          <li>
            <code>kubectl auth whoami</code> — {t('Step 1 と同じ SelfSubjectReview', 'the same SelfSubjectReview as Step 1', '与第 1 步相同的 SelfSubjectReview')}
          </li>
          <li>
            <code>kubectl auth can-i delete pods -n demo --as bob</code> / <code>kubectl auth can-i --list -n demo</code> — {t('Step 3 (--as は admin のなりすまし)', 'Step 3 (--as is admin impersonating)', '第 3 步（admin 使用 --as 扮演 bob）')}
          </li>
          <li>
            <code>kubectl -n demo create role pod-deleter --verb=delete --resource=pods</code> / <code>kubectl -n demo create rolebinding bob-pod-deleter --role=pod-deleter --user=bob</code>
          </li>
          <li>
            <code>kubectl -n demo create token reader --duration=1h</code> — {t('Step 6 の TokenRequest', 'the TokenRequest of Step 6', '第 6 步的 TokenRequest')}
          </li>
          <li>
            {t(
              <>
                注意: k3s の admin kubeconfig で <code>kubectl --token=bob-token auth whoami</code> としても Username は system:admin のまま (クライアント証明書が先に認証される)。bob として試すなら <code>kubectl config set-credentials bob --token=bob-token</code> してから <code>kubectl --user=bob get secrets -n demo</code> → <code>Error from server (Forbidden): secrets is forbidden: User "bob" cannot list resource "secrets" in API group "" in the namespace "demo"</code>
              </>,
              <>
                Caution: with k3s’s admin kubeconfig, <code>kubectl --token=bob-token auth whoami</code> still says system:admin (the client certificate authenticates first). To act as bob, run <code>kubectl config set-credentials bob --token=bob-token</code>, then <code>kubectl --user=bob get secrets -n demo</code> → <code>Error from server (Forbidden): secrets is forbidden: User "bob" cannot list resource "secrets" in API group "" in the namespace "demo"</code>
              </>,
              <>
                注意：使用 k3s 的 admin kubeconfig 时，执行 <code>kubectl --token=bob-token auth whoami</code> 仍会显示 Username 为 system:admin，因为客户端证书会先完成身份认证。要以 bob 身份操作，请先运行 <code>kubectl config set-credentials bob --token=bob-token</code>，再运行 <code>kubectl --user=bob get secrets -n demo</code>，此时会返回 <code>Error from server (Forbidden): secrets is forbidden: User "bob" cannot list resource "secrets" in API group "" in the namespace "demo"</code>。
              </>,
            )}
          </li>
        </ul>
      </Callout>

      <Related
        links={[
          { to: '/extend/controller', label: t('自作コントローラ', 'A home-made controller', '编写控制器'), why: t('ServiceAccount + Role で動くプログラム。ルールを 1 行消すと 403', 'A program running as a ServiceAccount + Role. Remove one rule and it gets 403', '以 ServiceAccount 和 Role 运行的程序。删除一行规则后，请求会返回 403。') },
          { to: '/basics/resources', label: t('API リソース', 'API resources', 'API 资源'), why: t('動詞 × リソース × API グループ = RBAC のルールの形', 'verb × resource × API group = the shape of an RBAC rule', '动词 × 资源 × API 组 = RBAC 规则的组成形式') },
          { to: '/inspect/explorer', label: t('エクスプローラ', 'Explorer', 'API 资源浏览器'), why: t('ID を変えて何が見えるか試す', 'Try what each identity can see', '切换身份，观察各自能看到哪些资源') },
        ]}
      />
    </Page>
  );
}
