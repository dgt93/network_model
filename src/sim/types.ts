// Core simulation types. The sim layer knows nothing about rendering;
// x/y coordinates are carried through as opaque layout data for the UI.

import type { TechType } from './tech';

export type NodeKind = 'generator' | 'load' | 'storage' | 'junction';
export type DispatchMode = 'fixed' | 'loadfollow' | 'merchant' | 'balancing';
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

interface BaseNode {
  id: string;
  kind: NodeKind;
  name: string;
  x: number;
  y: number;
}

export interface GeneratorNode extends BaseNode {
  kind: 'generator';
  /** Capacity made available to the market (MW). */
  committedMW: number;
  /** Fuel/technology type; drives marginal cost, emissions and defaults. */
  tech: TechType;
  /**
   * Manual offer override ($/MWh). null = offer at short-run marginal cost
   * derived from tech economics (fuel price × heat rate + carbon + VOM).
   */
  offerPrice: number | null;
  mode: DispatchMode;
  rampRateMWs: number;
  inertiaH: number; // s, on the machine's own committedMW base
  fcrEnabled: boolean;
  fcrUpMW: number;
  fcrDownMW: number;
  online: boolean; // false after protection trip or manual outage
  // --- dynamic state ---
  baseTargetMW: number; // dispatch instruction from merit clearing
  baseMW: number; // slewed actual base point
  fcrMW: number; // primary response (lagged)
  agcMW: number; // secondary response share
  outputMW: number; // clamp(base + fcr + agc, 0, committed)
}

export interface LoadNode extends BaseNode {
  kind: 'load';
  demandTargetMW: number;
  rampRateMWs: number;
  autoCurve: boolean;
  // --- dynamic state ---
  demandMW: number; // slewed actual
  servedMW: number; // 0 when islanded without generation
}

export interface StorageNode extends BaseNode {
  kind: 'storage';
  capacityMWh: number;
  maxPowerMW: number;
  /** Operator setpoint, signed: + discharge (supply), − charge (demand). */
  setpointMW: number;
  freqResponse: boolean;
  // --- dynamic state ---
  socMWh: number;
  fcrMW: number;
  powerMW: number; // actual signed output after SoC/power clamps
}

export interface JunctionNode extends BaseNode {
  kind: 'junction';
}

export type GridNode = GeneratorNode | LoadNode | StorageNode | JunctionNode;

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
  freqHz: number; // NaN when de-energised (no online generator)
  smp: number;
  agcIntegralMW: number;
  demandMW: number;
  suppliedMW: number;
  shortfallMW: number;
  inertiaMWs: number; // 2 * sum(H_i * S_i)
  energised: boolean;
}

export function isGenerator(n: GridNode): n is GeneratorNode {
  return n.kind === 'generator';
}
export function isLoad(n: GridNode): n is LoadNode {
  return n.kind === 'load';
}
export function isStorage(n: GridNode): n is StorageNode {
  return n.kind === 'storage';
}
