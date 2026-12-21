import { describe, expect, it, vi } from 'vitest'

import {
  BenchmarkUnsupportedError,
  benchmarkUrl,
  installPassTimers,
  summarise
} from '../examples/parity/scripts/benchmarks/browser.mjs'

describe('portable benchmark browser helpers', () => {
  it('builds a local deterministic case URL', () => {
    expect(
      benchmarkUrl('http://localhost:4173', {
        caseName: 'baseline-medium',
        width: 640,
        height: 360
      })
    ).toBe('http://localhost:4173/?case=baseline-medium&e2e=1&w=640&h=360')
  })

  it('summarises non-empty samples and retains raw values', () => {
    const result = summarise([3, 1, 2, 8])
    expect(result.values).toEqual([3, 1, 2, 8])
    expect(result.count).toBe(4)
    expect(result.median).toBe(2.5)
    expect(result.p95).toBe(8)
    expect(result.mean).toBe(3.5)
  })

  it('refuses a vacuous sample set', () => {
    expect(() => summarise([])).toThrow(/zero samples/)
  })

  it('refuses invalid samples but permits zero compute work', () => {
    expect(() => summarise([NaN])).toThrow(/invalid/)
    expect(() => summarise([Infinity])).toThrow(/invalid/)
    expect(() => summarise([-1])).toThrow(/invalid/)
    expect(summarise([0, 0]).median).toBe(0)
  })

  it('exposes a distinct unavailable error for missing side B', () => {
    expect(
      new BenchmarkUnsupportedError('side B is unavailable')
    ).toBeInstanceOf(Error)
  })
})

// The allocator sees passes in CPU order. GPU execution can overlap or reverse it.
function timerFixture(frameMs = 5) {
  const readings = [
    { begin: 1000000n, finish: 6000000n, delta: frameMs },
    { begin: 3000000n, finish: 6000000n, delta: 3 },
    { begin: 1000000n, finish: 5000000n, delta: 4 }
  ]
  const backend = {
    beginTimer: () => readings.shift(),
    endTimer: (timer: { delta: number }) =>
      Promise.resolve({ delta: timer.delta }),
    initTimestampQuery: (context: { isRenderContext: boolean }) => context,
    getTimestampUID: (context: { isRenderContext: boolean }) =>
      context.isRenderContext ? 'r' : 'c',
    resolveTimestamps: vi.fn()
  }
  const page = {} as {
    __createPassTimers: (
      device: typeof backend,
      profile: boolean,
      names: Map<string, Set<string>>,
      scattering: Map<string, number[]>
    ) => {
      begin(): void
      drain(): Promise<{
        envelope: number
        render: number
        compute: number
        passes: { names: string[]; startNs: string }[]
      }>
    }
  }
  vi.stubGlobal('window', page)
  try {
    installPassTimers()
  } finally {
    vi.unstubAllGlobals()
  }
  const timers = page.__createPassTimers(
    backend,
    true,
    new Map([['r', new Set(['CloudsPass'])]]),
    new Map()
  )
  timers.begin()
  backend.initTimestampQuery({ isRenderContext: true })
  backend.initTimestampQuery({ isRenderContext: false })
  return { timers, backend }
}

describe('r188 GPU timer readback', () => {
  it('resolves in the current tick and keeps overlapping pass sums separate from elapsed time', async () => {
    const { timers, backend } = timerFixture()
    const pending = timers.drain()
    expect(backend.resolveTimestamps).toHaveBeenCalledOnce()
    const result = await pending
    expect(result).toMatchObject({ envelope: 5, render: 3, compute: 4 })
    expect(result.passes.map(p => p.startNs)).toEqual(['3000000', '1000000'])
    expect(result.passes[0]?.names).toEqual(['CloudsPass'])
  })
  it('rejects a frame that includes unaccounted work', async () => {
    await expect(timerFixture(6).timers.drain()).rejects.toThrow(/disagree/)
  })
})
