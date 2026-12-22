import type { ReactNode } from 'react'
import type { HealthResponse } from '../api'
import { StatusBadge } from './StatusBadge'

interface SystemHealthProps {
  data: HealthResponse | null
  error: string | null
  loading: boolean
  lastUpdated: Date | null
  onRefresh: () => void
}

function HealthCard({
  title,
  subtitle,
  status,
  children,
}: {
  title: string
  subtitle: string
  status: 'UP' | 'DOWN' | 'UNKNOWN' | 'CHECKING'
  children: ReactNode
}) {
  return (
    <div className="flex min-h-40 flex-col bg-zinc-900/40 p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-zinc-100">{title}</p>
          <p className="mt-0.5 text-xs text-zinc-500">{subtitle}</p>
        </div>
        <StatusBadge status={status} />
      </div>
      <div className="mt-auto pt-5">{children}</div>
    </div>
  )
}

function ErrorLine({ message }: { message: string | null | undefined }) {
  if (!message) return null
  return (
    <p className="mt-2 line-clamp-2 font-mono text-[11px] leading-4 text-rose-300/80" title={message}>
      {message}
    </p>
  )
}

export function SystemHealth({ data, error, loading, lastUpdated, onRefresh }: SystemHealthProps) {
  const apiStatus = error ? 'DOWN' : data ? 'UP' : 'CHECKING'
  const postgresStatus = data?.postgres.status ?? (error ? 'UNKNOWN' : 'CHECKING')
  const orchestratorStatus = data?.orchestrator.status ?? (error ? 'UNKNOWN' : 'CHECKING')
  const dockerStatus = data?.orchestrator.dockerStatus ?? (error ? 'UNKNOWN' : 'CHECKING')
  const orchestrator = data?.orchestrator
  const overallDot = error ? 'bg-rose-400' : data ? (data.status === 'UP' ? 'bg-emerald-400' : 'bg-amber-400') : 'bg-zinc-500'

  return (
    <section className="overflow-hidden rounded-2xl border border-zinc-800/80 bg-zinc-900/40 shadow-2xl shadow-black/20">
      <div className="flex flex-col gap-3 border-b border-zinc-800/80 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2.5">
          <span className={`h-2 w-2 rounded-full ${overallDot} ${loading ? 'animate-pulse' : ''}`} />
          <h2 className="text-sm font-semibold tracking-tight text-zinc-100">System Health</h2>
          <span className="text-xs text-zinc-500">Live probe</span>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs text-zinc-500">
            {lastUpdated ? `Updated ${lastUpdated.toLocaleTimeString()}` : 'Connecting…'}
          </span>
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700/70 bg-zinc-800/50 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-600 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3.5 w-3.5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12a7.5 7.5 0 0 1 12.9-5.2M19.5 12a7.5 7.5 0 0 1-12.9 5.2" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M17.4 3.6v3.2h-3.2M6.6 20.4v-3.2h3.2" />
            </svg>
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="border-b border-rose-500/20 bg-rose-500/10 px-5 py-3 text-sm text-rose-200">
          Control plane unreachable — {error}
        </div>
      )}

      <div className="grid gap-px bg-zinc-800/60 sm:grid-cols-2 xl:grid-cols-4">
        <HealthCard title="Control Plane API" subtitle="Spring Boot REST" status={apiStatus}>
          <p className="text-sm text-zinc-400">
            {data ? 'Control plane responding' : 'Awaiting control plane'}
          </p>
          <div className="mt-3 flex items-center gap-2 font-mono text-[11px] text-zinc-500">
            <span className="rounded border border-zinc-700/60 bg-zinc-800/50 px-1.5 py-0.5 text-emerald-300/80">GET</span>
            <span>/api/health</span>
          </div>
        </HealthCard>

        <HealthCard title="PostgreSQL" subtitle="Live datastore probe" status={postgresStatus}>
          <p className="text-sm text-zinc-400">
            {data?.postgres.status === 'UP' ? 'Live query passed' : 'No live connection'}
          </p>
          <code className="mt-3 inline-block rounded border border-zinc-700/60 bg-zinc-800/50 px-2 py-1 font-mono text-[11px] text-zinc-400">
            SELECT 1
          </code>
          <ErrorLine message={data?.postgres.error} />
        </HealthCard>

        <HealthCard title="Go Orchestrator" subtitle="gRPC · CheckEngineHealth" status={orchestratorStatus}>
          <p className="text-sm text-zinc-400">
            {orchestratorStatus === 'UP'
              ? 'Health RPC reachable'
              : orchestratorStatus === 'DOWN'
                ? 'Health RPC unreachable'
                : 'Probe unavailable'}
          </p>
          <div className="mt-3 flex items-center gap-2 font-mono text-[11px] text-zinc-500">
            {orchestrator?.orchestratorVersion ? (
              <span className="rounded border border-zinc-700/60 bg-zinc-800/50 px-1.5 py-0.5">
                v{orchestrator.orchestratorVersion}
              </span>
            ) : (
              <span>version unknown</span>
            )}
            <span>HTTP/2</span>
          </div>
          <ErrorLine message={orchestrator?.status === 'DOWN' ? orchestrator.error : null} />
        </HealthCard>

        <HealthCard title="Docker Engine" subtitle="Via orchestrator socket" status={dockerStatus}>
          <div className="flex items-end justify-between gap-3">
            <div>
              <p className="text-3xl font-semibold tabular-nums tracking-tight text-zinc-50">
                {dockerStatus === 'UP' && orchestrator ? orchestrator.runningContainers : '—'}
              </p>
              <p className="text-xs text-zinc-500">running containers</p>
            </div>
            {orchestrator?.dockerVersion && (
              <span className="rounded-md border border-zinc-700/60 bg-zinc-800/50 px-2 py-1 font-mono text-[11px] text-zinc-300">
                v{orchestrator.dockerVersion}
              </span>
            )}
          </div>
          <ErrorLine
            message={
              orchestrator?.status === 'UP' && orchestrator.dockerStatus === 'DOWN' ? orchestrator.error : null
            }
          />
        </HealthCard>
      </div>
    </section>
  )
}
