// Pure trait behaviours. Each function is the whole of one trait's physics /
// economics for one step, with no engine or DOM dependency, so every trait is
// independently unit-testable (tests/traits.test.ts). The engine and the
// planning solver are thin orchestrations of these.
//
// NUMERICS ARE SACRED: these expressions are lifted verbatim from the Run-1
// engine so the golden masters stay bit-identical.

import { DROOP, NOMINAL_HZ, type DemandState, type StorageState } from './types';

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

// ------------------------------------------------------------- dispatchable

/** Ramp-limited slew of the base point toward its dispatch target (MW). */
export function slewToward(current: number, target: number, rateMWs: number, dt: number): number {
  const maxStep = rateMWs * dt;
  return current + clamp(target - current, -maxStep, maxStep);
}

// ---------------------------------------------------- frequency-responsive

/** Raw droop response for a frequency deviation df (Hz) on a given MW base. */
export function droopResponseMW(dfHz: number, baseMW: number): number {
  return (-dfHz / (DROOP * NOMINAL_HZ)) * baseMW;
}

/** Clamp a droop response into the unit's FCR band; null bounds = unbounded. */
export function clampToBand(mw: number, downMW: number | null, upMW: number | null): number {
  const lo = downMW === null ? -Infinity : -downMW;
  const hi = upMW === null ? Infinity : upMW;
  return clamp(mw, lo, hi);
}

/** First-order lag toward the raw response (governor delivery delay). */
export function lagToward(current: number, raw: number, dt: number, tauS: number): number {
  return current + (dt > 0 ? ((raw - current) * dt) / tauS : 0);
}

// ------------------------------------------------------------ storage-backed

/**
 * Dynamic-mode power gate: an empty store cannot discharge, a full one cannot
 * charge (the whole setpoint is rejected, matching Run-1 behaviour).
 */
export function socGate(powerMW: number, s: StorageState): number {
  if (s.socMWh <= 0 && powerMW > 0) return 0;
  if (s.socMWh >= s.capacityMWh && powerMW < 0) return 0;
  return powerMW;
}

/** Integrate SoC over dt seconds of signed power (+ discharge drains). */
export function integrateSocDynamic(s: StorageState, powerMW: number, dtS: number): void {
  if (dtS > 0) s.socMWh = clamp(s.socMWh - (powerMW * dtS) / 3600, 0, s.capacityMWh);
}

/**
 * Planning-mode power: setpoint clamped by the power rating and by the energy
 * available/storable over the step (average-power equivalent).
 */
export function planningStoragePower(
  setpointMW: number,
  ratingMW: number,
  s: StorageState,
  hours: number,
): number {
  let p = clamp(setpointMW, -ratingMW, ratingMW);
  const maxDischarge = s.socMWh / hours;
  const maxCharge = (s.capacityMWh - s.socMWh) / hours;
  return clamp(p, -maxCharge, maxDischarge);
}

/** Integrate SoC over one planning step of signed average power. */
export function integrateSocPlanning(s: StorageState, powerMW: number, hours: number): void {
  s.socMWh = clamp(s.socMWh - powerMW * hours, 0, s.capacityMWh);
}

/**
 * Energy-limited dispatch cap for a storage-backed market unit (hydro dam):
 * cannot generate more average MW this step than the reservoir holds.
 */
export function energyCappedMW(ratingMW: number, s: StorageState, hours: number): number {
  return Math.min(ratingMW, s.socMWh / hours);
}

// ----------------------------------------------------------------- demand

/** Demand target at a given sim time, with the optional auto wobble curve. */
export function demandTargetNow(d: DemandState, timeS: number): number {
  if (!d.autoCurve) return d.demandTargetMW;
  const wobble =
    0.25 * Math.sin((2 * Math.PI * timeS) / 120) +
    0.08 * Math.sin((2 * Math.PI * timeS) / 37 + 1.3);
  return Math.max(0, d.demandTargetMW * (1 + wobble));
}

// ----------------------------------------------------------- inflow-driven

/**
 * Apply one planning step of external inflow to the reservoir. Returns the
 * energy spilled because the store was already full (MWh).
 */
export function applyInflow(s: StorageState, inflowMW: number, hours: number): number {
  const inMWh = Math.max(0, inflowMW) * hours;
  const room = Math.max(0, s.capacityMWh - s.socMWh);
  const stored = Math.min(inMWh, room);
  s.socMWh += stored;
  return inMWh - stored;
}
