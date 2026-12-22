import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { healthy } from '../test/healthFixture'
import { SystemHealth } from './SystemHealth'

const props = { error: null, loading: false, lastUpdated: null, onRefresh: vi.fn() }

function dockerCard() {
  return screen.getByText('Docker Engine').parentElement!.parentElement!.parentElement!
}

describe('SystemHealth', () => {
  it('shows checking while loading', () => {
    render(<SystemHealth {...props} data={null} loading />)
    expect(screen.getAllByText('CHECKING')).toHaveLength(4)
    expect(screen.getByText('Probe unavailable')).toBeInTheDocument()
    expect(within(dockerCard()).getByText('—')).toBeInTheDocument()
  })

  it('shows the engine version and running count', () => {
    render(<SystemHealth {...props} data={healthy} />)
    expect(screen.getByText('Health RPC reachable')).toBeInTheDocument()
    expect(within(dockerCard()).getByText('v26.1')).toBeInTheDocument()
    expect(within(dockerCard()).getByText('3')).toBeInTheDocument()
  })

  it('shows an unreachable RPC and an unknown count when down', () => {
    render(<SystemHealth {...props} data={{
      ...healthy,
      status: 'DEGRADED',
      orchestrator: { ...healthy.orchestrator, status: 'DOWN', dockerStatus: 'UNKNOWN',
        runningContainers: 0, dockerVersion: null, error: 'UNAVAILABLE' },
    }} />)
    expect(screen.getByText('Health RPC unreachable')).toBeInTheDocument()
    expect(screen.queryByText('Health RPC reachable')).not.toBeInTheDocument()
    expect(within(dockerCard()).getByText('—')).toBeInTheDocument()
    expect(within(dockerCard()).queryByText('0')).not.toBeInTheDocument()
  })
})
