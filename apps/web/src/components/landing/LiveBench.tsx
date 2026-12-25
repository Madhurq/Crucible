import { useEffect, useRef, useState } from 'react'
import {
  cancelRun,
  createRun,
  fetchEngines,
  fetchRun,
  type EngineInfo,
  type RunSummary,
  type TestType,
} from '../../api'
import { subscribeToRun } from '../../runs/stream'
import {
  DEMO_BASE_URL,
  DEMO_PRESETS,
  buildRunRequest,
  defaultFormValues,
  engineForTestType,
} from '../../runs/config'
import { prefersReducedMotion } from '../../router'

type BenchStage = 'provisioning' | 'running' | 'teardown' | 'done'
type BenchStatus =
  | 'idle'
  | 'provisioning'
  | 'running'
  | 'teardown'
  | 'completed'
  | 'failed'
  | 'cancelled'
type Mode = 'checking' | 'real' | 'sim'

interface LogLine {
  stage: BenchStage | 'system'
  text: string
}

const PROFILES: TestType[] = ['SMOKE', 'LOAD', 'STRESS', 'SPIKE', 'SOAK']
const STAGES: Array<{ key: BenchStage; label: string }> = [
  { key: 'provisioning', label: 'Provisioning' },
  { key: 'running', label: 'Running' },
  { key: 'teardown', label: 'Teardown' },
  { key: 'done', label: 'Done' },
]

const CAPS: Record<TestType, { cpu: string; mem: string }> = {
  SMOKE: { cpu: '0.25', mem: '256M' },
  LOAD: { cpu: '0.5', mem: '512M' },
  STRESS: { cpu: '1.0', mem: '1024M' },
  SPIKE: { cpu: '0.5', mem: '512M' },
  SOAK: { cpu: '0.5', mem: '512M' },
}

function hashSeed(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i += 1) {
    h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  }
  return h >>> 0
}

function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        window.clearTimeout(timer)
        reject(new Error('aborted'))
      },
      { once: true },
    )
  })
}

function backendStageToBench(stage: string): BenchStage {
  if (stage === 'PROVISIONING' || stage === 'QUEUED') return 'provisioning'
  if (stage === 'RUNNING') return 'running'
  if (stage === 'TEARDOWN') return 'teardown'
  return 'done'
}

/** Live p95/RPS spark chart, redrawn from series data (canvas, no deps). */
function SparkChart({ p95, rps }: { p95: number[]; rps: number[] }) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const width = canvas.clientWidth
    const height = canvas.clientHeight
    if (width === 0 || height === 0) return
    const dpr = window.devicePixelRatio || 1
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.scale(dpr, dpr)
    ctx.clearRect(0, 0, width, height)

    ctx.strokeStyle = 'rgba(255,255,255,0.08)'
    ctx.lineWidth = 1
    for (let i = 1; i <= 3; i += 1) {
      const y = (height / 4) * i
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(width, y)
      ctx.stroke()
    }

    const draw = (values: number[], color: string) => {
      if (values.length < 2) return
      const max = Math.max(...values) * 1.15 || 1
      ctx.strokeStyle = color
      ctx.lineWidth = 1.6
      ctx.beginPath()
      values.forEach((v, i) => {
        const x = (i / (values.length - 1)) * (width - 8) + 4
        const y = height - 6 - (v / max) * (height - 14)
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      })
      ctx.stroke()
    }
    draw(p95, '#f59e0b')
    draw(rps, '#10b981')
  }, [p95, rps])

  return <canvas ref={ref} className="h-full w-full" aria-hidden="true" />
}

interface LiveBenchProps {
  profile: TestType
  onProfileChange: (profile: TestType) => void
}

/**
 * Interactive hero bench. Talks to the real API when the stack is
 * reachable (engines + runs + SSE, same code paths as the workbench);
 * otherwise falls back to a deterministic simulation with the same
 * controls, chart and lifecycle, labeled as simulated.
 */
export function LiveBench({ profile, onProfileChange }: LiveBenchProps) {
  const [mode, setMode] = useState<Mode>('checking')
  const [engines, setEngines] = useState<EngineInfo[]>([])
  const [preset, setPreset] = useState('/health')
  const [vus, setVus] = useState(5)
  const [duration, setDuration] = useState(10)
  const [status, setStatus] = useState<BenchStatus>('idle')
  const [logs, setLogs] = useState<LogLine[]>([])
  const [p95Series, setP95Series] = useState<number[]>([])
  const [rpsSeries, setRpsSeries] = useState<number[]>([])
  const [summary, setSummary] = useState<RunSummary | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [selectedStage, setSelectedStage] = useState<BenchStage | null>(null)
  const [elapsed, setElapsed] = useState(0)
  const [runId, setRunId] = useState<string | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const unsubscribeRef = useRef<(() => void) | null>(null)
  const pollRef = useRef<number | null>(null)
  const elapsedTimerRef = useRef<number | null>(null)
  const startedAtRef = useRef(0)
  const runTokenRef = useRef(0)
  const reduced = useRef(false)

  useEffect(() => {
    reduced.current = prefersReducedMotion()
  }, [])

  // Detect a reachable stack via the engine catalog (2.5s budget).
  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 2500)
    fetchEngines(controller.signal)
      .then((list) => {
        if (cancelled) return
        setEngines(list)
        setMode('real')
      })
      .catch(() => {
        if (!cancelled) setMode('sim')
      })
      .finally(() => window.clearTimeout(timer))
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [])

  // Reset sliders to the profile defaults when the profile changes.
  useEffect(() => {
    const defaults = defaultFormValues(profile)
    setVus(Number(defaults.vus) || 5)
    setDuration(Number(defaults.durationSeconds) || 10)
  }, [profile])

  const stopTimers = () => {
    if (pollRef.current !== null) window.clearInterval(pollRef.current)
    pollRef.current = null
    if (elapsedTimerRef.current !== null) window.clearInterval(elapsedTimerRef.current)
    elapsedTimerRef.current = null
  }

  const stopElapsed = () => {
    if (elapsedTimerRef.current !== null) window.clearInterval(elapsedTimerRef.current)
    elapsedTimerRef.current = null
  }

  // Full cleanup on unmount: abort sim, close SSE, clear timers.
  useEffect(
    () => () => {
      abortRef.current?.abort()
      unsubscribeRef.current?.()
      stopTimers()
    },
    [],
  )

  const appendLog = (stage: LogLine['stage'], text: string) => {
    if (!text.trim()) return
    setLogs((prev) => [...prev.slice(-39), { stage, text }])
  }

  const startElapsed = () => {
    startedAtRef.current = Date.now()
    setElapsed(0)
    stopElapsed()
    elapsedTimerRef.current = window.setInterval(() => {
      setElapsed(Math.round((Date.now() - startedAtRef.current) / 1000))
    }, 500)
  }

  const resetRun = () => {
    abortRef.current?.abort()
    unsubscribeRef.current?.()
    stopTimers()
    setLogs([])
    setP95Series([])
    setRpsSeries([])
    setSummary(null)
    setErrorMessage(null)
    setRunId(null)
    setElapsed(0)
  }

  const containerName = (engine: string, seedKey: string) =>
    `crucible-${engine}-${hashSeed(seedKey).toString(16).slice(0, 4)}`

  const runSimulation = async (token: number, signal: AbortSignal) => {
    const seed = hashSeed(`${profile}|${preset}|${vus}|${duration}`)
    const rand = mulberry32(seed)
    const engine = profile === 'SMOKE' ? 'hurl' : 'k6'
    const name = containerName(engine, `${seed}-sim`)
    const caps = CAPS[profile]
    const tickMs = reduced.current ? 700 : 260
    const totalTicks = Math.max(12, Math.min(44, Math.round(duration * 1.6)))
    const isAlive = () => runTokenRef.current === token && !signal.aborted

    setStatus('provisioning')
    appendLog('system', `simulation · ${profile} against demo-api${preset}`)
    await sleep(450, signal)
    if (!isAlive()) return
    appendLog('provisioning', `network ${name.replace('crucible', 'crucible-iso')} created`)
    await sleep(450, signal)
    if (!isAlive()) return
    appendLog('provisioning', `container ${name} started · cpu.max=${caps.cpu} mem=${caps.mem}`)
    setStatus('running')

    const base =
      preset.startsWith('/slow') ? 150 : preset.startsWith('/cpu-burn') ? 40 : preset.startsWith('/fast') ? 12 : 6
    let failed = false
    let peak = 0
    for (let i = 0; i < totalTicks; i += 1) {
      const progress = i / Math.max(1, totalTicks - 1)
      let p95 = base + rand() * base * 0.25 + vus * (preset.startsWith('/slow') ? 1.4 : 0.3)
      if (profile === 'SPIKE' && progress > 0.55 && progress < 0.8) p95 *= 2.6
      if (preset.startsWith('/cpu-burn')) p95 += progress * vus * 9
      if (profile === 'STRESS') p95 += progress * progress * vus * 6
      p95 = Math.round(p95)
      peak = Math.max(peak, p95)
      const rps = Math.max(20, Math.round(vus * (9 + rand() * 5) * (preset.startsWith('/slow') ? 0.35 : 1)))
      setP95Series((prev) => [...prev.slice(-59), p95])
      setRpsSeries((prev) => [...prev.slice(-59), rps])
      if (i % 6 === 0) appendLog('running', `p95 ${p95}ms · ${rps} rps · vus ${vus}`)
      if (profile === 'STRESS' && preset.startsWith('/slow') && vus >= 15 && p95 > 700) {
        appendLog('running', `container ${name} OOM-killed (mem=${caps.mem})`)
        failed = true
        break
      }
      await sleep(tickMs, signal)
      if (!isAlive()) return
    }
    if (signal.aborted) return

    setStatus('teardown')
    const teardownMs = 30 + Math.round(rand() * 30)
    appendLog('teardown', `[DEFER] container ${name} removed in ${teardownMs}ms`)
    await sleep(500, signal)
    if (!isAlive()) return
    stopElapsed()
    const finalRps = rpsSeries[rpsSeries.length - 1] ?? Math.round(vus * 10)
    setSummary({
      passed: !failed,
      totalChecks: profile === 'SMOKE' ? 1 : undefined,
      passedChecks: profile === 'SMOKE' && !failed ? 1 : undefined,
      failedChecks: failed ? 1 : 0,
      requestsPerSecond: finalRps,
      p95LatencyMs: peak,
      durationMs: Math.round(duration * 1000),
    })
    setStatus(failed ? 'failed' : 'completed')
    appendLog('system', failed ? 'run failed in simulation' : 'run completed in simulation')
  }

  const runReal = async (token: number) => {
    const values = {
      ...defaultFormValues(profile),
      baseUrl: DEMO_BASE_URL,
      checkPath: preset,
      vus: String(vus),
      durationSeconds: String(duration),
      maxVus: String(Math.max(vus, 15)),
      peakVus: String(Math.max(vus, 10)),
      baselineVus: '1',
    }
    const request = buildRunRequest(values, engines)
    const created = await createRun(request)
    if (runTokenRef.current !== token) return
    setRunId(created.id)
    setStatus('provisioning')
    appendLog('system', `run ${created.id.slice(0, 8)} queued · ${created.engine} → ${created.targetUrl}`)
    startElapsed()

    unsubscribeRef.current = subscribeToRun(created.id, {
      onEvent: (ev) => {
        if (runTokenRef.current !== token) return
        const stage = backendStageToBench(ev.stage)
        if (stage !== 'done') setStatus(stage)
        if (ev.logLine.trim()) appendLog(stage, ev.logLine)
        if (ev.summary) setSummary(ev.summary)
        if (ev.errorMessage) setErrorMessage(ev.errorMessage)
        if (stage === 'done') {
          stopElapsed()
          unsubscribeRef.current?.()
          if (pollRef.current !== null) window.clearInterval(pollRef.current)
          pollRef.current = null
          setStatus(ev.stage === 'COMPLETED' ? 'completed' : ev.stage === 'CANCELLED' ? 'cancelled' : 'failed')
        }
      },
      onError: () => {
        if (runTokenRef.current === token) appendLog('system', 'stream interrupted, polling for result…')
      },
    })

    pollRef.current = window.setInterval(() => {
      if (runTokenRef.current !== token) return
      void fetchRun(created.id)
        .then((run) => {
          if (runTokenRef.current !== token) return
          if (run.summary) setSummary(run.summary)
          if (run.errorMessage) setErrorMessage(run.errorMessage)
          const stage = backendStageToBench(run.status)
          setStatus(stage === 'done' ? (run.status === 'COMPLETED' ? 'completed' : run.status === 'CANCELLED' ? 'cancelled' : 'failed') : stage)
          if (stage === 'done') {
            stopElapsed()
            unsubscribeRef.current?.()
            if (pollRef.current !== null) window.clearInterval(pollRef.current)
            pollRef.current = null
          }
        })
        .catch(() => undefined)
    }, 3000)
  }

  const handleRun = () => {
    resetRun()
    const token = runTokenRef.current + 1
    runTokenRef.current = token
    setLogs([])
    setP95Series([])
    setRpsSeries([])
    setSummary(null)
    setErrorMessage(null)
    setSelectedStage(null)
    startElapsed()
    if (mode === 'real') {
      void runReal(token).catch((err: unknown) => {
        if (runTokenRef.current !== token) return
        stopElapsed()
        setStatus('failed')
        const message = err instanceof Error ? err.message : 'Run failed to start'
        setErrorMessage(message)
        appendLog('system', `run failed to start: ${message}`)
      })
    } else {
      const controller = new AbortController()
      abortRef.current = controller
      void runSimulation(token, controller.signal).catch((err: unknown) => {
        if (err instanceof Error && err.message === 'aborted') return
        if (runTokenRef.current !== token) return
        stopElapsed()
        setStatus('failed')
        setErrorMessage(err instanceof Error ? err.message : 'Simulation failed')
      })
    }
  }

  const handleCancel = () => {
    if (mode === 'sim') {
      abortRef.current?.abort()
      stopElapsed()
      setStatus('teardown')
      appendLog('teardown', '[DEFER] cancelling simulation, removing container…')
      window.setTimeout(() => {
        setStatus('cancelled')
        setSummary({ passed: false, failedChecks: 1 })
      }, 500)
      return
    }
    if (runId) {
      void cancelRun(runId).catch(() => appendLog('system', 'cancel request failed, still stopping locally'))
      appendLog('system', 'cancellation requested')
    }
  }

  const running = status === 'provisioning' || status === 'running' || status === 'teardown'
  const engineName = mode === 'real' ? engineForTestType(profile, engines) : profile === 'SMOKE' ? 'hurl' : 'k6'
  const caps = CAPS[profile]
  const stageIndex: Record<BenchStatus, number> = {
    idle: -1,
    provisioning: 0,
    running: 1,
    teardown: 2,
    completed: 3,
    failed: 3,
    cancelled: 3,
  }
  const activeIndex = stageIndex[status]
  const currentP95 = p95Series[p95Series.length - 1]
  const currentRps = rpsSeries[rpsSeries.length - 1]

  const traceRing = (stage: BenchStage) =>
    selectedStage === stage ? 'ring-1 ring-amber-400/70' : ''

  return (
    <div className="overflow-hidden rounded-lg border border-zinc-300 bg-[#0c0c0e] text-zinc-200 dark:border-white/15">
      {/* Header */}
      <div className="flex items-center gap-2 border-b border-white/[0.08] px-4 py-3">
        <span className="h-2.5 w-2.5 rounded-full bg-zinc-700" />
        <span className="h-2.5 w-2.5 rounded-full bg-zinc-700" />
        <span className="h-2.5 w-2.5 rounded-full bg-zinc-700" />
        <span className="ml-3 font-mono text-[11px] text-zinc-500">live bench</span>
        <span className="ml-auto font-mono text-[10px]">
          {mode === 'real' ? (
            <span className="text-emerald-400">Connected to your stack</span>
          ) : mode === 'sim' ? (
            <span className="text-amber-300">Simulation</span>
          ) : (
            <span className="text-zinc-500">Checking stack…</span>
          )}
        </span>
      </div>

      <div className="space-y-4 px-4 py-4">
        {/* Profile switcher */}
        <div className={`rounded-md p-1 ${traceRing('provisioning')}`}>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Test type">
            {PROFILES.map((p) => (
              <button
                key={p}
                type="button"
                aria-pressed={profile === p}
                onClick={() => onProfileChange(p)}
                disabled={running}
                className={`rounded-md border px-2.5 py-1.5 font-mono text-[11px] transition-colors disabled:opacity-50 ${
                  profile === p
                    ? 'border-amber-400/60 bg-amber-400/10 text-amber-200'
                    : 'border-white/10 text-zinc-400 hover:border-white/25 hover:text-zinc-100'
                }`}
              >
                {p}
              </button>
            ))}
          </div>
          {/* Target presets */}
          <div className="mt-3">
            <p className="text-[11px] text-zinc-500">Demo target</p>
            <div className="mt-1.5 flex flex-wrap gap-1.5" role="group" aria-label="Demo target preset">
              {DEMO_PRESETS.map((d) => (
                <button
                  key={d.path}
                  type="button"
                  aria-pressed={preset === d.path}
                  title={d.hint}
                  onClick={() => setPreset(d.path)}
                  disabled={running}
                  className={`rounded-md border px-2.5 py-1.5 font-mono text-[11px] transition-colors disabled:opacity-50 ${
                    preset === d.path
                      ? 'border-emerald-400/50 bg-emerald-400/10 text-emerald-200'
                      : 'border-white/10 text-zinc-400 hover:border-white/25 hover:text-zinc-100'
                  }`}
                >
                  {d.path}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Sliders */}
        <div className="grid grid-cols-2 gap-4">
          <label className="block">
            <span className="flex items-baseline justify-between text-[11px] text-zinc-500">
              Virtual users
              <span className="font-mono text-zinc-300 tabular-nums">{vus}</span>
            </span>
            <input
              type="range"
              min={1}
              max={30}
              value={vus}
              disabled={running || profile === 'SMOKE'}
              onChange={(e) => setVus(Number(e.target.value))}
              className="mt-1.5 w-full accent-amber-500 disabled:opacity-40"
            />
          </label>
          <label className="block">
            <span className="flex items-baseline justify-between text-[11px] text-zinc-500">
              Duration
              <span className="font-mono text-zinc-300 tabular-nums">{duration}s</span>
            </span>
            <input
              type="range"
              min={5}
              max={60}
              step={5}
              value={duration}
              disabled={running || profile === 'SMOKE'}
              onChange={(e) => setDuration(Number(e.target.value))}
              className="mt-1.5 w-full accent-amber-500 disabled:opacity-40"
            />
          </label>
        </div>

        <p className="font-mono text-[10px] text-zinc-600 tabular-nums">
          {engineName} · cpu.max={caps.cpu} mem={caps.mem} · {DEMO_BASE_URL}
          {preset}
        </p>

        {/* Run / cancel */}
        <div className="flex items-center gap-3">
          {running ? (
            <button
              type="button"
              onClick={handleCancel}
              className="rounded-md border border-rose-400/50 bg-rose-400/10 px-4 py-2 text-sm font-medium text-rose-200 transition-colors hover:bg-rose-400/20"
            >
              Cancel run
            </button>
          ) : (
            <button
              type="button"
              onClick={handleRun}
              className="rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-zinc-950 transition-colors hover:bg-amber-400"
            >
              {status === 'idle' ? 'Run test' : 'Run again'}
            </button>
          )}
          <span className="font-mono text-[11px] text-zinc-500 tabular-nums" aria-live="polite">
            {running ? `elapsed ${elapsed}s` : status === 'idle' ? 'ready' : ''}
          </span>
        </div>

        {/* Lifecycle stage ribbon (click to trace) */}
        <div>
          <div className="flex gap-1" role="group" aria-label="Run lifecycle">
            {STAGES.map((stage, i) => {
              const state =
                status === 'failed' && i === 3
                  ? 'failed'
                  : i < activeIndex || status === 'completed' || status === 'cancelled'
                    ? 'done'
                    : i === activeIndex
                      ? 'active'
                      : 'todo'
              return (
                <button
                  key={stage.key}
                  type="button"
                  aria-pressed={selectedStage === stage.key}
                  onClick={() => setSelectedStage((s) => (s === stage.key ? null : stage.key))}
                  className={`flex-1 rounded-sm px-1 py-1.5 text-center font-mono text-[9px] transition-colors sm:text-[10px] ${
                    state === 'failed'
                      ? 'bg-rose-500/20 text-rose-200'
                      : state === 'done'
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : state === 'active'
                          ? 'bg-amber-400/20 text-amber-200'
                          : 'bg-white/[0.04] text-zinc-500 hover:text-zinc-300'
                  } ${selectedStage === stage.key ? 'ring-1 ring-amber-400/80' : ''}`}
                >
                  {stage.label}
                </button>
              )
            })}
          </div>
          <p className="mt-1.5 text-[11px] text-zinc-600">
            {selectedStage === 'provisioning' && 'Provisioning uses the profile and preset above to build the container.'}
            {selectedStage === 'running' && 'Running streams events into the log below as the engine executes.'}
            {selectedStage === 'teardown' && 'Teardown is deferred: containers and networks are removed when the run ends, even on failure.'}
            {selectedStage === 'done' && 'The summary on completion comes from the run record persisted by the API.'}
            {!selectedStage && 'Select a stage to trace how it connects to the controls and output.'}
          </p>
        </div>

        {/* Chart */}
        <div className={`rounded-md border border-white/[0.08] p-2 ${traceRing('running')}`}>
          <div className="flex items-baseline justify-between px-1 pb-1">
            <p className="font-mono text-[10px] text-zinc-500">
              {mode === 'real' ? 'p95 / RPS from run events when reported' : 'p95 latency and throughput (simulated)'}
            </p>
            <p className="font-mono text-[10px] text-zinc-400 tabular-nums">
              {currentP95 !== undefined && <span className="text-amber-300">p95 {currentP95}ms</span>}
              {currentP95 !== undefined && currentRps !== undefined && ' · '}
              {currentRps !== undefined && <span className="text-emerald-300">{currentRps.toLocaleString()} rps</span>}
            </p>
          </div>
          <div className="h-24">
            {mode === 'real' ? (
              <div className="flex h-full items-center justify-center px-2 text-center text-[11px] leading-5 text-zinc-500">
                {running
                  ? 'Streaming events below. Metric points appear here when the engine reports them; the summary chart lives in the workbench.'
                  : 'Run a test to stream live events from your stack.'}
              </div>
            ) : (
              <SparkChart p95={p95Series} rps={rpsSeries} />
            )}
          </div>
        </div>

        {/* Log output */}
        <div
          className="h-40 space-y-1 overflow-y-auto rounded-md border border-white/[0.08] bg-black/40 p-3 font-mono text-[11px] leading-5"
          aria-label="Run output"
        >
          {logs.length === 0 && (
            <p className="text-zinc-600">
              {mode === 'real'
                ? 'No run yet. Pick a profile and press Run test.'
                : 'No run yet. Press Run test to execute a simulated run.'}
            </p>
          )}
          {logs.map((line, i) => (
            <p
              key={i}
              className={`rounded-sm px-1 ${
                selectedStage && line.stage === selectedStage
                  ? 'bg-amber-400/10 text-zinc-50'
                  : selectedStage
                    ? 'text-zinc-500'
                    : 'text-zinc-400'
              }`}
            >
              {line.text}
            </p>
          ))}
        </div>

        {/* Summary strip */}
        <div className={`rounded-md px-1 py-1 ${traceRing('teardown')}`}>
          {summary ? (
            <p className="font-mono text-[11px] leading-5 text-zinc-400 tabular-nums" aria-live="polite">
              <span className={summary.passed ? 'text-emerald-300' : 'text-rose-300'}>
                {summary.passed ? 'passed' : 'failed'}
              </span>
              {summary.totalChecks !== undefined &&
                ` · ${summary.passedChecks ?? 0}/${summary.totalChecks} checks`}
              {summary.p95LatencyMs !== undefined && ` · p95 ${Math.round(summary.p95LatencyMs)}ms`}
              {summary.requestsPerSecond !== undefined &&
                ` · ${Math.round(summary.requestsPerSecond).toLocaleString()} rps`}
              {errorMessage ? ` · ${errorMessage}` : ''}
            </p>
          ) : errorMessage ? (
            <p className="font-mono text-[11px] leading-5 text-rose-300" aria-live="polite">
              failed to start: {errorMessage}
            </p>
          ) : (
            <p className="text-[11px] text-zinc-600">
              Results appear here when a run finishes. Teardown always runs, even on failure.
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
