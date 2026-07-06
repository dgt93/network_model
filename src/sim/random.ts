// Deterministic, RANDOM-ACCESS noise primitives for profiles and weather.
//
// Everything stochastic in planning mode is a pure function of (seed, time
// coordinate): no sequential RNG state, so any step can be evaluated in any
// order and a run is exactly reproducible from its seed. Autocorrelation
// ("smooth, not white noise") comes from value noise — cosine-interpolated
// hashes on a lattice — rather than from an AR(1) chain that would need
// sequential evaluation.

/** Deterministic hash of (seed, integer) → [0, 1). */
export function hash01(seed: number, i: number): number {
  let h = (seed ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (i | 0), 2654435761);
  h ^= h >>> 13;
  h = Math.imul(h, 2246822519);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * Smooth value noise in [0, 1): hash values on the integer lattice, cosine
 * interpolation between them. `x` in lattice units (1 = one correlation
 * length).
 */
export function valueNoise(seed: number, x: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const t = 0.5 - 0.5 * Math.cos(Math.PI * f);
  return hash01(seed, i) * (1 - t) + hash01(seed, i + 1) * t;
}

/** Smooth noise in [-1, 1]. */
export function signedNoise(seed: number, x: number): number {
  return valueNoise(seed, x) * 2 - 1;
}

/** Two-octave signed noise: broad movement plus faster detail. */
export function signedNoise2(seed: number, x: number, detailRatio = 3.7, detailAmp = 0.35): number {
  return (signedNoise(seed, x) + detailAmp * signedNoise(seed + 101, x * detailRatio)) / (1 + detailAmp);
}

export function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}
