// Profile system: first-class, reusable time-profile objects.
//
// A Profile is created and configured independently of any unit, then
// attached to profile-driven units by id (one profile can drive many units).
// Profiles are PROCEDURAL — a few knobs plus a seed, never raw curve editing —
// and they read the SHARED weather state (weather.ts) so solar, wind and
// demand move together physically. `profileFactor` returns a multiplier the
// unit applies to its own rating: generation availability (× committedMW) for
// sources, demand scaling (× demandTargetMW) for demand units.
//
// A profile can also carry imported CSV data (`data`), which overrides the
// procedural model: real metered points are normalised to the series peak and
// sampled by calendar time. See parseProfileCsv for the accepted shapes.

import type { CalendarInstant } from './calendar';
import { clamp01, signedNoise } from './random';
import {
  dayOfYear,
  sinSolarElevation,
  type WeatherScenario,
  type WeatherState,
} from './weather';

export type ProfileKind = 'solar' | 'wind' | 'demand';
export type DemandSector = 'residential' | 'commercial' | 'industrial';

export interface SolarParams {
  /** Panel azimuth vs south (deg): −45 (east, earlier peak) … +45 (west, later). */
  orientationDeg: number;
  /** 0 = flat panel (strong seasonal swing) … 1 = steep tilt (flatter seasons). */
  tilt01: number;
}

export interface WindParams {
  cutInMps: number;
  ratedMps: number;
  cutOutMps: number;
}

export interface DemandParams {
  sector: DemandSector;
  /** Extra demand fraction per unit of cold below 16 °C (electric heating). */
  heatingGain: number;
  /** Extra demand fraction per unit of heat above 24 °C (cooling). */
  coolingGain: number;
}

/** Imported metered data attached to a profile (overrides the procedural model). */
export interface ProfileData {
  /** Sample interval (minutes). */
  stepMinutes: number;
  /** First sample's timestamp; null = series is anchored to the run start and repeats. */
  startISO: string | null;
  /** Values normalised to the series peak (0..1). */
  values01: number[];
  /** The peak in MW, kept for display ("calibrated to 42 MW peak"). */
  peakMW: number;
  source: string;
}

export interface Profile {
  id: string;
  name: string;
  kind: ProfileKind;
  seed: number;
  solar?: SolarParams;
  wind?: WindParams;
  demand?: DemandParams;
  data?: ProfileData | null;
}

let defaultSeq = 0;

export function createProfile(kind: ProfileKind, id: string, sector: DemandSector = 'residential'): Profile {
  const seq = ++defaultSeq;
  const base = { id, seed: 1000 + seq * 7919 };
  switch (kind) {
    case 'solar':
      return { ...base, kind, name: `Solar ${seq}`, solar: { orientationDeg: 0, tilt01: 0.5 } };
    case 'wind':
      return { ...base, kind, name: `Wind ${seq}`, wind: { cutInMps: 3, ratedMps: 12, cutOutMps: 25 } };
    case 'demand':
      return {
        ...base,
        kind,
        name: `${sector[0].toUpperCase()}${sector.slice(1)} ${seq}`,
        demand: { sector, heatingGain: sector === 'residential' ? 0.35 : 0.1, coolingGain: 0.1 },
      };
  }
}

// -------------------------------------------------------------- evaluation

export interface ProfileContext {
  instant: CalendarInstant;
  stepIndex: number;
  stepMinutes: number;
  weather: WeatherState;
  scenario: WeatherScenario;
}

/** Factor ∈ [0, ~1.5]: availability for sources, demand scaling for loads. */
export function profileFactor(p: Profile, ctx: ProfileContext): number {
  if (p.data && p.data.values01.length) return dataFactor(p.data, ctx);
  switch (p.kind) {
    case 'solar':
      return solarFactor(p, ctx);
    case 'wind':
      return windFactor(p, ctx);
    case 'demand':
      return demandFactor(p, ctx);
  }
}

function solarFactor(p: Profile, ctx: ProfileContext): number {
  const prm = p.solar ?? { orientationDeg: 0, tilt01: 0.5 };
  const { instant, weather, scenario } = ctx;
  const doy = dayOfYear(instant.date);
  const lat = scenario.regime.latitudeDeg;
  const hourShift = (prm.orientationDeg / 15) * 0.6;
  const sinE = sinSolarElevation(lat, doy, instant.hourOfDay, hourShift);
  if (sinE <= 0) return 0; // below the horizon — sunrise/sunset fall out of the geometry
  // Clear-sky bell: elevation raised slightly super-linearly (air mass).
  let cs = Math.pow(sinE, 1.15);
  // Tilt: steeper panels catch relatively more low winter sun.
  const middaySinE = sinSolarElevation(lat, doy, 12, 0);
  cs *= 1 + prm.tilt01 * 0.6 * Math.max(0, 0.9 - Math.max(0, middaySinE));
  // Shared cloud field + a little site-local autocorrelated cloud detail.
  const epochH = instant.date.getTime() / 3_600_000;
  const localCloud = clamp01(weather.cloud01 + 0.15 * signedNoise(p.seed, epochH / 5));
  const f = cs * (1 - 0.75 * Math.pow(localCloud, 1.4));
  return clamp01(f);
}

/** Turbine power curve: cubic between cut-in and rated, flat to cut-out, then storm cut. */
export function turbinePower01(windMps: number, prm: WindParams): number {
  if (windMps < prm.cutInMps || windMps >= prm.cutOutMps) return 0;
  if (windMps >= prm.ratedMps) return 1;
  const x = (windMps - prm.cutInMps) / (prm.ratedMps - prm.cutInMps);
  return x * x * x;
}

function windFactor(p: Profile, ctx: ProfileContext): number {
  const prm = p.wind ?? { cutInMps: 3, ratedMps: 12, cutOutMps: 25 };
  // Shared wind speed with a small site-local eddy (different farms differ a little).
  const epochH = ctx.instant.date.getTime() / 3_600_000;
  const v = Math.max(0, ctx.weather.windMps * (1 + 0.06 * signedNoise(p.seed, epochH / 3)));
  return turbinePower01(v, prm);
}

/** Smooth 24h-periodic gaussian bump centred at c hours with width w. */
function bump(h: number, c: number, w: number): number {
  let d = Math.abs(h - c);
  if (d > 12) d = 24 - d;
  return Math.exp(-(d * d) / (2 * w * w));
}

function demandFactor(p: Profile, ctx: ProfileContext): number {
  const prm = p.demand ?? { sector: 'residential' as DemandSector, heatingGain: 0.35, coolingGain: 0.1 };
  const { instant, weather } = ctx;
  const h = instant.hourOfDay;
  const weekend = instant.isWeekend;
  let f: number;
  switch (prm.sector) {
    case 'residential': {
      // Overnight base, morning ramp, midday dip, evening peak; weekends shift
      // the morning later and soften the evening.
      const morning = weekend ? 0.22 * bump(h, 10, 2.8) : 0.26 * bump(h, 7.8, 1.9);
      const midday = 0.1 * bump(h, 13, 2.5);
      const evening = (weekend ? 0.44 : 0.5) * bump(h, 18.7, 2.4);
      f = 0.34 + morning + midday + evening;
      break;
    }
    case 'commercial': {
      // Business-hours plateau, low nights, much lower weekends.
      const open = smooth(h, 7.5, 1.2) * (1 - smooth(h, 18.5, 1.5));
      f = 0.28 + (weekend ? 0.2 : 0.72) * open;
      break;
    }
    case 'industrial': {
      // Near-flat two-shift pattern, weekday-heavy.
      const shift = smooth(h, 5.5, 1) * (1 - smooth(h, 22, 1.2));
      f = (0.78 + 0.17 * shift) * (weekend ? 0.72 : 1);
      break;
    }
  }
  // Temperature coupling against the SHARED weather temperature.
  f += prm.heatingGain * Math.max(0, (16 - weather.tempC) / 20);
  f += prm.coolingGain * Math.max(0, (weather.tempC - 24) / 12);
  // Small autocorrelated residual.
  const epochH = instant.date.getTime() / 3_600_000;
  f *= 1 + 0.04 * signedNoise(p.seed, epochH / 4);
  return Math.min(1.6, Math.max(0, f));
}

/** Logistic step: 0 → 1 around hour c with softness w. */
function smooth(h: number, c: number, w: number): number {
  return 1 / (1 + Math.exp(-(h - c) / w));
}

// ------------------------------------------------------------------ CSV data

/** Sample imported data at a calendar instant (hold-last interpolation, wraps). */
export function dataFactor(data: ProfileData, ctx: Pick<ProfileContext, 'instant' | 'stepIndex' | 'stepMinutes'>): number {
  const n = data.values01.length;
  let offsetMin: number;
  if (data.startISO) {
    offsetMin = (ctx.instant.date.getTime() - new Date(data.startISO).getTime()) / 60_000;
  } else {
    // Un-timestamped series anchor at the run start and repeat.
    offsetMin = ctx.stepIndex * ctx.stepMinutes;
  }
  const span = n * data.stepMinutes;
  const wrapped = ((offsetMin % span) + span) % span;
  return data.values01[Math.floor(wrapped / data.stepMinutes)];
}

/**
 * Parse a metered-data CSV into ProfileData.
 *
 * Accepted shape (documented for users): one sample per line, two columns —
 *   `timestamp,mw`  — ISO 8601 timestamp (e.g. 2026-01-05T13:00Z), value in MW
 *   `hour,mw`       — numeric hour offset from the run start, value in MW
 * A header line is skipped automatically; the sample interval is inferred
 * from the first two rows (default 60 min); at least 2 rows are required.
 * Values are normalised to the series peak — the unit's own rating scales
 * them back to MW, so one CSV can calibrate any number of units.
 */
export function parseProfileCsv(text: string, source = 'import.csv'): ProfileData {
  const rows: { t: number | Date; mw: number }[] = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    const parts = s.split(/[,;\t]/).map((x) => x.trim());
    if (parts.length < 2) continue;
    const mw = parseFloat(parts[1]);
    if (!Number.isFinite(mw)) continue; // header or junk line
    const asNum = parseFloat(parts[0]);
    if (Number.isFinite(asNum) && /^[-+0-9.eE]+$/.test(parts[0])) {
      rows.push({ t: asNum, mw });
    } else {
      const d = new Date(parts[0]);
      if (Number.isNaN(d.getTime())) continue;
      rows.push({ t: d, mw });
    }
  }
  if (rows.length < 2) throw new Error('CSV needs at least 2 data rows of "timestamp,mw" or "hour,mw"');
  const timestamped = rows[0].t instanceof Date;
  if (rows.some((r) => (r.t instanceof Date) !== timestamped)) {
    throw new Error('CSV mixes timestamped and numeric-hour rows');
  }
  let stepMinutes: number;
  if (timestamped) {
    stepMinutes = Math.round(((rows[1].t as Date).getTime() - (rows[0].t as Date).getTime()) / 60_000);
  } else {
    stepMinutes = Math.round(((rows[1].t as number) - (rows[0].t as number)) * 60);
  }
  if (!Number.isFinite(stepMinutes) || stepMinutes <= 0) throw new Error('CSV rows are not in increasing time order');
  const peakMW = Math.max(...rows.map((r) => r.mw), 0);
  if (peakMW <= 0) throw new Error('CSV has no positive MW values');
  return {
    stepMinutes,
    startISO: timestamped ? (rows[0].t as Date).toISOString() : null,
    values01: rows.map((r) => Math.max(0, r.mw) / peakMW),
    peakMW,
    source,
  };
}
