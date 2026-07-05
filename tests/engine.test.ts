import { describe, expect, it } from 'vitest';
import { DT, Engine } from '../src/sim/engine';
import { NOMINAL_HZ, isGenerator, type GeneratorNode, type LoadNode, type StorageNode } from '../src/sim/types';

function run(e: Engine, seconds: number) {
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) e.step(DT);
}

describe('swing dynamics', () => {
  it('integrates frequency at f0 * dP / (2*H*S)', () => {
    const e = new Engine();
    e.fcrEnabled = false;
    e.agcEnabled = false;
    const g = e.addNode('generator', 0, 0) as GeneratorNode;
    g.mode = 'fixed';
    g.committedMW = 50;
    g.inertiaH = 5;
    g.fcrEnabled = false;
    const l = e.addNode('load', 1, 0) as LoadNode;
    l.demandTargetMW = 60;
    l.rampRateMWs = 1e6;
    e.addLine(g.id, l.id);
    e.balance(); // gen at 50, load at 60 -> 10 MW deficit
    const f0 = e.islands[0].freqHz;
    expect(f0).toBeCloseTo(50);
    e.step(DT);
    // df/dt = dP * f0 / (2*H*S) = -10 * 50 / (2*5*50) = -1 Hz/s
    expect(e.islands[0].freqHz).toBeCloseTo(50 - 1 * DT, 3);
  });

  it('holds exactly 50 Hz when balanced', () => {
    const e = new Engine();
    const g = e.addNode('generator', 0, 0) as GeneratorNode;
    g.mode = 'fixed';
    g.committedMW = 80;
    const l = e.addNode('load', 1, 0) as LoadNode;
    l.demandTargetMW = 80;
    l.rampRateMWs = 1e6;
    e.addLine(g.id, l.id);
    e.balance();
    run(e, 20);
    expect(e.islands[0].freqHz).toBeCloseTo(50, 4);
  });
});

describe('FCR primary response', () => {
  it('arrests a deficit at the droop equilibrium, not at 50 Hz', () => {
    const e = new Engine();
    e.agcEnabled = false;
    // 100 MW machine offering 80 (20 reserved for FCR); 90 MW load.
    const g = e.addNode('generator', 0, 0) as GeneratorNode;
    g.committedMW = 100;
    g.fcrEnabled = true;
    g.fcrUpMW = 20;
    g.fcrDownMW = 20;
    g.rampRateMWs = 1e6;
    const l = e.addNode('load', 1, 0) as LoadNode;
    l.demandTargetMW = 90;
    l.rampRateMWs = 1e6;
    e.addLine(g.id, l.id);
    e.balance();
    run(e, 90);
    // Equilibrium: fcr(df) = -40*df must cover 10 MW minus load damping 2*df:
    // -40df - 2df = 10 -> df = -0.238 Hz
    const f = e.islands[0].freqHz;
    expect(f).toBeGreaterThan(49.7);
    expect(f).toBeLessThan(49.9);
    expect(g.baseMW).toBeCloseTo(80, 1);
    expect(g.fcrMW).toBeGreaterThan(9);
    expect(g.outputMW).toBeCloseTo(g.baseMW + g.fcrMW + g.agcMW, 6);
  });

  it('respects the FCR band clamp', () => {
    const e = new Engine();
    e.agcEnabled = false;
    const g = e.addNode('generator', 0, 0) as GeneratorNode;
    g.committedMW = 100;
    g.fcrEnabled = true;
    g.fcrUpMW = 5; // tiny band, cannot cover the 10 MW deficit
    g.fcrDownMW = 5;
    g.rampRateMWs = 1e6;
    const l = e.addNode('load', 1, 0) as LoadNode;
    l.demandTargetMW = 100; // offer cap is 95 -> 5 MW uncoverable
    l.rampRateMWs = 1e6;
    e.addLine(g.id, l.id);
    e.balance();
    run(e, 30);
    expect(g.fcrMW).toBeLessThanOrEqual(5.001);
  });
});

describe('AGC secondary restoration', () => {
  it('restores frequency to 50 Hz after a disturbance', () => {
    const e = new Engine();
    const g = e.addNode('generator', 0, 0) as GeneratorNode;
    g.committedMW = 100;
    g.mode = 'fixed';
    g.committedMW = 85;
    g.fcrEnabled = true;
    g.fcrUpMW = 0; // fixed at ceiling: only FCR-down
    g.fcrDownMW = 20;
    const bal = e.addNode('generator', 2, 0) as GeneratorNode;
    bal.mode = 'balancing';
    bal.committedMW = 50;
    bal.fcrEnabled = false;
    const l = e.addNode('load', 1, 0) as LoadNode;
    l.demandTargetMW = 95; // 10 MW deficit vs the fixed unit
    l.rampRateMWs = 1e6;
    e.addLine(g.id, l.id);
    e.addLine(bal.id, l.id);
    e.balance();
    run(e, 240);
    const f = e.islands[0].freqHz;
    expect(Math.abs(f - 50)).toBeLessThan(0.05);
    // The balancing unit's AGC component carries the deficit.
    expect(bal.agcMW).toBeGreaterThan(8);
    expect(bal.outputMW).toBeGreaterThan(8);
  });
});

describe('islanding', () => {
  it('splits into separate frequencies when the tie line trips', () => {
    const e = new Engine();
    const g1 = e.addNode('generator', 0, 0) as GeneratorNode;
    g1.mode = 'fixed';
    g1.committedMW = 85; // +5 MW surplus on its side after the split
    g1.fcrEnabled = false;
    const l1 = e.addNode('load', 1, 0) as LoadNode;
    l1.demandTargetMW = 80;
    l1.rampRateMWs = 1e6;
    const g2 = e.addNode('generator', 4, 0) as GeneratorNode;
    g2.mode = 'fixed';
    g2.committedMW = 55; // -5 MW deficit on its side
    g2.fcrEnabled = false;
    const l2 = e.addNode('load', 5, 0) as LoadNode;
    l2.demandTargetMW = 60;
    l2.rampRateMWs = 1e6;
    e.fcrEnabled = false;
    e.agcEnabled = false;
    e.addLine(g1.id, l1.id);
    e.addLine(g2.id, l2.id);
    const tie = e.addLine(l1.id, l2.id)!;
    e.balance();
    expect(e.islands.length).toBe(1);
    e.tripLine(tie.id);
    run(e, 2);
    expect(e.islands.length).toBe(2);
    const freqs = e.islands.map((i) => i.freqHz).sort((a, b) => a - b);
    // surplus island rises, deficit island falls — independently.
    expect(freqs[0]).toBeLessThan(49.95);
    expect(freqs[1]).toBeGreaterThan(50.05);
    expect(freqs[0]).not.toBeCloseTo(freqs[1], 1);
  });

  it('marks an island with no generator as de-energised', () => {
    const e = new Engine();
    const l = e.addNode('load', 0, 0) as LoadNode;
    l.demandTargetMW = 50;
    e.step(DT);
    expect(e.islands[0].energised).toBe(false);
    expect(Number.isNaN(e.islands[0].freqHz)).toBe(true);
    expect(l.servedMW).toBe(0);
  });
});

describe('protection', () => {
  it('trips a line on sustained thermal overload', () => {
    const e = new Engine();
    const g = e.addNode('generator', 0, 0) as GeneratorNode;
    g.mode = 'fixed';
    g.committedMW = 100;
    const l = e.addNode('load', 1, 0) as LoadNode;
    l.demandTargetMW = 100;
    l.rampRateMWs = 1e6;
    const line = e.addLine(g.id, l.id)!;
    line.limitMW = 60; // 100 MW flow >> 60 MW limit
    e.balance();
    run(e, 6);
    expect(line.status).toBe('tripped');
    expect(e.events.some((ev) => ev.message.includes('thermal overload'))).toBe(true);
  });

  it('trips generators on severe under-frequency', () => {
    const e = new Engine();
    e.fcrEnabled = false;
    e.agcEnabled = false;
    const g = e.addNode('generator', 0, 0) as GeneratorNode;
    g.mode = 'fixed';
    g.committedMW = 20;
    g.inertiaH = 2;
    const l = e.addNode('load', 1, 0) as LoadNode;
    l.demandTargetMW = 100; // massive deficit -> frequency collapse
    l.rampRateMWs = 1e6;
    e.addLine(g.id, l.id);
    e.balance();
    run(e, 60);
    expect(g.online).toBe(false);
    expect(e.islands[0].energised).toBe(false);
  });
});

describe('storage', () => {
  it('integrates state of charge and clamps at the limits', () => {
    const e = new Engine();
    e.fcrEnabled = false;
    e.agcEnabled = false;
    const g = e.addNode('generator', 0, 0) as GeneratorNode;
    g.committedMW = 200;
    g.rampRateMWs = 1e6;
    g.fcrEnabled = false;
    const s = e.addNode('storage', 1, 0) as StorageNode;
    s.capacityMWh = 10;
    s.socMWh = 1;
    s.maxPowerMW = 60;
    s.setpointMW = 60; // discharge hard
    s.freqResponse = false;
    const l = e.addNode('load', 2, 0) as LoadNode;
    l.demandTargetMW = 100;
    l.rampRateMWs = 1e6;
    e.addLine(g.id, s.id);
    e.addLine(s.id, l.id);
    e.balance();
    run(e, 30);
    // 60 MW for 30 s = 0.5 MWh drawn from the 1 MWh stored.
    expect(s.socMWh).toBeCloseTo(0.5, 1);
    run(e, 40); // empties after ~60s total, then output forced to 0
    expect(s.socMWh).toBeCloseTo(0, 3);
    expect(s.powerMW).toBe(0);
  });

  it('supports the definition-of-done scenario end to end', () => {
    const e = new Engine();
    // Big flexible unit, small fixed infeed, storage, junction hub, one load.
    const g1 = e.addNode('generator', 0, 0) as GeneratorNode;
    g1.committedMW = 200;
    g1.offerPrice = 25;
    const g2 = e.addNode('generator', 0, 2) as GeneratorNode;
    g2.mode = 'fixed';
    g2.committedMW = 40;
    g2.offerPrice = 55;
    const st = e.addNode('storage', 2, 2) as StorageNode;
    const j = e.addNode('junction', 1, 1);
    const ld = e.addNode('load', 2, 0) as LoadNode;
    ld.demandTargetMW = 150;
    ld.rampRateMWs = 1e6;
    const feedG1 = e.addLine(g1.id, j.id)!;
    const feedG2 = e.addLine(g2.id, j.id)!;
    const feedSt = e.addLine(st.id, j.id)!;
    const feedLoad = e.addLine(j.id, ld.id)!;
    for (const li of [feedG1, feedG2, feedSt, feedLoad]) li.limitMW = 250;
    e.balance();
    run(e, 30);
    expect(Math.abs(e.islands[0].freqHz - NOMINAL_HZ)).toBeLessThan(0.1);
    expect(e.islands[0].smp).toBe(25); // g1 partially dispatched -> marginal

    // Marginal unit re-offers: SMP follows its price without redispatch.
    g1.offerPrice = 35;
    run(e, 5);
    expect(e.islands[0].smp).toBe(35);

    // Trip the fixed unit's feeder (carrying ~40 MW): the main island dips,
    // FCR + storage arrest it, then AGC and redispatch restore 50 Hz.
    expect(Math.abs(feedG2.flowMW)).toBeGreaterThan(30);
    e.tripLine(feedG2.id);
    run(e, 3);
    const main = e.islands.find((i) => i.nodeIds.includes(ld.id))!;
    expect(main.freqHz).toBeLessThan(49.95); // visible dip
    run(e, 120);
    const recovered = e.islands.find((i) => i.nodeIds.includes(ld.id))!;
    expect(Math.abs(recovered.freqHz - NOMINAL_HZ)).toBeLessThan(0.1);
    // The surviving generator picked up the lost infeed.
    const g1after = [...e.nodes.values()].filter(isGenerator).find((gg) => gg.id === g1.id)!;
    expect(g1after.outputMW).toBeGreaterThan(140);
  });
});
