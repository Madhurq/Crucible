import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cancelRun, createRun, fetchEngines, fetchRun } from './api'

const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('run API client', () => {
  it('creates a run with a JSON POST body', async () => {
    const created = {
      id: 'run-1',
      testType: 'SMOKE',
      engine: 'hurl',
      targetUrl: 'http://demo-api:8080',
      config: { checks: [{ path: '/health' }] },
      status: 'QUEUED',
      summary: null,
      errorMessage: null,
      createdAt: '2026-01-02T03:04:05Z',
      startedAt: null,
      finishedAt: null,
    }
    fetchMock.mockResolvedValue(jsonResponse(created, 202))
    const request = {
      testType: 'SMOKE' as const,
      engine: 'hurl',
      targetUrl: 'http://demo-api:8080',
      config: { checks: [{ path: '/health' }] },
    }

    await expect(createRun(request)).resolves.toEqual(created)

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/runs')
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({ Accept: 'application/json', 'Content-Type': 'application/json' })
    expect(JSON.parse(String(init.body))).toEqual(request)
  })

  it('surfaces the API error message from failed responses', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'orchestrator unavailable: UNAVAILABLE: io exception' }, 503))

    await expect(fetchEngines()).rejects.toThrow('orchestrator unavailable: UNAVAILABLE: io exception')
  })

  it('falls back to the HTTP status when an error body is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('bad gateway', { status: 502 }))

    await expect(fetchEngines()).rejects.toThrow('Request failed with HTTP 502')
  })

  it('encodes run ids for detail and cancel requests', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({ id: 'run/1', cancelled: true, message: 'cancellation requested' }),
    )

    await fetchRun('run/1')
    await cancelRun('run/1')

    expect(fetchMock.mock.calls[0][0]).toBe('/api/runs/run%2F1')
    expect(fetchMock.mock.calls[1][0]).toBe('/api/runs/run%2F1/cancel')
    expect((fetchMock.mock.calls[1][1] as RequestInit).method).toBe('POST')
  })
})
