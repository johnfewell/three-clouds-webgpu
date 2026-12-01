import {
  Data3DTexture,
  DataTexture,
  HalfFloatType,
  PerspectiveCamera,
  RedFormat,
  RGBAFormat,
  Texture,
  Vector3
} from 'three'
import { texture, context as tslContext } from 'three/tsl'
import { WebGPUBackend, type Node, type Renderer } from 'three/webgpu'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { AtmosphereContext } from '@takram/three-atmosphere/webgpu'
import { STBNLoader } from '@takram/three-geospatial'

import {
  compileComputeWGSL,
  compileWGSL,
  normalizeWGSL
} from '../../test/helpers/compileWGSL'
import { log } from '../../test/helpers/log'
import { CloudsContext } from '../CloudsContext'
import { clouds, type CloudsPassNode } from '../CloudsPassNode'
import { createLayerUniforms, updateLayerUniforms } from '../layerUniforms'
import { createMarchUniforms, updateMarchUniforms } from '../marchUniforms'
import {
  createParameterUniforms,
  disposePlaceholders,
  updateParameterUniforms
} from '../parameterUniforms'
import {
  buildSunwardDensityDeps,
  type MarchGraphHost
} from '../pass/marchGraph'
import { EvolvingWeather } from './evolvingWeather'
import { createLightningUniforms } from './lightning'
import {
  buildLocalTangentFrame,
  computeSunwardBlendFraction,
  computeSunwardVerticalBounds,
  decodeSunwardOpticalDepthCPU,
  evaluateSunwardSupportCPU,
  planSunwardRefresh,
  selectSunwardCacheFormat,
  SUNWARD_CACHE_CADENCE,
  SUNWARD_CACHE_DEPTH,
  SUNWARD_CACHE_DISPATCH,
  SUNWARD_CACHE_GRID,
  SUNWARD_CACHE_RANGE,
  SUNWARD_CACHE_REANCHOR_RADIUS,
  SUNWARD_CACHE_SNAP,
  SUNWARD_CACHE_SUN_BIAS,
  SUNWARD_CACHE_WIDTH,
  SunwardLightCache,
  updateSunwardAnchor
} from './sunwardLightCache'
import { WindHistory } from './WindHistory'

function makeHost(ctx: CloudsContext): MarchGraphHost {
  const weatherEvolution = new EvolvingWeather()
  return {
    ensureShadowRT: () => {},
    cloudShadow: () => {
      throw new Error('unexpected shadow access')
    },
    shadowFromECEF: null as never,
    viewZFromECEF: null as never,
    windHistory: new WindHistory(),
    weatherEvolution,
    convectiveDeps: () => null,
    cloudShapeDeps: () => ({
      baseShadow: null,
      horizonCoverage: null,
      windSkew: null,
      erosion: null
    }),
    rainShaftDeps: () => null,
    lightningUniforms: createLightningUniforms(ctx.lightning),
    cirrusDeckUniforms: () => null,
    sunwardLightCache: null
  }
}

function makeFakeRenderer() {
  const calls: unknown[] = []
  const renderer = {
    compute: vi.fn((node: unknown) => {
      calls.push(node)
    })
  }
  return { renderer: renderer as unknown as Renderer, calls }
}

function setupSceneContext(ctx: CloudsContext): PerspectiveCamera {
  const camera = new PerspectiveCamera(60, 16 / 9, 1, 1e7)
  // Mid-latitude point above Earth surface (~2 km altitude)
  camera.position.set(6_362_000, 0, 0)
  camera.updateMatrixWorld()
  ctx.worldToECEFMatrix.identity()
  ctx.bottomRadius = 6_360_000
  ctx.correctAltitude = false
  ctx.sunDirection.set(0.2, 0.9, 0.3872983346).normalize()
  ctx.updateCamera(camera)
  ctx.updateMoonlight()
  ctx.updateOffsets()
  return camera
}

describe('sunward light cache format selection and sizing', () => {
  it('selects 6 MiB r16float when texture-formats-tier1 is supported', () => {
    const spec = selectSunwardCacheFormat(true)
    expect(spec.name).toBe('r16float')
    expect(spec.format).toBe(RedFormat)
    expect(spec.type).toBe(HalfFloatType)
    expect(spec.bytesPerTexel).toBe(2)
    expect(spec.totalBytes).toBe(6 * 1024 * 1024)
    expect(SUNWARD_CACHE_GRID).toBe(128)
    expect(SUNWARD_CACHE_DEPTH).toBe(64)
    expect(SUNWARD_CACHE_WIDTH).toBe(16_384)
    expect(SUNWARD_CACHE_SUN_BIAS).toBe(2_048)
    expect(SUNWARD_CACHE_SNAP).toBe(2_048)
    expect(SUNWARD_CACHE_RANGE).toBe(4_096)
    expect(SUNWARD_CACHE_CADENCE).toBe(4)
    expect(SUNWARD_CACHE_DISPATCH).toEqual([16, 16, 64])
    log('sunward format tier1', { ...spec })
  })

  it('falls back to 24 MiB core-compatible rgba16float without tier1', () => {
    const spec = selectSunwardCacheFormat(false)
    expect(spec.name).toBe('rgba16float')
    expect(spec.format).toBe(RGBAFormat)
    expect(spec.type).toBe(HalfFloatType)
    expect(spec.bytesPerTexel).toBe(8)
    expect(spec.totalBytes).toBe(24 * 1024 * 1024)
    log('sunward format fallback', { ...spec })
  })
})

describe('sunward light cache geometry, bounds, and support math', () => {
  it('computes padded vertical bounds and rejects degenerate layer bounds', () => {
    const bounds = computeSunwardVerticalBounds(1000, 3500)
    expect(bounds).not.toBeNull()
    expect(bounds!.floor).toBeLessThan(1000)
    expect(bounds!.ceiling).toBeGreaterThan(3500)
    expect(computeSunwardVerticalBounds(0, 0)).toBeNull()
    expect(computeSunwardVerticalBounds(3000, 1000)).toBeNull()
    expect(computeSunwardVerticalBounds(Number.NaN, 3000)).toBeNull()
  })

  it('builds a right-handed orthonormal tangent frame at equator and poles', () => {
    const east = new Vector3()
    const north = new Vector3()
    const up = new Vector3()
    for (const point of [
      new Vector3(6_360_000, 0, 0),
      new Vector3(3_000_000, 4_000_000, 3_800_000),
      new Vector3(0, 0, 6_360_000),
      new Vector3(0, 0, -6_360_000)
    ]) {
      expect(buildLocalTangentFrame(point, east, north, up)).toBe(true)
      expect(east.length()).toBeCloseTo(1, 6)
      expect(north.length()).toBeCloseTo(1, 6)
      expect(up.length()).toBeCloseTo(1, 6)
      expect(Math.abs(east.dot(north))).toBeLessThan(1e-6)
      expect(Math.abs(east.dot(up))).toBeLessThan(1e-6)
      expect(Math.abs(north.dot(up))).toBeLessThan(1e-6)
      const cross = new Vector3().crossVectors(east, north)
      expect(cross.dot(up)).toBeCloseTo(1, 6)
    }
    expect(buildLocalTangentFrame(new Vector3(0, 0, 0), east, north, up)).toBe(
      false
    )
  })

  it('biases 2.048 km sunward, snaps on 2.048 km steps, and reanchors over distance', () => {
    const frameOrigin = new Vector3()
    const east = new Vector3()
    const north = new Vector3()
    const up = new Vector3()
    const currentAnchor = new Vector3()
    const out = new Vector3()
    const bottomRadius = 6_360_000
    // Low sun pointing along +Y (east at (R, 0, 0))
    const lightDirection = new Vector3(0.1, 0.9949874371, 0).normalize()
    const cam0 = new Vector3(bottomRadius + 2000, 0, 0)

    const r0 = updateSunwardAnchor(
      {
        cameraCorrectedECEF: cam0,
        lightDirection,
        bottomRadius,
        hasFrame: false,
        forceReanchor: false,
        frameOrigin,
        east,
        north,
        up,
        currentAnchor
      },
      out
    )
    expect(r0.valid).toBe(true)
    expect(r0.reanchored).toBe(true)
    expect(r0.moved).toBe(true)
    // Biased +2048 m east -> snapped exactly +2048 m along east (+Y)
    expect(out.y).toBeCloseTo(2048, 1)
    expect(r0.sunSpanX).toBeCloseTo((lightDirection.y * 4096) / 16_384, 5)
    currentAnchor.copy(out)

    // Small move (< snap/2) stays locked on same snapped anchor
    const camSmall = new Vector3(bottomRadius + 2000, 400, 200)
    const rSmall = updateSunwardAnchor(
      {
        cameraCorrectedECEF: camSmall,
        lightDirection,
        bottomRadius,
        hasFrame: true,
        forceReanchor: false,
        frameOrigin,
        east,
        north,
        up,
        currentAnchor
      },
      out
    )
    expect(rSmall.valid).toBe(true)
    expect(rSmall.moved).toBe(false)
    expect(rSmall.reanchored).toBe(false)

    // 5 km cut moves anchor on the existing tangent plane
    const camCut = new Vector3(bottomRadius + 2000, 5000, 0)
    const rCut = updateSunwardAnchor(
      {
        cameraCorrectedECEF: camCut,
        lightDirection,
        bottomRadius,
        hasFrame: true,
        forceReanchor: false,
        frameOrigin,
        east,
        north,
        up,
        currentAnchor
      },
      out
    )
    expect(rCut.valid).toBe(true)
    expect(rCut.moved).toBe(true)
    expect(rCut.reanchored).toBe(false)
    currentAnchor.copy(out)

    // Long flight beyond REANCHOR_RADIUS rebuilds the local tangent frame
    const camFar = new Vector3(
      bottomRadius + 2000,
      SUNWARD_CACHE_REANCHOR_RADIUS + 10_000,
      0
    )
    const rFar = updateSunwardAnchor(
      {
        cameraCorrectedECEF: camFar,
        lightDirection,
        bottomRadius,
        hasFrame: true,
        forceReanchor: false,
        frameOrigin,
        east,
        north,
        up,
        currentAnchor
      },
      out
    )
    expect(rFar.valid).toBe(true)
    expect(rFar.moved).toBe(true)
    expect(rFar.reanchored).toBe(true)
    expect(frameOrigin.length()).toBeCloseTo(bottomRadius, 1)
  })

  it('enforces directional sunward margin, vertical bounds, and stale fallback', () => {
    // Interior point with room for 4 km sun ray (+0.25 in u)
    expect(
      evaluateSunwardSupportCPU(0.5, 0.5, 0.5, 0.25, 0, 0.25, 0, true)
    ).toBe(1)
    // Near sunward edge: u = 0.80 -> u + sunSpanX = 1.05 -> outside box -> support 0
    expect(
      evaluateSunwardSupportCPU(0.8, 0.5, 0.5, 0.25, 0, 0.25, 0, true)
    ).toBe(0)
    // Previous sun span also guards the blend window
    expect(
      evaluateSunwardSupportCPU(0.75, 0.5, 0.5, 0.1, 0, 0.25, 0, true)
    ).toBe(0)
    // Anti-sunward side still has support when u = 0.20 and sun points +u
    expect(
      evaluateSunwardSupportCPU(0.2, 0.5, 0.5, 0.25, 0, 0.25, 0, true)
    ).toBe(1)
    // Out of vertical domain -> fallback to native (support 0)
    expect(
      evaluateSunwardSupportCPU(0.5, 0.5, -0.01, 0.25, 0, 0.25, 0, true)
    ).toBe(0)
    expect(
      evaluateSunwardSupportCPU(0.5, 0.5, 1.01, 0.25, 0, 0.25, 0, true)
    ).toBe(0)
    // Stale / invalid flag -> fallback to native (support 0)
    expect(
      evaluateSunwardSupportCPU(0.5, 0.5, 0.5, 0.25, 0, 0.25, 0, false)
    ).toBe(0)
    // Log-optical-depth decode round-trip
    expect(
      decodeSunwardOpticalDepthCPU(Math.log(1 + 2), Math.log(1 + 2), 0.5)
    ).toBeCloseTo(2, 6)
    expect(decodeSunwardOpticalDepthCPU(0, 0, 0.5)).toBe(0)
  })

  it('plans cadence=4 double-buffered blends and full invalidation triggers', () => {
    const base = {
      initialized: true,
      invalidated: false,
      anchorMoved: false,
      boundsChanged: false,
      domainChanged: false,
      lightAngleRad: 0.005,
      frame: 1,
      lastFrame: 0,
      framesSinceRefresh: 0,
      time: 1 / 24,
      lastTime: 0,
      lastRefreshTime: 0
    }
    // Cold start -> full
    expect(planSunwardRefresh({ ...base, initialized: false }).kind).toBe(
      'full'
    )
    // Cadence 4: frames 1, 2, 3 -> none, frame 4 -> incremental
    expect(
      planSunwardRefresh({
        ...base,
        frame: 1,
        lastFrame: 0,
        framesSinceRefresh: 0
      })
    ).toEqual({ kind: 'none', nextFramesSinceRefresh: 1 })
    expect(
      planSunwardRefresh({
        ...base,
        frame: 2,
        lastFrame: 1,
        framesSinceRefresh: 1
      })
    ).toEqual({ kind: 'none', nextFramesSinceRefresh: 2 })
    expect(
      planSunwardRefresh({
        ...base,
        frame: 3,
        lastFrame: 2,
        framesSinceRefresh: 2
      })
    ).toEqual({ kind: 'none', nextFramesSinceRefresh: 3 })
    expect(
      planSunwardRefresh({
        ...base,
        frame: 4,
        lastFrame: 3,
        framesSinceRefresh: 3
      })
    ).toEqual({ kind: 'incremental', nextFramesSinceRefresh: 0 })

    // Blend continuity across buffer flips (writeB = true then false)
    expect([0, 1, 2, 3].map(s => computeSunwardBlendFraction(s, true))).toEqual(
      [0.25, 0.5, 0.75, 1]
    )
    expect(
      [0, 1, 2, 3].map(s => computeSunwardBlendFraction(s, false))
    ).toEqual([0.75, 0.5, 0.25, 0])

    // Invalidation triggers force immediate full refresh
    expect(planSunwardRefresh({ ...base, invalidated: true }).kind).toBe('full')
    expect(planSunwardRefresh({ ...base, anchorMoved: true }).kind).toBe('full')
    expect(planSunwardRefresh({ ...base, boundsChanged: true }).kind).toBe(
      'full'
    )
    expect(planSunwardRefresh({ ...base, domainChanged: true }).kind).toBe(
      'full'
    )
    expect(planSunwardRefresh({ ...base, lightAngleRad: 0.2 }).kind).toBe(
      'full'
    )
    expect(planSunwardRefresh({ ...base, frame: 0, lastFrame: 5 }).kind).toBe(
      'full'
    )
    expect(
      planSunwardRefresh({ ...base, time: 5, lastRefreshTime: 0 }).kind
    ).toBe('full')
    expect(
      planSunwardRefresh({ ...base, time: 0, lastRefreshTime: 1 }).kind
    ).toBe('full')
  })
})

describe('sunward light cache WGSL compilation and pass lifecycle', () => {
  let originalHasFeature: () => boolean

  beforeAll(() => {
    const backend = WebGPUBackend.prototype as unknown as {
      hasFeature: () => boolean
    }
    originalHasFeature = backend.hasFeature
    backend.hasFeature = () => false
    vi.spyOn(STBNLoader.prototype, 'loadAsync').mockResolvedValue(
      new Data3DTexture()
    )
  })

  afterAll(() => {
    const backend = WebGPUBackend.prototype as unknown as {
      hasFeature: () => boolean
    }
    backend.hasFeature = originalHasFeature
  })

  for (const supportsTier1 of [true, false]) {
    const expectedStorage = supportsTier1 ? 'r16float' : 'rgba16float'

    it(`compiles density and integral compute kernels for ${expectedStorage}`, () => {
      const ctx = new CloudsContext()
      ctx.experimental = {
        sunwardLightCache: true,
        evolvingWeather: true,
        stableGlobeUv: true
      }
      ctx.turbulence = true
      ctx.shapeDetail = true
      const marchU = createMarchUniforms(ctx)
      const layerU = createLayerUniforms()
      const paramU = createParameterUniforms(ctx)
      updateMarchUniforms(marchU, ctx)
      updateLayerUniforms(layerU, ctx)
      updateParameterUniforms(paramU, ctx)
      const host = makeHost(ctx)
      const cache = new SunwardLightCache()
      cache.buildGraph(
        buildSunwardDensityDeps(ctx, marchU, layerU, paramU, host),
        supportsTier1
      )

      const { field, integralA, integralB } = cache.computeNodes
      expect(field).not.toBeNull()
      expect(integralA).not.toBeNull()
      expect(integralB).not.toBeNull()
      expect(field!.dispatchSize).toEqual([16, 16, 64])
      expect(integralA!.dispatchSize).toEqual([16, 16, 64])

      const fieldWgsl = compileComputeWGSL(field)
      const integralAWgsl = compileComputeWGSL(integralA)
      const integralBWgsl = compileComputeWGSL(integralB)

      for (const wgsl of [fieldWgsl, integralAWgsl, integralBWgsl]) {
        expect(wgsl).toContain(`texture_storage_3d<${expectedStorage}, write>`)
        expect(wgsl).toContain('textureStore(')
        expect(wgsl).toContain('@workgroup_size( 8, 8, 1 )')
        expect(wgsl).not.toContain('textureSample(')
      }
      expect(integralAWgsl).toContain('textureSampleLevel(')
      expect(integralAWgsl).toContain('log(')

      log(`sunward compute WGSL (${expectedStorage})`, {
        fieldBytes: fieldWgsl.length,
        integralABytes: integralAWgsl.length,
        integralBBytes: integralBWgsl.length
      })

      cache.dispose()
      host.weatherEvolution.dispose()
      disposePlaceholders(paramU.placeholders)
      ctx.dispose()
    })
  }

  it('compiles into CloudsPassNode when on and leaves default off graph unchanged', () => {
    const compilePass = (enabled: boolean, features: string[]) => {
      const pass: CloudsPassNode = clouds({ sceneDepth: null })
      if (enabled) {
        pass.cloudsContext.experimental = { sunwardLightCache: true }
      }
      const dst = texture(new Texture())
      const atmosphere = new AtmosphereContext()
      ;(atmosphere as unknown as { camera: PerspectiveCamera }).camera =
        new PerspectiveCamera()
      const contextNode = tslContext({
        getAtmosphere: () => atmosphere,
        getClouds: () => ({}) as never
      })
      compileWGSL(pass.composite(dst), { contextNode, features })
      const anyPass = pass as unknown as {
        material: { fragmentNode: Node | null }
        _sunwardLightCache: SunwardLightCache
      }
      const march = normalizeWGSL(
        compileWGSL(anyPass.material.fragmentNode!, {
          renderTarget: pass.layerRT,
          contextNode,
          features
        }).fragment
      )
      const formatName = anyPass._sunwardLightCache.formatSpec?.name ?? null
      pass.dispose()
      return { march, formatName }
    }

    const off = compilePass(false, [])
    const onTier1 = compilePass(true, ['texture-formats-tier1'])
    const onFallback = compilePass(true, [])

    expect(off.formatName).toBeNull()
    expect(onTier1.formatName).toBe('r16float')
    expect(onFallback.formatName).toBe('rgba16float')
    expect(off.march).not.toContain('sunwardCache_anchor')
    expect(onTier1.march).toContain('sunwardCache_anchor')
    expect(onTier1.march).toContain('sunwardCache_sunSpan')
    expect(onTier1.march).toContain('sunwardCache_prevSunSpan')
    expect(onTier1.march).toContain('sunwardCache_blendFraction')
    expect(onTier1.march).toContain('sunwardCache_valid')
    expect(onTier1.march).toContain('texture_3d<f32>')
    expect(onTier1.march).not.toBe(off.march)
  })

  it('drives cadence=4, 5 km camera cut, domain invalidation, empty layers, reset, and dispose', () => {
    const ctx = new CloudsContext()
    ctx.experimental = { sunwardLightCache: true }
    const camera = setupSceneContext(ctx)
    const marchU = createMarchUniforms(ctx)
    const layerU = createLayerUniforms()
    const paramU = createParameterUniforms(ctx)
    const host = makeHost(ctx)
    const cache = new SunwardLightCache()
    const { renderer, calls } = makeFakeRenderer()

    const sync = () => {
      ctx.updateCamera(camera)
      ctx.updateMoonlight()
      ctx.updateOffsets()
      updateMarchUniforms(marchU, ctx)
      updateLayerUniforms(layerU, ctx)
      updateParameterUniforms(paramU, ctx)
    }

    sync()
    cache.buildGraph(
      buildSunwardDensityDeps(ctx, marchU, layerU, paramU, host),
      true
    )
    // Cold state before first update must report invalid -> native fallback
    expect(cache.isValid).toBe(false)
    expect(cache.uniforms.valid.value).toBe(0)

    // Frame 0: initial full refresh (density + integralA + integralB = 3 dispatches)
    ctx.frame = 0
    ctx.time = 0
    sync()
    expect(cache.update(renderer, ctx, camera)).toBe('full')
    expect(calls.length).toBe(3)
    expect(cache.isValid).toBe(true)
    expect(cache.fullRefreshCount).toBe(1)

    // Frames 1..3: smooth wind advection, no compute dispatches
    ctx.shapeVelocity.set(0.01, 0, 0)
    for (let f = 1; f <= 3; f++) {
      ctx.frame = f
      ctx.time = f / 24
      sync()
      expect(cache.update(renderer, ctx, camera)).toBe('none')
    }
    expect(calls.length).toBe(3)

    // Frame 4: incremental refresh (density + one lighting buffer = 2 dispatches)
    ctx.frame = 4
    ctx.time = 4 / 24
    sync()
    expect(cache.update(renderer, ctx, camera)).toBe('incremental')
    expect(calls.length).toBe(5)
    expect(cache.uniforms.blendFraction.value).toBeCloseTo(0.25, 6)

    // Frame 5: smooth blend advances to 0.50 without dispatch
    ctx.frame = 5
    ctx.time = 5 / 24
    sync()
    expect(cache.update(renderer, ctx, camera)).toBe('none')
    expect(cache.uniforms.blendFraction.value).toBeCloseTo(0.5, 6)

    // Frame 6: 5 km camera cut -> immediate full refresh + recenter
    camera.position.y += 5000
    camera.updateMatrixWorld()
    ctx.frame = 6
    ctx.time = 6 / 24
    sync()
    const recenterBefore = cache.recenterCount
    expect(cache.update(renderer, ctx, camera)).toBe('full')
    expect(calls.length).toBe(8)
    expect(cache.recenterCount).toBe(recenterBefore + 1)

    // Frame 7: runtime coverage change -> immediate full refresh
    ctx.coverage = 0.65
    ctx.frame = 7
    ctx.time = 7 / 24
    sync()
    expect(cache.update(renderer, ctx, camera)).toBe('full')
    expect(calls.length).toBe(11)

    // Frame 8: in-place texture upload (.version bump) -> immediate full refresh
    const weather = new DataTexture(new Uint8Array(16), 2, 2)
    ctx.localWeatherTexture = weather
    ctx.frame = 8
    ctx.time = 8 / 24
    sync()
    expect(cache.update(renderer, ctx, camera)).toBe('full')
    weather.version++
    ctx.frame = 9
    ctx.time = 9 / 24
    sync()
    expect(cache.update(renderer, ctx, camera)).toBe('full')

    // reset() invalidates immediately so stale frames fall back to native
    cache.reset()
    expect(cache.isValid).toBe(false)
    expect(cache.uniforms.valid.value).toBe(0)
    ctx.frame = 10
    ctx.time = 10 / 24
    sync()
    expect(cache.update(renderer, ctx, camera)).toBe('full')
    expect(cache.isValid).toBe(true)

    // Empty layer heights -> invalidates safely without dispatching
    const dispatchesBeforeEmpty = calls.length
    for (const layer of ctx.cloudLayers) layer.height = 0
    ctx.frame = 11
    ctx.time = 11 / 24
    sync()
    expect(cache.update(renderer, ctx, camera)).toBe('none')
    expect(cache.isValid).toBe(false)
    expect(calls.length).toBe(dispatchesBeforeEmpty)

    // dispose() clears textures and compute nodes cleanly
    cache.dispose()
    expect(cache.formatSpec).toBeNull()
    expect(cache.lookup).toBeNull()
    expect(cache.computeNodes).toEqual({
      field: null,
      integralA: null,
      integralB: null
    })

    host.weatherEvolution.dispose()
    disposePlaceholders(paramU.placeholders)
    ctx.dispose()
  })

  it('wires resetHistory and toggle-off cleanup through CloudsPassNode', () => {
    const pass: CloudsPassNode = clouds({ sceneDepth: null })
    const ctx = pass.cloudsContext
    ctx.experimental = { sunwardLightCache: true }
    const dst = texture(new Texture())
    const atmosphere = new AtmosphereContext()
    ;(atmosphere as unknown as { camera: PerspectiveCamera }).camera =
      new PerspectiveCamera()
    const contextNode = tslContext({
      getAtmosphere: () => atmosphere,
      getClouds: () => ({}) as never
    })
    compileWGSL(pass.composite(dst), {
      contextNode,
      features: ['texture-formats-tier1']
    })

    const anyPass = pass as unknown as {
      _sunwardLightCache: SunwardLightCache
    }
    const cache = anyPass._sunwardLightCache
    expect(cache.formatSpec?.name).toBe('r16float')
    expect(cache.lookup).not.toBeNull()

    const camera = setupSceneContext(ctx)
    const { renderer, calls } = makeFakeRenderer()
    ctx.frame = 0
    expect(cache.update(renderer, ctx, camera)).toBe('full')
    expect(cache.isValid).toBe(true)
    expect(calls.length).toBe(3)

    // CloudsPassNode.resetHistory() invalidates the cache immediately
    pass.resetHistory()
    expect(cache.isValid).toBe(false)
    expect(cache.uniforms.valid.value).toBe(0)

    // Toggling the option off and rebuilding frees cache textures and kernels
    ctx.experimental = { sunwardLightCache: false }
    compileWGSL(pass.composite(dst), {
      contextNode,
      features: ['texture-formats-tier1']
    })
    expect(cache.formatSpec).toBeNull()
    expect(cache.lookup).toBeNull()
    expect(cache.computeNodes).toEqual({
      field: null,
      integralA: null,
      integralB: null
    })
    pass.dispose()
  })
})
