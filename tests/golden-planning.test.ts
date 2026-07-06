import { describe, expect, it } from 'vitest';
import { Engine } from '../src/sim/engine';
import { loadSystem, parseSystemFile } from '../src/sim/serialize';
import { V1_FIXTURE } from './fixtures';
import { addGen, addLoad, addStorage } from './units';

/**
 * Golden-master tests for PLANNING mode (and for loading Run-1 v1 system
 * files), captured before the trait refactor as vitest snapshots.
 *
 * Together with tests/golden.test.ts (dynamic mode) these pin the exact
 * numeric behaviour of both step paths: dispatch clearing, prices, DC flow,
 * generation mix, emissions, storage SoC trajectories and island states.
 * They must stay green through the whole refactor — the test code may follow
 * the data model (field paths), the SNAPSHOTS may not change.
 *
 * All scenario parameters are set explicitly, never relying on addNode
 * defaults.
 */

function r(x: number): number | null {
  return Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : null;
}

/** Compact numeric summary of one solved planning step + system state. */
function snapStep(e: Engine) {
  const rec = e.planningHistory[e.planningHistory.length - 1];
  return {
    i: rec.stepIndex,
    time: rec.timeISO,
    hour: rec.hourOfDay,
    weekend: rec.isWeekend,
    islands: rec.islands.map((x) => ({
      key: x.key,
      energised: x.energised,
      price: r(x.price),
      demand: r(x.demandMW),
      supplied: r(x.suppliedMW),
      unserved: r(x.unservedMW),
    })),
    mwhByTech: Object.fromEntries(
      Object.entries(rec.mwhByTech).map(([t, v]) => [t, r(v as number)]),
    ),
    genMWh: r(rec.generationMWh),
    emisT: r(rec.emissionsT),
    intensity: r(rec.carbonIntensity),
    unservedMWh: r(rec.unservedMWh),
    avgPrice: r(rec.avgPrice),
    overloads: [...rec.overloadedLineIds].sort(),
    gens: [...e.nodes.values()]
      .filter((n) => n.kind === 'generator')
      .map((g) => ({ id: g.id, online: g.online, out: r(g.dispatch!.outputMW) })),
    storage: [...e.nodes.values()]
      .filter((n) => n.kind === 'storage')
      .map((s) => ({ id: s.id, p: r(s.dispatch!.outputMW), soc: r(s.storage!.socMWh) })),
    loads: [...e.nodes.values()]
      .filter((n) => n.kind === 'load')
      .map((l) => ({ id: l.id, d: r(l.demand!.demandMW), srv: r(l.demand!.servedMW) })),
    flows: [...e.lines.values()].map((l) => ({ id: l.id, st: l.status, f: r(l.flowMW) })),
  };
}

/**
 * Multi-tech reference system: nuclear/coal/CCGT/OCGT stack, storage,
 * junction hub, two loads on a constrained feeder + a tie.
 */
function buildPlanningReference(e: Engine) {
  const nuke = addGen(e, -200, -150);
  nuke.name = 'Nuke';
  nuke.emitting.tech = 'nuclear';
  nuke.dispatch.offerPrice = null;
  nuke.dispatch.committedMW = 120;
  nuke.dispatch.mode = 'loadfollow';
  nuke.freq.fcrEnabled = false;
  nuke.freq.inertiaH = 7;
  const coal = addGen(e, -200, -50);
  coal.name = 'Coal';
  coal.emitting.tech = 'coal';
  coal.dispatch.offerPrice = null;
  coal.dispatch.committedMW = 150;
  coal.dispatch.mode = 'loadfollow';
  coal.freq.fcrEnabled = true;
  coal.freq.fcrUpMW = 10;
  coal.freq.fcrDownMW = 10;
  coal.freq.inertiaH = 6;
  const ccgt = addGen(e, -200, 50);
  ccgt.name = 'CCGT';
  ccgt.emitting.tech = 'ccgt';
  ccgt.dispatch.offerPrice = null;
  ccgt.dispatch.committedMW = 100;
  ccgt.dispatch.mode = 'loadfollow';
  ccgt.freq.fcrEnabled = false;
  ccgt.freq.inertiaH = 5;
  const ocgt = addGen(e, -200, 150);
  ocgt.name = 'Peaker';
  ocgt.emitting.tech = 'ocgt';
  ocgt.dispatch.offerPrice = null;
  ocgt.dispatch.committedMW = 60;
  ocgt.dispatch.mode = 'loadfollow';
  ocgt.freq.fcrEnabled = false;
  ocgt.freq.inertiaH = 4;
  const st = addStorage(e, 0, 150);
  st.name = 'Battery';
  st.storage.capacityMWh = 80;
  st.storage.socMWh = 40;
  st.dispatch.committedMW = 50;
  st.dispatch.setpointMW = 0;
  st.freq.fcrEnabled = true;
  const j = e.addNode('junction', 0, 0);
  const city = addLoad(e, 200, -50);
  city.name = 'City';
  city.demand.demandTargetMW = 220;
  city.demand.autoCurve = false;
  const factory = addLoad(e, 200, 100);
  factory.name = 'Factory';
  factory.demand.demandTargetMW = 60;
  factory.demand.autoCurve = false;
  for (const g of [nuke, coal, ccgt, ocgt]) {
    const l = e.addLine(g.id, j.id)!;
    l.limitMW = 250;
    l.reactance = 0.1;
  }
  const ls = e.addLine(st.id, j.id)!;
  ls.limitMW = 100;
  ls.reactance = 0.1;
  const feederCity = e.addLine(j.id, city.id)!;
  feederCity.limitMW = 260;
  feederCity.reactance = 0.1;
  const feederFactory = e.addLine(j.id, factory.id)!;
  feederFactory.limitMW = 80;
  feederFactory.reactance = 0.12;
  const tie = e.addLine(city.id, factory.id)!;
  tie.limitMW = 60;
  tie.reactance = 0.2;
  return { nuke, coal, ccgt, ocgt, st, j, city, factory, feederFactory, tie };
}

describe('golden master: planning mode', () => {
  it('week-scale scripted run: demand moves, storage cycles, carbon price flips the stack', () => {
    const e = new Engine();
    const { st, city } = buildPlanningReference(e);
    e.market.carbonPricePerT = 0;
    e.planningConfig = { stepMinutes: 60, horizon: 'week', startISO: '2026-01-05T00:00:00Z' };
    e.setMode('planning'); // solves step 0
    const frames: unknown[] = [snapStep(e)];

    // Storage discharges through the morning, charges overnight.
    st.dispatch.setpointMW = 30;
    e.stepPlanning();
    frames.push(snapStep(e));
    e.stepPlanning();
    e.stepPlanning(); // battery has now discharged 90 MWh-worth of setpoint intent
    frames.push(snapStep(e));

    st.dispatch.setpointMW = -40; // pump it back up
    e.stepPlanning();
    frames.push(snapStep(e));

    // Evening peak: peaker must run, price jumps to OCGT margin.
    st.dispatch.setpointMW = 0;
    city.demand.demandTargetMW = 330;
    e.stepPlanning();
    frames.push(snapStep(e));

    // Scarcity: beyond the whole stack — VOLL and unserved energy.
    city.demand.demandTargetMW = 520;
    e.stepPlanning();
    frames.push(snapStep(e));

    // Carbon price reorders coal vs CCGT mid-run.
    city.demand.demandTargetMW = 250;
    e.market.carbonPricePerT = 100;
    e.stepPlanning();
    frames.push(snapStep(e));

    // 30-minute steps scale energy accounting.
    const e2 = new Engine();
    buildPlanningReference(e2);
    e2.planningConfig = { stepMinutes: 30, horizon: 'day', startISO: '2026-01-10T00:00:00Z' }; // a Saturday
    e2.setMode('planning');
    frames.push(snapStep(e2));

    expect(frames).toMatchSnapshot();
  });

  it('constrained feeder reports overload violations without tripping', () => {
    const e = new Engine();
    const { factory, feederFactory, tie } = buildPlanningReference(e);
    e.setMode('planning');
    factory.demand.demandTargetMW = 160; // feeder limit 80 + tie limit 60 < 160
    e.stepPlanning();
    const rec = e.planningHistory[1];
    expect(rec.overloadedLineIds.length).toBeGreaterThan(0);
    expect(feederFactory.status).toBe('healthy');
    expect(tie.status).toBe('healthy');
    expect(snapStep(e)).toMatchSnapshot();
  });

  it('manual tie trip islands the factory dark; reclose re-energises it', () => {
    const e = new Engine();
    const { factory, feederFactory, tie } = buildPlanningReference(e);
    e.setMode('planning');
    e.tripLine(feederFactory.id);
    e.tripLine(tie.id);
    e.stepPlanning();
    const frames: unknown[] = [snapStep(e)];
    expect(factory.demand.servedMW).toBe(0);
    e.recloseLine(tie.id);
    e.stepPlanning();
    frames.push(snapStep(e));
    expect(frames).toMatchSnapshot();
  });

  it('mode handoff planning → dynamic lands on the dispatched operating point', () => {
    const e = new Engine();
    buildPlanningReference(e);
    e.setMode('planning');
    e.stepPlanning();
    e.stepPlanning();
    e.setMode('dynamic');
    // Dynamic re-balance at nominal; hold for 10 s of physics.
    for (let i = 0; i < 100; i++) e.step(0.1);
    const isl = e.islands[0];
    expect(r(isl.freqHz)).toBeCloseTo(50, 3);
    expect({
      smp: r(isl.smp),
      demand: r(isl.demandMW),
      supplied: r(isl.suppliedMW),
      gens: [...e.nodes.values()]
        .filter((n) => n.kind === 'generator')
        .map((g) => ({ id: g.id, out: r(g.dispatch!.outputMW) })),
      storage: [...e.nodes.values()]
        .filter((n) => n.kind === 'storage')
        .map((s) => ({ id: s.id, soc: r(s.storage!.socMWh) })),
    }).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------- v1 fixture

describe('golden master: Run-1 v1 system file', () => {
  it('loads and behaves identically (planning steps + dynamic balance)', () => {
    const e = new Engine();
    loadSystem(e, parseSystemFile(V1_FIXTURE));
    // Entered planning mode from the file; step 0 already solved.
    expect(e.mode).toBe('planning');
    const frames: unknown[] = [snapStep(e)];
    e.stepPlanning();
    frames.push(snapStep(e));
    // Hand off to dynamic and hold 5 s.
    e.setMode('dynamic');
    for (let i = 0; i < 50; i++) e.step(0.1);
    frames.push({
      f: r(e.islands.find((i) => i.energised)?.freqHz ?? NaN),
      smp: r(e.islands.find((i) => i.energised)?.smp ?? 0),
      gens: [...e.nodes.values()]
        .filter((n) => n.kind === 'generator')
        .map((g) => ({ id: g.id, online: g.online, out: r(g.dispatch!.outputMW) })),
      storage: [...e.nodes.values()]
        .filter((n) => n.kind === 'storage')
        .map((s) => ({ id: s.id, p: r(s.dispatch!.outputMW), soc: r(s.storage!.socMWh) })),
      loads: [...e.nodes.values()]
        .filter((n) => n.kind === 'load')
        .map((l) => ({ id: l.id, srv: r(l.demand!.servedMW) })),
    });
    expect(frames).toMatchSnapshot();
  });
});
