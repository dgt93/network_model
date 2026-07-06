import { describe, expect, it } from 'vitest';
import { DT, Engine } from '../src/sim/engine';
import { addGen, addLoad, addStorage } from './units';

/**
 * Golden-master tests for dynamic mode.
 *
 * These capture the exact numeric behaviour of the frequency/FCR/AGC engine
 * before the dual-mode fork, as vitest snapshots. They must stay green through
 * every refactor: any diff here means existing dynamic-mode behaviour changed.
 * (The trait refactor updated the FIELD PATHS in this file to the new unit
 * model; the snapshot files are untouched — that is the proof of equivalence.)
 *
 * All scenario parameters are set explicitly (never relying on addNode
 * defaults) so later changes to defaults cannot silently alter the scenarios.
 * Offers are pinned as manual prices, since the fork introduces tech-derived
 * offers for new units.
 */

function run(e: Engine, seconds: number) {
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) e.step(DT);
}

function r(x: number): number | null {
  return Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : null;
}

/** Compact numeric summary of the whole system at the current instant. */
function snap(e: Engine) {
  return {
    t: r(e.timeS),
    islands: e.islands.map((i) => ({
      key: i.key,
      f: r(i.freqHz),
      smp: r(i.smp),
      demand: r(i.demandMW),
      supplied: r(i.suppliedMW),
      shortfall: r(i.shortfallMW),
    })),
    gens: [...e.nodes.values()]
      .filter((n) => n.kind === 'generator')
      .map((g) => ({
        id: g.id,
        online: g.online,
        base: r(g.dispatch!.baseMW),
        fcr: r(g.freq!.fcrMW),
        agc: r(g.dispatch!.agcMW),
        out: r(g.dispatch!.outputMW),
      })),
    storage: [...e.nodes.values()]
      .filter((n) => n.kind === 'storage')
      .map((s) => ({ id: s.id, p: r(s.dispatch!.outputMW), soc: r(s.storage!.socMWh) })),
    lines: [...e.lines.values()].map((l) => ({ id: l.id, st: l.status, flow: r(l.flowMW) })),
  };
}

/** Two priced generators + storage + junction + city load (starter-scene twin). */
function buildReference(e: Engine) {
  const g1 = addGen(e, -240, -80);
  g1.name = 'Coal 1';
  g1.dispatch.committedMW = 200;
  g1.dispatch.offerPrice = 25;
  g1.dispatch.mode = 'loadfollow';
  g1.dispatch.rampRateMWs = 2;
  g1.freq.inertiaH = 5;
  g1.freq.fcrEnabled = true;
  g1.freq.fcrUpMW = 15;
  g1.freq.fcrDownMW = 15;
  const g2 = addGen(e, -240, 120);
  g2.name = 'Gas Peaker';
  g2.dispatch.committedMW = 80;
  g2.dispatch.offerPrice = 60;
  g2.dispatch.mode = 'loadfollow';
  g2.dispatch.rampRateMWs = 2;
  g2.freq.inertiaH = 5;
  g2.freq.fcrEnabled = true;
  g2.freq.fcrUpMW = 10;
  g2.freq.fcrDownMW = 10;
  const st = addStorage(e, 0, 180);
  st.storage.capacityMWh = 50;
  st.storage.socMWh = 25;
  st.dispatch.committedMW = 40;
  st.dispatch.setpointMW = 0;
  st.freq.fcrEnabled = true;
  const j = e.addNode('junction', 0, 20);
  const ld = addLoad(e, 240, 20);
  ld.demand.demandTargetMW = 180;
  ld.demand.rampRateMWs = 3;
  ld.demand.autoCurve = false;
  for (const [a, b] of [
    [g1.id, j.id],
    [g2.id, j.id],
    [st.id, j.id],
  ] as const) {
    const l = e.addLine(a, b)!;
    l.limitMW = 220;
    l.reactance = 0.1;
  }
  const feeder = e.addLine(j.id, ld.id)!;
  feeder.limitMW = 250;
  feeder.reactance = 0.1;
  return { g1, g2, st, j, ld, feeder };
}

describe('golden master: dynamic mode', () => {
  it('reference scene: balance, demand step, FCR arrest, AGC recovery', () => {
    const e = new Engine();
    const { ld } = buildReference(e);
    e.balance();
    const frames: unknown[] = [snap(e)];
    run(e, 10);
    frames.push(snap(e));
    ld.demand.demandTargetMW = 230; // demand step: peaker must come on
    run(e, 5);
    frames.push(snap(e));
    run(e, 25);
    frames.push(snap(e));
    run(e, 80);
    frames.push(snap(e)); // t=120: fully restored
    expect(frames).toMatchSnapshot();
  });

  it('island split on tie trip: over- and under-frequency halves', () => {
    const e = new Engine();
    const g1 = addGen(e, 0, 0);
    g1.dispatch.mode = 'fixed';
    g1.dispatch.committedMW = 90;
    g1.dispatch.rampRateMWs = 2;
    g1.freq.inertiaH = 5;
    g1.freq.fcrEnabled = true;
    g1.freq.fcrUpMW = 10;
    g1.freq.fcrDownMW = 10;
    g1.dispatch.offerPrice = 20;
    const l1 = addLoad(e, 100, 0);
    l1.demand.demandTargetMW = 80;
    l1.demand.rampRateMWs = 1e6;
    l1.demand.autoCurve = false;
    const g2 = addGen(e, 400, 0);
    g2.dispatch.mode = 'fixed';
    g2.dispatch.committedMW = 50;
    g2.dispatch.rampRateMWs = 2;
    g2.freq.inertiaH = 4;
    g2.freq.fcrEnabled = true;
    g2.freq.fcrUpMW = 5;
    g2.freq.fcrDownMW = 5;
    g2.dispatch.offerPrice = 30;
    const l2 = addLoad(e, 500, 0);
    l2.demand.demandTargetMW = 60;
    l2.demand.rampRateMWs = 1e6;
    l2.demand.autoCurve = false;
    e.addLine(g1.id, l1.id)!.reactance = 0.1;
    e.addLine(g2.id, l2.id)!.reactance = 0.1;
    const tie = e.addLine(l1.id, l2.id)!;
    tie.reactance = 0.15;
    e.balance();
    run(e, 5);
    const frames: unknown[] = [snap(e)];
    e.tripLine(tie.id);
    run(e, 2);
    frames.push(snap(e));
    run(e, 30);
    frames.push(snap(e));
    expect(frames).toMatchSnapshot();
  });

  it('primary-only response with AGC off settles at droop offset', () => {
    const e = new Engine();
    e.agcEnabled = false;
    const g = addGen(e, 0, 0);
    g.dispatch.committedMW = 100;
    g.dispatch.mode = 'loadfollow';
    g.dispatch.offerPrice = 40;
    g.dispatch.rampRateMWs = 1e6;
    g.freq.inertiaH = 5;
    g.freq.fcrEnabled = true;
    g.freq.fcrUpMW = 20;
    g.freq.fcrDownMW = 20;
    const l = addLoad(e, 100, 0);
    l.demand.demandTargetMW = 90;
    l.demand.rampRateMWs = 1e6;
    l.demand.autoCurve = false;
    e.addLine(g.id, l.id)!.reactance = 0.1;
    e.balance();
    run(e, 90);
    expect(snap(e)).toMatchSnapshot();
  });

  it('storage frequency response and SoC integration', () => {
    const e = new Engine();
    const g = addGen(e, 0, 0);
    g.dispatch.committedMW = 120;
    g.dispatch.mode = 'loadfollow';
    g.dispatch.offerPrice = 30;
    g.dispatch.rampRateMWs = 1;
    g.freq.inertiaH = 4;
    g.freq.fcrEnabled = true;
    g.freq.fcrUpMW = 10;
    g.freq.fcrDownMW = 10;
    const s = addStorage(e, 50, 50);
    // NB: capacity shrunk below the default 25 MWh SoC on purpose — the Run-1
    // test left socMWh at its default and relied on the first-step clamp.
    s.storage.capacityMWh = 20;
    s.dispatch.committedMW = 30;
    s.dispatch.setpointMW = 0;
    s.freq.fcrEnabled = true;
    const l = addLoad(e, 100, 0);
    l.demand.demandTargetMW = 90;
    l.demand.rampRateMWs = 1e6;
    l.demand.autoCurve = false;
    e.addLine(g.id, s.id)!.reactance = 0.1;
    e.addLine(s.id, l.id)!.reactance = 0.1;
    e.balance();
    run(e, 5);
    l.demand.demandTargetMW = 110;
    run(e, 10);
    const mid = snap(e);
    run(e, 60);
    expect([mid, snap(e)]).toMatchSnapshot();
  });
});
