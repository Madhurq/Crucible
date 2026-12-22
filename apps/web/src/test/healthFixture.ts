import type { HealthResponse } from '../api'

export const healthy: HealthResponse = {
  status: 'UP',
  api: 'UP',
  postgres: { status: 'UP', error: null },
  orchestrator: {
    status: 'UP',
    dockerStatus: 'UP',
    dockerVersion: '26.1',
    runningContainers: 3,
    orchestratorVersion: 'test',
    error: null,
  },
}
