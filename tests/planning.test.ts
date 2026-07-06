import { describe, expect, it } from 'vitest';
import { horizonSteps, instantAt, type CalendarConfig } from '../src/sim/calendar';
import { Engine } from '../src/sim/engine';
import { solvePlanningStep } from '../src/sim/planning';
import { SmpPricing, effectiveOffer } from '../src/sim/pricing';
import { defaultMarketParams, marginalCost } from '../src/sim/tech';
import { VOLL } from '../src/sim/types';
import { addGen, addLoad, addStorage } from './units';

// ------------------------------------------------------------------ calendar

describe('simulation calendar', () => {
  const cfg: CalendarConfig = { startISO: '2026-01-05T00:00:00Z', stepMinutes: 60 };

  it('maps step index to date, hour and weekday', () => {
    const t0 = instantAt(cfg, 0);
    expect(t0.iso).toBe('2026-01-05T00:00:00.000Z');
    expect(t0.dayOfWeek).toBe(1); // Monday
    expect(t0.isWeekend).toBe(false);
    const t30 = instantAt(cfg, 30);
    expect(t30.hourOfDay).toBe(6); // 30 h later = Tue 06:00
    expect(t30.dayOfWeek).toBe(2);
    const sat = instantAt(cfg, 5 * 24); // Saturday 00:00
    expect(sat.isWeekend).toBe(true);
  });

  it('supports 30-minute steps with fractional hours', () => {
    const half: CalendarConfig = { ...cfg, stepMinutes: 30 };
    expect(instantAt(half, 27).hourOfDay).toBeCloseTo(13.5);
  });

  it('computes horizon step counts', () => {
    expect(horizonSteps('day', 60)).toBe(24);
    expect(horizonSteps('week', 60)).toBe(168);
    expect(horizonSteps('week', 30)).toBe(336);
    expect(horizonSteps('year', 60)).toBe(8760);
  });
});

// ---------------------------------------------------------- tech & marginals

describe('technology marginal costs', () => {
  const market = defaultMarketParams();

  it('derives marginal cost from fuel price × heat rate + carbon + VOM', () => {
    // coal: 10 GJ/MWh × $3/GJ + 0.9 t/MWh × $0 + $4 VOM = $34
    expect(marginalCost('coal', market)).toBeCloseTo(34);
    // ccgt: 6.8 × 9 + 3 = 64.2
    expect(marginalCost('ccgt', market)).toBeCloseTo(64.2);
    expect(marginalCost('solar', market)).toBeCloseTo(0.5);
  });

  it('carbon price reorders coal vs CCGT (fuel switching)', () => {
    const m0 = { ...market, carbonPricePerT: 0 };
    const m100 = { ...market, carbonPricePerT: 100 };
    expect(marginalCost('coal', m0)).toBeLessThan(marginalCost('ccgt', m0));
    expect(marginalCost('coal', m100)).toBeGreaterThan(marginalCost('ccgt', m100));
  });

  it('manual offer overrides tech economics; null falls back', () => {
    const e = new Engine();
    const g = addGen(e, 0, 0);
    g.emitting.tech = 'coal';
    g.dispatch.offerPrice = null;
    expect(effectiveOffer(g, market)).toBeCloseTo(34);
    g.dispatch.offerPrice = 12;
    expect(effectiveOffer(g, market)).toBe(12);
  });
});

// ------------------------------------------------------------ planning steps

function buildSystem() {
  const e = new Engine();
  const nuke = addGen(e, 0, 0);
  nuke.name = 'Nuke';
  nuke.emitting.tech = 'nuclear';
  nuke.dispatch.offerPrice = null;
  nuke.dispatch.committedMW = 100;
  nuke.freq.fcrEnabled = false;
  const coal = addGen(e, 0, 100);
  coal.name = 'Coal';
  coal.emitting.tech = 'coal';
  coal.dispatch.offerPrice = null;
  coal.dispatch.committedMW = 100;
  coal.freq.fcrEnabled = false;
  const gas = addGen(e, 0, 200);
  gas.name = 'CCGT';
  gas.emitting.tech = 'ccgt';
  gas.dispatch.offerPrice = null;
  gas.dispatch.committedMW = 100;
  gas.freq.fcrEnabled = false;
  const j = e.addNode('junction', 100, 100);
  const load = addLoad(e, 200, 100);
  load.demand.demandTargetMW = 150;
  for (const g of [nuke, coal, gas]) e.addLine(g.id, j.id)!.limitMW = 300;
  e.addLine(j.id, load.id)!.limitMW = 500;
  return { e, nuke, coal, gas, load };
}

function stepOnce(e: Engine, stepMinutes: 30 | 60 = 60, idx = 0) {
  const instant = instantAt({ startISO: '2026-01-05T00:00:00Z', stepMinutes }, idx);
  return solvePlanningStep(e.nodes, e.lines, e.market, new SmpPricing(), instant, stepMinutes, idx);
}

describe('planning-mode dispatch clearing', () => {
  it('clears merit order from tech economics and prices at the margin', () => {
    const { e, nuke, coal, gas } = buildSystem();
    const rec = stepOnce(e);
    // 150 MW: nuclear (≈$9.35) full, coal (≈$34) marginal at 50, CCGT off.
    expect(nuke.dispatch.outputMW).toBeCloseTo(100);
    expect(coal.dispatch.outputMW).toBeCloseTo(50);
    expect(gas.dispatch.outputMW).toBeCloseTo(0);
    expect(rec.islands[0].price).toBeCloseTo(34);
    expect(rec.islands[0].unservedMW).toBeCloseTo(0);
  });

  it('carbon price flips the merit order between coal and gas', () => {
    const { e, coal, gas } = buildSystem();
    e.market.carbonPricePerT = 100; // coal 124 vs ccgt 102.2
    stepOnce(e);
    expect(gas.dispatch.outputMW).toBeCloseTo(50);
    expect(coal.dispatch.outputMW).toBeCloseTo(0);
  });

  it('tracks emissions and carbon intensity per step', () => {
    const { e } = buildSystem();
    const rec = stepOnce(e);
    // 100 MWh nuclear (0 t) + 50 MWh coal (0.9 t/MWh) = 45 t over 150 MWh.
    expect(rec.generationMWh).toBeCloseTo(150);
    expect(rec.emissionsT).toBeCloseTo(45);
    expect(rec.carbonIntensity).toBeCloseTo(0.3);
    expect(rec.mwhByTech.nuclear).toBeCloseTo(100);
    expect(rec.mwhByTech.coal).toBeCloseTo(50);
  });

  it('scales energy by step length for 30-minute steps', () => {
    const { e } = buildSystem();
    const rec = stepOnce(e, 30);
    expect(rec.generationMWh).toBeCloseTo(75);
    expect(rec.emissionsT).toBeCloseTo(22.5);
    expect(rec.carbonIntensity).toBeCloseTo(0.3); // intensity is per-MWh
  });

  it('prices scarcity at VOLL and records unserved energy', () => {
    const { e, load } = buildSystem();
    load.demand.demandTargetMW = 400; // stack is 300 MW
    const rec = stepOnce(e);
    expect(rec.islands[0].price).toBe(VOLL);
    expect(rec.unservedMWh).toBeCloseTo(100);
    expect(load.demand.servedMW).toBeCloseTo(300);
  });

  it('solves DC flow and flags overloads without tripping', () => {
    const { e } = buildSystem();
    const feeder = [...e.lines.values()].find((l) => l.limitMW === 500)!;
    feeder.limitMW = 100; // 150 MW must flow to the load
    const rec = stepOnce(e);
    expect(Math.abs(feeder.flowMW)).toBeCloseTo(150, 0);
    expect(rec.overloadedLineIds).toContain(feeder.id);
    expect(feeder.status).toBe('healthy'); // violation, not a trip
  });

  it('integrates storage SoC over the step with energy limits', () => {
    const e = new Engine();
    const g = addGen(e, 0, 0);
    g.emitting.tech = 'coal';
    g.dispatch.offerPrice = null;
    g.dispatch.committedMW = 200;
    g.freq.fcrEnabled = false;
    const st = addStorage(e, 50, 0);
    st.storage.capacityMWh = 100;
    st.storage.socMWh = 30;
    st.dispatch.committedMW = 50;
    st.dispatch.setpointMW = 50; // wants to discharge 50 MW for an hour = 50 MWh > 30 stored
    const load = addLoad(e, 100, 0);
    load.demand.demandTargetMW = 100;
    e.addLine(g.id, st.id)!.limitMW = 300;
    e.addLine(st.id, load.id)!.limitMW = 300;
    stepOnce(e);
    expect(st.dispatch.outputMW).toBeCloseTo(30); // limited to average power soc/h
    expect(st.storage.socMWh).toBeCloseTo(0);
    expect(g.dispatch.outputMW).toBeCloseTo(70); // residual demand
  });

  it('leaves a de-energised island dark with unserved demand', () => {
    const e = new Engine();
    const load = addLoad(e, 0, 0);
    load.demand.demandTargetMW = 80;
    const rec = stepOnce(e);
    expect(rec.islands[0].energised).toBe(false);
    expect(rec.unservedMWh).toBeCloseTo(80);
    expect(load.demand.servedMW).toBe(0);
  });
});

// -------------------------------------------------------- engine mode driver

describe('engine planning mode & handoff', () => {
  it('runs a simulated week at hourly resolution and re-clears each step', () => {
    const { e } = buildSystem();
    e.planningConfig = { stepMinutes: 60, horizon: 'week', startISO: '2026-01-05T00:00:00Z' };
    e.setMode('planning');
    expect(e.planningHistory.length).toBe(1); // first step solved on entry
    e.runPlanningToEnd();
    expect(e.planningHistory.length).toBe(168);
    expect(e.planningDone).toBe(true);
    expect(e.planningInstant.iso).toBe('2026-01-11T23:00:00.000Z'); // last step
    // Every step cleared at the coal margin.
    for (const rec of e.planningHistory) {
      expect(rec.islands[0].price).toBeCloseTo(34);
      expect(rec.carbonIntensity).toBeCloseTo(0.3);
    }
  });

  it('re-clears against config changes mid-run', () => {
    const { e, load } = buildSystem();
    e.setMode('planning');
    const p0 = e.planningHistory[0].islands[0].price;
    load.demand.demandTargetMW = 90; // nuclear alone covers it now... but marginal is nuclear
    e.stepPlanning();
    const p1 = e.planningHistory[1].islands[0].price;
    expect(p0).toBeCloseTo(34);
    expect(p1).toBeCloseTo(marginalCost('nuclear', e.market));
  });

  it('hands back to dynamic mode with original frequency behaviour intact', () => {
    const { e } = buildSystem();
    const soc0 = 25;
    e.setMode('planning');
    e.runPlanningToEnd();
    e.setMode('dynamic');
    expect(e.mode).toBe('dynamic');
    expect(e.timeS).toBe(0);
    // Balanced at nominal frequency, then holds it under dynamic physics.
    expect(e.islands[0].freqHz).toBeCloseTo(50);
    for (let i = 0; i < 300; i++) e.step(0.1);
    expect(Math.abs(e.islands[0].freqHz - 50)).toBeLessThan(0.05);
    expect(soc0).toBe(25); // (storage-free system; SoC carry is tested below)
  });

  it('carries storage SoC across the mode switch', () => {
    const e = new Engine();
    const g = addGen(e, 0, 0);
    g.emitting.tech = 'hydro';
    g.dispatch.offerPrice = null;
    g.dispatch.committedMW = 200;
    const st = addStorage(e, 50, 0);
    st.storage.capacityMWh = 100;
    st.storage.socMWh = 80;
    st.dispatch.committedMW = 20;
    st.dispatch.setpointMW = 20;
    const load = addLoad(e, 100, 0);
    load.demand.demandTargetMW = 100;
    e.addLine(g.id, st.id);
    e.addLine(st.id, load.id);
    e.setMode('planning');
    e.stepPlanning();
    e.stepPlanning(); // three hours discharged at 20 MW (incl. entry step)
    expect(st.storage.socMWh).toBeCloseTo(20);
    e.setMode('dynamic');
    expect(st.storage.socMWh).toBeCloseTo(20); // SoC persists through the handoff
    expect(st.freq.fcrMW).toBe(0); // transients reset
  });
});
