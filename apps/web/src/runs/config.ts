import type { CreateRunRequest, EngineInfo, TestType } from '../api'

export interface DemoPreset {
  path: string
  hint: string
}

export const DEMO_BASE_URL = 'http://demo-api:8080'

export const DEMO_PRESETS: readonly DemoPreset[] = [
  { path: '/health', hint: 'Instant 200 liveness probe' },
  { path: '/fast', hint: 'Immediate JSON response' },
  { path: '/slow?ms=150', hint: '150 ms latency' },
  { path: '/cpu-burn?ms=50', hint: '50 ms CPU burn' },
]

const FALLBACK_ENGINE: Record<TestType, string> = {
  SMOKE: 'hurl',
  LOAD: 'k6',
  STRESS: 'k6',
  SPIKE: 'k6',
  SOAK: 'k6',
}

export type NumericField = 'vus' | 'durationSeconds' | 'maxVus' | 'peakVus' | 'baselineVus'

export type RunFormValues = Record<NumericField, string> & {
  testType: TestType
  baseUrl: string
  checkPath: string
}

export function defaultFormValues(testType: TestType = 'SMOKE'): RunFormValues {
  return {
    testType,
    baseUrl: DEMO_BASE_URL,
    checkPath: '/health',
    vus: '5',
    durationSeconds: testType === 'STRESS' ? '20' : testType === 'SPIKE' ? '12' : testType === 'SOAK' ? '30' : '10',
    maxVus: '20',
    peakVus: '20',
    baselineVus: '1',
  }
}

/** Auto-select the engine advertised by the orchestrator, falling back to the built-in mapping. */
export function engineForTestType(testType: TestType, engines: readonly EngineInfo[]): string {
  return engines.find((engine) => engine.supportedTestTypes.includes(testType))?.name ?? FALLBACK_ENGINE[testType]
}

export function engineImage(engineName: string, engines: readonly EngineInfo[]): string | null {
  return engines.find((engine) => engine.name === engineName)?.defaultImage ?? null
}

export function joinUrl(base: string, path: string): string {
  const trimmedBase = base.trim().replace(/\/+$/, '')
  const normalizedPath = path.trim().startsWith('/') ? path.trim() : `/${path.trim()}`
  return `${trimmedBase}${normalizedPath}`
}

function positiveInteger(raw: string, label: string): number {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${label} must be a positive whole number`)
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive whole number`)
  }
  return value
}

/**
 * Translate the minimal workbench form into the engine payloads:
 * - hurl (SMOKE): base target URL + checks[] with a relative path.
 * - k6 (everything else): full request URL (base + preset path) + stage config.
 */
export function buildRunRequest(values: RunFormValues, engines: readonly EngineInfo[]): CreateRunRequest {
  const testType = values.testType
  const engine = engineForTestType(testType, engines)
  const baseUrl = values.baseUrl.trim()
  if (baseUrl.length === 0) {
    throw new Error('Target base URL is required')
  }
  const checkPath = values.checkPath.trim()
  if (checkPath.length === 0) {
    throw new Error('Request path is required')
  }
  const path = checkPath.startsWith('/') ? checkPath : `/${checkPath}`

  if (testType === 'SMOKE') {
    return {
      testType,
      engine,
      targetUrl: baseUrl,
      config: {
        checks: [
          {
            name: `smoke ${path}`,
            method: 'GET',
            path,
            expectedStatus: 200,
          },
        ],
      },
    }
  }

  const config: Record<string, number> = {
    durationSeconds: positiveInteger(values.durationSeconds, 'Duration'),
  }
  switch (testType) {
    case 'LOAD':
      config.vus = positiveInteger(values.vus, 'Virtual users')
      break
    case 'STRESS':
      config.maxVus = positiveInteger(values.maxVus, 'Max virtual users')
      break
    case 'SPIKE':
      config.peakVus = positiveInteger(values.peakVus, 'Peak virtual users')
      config.baselineVus = positiveInteger(values.baselineVus, 'Baseline virtual users')
      break
    case 'SOAK':
      config.vus = positiveInteger(values.vus, 'Virtual users')
      break
  }
  return {
    testType,
    engine,
    targetUrl: joinUrl(baseUrl, path),
    config,
  }
}
