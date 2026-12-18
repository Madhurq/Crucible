import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchHealth, type HealthResponse } from './api'

export function useHealth(intervalMs = 5000) {
  const [data, setData] = useState<HealthResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)
  const activeRequest = useRef<AbortController | null>(null)

  const refresh = useCallback(async () => {
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller

    try {
      const next = await fetchHealth(controller.signal)
      setData(next)
      setError(null)
    } catch (cause) {
      if (controller.signal.aborted) return
      setData(null)
      setError(cause instanceof Error ? cause.message : 'Unknown error')
    } finally {
      if (!controller.signal.aborted) {
        setLastUpdated(new Date())
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), intervalMs)
    return () => {
      window.clearInterval(timer)
      activeRequest.current?.abort()
    }
  }, [intervalMs, refresh])

  return { data, error, loading, lastUpdated, refresh }
}
