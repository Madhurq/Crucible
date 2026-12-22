import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchHealth, type HealthResponse } from './api'

export function useHealth(intervalMs = 5000) {
  const [data, setData] = useState<HealthResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)
  const timerRef = useRef<number | null>(null)
  const activeRequest = useRef<AbortController | null>(null)
  const mountedRef = useRef(false)

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const refresh = useCallback(async function probe() {
    clearTimer()
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller

    try {
      const next = await fetchHealth(controller.signal)
      if (controller.signal.aborted || !mountedRef.current) return
      setData(next)
      setError(null)
    } catch (cause) {
      if (controller.signal.aborted || !mountedRef.current) return
      setData(null)
      setError(cause instanceof Error ? cause.message : 'Unknown error')
    } finally {
      if (!controller.signal.aborted && mountedRef.current) {
        setLastUpdated(new Date())
        setLoading(false)
        timerRef.current = window.setTimeout(() => void probe(), intervalMs)
      }
    }
  }, [clearTimer, intervalMs])

  useEffect(() => {
    mountedRef.current = true
    void refresh()
    return () => {
      mountedRef.current = false
      clearTimer()
      activeRequest.current?.abort()
    }
  }, [clearTimer, refresh])

  return { data, error, loading, lastUpdated, refresh }
}
