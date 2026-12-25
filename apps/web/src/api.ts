export type Status = 'UP' | 'DOWN' | 'UNKNOWN'

export interface DatabaseHealth {
  status: 'UP' | 'DOWN'
  error: string | null
}

export interface OrchestratorHealth {
  status: 'UP' | 'DOWN'
  dockerStatus: Status
  dockerVersion: string | null
  runningContainers: number
  orchestratorVersion: string | null
  error: string | null
}

export interface HealthResponse {
  status: 'UP' | 'DEGRADED'
  api: 'UP'
  postgres: DatabaseHealth
  orchestrator: OrchestratorHealth
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const response = await fetch('/api/health', {
    headers: { Accept: 'application/json' },
    signal,
  })
  if (!response.ok) {
    throw new Error(`Health endpoint returned HTTP ${response.status}`)
  }
  return (await response.json()) as HealthResponse
}

export type TestType = 'SMOKE' | 'LOAD' | 'STRESS' | 'SPIKE' | 'SOAK'
export type RunStage = 'PROVISIONING' | 'RUNNING' | 'TEARDOWN' | 'COMPLETED' | 'FAILED' | 'CANCELLED'
export type RunStatus = 'QUEUED' | RunStage

export const TEST_TYPES: readonly TestType[] = ['SMOKE', 'LOAD', 'STRESS', 'SPIKE', 'SOAK']
export const TERMINAL_STAGES: ReadonlySet<string> = new Set(['COMPLETED', 'FAILED', 'CANCELLED'])

export function isTerminalStage(stage: string): boolean {
  return TERMINAL_STAGES.has(stage)
}

export interface EngineInfo {
  name: string
  defaultImage: string
  supportedTestTypes: TestType[]
}

export interface RunSummaryCheck {
  name: string
  passed: boolean
  method?: string
  url?: string
  status?: number
  durationMs?: number
  errors?: string[]
}

export interface RunSummary {
  passed: boolean
  totalChecks?: number
  passedChecks?: number
  failedChecks?: number
  durationMs?: number
  checks?: RunSummaryCheck[]
  totalRequests?: number
  requestsPerSecond?: number
  errorRate?: number
  avgLatencyMs?: number
  minLatencyMs?: number
  p95LatencyMs?: number
  p99LatencyMs?: number
  maxLatencyMs?: number
}

export interface RunResponse {
  id: string
  testType: TestType
  engine: string
  targetUrl: string
  config: Record<string, unknown>
  status: RunStatus
  summary: RunSummary | null
  errorMessage: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

export interface CreateRunRequest {
  testType: TestType
  engine: string
  targetUrl: string
  config: Record<string, unknown>
}

export interface RunEventPayload {
  runId: string
  stage: RunStage
  logLine: string
  summary: RunSummary | null
  errorMessage: string | null
  timestamp: string
}

export interface RunCancelResponse {
  id: string
  cancelled: boolean
  message: string
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { Accept: 'application/json', ...(init?.headers ?? {}) },
  })
  if (!response.ok) {
    let message = `Request failed with HTTP ${response.status}`
    try {
      const body = (await response.json()) as { error?: unknown }
      if (typeof body.error === 'string' && body.error.length > 0) {
        message = body.error
      }
    } catch {
      // Keep the HTTP status fallback when the body is not JSON.
    }
    throw new Error(message)
  }
  return (await response.json()) as T
}

export function fetchEngines(signal?: AbortSignal): Promise<EngineInfo[]> {
  return requestJson<EngineInfo[]>('/api/engines', { signal })
}

export function fetchRuns(signal?: AbortSignal): Promise<RunResponse[]> {
  return requestJson<RunResponse[]>('/api/runs', { signal })
}

export function fetchRun(id: string, signal?: AbortSignal): Promise<RunResponse> {
  return requestJson<RunResponse>(`/api/runs/${encodeURIComponent(id)}`, { signal })
}

export function createRun(request: CreateRunRequest, signal?: AbortSignal): Promise<RunResponse> {
  return requestJson<RunResponse>('/api/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  })
}

export function cancelRun(id: string, signal?: AbortSignal): Promise<RunCancelResponse> {
  return requestJson<RunCancelResponse>(`/api/runs/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    signal,
  })
}
