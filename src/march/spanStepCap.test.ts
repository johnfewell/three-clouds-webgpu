// experimental.spanStepCap: the march step is capped
// at a fraction of the ray's span through the cloud shell, so a camera far
// above the clouds still samples inside them

import { describe, expect, test } from 'vitest'

import { log, setCurrentSpec } from '../../test/helpers/log'
import { SPAN_STEP_DIVISIONS, spanStepCapCPU } from './primaryMarch'

// The reference step law. Cite: clouds.frag marchClouds, stepSize
const MIN_STEP = 50
const PERSPECTIVE_STEP_SCALE = 1.01
const baseStep = (rayNear: number) =>
  MIN_STEP + (PERSPECTIVE_STEP_SCALE - 1) * rayNear

// Default layers span 750 m to 8 km, so a ray straight down crosses 7250 m
const VERTICAL_SPAN = 8000 - 750

describe('spanStepCap', () => {
  setCurrentSpec('spanStepCap')

  test('CPU twin: binds only when the step outgrows the shell span', () => {
    const cap = VERTICAL_SPAN / SPAN_STEP_DIVISIONS
    const rows = [
      // camera height above the top shell, looking straight down
      { view: '10 km up', rayNear: 2_000, span: VERTICAL_SPAN },
      { view: '30 km up', rayNear: 22_000, span: VERTICAL_SPAN },
      { view: '100 km up', rayNear: 92_000, span: VERTICAL_SPAN },
      { view: '400 km up', rayNear: 392_000, span: VERTICAL_SPAN },
      { view: '3000 km up', rayNear: 2_992_000, span: VERTICAL_SPAN },
      // from the ground toward the horizon: a long, shallow span
      { view: 'ground, 2 deg', rayNear: 21_000, span: 200_000 },
      // from the ground straight up
      { view: 'ground, zenith', rayNear: 750, span: VERTICAL_SPAN }
    ].map(row => {
      const base = baseStep(row.rayNear)
      const computed = spanStepCapCPU(base, row.span)
      return {
        ...row,
        base,
        computed,
        expected: Math.min(base, row.span / SPAN_STEP_DIVISIONS),
        capped: computed < base
      }
    })
    log('span step cap', rows)
    for (const row of rows) expect(row.computed).toBeCloseTo(row.expected, 9)
    const byView = Object.fromEntries(rows.map(row => [row.view, row]))
    // Unchanged where the original step is already small against the span
    expect(byView['10 km up']!.capped).toBe(false)
    expect(byView['ground, 2 deg']!.capped).toBe(false)
    expect(byView['ground, zenith']!.capped).toBe(false)
    // Capped from far above, at the same step whatever the height
    for (const view of ['30 km up', '100 km up', '400 km up', '3000 km up']) {
      expect(byView[view]!.capped).toBe(true)
      expect(byView[view]!.computed).toBeCloseTo(cap, 9)
    }
    // About 150 m of height per step, between a 10 km and a 30 km camera's own
    expect(cap).toBeGreaterThan(byView['10 km up']!.base)
    expect(cap).toBeLessThan(byView['30 km up']!.base)
  })

  test('never raises a step', () => {
    for (const base of [1, 50, 300, 5000])
      for (const span of [10, 1000, 7250, 1e6])
        expect(spanStepCapCPU(base, span)).toBeLessThanOrEqual(base)
  })
})
