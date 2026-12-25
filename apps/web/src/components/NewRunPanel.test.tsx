import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cancelRun,
  createRun,
  fetchEngines,
  type EngineInfo,
  type RunEventPayload,
  type RunResponse,
} from '../api'
import { NewRunPanel } from './NewRunPanel'

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>()
  return {
    ...actual,
    fetchEngines: vi.fn(),
    createRun: vi.fn(),
    cancelRun: vi.fn(),
  }
})

const fetchEnginesMock = vi.mocked(fetchEngines)
const createRunMock = vi.mocked(createRun)
const cancelRunMock = vi.mocked(cancelRun)

const engines: EngineInfo[] = [
  { name: 'hurl', defaultImage: 'ghcr.io/orange-opensource/hurl:latest', supportedTestTypes: ['SMOKE'] },
  { name: 'k6', defaultImage: 'grafana/k6:2.4.0', supportedTestTypes: ['LOAD', 'STRESS', 'SPIKE', 'SOAK'] },
]

class FakeEventSource {
  static instances: FakeEventSource[] = []
  url: string
  closed = false
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  private listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>()

  constructor(url: string) {
    this.url = url
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
    const existing = this.listeners.get(type) ?? []
    existing.push(listener)
    this.listeners.set(type, existing)
  }

  close() {
    this.closed = true
  }

  emitRun(payload: RunEventPayload) {
    const event = { data: JSON.stringify(payload) } as MessageEvent<string>
    for (const listener of this.listeners.get('run') ?? []) {
      listener(event)
    }
  }
}

function runFixture(overrides: Partial<RunResponse> = {}): RunResponse {
  return {
    id: 'run-123',
    testType: 'SMOKE',
    engine: 'hurl',
    targetUrl: 'http://demo-api:8080',
    config: { checks: [{ path: '/health' }] },
    status: 'QUEUED',
    summary: null,
    errorMessage: null,
    createdAt: '2026-01-02T03:04:05Z',
    startedAt: null,
    finishedAt: null,
    ...overrides,
  }
}

function eventFixture(overrides: Partial<RunEventPayload>): RunEventPayload {
  return {
    runId: 'run-123',
    stage: 'RUNNING',
    logLine: '',
    summary: null,
    errorMessage: null,
    timestamp: '2026-01-02T03:04:06Z',
    ...overrides,
  }
}

beforeEach(() => {
  FakeEventSource.instances = []
  vi.stubGlobal('EventSource', FakeEventSource)
  fetchEnginesMock.mockReset()
  createRunMock.mockReset()
  cancelRunMock.mockReset()
  fetchEnginesMock.mockResolvedValue(engines)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('NewRunPanel', () => {
  it('auto-selects the engine when the test type changes', async () => {
    render(<NewRunPanel />)
    await waitFor(() => expect(fetchEnginesMock).toHaveBeenCalled())

    expect(screen.getByTestId('selected-engine')).toHaveTextContent('hurl')
    expect(screen.getByText('ghcr.io/orange-opensource/hurl:latest')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'STRESS' }))
    expect(screen.getByTestId('selected-engine')).toHaveTextContent('k6')
    expect(screen.getByText('grafana/k6:2.4.0')).toBeInTheDocument()
    expect(screen.getByLabelText('Max virtual users')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'SMOKE' }))
    expect(screen.getByTestId('selected-engine')).toHaveTextContent('hurl')
    expect(screen.getByLabelText(/Smoke check path/)).toBeInTheDocument()
  })

  it('submits a stress preset, streams SSE logs and renders the saved summary', async () => {
    createRunMock.mockResolvedValue(
      runFixture({
        id: 'run-stress',
        testType: 'STRESS',
        engine: 'k6',
        targetUrl: 'http://demo-api:8080/slow?ms=150',
      }),
    )
    const onViewHistory = vi.fn()
    render(<NewRunPanel onViewHistory={onViewHistory} />)
    await waitFor(() => expect(fetchEnginesMock).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: 'STRESS' }))
    fireEvent.click(screen.getByRole('button', { name: 'Preset /slow?ms=150' }))
    fireEvent.change(screen.getByLabelText('Max virtual users'), { target: { value: '30' } })
    fireEvent.change(screen.getByLabelText(/Duration \(seconds\)/), { target: { value: '24' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }))

    await waitFor(() =>
      expect(createRunMock).toHaveBeenCalledWith({
        testType: 'STRESS',
        engine: 'k6',
        targetUrl: 'http://demo-api:8080/slow?ms=150',
        config: { durationSeconds: 24, maxVus: 30 },
      }),
    )

    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    const source = FakeEventSource.instances[0]
    expect(source.url).toBe('/api/runs/run-stress/stream')

    act(() => {
      source.emitRun(eventFixture({ runId: 'run-stress', stage: 'PROVISIONING', logLine: 'provisioning k6' }))
      source.emitRun(eventFixture({ runId: 'run-stress', stage: 'RUNNING', logLine: 'container started', timestamp: '2026-01-02T03:04:07Z' }))
      // Replayed duplicate from a reconnect must be ignored.
      source.emitRun(eventFixture({ runId: 'run-stress', stage: 'RUNNING', logLine: 'container started', timestamp: '2026-01-02T03:04:07Z' }))
    })

    expect(screen.getByRole('log')).toHaveTextContent('provisioning k6')
    expect(screen.getByRole('log').textContent?.match(/container started/g)).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeEnabled()

    act(() => {
      source.emitRun(
        eventFixture({
          runId: 'run-stress',
          stage: 'COMPLETED',
          timestamp: '2026-01-02T03:04:09Z',
          summary: {
            passed: true,
            totalRequests: 120,
            requestsPerSecond: 10.5,
            errorRate: 0,
            avgLatencyMs: 152,
            minLatencyMs: 150,
            p95LatencyMs: 160,
            p99LatencyMs: 164,
            maxLatencyMs: 170,
          },
        }),
      )
    })

    expect(screen.getAllByText('COMPLETED').length).toBeGreaterThan(0)
    expect(screen.getByText('PASSED')).toBeInTheDocument()
    expect(screen.getByText('Total requests').parentElement).toHaveTextContent('120')
    expect(screen.getByText('Requests / sec').parentElement).toHaveTextContent('10.5')
    expect(screen.getByText('p95 latency').parentElement).toHaveTextContent('160 ms')
    expect(screen.getByText('Error rate').parentElement).toHaveTextContent('0.00%')
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'View in history' }))
    expect(onViewHistory).toHaveBeenCalledWith('run-stress')
    expect(source.closed).toBe(true)
  })

  it('cancels an active run and shows the cancelled terminal event', async () => {
    createRunMock.mockResolvedValue(runFixture({ id: 'run-cancel' }))
    cancelRunMock.mockResolvedValue({ id: 'run-cancel', cancelled: true, message: 'cancellation requested' })

    render(<NewRunPanel onViewHistory={vi.fn()} />)
    await waitFor(() => expect(fetchEnginesMock).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }))

    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    const source = FakeEventSource.instances[0]
    act(() => {
      source.emitRun(eventFixture({ runId: 'run-cancel', stage: 'RUNNING', logLine: 'running hurl' }))
    })

    fireEvent.click(screen.getByRole('button', { name: 'Cancel run' }))
    await waitFor(() => expect(cancelRunMock).toHaveBeenCalledWith('run-cancel'))
    expect(screen.getByRole('button', { name: 'Cancelling…' })).toBeDisabled()

    act(() => {
      source.emitRun(
        eventFixture({
          runId: 'run-cancel',
          stage: 'CANCELLED',
          errorMessage: 'run cancelled',
          timestamp: '2026-01-02T03:04:10Z',
        }),
      )
    })

    expect(screen.queryByRole('button', { name: /Cancel/ })).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('run cancelled')
    expect(screen.getByText('No summary was saved for this run.')).toBeInTheDocument()
  })

  it('shows API validation errors without opening a stream', async () => {
    render(<NewRunPanel />)
    await waitFor(() => expect(fetchEnginesMock).toHaveBeenCalled())

    fireEvent.change(screen.getByLabelText('Target base URL'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Target base URL is required')
    expect(createRunMock).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Target base URL'), { target: { value: 'http://demo-api:8080' } })
    createRunMock.mockRejectedValue(new Error('engine "hurl" does not support test type "LOAD"'))
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }))
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('engine "hurl" does not support test type "LOAD"'),
    )
    expect(FakeEventSource.instances).toHaveLength(0)
  })
})
