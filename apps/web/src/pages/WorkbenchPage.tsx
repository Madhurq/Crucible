import { useState } from 'react'
import { NewRunPanel } from '../components/NewRunPanel'
import { RunHistoryPanel } from '../components/RunHistoryPanel'
import { SystemHealth } from '../components/SystemHealth'
import { useHealth } from '../useHealth'

type WorkbenchView = 'new-run' | 'history' | 'health'

function FlameIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path
        fillRule="evenodd"
        d="M12.963 2.286a.75.75 0 0 0-1.071-.136 9.742 9.742 0 0 0-3.539 6.176 7.547 7.547 0 0 1-1.705-1.715.75.75 0 0 0-1.152-.082A9 9 0 1 0 15.68 4.534a7.46 7.46 0 0 1-2.717-2.248ZM15.75 14.25a3.75 3.75 0 1 1-7.313-1.172c.628.465 1.35.81 2.133 1a5.99 5.99 0 0 1 1.925-3.545 3.75 3.75 0 0 1 3.255 3.717Z"
        clipRule="evenodd"
      />
    </svg>
  )
}

function PlayIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className={className} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="m8 5.5 10 6.5-10 6.5v-13Z" />
    </svg>
  )
}

function TargetIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="8.25" />
      <circle cx="12" cy="12" r="3.25" />
      <path strokeLinecap="round" d="M12 3.75v2.5M12 17.75v2.5M3.75 12h2.5M17.75 12h2.5" />
    </svg>
  )
}

function HistoryIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className={className} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.5v4h4" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4.5l3 1.8" />
    </svg>
  )
}

function PulseIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className={className} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 12h4l2.2-5 4.1 10 2.2-5H21" />
    </svg>
  )
}

const workbenchNav = [
  { view: 'new-run', label: 'New Run', icon: PlayIcon },
  { view: 'history', label: 'Run History', icon: HistoryIcon },
] as const

const mobileNav = [
  { view: 'new-run', label: 'New Run', icon: PlayIcon },
  { view: 'history', label: 'Run History', icon: HistoryIcon },
  { view: 'health', label: 'Health', icon: PulseIcon },
] as const

function navButtonClass(active: boolean): string {
  return active
    ? 'flex w-full items-center gap-3 rounded-lg border border-amber-400/20 bg-amber-400/10 px-3 py-2 text-left text-sm text-amber-100'
    : 'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-zinc-400 transition hover:bg-zinc-900 hover:text-zinc-100'
}

function headerFor(view: WorkbenchView) {
  if (view === 'new-run') {
    return {
      crumb: 'Crucible / Runs',
      title: 'New Run',
      subtitle: 'Launch a deterministic smoke check or load profile inside crucible-net.',
    }
  }
  if (view === 'history') {
    return {
      crumb: 'Crucible / Runs',
      title: 'Run History',
      subtitle: 'Active runs and saved summaries backed by PostgreSQL.',
    }
  }
  return {
    crumb: 'Crucible / System',
    title: 'System Health',
    subtitle: 'Live probes across the control plane, orchestrator, and container engine.',
  }
}

export default function WorkbenchPage() {
  const { data, error, loading, lastUpdated, refresh } = useHealth()
  const [view, setView] = useState<WorkbenchView>('new-run')
  const [historyTarget, setHistoryTarget] = useState<string | null>(null)

  function openView(next: WorkbenchView) {
    if (next === 'history') setHistoryTarget(null)
    setView(next)
  }

  function openHistory(runId: string) {
    setHistoryTarget(runId)
    setView('history')
  }

  const header = headerFor(view)

  return (
    <div className="relative min-h-screen">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[70] focus:rounded-md focus:bg-amber-500 focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-zinc-950"
      >
        Skip to content
      </a>
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_top_left,rgba(251,191,36,0.08),transparent_50%)]"
      />

      <div className="relative flex min-h-screen">
        <aside className="hidden w-64 shrink-0 flex-col border-r border-zinc-800/70 bg-zinc-950/70 p-4 lg:flex">
          <div className="flex items-center gap-3 px-2 py-2">
            <div className="flex h-9 w-9 items-center justify-center rounded-md bg-amber-500 text-zinc-950">
              <FlameIcon className="h-5 w-5" />
            </div>
            <div>
              <p className="text-sm font-semibold tracking-tight">Crucible</p>
              <p className="text-[11px] text-zinc-500">Testing Workbench</p>
            </div>
          </div>

          <nav className="mt-8 space-y-6">
            <div>
              <p className="px-3 text-[11px] font-medium text-zinc-500">Workbench</p>
              <div className="mt-2 space-y-1">
                {workbenchNav.map((item) => {
                  const active = view === item.view
                  return (
                    <button
                      key={item.view}
                      type="button"
                      onClick={() => openView(item.view)}
                      aria-current={active ? 'page' : undefined}
                      className={navButtonClass(active)}
                    >
                      <item.icon className={`h-4 w-4 ${active ? 'text-amber-300' : 'text-zinc-600'}`} />
                      <span>{item.label}</span>
                      {active && (
                        <span className="ml-auto text-[10px] text-amber-300/80">Open</span>
                      )}
                    </button>
                  )
                })}
                <button
                  type="button"
                  disabled
                  className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-zinc-500 disabled:cursor-not-allowed"
                >
                  <TargetIcon className="h-4 w-4 text-zinc-600" />
                  <span>Targets</span>
                  <span className="ml-auto rounded border border-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-600">
                    Soon
                  </span>
                </button>
              </div>
            </div>

            <div>
              <p className="px-3 text-[11px] font-medium text-zinc-500">System</p>
              <div className="mt-2 space-y-1">
                <button
                  type="button"
                  onClick={() => openView('health')}
                  aria-current={view === 'health' ? 'page' : undefined}
                  className={navButtonClass(view === 'health')}
                >
                  <PulseIcon className={`h-4 w-4 ${view === 'health' ? 'text-amber-300' : 'text-zinc-600'}`} />
                  System Health
                  {view === 'health' && (
                    <span className="ml-auto text-[10px] text-amber-300/80">Live</span>
                  )}
                </button>
              </div>
            </div>
          </nav>

          <div className="mt-auto border-t border-zinc-800/70 px-3 pt-4">
            <a
              href="/"
              className="mb-3 block text-[13px] font-medium text-amber-300/80 transition-colors hover:text-amber-200"
            >
              ← Landing
            </a>
            <p className="font-mono text-[11px] text-zinc-600">v0.1.0 · phase 2a</p>
            <p className="mt-1 text-[11px] text-zinc-600">Deterministic by design.</p>
          </div>
        </aside>

        <main id="main" tabIndex={-1} className="min-w-0 flex-1 outline-none">
          <div className="flex items-center gap-3 border-b border-zinc-800/70 px-6 py-4 lg:hidden">
            <div className="flex h-8 w-8 items-center justify-center rounded-md bg-amber-500 text-zinc-950">
              <FlameIcon className="h-4 w-4" />
            </div>
            <span className="text-sm font-semibold">Crucible</span>
            <span className="ml-auto text-[11px] text-zinc-500">Phase 2A</span>
          </div>

          <div className="flex gap-1 overflow-x-auto border-b border-zinc-800/70 px-4 py-2 lg:hidden">
            {mobileNav.map((item) => {
              const active = view === item.view
              return (
                <button
                  key={item.view}
                  type="button"
                  onClick={() => openView(item.view)}
                  aria-current={active ? 'page' : undefined}
                  className={`inline-flex shrink-0 items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    active
                      ? 'border border-amber-400/20 bg-amber-400/10 text-amber-100'
                      : 'border border-transparent text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100'
                  }`}
                >
                  <item.icon className="h-3.5 w-3.5" />
                  {item.label}
                </button>
              )
            })}
          </div>

          <header className="border-b border-zinc-800/70 px-6 py-6 lg:px-10 lg:py-8">
            <p className="text-[12px] font-medium text-amber-400/80">{header.crumb}</p>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <h1 className="text-2xl font-semibold tracking-tight text-zinc-50 lg:text-3xl">{header.title}</h1>
                <p className="mt-1 text-sm text-zinc-400">{header.subtitle}</p>
              </div>
              {view === 'health' && <p className="text-xs text-zinc-500">Auto-refresh · 5s</p>}
            </div>
          </header>

          <div className="space-y-8 px-6 py-8 lg:px-10">
            {view === 'health' && (
              <>
                <SystemHealth
                  data={data}
                  error={error}
                  loading={loading}
                  lastUpdated={lastUpdated}
                  onRefresh={refresh}
                />

                <section className="grid gap-4 lg:grid-cols-[1.35fr_1fr]">
                  <div className="rounded-2xl border border-zinc-800/80 bg-zinc-900/30 p-5">
                    <p className="text-[11px] font-medium text-zinc-500">Phase 2A</p>
                    <h2 className="mt-2 text-lg font-medium tracking-tight text-zinc-100">
                      The workbench runs real tests.
                    </h2>
                    <p className="mt-2 max-w-2xl text-sm leading-6 text-zinc-400">
                      Hurl smoke checks and k6 load profiles execute in isolated containers on crucible-net. Logs
                      stream over SSE, summaries persist in PostgreSQL, and every container is force-removed on
                      teardown.
                    </p>
                    <div className="mt-5 flex flex-wrap gap-2">
                      {['Web → API', 'API → gRPC', 'Orchestrator → Docker', 'SSE → Browser'].map((path) => (
                        <span
                          key={path}
                          className="rounded-md border border-zinc-800 bg-zinc-950/60 px-2.5 py-1 font-mono text-[11px] text-zinc-500"
                        >
                          {path}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="rounded-2xl border border-zinc-800/80 bg-zinc-900/30 p-5">
                    <div className="flex items-center justify-between gap-3">
                      <h2 className="text-sm font-medium text-zinc-100">Demo target</h2>
                      <span className="font-mono text-[11px] text-zinc-500">demo-api:8080</span>
                    </div>
                    <ul className="mt-4 space-y-2 font-mono text-xs text-zinc-400">
                      <li><span className="mr-2 text-emerald-400">GET</span>/health</li>
                      <li><span className="mr-2 text-emerald-400">GET</span>/fast</li>
                      <li><span className="mr-2 text-emerald-400">GET</span>/slow?ms=150</li>
                      <li><span className="mr-2 text-emerald-400">GET</span>/cpu-burn?ms=50</li>
                      <li><span className="mr-2 text-sky-400">POST</span>/mem-leak?mb=10</li>
                      <li><span className="mr-2 text-sky-400">POST</span>/mem-reset</li>
                    </ul>
                  </div>
                </section>
              </>
            )}

            {view === 'new-run' && <NewRunPanel onViewHistory={openHistory} />}

            {view === 'history' && <RunHistoryPanel initialSelectedId={historyTarget} />}
          </div>
        </main>
      </div>
    </div>
  )
}
