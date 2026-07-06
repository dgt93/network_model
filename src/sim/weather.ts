// Shared weather layer for planning mode.
//
// ONE weather state (temperature, cloud cover, wind speed) per calendar step
// drives solar, wind AND demand profiles simultaneously, so their combinations
// are physical. The key coupling is a slow "synoptic" driver s ∈ [-1, 1]
// (multi-day value noise ≈ passing pressure systems):
//
//   s high  → low-pressure: windy, cloudy, mild
//   s low   → high-pressure: calm, clear skies; radiative nights make winter
//             anticyclones COLD and summer ones HOT
//
// A winter evening with s low is therefore exactly a dunkelflaute — cold
// (high heating demand), wind-still, and dark (sun already set) — while a
// summer midday with s low is the sunny, mild, low-demand oversupply case.
// Both emerge from the same driver rather than from independent dice.
//
// Everything is a pure function of (scenario seed, calendar instant), so runs
// are reproducible and steps can be evaluated in any order (see random.ts).
// The noise coordinate is absolute calendar time: the same date under the
// same seed always gets the same weather, regardless of the run window.

import type { CalendarInstant } from './calendar';
import { clamp01, hash01, signedNoise, signedNoise2 } from './random';

export interface WeatherRegime {
  /** Site latitude (deg, +N/−S): sun geometry, season phase, demand seasonality. */
  latitudeDeg: number;
  /** Annual mean temperature (°C). */
  avgTempC: number;
  /** Seasonal half-swing (°C): mid-summer vs mid-winter departure from the mean. */
  seasonalAmpC: number;
  /** Day/night half-swing (°C). */
  diurnalAmpC: number;
  /** Mean wind speed (m/s) — Weibull scale is derived from this. */
  windMeanMps: number;
  /** Weibull shape k (≈2 = typical onshore; lower = gustier extremes). */
  windK: number;
}

/** A scenario = weather regime + seed. (The calendar window lives in
 *  PlanningConfig and profile assignments live on the units; the saved system
 *  file bundles all three — that file IS the scenario in the brief's sense.) */
export interface WeatherScenario {
  name: string;
  seed: number;
  regime: WeatherRegime;
}

export interface WeatherState {
  tempC: number;
  cloud01: number;
  windMps: number;
  /** The shared synoptic driver, exposed for tests and displays. */
  synoptic: number;
}

export function defaultScenario(): WeatherScenario {
  return {
    name: 'Temperate 52°N',
    seed: 20260105,
    regime: {
      latitudeDeg: 52,
      avgTempC: 10,
      seasonalAmpC: 9,
      diurnalAmpC: 4,
      windMeanMps: 7,
      windK: 2,
    },
  };
}

const DEG = Math.PI / 180;

/** Day-of-year (1..366) from a UTC instant. */
export function dayOfYear(d: Date): number {
  const start = Date.UTC(d.getUTCFullYear(), 0, 0);
  return Math.floor((d.getTime() - start) / 86_400_000);
}

/** Solar declination (rad). */
export function solarDeclination(doy: number): number {
  return 23.44 * DEG * Math.sin((2 * Math.PI * (284 + doy)) / 365);
}

/** Sine of solar elevation at a latitude/instant, with an hour-angle shift. */
export function sinSolarElevation(latitudeDeg: number, doy: number, hourOfDay: number, hourShift = 0): number {
  const lat = latitudeDeg * DEG;
  const decl = solarDeclination(doy);
  const hourAngle = 15 * (hourOfDay - 12 - hourShift) * DEG;
  return Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(hourAngle);
}

/**
 * Seasonal phase c ∈ [-1, 1]: +1 at mid-winter, −1 at mid-summer, for the
 * scenario's hemisphere (southern latitudes are phase-shifted half a year).
 */
export function winterPhase(latitudeDeg: number, doy: number): number {
  const c = Math.cos((2 * Math.PI * (doy + 10)) / 365);
  return latitudeDeg >= 0 ? c : -c;
}

/** Γ(1+1/k) via Lanczos, for deriving the Weibull scale from the mean. */
function gammaFn(z: number): number {
  const g = 7;
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.PI / (Math.sin(Math.PI * z) * gammaFn(1 - z));
  z -= 1;
  let x = c[0];
  for (let i = 1; i < g + 2; i++) x += c[i] / (z + i);
  const t = z + g + 0.5;
  return Math.sqrt(2 * Math.PI) * Math.pow(t, z + 0.5) * Math.exp(-t) * x;
}

/** Weibull quantile: u ∈ (0,1) → wind speed with the regime's mean and shape. */
export function weibullWind(u: number, meanMps: number, k: number): number {
  const scale = meanMps / gammaFn(1 + 1 / k);
  return scale * Math.pow(-Math.log(1 - Math.min(0.9999, Math.max(1e-4, u))), 1 / k);
}

/** The shared synoptic driver at an absolute epoch-hour coordinate. */
export function synopticAt(seed: number, epochH: number): number {
  // ~60 h primary systems with ~16 h detail.
  return Math.max(-1, Math.min(1, signedNoise2(seed, epochH / 60, 3.7, 0.4)));
}

/** Weather at a calendar instant — pure, deterministic, random-access. */
export function weatherAt(scn: WeatherScenario, instant: CalendarInstant): WeatherState {
  const r = scn.regime;
  const epochH = instant.date.getTime() / 3_600_000;
  const doy = dayOfYear(instant.date);
  const h = instant.hourOfDay;
  const s = synopticAt(scn.seed, epochH);

  const cWinter = winterPhase(r.latitudeDeg, doy);
  const winterFactor = Math.max(0, cWinter);
  const summerFactor = Math.max(0, -cWinter);

  // Temperature: seasonal + diurnal + synoptic coupling + smooth residual.
  let tempC = r.avgTempC - r.seasonalAmpC * cWinter;
  tempC += r.diurnalAmpC * Math.cos((2 * Math.PI * (h - 15)) / 24);
  // Anticyclone (s low): cold snaps in winter, heat waves in summer.
  tempC += s * 4 * winterFactor - s * 2.5 * summerFactor;
  tempC += 1.5 * signedNoise(scn.seed + 2, epochH / 6);

  // Cloud cover rides the synoptic driver (fronts are cloudy).
  const cloud01 = clamp01(0.52 + 0.42 * s + 0.22 * signedNoise(scn.seed + 3, epochH / 8));

  // Wind: synoptic-driven quantile through the Weibull, mild afternoon boost,
  // short gust jitter. Calm anticyclones give real multi-hour lulls.
  let u = 0.5 + 0.36 * s + 0.2 * signedNoise(scn.seed + 4, epochH / 10);
  u += 0.05 * Math.cos((2 * Math.PI * (h - 14)) / 24);
  let windMps = weibullWind(clamp01(u), r.windMeanMps, r.windK);
  windMps *= 1 + 0.1 * (hash01(scn.seed + 5, Math.floor(epochH)) - 0.5);
  windMps = Math.max(0, windMps);

  return { tempC, cloud01, windMps, synoptic: s };
}
