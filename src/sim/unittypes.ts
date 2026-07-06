// Unit type registry: a "unit type" is a NAMED COMBINATION OF TRAITS plus
// display metadata and factory defaults — not a class. Adding a unit type is
// a data change here; all behaviour lives in the traits (traits.ts) and the
// two step paths that orchestrate them.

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
    traits: ['demand'],
    create: () => ({
      demand: { demandTargetMW: 80, rampRateMWs: 2, autoCurve: false, demandMW: 0, servedMW: 0 },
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
};

export const UNIT_TYPE_IDS = Object.keys(UNIT_TYPES);

export function unitSpec(kind: string): UnitTypeSpec {
  return UNIT_TYPES[kind] ?? UNIT_TYPES.junction;
}

/** Grid-forming = can energise an island. Property of the unit type. */
export function isGridForming(u: Unit): boolean {
  return unitSpec(u.kind).gridForming;
}
