import { describe, expect, it } from 'vitest';
import { Engine } from '../src/sim/engine';
import { parseProfileCsv } from '../src/sim/profiles';
import { loadSystem, parseSystemFile, serializeSystem } from '../src/sim/serialize';
import type { Unit } from '../src/sim/types';
import { V1_FIXTURE } from './fixtures';
import { addGen, addLoad } from './units';

// Composed units: the payoff of the trait refactor. A hydro dam is not a new
// class — it is inflow-driven + storage-backed + dispatchable +
// frequency-responsive, and the whole inflow → SoC → dispatch chain emerges
// from the traits.

function addDam(e: Engine, x = 0, y = 0) {
  return e.addNode('hydro', x, y) as Unit & {
    dispatch: NonNullable<Unit['dispatch']>;
    storage: NonNullable<Unit['storage']>;
    inflow: NonNullable<Unit['inflow']>;
    freq: NonNullable<Unit['freq']>;
  };
}

function planningSetup(e: Engine) {
  e.planningConfig = { stepMinutes: 60, horizon: 'week', startISO: '2026-01-05T00:00:00Z' };
}

describe('hydro dam: inflow → reservoir → dispatch', () => {
  it('dispatch draws the reservoir down; inflow refills it', () => {
    const e = new Engine();
    planningSetup(e);
    const dam = addDam(e);
    dam.dispatch.committedMW = 50;
    dam.storage.capacityMWh = 500;
    dam.storage.socMWh = 100;
    dam.inflow.inflowMW = 20;
    dam.freq.fcrEnabled = false;
    const load = addLoad(e, 100, 0);
    load.demand.demandTargetMW = 30;
    e.addLine(dam.id, load.id)!.limitMW = 200;

    e.setMode('planning'); // step 0: +20 inflow, −30 dispatched
    expect(dam.dispatch.outputMW).toBeCloseTo(30);
    expect(dam.storage.socMWh).toBeCloseTo(100 + 20 - 30);
    e.stepPlanning();
    expect(dam.storage.socMWh).toBeCloseTo(100 + 2 * (20 - 30)); // net −10 MWh/h
  });

  it('an empty reservoir limits dispatch to the inflow (run-of-river)', () => {
    const e = new Engine();
    planningSetup(e);
    const dam = addDam(e);
    dam.dispatch.committedMW = 80;
    dam.storage.capacityMWh = 500;
    dam.storage.socMWh = 0;
    dam.inflow.inflowMW = 25;
    dam.freq.fcrEnabled = false;
    const load = addLoad(e, 100, 0);
    load.demand.demandTargetMW = 60;
    e.addLine(dam.id, load.id)!.limitMW = 200;
    e.setMode('planning');
    // Only the 25 MWh that flowed in this hour can be turbined.
    expect(dam.dispatch.outputMW).toBeCloseTo(25);
    expect(dam.storage.socMWh).toBeCloseTo(0);
    expect(e.planningHistory[0].islands[0].unservedMW).toBeCloseTo(35);
  });

  it('a full reservoir spills what it cannot store', () => {
    const e = new Engine();
    planningSetup(e);
    const dam = addDam(e);
    dam.dispatch.committedMW = 50;
    dam.storage.capacityMWh = 100;
    dam.storage.socMWh = 95;
    dam.inflow.inflowMW = 30;
    dam.freq.fcrEnabled = false;
    const load = addLoad(e, 100, 0);
    load.demand.demandTargetMW = 10;
    e.addLine(dam.id, load.id)!.limitMW = 200;
    e.setMode('planning');
    expect(dam.inflow.spillMWh).toBeCloseTo(25); // 30 in, 5 of room
    expect(dam.storage.socMWh).toBeCloseTo(100 - 10);
  });

  it('generation shows up as hydro in the mix and the dam sets a cheap margin', () => {
    const e = new Engine();
    planningSetup(e);
    const dam = addDam(e);
    dam.dispatch.committedMW = 60;
    dam.storage.socMWh = 400;
    dam.freq.fcrEnabled = false;
    const gas = addGen(e, 0, 100);
    gas.emitting.tech = 'ccgt';
    gas.dispatch.offerPrice = null;
    gas.dispatch.committedMW = 100;
    gas.freq.fcrEnabled = false;
    const load = addLoad(e, 100, 0);
    load.demand.demandTargetMW = 100;
    e.addLine(dam.id, load.id)!.limitMW = 300;
    e.addLine(gas.id, load.id)!.limitMW = 300;
    e.setMode('planning');
    const rec = e.planningHistory[0];
    expect(rec.mwByTech.hydro).toBeCloseTo(60); // dam runs first (≈$7 vs $64)
    expect(rec.mwByTech.ccgt).toBeCloseTo(40);
    expect(rec.islands[0].price).toBeCloseTo(64.2); // gas is marginal
  });

  it('dynamic mode: dam generates, drains SoC, and river inflow keeps filling', () => {
    const e = new Engine();
    const dam = addDam(e);
    dam.dispatch.committedMW = 50;
    dam.dispatch.rampRateMWs = 1e6;
    dam.storage.capacityMWh = 100;
    dam.storage.socMWh = 50;
    dam.inflow.inflowMW = 0;
    dam.freq.fcrEnabled = false;
    const load = addLoad(e, 100, 0);
    load.demand.demandTargetMW = 36;
    load.demand.rampRateMWs = 1e6;
    e.addLine(dam.id, load.id)!.limitMW = 200;
    e.balance();
    for (let i = 0; i < 600; i++) e.step(0.1); // one minute at 36 MW = 0.6 MWh
    expect(dam.dispatch.outputMW).toBeCloseTo(36, 1);
    expect(dam.storage.socMWh).toBeCloseTo(50 - 0.6, 1);
    dam.inflow.inflowMW = 36; // river matches the turbine: SoC holds
    const soc0 = dam.storage.socMWh;
    for (let i = 0; i < 600; i++) e.step(0.1);
    expect(dam.storage.socMWh).toBeCloseTo(soc0, 1);
  });
});

describe('pumped hydro: same trait set, can consume to charge', () => {
  it('pumps on a negative setpoint and generates on merit in loadfollow', () => {
    const e = new Engine();
    planningSetup(e);
    const phs = e.addNode('pumped-hydro', 0, 0) as ReturnType<typeof addDam>;
    phs.dispatch.committedMW = 40;
    phs.storage.capacityMWh = 200;
    phs.storage.socMWh = 100;
    phs.freq.fcrEnabled = false;
    const coal = addGen(e, 0, 100);
    coal.emitting.tech = 'coal';
    coal.dispatch.offerPrice = null;
    coal.dispatch.committedMW = 200;
    coal.freq.fcrEnabled = false;
    const load = addLoad(e, 100, 0);
    load.demand.demandTargetMW = 100;
    e.addLine(phs.id, load.id)!.limitMW = 300;
    e.addLine(coal.id, load.id)!.limitMW = 300;

    // Pump overnight: setpoint −40 makes coal serve 140 MW.
    phs.dispatch.setpointMW = -40;
    e.setMode('planning');
    expect(phs.dispatch.outputMW).toBeCloseTo(-40);
    expect(phs.storage.socMWh).toBeCloseTo(140);
    expect(coal.dispatch.outputMW).toBeCloseTo(140);

    // Switch to merit dispatch: hydro (≈$7) undercuts coal (≈$34).
    phs.dispatch.mode = 'loadfollow';
    e.stepPlanning();
    expect(phs.dispatch.outputMW).toBeCloseTo(40);
    expect(coal.dispatch.outputMW).toBeCloseTo(60);
    expect(phs.storage.socMWh).toBeCloseTo(100);
  });
});

describe('profile-driven farms and loads in the planning loop', () => {
  it('wind farm capacity follows its profile; solar and demand follow the same weather', () => {
    const e = new Engine();
    planningSetup(e);
    const wind = e.addNode('wind-farm', 0, 0);
    wind.dispatch!.committedMW = 100;
    const solar = e.addNode('solar-farm', 0, 50);
    solar.dispatch!.committedMW = 100;
    const backup = addGen(e, 0, 100);
    backup.dispatch.offerPrice = 200;
    backup.dispatch.committedMW = 500;
    backup.freq.fcrEnabled = false;
    const load = addLoad(e, 100, 0);
    load.demand.demandTargetMW = 300;
    for (const n of [wind, solar, backup]) e.addLine(n.id, load.id)!.limitMW = 1000;

    const wp = e.addProfile('wind');
    const sp = e.addProfile('solar');
    const dp = e.addProfile('demand');
    wind.profile!.profileId = wp.id;
    solar.profile!.profileId = sp.id;
    load.profile!.profileId = dp.id;

    e.setMode('planning');
    e.runPlanningToEnd();
    const hist = e.planningHistory;
    expect(hist.length).toBe(168);

    // Renewable output is capped by profile availability every step.
    for (let i = 0; i < hist.length; i++) {
      const w = e.weatherFor(i);
      expect(w).toBeDefined();
      const windMW = hist[i].mwByTech.wind ?? 0;
      const solarMW = hist[i].mwByTech.solar ?? 0;
      expect(windMW).toBeLessThanOrEqual(100 + 1e-9);
      expect(solarMW).toBeLessThanOrEqual(100 + 1e-9);
      if (hist[i].hourOfDay === 0) expect(solarMW).toBe(0); // night
    }
    // Demand moved with the profile: it is not flat at 300 MW.
    const demands = hist.map((r) => r.islands[0].demandMW);
    expect(Math.max(...demands) - Math.min(...demands)).toBeGreaterThan(50);
    // Weather is recorded on the step for charts/stats.
    expect(hist[0].weather).toBeDefined();
    // The whole horizon is reproducible: same seed → same history.
    const total1 = hist.reduce((s, r) => s + r.generationMWh, 0);
    e.resetPlanningRun();
    e.runPlanningToEnd();
    const total2 = e.planningHistory.reduce((s, r) => s + r.generationMWh, 0);
    expect(total2).toBeCloseTo(total1, 6);
  });

  it('a CSV-driven load follows the imported data in planning mode', () => {
    const e = new Engine();
    planningSetup(e);
    const g = addGen(e, 0, 0);
    g.dispatch.committedMW = 300;
    g.dispatch.offerPrice = 10;
    g.freq.fcrEnabled = false;
    const load = addLoad(e, 100, 0);
    load.demand.demandTargetMW = 200; // scaling for the normalised CSV
    e.addLine(g.id, load.id)!.limitMW = 500;
    const p = e.addProfile('demand');
    p.data = parseProfileCsv('hour,mw\n0,50\n1,100\n2,25\n');
    load.profile!.profileId = p.id;
    e.setMode('planning');
    expect(load.demand.demandMW).toBeCloseTo(100); // 200 × 50/100
    e.stepPlanning();
    expect(load.demand.demandMW).toBeCloseTo(200); // 200 × 100/100
    e.stepPlanning();
    expect(load.demand.demandMW).toBeCloseTo(50); // 200 × 25/100
    e.stepPlanning();
    expect(load.demand.demandMW).toBeCloseTo(100); // wraps
  });
});

describe('schema v3: profiles, scenario and composed units persist', () => {
  it('round-trips profiles, weather scenario, attachments, dam and CSV data', () => {
    const e = new Engine();
    planningSetup(e);
    e.scenario.seed = 777;
    e.scenario.regime.latitudeDeg = -35; // southern hemisphere survives
    const dam = addDam(e);
    dam.inflow.inflowMW = 42;
    dam.storage.socMWh = 123.5;
    const wind = e.addNode('wind-farm', 0, 50);
    const load = addLoad(e, 100, 0);
    e.addLine(dam.id, load.id);
    e.addLine(wind.id, load.id);
    const wp = e.addProfile('wind');
    wp.name = 'North Sea';
    wp.wind!.ratedMps = 14;
    const dp = e.addProfile('demand');
    dp.data = parseProfileCsv('hour,mw\n0,10\n1,20\n');
    wind.profile!.profileId = wp.id;
    load.profile!.profileId = dp.id;

    const file = serializeSystem(e, 'v3 roundtrip');
    expect(file.version).toBe(3);
    const e2 = new Engine();
    loadSystem(e2, parseSystemFile(JSON.stringify(file)));

    expect(e2.scenario.seed).toBe(777);
    expect(e2.scenario.regime.latitudeDeg).toBe(-35);
    expect(e2.profiles.size).toBe(2);
    const wp2 = [...e2.profiles.values()].find((p) => p.kind === 'wind')!;
    expect(wp2.name).toBe('North Sea');
    expect(wp2.wind!.ratedMps).toBe(14);
    const dp2 = [...e2.profiles.values()].find((p) => p.kind === 'demand')!;
    expect(dp2.data!.values01).toEqual([0.5, 1]);
    const dam2 = [...e2.nodes.values()].find((n) => n.kind === 'hydro')!;
    expect(dam2.inflow!.inflowMW).toBe(42);
    expect(dam2.storage!.socMWh).toBeCloseTo(123.5);
    const wind2 = [...e2.nodes.values()].find((n) => n.kind === 'wind-farm')!;
    expect(wind2.profile!.profileId).toBe(wp2.id);

    // Re-serialization is stable (modulo savedAt).
    const file2 = serializeSystem(e2, 'v3 roundtrip');
    expect({ ...file2, meta: { ...file2.meta, savedAt: '' } }).toEqual({
      ...file,
      meta: { ...file.meta, savedAt: '' },
    });
  });

  it('new ids after a load do not collide with loaded profile ids', () => {
    const e = new Engine();
    e.addProfile('wind');
    const file = serializeSystem(e);
    const e2 = new Engine();
    loadSystem(e2, file);
    const p2 = e2.addProfile('solar');
    expect(e2.profiles.has(p2.id)).toBe(true);
    expect([...e2.profiles.keys()].filter((k) => k === p2.id).length).toBe(1);
    expect(p2.id).not.toBe([...e2.profiles.keys()][0]);
  });

  it('v1 files still load through the full chain (v1 → v2 → v3)', () => {
    const parsed = parseSystemFile(V1_FIXTURE);
    expect(parsed.version).toBe(3);
    expect(parsed.profiles).toEqual([]);
    expect(parsed.scenario.regime.latitudeDeg).toBe(52);
    const e = new Engine();
    loadSystem(e, parsed);
    // Migrated loads gain the (inert) profile trait so CSVs can drive them.
    const city = [...e.nodes.values()].find((n) => n.kind === 'load')!;
    expect(city.profile).toEqual({ profileId: null, factor: 1 });
    expect(e.mode).toBe('planning');
    expect(e.planningHistory.length).toBe(1);
  });
});
