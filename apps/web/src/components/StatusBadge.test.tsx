import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { StatusBadge } from './StatusBadge'

describe('StatusBadge', () => {
  it.each([
    ['UP', 'text-emerald-300'],
    ['DOWN', 'text-rose-300'],
    ['DEGRADED', 'text-amber-300'],
    ['UNKNOWN', 'text-amber-300'],
  ] as const)('renders %s', (status, style) => {
    render(<StatusBadge status={status} />)
    expect(screen.getByText(status)).toHaveClass(style)
  })
})
