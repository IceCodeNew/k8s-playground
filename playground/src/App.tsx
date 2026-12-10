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
  { title: { ja: 'はじめに', en: 'Start here' }, items: [{ to: '/', label: { ja: 'この playground について', en: 'About this playground' }, page: Home }] },
  {
    title: { ja: 'ワークロードの基本', en: 'Workload basics' },
    items: [
      { to: '/workloads/pods', label: { ja: 'Pod', en: 'Pods' }, page: Pods },
      { to: '/workloads/containers', label: { ja: 'コンテナ', en: 'Containers' }, page: Containers },
      { to: '/workloads/replicasets', label: { ja: 'ReplicaSet', en: 'ReplicaSets' }, page: ReplicaSets },
      { to: '/workloads/deployments', label: { ja: 'Deployment', en: 'Deployments' }, page: Deployments },
      { to: '/workloads/statefulsets', label: { ja: 'StatefulSet', en: 'StatefulSets' }, page: StatefulSets },
      { to: '/workloads/daemonsets', label: { ja: 'DaemonSet', en: 'DaemonSets' }, page: DaemonSets },
      { to: '/workloads/jobs', label: { ja: 'Job と CronJob', en: 'Jobs and CronJobs' }, page: Jobs },
    ],
  },
  {
    title: { ja: 'API と制御ループ', en: 'The API and control loops' },
    items: [
      { to: '/basics/resources', label: { ja: 'すべては API オブジェクト', en: 'Everything is an API object' }, page: Resources },
      { to: '/basics/control-loop', label: { ja: '宣言と制御ループ', en: 'Desired state and control loops' }, page: ControlLoop },
      { to: '/basics/watch', label: { ja: 'Watch と resourceVersion', en: 'Watch and resourceVersion' }, page: Watch },
      { to: '/basics/writes', label: { ja: '更新の衝突と Server-Side Apply', en: 'Conflicts and Server-Side Apply' }, page: Writes },
    ],
  },
  {
    title: { ja: 'ラベルとつながり', en: 'Labels and links' },
    items: [
      { to: '/labels/selectors', label: { ja: 'ラベルセレクタで絞り込む', en: 'Querying with label selectors' }, page: Selectors },
      { to: '/labels/services', label: { ja: 'Service と EndpointSlice', en: 'Services and EndpointSlices' }, page: Services },
      { to: '/labels/ownership', label: { ja: '所有と養子縁組', en: 'Ownership and adoption' }, page: Ownership },
      { to: '/labels/map', label: { ja: '関係マップ', en: 'Relationship map' }, page: RelationMap },
    ],
  },
  {
    title: { ja: 'ノードとスケジューリング', en: 'Nodes and scheduling' },
    items: [
      { to: '/nodes/node', label: { ja: 'Node', en: 'Nodes' }, page: NodeBasics },
      { to: '/nodes/taints', label: { ja: 'Taint と Toleration', en: 'Taints and tolerations' }, page: Taints },
      { to: '/nodes/scheduling', label: { ja: 'どのノードに置くか', en: 'Where Pods go' }, page: Scheduling },
      { to: '/nodes/pdb', label: { ja: 'PodDisruptionBudget', en: 'PodDisruptionBudgets' }, page: Pdb },
      { to: '/nodes/maintenance', label: { ja: 'ノードの保守 (cordon / drain)', en: 'Node maintenance (cordon / drain)' }, page: Maintenance },
      { to: '/nodes/failure', label: { ja: 'ノード障害とハートビート', en: 'Node failure and heartbeats' }, page: NodeFailure },
    ],
  },
  {
    title: { ja: 'ワークロードの運用', en: 'Running workloads' },
    items: [
      { to: '/workloads/rollout', label: { ja: 'ローリングアップデート', en: 'Rolling updates' }, page: Rollout },
      { to: '/workloads/probes', label: { ja: 'readiness と liveness', en: 'Readiness and liveness' }, page: Probes },
      { to: '/workloads/config', label: { ja: 'ConfigMap と名前の参照', en: 'ConfigMaps and name references' }, page: Config },
    ],
  },
  {
    title: { ja: 'アクセス制御と拡張', en: 'Access control and extension' },
    items: [
      { to: '/access/rbac', label: { ja: '認証と認可 (RBAC)', en: 'Authentication and RBAC' }, page: Rbac },
      { to: '/extend/crd', label: { ja: 'CRD: 自分のリソース型', en: 'CRDs: your own resource type' }, page: Crd },
      { to: '/extend/controller', label: { ja: '自作コントローラ', en: 'A home-made controller' }, page: Controller },
    ],
  },
  {
    title: { ja: 'インスペクター', en: 'Inspectors' },
    items: [
      { to: '/inspect/explorer', label: { ja: 'リソースエクスプローラー', en: 'Resource explorer' }, page: Explorer },
      { to: '/inspect/events', label: { ja: 'イベント', en: 'Events' }, page: Events },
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
      title={t('kube-apiserver の /readyz と、各ノードの Ready 条件 (10 秒ごと)', 'kube-apiserver /readyz and each node’s Ready condition (every 10 s)')}
    >
      <span className={`h-2 w-2 rounded-full ${status === null ? 'bg-slate-500' : ok ? 'bg-emerald-400' : status.apiserver ? 'bg-amber-400' : 'bg-rose-500'}`} />
      {status === null
        ? t('確認中', 'checking')
        : status.apiserver
          ? `kube-apiserver ${status.version ?? ''} · ${t('ノード', 'nodes')} ${ready}/${total} Ready`
          : t('kube-apiserver に接続できません', 'kube-apiserver unreachable')}
    </span>
  );
}

const LANGS: Array<{ lang: Lang; label: string }> = [
  { lang: 'ja', label: '日本語' },
  { lang: 'en', label: 'English' },
];

function LangSwitch({ lang }: { lang: Lang }) {
  return (
    <span className="flex overflow-hidden rounded border border-slate-600 text-[11px]" role="group" aria-label="Language">
      {LANGS.map((l) => (
        <button
          key={l.lang}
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
            {t('関係マップ', 'Relationship map')}
          </Link>
          <Link to="/inspect/events" className="whitespace-nowrap hover:text-indigo-300">
            {t('イベント', 'Events')}
          </Link>
          <button
            type="button"
            aria-pressed={traceOpen}
            title={traceOpen ? t('HTTP トレースを閉じる', 'Close the HTTP trace') : t('HTTP トレースを開く', 'Open the HTTP trace')}
            className={`flex items-center gap-1.5 rounded px-2 py-1 whitespace-nowrap ${traceOpen ? 'bg-white/15 text-white' : 'text-slate-300 hover:bg-white/10 hover:text-white'}`}
            onClick={() => toggleTrace(!traceOpen)}
          >
            {t('HTTP トレース', 'HTTP trace')} <Badge color="indigo">{trace.length}</Badge>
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
            title={t('HTTP トレースを開く', 'Open the HTTP trace')}
            className="flex w-9 shrink-0 flex-col items-center gap-2 border-l border-slate-200 bg-white py-3 text-slate-600 hover:bg-indigo-50 hover:text-indigo-700"
          >
            <span aria-hidden className="text-sm">⟨</span>
            <span className="text-xs font-semibold whitespace-nowrap [writing-mode:vertical-rl]">{t('HTTP トレース', 'HTTP trace')}</span>
            <Badge color="indigo">{trace.length}</Badge>
          </button>
        )}
      </div>
      <JwtModal />
    </div>
  );
}
