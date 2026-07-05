import { describe, expect, it } from 'vitest';
import { DT, Engine } from '../src/sim/engine';
import type { GeneratorNode, LoadNode, StorageNode } from '../src/sim/types';

/**
 * Golden-master tests for dynamic mode.
 *
 * These capture the exact numeric behaviour of the frequency/FCR/AGC engine
 * before the dual-mode fork, as vitest snapshots. They must stay green through
 * every refactor: any diff here means existing dynamic-mode behaviour changed.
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
      .filter((n): n is GeneratorNode => n.kind === 'generator')
      .map((g) => ({
        id: g.id,
        online: g.online,
        base: r(g.baseMW),
        fcr: r(g.fcrMW),
        agc: r(g.agcMW),
        out: r(g.outputMW),
      })),
    storage: [...e.nodes.values()]
      .filter((n): n is StorageNode => n.kind === 'storage')
      .map((s) => ({ id: s.id, p: r(s.powerMW), soc: r(s.socMWh) })),
    lines: [...e.lines.values()].map((l) => ({ id: l.id, st: l.status, flow: r(l.flowMW) })),
  };
}

/** Two priced generators + storage + junction + city load (starter-scene twin). */
function buildReference(e: Engine) {
  const g1 = e.addNode('generator', -240, -80) as GeneratorNode;
  g1.name = 'Coal 1';
  g1.committedMW = 200;
  g1.offerPrice = 25;
  g1.mode = 'loadfollow';
  g1.rampRateMWs = 2;
  g1.inertiaH = 5;
  g1.fcrEnabled = true;
  g1.fcrUpMW = 15;
  g1.fcrDownMW = 15;
  const g2 = e.addNode('generator', -240, 120) as GeneratorNode;
  g2.name = 'Gas Peaker';
  g2.committedMW = 80;
  g2.offerPrice = 60;
  g2.mode = 'loadfollow';
  g2.rampRateMWs = 2;
  g2.inertiaH = 5;
  g2.fcrEnabled = true;
  g2.fcrUpMW = 10;
  g2.fcrDownMW = 10;
  const st = e.addNode('storage', 0, 180) as StorageNode;
  st.capacityMWh = 50;
  st.maxPowerMW = 40;
  st.setpointMW = 0;
  st.freqResponse = true;
  const j = e.addNode('junction', 0, 20);
  const ld = e.addNode('load', 240, 20) as LoadNode;
  ld.demandTargetMW = 180;
  ld.rampRateMWs = 3;
  ld.autoCurve = false;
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
    ld.demandTargetMW = 230; // demand step: peaker must come on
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
    const g1 = e.addNode('generator', 0, 0) as GeneratorNode;
    g1.mode = 'fixed';
    g1.committedMW = 90;
    g1.rampRateMWs = 2;
    g1.inertiaH = 5;
    g1.fcrEnabled = true;
    g1.fcrUpMW = 10;
    g1.fcrDownMW = 10;
    g1.offerPrice = 20;
    const l1 = e.addNode('load', 100, 0) as LoadNode;
    l1.demandTargetMW = 80;
    l1.rampRateMWs = 1e6;
    l1.autoCurve = false;
    const g2 = e.addNode('generator', 400, 0) as GeneratorNode;
    g2.mode = 'fixed';
    g2.committedMW = 50;
    g2.rampRateMWs = 2;
    g2.inertiaH = 4;
    g2.fcrEnabled = true;
    g2.fcrUpMW = 5;
    g2.fcrDownMW = 5;
    g2.offerPrice = 30;
    const l2 = e.addNode('load', 500, 0) as LoadNode;
    l2.demandTargetMW = 60;
    l2.rampRateMWs = 1e6;
    l2.autoCurve = false;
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
    const g = e.addNode('generator', 0, 0) as GeneratorNode;
    g.committedMW = 100;
    g.mode = 'loadfollow';
    g.offerPrice = 40;
    g.rampRateMWs = 1e6;
    g.inertiaH = 5;
    g.fcrEnabled = true;
    g.fcrUpMW = 20;
    g.fcrDownMW = 20;
    const l = e.addNode('load', 100, 0) as LoadNode;
    l.demandTargetMW = 90;
    l.rampRateMWs = 1e6;
    l.autoCurve = false;
    e.addLine(g.id, l.id)!.reactance = 0.1;
    e.balance();
    run(e, 90);
    expect(snap(e)).toMatchSnapshot();
  });

  it('storage frequency response and SoC integration', () => {
    const e = new Engine();
    const g = e.addNode('generator', 0, 0) as GeneratorNode;
    g.committedMW = 120;
    g.mode = 'loadfollow';
    g.offerPrice = 30;
    g.rampRateMWs = 1;
    g.inertiaH = 4;
    g.fcrEnabled = true;
    g.fcrUpMW = 10;
    g.fcrDownMW = 10;
    const s = e.addNode('storage', 50, 50) as StorageNode;
    s.capacityMWh = 20;
    s.maxPowerMW = 30;
    s.setpointMW = 0;
    s.freqResponse = true;
    const l = e.addNode('load', 100, 0) as LoadNode;
    l.demandTargetMW = 90;
    l.rampRateMWs = 1e6;
    l.autoCurve = false;
    e.addLine(g.id, s.id)!.reactance = 0.1;
    e.addLine(s.id, l.id)!.reactance = 0.1;
    e.balance();
    run(e, 5);
    l.demandTargetMW = 110;
    run(e, 10);
    const mid = snap(e);
    run(e, 60);
    expect([mid, snap(e)]).toMatchSnapshot();
  });
});
