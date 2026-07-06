// Unit type registry: a "unit type" is a NAMED COMBINATION OF TRAITS plus
// display metadata and factory defaults — not a class. Adding a unit type is
// a data change here; all behaviour lives in the traits (traits.ts) and the
// two step paths that orchestrate them.

import type { ProfileKind } from './profiles';
import type { TechType } from './tech';
import type { TraitName, Unit } from './types';

/** The trait-state slice of a Unit (everything factory-made per type). */
type TraitStates = Pick<
  Unit,
  'dispatch' | 'demand' | 'storage' | 'freq' | 'emitting' | 'profile' | 'inflow'
>;

export interface UnitTypeSpec {
  id: string;
  label: string;
  /** Default-name stem ("Gen" → "Gen 1", "Gen 2", …). */
  nameBase: string;
  /** Canvas glyph (empty = junction dot). */
  glyph: string;
  /** Context-menu icon. */
  icon: string;
  /**
   * Can this unit energise an island (set a frequency)? Grid-forming units
   * are the synchronous-machine-like sources; a battery is grid-following
   * only (decision 7: storage alone cannot hold an island).
   */
  gridForming: boolean;
  /** The trait combination, for UI badges and documentation. */
  traits: readonly TraitName[];
  /** Default technology shown for mix/emissions accounting (emitting trait). */
  defaultTech?: TechType;
  /** Which profile kind can be attached to this type's profile trait. */
  profileKind?: ProfileKind;
  /** Factory: fresh trait states with dynamics zeroed. */
  create(): TraitStates;
}

export const UNIT_TYPES: Record<string, UnitTypeSpec> = {
  generator: {
    id: 'generator',
    label: 'Generator',
    nameBase: 'Gen',
    glyph: 'G',
    icon: '⚙',
    gridForming: true,
    traits: ['dispatchable', 'frequency-responsive', 'emitting'],
    defaultTech: 'ccgt',
    create: () => ({
      dispatch: {
        mode: 'loadfollow',
        committedMW: 100,
        offerPrice: null, // offer at tech marginal cost unless overridden
        rampRateMWs: 2,
        setpointMW: 0,
        baseTargetMW: 0,
        baseMW: 0,
        agcMW: 0,
        outputMW: 0,
      },
      freq: { fcrEnabled: true, fcrUpMW: 10, fcrDownMW: 10, inertiaH: 5, fcrMW: 0 },
      emitting: { tech: 'ccgt' },
    }),
  },
  load: {
    id: 'load',
    label: 'Load',
    nameBase: 'Load',
    glyph: 'L',
    icon: '◼',
    gridForming: false,
    // "Plain demand" — but profile-attachable, so a demand profile or an
    // imported CSV can drive it. With no profile attached (profileId null)
    // it behaves exactly like the Run-1 load.
    traits: ['demand', 'profile-driven'],
    profileKind: 'demand',
    create: () => ({
      demand: { demandTargetMW: 80, rampRateMWs: 2, autoCurve: false, demandMW: 0, servedMW: 0 },
      profile: { profileId: null, factor: 1 },
    }),
  },
  storage: {
    id: 'storage',
    label: 'Storage',
    nameBase: 'Storage',
    glyph: 'S',
    icon: '▤',
    gridForming: false,
    traits: ['storage-backed', 'dispatchable', 'frequency-responsive'],
    create: () => ({
      dispatch: {
        mode: 'setpoint', // self-scheduled signed power — never in the merit stack
        committedMW: 40, // power rating (old maxPowerMW)
        offerPrice: null,
        rampRateMWs: 0, // setpoint mode applies instantly, no slew
        setpointMW: 0,
        baseTargetMW: 0,
        baseMW: 0,
        agcMW: 0,
        outputMW: 0,
      },
      storage: { capacityMWh: 50, socMWh: 25 },
      // Unbounded band = droop on the full power rating (old storage FCR).
      freq: { fcrEnabled: true, fcrUpMW: null, fcrDownMW: null, inertiaH: 0, fcrMW: 0 },
    }),
  },
  junction: {
    id: 'junction',
    label: 'Junction',
    nameBase: 'Bus',
    glyph: '',
    icon: '•',
    gridForming: false,
    traits: [],
    create: () => ({}),
  },
  // ---- composed unit types (the payoff of the trait refactor) ----
  hydro: {
    id: 'hydro',
    label: 'Hydro Dam',
    nameBase: 'Dam',
    glyph: 'H',
    icon: '≋',
    gridForming: true,
    traits: ['inflow-driven', 'storage-backed', 'dispatchable', 'frequency-responsive', 'emitting'],
    defaultTech: 'hydro',
    create: () => ({
      dispatch: {
        mode: 'loadfollow', // dispatch draws the reservoir down
        committedMW: 100, // turbine rating
        offerPrice: null, // hydro marginal cost ($7 VOM) — cheap, runs early
        rampRateMWs: 10,
        setpointMW: 0,
        baseTargetMW: 0,
        baseMW: 0,
        agcMW: 0,
        outputMW: 0,
      },
      storage: { capacityMWh: 600, socMWh: 300 }, // the reservoir
      inflow: { inflowMW: 30, spillMWh: 0 }, // user-controlled water inflow
      freq: { fcrEnabled: true, fcrUpMW: 10, fcrDownMW: 10, inertiaH: 4, fcrMW: 0 },
      emitting: { tech: 'hydro' },
    }),
  },
  'pumped-hydro': {
    id: 'pumped-hydro',
    label: 'Pumped Hydro',
    nameBase: 'PHS',
    glyph: 'P',
    icon: '⇅',
    gridForming: true,
    traits: ['storage-backed', 'dispatchable', 'frequency-responsive', 'emitting'],
    defaultTech: 'hydro',
    create: () => ({
      dispatch: {
        // Setpoint mode by default: negative setpoint pumps (consumes to
        // charge), positive generates. Switch to Load-Follow to sell the
        // upper reservoir into the merit order instead.
        mode: 'setpoint',
        committedMW: 100,
        offerPrice: null,
        rampRateMWs: 10,
        setpointMW: 0,
        baseTargetMW: 0,
        baseMW: 0,
        agcMW: 0,
        outputMW: 0,
      },
      storage: { capacityMWh: 400, socMWh: 200 },
      freq: { fcrEnabled: true, fcrUpMW: 15, fcrDownMW: 15, inertiaH: 3, fcrMW: 0 },
      emitting: { tech: 'hydro' },
    }),
  },
  'wind-farm': {
    id: 'wind-farm',
    label: 'Wind Farm',
    nameBase: 'Wind',
    glyph: 'W',
    icon: '⌁',
    gridForming: true,
    traits: ['profile-driven', 'dispatchable', 'frequency-responsive', 'emitting'],
    defaultTech: 'wind',
    profileKind: 'wind',
    create: () => ({
      dispatch: {
        // Offered at wind marginal cost (≈$1) with capacity capped by the
        // profile: merit order dispatches it first and curtails naturally.
        mode: 'loadfollow',
        committedMW: 100,
        offerPrice: null,
        rampRateMWs: 20,
        setpointMW: 0,
        baseTargetMW: 0,
        baseMW: 0,
        agcMW: 0,
        outputMW: 0,
      },
      profile: { profileId: null, factor: 1 },
      // FCR off by default — enabling it carves curtailment headroom out of
      // the energy offer, which is exactly how a wind farm provides reserve.
      freq: { fcrEnabled: false, fcrUpMW: 5, fcrDownMW: 5, inertiaH: 0.5, fcrMW: 0 },
      emitting: { tech: 'wind' }, // 0 tCO2/MWh
    }),
  },
  'solar-farm': {
    id: 'solar-farm',
    label: 'Solar Farm',
    nameBase: 'PV',
    glyph: 'V',
    icon: '☼',
    gridForming: true,
    traits: ['profile-driven', 'dispatchable', 'frequency-responsive', 'emitting'],
    defaultTech: 'solar',
    profileKind: 'solar',
    create: () => ({
      dispatch: {
        mode: 'loadfollow',
        committedMW: 100,
        offerPrice: null,
        rampRateMWs: 30,
        setpointMW: 0,
        baseTargetMW: 0,
        baseMW: 0,
        agcMW: 0,
        outputMW: 0,
      },
      profile: { profileId: null, factor: 1 },
      freq: { fcrEnabled: false, fcrUpMW: 5, fcrDownMW: 5, inertiaH: 0, fcrMW: 0 },
      emitting: { tech: 'solar' },
    }),
  },
};

export const UNIT_TYPE_IDS = Object.keys(UNIT_TYPES);

export function unitSpec(kind: string): UnitTypeSpec {
  return UNIT_TYPES[kind] ?? UNIT_TYPES.junction;
}

/** Grid-forming = can energise an island. Property of the unit type. */
export function isGridForming(u: Unit): boolean {
  return unitSpec(u.kind).gridForming;
}
