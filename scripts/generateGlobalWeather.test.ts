// The example world cloudiness map comes from a committed, seeded generator
//. Regenerate the file with
// `node scripts/generate-global-weather.mjs`

import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { log } from '../test/helpers/log'
import {
  encodeGreyPng,
  generateGlobalWeather,
  SEED,
  zonalCloudiness
} from './generate-global-weather.mjs'

const WIDTH = 256
const HEIGHT = 128
const sha256 = (data: Uint8Array): string =>
  createHash('sha256').update(data).digest('hex')

// Mean of the rows whose centre latitude lies in [south, north]
const bandMean = (data: Uint8Array, south: number, north: number): number => {
  let sum = 0
  let count = 0
  for (let row = 0; row < HEIGHT; row++) {
    const latitude = 90 - ((row + 0.5) / HEIGHT) * 180
    if (latitude < south || latitude > north) continue
    for (let column = 0; column < WIDTH; column++) {
      sum += data[row * WIDTH + column]!
      count++
    }
  }
  if (count === 0) throw new Error(`no rows between ${south} and ${north}`)
  return sum / count / 255
}

describe('global weather map generator', () => {
  const map = generateGlobalWeather({ width: WIDTH, height: HEIGHT })

  it('is deterministic from its seed', () => {
    const again = generateGlobalWeather({ width: WIDTH, height: HEIGHT })
    const other = generateGlobalWeather({
      width: WIDTH,
      height: HEIGHT,
      seed: SEED + 1
    })
    log('global weather digests', [
      { run: 'first', sha256: sha256(map) },
      { run: 'second', sha256: sha256(again) },
      { run: 'other seed', sha256: sha256(other) }
    ])
    expect(map.length).toBe(WIDTH * HEIGHT)
    expect(sha256(again)).toBe(sha256(map))
    expect(sha256(other)).not.toBe(sha256(map))
  })

  it('uses the whole range, with clear and overcast regions', () => {
    let min = 255
    let max = 0
    let clear = 0
    let overcast = 0
    for (const value of map) {
      min = Math.min(min, value)
      max = Math.max(max, value)
      if (value < 26) clear++
      if (value > 229) overcast++
    }
    const row = {
      min,
      max,
      clearFraction: clear / map.length,
      overcastFraction: overcast / map.length,
      mean: bandMean(map, -90, 90)
    }
    log('global weather range', [row])
    expect(min).toBe(0)
    expect(max).toBe(255)
    expect(row.clearFraction).toBeGreaterThan(0.03)
    expect(row.overcastFraction).toBeGreaterThan(0.03)
    expect(row.mean).toBeGreaterThan(0.35)
    expect(row.mean).toBeLessThan(0.75)
  })

  it('has cloudy storm tracks and clearer subtropics', () => {
    const rows = [
      { band: 'southern storm track', south: -65, north: -50 },
      { band: 'southern subtropics', south: -30, north: -15 },
      { band: 'northern subtropics', south: 17, north: 32 },
      { band: 'northern storm track', south: 46, north: 62 }
    ].map(row => ({ ...row, mean: bandMean(map, row.south, row.north) }))
    log('global weather belts', rows)
    const mean = Object.fromEntries(rows.map(row => [row.band, row.mean]))
    expect(mean['southern storm track']).toBeGreaterThan(
      mean['southern subtropics']! + 0.1
    )
    expect(mean['northern storm track']).toBeGreaterThan(
      mean['northern subtropics']! + 0.05
    )
    expect(zonalCloudiness(6)).toBeGreaterThan(zonalCloudiness(24))
    expect(zonalCloudiness(-57)).toBeGreaterThan(zonalCloudiness(-22))
  })

  it('wraps at the date line without a seam', () => {
    // The step across the wrap is no larger than steps inside the map
    let wrap = 0
    let inside = 0
    for (let row = 0; row < HEIGHT; row++) {
      const first = map[row * WIDTH]!
      const last = map[row * WIDTH + WIDTH - 1]!
      wrap += Math.abs(first - last)
      inside += Math.abs(map[row * WIDTH + 100]! - map[row * WIDTH + 101]!)
    }
    log('global weather wrap', [
      { meanWrapStep: wrap / HEIGHT, meanInsideStep: inside / HEIGHT }
    ])
    expect(wrap / HEIGHT).toBeLessThan((inside / HEIGHT) * 2 + 2)
  })

  it('encodes a readable grey PNG', () => {
    const png = encodeGreyPng(map, WIDTH, HEIGHT)
    expect([...png.subarray(0, 8)]).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
    ])
    expect(png.readUInt32BE(16)).toBe(WIDTH)
    expect(png.readUInt32BE(20)).toBe(HEIGHT)
    // IHDR is 25 bytes after the signature, then the single IDAT chunk
    const length = png.readUInt32BE(33)
    expect(png.subarray(37, 41).toString('latin1')).toBe('IDAT')
    const rows = inflateSync(png.subarray(41, 41 + length))
    expect(rows.length).toBe((WIDTH + 1) * HEIGHT)
    expect(rows[0]).toBe(0)
    expect([...rows.subarray(1, 9)]).toEqual([...map.subarray(0, 8)])
    expect(() => encodeGreyPng(map, WIDTH, HEIGHT + 1)).toThrow(/expected/)
  })
})
