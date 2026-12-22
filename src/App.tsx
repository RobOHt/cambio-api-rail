import { useState } from 'react';
import { Code2, Database, FileSearch, GitBranch, ExternalLink, Server } from 'lucide-react';
import BenchmarksParityTab from './components/BenchmarksParityTab';
import IngestionTab from './components/IngestionTab';
import ReactiveDagTab from './components/ReactiveDagTab';
import SchemaAuditTab from './components/SchemaAuditTab';

type TabId = 'schema' | 'ingestion' | 'dag' | 'benchmarks';

const TABS: Array<{ id: TabId; label: string; subtitle: string; icon: typeof FileSearch }> = [
  {
    id: 'schema',
    label: '1. Live OpenAPI Audit & Ninja v2',
    subtitle: '12 live api.cambio.ai findings -> 0',
    icon: FileSearch,
  },
  {
    id: 'ingestion',
    label: '2. Partial-Quarantine Import & Calendarizer',
    subtitle: 'Idempotency-Key + rebill guard',
    icon: Server,
  },
  {
    id: 'dag',
    label: '3. Reactive DAG & Keyset Sync Lab',
    subtitle: '18ms outbox + OFFSET drift proof',
    icon: GitBranch,
  },
  {
    id: 'benchmarks',
    label: '4. Django 5 SQL Benchmarks & 52 Parity Checks',
    subtitle: '75K readings + SHA-256 suite',
    icon: Database,
  },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('schema');

  return (
    <div className="min-h-screen bg-[#F7F9F8] text-[#11181C]">
      {/* Crisp Cambio-inspired Header */}
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto max-w-7xl px-4 py-5 sm:px-6 lg:px-8">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-[#0D5C5B] px-2.5 py-0.5 text-[11px] font-semibold tracking-wide text-white">
                  CAMBIO API RAIL
                </span>
                <span className="rounded-full border border-teal-200 bg-teal-50 px-2.5 py-0.5 font-mono-code text-[11px] font-medium text-teal-900">
                  Django 5 · Django Ninja · PostgreSQL / SQLite · 52/52 SHA-256 Parity
                </span>
              </div>
              <h1 className="font-serif-display mt-2 text-3xl tracking-tight text-slate-950 sm:text-4xl">
                Backend API v2, Idempotent Ingestion &amp; Reactive Sync Workbench
              </h1>
              <p className="mt-1 max-w-3xl text-sm text-slate-600">
                Built from a live audit of <code className="font-mono-code text-teal-800">api.cambio.ai/schema/</code> (1,552-line DRF OpenAPI spec),{' '}
                <code className="font-mono-code text-teal-800">app.cambio.ai/component-library</code>, and{' '}
                <code className="font-mono-code text-teal-800">help.cambio.ai</code> — targeting Django Ninja migration, query performance, and real-time sync.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <a
                href="https://github.com/RobOHt/cambio-api-rail"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 font-medium text-slate-800 hover:bg-slate-50"
              >
                <Code2 className="h-3.5 w-3.5" /> Source &amp; Django Backend
                <ExternalLink className="h-3 w-3 text-slate-400" />
              </a>
              <a
                href="https://api.cambio.ai/docs"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-teal-200 bg-teal-50 px-3 py-2 font-medium text-teal-900 hover:bg-teal-100"
              >
                Live api.cambio.ai/docs
                <ExternalLink className="h-3 w-3 text-teal-700" />
              </a>
            </div>
          </div>

          {/* 4-Tab Navigation */}
          <nav className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4" aria-label="Workspaces">
            {TABS.map((t) => {
              const Icon = t.icon;
              const isActive = activeTab === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => setActiveTab(t.id)}
                  className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition ${
                    isActive
                      ? 'border-[#0D5C5B] bg-[#0D5C5B] text-white shadow-xs'
                      : 'border-slate-200 bg-slate-50/80 text-slate-800 hover:border-slate-300 hover:bg-white'
                  }`}
                >
                  <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${isActive ? 'text-teal-200' : 'text-[#0D5C5B]'}`} />
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold">{t.label}</div>
                    <div className={`truncate text-[11px] ${isActive ? 'text-teal-100/90' : 'text-slate-500'}`}>
                      {t.subtitle}
                    </div>
                  </div>
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {/* Workspace Body */}
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
        {activeTab === 'schema' && <SchemaAuditTab />}
        {activeTab === 'ingestion' && <IngestionTab />}
        {activeTab === 'dag' && <ReactiveDagTab />}
        {activeTab === 'benchmarks' && <BenchmarksParityTab />}
      </main>

      {/* Footer */}
      <footer className="mt-8 border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-4 py-4 text-xs text-slate-500 sm:px-6 lg:px-8">
          <span>
            Built by <strong>Robin Zhong</strong> (Waterloo, ON) — grounded strictly in public Cambio AI documentation, component library, and live OpenAPI schema.
          </span>
          <span className="font-mono-code">
            backend/core/api.py (Django 5 + Django Ninja) · 52/52 SHA-256 verified
          </span>
        </div>
      </footer>
    </div>
  );
}
