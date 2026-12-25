import { useEffect, useRef, useState } from 'react'
import {
  cancelRun,
  isTerminalStage,
  type RunEventPayload,
  type RunResponse,
  type RunStatus,
  type RunSummary,
} from '../api'
import { subscribeToRun } from '../runs/stream'

interface RunMonitorProps {
  run: RunResponse
  onTerminal?: (event: RunEventPayload) => void
  onViewHistory?: (runId: string) => void
}

interface LogEntry {
  stage: string
  line: string
  timestamp: string
}

const STAGE_STYLES: Record<string, string> = {
  QUEUED: 'border-zinc-600/60 bg-zinc-700/20 text-zinc-300',
  PROVISIONING: 'border-sky-400/30 bg-sky-400/10 text-sky-300',
  RUNNING: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
  TEARDOWN: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
  COMPLETED: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
  FAILED: 'border-rose-400/30 bg-rose-400/10 text-rose-300',
  CANCELLED: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
}

function stageStyle(stage: string): string {
  return STAGE_STYLES[stage] ?? STAGE_STYLES.QUEUED
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/50 px-3 py-2">
      <dt className="text-[11px] text-zinc-500">{label}</dt>
      <dd className="mt-0.5 text-sm font-medium tabular-nums text-zinc-100">{value}</dd>
    </div>
  )
}

export function RunSummaryView({ summary, active = false }: { summary: RunSummary | null; active?: boolean }) {
  if (!summary) {
    return active ? null : <p className="text-xs text-zinc-500">No summary was saved for this run.</p>
  }

  const metrics: Array<{ label: string; value: string }> = []
  if (summary.totalChecks !== undefined) metrics.push({ label: 'Total checks', value: String(summary.totalChecks) })
  if (summary.passedChecks !== undefined) metrics.push({ label: 'Passed checks', value: String(summary.passedChecks) })
  if (summary.failedChecks !== undefined) metrics.push({ label: 'Failed checks', value: String(summary.failedChecks) })
  if (summary.durationMs !== undefined) metrics.push({ label: 'Duration', value: `${summary.durationMs} ms` })
  if (summary.totalRequests !== undefined) metrics.push({ label: 'Total requests', value: String(summary.totalRequests) })
  if (summary.requestsPerSecond !== undefined) {
    metrics.push({ label: 'Requests / sec', value: String(summary.requestsPerSecond) })
  }
  if (summary.errorRate !== undefined) metrics.push({ label: 'Error rate', value: `${(summary.errorRate * 100).toFixed(2)}%` })
  if (summary.avgLatencyMs !== undefined) metrics.push({ label: 'Avg latency', value: `${summary.avgLatencyMs} ms` })
  if (summary.minLatencyMs !== undefined) metrics.push({ label: 'Min latency', value: `${summary.minLatencyMs} ms` })
  if (summary.p95LatencyMs !== undefined) metrics.push({ label: 'p95 latency', value: `${summary.p95LatencyMs} ms` })
  if (summary.p99LatencyMs !== undefined) metrics.push({ label: 'p99 latency', value: `${summary.p99LatencyMs} ms` })
  if (summary.maxLatencyMs !== undefined) metrics.push({ label: 'Max latency', value: `${summary.maxLatencyMs} ms` })

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-[11px] font-medium text-zinc-400">Saved summary</p>
        <span
          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold tracking-wider ${
            summary.passed
              ? 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300'
              : 'border-rose-400/30 bg-rose-400/10 text-rose-300'
          }`}
        >
          {summary.passed ? 'PASSED' : 'FAILED'}
        </span>
      </div>

      {metrics.length > 0 && (
        <dl className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
          {metrics.map((metric) => (
            <Metric key={metric.label} label={metric.label} value={metric.value} />
          ))}
        </dl>
      )}

      {summary.checks && summary.checks.length > 0 && (
        <ul className="space-y-1.5">
          {summary.checks.map((check, index) => (
            <li
              key={`${check.name}-${index}`}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-zinc-800/70 bg-zinc-950/40 px-3 py-2 text-xs"
            >
              <span className={check.passed ? 'font-semibold text-emerald-400' : 'font-semibold text-rose-400'}>
                {check.passed ? 'PASS' : 'FAIL'}
              </span>
              <span className="font-mono text-zinc-300">{check.name}</span>
              {check.status !== undefined && <span className="text-zinc-500">HTTP {check.status}</span>}
              {check.durationMs !== undefined && <span className="text-zinc-500">{check.durationMs} ms</span>}
              {check.errors?.map((error) => (
                <span key={error} className="w-full text-rose-300/80">
                  {error}
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function RunMonitor({ run, onTerminal, onViewHistory }: RunMonitorProps) {
  const [stage, setStage] = useState<RunStatus>(run.status)
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [summary, setSummary] = useState<RunSummary | null>(run.summary)
  const [errorMessage, setErrorMessage] = useState<string | null>(run.errorMessage)
  const [streamIssue, setStreamIssue] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState<string | null>(null)
  const onTerminalRef = useRef(onTerminal)
  const logBoxRef = useRef<HTMLDivElement>(null)
  onTerminalRef.current = onTerminal

  useEffect(() => {
    if (isTerminalStage(run.status)) return
    const seen = new Set<string>()
    const unsubscribe = subscribeToRun(run.id, {
      onOpen: () => setStreamIssue(null),
      onError: () => setStreamIssue('Live log stream interrupted — reconnecting…'),
      onEvent: (event) => {
        const summaryKey = event.summary ? JSON.stringify(event.summary) : ''
        const key = `${event.timestamp}|${event.stage}|${event.logLine}|${summaryKey}|${event.errorMessage ?? ''}`
        if (seen.has(key)) return
        seen.add(key)
        if (event.logLine) {
          setLogs((previous) => [
            ...previous,
            { stage: event.stage, line: event.logLine, timestamp: event.timestamp },
          ])
        }
        if (isTerminalStage(event.stage)) {
          setStage(event.stage)
          setSummary(event.summary ?? null)
          setErrorMessage(event.errorMessage ?? null)
          setStreamIssue(null)
          setCancelling(false)
          onTerminalRef.current?.(event)
        } else {
          setStage(event.stage)
          setStreamIssue(null)
        }
      },
    })
    return unsubscribe
  }, [run.id, run.status])

  useEffect(() => {
    const box = logBoxRef.current
    if (box) box.scrollTop = box.scrollHeight
  }, [logs])

  const active = !isTerminalStage(stage)

  async function handleCancel() {
    setCancelling(true)
    setCancelError(null)
    try {
      await cancelRun(run.id)
    } catch (cause) {
      setCancelError(cause instanceof Error ? cause.message : 'Failed to cancel run')
      setCancelling(false)
    }
  }

  return (
    <section className="rounded-2xl border border-zinc-800/80 bg-zinc-900/30" aria-label={`Run ${run.id}`}>
      <div className="flex flex-col gap-3 border-b border-zinc-800/80 px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-md border border-amber-400/25 bg-amber-400/10 px-2 py-0.5 text-[11px] font-semibold tracking-wider text-amber-200">
              {run.testType}
            </span>
            <span className="font-mono text-xs text-zinc-500">{run.engine}</span>
            <span
              className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold tracking-wider ${stageStyle(stage)}`}
            >
              {stage}
            </span>
          </div>
          <p className="mt-2 truncate font-mono text-xs text-zinc-400" title={run.targetUrl}>
            {run.targetUrl}
          </p>
          <p className="mt-1 font-mono text-[11px] text-zinc-600">run {run.id}</p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {onViewHistory && !active && (
            <button
              type="button"
              onClick={() => onViewHistory(run.id)}
              className="rounded-md border border-zinc-700/70 bg-zinc-800/50 px-3 py-1.5 text-xs font-medium text-zinc-300 transition-colors hover:border-zinc-600 hover:bg-zinc-800 hover:text-zinc-100"
            >
              View in history
            </button>
          )}
          {active && (
            <button
              type="button"
              onClick={() => void handleCancel()}
              disabled={cancelling}
              className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-200 transition-colors hover:border-rose-400/50 hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {cancelling ? 'Cancelling…' : 'Cancel run'}
            </button>
          )}
        </div>
      </div>

      {cancelError && (
        <div className="border-b border-rose-500/20 bg-rose-500/10 px-5 py-2.5 text-xs text-rose-200">
          Cancel failed — {cancelError}
        </div>
      )}

      <div className="space-y-4 p-5">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] font-medium text-zinc-400">
              {active ? 'Live logs' : 'Run logs'}
            </p>
            {streamIssue && <p className="text-[11px] text-amber-300/80">{streamIssue}</p>}
          </div>
          <div
            ref={logBoxRef}
            role="log"
            aria-label="Run logs"
            className="mt-2 max-h-72 overflow-y-auto rounded-xl border border-zinc-800/80 bg-zinc-950/70 p-3 font-mono text-xs leading-5 text-zinc-300"
          >
            {logs.length === 0 ? (
              <p className="text-zinc-600">
                {active ? 'Waiting for run output…' : 'No logs were recorded for this run.'}
              </p>
            ) : (
              logs.map((entry, index) => (
                <p key={`${entry.timestamp}-${index}`} className="break-all">
                  <span className="mr-2 text-zinc-600">[{entry.stage.toLowerCase()}]</span>
                  {entry.line}
                </p>
              ))
            )}
          </div>
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200"
          >
            {errorMessage}
          </div>
        )}

        <RunSummaryView summary={summary} active={active} />
      </div>
    </section>
  )
}
