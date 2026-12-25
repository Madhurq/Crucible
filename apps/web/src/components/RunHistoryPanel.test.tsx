import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchRun, fetchRuns, type RunEventPayload, type RunResponse } from '../api'
import { RunHistoryPanel } from './RunHistoryPanel'

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>()
  return {
    ...actual,
    fetchRuns: vi.fn(),
    fetchRun: vi.fn(),
  }
})

const fetchRunsMock = vi.mocked(fetchRuns)
const fetchRunMock = vi.mocked(fetchRun)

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

const completedRun: RunResponse = {
  id: 'run-completed',
  testType: 'SMOKE',
  engine: 'hurl',
  targetUrl: 'http://demo-api:8080',
  config: { checks: [{ path: '/health' }] },
  status: 'COMPLETED',
  summary: {
    passed: true,
    totalChecks: 1,
    passedChecks: 1,
    failedChecks: 0,
    durationMs: 42,
    checks: [{ name: 'GET http://demo-api:8080/health', passed: true, method: 'GET', status: 200, durationMs: 41 }],
  },
  errorMessage: null,
  createdAt: '2026-01-02T03:04:05Z',
  startedAt: '2026-01-02T03:04:06Z',
  finishedAt: '2026-01-02T03:04:07Z',
}

const activeRun: RunResponse = {
  id: 'run-active',
  testType: 'LOAD',
  engine: 'k6',
  targetUrl: 'http://demo-api:8080/fast',
  config: { vus: 2, durationSeconds: 5 },
  status: 'RUNNING',
  summary: null,
  errorMessage: null,
  createdAt: '2026-01-02T03:05:00Z',
  startedAt: '2026-01-02T03:05:01Z',
  finishedAt: null,
}

beforeEach(() => {
  FakeEventSource.instances = []
  vi.stubGlobal('EventSource', FakeEventSource)
  fetchRunsMock.mockReset()
  fetchRunMock.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('RunHistoryPanel', () => {
  it('lists runs and renders a saved summary from the database', async () => {
    fetchRunsMock.mockResolvedValue([activeRun, completedRun])
    fetchRunMock.mockResolvedValue(completedRun)

    render(<RunHistoryPanel initialSelectedId="run-completed" />)

    await waitFor(() => expect(screen.getByText('PASSED')).toBeInTheDocument())
    expect(screen.getAllByText('SMOKE').length).toBeGreaterThan(0)
    expect(screen.getAllByText('LOAD').length).toBeGreaterThan(0)
    expect(screen.getAllByText('COMPLETED').length).toBeGreaterThan(0)
    expect(screen.getAllByText('RUNNING').length).toBeGreaterThan(0)
    expect(screen.getByText('Total checks').parentElement).toHaveTextContent('1')
    expect(screen.getByText('Duration').parentElement).toHaveTextContent('42 ms')
    expect(screen.getByText('GET http://demo-api:8080/health')).toBeInTheDocument()
    expect(screen.getByText('HTTP 200')).toBeInTheDocument()
    expect(fetchRunMock).toHaveBeenCalledWith('run-completed', expect.any(AbortSignal))
    expect(FakeEventSource.instances).toHaveLength(0)
  })

  it('streams an active run from history and refreshes the list after completion', async () => {
    fetchRunsMock
      .mockResolvedValueOnce([activeRun, completedRun])
      .mockResolvedValueOnce([
        { ...activeRun, status: 'COMPLETED', summary: { passed: true, totalRequests: 20 } },
        completedRun,
      ])
    fetchRunMock.mockResolvedValue(activeRun)

    render(<RunHistoryPanel initialSelectedId="run-active" />)
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    const source = FakeEventSource.instances[0]
    expect(source.url).toBe('/api/runs/run-active/stream')

    act(() => {
      source.emitRun({
        runId: 'run-active',
        stage: 'RUNNING',
        logLine: 'container started',
        summary: null,
        errorMessage: null,
        timestamp: '2026-01-02T03:05:02Z',
      })
      source.emitRun({
        runId: 'run-active',
        stage: 'COMPLETED',
        logLine: '',
        summary: { passed: true, totalRequests: 20 },
        errorMessage: null,
        timestamp: '2026-01-02T03:05:08Z',
      })
    })

    expect(screen.getByRole('log')).toHaveTextContent('container started')
    expect(screen.getByText('PASSED')).toBeInTheDocument()
    await waitFor(() => expect(fetchRunsMock).toHaveBeenCalledTimes(2))
    expect(source.closed).toBe(true)
  })

  it('selects another run from the list and loads its detail', async () => {
    fetchRunsMock.mockResolvedValue([activeRun, completedRun])
    fetchRunMock.mockImplementation(async (id) => (id === activeRun.id ? activeRun : completedRun))

    render(<RunHistoryPanel initialSelectedId="run-active" />)
    await waitFor(() => expect(fetchRunMock).toHaveBeenCalledWith('run-active', expect.any(AbortSignal)))

    fireEvent.click(screen.getByRole('button', { name: /SMOKE/ }))
    await waitFor(() => expect(fetchRunMock).toHaveBeenCalledWith('run-completed', expect.any(AbortSignal)))
    await waitFor(() => expect(screen.getByText('PASSED')).toBeInTheDocument())
  })
})
