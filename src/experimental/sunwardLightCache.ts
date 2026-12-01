// Ported from @takram/three-clouds (MIT, Copyright (c) 2024 Shota Matsuda)
// https://github.com/takram-design-engineering/three-geospatial

// Generalized 4 km sunward optical-depth cache (128x128x64, 16.384 km width,
// +2.048 km sunward bias, cadence=4 double-buffered). Prefers r16float when
// texture-formats-tier1 is supported, else core-compatible rgba16float

import {
  ClampToEdgeWrapping,
  HalfFloatType,
  LinearFilter,
  RedFormat,
  RGBAFormat,
  Vector2,
  Vector3,
  type Camera,
  type Texture
} from 'three'
import {
  dot,
  exp,
  float,
  Fn,
  globalId,
  length,
  log,
  Loop,
  min,
  mix,
  remapClamp,
  struct,
  texture3D,
  textureStore,
  uniform,
  vec3,
  vec4
} from 'three/tsl'
import {
  Storage3DTexture,
  type ComputeNode,
  type Node,
  type Renderer,
  type StructNode,
  type TextureNode,
  type UniformNode
} from 'three/webgpu'

import type { CloudsContext } from '../CloudsContext'
import { globeUvFor } from '../density/globeUv'
import { computeMediaOutputs } from '../density/sampleShape'
import { sampleWeatherAt, type SampleWeatherFn } from '../density/sampleWeather'

export const SUNWARD_CACHE_GRID = 128
export const SUNWARD_CACHE_DEPTH = 64
export const SUNWARD_CACHE_WIDTH = 16_384
export const SUNWARD_CACHE_SUN_BIAS = 2_048
export const SUNWARD_CACHE_SNAP = 2_048
export const SUNWARD_CACHE_RANGE = 4_096
export const SUNWARD_CACHE_STEPS = 64
export const SUNWARD_CACHE_STEP_METRES =
  SUNWARD_CACHE_RANGE / SUNWARD_CACHE_STEPS
export const SUNWARD_CACHE_CADENCE = 4
export const SUNWARD_CACHE_EDGE_LO = 0.015
export const SUNWARD_CACHE_EDGE_HI = 0.09
export const SUNWARD_CACHE_VERTICAL_EDGE_HI = 0.015
export const SUNWARD_CACHE_MIN_VERTICAL_PAD = 96
export const SUNWARD_CACHE_VERTICAL_PAD_RATIO = 0.025
export const SUNWARD_CACHE_REANCHOR_RADIUS = 12_288
export const SUNWARD_CACHE_LIGHT_ANGLE_RESET_RAD = (5 * Math.PI) / 180
export const SUNWARD_CACHE_MAX_TIME_STEP = 2
export const SUNWARD_CACHE_WORKGROUP = [8, 8, 1] as const
export const SUNWARD_CACHE_DISPATCH: readonly [number, number, number] = [
  Math.ceil(SUNWARD_CACHE_GRID / SUNWARD_CACHE_WORKGROUP[0]),
  Math.ceil(SUNWARD_CACHE_GRID / SUNWARD_CACHE_WORKGROUP[1]),
  SUNWARD_CACHE_DEPTH
]

export type SunwardCacheFormatName = 'r16float' | 'rgba16float'

export interface SunwardCacheFormatSpec {
  readonly name: SunwardCacheFormatName
  readonly format: typeof RedFormat | typeof RGBAFormat
  readonly type: typeof HalfFloatType
  readonly bytesPerTexel: number
  readonly totalBytes: number
}

const VOXEL_COUNT =
  SUNWARD_CACHE_GRID * SUNWARD_CACHE_GRID * SUNWARD_CACHE_DEPTH
const TEXTURE_COUNT = 3

const R16F_SPEC: SunwardCacheFormatSpec = Object.freeze({
  name: 'r16float',
  format: RedFormat,
  type: HalfFloatType,
  bytesPerTexel: 2,
  totalBytes: VOXEL_COUNT * 2 * TEXTURE_COUNT
})

const RGBA16F_SPEC: SunwardCacheFormatSpec = Object.freeze({
  name: 'rgba16float',
  format: RGBAFormat,
  type: HalfFloatType,
  bytesPerTexel: 8,
  totalBytes: VOXEL_COUNT * 8 * TEXTURE_COUNT
})

export function selectSunwardCacheFormat(
  supportsR16FloatStorage: boolean
): SunwardCacheFormatSpec {
  return supportsR16FloatStorage ? R16F_SPEC : RGBA16F_SPEC
}

export interface SunwardVerticalBounds {
  readonly floor: number
  readonly ceiling: number
}

export function computeSunwardVerticalBounds(
  minHeight: number,
  maxHeight: number
): SunwardVerticalBounds | null {
  if (
    !Number.isFinite(minHeight) ||
    !Number.isFinite(maxHeight) ||
    maxHeight <= minHeight
  ) {
    return null
  }
  const span = maxHeight - minHeight
  const pad = Math.max(
    SUNWARD_CACHE_MIN_VERTICAL_PAD,
    span * SUNWARD_CACHE_VERTICAL_PAD_RATIO
  )
  return { floor: minHeight - pad, ceiling: maxHeight + pad }
}

function activeLayerBounds(ctx: CloudsContext): SunwardVerticalBounds | null {
  let minHeight = Infinity
  let maxHeight = -Infinity
  for (let i = 0; i < ctx.cloudLayers.length; i++) {
    const layer = ctx.cloudLayers[i]
    if (layer == null || !(layer.height > 0)) continue
    const bottom = layer.altitude
    const top = bottom + layer.height
    if (bottom < minHeight) minHeight = bottom
    if (top > maxHeight) maxHeight = top
  }
  return computeSunwardVerticalBounds(minHeight, maxHeight)
}

const _refAxis = new Vector3()

export function buildLocalTangentFrame(
  surfacePoint: Vector3,
  eastOut: Vector3,
  northOut: Vector3,
  upOut: Vector3
): boolean {
  const lenSq = surfacePoint.lengthSq()
  if (!Number.isFinite(lenSq) || lenSq <= 1e-6) return false
  upOut.copy(surfacePoint).divideScalar(Math.sqrt(lenSq))
  if (Math.abs(upOut.z) < 0.999) {
    _refAxis.set(0, 0, 1)
  } else {
    _refAxis.set(1, 0, 0)
  }
  eastOut.crossVectors(_refAxis, upOut).normalize()
  northOut.crossVectors(upOut, eastOut).normalize()
  return true
}

export interface SunwardAnchorInput {
  cameraCorrectedECEF: Vector3
  lightDirection: Vector3
  bottomRadius: number
  hasFrame: boolean
  forceReanchor: boolean
  frameOrigin: Vector3
  east: Vector3
  north: Vector3
  up: Vector3
  currentAnchor: Vector3
}

export interface SunwardAnchorResult {
  valid: boolean
  moved: boolean
  reanchored: boolean
  sunSpanX: number
  sunSpanY: number
}

const _delta = new Vector3()
const _nextAnchor = new Vector3()

function needsTangentReanchor(
  input: SunwardAnchorInput,
  delta: Vector3
): boolean {
  if (!input.hasFrame || input.forceReanchor) return true
  const localE = delta.dot(input.east)
  const localN = delta.dot(input.north)
  const sunE = input.lightDirection.dot(input.east) * SUNWARD_CACHE_SUN_BIAS
  const sunN = input.lightDirection.dot(input.north) * SUNWARD_CACHE_SUN_BIAS
  return (
    Math.hypot(localE + sunE, localN + sunN) > SUNWARD_CACHE_REANCHOR_RADIUS
  )
}

export function updateSunwardAnchor(
  input: SunwardAnchorInput,
  anchorOut: Vector3
): SunwardAnchorResult {
  const invalid: SunwardAnchorResult = {
    valid: false,
    moved: false,
    reanchored: false,
    sunSpanX: 0,
    sunSpanY: 0
  }
  const camLenSq = input.cameraCorrectedECEF.lengthSq()
  const lightLenSq = input.lightDirection.lengthSq()
  if (
    !Number.isFinite(camLenSq) ||
    camLenSq <= 1e-6 ||
    !Number.isFinite(lightLenSq) ||
    lightLenSq <= 1e-12 ||
    !Number.isFinite(input.bottomRadius) ||
    input.bottomRadius <= 0
  ) {
    return invalid
  }

  _delta.subVectors(input.cameraCorrectedECEF, input.frameOrigin)
  let reanchored = false
  if (needsTangentReanchor(input, _delta)) {
    if (
      !buildLocalTangentFrame(
        input.cameraCorrectedECEF,
        input.east,
        input.north,
        input.up
      )
    ) {
      return invalid
    }
    input.frameOrigin.copy(input.up).multiplyScalar(input.bottomRadius)
    _delta.subVectors(input.cameraCorrectedECEF, input.frameOrigin)
    reanchored = true
  }

  const sunE = input.lightDirection.dot(input.east)
  const sunN = input.lightDirection.dot(input.north)
  const targetE = _delta.dot(input.east) + sunE * SUNWARD_CACHE_SUN_BIAS
  const targetN = _delta.dot(input.north) + sunN * SUNWARD_CACHE_SUN_BIAS
  const snapE = Math.round(targetE / SUNWARD_CACHE_SNAP) * SUNWARD_CACHE_SNAP
  const snapN = Math.round(targetN / SUNWARD_CACHE_SNAP) * SUNWARD_CACHE_SNAP

  _nextAnchor
    .copy(input.frameOrigin)
    .addScaledVector(input.east, snapE)
    .addScaledVector(input.north, snapN)

  const moved =
    reanchored || !input.hasFrame || !_nextAnchor.equals(input.currentAnchor)
  anchorOut.copy(_nextAnchor)

  const scale = SUNWARD_CACHE_RANGE / SUNWARD_CACHE_WIDTH
  return {
    valid: true,
    moved,
    reanchored,
    sunSpanX: sunE * scale,
    sunSpanY: sunN * scale
  }
}

export type SunwardRefreshKind = 'none' | 'incremental' | 'full'

export interface SunwardRefreshPlanInput {
  initialized: boolean
  invalidated: boolean
  anchorMoved: boolean
  boundsChanged: boolean
  domainChanged: boolean
  lightAngleRad: number
  frame: number
  lastFrame: number
  framesSinceRefresh: number
  time: number
  lastTime: number
  lastRefreshTime: number
  cadence?: number
}

export interface SunwardRefreshPlan {
  kind: SunwardRefreshKind
  nextFramesSinceRefresh: number
}

function needsFullSunwardRefresh(
  input: SunwardRefreshPlanInput,
  cadence: number
): boolean {
  const timeDelta = input.time - input.lastRefreshTime
  const frameStep = input.frame - input.lastFrame
  if (
    !input.initialized ||
    input.invalidated ||
    input.anchorMoved ||
    input.boundsChanged ||
    input.domainChanged
  ) {
    return true
  }
  return (
    input.lightAngleRad > SUNWARD_CACHE_LIGHT_ANGLE_RESET_RAD ||
    frameStep < 0 ||
    frameStep > cadence ||
    timeDelta < 0 ||
    timeDelta > SUNWARD_CACHE_MAX_TIME_STEP
  )
}

export function planSunwardRefresh(
  input: SunwardRefreshPlanInput
): SunwardRefreshPlan {
  const cadence = input.cadence ?? SUNWARD_CACHE_CADENCE
  if (needsFullSunwardRefresh(input, cadence)) {
    return { kind: 'full', nextFramesSinceRefresh: 0 }
  }
  let advance = input.frame - input.lastFrame
  if (advance === 0 && input.time !== input.lastTime) {
    advance = 1
  }
  const nextSince = input.framesSinceRefresh + advance
  if (advance > 0 && nextSince >= cadence) {
    return { kind: 'incremental', nextFramesSinceRefresh: 0 }
  }
  return { kind: 'none', nextFramesSinceRefresh: nextSince }
}

export function computeSunwardBlendFraction(
  framesSinceRefresh: number,
  writeB: boolean,
  cadence = SUNWARD_CACHE_CADENCE
): number {
  const w = Math.min(1, Math.max(0, (framesSinceRefresh + 1) / cadence))
  return writeB ? w : 1 - w
}

function smoothstepCPU(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

function boxBorderCPU(u: number, v: number): number {
  return Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v))
}

export function evaluateSunwardSupportCPU(
  u: number,
  v: number,
  w: number,
  sunSpanX: number,
  sunSpanY: number,
  prevSunSpanX: number,
  prevSunSpanY: number,
  valid: boolean
): number {
  if (!valid) return 0
  const borderHere = boxBorderCPU(u, v)
  const borderSun = boxBorderCPU(u + sunSpanX, v + sunSpanY)
  const borderPrev = boxBorderCPU(u + prevSunSpanX, v + prevSunSpanY)
  const horiz = smoothstepCPU(
    SUNWARD_CACHE_EDGE_LO,
    SUNWARD_CACHE_EDGE_HI,
    Math.min(borderHere, Math.min(borderSun, borderPrev))
  )
  const vert = smoothstepCPU(
    0,
    SUNWARD_CACHE_VERTICAL_EDGE_HI,
    Math.min(w, 1 - w)
  )
  return horiz * vert
}

export function decodeSunwardOpticalDepthCPU(
  logA: number,
  logB: number,
  blendFraction: number
): number {
  const depth = logA + (logB - logA) * blendFraction
  return Math.max(0, Math.exp(depth) - 1)
}

export interface SunwardCacheUniforms {
  anchor: UniformNode<'vec3', Vector3>
  axisEast: UniformNode<'vec3', Vector3>
  axisNorth: UniformNode<'vec3', Vector3>
  axisUp: UniformNode<'vec3', Vector3>
  spacing: UniformNode<'vec3', Vector3>
  floor: UniformNode<'float', number>
  lightDirection: UniformNode<'vec3', Vector3>
  sunSpan: UniformNode<'vec2', Vector2>
  prevSunSpan: UniformNode<'vec2', Vector2>
  blendFraction: UniformNode<'float', number>
  valid: UniformNode<'float', number>
}

export function createSunwardCacheUniforms(): SunwardCacheUniforms {
  return {
    anchor: uniform(new Vector3()).setName('sunwardCache_anchor'),
    axisEast: uniform(new Vector3(1, 0, 0)).setName('sunwardCache_axisEast'),
    axisNorth: uniform(new Vector3(0, 1, 0)).setName('sunwardCache_axisNorth'),
    axisUp: uniform(new Vector3(0, 0, 1)).setName('sunwardCache_axisUp'),
    spacing: uniform(
      new Vector3(SUNWARD_CACHE_WIDTH, SUNWARD_CACHE_WIDTH, 1)
    ).setName('sunwardCache_spacing'),
    floor: uniform(0).setName('sunwardCache_floor'),
    lightDirection: uniform(new Vector3(0, 1, 0)).setName(
      'sunwardCache_lightDirection'
    ),
    sunSpan: uniform(new Vector2()).setName('sunwardCache_sunSpan'),
    prevSunSpan: uniform(new Vector2()).setName('sunwardCache_prevSunSpan'),
    blendFraction: uniform(0).setName('sunwardCache_blendFraction'),
    valid: uniform(0).setName('sunwardCache_valid')
  }
}

export const sunwardSampleStruct = /*#__PURE__*/ struct(
  { tau: 'float', support: 'float' },
  'SunwardCacheSample'
)

const boxBorderTSL = /*#__PURE__*/ Fn(
  ([u, v]: [Node<'float'>, Node<'float'>]) =>
    min(min(u, u.oneMinus()), min(v, v.oneMinus()))
)

export type SunwardLightCacheLookupFn = (position: Node<'vec3'>) => StructNode

export function createSunwardLightCacheLookup(
  uniforms: SunwardCacheUniforms,
  lightingNodeA: TextureNode,
  lightingNodeB: TextureNode
): SunwardLightCacheLookupFn {
  return Fn(([position]: [Node<'vec3'>]) => {
    const delta = position.sub(uniforms.anchor)
    const uvw = vec3(
      dot(delta, uniforms.axisEast),
      dot(delta, uniforms.axisNorth),
      dot(delta, uniforms.axisUp).sub(uniforms.floor)
    )
      .div(uniforms.spacing)
      .add(vec3(0.5, 0.5, 0))
      .toVar()
    const borderHere = boxBorderTSL(uvw.x, uvw.y)
    const borderSun = boxBorderTSL(
      uvw.x.add(uniforms.sunSpan.x),
      uvw.y.add(uniforms.sunSpan.y)
    )
    const borderPrev = boxBorderTSL(
      uvw.x.add(uniforms.prevSunSpan.x),
      uvw.y.add(uniforms.prevSunSpan.y)
    )
    const horizBorder = min(borderHere, min(borderSun, borderPrev))
    const vertBorder = min(uvw.z, uvw.z.oneMinus())
    const horizSupport = horizBorder.smoothstep(
      float(SUNWARD_CACHE_EDGE_LO),
      float(SUNWARD_CACHE_EDGE_HI)
    )
    const vertSupport = vertBorder.smoothstep(
      float(0),
      float(SUNWARD_CACHE_VERTICAL_EDGE_HI)
    )
    const support = horizSupport.mul(vertSupport).mul(uniforms.valid)
    const a = lightingNodeA.sample(uvw).level(float(0)).x
    const b = lightingNodeB.sample(uvw).level(float(0)).x
    const depth = mix(a, b, uniforms.blendFraction)
    const tau = exp(depth).sub(1).max(0)
    return sunwardSampleStruct(tau, support)
  })
}

export interface SunwardDensityComputeDeps {
  stableGlobeUv?: boolean
  sampleWeather: SampleWeatherFn
  sampleMedia: (
    weatherDensity: Node<'vec4'>,
    weatherHeightFraction: Node<'vec4'>,
    position: Node<'vec3'>,
    uv: Node<'vec2'>,
    mipLevel: Node<'float'>,
    jitter: Node<'float'>
  ) => Node<'vec4'>
  bottomRadius: Node<'float'>
  minLayerHeights: Node<'vec4'>
  maxLayerHeights: Node<'vec4'>
  scatteringCoefficient: Node<'float'>
  absorptionCoefficient: Node<'float'>
}

export function createSunwardDensityCompute(
  uniforms: SunwardCacheUniforms,
  deps: SunwardDensityComputeDeps,
  densityTex: Storage3DTexture
): ComputeNode {
  const globeUv = globeUvFor(deps.stableGlobeUv)
  const dimensions = vec3(
    SUNWARD_CACHE_GRID,
    SUNWARD_CACHE_GRID,
    SUNWARD_CACHE_DEPTH
  )
  const node = Fn(() => {
    const xyz = vec3(globalId)
      .add(0.5)
      .div(dimensions)
      .sub(vec3(0.5, 0.5, 0))
      .mul(uniforms.spacing)
    const position = uniforms.anchor
      .add(uniforms.axisEast.mul(xyz.x))
      .add(uniforms.axisNorth.mul(xyz.y))
      .add(uniforms.axisUp.mul(xyz.z.add(uniforms.floor)))
      .toVar()
    const height = length(position).sub(deps.bottomRadius)
    const uv = globeUv(position)
    const heightFraction = remapClamp(
      vec4(height),
      deps.minLayerHeights,
      deps.maxLayerHeights
    ).toVar()
    const weatherDensity = sampleWeatherAt(
      deps.sampleWeather,
      uv,
      height,
      float(0),
      heightFraction,
      position
    )
    const mediaDensity = deps.sampleMedia(
      weatherDensity,
      heightFraction,
      position,
      uv,
      float(0),
      float(0.5)
    )
    const { extinction } = computeMediaOutputs(
      mediaDensity,
      deps.scatteringCoefficient,
      deps.absorptionCoefficient
    )
    textureStore(densityTex, globalId, vec4(extinction)).toWriteOnly()
  })().computeKernel([...SUNWARD_CACHE_WORKGROUP])
  node.dispatchSize = [...SUNWARD_CACHE_DISPATCH]
  return node
}

export function createSunwardIntegralCompute(
  uniforms: SunwardCacheUniforms,
  extinctionNode: TextureNode,
  targetTex: Storage3DTexture
): ComputeNode {
  const dimensions = vec3(
    SUNWARD_CACHE_GRID,
    SUNWARD_CACHE_GRID,
    SUNWARD_CACHE_DEPTH
  )
  const node = Fn(() => {
    const uv = vec3(globalId).add(0.5).div(dimensions)
    const step = vec3(
      dot(uniforms.lightDirection, uniforms.axisEast),
      dot(uniforms.lightDirection, uniforms.axisNorth),
      dot(uniforms.lightDirection, uniforms.axisUp)
    )
      .div(uniforms.spacing)
      .mul(SUNWARD_CACHE_STEP_METRES)
    const tau = float(0).toVar()
    Loop(SUNWARD_CACHE_STEPS, ({ i }) => {
      const q = uv.add(step.mul(float(i).add(0.5))).toVar()
      const inBounds = q
        .greaterThanEqual(vec3(0))
        .all()
        .and(q.lessThanEqual(vec3(1)).all())
      const s = extinctionNode.sample(q).level(float(0)).x
      tau.addAssign(inBounds.select(s.mul(SUNWARD_CACHE_STEP_METRES), float(0)))
    })
    textureStore(targetTex, globalId, vec4(log(tau.add(1)))).toWriteOnly()
  })().computeKernel([...SUNWARD_CACHE_WORKGROUP])
  node.dispatchSize = [...SUNWARD_CACHE_DISPATCH]
  return node
}

function createVolume(spec: SunwardCacheFormatSpec): Storage3DTexture {
  const volume = new Storage3DTexture(
    SUNWARD_CACHE_GRID,
    SUNWARD_CACHE_GRID,
    SUNWARD_CACHE_DEPTH
  )
  volume.format = spec.format
  volume.type = spec.type
  volume.minFilter = LinearFilter
  volume.magFilter = LinearFilter
  volume.wrapS = ClampToEdgeWrapping
  volume.wrapT = ClampToEdgeWrapping
  volume.wrapR = ClampToEdgeWrapping
  volume.generateMipmaps = false
  return volume
}

function createVolumeSampler(volume: Storage3DTexture): TextureNode {
  const node = texture3D(volume)
  node.updateMatrix = false
  return node
}

// Fixed-size numeric snapshot of non-time-varying density inputs so runtime
// slider, layer, or domain edits trigger a clean full refresh without heap
// allocations per frame
const DOMAIN_SCALAR_COUNT = 100

function packDomainScalars(ctx: CloudsContext, out: Float64Array): void {
  let idx = 0
  out[idx++] = ctx.bottomRadius
  out[idx++] = ctx.coverage
  out[idx++] = ctx.scatteringCoefficient
  out[idx++] = ctx.absorptionCoefficient
  out[idx++] = ctx.turbulenceDisplacement
  out[idx++] = ctx.localWeatherRepeat.x
  out[idx++] = ctx.localWeatherRepeat.y
  out[idx++] = ctx.shapeRepeat.x
  out[idx++] = ctx.shapeRepeat.y
  out[idx++] = ctx.shapeRepeat.z
  out[idx++] = ctx.shapeDetailRepeat.x
  out[idx++] = ctx.shapeDetailRepeat.y
  out[idx++] = ctx.shapeDetailRepeat.z
  out[idx++] = ctx.turbulenceRepeat.x
  out[idx++] = ctx.turbulenceRepeat.y
  out[idx++] = ctx.localWeatherOffset.x
  out[idx++] = ctx.localWeatherOffset.y
  out[idx++] = ctx.shapeOffset.x
  out[idx++] = ctx.shapeOffset.y
  out[idx++] = ctx.shapeOffset.z
  out[idx++] = ctx.shapeDetailOffset.x
  out[idx++] = ctx.shapeDetailOffset.y
  out[idx++] = ctx.shapeDetailOffset.z

  const m = ctx.worldToECEFMatrix.elements
  for (let i = 0; i < 16; i++) out[idx++] = m[i]!

  for (let i = 0; i < 4; i++) {
    const layer = ctx.cloudLayers[i]
    if (layer == null) {
      idx += 12
      continue
    }
    out[idx++] = layer.altitude
    out[idx++] = layer.height
    out[idx++] = layer.densityScale
    out[idx++] = layer.shapeAmount
    out[idx++] = layer.shapeDetailAmount
    out[idx++] = layer.weatherExponent
    out[idx++] = layer.shapeAlteringBias
    out[idx++] = layer.coverageFilterWidth
    out[idx++] = layer.densityProfile.expTerm
    out[idx++] = layer.densityProfile.exponent
    out[idx++] = layer.densityProfile.linearTerm
    out[idx++] = layer.densityProfile.constantTerm
  }

  const cp = ctx.convectiveProfile
  out[idx++] = cp.anvilCenter
  out[idx++] = cp.anvilWidth
  out[idx++] = cp.anvilStrength
  out[idx++] = cp.cellsPerWeatherTile
  out[idx++] = cp.cellThreshold
  out[idx++] = cp.cellSoftness
  out[idx++] = cp.cellDensity

  const ew = ctx.evolvingWeather
  out[idx++] = ew.windSpeed
  out[idx++] = ew.windPatternSize
  out[idx++] = ew.cellLifetime
  out[idx++] = ew.lifeStrength
  out[idx++] = ctx.correctAltitude ? 1 : 0
  out[idx++] = ctx.globalWeather.texture != null ? 1 : 0
  if (idx !== DOMAIN_SCALAR_COUNT) {
    throw new Error(
      `sunwardLightCache packed ${idx} scalars, expected ${DOMAIN_SCALAR_COUNT}`
    )
  }
}

function collectDensityTextures(
  ctx: CloudsContext,
  out: (Texture | null)[]
): void {
  out[0] = ctx.resolvedLocalWeatherTexture
  out[1] = ctx.resolvedShapeTexture
  out[2] = ctx.resolvedShapeDetailTexture
  out[3] = ctx.resolvedTurbulenceTexture
  out[4] = ctx.cloudTypes.map
  out[5] = ctx.globalWeather.texture
}

const DOMAIN_TEXTURE_COUNT = 6
const _camScratch = new Vector3()
const _lightScratch = new Vector3()
const _anchorScratch = new Vector3()

export class SunwardLightCache {
  readonly uniforms = createSunwardCacheUniforms()

  private _formatSpec: SunwardCacheFormatSpec | null = null
  private _densityTex: Storage3DTexture | null = null
  private _lightingTexA: Storage3DTexture | null = null
  private _lightingTexB: Storage3DTexture | null = null
  private _extinctionNode: TextureNode | null = null
  private _lightingNodeA: TextureNode | null = null
  private _lightingNodeB: TextureNode | null = null
  private _fieldCompute: ComputeNode | null = null
  private _integralACompute: ComputeNode | null = null
  private _integralBCompute: ComputeNode | null = null
  private _lookup: SunwardLightCacheLookupFn | null = null

  private _initialized = false
  private _invalidated = true
  private _hasFrame = false
  private _writeB = false
  private _framesSinceRefresh = 0
  private _lastFrame = -1
  private _lastTime = 0
  private _lastRefreshTime = 0
  private _lastFloor = NaN
  private _lastCeiling = NaN
  private _lastBottomRadius = NaN
  private _refreshCount = 0
  private _fullRefreshCount = 0
  private _recenterCount = 0

  private readonly _frameOrigin = new Vector3()
  private readonly _east = new Vector3(1, 0, 0)
  private readonly _north = new Vector3(0, 1, 0)
  private readonly _up = new Vector3(0, 0, 1)
  private readonly _lastRefreshLight = new Vector3(0, 1, 0)
  private readonly _prevScalars = new Float64Array(DOMAIN_SCALAR_COUNT)
  private readonly _currScalars = new Float64Array(DOMAIN_SCALAR_COUNT)
  private readonly _prevTextures: (Texture | null)[] = Array.from(
    { length: DOMAIN_TEXTURE_COUNT },
    () => null
  )
  private readonly _currTextures: (Texture | null)[] = Array.from(
    { length: DOMAIN_TEXTURE_COUNT },
    () => null
  )
  private readonly _prevTextureVersions: number[] = Array.from(
    { length: DOMAIN_TEXTURE_COUNT },
    () => -1
  )
  private _hasDomainSnapshot = false

  get formatSpec(): SunwardCacheFormatSpec | null {
    return this._formatSpec
  }

  get lookup(): SunwardLightCacheLookupFn | null {
    return this._lookup
  }

  get refreshCount(): number {
    return this._refreshCount
  }

  get fullRefreshCount(): number {
    return this._fullRefreshCount
  }

  get recenterCount(): number {
    return this._recenterCount
  }

  get isValid(): boolean {
    return this.uniforms.valid.value > 0.5
  }

  get computeNodes(): {
    field: ComputeNode | null
    integralA: ComputeNode | null
    integralB: ComputeNode | null
  } {
    return {
      field: this._fieldCompute,
      integralA: this._integralACompute,
      integralB: this._integralBCompute
    }
  }

  private ensureTextures(spec: SunwardCacheFormatSpec): void {
    if (
      this._formatSpec?.name === spec.name &&
      this._densityTex != null &&
      this._lightingTexA != null &&
      this._lightingTexB != null
    ) {
      return
    }
    this.disposeTextures()
    this._formatSpec = spec
    this._densityTex = createVolume(spec)
    this._lightingTexA = createVolume(spec)
    this._lightingTexB = createVolume(spec)
    if (this._extinctionNode == null) {
      this._extinctionNode = createVolumeSampler(this._densityTex)
    } else {
      this._extinctionNode.value = this._densityTex
    }
    if (this._lightingNodeA == null) {
      this._lightingNodeA = createVolumeSampler(this._lightingTexA)
    } else {
      this._lightingNodeA.value = this._lightingTexA
    }
    if (this._lightingNodeB == null) {
      this._lightingNodeB = createVolumeSampler(this._lightingTexB)
    } else {
      this._lightingNodeB.value = this._lightingTexB
    }
  }

  buildGraph(
    deps: SunwardDensityComputeDeps,
    supportsR16FloatStorage: boolean
  ): SunwardLightCacheLookupFn {
    const spec = selectSunwardCacheFormat(supportsR16FloatStorage)
    this.ensureTextures(spec)
    this.disposeComputeNodes()

    this._fieldCompute = createSunwardDensityCompute(
      this.uniforms,
      deps,
      this._densityTex!
    )
    this._integralACompute = createSunwardIntegralCompute(
      this.uniforms,
      this._extinctionNode!,
      this._lightingTexA!
    )
    this._integralBCompute = createSunwardIntegralCompute(
      this.uniforms,
      this._extinctionNode!,
      this._lightingTexB!
    )
    this._lookup = createSunwardLightCacheLookup(
      this.uniforms,
      this._lightingNodeA!,
      this._lightingNodeB!
    )
    this.reset()
    return this._lookup
  }

  invalidate(): void {
    this._invalidated = true
    this.uniforms.valid.value = 0
  }

  reset(): void {
    this._initialized = false
    this._invalidated = true
    this._hasFrame = false
    this._writeB = false
    this._framesSinceRefresh = 0
    this._lastFrame = -1
    this._lastTime = 0
    this._lastRefreshTime = 0
    this._lastFloor = NaN
    this._lastCeiling = NaN
    this._lastBottomRadius = NaN
    this._hasDomainSnapshot = false
    this.uniforms.valid.value = 0
    this.uniforms.blendFraction.value = 0
  }

  private domainChanged(ctx: CloudsContext): boolean {
    packDomainScalars(ctx, this._currScalars)
    collectDensityTextures(ctx, this._currTextures)
    if (!this._hasDomainSnapshot) return true
    for (let i = 0; i < DOMAIN_SCALAR_COUNT; i++) {
      if (this._currScalars[i] !== this._prevScalars[i]) return true
    }
    for (let i = 0; i < DOMAIN_TEXTURE_COUNT; i++) {
      const tex = this._currTextures[i]!
      if (tex !== this._prevTextures[i]) return true
      const ver = tex != null ? tex.version : -1
      if (ver !== this._prevTextureVersions[i]) return true
    }
    return false
  }

  private saveDomainSnapshot(): void {
    this._prevScalars.set(this._currScalars)
    for (let i = 0; i < DOMAIN_TEXTURE_COUNT; i++) {
      const tex = this._currTextures[i] ?? null
      this._prevTextures[i] = tex
      this._prevTextureVersions[i] = tex != null ? tex.version : -1
    }
    this._hasDomainSnapshot = true
  }

  private markInvalid(): void {
    this.uniforms.valid.value = 0
    this._invalidated = true
  }

  private dispatchFullRefresh(
    renderer: Renderer,
    sunSpanX: number,
    sunSpanY: number,
    time: number
  ): void {
    this.uniforms.prevSunSpan.value.set(sunSpanX, sunSpanY)
    this.uniforms.sunSpan.value.set(sunSpanX, sunSpanY)
    this._writeB = false
    void renderer.compute(this._fieldCompute!)
    void renderer.compute(this._integralACompute!)
    void renderer.compute(this._integralBCompute!)
    this._initialized = true
    this._invalidated = false
    this._lastRefreshTime = time
    this._lastRefreshLight.copy(this.uniforms.lightDirection.value)
    this._refreshCount++
    this._fullRefreshCount++
    this.uniforms.blendFraction.value = computeSunwardBlendFraction(0, false)
    this.uniforms.valid.value = 1
  }

  private dispatchIncrementalRefresh(
    renderer: Renderer,
    sunSpanX: number,
    sunSpanY: number,
    time: number
  ): void {
    this.uniforms.prevSunSpan.value.copy(this.uniforms.sunSpan.value)
    this.uniforms.sunSpan.value.set(sunSpanX, sunSpanY)
    this._writeB = !this._writeB
    void renderer.compute(this._fieldCompute!)
    void renderer.compute(
      this._writeB ? this._integralBCompute! : this._integralACompute!
    )
    this._lastRefreshTime = time
    this._lastRefreshLight.copy(this.uniforms.lightDirection.value)
    this._refreshCount++
    this.uniforms.blendFraction.value = computeSunwardBlendFraction(
      0,
      this._writeB
    )
    this.uniforms.valid.value = 1
  }

  private hasComputeNodes(): boolean {
    return (
      this._fieldCompute != null &&
      this._integralACompute != null &&
      this._integralBCompute != null
    )
  }

  private resolveActiveLight(ctx: CloudsContext, out: Vector3): boolean {
    const active =
      ctx.lightDirection.lengthSq() > 0 ? ctx.lightDirection : ctx.sunDirection
    if (active.lengthSq() <= 1e-12) return false
    out.copy(active).normalize()
    return true
  }

  private executePlan(
    renderer: Renderer,
    ctx: CloudsContext,
    bounds: SunwardVerticalBounds,
    anchorResult: SunwardAnchorResult,
    plan: SunwardRefreshPlan
  ): void {
    if (plan.kind === 'full') {
      this._lastBottomRadius = ctx.bottomRadius
      this.applyGeometryUniforms(bounds, _anchorScratch, _lightScratch)
      if (anchorResult.moved) this._recenterCount++
      this.dispatchFullRefresh(
        renderer,
        anchorResult.sunSpanX,
        anchorResult.sunSpanY,
        ctx.time
      )
      this.saveDomainSnapshot()
      return
    }
    if (plan.kind === 'incremental') {
      this.uniforms.lightDirection.value.copy(_lightScratch)
      this.dispatchIncrementalRefresh(
        renderer,
        anchorResult.sunSpanX,
        anchorResult.sunSpanY,
        ctx.time
      )
      return
    }
    this.uniforms.blendFraction.value = computeSunwardBlendFraction(
      plan.nextFramesSinceRefresh,
      this._writeB
    )
  }

  update(
    renderer: Renderer,
    ctx: CloudsContext,
    camera: Camera
  ): SunwardRefreshKind {
    if (!this.hasComputeNodes()) {
      this.markInvalid()
      return 'none'
    }
    const bounds = activeLayerBounds(ctx)
    if (bounds == null || !this.resolveActiveLight(ctx, _lightScratch)) {
      this.markInvalid()
      return 'none'
    }

    camera
      .getWorldPosition(_camScratch)
      .applyMatrix4(ctx.worldToECEFMatrix)
      .add(ctx.altitudeCorrection)

    const domainDirty = this.domainChanged(ctx)
    const anchorResult = updateSunwardAnchor(
      {
        cameraCorrectedECEF: _camScratch,
        lightDirection: _lightScratch,
        bottomRadius: ctx.bottomRadius,
        hasFrame: this._hasFrame,
        forceReanchor:
          !this._hasFrame || ctx.bottomRadius !== this._lastBottomRadius,
        frameOrigin: this._frameOrigin,
        east: this._east,
        north: this._north,
        up: this._up,
        currentAnchor: this.uniforms.anchor.value
      },
      _anchorScratch
    )
    if (!anchorResult.valid) {
      this.markInvalid()
      return 'none'
    }

    const boundsChanged =
      Math.abs(bounds.floor - this._lastFloor) > 1e-3 ||
      Math.abs(bounds.ceiling - this._lastCeiling) > 1e-3
    const lightAngle = this._initialized
      ? _lightScratch.angleTo(this._lastRefreshLight)
      : 0

    const plan = planSunwardRefresh({
      initialized: this._initialized,
      invalidated: this._invalidated,
      anchorMoved: anchorResult.moved,
      boundsChanged,
      domainChanged: domainDirty,
      lightAngleRad: lightAngle,
      frame: ctx.frame,
      lastFrame: this._lastFrame,
      framesSinceRefresh: this._framesSinceRefresh,
      time: ctx.time,
      lastTime: this._lastTime,
      lastRefreshTime: this._lastRefreshTime
    })

    this.executePlan(renderer, ctx, bounds, anchorResult, plan)
    this._framesSinceRefresh = plan.nextFramesSinceRefresh
    this._lastFrame = ctx.frame
    this._lastTime = ctx.time
    return plan.kind
  }

  private applyGeometryUniforms(
    bounds: SunwardVerticalBounds,
    anchor: Vector3,
    lightDir: Vector3
  ): void {
    this._hasFrame = true
    this._lastFloor = bounds.floor
    this._lastCeiling = bounds.ceiling
    this.uniforms.anchor.value.copy(anchor)
    this.uniforms.axisEast.value.copy(this._east)
    this.uniforms.axisNorth.value.copy(this._north)
    this.uniforms.axisUp.value.copy(this._up)
    this.uniforms.floor.value = bounds.floor
    this.uniforms.spacing.value.set(
      SUNWARD_CACHE_WIDTH,
      SUNWARD_CACHE_WIDTH,
      bounds.ceiling - bounds.floor
    )
    this.uniforms.lightDirection.value.copy(lightDir)
  }

  private disposeComputeNodes(): void {
    this._fieldCompute?.dispose()
    this._integralACompute?.dispose()
    this._integralBCompute?.dispose()
    this._fieldCompute = null
    this._integralACompute = null
    this._integralBCompute = null
  }

  private disposeTextures(): void {
    this._densityTex?.dispose()
    this._lightingTexA?.dispose()
    this._lightingTexB?.dispose()
    this._densityTex = null
    this._lightingTexA = null
    this._lightingTexB = null
    this._formatSpec = null
  }

  clear(): void {
    this.disposeComputeNodes()
    this.disposeTextures()
    this._lookup = null
    this.reset()
  }

  dispose(): void {
    this.clear()
  }
}
