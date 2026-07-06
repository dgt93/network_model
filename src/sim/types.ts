// Core simulation types. The sim layer knows nothing about rendering;
// x/y coordinates are carried through as opaque layout data for the UI.
//
// UNIT MODEL (trait refactor): a unit is no longer one of four hardcoded
// shapes but a composition of behaviour TRAITS. Each trait is an optional
// state object on `Unit`; trait presence *is* the state object's presence.
// A "unit type" (`Unit.kind`) is a named combination of traits defined in
// unittypes.ts — it decides which trait states a new unit gets and how the
// UI presents it, but all engine behaviour keys off the traits themselves.

import type { TechType } from './tech';

/** Unit type id — open set, see UNIT_TYPES in unittypes.ts. */
export type NodeKind = string;

export type TraitName =
  | 'profile-driven'
  | 'dispatchable'
  | 'storage-backed'
  | 'inflow-driven'
  | 'frequency-responsive'
  | 'emitting'
  | 'demand';

/**
 * Dispatch semantics. The four market modes are unchanged from Run 1;
 * 'setpoint' is the self-scheduled signed-power mode that batteries always
 * ran in (it was implicit in the old StorageNode) — a setpoint unit never
 * enters the merit stack and never receives AGC.
 */
export type DispatchMode = 'fixed' | 'loadfollow' | 'merchant' | 'balancing' | 'setpoint';
export type LineStatus = 'healthy' | 'tripped';

export const NOMINAL_HZ = 50;
/** Scarcity price used as SMP when demand cannot be met by the offer stack ($/MWh). */
export const VOLL = 3000;
/** Load frequency damping: fraction of island load shed per Hz of over-frequency. */
export const LOAD_DAMPING_PER_HZ = 0.02;
/** Governor / FCR delivery lag time constant (s). */
export const FCR_LAG_S = 1.5;
/** AGC integral gain (MW per Hz-second of accumulated error, scaled by island load). */
export const AGC_KI = 0.05;
/** Generator protection trips outside this band (Hz). */
export const GEN_TRIP_LOW_HZ = 47.5;
export const GEN_TRIP_HIGH_HZ = 52.5;
/** A line sustained above 100% loading for this long trips on thermal protection (s). */
export const LINE_OVERLOAD_TRIP_S = 5;
/** Droop for FCR: 5% => full committed MW delivered over a 5% (2.5 Hz) deviation. */
export const DROOP = 0.05;

// ------------------------------------------------------------- trait states

/** dispatchable — participates in dispatch (merit order or self-scheduled). */
export interface DispatchState {
  mode: DispatchMode;
  /** Capacity / power rating made available (MW). For storage-backed units this is the power rating (old maxPowerMW). */
  committedMW: number;
  /** Manual offer override ($/MWh). null = offer at tech marginal cost (emitting trait) or 0. */
  offerPrice: number | null;
  rampRateMWs: number;
  /** Self-schedule for 'setpoint' mode, signed: + supply / − consume. */
  setpointMW: number;
  // --- dynamic state ---
  baseTargetMW: number; // dispatch instruction from merit clearing
  baseMW: number; // slewed actual base point
  agcMW: number; // secondary response share
  outputMW: number; // final power (signed for storage-backed setpoint units)
}

/** demand — consumes energy; the plain-load trait. */
export interface DemandState {
  demandTargetMW: number;
  rampRateMWs: number;
  autoCurve: boolean;
  // --- dynamic state ---
  demandMW: number; // slewed actual
  servedMW: number; // 0 when islanded without generation
}

/** storage-backed — has state of charge; SoC is persistent state. */
export interface StorageState {
  capacityMWh: number;
  socMWh: number;
}

/** frequency-responsive — inertia + FCR droop + AGC eligibility (dynamic mode). */
export interface FreqResponseState {
  fcrEnabled: boolean;
  /** Droop band clamps (MW). null = unbounded (old storage-style droop on the full power rating). */
  fcrUpMW: number | null;
  fcrDownMW: number | null;
  /** Inertia constant on the unit's own committedMW base (s). */
  inertiaH: number;
  // --- dynamic state ---
  fcrMW: number; // primary response (lagged)
}

/** emitting — carries a technology: CO2/MWh, marginal-cost economics, mix accounting. */
export interface EmittingState {
  tech: TechType;
}

/** profile-driven — output cap / demand follows an attached time profile (half 2). */
export interface ProfileState {
  /** Profile object this unit follows; null = detached (falls back to plain behaviour). */
  profileId: string | null;
  // --- dynamic state ---
  /** Last evaluated profile factor 0..1 (display + dispatch cap). */
  factor: number;
}

/** inflow-driven — external driven input feeding the storage trait (half 2). */
export interface InflowState {
  /** Average external inflow as power (MW-equivalent of energy per hour). */
  inflowMW: number;
  // --- dynamic state ---
  /** Energy spilled last step because the reservoir was full (MWh). */
  spillMWh: number;
}

// -------------------------------------------------------------------- unit

export interface Unit {
  id: string;
  /** Unit type id — the named trait combination (see unittypes.ts). */
  kind: NodeKind;
  name: string;
  x: number;
  y: number;
  /** false after protection trip or manual outage. Only meaningful for grid-forming units. */
  online: boolean;
  // --- traits (presence of the state object = presence of the trait) ---
  dispatch?: DispatchState;
  demand?: DemandState;
  storage?: StorageState;
  freq?: FreqResponseState;
  emitting?: EmittingState;
  profile?: ProfileState;
  inflow?: InflowState;
}

/** Legacy alias kept so call sites read naturally ("a node on the grid"). */
export type GridNode = Unit;

export interface Line {
  id: string;
  from: string;
  to: string;
  reactance: number; // p.u.
  limitMW: number;
  status: LineStatus;
  // --- dynamic state ---
  flowMW: number; // signed, positive from -> to
  overloadS: number; // accumulated time above 100% loading
}

/** Per-island dynamic + market state, recomputed/carried each tick. */
export interface IslandState {
  key: string; // lowest node id in the island — stable enough for a toy
  nodeIds: string[];
  freqHz: number; // NaN when de-energised (no online grid-forming unit)
  smp: number;
  agcIntegralMW: number;
  demandMW: number;
  suppliedMW: number;
  shortfallMW: number;
  inertiaMWs: number; // 2 * sum(H_i * S_i)
  energised: boolean;
}

// -------------------------------------------------------- trait predicates

/** Offers into the island energy market (any dispatch mode except 'setpoint'). */
export function isMarketUnit(u: Unit): u is Unit & { dispatch: DispatchState } {
  return u.dispatch !== undefined && u.dispatch.mode !== 'setpoint';
}

/** Self-scheduled signed-power unit (the old StorageNode behaviour). */
export function isSetpointUnit(u: Unit): u is Unit & { dispatch: DispatchState } {
  return u.dispatch !== undefined && u.dispatch.mode === 'setpoint';
}

export function hasDemand(u: Unit): u is Unit & { demand: DemandState } {
  return u.demand !== undefined;
}

export function hasStorage(u: Unit): u is Unit & { storage: StorageState } {
  return u.storage !== undefined;
}
