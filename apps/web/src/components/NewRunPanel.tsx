import { useEffect, useState, type FormEvent } from 'react'
import {
  TEST_TYPES,
  createRun,
  fetchEngines,
  type CreateRunRequest,
  type EngineInfo,
  type RunResponse,
} from '../api'
import {
  DEMO_PRESETS,
  buildRunRequest,
  defaultFormValues,
  engineForTestType,
  engineImage,
  type NumericField,
  type RunFormValues,
} from '../runs/config'
import { RunMonitor } from './RunMonitor'

interface NewRunPanelProps {
  onViewHistory?: (runId: string) => void
}

const TEST_TYPE_HINTS: Record<string, string> = {
  SMOKE: 'hurl · deterministic HTTP checks',
  LOAD: 'k6 · constant virtual users',
  STRESS: 'k6 · ramps 25% → 60% → 100% → 0',
  SPIKE: 'k6 · sharp peak over a low baseline',
  SOAK: 'k6 · sustained hold with ramp up/down',
}

function NumericInput({
  id,
  label,
  value,
  hint,
  onChange,
}: {
  id: string
  label: string
  value: string
  hint?: string
  onChange: (value: string) => void
}) {
  return (
    <label htmlFor={id} className="block">
      <span className="text-xs font-medium text-zinc-300">{label}</span>
      <input
        id={id}
        type="number"
        min={1}
        step={1}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="mt-1.5 w-full rounded-lg border border-zinc-700/80 bg-zinc-950/70 px-3 py-2 text-sm tabular-nums text-zinc-100 outline-none transition focus:border-amber-400/50 focus:ring-1 focus:ring-amber-400/30"
      />
      {hint && <span className="mt-1 block text-[11px] text-zinc-500">{hint}</span>}
    </label>
  )
}

export function NewRunPanel({ onViewHistory }: NewRunPanelProps) {
  const [values, setValues] = useState<RunFormValues>(() => defaultFormValues('SMOKE'))
  const [engines, setEngines] = useState<EngineInfo[]>([])
  const [enginesNotice, setEnginesNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [activeRun, setActiveRun] = useState<RunResponse | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    fetchEngines(controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return
        setEngines(list)
        setEnginesNotice(null)
      })
      .catch((cause) => {
        if (controller.signal.aborted) return
        setEnginesNotice(cause instanceof Error ? cause.message : 'Engine catalog unavailable')
      })
    return () => controller.abort()
  }, [])

  const engine = engineForTestType(values.testType, engines)
  const image = engineImage(engine, engines)
  const isSmoke = values.testType === 'SMOKE'

  function update<K extends keyof RunFormValues>(field: K, value: RunFormValues[K]) {
    setValues((previous) => ({ ...previous, [field]: value }))
  }

  function updateNumber(field: NumericField, value: string) {
    setValues((previous) => ({ ...previous, [field]: value }))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    let request: CreateRunRequest
    try {
      request = buildRunRequest(values, engines)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Invalid run configuration')
      return
    }
    setSubmitting(true)
    try {
      const created = await createRun(request)
      setActiveRun(created)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Failed to start run')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="space-y-6">
      <form
        onSubmit={(event) => void handleSubmit(event)}
        className="rounded-2xl border border-zinc-800/80 bg-zinc-900/30 p-5 lg:p-6"
      >
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-medium tracking-tight text-zinc-100">Configure a run</h2>
          <p className="text-sm text-zinc-400">
            The engine is selected from the test type. Targets run from the orchestrator on{' '}
            <code className="font-mono text-xs text-zinc-300">crucible-net</code>.
          </p>
        </div>

        <div className="mt-6 space-y-5">
          <fieldset>
            <legend className="text-[12px] font-medium text-zinc-400">Test type</legend>
            <div className="mt-2 flex flex-wrap gap-2">
              {TEST_TYPES.map((testType) => {
                const selected = values.testType === testType
                return (
                  <button
                    key={testType}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => update('testType', testType)}
                    className={`rounded-lg border px-3.5 py-2 text-xs font-semibold tracking-wider transition ${
                      selected
                        ? 'border-amber-400/40 bg-amber-400/15 text-amber-200'
                        : 'border-zinc-700/70 bg-zinc-950/50 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200'
                    }`}
                  >
                    {testType}
                  </button>
                )
              })}
            </div>
            <p className="mt-2 text-[11px] text-zinc-500">{TEST_TYPE_HINTS[values.testType]}</p>
          </fieldset>

          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/50 px-4 py-3">
              <p className="text-[12px] text-zinc-500">Engine (auto-selected)</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <span data-testid="selected-engine" className="font-mono text-sm font-medium text-amber-200">
                  {engine}
                </span>
                <span className="text-xs text-zinc-500">{isSmoke ? 'SMOKE checks' : 'Load profile'}</span>
                {image && (
                  <span className="ml-auto max-w-full truncate font-mono text-[11px] text-zinc-600" title={image}>
                    {image}
                  </span>
                )}
              </div>
            </div>

            <label htmlFor="run-base-url" className="block">
              <span className="text-xs font-medium text-zinc-300">Target base URL</span>
              <input
                id="run-base-url"
                type="url"
                value={values.baseUrl}
                onChange={(event) => update('baseUrl', event.target.value)}
                placeholder="http://demo-api:8080"
                className="mt-1.5 w-full rounded-lg border border-zinc-700/80 bg-zinc-950/70 px-3 py-2 font-mono text-sm text-zinc-100 outline-none transition focus:border-amber-400/50 focus:ring-1 focus:ring-amber-400/30"
              />
            </label>
          </div>

          <div>
            <p className="text-[12px] font-medium text-zinc-400">Demo-api presets</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {DEMO_PRESETS.map((preset) => {
                const selected = values.checkPath === preset.path
                return (
                  <button
                    key={preset.path}
                    type="button"
                    title={preset.hint}
                    aria-pressed={selected}
                    aria-label={`Preset ${preset.path}`}
                    onClick={() => update('checkPath', preset.path)}
                    className={`rounded-md border px-2.5 py-1.5 font-mono text-[11px] transition ${
                      selected
                        ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-200'
                        : 'border-zinc-700/70 bg-zinc-950/50 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200'
                    }`}
                  >
                    {preset.path}
                  </button>
                )
              })}
            </div>
            <div className="mt-3 max-w-lg">
              <label htmlFor="run-path" className="block">
                <span className="text-xs font-medium text-zinc-300">
                  {isSmoke ? 'Smoke check path' : 'Request path'}
                </span>
                <input
                  id="run-path"
                  type="text"
                  value={values.checkPath}
                  onChange={(event) => update('checkPath', event.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-zinc-700/80 bg-zinc-950/70 px-3 py-2 font-mono text-sm text-zinc-100 outline-none transition focus:border-amber-400/50 focus:ring-1 focus:ring-amber-400/30"
                />
                <span className="mt-1 block text-[11px] text-zinc-500">
                  {isSmoke
                    ? 'Hurl checks GET base URL + this path and expects HTTP 200.'
                    : 'k6 sends GET requests to base URL + this path for the whole profile.'}
                </span>
              </label>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {values.testType === 'LOAD' && (
              <>
                <NumericInput
                  id="run-vus"
                  label="Virtual users"
                  value={values.vus}
                  onChange={(value) => updateNumber('vus', value)}
                />
                <NumericInput
                  id="run-duration"
                  label="Duration (seconds)"
                  value={values.durationSeconds}
                  onChange={(value) => updateNumber('durationSeconds', value)}
                />
              </>
            )}
            {values.testType === 'STRESS' && (
              <>
                <NumericInput
                  id="run-max-vus"
                  label="Max virtual users"
                  value={values.maxVus}
                  onChange={(value) => updateNumber('maxVus', value)}
                />
                <NumericInput
                  id="run-duration"
                  label="Duration (seconds)"
                  value={values.durationSeconds}
                  hint="Minimum 4s across four equal stages."
                  onChange={(value) => updateNumber('durationSeconds', value)}
                />
              </>
            )}
            {values.testType === 'SPIKE' && (
              <>
                <NumericInput
                  id="run-baseline-vus"
                  label="Baseline virtual users"
                  value={values.baselineVus}
                  onChange={(value) => updateNumber('baselineVus', value)}
                />
                <NumericInput
                  id="run-peak-vus"
                  label="Peak virtual users"
                  value={values.peakVus}
                  onChange={(value) => updateNumber('peakVus', value)}
                />
                <NumericInput
                  id="run-duration"
                  label="Duration (seconds)"
                  value={values.durationSeconds}
                  hint="Minimum 3s; baseline must be below peak."
                  onChange={(value) => updateNumber('durationSeconds', value)}
                />
              </>
            )}
            {values.testType === 'SOAK' && (
              <>
                <NumericInput
                  id="run-vus"
                  label="Virtual users"
                  value={values.vus}
                  onChange={(value) => updateNumber('vus', value)}
                />
                <NumericInput
                  id="run-duration"
                  label="Hold duration (seconds)"
                  value={values.durationSeconds}
                  hint="Ramps up and down automatically."
                  onChange={(value) => updateNumber('durationSeconds', value)}
                />
              </>
            )}
          </div>

          {enginesNotice && (
            <p className="text-[11px] text-amber-300/80">
              Engine catalog unavailable — using defaults ({enginesNotice})
            </p>
          )}
          {error && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200"
            >
              {error}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-2 rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-zinc-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting ? 'Starting…' : 'Start run'}
            </button>
            <p className="text-xs text-zinc-500">Runs are queued, persisted, and cleaned up on completion.</p>
          </div>
        </div>
      </form>

      {activeRun && <RunMonitor key={activeRun.id} run={activeRun} onViewHistory={onViewHistory} />}
    </div>
  )
}
