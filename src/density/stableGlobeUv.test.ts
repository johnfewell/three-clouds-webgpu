// experimental.stableGlobeUv: the weather
// tile coordinate without the cancellation on each cube face's centre line

import { vec3 } from 'three/tsl'
import { describe, expect, test } from 'vitest'

import { compileWGSL } from '../../test/helpers/compileWGSL'
import { log, setCurrentSpec } from '../../test/helpers/log'
import {
  cpuCubeSphereUvX,
  getGlobeUv,
  getStableGlobeUv,
  globeUvFor
} from './globeUv'

const RADIUS = 6_371_000
const LATITUDE = (35 * Math.PI) / 180
// Default localWeatherRepeat: a tile is a hundredth of a cube face
const REPEAT = 100
// One face is a quarter of the circumference
const TILE_METRES = (2 * Math.PI * RADIUS) / 4 / REPEAT

// Face-local direction a given distance east of the face centre meridian
function direction(eastMetres: number): [number, number] {
  const longitude = eastMetres / (RADIUS * Math.cos(LATITUDE))
  return [Math.cos(LATITUDE) * Math.sin(longitude), Math.sin(LATITUDE)]
}

// Error of a 32-bit evaluation against the same form in doubles, in metres
// along the ground
function errorMetres(eastMetres: number, stable: boolean): number {
  const [mx, my] = direction(eastMetres)
  const exact = cpuCubeSphereUvX(mx, my, stable)
  const single = cpuCubeSphereUvX(mx, my, stable, Math.fround)
  return Math.abs(single - exact) * 0.5 * REPEAT * TILE_METRES
}

describe('stableGlobeUv', () => {
  setCurrentSpec('stableGlobeUv')

  test('CPU twin: both forms are the same function in exact arithmetic', () => {
    const rows = [-0.6, -0.2, -1e-3, -1e-6, 0, 1e-6, 1e-3, 0.2, 0.6].flatMap(
      mx =>
        [-0.5, 0, 0.3, 0.57].map(my => ({
          mx,
          my,
          reference: cpuCubeSphereUvX(mx, my, false),
          stable: cpuCubeSphereUvX(mx, my, true)
        }))
    )
    log('uv.x in doubles', rows)
    for (const row of rows) expect(row.stable).toBeCloseTo(row.reference, 7)
  })

  test('32-bit: the reference form collapses near the centre line', () => {
    const rows = [50, 200, 500, 1000, 2000, 5000, 30_000, 300_000].map(
      eastMetres => ({
        eastMetres,
        referenceErrorMetres: errorMetres(eastMetres, false),
        stableErrorMetres: errorMetres(eastMetres, true),
        referenceIsZero:
          cpuCubeSphereUvX(...direction(eastMetres), false, Math.fround) === 0
      })
    )
    log('uv.x error in 32-bit, metres on the ground', rows)
    const at = Object.fromEntries(rows.map(row => [row.eastMetres, row]))
    // The reference returns exactly 0 a kilometre from the meridian: every
    // position in that band reads the same column of the weather tile
    expect(at[1000]!.referenceIsZero).toBe(true)
    expect(at[1000]!.referenceErrorMetres).toBeGreaterThan(500)
    // The stable form is within a metre everywhere
    for (const row of rows) expect(row.stableErrorMetres).toBeLessThan(1)
    // Far from the line both are fine, which is why it went unseen
    expect(at[300_000]!.referenceErrorMetres).toBeLessThan(50)
  })

  test('WGSL: the option swaps one function and nothing else', () => {
    const position = vec3(RADIUS, 1000, RADIUS)
    const reference = compileWGSL(getGlobeUv(position)).fragment
    const stable = compileWGSL(getStableGlobeUv(position)).fragment
    const count = (wgsl: string, pattern: RegExp) =>
      [...wgsl.matchAll(pattern)].length
    const rows = [
      { form: 'reference', wgsl: reference },
      { form: 'stable', wgsl: stable }
    ].map(({ form, wgsl }) => ({
      form,
      sqrtCalls: count(wgsl, /\bsqrt\s*\(/g),
      signCalls: count(wgsl, /\bsign\s*\(/g)
    }))
    log('globe uv WGSL', rows)
    // sign(mx) is the reference form's marker. Both forms take three square
    // roots, so the option is not a saving
    expect(rows[0]!.signCalls).toBeGreaterThan(0)
    expect(rows[1]!.signCalls).toBe(0)
    expect(rows[1]!.sqrtCalls).toBe(rows[0]!.sqrtCalls)
    expect(globeUvFor(undefined)).toBe(getGlobeUv)
    expect(globeUvFor(false)).toBe(getGlobeUv)
    expect(globeUvFor(true)).toBe(getStableGlobeUv)
  })
})
