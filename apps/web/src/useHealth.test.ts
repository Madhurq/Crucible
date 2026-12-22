import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchHealth } from './api'
import { healthy } from './test/healthFixture'
import { useHealth } from './useHealth'

vi.mock('./api', () => ({ fetchHealth: vi.fn() }))
const fetchMock = vi.mocked(fetchHealth)

beforeEach(() => {
  vi.useFakeTimers()
  fetchMock.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useHealth', () => {
  it('loads and records a successful poll', async () => {
    fetchMock.mockResolvedValue(healthy)
    const { result, unmount } = renderHook(() => useHealth())
    expect(result.current.loading).toBe(true)
    await act(async () => {})
    expect(result.current.data).toEqual(healthy)
    expect(result.current.error).toBeNull()
    expect(result.current.loading).toBe(false)
    expect(result.current.lastUpdated).toBeInstanceOf(Date)
    unmount()
  })

  it('reports failures and retries', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(healthy)
    const { result, unmount } = renderHook(() => useHealth(1000))
    await act(async () => {})
    expect(result.current.error).toBe('offline')
    expect(result.current.data).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(result.current.data).toEqual(healthy)
    expect(result.current.error).toBeNull()
    unmount()
  })

  it('waits for completion before scheduling the next poll and aborts on unmount', async () => {
    let resolve!: (value: typeof healthy) => void
    fetchMock.mockReturnValueOnce(new Promise((done) => { resolve = done }))
      .mockReturnValueOnce(new Promise(() => {}))
    const { unmount } = renderHook(() => useHealth(1000))
    const firstSignal = fetchMock.mock.calls[0][0]!
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { resolve(healthy) })
    await act(async () => { await vi.advanceTimersByTimeAsync(999) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(firstSignal.aborted).toBe(true)
    const secondSignal = fetchMock.mock.calls[1][0]!
    unmount()
    expect(secondSignal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears a scheduled poll on unmount', async () => {
    fetchMock.mockResolvedValue(healthy)
    const { unmount } = renderHook(() => useHealth())
    await act(async () => {})
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
