import { describe, expect, it } from 'vitest'
import type { EngineInfo } from '../api'
import { buildRunRequest, defaultFormValues, engineForTestType, engineImage, joinUrl } from './config'

const engines: EngineInfo[] = [
  { name: 'hurl', defaultImage: 'ghcr.io/orange-opensource/hurl:latest', supportedTestTypes: ['SMOKE'] },
  { name: 'k6', defaultImage: 'grafana/k6:2.4.0', supportedTestTypes: ['LOAD', 'STRESS', 'SPIKE', 'SOAK'] },
]

describe('run config', () => {
  it('auto-selects hurl for SMOKE and k6 for load profiles', () => {
    expect(engineForTestType('SMOKE', engines)).toBe('hurl')
    expect(engineForTestType('SMOKE', [])).toBe('hurl')
    for (const testType of ['LOAD', 'STRESS', 'SPIKE', 'SOAK'] as const) {
      expect(engineForTestType(testType, engines)).toBe('k6')
      expect(engineForTestType(testType, [])).toBe('k6')
    }
    expect(engineImage('k6', engines)).toBe('grafana/k6:2.4.0')
    expect(engineImage('missing', engines)).toBeNull()
  })

  it('builds a hurl smoke request from the selected preset', () => {
    const request = buildRunRequest(
      { ...defaultFormValues('SMOKE'), baseUrl: 'http://demo-api:8080/', checkPath: '/slow?ms=150' },
      engines,
    )

    expect(request).toEqual({
      testType: 'SMOKE',
      engine: 'hurl',
      targetUrl: 'http://demo-api:8080/',
      config: {
        checks: [
          {
            name: 'smoke /slow?ms=150',
            method: 'GET',
            path: '/slow?ms=150',
            expectedStatus: 200,
          },
        ],
      },
    })
  })

  it('builds k6 requests for LOAD, STRESS, SPIKE and SOAK', () => {
    expect(
      buildRunRequest(
        { ...defaultFormValues('LOAD'), baseUrl: 'http://demo-api:8080/', checkPath: 'fast', vus: '7', durationSeconds: '15' },
        engines,
      ),
    ).toEqual({
      testType: 'LOAD',
      engine: 'k6',
      targetUrl: 'http://demo-api:8080/fast',
      config: { durationSeconds: 15, vus: 7 },
    })

    expect(
      buildRunRequest(
        { ...defaultFormValues('STRESS'), checkPath: '/cpu-burn?ms=50', maxVus: '30', durationSeconds: '24' },
        engines,
      ),
    ).toEqual({
      testType: 'STRESS',
      engine: 'k6',
      targetUrl: 'http://demo-api:8080/cpu-burn?ms=50',
      config: { durationSeconds: 24, maxVus: 30 },
    })

    expect(
      buildRunRequest(
        { ...defaultFormValues('SPIKE'), peakVus: '25', baselineVus: '2', durationSeconds: '18' },
        engines,
      ),
    ).toEqual({
      testType: 'SPIKE',
      engine: 'k6',
      targetUrl: 'http://demo-api:8080/health',
      config: { durationSeconds: 18, peakVus: 25, baselineVus: 2 },
    })

    expect(
      buildRunRequest({ ...defaultFormValues('SOAK'), vus: '4', durationSeconds: '45' }, engines),
    ).toEqual({
      testType: 'SOAK',
      engine: 'k6',
      targetUrl: 'http://demo-api:8080/health',
      config: { durationSeconds: 45, vus: 4 },
    })
  })

  it('rejects empty URLs, empty paths and non-positive numbers before calling the API', () => {
    expect(() => buildRunRequest({ ...defaultFormValues('SMOKE'), baseUrl: '  ' }, engines)).toThrow(
      'Target base URL is required',
    )
    expect(() => buildRunRequest({ ...defaultFormValues('SMOKE'), checkPath: '' }, engines)).toThrow(
      'Request path is required',
    )
    expect(() =>
      buildRunRequest({ ...defaultFormValues('LOAD'), vus: '0' }, engines),
    ).toThrow('Virtual users must be a positive whole number')
    expect(() =>
      buildRunRequest({ ...defaultFormValues('LOAD'), vus: '1.5' }, engines),
    ).toThrow('Virtual users must be a positive whole number')
    expect(() =>
      buildRunRequest({ ...defaultFormValues('LOAD'), durationSeconds: '-5' }, engines),
    ).toThrow('Duration must be a positive whole number')
  })

  it('joins base URLs and paths without duplicate slashes', () => {
    expect(joinUrl('http://demo-api:8080/', '/health')).toBe('http://demo-api:8080/health')
    expect(joinUrl('http://demo-api:8080', 'fast')).toBe('http://demo-api:8080/fast')
  })
})
