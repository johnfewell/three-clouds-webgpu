// Types for generate-global-weather.mjs, in the shape receipt-key.d.mts uses:
// the module is plain .mjs so node runs it as a CLI, and this declares it for
// its own test

export const WIDTH: number
export const HEIGHT: number
export const SEED: number
export const DEFAULT_OUTPUT_PATH: string

export function zonalCloudiness(latitudeDegrees: number): number
export function generateGlobalWeather(options?: {
  width?: number
  height?: number
  seed?: number
}): Uint8Array
export function encodeGreyPng(
  data: Uint8Array,
  width: number,
  height: number
): Buffer
