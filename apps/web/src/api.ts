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
