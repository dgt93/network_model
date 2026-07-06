import { describe, expect, it } from 'vitest';
import {
  applyInflow,
  clampToBand,
  demandTargetNow,
  droopResponseMW,
  energyCappedMW,
  integrateSocDynamic,
  integrateSocPlanning,
  lagToward,
  planningStoragePower,
  slewToward,
  socGate,
} from '../src/sim/traits';
import { UNIT_TYPES, isGridForming, unitSpec } from '../src/sim/unittypes';
import { Engine } from '../src/sim/engine';
import type { StorageState } from '../src/sim/types';

// Each trait behaviour is a pure function, tested here in isolation from the
// engine, the network and every other trait.

describe('dispatchable: base-point slew', () => {
  it('moves toward the target at the ramp rate', () => {
    expect(slewToward(0, 100, 2, 0.1)).toBeCloseTo(0.2);
    expect(slewToward(100, 0, 2, 0.1)).toBeCloseTo(99.8);
  });
  it('lands exactly on the target when within reach', () => {
    expect(slewToward(99.9, 100, 5, 0.1)).toBe(100);
  });
  it('is frozen at dt = 0', () => {
    expect(slewToward(40, 100, 2, 0)).toBe(40);
  });
});

describe('frequency-responsive: droop, band, lag', () => {
  it('delivers full base over a 5% droop band', () => {
    // -2.5 Hz on a 100 MW base with 5% droop => +100 MW.
    expect(droopResponseMW(-2.5, 100)).toBeCloseTo(100);
    expect(droopResponseMW(0.5, 100)).toBeCloseTo(-20);
  });
  it('clamps into the band, treating null as unbounded', () => {
    expect(clampToBand(50, 10, 20)).toBe(20);
    expect(clampToBand(-50, 10, 20)).toBe(-10);
    expect(clampToBand(500, null, null)).toBe(500); // storage-style band
    expect(clampToBand(-500, null, 20)).toBe(-500);
  });
  it('lags first-order toward the raw response', () => {
    // One step of dt/tau = 0.1/1.5 covers 1/15 of the gap.
    expect(lagToward(0, 15, 0.1, 1.5)).toBeCloseTo(1);
    expect(lagToward(10, 10, 0.1, 1.5)).toBe(10);
    expect(lagToward(3, 99, 0, 1.5)).toBe(3); // dt = 0 → frozen
  });
});

describe('storage-backed: SoC gates and integration', () => {
  const store = (soc: number, cap = 10): StorageState => ({ capacityMWh: cap, socMWh: soc });

  it('rejects discharge when empty and charge when full', () => {
    expect(socGate(5, store(0))).toBe(0);
    expect(socGate(-5, store(10))).toBe(0);
    expect(socGate(5, store(5))).toBe(5);
    expect(socGate(-5, store(0))).toBe(-5); // empty CAN charge
  });
  it('integrates dynamic SoC in hours from seconds of power', () => {
    const s = store(5);
    integrateSocDynamic(s, 60, 60); // 60 MW for 60 s = 1 MWh out
    expect(s.socMWh).toBeCloseTo(4);
    integrateSocDynamic(s, -60, 60);
    expect(s.socMWh).toBeCloseTo(5);
  });
  it('clamps planning power to the energy available over the step', () => {
    // 30 MWh stored: cannot average more than 30 MW over an hour.
    expect(planningStoragePower(50, 50, store(30, 100), 1)).toBeCloseTo(30);
    // 70 MWh of headroom: cannot charge harder than 70 MW average.
    expect(planningStoragePower(-100, 100, store(30, 100), 1)).toBeCloseTo(-70);
    // Rating binds before energy.
    expect(planningStoragePower(80, 40, store(100, 100), 1)).toBeCloseTo(40);
  });
  it('integrates planning SoC per step with clamping', () => {
    const s = store(30, 100);
    integrateSocPlanning(s, 30, 1);
    expect(s.socMWh).toBeCloseTo(0);
  });
  it('caps a market unit dispatch by reservoir energy (dam)', () => {
    expect(energyCappedMW(100, store(25, 200), 0.5)).toBeCloseTo(50); // 25 MWh over 30 min
    expect(energyCappedMW(100, store(500, 500), 1)).toBe(100);
  });
});

describe('demand: target curve', () => {
  it('returns the target when the auto curve is off', () => {
    expect(demandTargetNow({ demandTargetMW: 80, rampRateMWs: 1, autoCurve: false, demandMW: 0, servedMW: 0 }, 33)).toBe(80);
  });
  it('wobbles deterministically when the auto curve is on', () => {
    const d = { demandTargetMW: 100, rampRateMWs: 1, autoCurve: true, demandMW: 0, servedMW: 0 };
    const v1 = demandTargetNow(d, 30);
    const v2 = demandTargetNow(d, 30);
    expect(v1).toBe(v2);
    expect(v1).not.toBe(100);
    expect(demandTargetNow(d, 0)).toBeGreaterThan(0);
  });
});

describe('inflow-driven: reservoir fill and spill', () => {
  it('adds inflow energy up to the capacity and reports spill', () => {
    const s: StorageState = { capacityMWh: 100, socMWh: 90 };
    const spill = applyInflow(s, 20, 1); // 20 MWh into 10 MWh of room
    expect(s.socMWh).toBe(100);
    expect(spill).toBeCloseTo(10);
  });
  it('never drains on negative inflow', () => {
    const s: StorageState = { capacityMWh: 100, socMWh: 50 };
    expect(applyInflow(s, -5, 1)).toBe(0);
    expect(s.socMWh).toBe(50);
  });
});

describe('unit type registry: named trait combinations', () => {
  it('expresses the Run-1 unit types as trait combinations', () => {
    expect(UNIT_TYPES.generator.traits).toEqual(['dispatchable', 'frequency-responsive', 'emitting']);
    // Plain demand — plus the (inert until attached) profile trait from half 2.
    expect(UNIT_TYPES.load.traits).toEqual(['demand', 'profile-driven']);
    expect(UNIT_TYPES.storage.traits).toEqual(['storage-backed', 'dispatchable', 'frequency-responsive']);
    expect(UNIT_TYPES.junction.traits).toEqual([]);
  });

  it('factories attach exactly the trait states the type declares', () => {
    const e = new Engine();
    const g = e.addNode('generator', 0, 0);
    expect(g.dispatch).toBeDefined();
    expect(g.freq).toBeDefined();
    expect(g.emitting).toBeDefined();
    expect(g.demand).toBeUndefined();
    expect(g.storage).toBeUndefined();
    const s = e.addNode('storage', 0, 0);
    expect(s.dispatch?.mode).toBe('setpoint');
    expect(s.storage).toBeDefined();
    expect(s.freq?.fcrUpMW).toBeNull(); // unbounded storage-style droop band
    const j = e.addNode('junction', 0, 0);
    expect(j.dispatch ?? j.demand ?? j.storage ?? j.freq ?? j.emitting).toBeUndefined();
  });

  it('grid-forming is a type property: generators yes, batteries/loads no', () => {
    const e = new Engine();
    expect(isGridForming(e.addNode('generator', 0, 0))).toBe(true);
    expect(isGridForming(e.addNode('storage', 0, 0))).toBe(false);
    expect(isGridForming(e.addNode('load', 0, 0))).toBe(false);
    expect(isGridForming(e.addNode('junction', 0, 0))).toBe(false);
  });

  it('unknown kinds fall back to a junction-like spec', () => {
    expect(unitSpec('mystery').traits).toEqual([]);
  });
});
