// experimental.globalWeather: a world map of
// cloudiness, read by longitude and latitude, replaces the one coverage value

import {
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  RedFormat,
  RepeatWrapping,
  RGBAFormat,
  UnsignedByteType,
  Vector2,
  Vector4
} from 'three'
import { float, texture as tslTexture, uniform, vec2, vec3 } from 'three/tsl'
import { describe, expect, test } from 'vitest'

import { compileWGSL } from '../../test/helpers/compileWGSL'
import { log, setCurrentSpec } from '../../test/helpers/log'
import { createSampleWeather, sampleWeatherAt } from '../density/sampleWeather'
import {
  cpuGlobalCoverage,
  cpuGlobalWeatherFade,
  cpuGlobalWeatherTexel,
  DEFAULT_FADE_END_HEIGHT,
  DEFAULT_FADE_START_HEIGHT,
  GlobalWeather,
  type GlobalCoverage
} from './globalWeather'

const WIDTH = 2048
const HEIGHT = 1024
const RADIUS = 6_371_000

function position(
  longitudeDegrees: number,
  latitudeDegrees: number
): [number, number, number] {
  const longitude = (longitudeDegrees * Math.PI) / 180
  const latitude = (latitudeDegrees * Math.PI) / 180
  return [
    RADIUS * Math.cos(latitude) * Math.cos(longitude),
    RADIUS * Math.cos(latitude) * Math.sin(longitude),
    RADIUS * Math.sin(latitude)
  ]
}

function createMap(): DataTexture {
  const map = new DataTexture(new Uint8Array([128]), 1, 1, RedFormat)
  map.minFilter = LinearFilter
  map.magFilter = LinearFilter
  map.needsUpdate = true
  return map
}

function buildSampler(globalCoverage?: GlobalCoverage) {
  const weather = new DataTexture(
    new Uint8Array([255, 128, 64, 32]),
    1,
    1,
    RGBAFormat,
    UnsignedByteType
  )
  // Linear, or the tile read compiles to textureLoad and is not counted
  weather.minFilter = LinearFilter
  weather.magFilter = LinearFilter
  weather.needsUpdate = true
  return createSampleWeather(
    tslTexture(weather),
    uniform(new Vector2(100, 100)),
    uniform(new Vector2(0, 0)),
    uniform(new Vector4(750, 1500, 3000, 5000)),
    uniform(new Vector4(1400, 2200, 4000, 6000)),
    uniform(new Vector4(1, 1, 1, 1)),
    uniform(new Vector4(0.35, 0.35, 0.35, 0.35)),
    uniform(0.3),
    uniform(new Vector4(0.6, 0.6, 0.6, 0.5)),
    uniform(new Vector4(1, 1, 1, 1)),
    'rgba',
    false,
    undefined,
    null,
    null,
    undefined,
    globalCoverage
  )
}

describe('globalWeather', () => {
  setCurrentSpec('globalWeather')

  test('CPU twin: a position reads the map texel under it', () => {
    const rows = [
      { place: 'equator, 0 E', at: position(0, 0), column: 1024, row: 512 },
      { place: 'equator, 90 E', at: position(90, 0), column: 1536, row: 512 },
      { place: 'equator, 90 W', at: position(-90, 0), column: 512, row: 512 },
      { place: '45 N, 0 E', at: position(0, 45), column: 1024, row: 256 },
      { place: '45 S, 0 E', at: position(0, -45), column: 1024, row: 768 },
      { place: 'north pole', at: position(0, 90), column: 1024, row: 0 },
      { place: 'south pole', at: position(0, -90), column: 1024, row: 1023 },
      {
        place: 'just east of the date line',
        at: position(-179.99, 0),
        column: 0,
        row: 512
      },
      {
        place: 'just west of the date line',
        at: position(179.99, 0),
        column: 2047,
        row: 512
      }
    ].map(row => {
      const [column, mapRow] = cpuGlobalWeatherTexel(row.at, WIDTH, HEIGHT)
      return {
        place: row.place,
        column,
        expectedColumn: row.column,
        row: mapRow,
        expectedRow: row.row
      }
    })
    log('global weather texel', rows)
    for (const row of rows) {
      expect(row.column, row.place).toBe(row.expectedColumn)
      expect(row.row, row.place).toBe(row.expectedRow)
    }
  })

  test('CPU twin: influence blends coverage toward the map', () => {
    const rows = [
      { coverage: 0.3, map: 0.9, influence: 0, expected: 0.3 },
      { coverage: 0.3, map: 0.9, influence: 1, expected: 0.9 },
      { coverage: 0.3, map: 0.9, influence: 0.5, expected: 0.6 },
      { coverage: 0.8, map: 0, influence: 1, expected: 0 },
      // The map spans minCoverage to maxCoverage, not 0 to 1
      {
        coverage: 0.3,
        map: 1,
        influence: 1,
        min: 0.1,
        max: 0.6,
        expected: 0.6
      },
      {
        coverage: 0.3,
        map: 0,
        influence: 1,
        min: 0.1,
        max: 0.6,
        expected: 0.1
      },
      {
        coverage: 0.3,
        map: 0.5,
        influence: 1,
        min: 0.1,
        max: 0.6,
        expected: 0.35
      }
    ].map(row => ({
      ...row,
      computed: cpuGlobalCoverage(
        row.coverage,
        row.map,
        row.influence,
        row.min,
        row.max
      )
    }))
    log('global weather blend', rows)
    for (const row of rows) expect(row.computed).toBeCloseTo(row.expected, 12)
  })

  test('no map behaves as off, and a map swap needs no rebuild', () => {
    const weather = new GlobalWeather()
    const coverage = weather.coverage(uniform(0.3), vec3(0, 0, 1))
    const { fragment } = compileWGSL(coverage)
    // The effective influence uniform is what the shader reads
    const influence = (
      weather as unknown as { _influenceNode: { value: number } }
    )._influenceNode
    const node = (weather as unknown as { _textureNode: { value: unknown } })
      ._textureNode
    expect(fragment).toContain('globalWeatherInfluence')
    expect(weather.texture).toBeNull()
    expect(influence.value).toBe(0)

    const map = createMap()
    expect(map.wrapS).toBe(ClampToEdgeWrapping)
    weather.setTexture(map)
    expect(weather.texture).toBe(map)
    expect(node.value).toBe(map)
    expect(map.wrapS).toBe(RepeatWrapping)
    expect(influence.value).toBe(1)

    weather.influence = 0.4
    expect(influence.value).toBe(0.4)

    const range = (weather as unknown as { _rangeNode: { value: Vector2 } })
      ._rangeNode
    expect(range.value.toArray()).toEqual([0, 1])
    weather.maxCoverage = 0.6
    weather.minCoverage = 0.1
    expect(range.value.x).toBeCloseTo(0.1, 12)
    expect(range.value.y).toBeCloseTo(0.5, 12)

    weather.setTexture(null)
    expect(influence.value).toBe(0)
    expect(node.value).not.toBe(map)
    expect(weather.influence).toBe(0.4)
  })

  test('the map fades in with camera height', () => {
    const rows = [300, 10_000, 15_000, 47_434, 100_000, 150_000, 400_000].map(
      height => ({
        height,
        fade: cpuGlobalWeatherFade(
          height,
          DEFAULT_FADE_START_HEIGHT,
          DEFAULT_FADE_END_HEIGHT
        )
      })
    )
    log('global weather fade', rows)
    const at = Object.fromEntries(rows.map(row => [row.height, row.fade]))
    // The operator's picks: off at 10 km and below, on from 400 km up
    expect(at[300]).toBe(0)
    expect(at[10_000]).toBe(0)
    expect(at[15_000]).toBe(0)
    expect(at[150_000]).toBe(1)
    expect(at[400_000]).toBe(1)
    // Halfway in log height is half the influence, and it only rises
    expect(at[47_434]).toBeCloseTo(0.5, 3)
    for (let i = 1; i < rows.length; i++)
      expect(rows[i]!.fade).toBeGreaterThanOrEqual(rows[i - 1]!.fade)
    // Both heights 0 is the map at full influence everywhere
    expect(cpuGlobalWeatherFade(0, 0, 0)).toBe(1)
    expect(cpuGlobalWeatherFade(300, 0, 0)).toBe(1)

    const weather = new GlobalWeather()
    weather.setTexture(createMap())
    expect(weather.effectiveInfluence).toBe(1)
    weather.updateCameraHeight(300)
    expect(weather.effectiveInfluence).toBe(0)
    weather.updateCameraHeight(400_000)
    expect(weather.effectiveInfluence).toBe(1)
    weather.influence = 0.5
    weather.updateCameraHeight(47_434)
    expect(weather.effectiveInfluence).toBeCloseTo(0.25, 3)
    weather.fadeStartHeight = 0
    weather.fadeEndHeight = 0
    weather.updateCameraHeight(300)
    expect(weather.effectiveInfluence).toBe(0.5)
  })

  test('WGSL: the map is read at a fixed level, only when wired', () => {
    const weather = new GlobalWeather()
    weather.setTexture(createMap())
    const args = [
      vec2(0.5, 0.5),
      float(1000),
      float(0),
      vec4Fraction(),
      vec3(0, 0, RADIUS)
    ] as const

    const on = compileWGSL(
      sampleWeatherAt(buildSampler(weather.coverage), ...args)
    ).fragment
    const off = compileWGSL(sampleWeatherAt(buildSampler(), ...args)).fragment

    // The texture binding has no stable name in the emitted text, so count
    // reads: the weather tile alone when off, the tile and the map when on
    const count = (wgsl: string, pattern: RegExp) =>
      [...wgsl.matchAll(pattern)].length
    const rows = [
      { graph: 'on', wgsl: on },
      { graph: 'off', wgsl: off }
    ].map(({ graph, wgsl }) => ({
      graph,
      explicitLevelReads: count(wgsl, /textureSampleLevel\s*\(/g),
      implicitLevelReads: count(wgsl, /textureSample\s*\(/g),
      readsInfluence: wgsl.includes('globalWeatherInfluence'),
      longitude: wgsl.includes('atan2')
    }))
    log('global weather WGSL', rows)
    expect(rows[0]).toMatchObject({
      explicitLevelReads: 2,
      implicitLevelReads: 0,
      readsInfluence: true,
      longitude: true
    })
    expect(rows[1]).toMatchObject({
      explicitLevelReads: 1,
      implicitLevelReads: 0,
      readsInfluence: false,
      longitude: false
    })
  })
})

function vec4Fraction() {
  return uniform(new Vector4(0.4, 0, 0, 0))
}
