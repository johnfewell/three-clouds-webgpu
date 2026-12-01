// Ported from @takram/three-clouds (MIT, Copyright (c) 2024 Shota Matsuda)
// https://github.com/takram-design-engineering/three-geospatial
// Port-only and opt-in. A world map of cloudiness that replaces the single
// coverage value region by region, read by longitude and latitude
// Cite the modulated parameter: clouds.glsl:63-103

import {
  DataTexture,
  LinearFilter,
  RedFormat,
  RepeatWrapping,
  Vector2
} from 'three'
import { float, mix, texture as tslTexture, uniform } from 'three/tsl'
import type { Node, Texture, TextureNode } from 'three/webgpu'

import { cpuGetSphericalUv, getSphericalUv } from '../density/globeUv'

// The coverage a march step uses, given the uniform one and its position
export type GlobalCoverage = (
  coverage: Node<'float'>,
  position: Node<'vec3'>
) => Node<'float'>

// Picked by the operator on two blind pages (2026-11-16): the map in every
// view from 400 km up, the uniform sky in every view at 10 km and below
export const DEFAULT_FADE_START_HEIGHT = 15_000
export const DEFAULT_FADE_END_HEIGHT = 150_000

// 0 at or below start, 1 at or above end, smoothstep on log height between, so
// the change is spread evenly over a descent that slows as it nears the ground
export function cpuGlobalWeatherFade(
  height: number,
  start: number,
  end: number
): number {
  if (!(end > start) || height >= end) return height >= start ? 1 : 0
  if (height <= start) return 0
  const lo = Math.log(Math.max(start, 1))
  const t = (Math.log(height) - lo) / (Math.log(end) - lo)
  return t * t * (3 - 2 * t)
}

function createPlaceholder(): DataTexture {
  const map = new DataTexture(new Uint8Array([0]), 1, 1, RedFormat)
  map.minFilter = LinearFilter
  map.magFilter = LinearFilter
  map.needsUpdate = true
  return map
}

/*
 * One world map in longitude/latitude layout, red channel 0 (clear) to 1
 * (overcast). No map behaves as off, so the flag alone changes no pixel
 */
export class GlobalWeather {
  private readonly _placeholder = createPlaceholder()
  private _texture: Texture | null = null
  private _influence = 1
  private readonly _textureNode: TextureNode
  private readonly _influenceNode = uniform(0).setName('globalWeatherInfluence')
  // x: coverage at map 0, y: the span up to coverage at map 1
  private readonly _rangeNode = uniform(new Vector2(0, 1)).setName(
    'globalWeatherRange'
  )
  private _minCoverage = 0
  private _maxCoverage = 1
  private _fadeStartHeight = DEFAULT_FADE_START_HEIGHT
  private _fadeEndHeight = DEFAULT_FADE_END_HEIGHT
  private _cameraHeight = Infinity

  constructor() {
    this._textureNode = tslTexture(this._placeholder).setName('globalWeather')
  }

  /* The world map, or null when none is set */
  get texture(): Texture | null {
    return this._texture
  }

  /*
   * Set or clear the world map. Only the texture node's value moves, so an
   * already-built graph follows without a rebuild. The map's horizontal wrap
   * is set to repeat, so the date line filters like any other column
   */
  setTexture(texture: Texture | null): this {
    if (texture != null && texture.wrapS !== RepeatWrapping) {
      texture.wrapS = RepeatWrapping
      texture.needsUpdate = true
    }
    this._texture = texture
    this._textureNode.value = texture ?? this._placeholder
    this.syncInfluence()
    return this
  }

  /*
   * How far the map overrides `coverage`. 0 keeps `coverage` everywhere, 1
   * lets the map decide. Domain [0, 1], a per-frame uniform
   */
  get influence(): number {
    return this._influence
  }

  set influence(value: number) {
    this._influence = value
    this.syncInfluence()
  }

  /*
   * The `coverage` a map value of 0 stands for. Raise it so even the clearest
   * regions keep some cloud. A per-frame uniform
   */
  get minCoverage(): number {
    return this._minCoverage
  }

  set minCoverage(value: number) {
    this._minCoverage = value
    this._rangeNode.value.set(value, this._maxCoverage - value)
  }

  /*
   * The `coverage` a map value of 1 stands for. Lower it so the cloudiest
   * regions stay broken cloud instead of a solid deck. A per-frame uniform
   */
  get maxCoverage(): number {
    return this._maxCoverage
  }

  set maxCoverage(value: number) {
    this._maxCoverage = value
    this._rangeNode.value.set(this._minCoverage, value - this._minCoverage)
  }

  /*
   * The map has no effect below fadeStartHeight and full influence from
   * fadeEndHeight up, both camera heights in metres. Both 0 disables the fade
   */
  get fadeStartHeight(): number {
    return this._fadeStartHeight
  }

  set fadeStartHeight(value: number) {
    this._fadeStartHeight = value
    this.syncInfluence()
  }

  get fadeEndHeight(): number {
    return this._fadeEndHeight
  }

  set fadeEndHeight(value: number) {
    this._fadeEndHeight = value
    this.syncInfluence()
  }

  /* The influence in effect this frame, after the height fade */
  get effectiveInfluence(): number {
    return this._influenceNode.value
  }

  /* Called by the context each frame with the camera's height in metres */
  updateCameraHeight(height: number): void {
    this._cameraHeight = height
    this.syncInfluence()
  }

  private syncInfluence(): void {
    this._influenceNode.value =
      this._texture == null
        ? 0
        : this._influence *
          cpuGlobalWeatherFade(
            this._cameraHeight,
            this._fadeStartHeight,
            this._fadeEndHeight
          )
  }

  /*
   * The graph-side reader. Explicit mip level: it is sampled inside the march
   * loop, where an implicit-LOD read is undefined in WGSL
   */
  get coverage(): GlobalCoverage {
    const map = this._textureNode
    const influence = this._influenceNode
    const range = this._rangeNode
    return (coverage, position) =>
      mix(
        coverage,
        map
          .sample(getSphericalUv(position))
          .level(float(0))
          .r.mul(range.y)
          .add(range.x),
        influence
      )
  }

  dispose(): void {
    this._placeholder.dispose()
  }
}

// CPU twin of the coordinate and the blend, for one map value
export function cpuGlobalCoverage(
  coverage: number,
  mapValue: number,
  influence: number,
  minCoverage = 0,
  maxCoverage = 1
): number {
  const mapped = minCoverage + mapValue * (maxCoverage - minCoverage)
  return coverage + (mapped - coverage) * influence
}

// Map texel a position reads, row 0 at the north pole as the image is stored
export function cpuGlobalWeatherTexel(
  position: [number, number, number],
  width: number,
  height: number
): [number, number] {
  const [u, v] = cpuGetSphericalUv(...position)
  return [
    Math.min(width - 1, Math.floor(u * width)),
    Math.min(height - 1, Math.floor((1 - v) * height))
  ]
}
