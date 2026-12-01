// Exercise the installed library through the frame-locked demo on a hardware GPU
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const { chromium } = createRequire(
  new URL('../../parity/package.json', import.meta.url)
)('@playwright/test')
const [base, destination] = process.argv.slice(2)
if (!base || !destination)
  throw new Error('Pass the demo URL and an output directory')
const out = resolve(destination)
await mkdir(out, { recursive: true })
const installed = await realpath(
  new URL(
    '../node_modules/three-clouds-webgpu/build/shared.js',
    import.meta.url
  )
)
const sha = data => createHash('sha256').update(data).digest('hex')
const builtBytes = await readFile(installed)
const built = sha(builtBytes)

function watchDevice(coreOnly) {
  const receipt = { volumes: [], errors: [], adapter: null }
  window.cacheSmoke = receipt
  const request = GPUAdapter.prototype.requestDevice
  GPUAdapter.prototype.requestDevice = async function (settings = {}) {
    const requiredFeatures = Array.from(settings.requiredFeatures ?? []).filter(
      feature => !coreOnly || !feature.startsWith('texture-formats-tier')
    )
    const device = await request.call(this, { ...settings, requiredFeatures })
    receipt.adapter = {
      vendor: this.info.vendor,
      architecture: this.info.architecture,
      fallback: this.info.isFallbackAdapter,
      tier1: device.features.has('texture-formats-tier1')
    }
    device.addEventListener('uncapturederror', event =>
      receipt.errors.push(event.error.message)
    )
    return device
  }
  const create = GPUDevice.prototype.createTexture
  GPUDevice.prototype.createTexture = function (desc) {
    const tex = create.call(this, desc)
    if (
      tex.dimension === '3d' &&
      tex.width === 128 &&
      tex.height === 128 &&
      tex.depthOrArrayLayers === 64 &&
      tex.usage & GPUTextureUsage.STORAGE_BINDING
    ) {
      receipt.volumes.push(tex.format)
    }
    return tex
  }
}

async function exerciseCache() {
  const { camera, context, pass, advance } = window.__demoClouds
  const cache = pass._sunwardLightCache
  let tick = 0
  async function frame() {
    await new Promise(resolve => requestAnimationFrame(resolve))
    advance(500 + ++tick / 24, true)
  }
  const states = []
  function record(label) {
    states.push({
      label,
      valid: cache.isValid,
      refresh: cache.fullRefreshCount,
      moves: cache.recenterCount
    })
  }
  for (let i = 0; i < 3; i++) await frame()
  record('initial')
  // Local camera X is horizontal for this flight
  for (const distance of [5000, 18000]) {
    camera.translateX(distance)
    camera.updateMatrixWorld()
    await frame()
    record('cut-' + distance)
  }
  context.cloudLayers[0].height += 150
  context.coverage *= 0.85
  await frame()
  record('weather-edit')
  pass.resetHistory()
  await frame()
  record('reset')
  context.experimental = { sunwardLightCache: false }
  await frame()
  await frame()
  record('disabled')
  context.experimental = { sunwardLightCache: true }
  await frame()
  await frame()
  record('enabled')
  pass.dispose()
  record('disposed')
  return states
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
  headless: true,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
})
function moduleBody(bytes) {
  // Vite changes import URLs and appends its inline source map in dev mode
  return bytes
    .toString()
    .replace(/^(import .* from )"[^"]+";/gm, '$1"<module>";')
    .replace(/^\/\/# sourceMappingURL=.*$/gm, '')
    .trimEnd()
}
const executable = sha(moduleBody(builtBytes))
function checkReceipt(receipt, enabled, coreOnly) {
  const { actual, served, transitions } = receipt
  const expected = receipt.adapter?.tier1 ? 'r16float' : 'rgba16float'
  assert.ok(
    receipt.adapter && !receipt.adapter.fallback,
    'Hardware adapter required'
  )
  assert.equal(actual, enabled)
  if (coreOnly) assert.equal(receipt.adapter.tier1, false)
  assert.ok(served.length && served.every(r => r.executable === executable))
  assert.deepEqual(receipt.errors, [])
  assert.deepEqual(receipt.volumes, Array(enabled ? 6 : 0).fill(expected))
  if (enabled) {
    assert.deepEqual(
      transitions.map(s => s.valid),
      [true, true, true, true, true, false, true, false]
    )
    for (const index of [1, 2, 3, 4, 6])
      assert.ok(
        transitions[index].refresh > transitions[index - 1].refresh,
        transitions[index].label
      )
    for (const index of [1, 2])
      assert.ok(
        transitions[index].moves > transitions[index - 1].moves,
        transitions[index].label
      )
  }
}

async function run(label, enabled, coreOnly) {
  const page = await browser.newPage({
    viewport: { width: 960, height: 540 },
    deviceScaleFactor: 1
  })
  const errors = []
  const responses = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(msg.text())
  })
  page.on('response', response => {
    if (new URL(response.url()).pathname.endsWith('/build/shared.js')) {
      responses.push(
        response.body().then(bytes => ({
          url: response.url(),
          digest: sha(bytes),
          executable: sha(moduleBody(bytes))
        }))
      )
    }
  })
  try {
    await page.addInitScript(watchDevice, coreOnly)
    const url = new URL(base)
    url.searchParams.set('film', 'above-the-deck-sunset')
    url.searchParams.set('fps', '24')
    if (label === 'under') url.searchParams.set('pose', '0,500,0,0,15')
    if (enabled) url.searchParams.set('sunwardLightCache', '1')
    await page.goto(url.href)
    await page.waitForFunction(
      () => window.__film && window.__demo?.getState().texturesReady,
      null,
      { timeout: 60000 }
    )
    await page.evaluate(() => window.__film.prepare(1))
    const actual = await page.evaluate(
      () => window.__demoClouds.context.experimental.sunwardLightCache
    )
    for (let i = 0; i < 48; i++) {
      const png = await page.evaluate(
        i => window.__film.frame(i, i === 47 ? 'png' : 'none'),
        i
      )
      if (png)
        await writeFile(
          join(out, label + '.png'),
          Buffer.from(png.split(',')[1], 'base64')
        )
    }
    const transitions = enabled ? await page.evaluate(exerciseCache) : []
    const info = await page.evaluate(() => window.cacheSmoke)
    const served = await Promise.all(responses)
    const receipt = {
      label,
      actual,
      transitions,
      url: url.href,
      browser: browser.version(),
      installed,
      built,
      executable,
      served,
      ...info,
      errors: [...errors, ...info.errors]
    }
    await writeFile(
      join(out, label + '.json'),
      JSON.stringify(receipt, null, 2)
    )
    console.log(label, JSON.stringify(receipt))
    checkReceipt(receipt, enabled, coreOnly)
  } catch (error) {
    console.error(label, errors.slice(0, 8))
    throw error
  } finally {
    await page.close()
  }
}
try {
  for (const [label, enabled, coreOnly] of [
    ['off', false, false],
    ['on', true, false],
    ['core', true, true],
    ['repeat', true, false],
    ['under', true, false]
  ])
    await run(label, enabled, coreOnly)
} finally {
  await browser.close()
}
