import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchRun, fetchRuns, type RunResponse } from '../api'
import { RunMonitor } from './RunMonitor'

interface RunHistoryPanelProps {
  initialSelectedId?: string | null
}

const STATUS_STYLES: Record<string, string> = {
  QUEUED: 'border-zinc-600/60 bg-zinc-700/20 text-zinc-300',
  RUNNING: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
  COMPLETED: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
  FAILED: 'border-rose-400/30 bg-rose-400/10 text-rose-300',
  CANCELLED: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
}

function statusStyle(status: string): string {
  return STATUS_STYLES[status] ?? STATUS_STYLES.QUEUED
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return '—'
  const parsed = new Date(iso)
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString()
}

function RunHistoryDetail({ runId, onTerminal }: { runId: string; onTerminal: () => void }) {
  const [run, setRun] = useState<RunResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setRun(null)
    setError(null)
    fetchRun(runId, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setRun(next)
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : 'Failed to load run')
        }
      })
    return () => controller.abort()
  }, [runId])

  if (error) {
    return (
      <div role="alert" className="rounded-2xl border border-rose-500/30 bg-rose-500/10 px-5 py-4 text-sm text-rose-200">
        Failed to load run — {error}
      </div>
    )
  }
  if (!run) {
    return (
      <div className="rounded-2xl border border-zinc-800/80 bg-zinc-900/30 p-8 text-sm text-zinc-500">
        Loading run…
      </div>
    )
  }
  return <RunMonitor key={run.id} run={run} onTerminal={onTerminal} />
}

export function RunHistoryPanel({ initialSelectedId = null }: RunHistoryPanelProps) {
  const [runs, setRuns] = useState<RunResponse[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(initialSelectedId)
  const requestRef = useRef<AbortController | null>(null)

  const loadRuns = useCallback(async () => {
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    setLoading(true)
    try {
      const next = await fetchRuns(controller.signal)
      if (controller.signal.aborted) return
      setRuns(next)
      setError(null)
      setSelectedId((current) => {
        if (current && next.some((run) => run.id === current)) return current
        return next[0]?.id ?? null
      })
    } catch (cause) {
      if (controller.signal.aborted) return
      setError(cause instanceof Error ? cause.message : 'Failed to load runs')
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadRuns()
    return () => requestRef.current?.abort()
  }, [loadRuns])

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,360px)_minmax(0,1fr)]">
      <section className="rounded-2xl border border-zinc-800/80 bg-zinc-900/30">
        <div className="flex items-center justify-between gap-3 border-b border-zinc-800/80 px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-zinc-100">Runs</h2>
            <p className="text-[11px] text-zinc-500">{runs.length} saved in PostgreSQL</p>
          </div>
          <button
            type="button"
            onClick={() => void loadRuns()}
            disabled={loading}
            className="rounded-md border border-zinc-700/70 bg-zinc-800/50 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition-colors hover:border-zinc-600 hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        {error && (
          <div role="alert" className="mx-4 mt-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
            Failed to load runs — {error}
          </div>
        )}

        <div className="max-h-[32rem] space-y-1.5 overflow-y-auto p-3">
          {runs.length === 0 && !error ? (
            <p className="px-2 py-6 text-center text-sm text-zinc-500">
              {loading ? 'Loading runs…' : 'No runs yet. Start one from New Run.'}
            </p>
          ) : (
            runs.map((run) => {
              const selected = selectedId === run.id
              return (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => setSelectedId(run.id)}
                  aria-current={selected ? 'true' : undefined}
                  className={`block w-full rounded-xl border px-3.5 py-3 text-left transition ${
                    selected
                      ? 'border-amber-400/30 bg-amber-400/10'
                      : 'border-zinc-800/80 bg-zinc-950/40 hover:border-zinc-700 hover:bg-zinc-900/60'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium tracking-tight text-zinc-100">{run.testType}</span>
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wider ${statusStyle(run.status)}`}
                    >
                      {run.status}
                    </span>
                  </div>
                  <p className="mt-1.5 truncate font-mono text-[11px] text-zinc-500" title={run.targetUrl}>
                    {run.engine} · {run.targetUrl}
                  </p>
                  <p className="mt-1 text-[11px] text-zinc-600">{formatTimestamp(run.createdAt)}</p>
                </button>
              )
            })
          )}
        </div>
      </section>

      <div className="min-w-0">
        {selectedId ? (
          <RunHistoryDetail key={selectedId} runId={selectedId} onTerminal={() => void loadRuns()} />
        ) : (
          <div className="rounded-2xl border border-dashed border-zinc-800 p-10 text-center text-sm text-zinc-500">
            Select a run to inspect its logs and saved summary.
          </div>
        )}
      </div>
    </div>
  )
}
