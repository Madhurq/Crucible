import { isTerminalStage, type RunEventPayload } from '../api'

export interface RunStreamHandlers {
  onEvent: (event: RunEventPayload) => void
  onOpen?: () => void
  onError?: () => void
}

/**
 * Subscribe to a run's SSE stream. The API replays the buffered events for
 * active runs and returns a single snapshot for finished runs, so reconnects
 * (EventSource's built-in retry) are safe. The subscription closes itself once
 * a terminal stage arrives.
 */
export function subscribeToRun(runId: string, handlers: RunStreamHandlers): () => void {
  const source = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`)
  let closed = false

  const close = () => {
    if (closed) return
    closed = true
    source.close()
  }

  source.addEventListener('run', (raw) => {
    try {
      const event = JSON.parse((raw as MessageEvent<string>).data) as RunEventPayload
      handlers.onEvent(event)
      if (isTerminalStage(event.stage)) {
        close()
      }
    } catch {
      handlers.onError?.()
    }
  })
  source.onopen = () => {
    if (!closed) handlers.onOpen?.()
  }
  source.onerror = () => {
    if (!closed) handlers.onError?.()
  }

  return close
}
