import { useEffect, useState, type ComponentType } from 'react';
import { JwtModal } from './components/JwtModal';
import { TracePanel } from './components/TracePanel';
import { Badge } from './components/ui';
import { setLang, t, tr, useLang, type Lang, type Text } from './lib/i18n';
import { Link, useLocation } from './lib/router';
import { useTrace } from './lib/trace';
import { Config } from './pages/Config';
import { Controller } from './pages/Controller';
import { Containers } from './pages/Containers';
import { ControlLoop } from './pages/ControlLoop';
import { Crd } from './pages/Crd';
import { DaemonSets } from './pages/DaemonSets';
import { Deployments } from './pages/Deployments';
import { Events } from './pages/Events';
import { Explorer } from './pages/Explorer';
import { Home } from './pages/Home';
import { Jobs } from './pages/Jobs';
import { Maintenance } from './pages/Maintenance';
import { NodeBasics } from './pages/NodeBasics';
import { NodeFailure } from './pages/NodeFailure';
import { Ownership } from './pages/Ownership';
import { Pdb } from './pages/Pdb';
import { Pods } from './pages/Pods';
import { Probes } from './pages/Probes';
import { Rbac } from './pages/Rbac';
import { RelationMap } from './pages/RelationMap';
import { ReplicaSets } from './pages/ReplicaSets';
import { Resources } from './pages/Resources';
import { Rollout } from './pages/Rollout';
import { Scheduling } from './pages/Scheduling';
import { Selectors } from './pages/Selectors';
import { Services } from './pages/Services';
import { StatefulSets } from './pages/StatefulSets';
import { Taints } from './pages/Taints';
import { Watch } from './pages/Watch';
import { Writes } from './pages/Writes';

type NavItem = { to: string; label: Text; page: ComponentType };

const NAV: Array<{ title: Text; items: NavItem[] }> = [
  { title: { ja: 'はじめに', en: 'Start here', 'zh-CN': '入门' }, items: [{ to: '/', label: { ja: 'この playground について', en: 'About this playground', 'zh-CN': '关于此实验平台' }, page: Home }] },
  {
    title: { ja: 'ワークロードの基本', en: 'Workload basics', 'zh-CN': '工作负载基础' },
    items: [
      { to: '/workloads/pods', label: { ja: 'Pod', en: 'Pods', 'zh-CN': 'Pod' }, page: Pods },
      { to: '/workloads/containers', label: { ja: 'コンテナ', en: 'Containers', 'zh-CN': '容器' }, page: Containers },
      { to: '/workloads/replicasets', label: { ja: 'ReplicaSet', en: 'ReplicaSets', 'zh-CN': 'ReplicaSet' }, page: ReplicaSets },
      { to: '/workloads/deployments', label: { ja: 'Deployment', en: 'Deployments', 'zh-CN': 'Deployment' }, page: Deployments },
      { to: '/workloads/statefulsets', label: { ja: 'StatefulSet', en: 'StatefulSets', 'zh-CN': 'StatefulSet' }, page: StatefulSets },
      { to: '/workloads/daemonsets', label: { ja: 'DaemonSet', en: 'DaemonSets', 'zh-CN': 'DaemonSet' }, page: DaemonSets },
      { to: '/workloads/jobs', label: { ja: 'Job と CronJob', en: 'Jobs and CronJobs', 'zh-CN': 'Job 和 CronJob' }, page: Jobs },
    ],
  },
  {
    title: { ja: 'API と制御ループ', en: 'The API and control loops', 'zh-CN': 'API 与控制回路' },
    items: [
      { to: '/basics/resources', label: { ja: 'すべては API オブジェクト', en: 'Everything is an API object', 'zh-CN': '一切都是 API 对象' }, page: Resources },
      { to: '/basics/control-loop', label: { ja: '宣言と制御ループ', en: 'Desired state and control loops', 'zh-CN': '期望状态与控制回路' }, page: ControlLoop },
      { to: '/basics/watch', label: { ja: 'Watch と resourceVersion', en: 'Watch and resourceVersion', 'zh-CN': 'Watch 与 resourceVersion' }, page: Watch },
      { to: '/basics/writes', label: { ja: '更新の衝突と Server-Side Apply', en: 'Conflicts and Server-Side Apply', 'zh-CN': '更新冲突与服务器端应用' }, page: Writes },
    ],
  },
  {
    title: { ja: 'ラベルとつながり', en: 'Labels and links', 'zh-CN': '标签与资源关系' },
    items: [
      { to: '/labels/selectors', label: { ja: 'ラベルセレクタで絞り込む', en: 'Querying with label selectors', 'zh-CN': '用标签选择器查询' }, page: Selectors },
      { to: '/labels/services', label: { ja: 'Service と EndpointSlice', en: 'Services and EndpointSlices', 'zh-CN': 'Service 和 EndpointSlice' }, page: Services },
      { to: '/labels/ownership', label: { ja: '所有と養子縁組', en: 'Ownership and adoption', 'zh-CN': '属主关系与收养' }, page: Ownership },
      { to: '/labels/map', label: { ja: '関係マップ', en: 'Relationship map', 'zh-CN': '关系图' }, page: RelationMap },
    ],
  },
  {
    title: { ja: 'ノードとスケジューリング', en: 'Nodes and scheduling', 'zh-CN': '节点与调度' },
    items: [
      { to: '/nodes/node', label: { ja: 'Node', en: 'Nodes', 'zh-CN': '节点' }, page: NodeBasics },
      { to: '/nodes/taints', label: { ja: 'Taint と Toleration', en: 'Taints and tolerations', 'zh-CN': '污点和容忍度' }, page: Taints },
      { to: '/nodes/scheduling', label: { ja: 'どのノードに置くか', en: 'Where Pods go', 'zh-CN': 'Pod 调度' }, page: Scheduling },
      { to: '/nodes/pdb', label: { ja: 'PodDisruptionBudget', en: 'PodDisruptionBudgets', 'zh-CN': 'PodDisruptionBudget' }, page: Pdb },
      { to: '/nodes/maintenance', label: { ja: 'ノードの保守 (cordon / drain)', en: 'Node maintenance (cordon / drain)', 'zh-CN': '节点维护（cordon、drain）' }, page: Maintenance },
      { to: '/nodes/failure', label: { ja: 'ノード障害とハートビート', en: 'Node failure and heartbeats', 'zh-CN': '节点故障与心跳' }, page: NodeFailure },
    ],
  },
  {
    title: { ja: 'ワークロードの運用', en: 'Running workloads', 'zh-CN': '工作负载运维' },
    items: [
      { to: '/workloads/rollout', label: { ja: 'ローリングアップデート', en: 'Rolling updates', 'zh-CN': '滚动更新' }, page: Rollout },
      { to: '/workloads/probes', label: { ja: 'readiness と liveness', en: 'Readiness and liveness', 'zh-CN': '就绪探针和存活探针' }, page: Probes },
      { to: '/workloads/config', label: { ja: 'ConfigMap と名前の参照', en: 'ConfigMaps and name references', 'zh-CN': 'ConfigMap 与名称引用' }, page: Config },
    ],
  },
  {
    title: { ja: 'アクセス制御と拡張', en: 'Access control and extension', 'zh-CN': '访问控制与扩展' },
    items: [
      { to: '/access/rbac', label: { ja: '認証と認可 (RBAC)', en: 'Authentication and RBAC', 'zh-CN': '身份认证与鉴权（RBAC）' }, page: Rbac },
      { to: '/extend/crd', label: { ja: 'CRD: 自分のリソース型', en: 'CRDs: your own resource type', 'zh-CN': '自定义资源定义（CRD）' }, page: Crd },
      { to: '/extend/controller', label: { ja: '自作コントローラ', en: 'A home-made controller', 'zh-CN': '编写控制器' }, page: Controller },
    ],
  },
  {
    title: { ja: 'インスペクター', en: 'Inspectors', 'zh-CN': '资源查看工具' },
    items: [
      { to: '/inspect/explorer', label: { ja: 'リソースエクスプローラー', en: 'Resource explorer', 'zh-CN': '资源浏览器' }, page: Explorer },
      { to: '/inspect/events', label: { ja: 'イベント', en: 'Events', 'zh-CN': '事件' }, page: Events },
    ],
  },
];

const ROUTES: Record<string, ComponentType> = Object.fromEntries(NAV.flatMap((s) => s.items.map((i) => [i.to, i.page])));

const TRACE_KEY = 'k8s-playground.trace-open';

type Status = { apiserver: boolean; nodes: Array<{ name: string; ready: boolean }>; version?: string | null };

function ClusterStatus() {
  const [status, setStatus] = useState<Status | null>(null);
  useEffect(() => {
    let alive = true;
    const check = () =>
      fetch('/api/status')
        .then((r) => r.json() as Promise<Status>)
        .then((s) => alive && setStatus(s))
        .catch(() => alive && setStatus({ apiserver: false, nodes: [] }));
    void check();
    const timer = setInterval(() => void check(), 10000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);
  const ready = status?.nodes.filter((n) => n.ready).length ?? 0;
  const total = status?.nodes.length ?? 0;
  const ok = !!status?.apiserver && total > 0 && ready === total;
  return (
    <span
      className="flex items-center gap-1.5 text-xs whitespace-nowrap text-slate-300"
      title={t('kube-apiserver の /readyz と、各ノードの Ready 条件 (10 秒ごと)', 'kube-apiserver /readyz and each node’s Ready condition (every 10 s)', '每 10 秒检查 kube-apiserver 的 /readyz 和各节点的 Ready 状况')}
    >
      <span className={`h-2 w-2 rounded-full ${status === null ? 'bg-slate-500' : ok ? 'bg-emerald-400' : status.apiserver ? 'bg-amber-400' : 'bg-rose-500'}`} />
      {status === null
        ? t('確認中', 'checking', '正在检查')
        : status.apiserver
          ? `kube-apiserver ${status.version ?? ''} · ${t('ノード', 'nodes', '节点')} ${ready}/${total} Ready`
          : t('kube-apiserver に接続できません', 'kube-apiserver unreachable', '无法连接到 kube-apiserver')}
    </span>
  );
}

const LANGS: Array<{ lang: Lang; label: string }> = [
  { lang: 'ja', label: '日本語' },
  { lang: 'en', label: 'English' },
  { lang: 'zh-CN', label: '简体中文' },
];

function LangSwitch({ lang }: { lang: Lang }) {
  return (
    <span className="flex overflow-hidden shrink-0 rounded border border-slate-600 text-[11px] whitespace-nowrap" role="group" aria-label={t('言語', 'Language', '语言')}>
      {LANGS.map((l) => (
        <button
          key={l.lang}
          lang={l.lang}
          type="button"
          onClick={() => setLang(l.lang)}
          aria-pressed={lang === l.lang}
          className={`px-2 py-0.5 ${lang === l.lang ? 'bg-indigo-500 font-semibold text-white' : 'text-slate-300 hover:bg-slate-700'}`}
        >
          {l.label}
        </button>
      ))}
    </span>
  );
}

export function App() {
  const lang = useLang();
  const { path } = useLocation();
  const Page = ROUTES[path] ?? Home;
  const [traceOpen, setTraceOpen] = useState(() => localStorage.getItem(TRACE_KEY) !== '0');
  const trace = useTrace();

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  const toggleTrace = (open: boolean) => {
    setTraceOpen(open);
    localStorage.setItem(TRACE_KEY, open ? '1' : '0');
  };

  return (
    <div className="flex h-full flex-col">
      <header className="flex h-12 shrink-0 items-center gap-4 bg-slate-900 px-4 text-white">
        <Link to="/" className="flex items-center gap-2 font-semibold whitespace-nowrap">
          <span>☸️</span> Kubernetes Playground
        </Link>
        <ClusterStatus />
        <nav className="ml-auto flex items-center gap-4 text-xs">
          <Link to="/labels/map" className="whitespace-nowrap hover:text-indigo-300">
            {t('関係マップ', 'Relationship map', '关系图')}
          </Link>
          <Link to="/inspect/events" className="whitespace-nowrap hover:text-indigo-300">
            {t('イベント', 'Events', '事件')}
          </Link>
          <button
            type="button"
            aria-pressed={traceOpen}
            title={traceOpen ? t('HTTP トレースを閉じる', 'Close the HTTP trace', '关闭 HTTP 跟踪') : t('HTTP トレースを開く', 'Open the HTTP trace', '打开 HTTP 跟踪')}
            className={`flex items-center gap-1.5 rounded px-2 py-1 whitespace-nowrap ${traceOpen ? 'bg-white/15 text-white' : 'text-slate-300 hover:bg-white/10 hover:text-white'}`}
            onClick={() => toggleTrace(!traceOpen)}
          >
            {t('HTTP トレース', 'HTTP trace', 'HTTP 跟踪')} <Badge color="indigo">{trace.length}</Badge>
            <span aria-hidden>{traceOpen ? '⟩' : '⟨'}</span>
          </button>
          <LangSwitch lang={lang} />
        </nav>
      </header>
      <div className="flex min-h-0 flex-1">
        <aside className="w-60 shrink-0 overflow-y-auto border-r border-slate-200 bg-white py-4">
          {NAV.map((section) => (
            <div key={section.title.en} className="mb-4">
              <div className="px-4 pb-1 text-[11px] font-semibold tracking-wide text-slate-400 uppercase">{tr(section.title)}</div>
              {section.items.map((item) => (
                <Link
                  key={item.to}
                  to={item.to}
                  className={`block px-4 py-1.5 text-sm ${path === item.to ? 'border-r-2 border-indigo-600 bg-indigo-50 font-semibold text-indigo-700' : 'text-slate-700 hover:bg-slate-50'}`}
                >
                  {tr(item.label)}
                </Link>
              ))}
            </div>
          ))}
        </aside>
        <main className="min-w-0 flex-1 overflow-y-auto">
          <Page key={path} />
        </main>
        {traceOpen ? (
          <TracePanel onClose={() => toggleTrace(false)} />
        ) : (
          // 閉じているあいだは右端に細い帯を残す。押すと開く (件数も見える)
          <button
            type="button"
            onClick={() => toggleTrace(true)}
            title={t('HTTP トレースを開く', 'Open the HTTP trace', '打开 HTTP 跟踪')}
            className="flex w-9 shrink-0 flex-col items-center gap-2 border-l border-slate-200 bg-white py-3 text-slate-600 hover:bg-indigo-50 hover:text-indigo-700"
          >
            <span aria-hidden className="text-sm">⟨</span>
            <span className="text-xs font-semibold whitespace-nowrap [writing-mode:vertical-rl]">{t('HTTP トレース', 'HTTP trace', 'HTTP 跟踪')}</span>
            <Badge color="indigo">{trace.length}</Badge>
          </button>
        )}
      </div>
      <JwtModal />
    </div>
  );
}
