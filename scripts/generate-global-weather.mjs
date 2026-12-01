// Offline generator for the example world cloudiness map
// `node scripts/generate-global-weather.mjs [out.png]` writes a grey PNG in
// longitude/latitude layout: 0 is clear sky, 255 is overcast

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

export const WIDTH = 2048
export const HEIGHT = 1024
export const SEED = 0x57ea2026
export const DEFAULT_OUTPUT_PATH =
  'examples/storybook/public/maps/global_weather.png'

const DEG = Math.PI / 180

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const smoothstep = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

// Gradient noise in 3D, sampled on the unit sphere so the map has no seam at
// the date line and no pinching at the poles
function createNoise(random) {
  const perm = new Uint8Array(512)
  const base = Uint8Array.from({ length: 256 }, (_, i) => i)
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const swap = base[i]
    base[i] = base[j]
    base[j] = swap
  }
  for (let i = 0; i < 512; i++) perm[i] = base[i & 255]

  const fade = t => t * t * t * (t * (t * 6 - 15) + 10)
  const lerp = (a, b, t) => a + (b - a) * t
  // Ken Perlin's 12 edge gradients, picked by the low 4 hash bits
  const grad = (hash, x, y, z) => {
    const h = hash & 15
    const u = h < 8 ? x : y
    const v = h < 4 ? y : h === 12 || h === 14 ? x : z
    return ((h & 1) === 0 ? u : -u) + ((h & 2) === 0 ? v : -v)
  }

  // https://mrl.cs.nyu.edu/~perlin/noise/
  return (x, y, z) => {
    const xf = Math.floor(x)
    const yf = Math.floor(y)
    const zf = Math.floor(z)
    const X = xf & 255
    const Y = yf & 255
    const Z = zf & 255
    x -= xf
    y -= yf
    z -= zf
    const u = fade(x)
    const v = fade(y)
    const w = fade(z)
    const A = perm[X] + Y
    const AA = perm[A] + Z
    const AB = perm[A + 1] + Z
    const B = perm[X + 1] + Y
    const BA = perm[B] + Z
    const BB = perm[B + 1] + Z
    return lerp(
      lerp(
        lerp(grad(perm[AA], x, y, z), grad(perm[BA], x - 1, y, z), u),
        lerp(grad(perm[AB], x, y - 1, z), grad(perm[BB], x - 1, y - 1, z), u),
        v
      ),
      lerp(
        lerp(
          grad(perm[AA + 1], x, y, z - 1),
          grad(perm[BA + 1], x - 1, y, z - 1),
          u
        ),
        lerp(
          grad(perm[AB + 1], x, y - 1, z - 1),
          grad(perm[BB + 1], x - 1, y - 1, z - 1),
          u
        ),
        v
      ),
      w
    )
  }
}

// Sum of octaves, about -1..1
function fbm(noise, x, y, z, octaves) {
  let sum = 0
  let amplitude = 0.5
  let total = 0
  for (let i = 0; i < octaves; i++) {
    sum += amplitude * noise(x, y, z)
    total += amplitude
    x = x * 2.03 + 17.1
    y = y * 2.03 - 9.7
    z = z * 2.03 + 4.3
    amplitude *= 0.5
  }
  return sum / total
}

// Mean cloudiness by latitude: a wet band just north of the equator, dry
// belts near 25 degrees, storm tracks near 50 to 60, the south cloudiest
// https://earthobservatory.nasa.gov/images/85843/cloudy-earth
const BANDS = [
  { latitude: 6, width: 6, amount: 0.2 },
  { latitude: 24, width: 12, amount: -0.16 },
  { latitude: -22, width: 12, amount: -0.16 },
  { latitude: 54, width: 16, amount: 0.14 },
  { latitude: -57, width: 16, amount: 0.22 }
]

export function zonalCloudiness(latitudeDegrees) {
  let value = 0.5
  for (const { latitude, width, amount } of BANDS) {
    const d = (latitudeDegrees - latitude) / width
    value += amount * Math.exp(-d * d)
  }
  return value
}

// Storm systems. Each is a comma of cloud that winds into its centre,
// anticlockwise in the north and clockwise in the south
function createCyclones(random, count) {
  const cyclones = []
  for (let i = 0; i < count; i++) {
    const south = i % 2 === 1
    const latitude = (south ? -1 : 1) * (34 + random() * 30) * DEG
    const longitude = (random() * 2 - 1) * Math.PI
    const cosLat = Math.cos(latitude)
    const centre = [
      cosLat * Math.cos(longitude),
      cosLat * Math.sin(longitude),
      Math.sin(latitude)
    ]
    const east = [-Math.sin(longitude), Math.cos(longitude), 0]
    const north = [
      centre[1] * east[2] - centre[2] * east[1],
      centre[2] * east[0] - centre[0] * east[2],
      centre[0] * east[1] - centre[1] * east[0]
    ]
    cyclones.push({
      centre,
      east,
      north,
      radius: (14 + random() * 12) * DEG,
      spin: south ? -1 : 1,
      phase: random() * Math.PI * 2,
      strength: 0.22 + random() * 0.2
    })
  }
  return cyclones
}

const dot = (a, x, y, z) => a[0] * x + a[1] * y + a[2] * z

function cycloneAmount(cyclone, x, y, z) {
  const cosAngle = dot(cyclone.centre, x, y, z)
  if (cosAngle < Math.cos(cyclone.radius)) return 0
  const d = Math.acos(Math.min(1, cosAngle)) / cyclone.radius
  const angle = Math.atan2(
    dot(cyclone.north, x, y, z),
    dot(cyclone.east, x, y, z)
  )
  // A logarithmic spiral arm, and the clear slot wound in beside it
  const arm =
    0.5 +
    0.5 *
      Math.cos(cyclone.spin * angle + 2.2 * Math.log(d + 0.1) + cyclone.phase)
  const band = smoothstep(0.15, 1, arm)
  const envelope = smoothstep(1, 0.35, d)
  const core = Math.exp(-(d * d) / 0.012)
  return cyclone.strength * (envelope * (1.7 * band - 0.6) + 0.4 * core)
}

function createField(seed) {
  const random = mulberry32(seed)
  const noise = createNoise(random)
  const cyclones = createCyclones(random, 12)

  return (x, y, z) => {
    // Bend the sample position so fronts and bands curl instead of following
    // the noise lattice
    const wx = fbm(noise, x * 2.1 + 3.1, y * 2.1, z * 2.1, 3)
    const wy = fbm(noise, x * 2.1, y * 2.1 + 7.7, z * 2.1, 3)
    const wz = fbm(noise, x * 2.1, y * 2.1, z * 2.1 - 5.3, 3)
    const px = x + 0.22 * wx
    const py = y + 0.22 * wy
    const pz = z + 0.22 * wz
    const inverse = 1 / Math.hypot(px, py, pz)
    const qx = px * inverse
    const qy = py * inverse
    const qz = pz * inverse

    // Continental scale systems, then regional break-up
    const large = fbm(noise, qx * 2.6, qy * 2.6, qz * 2.6, 4)
    const medium = fbm(noise, qx * 9 + 31, qy * 9, qz * 9, 5)
    // Thin streaks, the look of fronts and cloud streets from far away
    const streak = 1 - Math.abs(fbm(noise, qx * 6 - 13, qy * 6, qz * 6, 4)) * 4
    // The belts wander north and south instead of running along a parallel
    const latitude = Math.asin(Math.max(-1, Math.min(1, qz))) / DEG + 22 * large
    let value =
      zonalCloudiness(latitude) +
      0.5 * large +
      0.42 * medium +
      0.07 * Math.max(0, streak)
    for (const cyclone of cyclones) value += cycloneAmount(cyclone, qx, qy, qz)
    // Lean toward clear or overcast, since real cover is rarely half
    return smoothstep(0.12, 0.98, value)
  }
}

/**
 * The map as bytes, row 0 at the north pole, column 0 at longitude -180
 */
export function generateGlobalWeather({
  width = WIDTH,
  height = HEIGHT,
  seed = SEED
} = {}) {
  const field = createField(seed)
  const data = new Uint8Array(width * height)
  for (let row = 0; row < height; row++) {
    const latitude = (0.5 - (row + 0.5) / height) * Math.PI
    const cosLat = Math.cos(latitude)
    const z = Math.sin(latitude)
    for (let column = 0; column < width; column++) {
      const longitude = ((column + 0.5) / width) * 2 * Math.PI - Math.PI
      const value = field(
        cosLat * Math.cos(longitude),
        cosLat * Math.sin(longitude),
        z
      )
      data[row * width + column] = Math.round(value * 255)
    }
  }
  return data
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(bytes) {
  let c = 0xffffffff
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, body) {
  const out = Buffer.alloc(12 + body.length)
  out.writeUInt32BE(body.length, 0)
  out.write(type, 4, 'latin1')
  body.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
  return out
}

/**
 * Encode 8-bit grey bytes as a PNG
 * https://www.w3.org/TR/png-3/#11IHDR
 */
export function encodeGreyPng(data, width, height) {
  if (data.length !== width * height || data.length === 0) {
    throw new Error(`expected ${width * height} bytes, got ${data.length}`)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  // 8 bits, colour type 0 (grey), default compression, filter and interlace
  header.set([8, 0, 0, 0, 0], 8)
  // Each row starts with filter byte 0 (none)
  const rows = Buffer.alloc((width + 1) * height)
  for (let row = 0; row < height; row++) {
    rows.set(
      data.subarray(row * width, (row + 1) * width),
      row * (width + 1) + 1
    )
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const output = process.argv[2] ?? join(root, DEFAULT_OUTPUT_PATH)
  const data = generateGlobalWeather()
  const png = encodeGreyPng(data, WIDTH, HEIGHT)
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(output, png)
  let sum = 0
  for (const byte of data) sum += byte
  console.log(
    `${output}: ${WIDTH}x${HEIGHT}, ${png.length} bytes, mean cloudiness ${(sum / data.length / 255).toFixed(3)}`
  )
}
