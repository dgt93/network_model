import { describe, expect, it } from 'vitest';
import { DT, Engine } from '../src/sim/engine';
import { NOMINAL_HZ, isMarketUnit } from '../src/sim/types';
import { addGen, addLoad, addStorage } from './units';

function run(e: Engine, seconds: number) {
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) e.step(DT);
}

describe('swing dynamics', () => {
  it('integrates frequency at f0 * dP / (2*H*S)', () => {
    const e = new Engine();
    e.fcrEnabled = false;
    e.agcEnabled = false;
    const g = addGen(e, 0, 0);
    g.dispatch.mode = 'fixed';
    g.dispatch.committedMW = 50;
    g.freq.inertiaH = 5;
    g.freq.fcrEnabled = false;
    const l = addLoad(e, 1, 0);
    l.demand.demandTargetMW = 60;
    l.demand.rampRateMWs = 1e6;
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
    const g = addGen(e, 0, 0);
    g.dispatch.mode = 'fixed';
    g.dispatch.committedMW = 80;
    const l = addLoad(e, 1, 0);
    l.demand.demandTargetMW = 80;
    l.demand.rampRateMWs = 1e6;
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
    const g = addGen(e, 0, 0);
    g.dispatch.committedMW = 100;
    g.freq.fcrEnabled = true;
    g.freq.fcrUpMW = 20;
    g.freq.fcrDownMW = 20;
    g.dispatch.rampRateMWs = 1e6;
    const l = addLoad(e, 1, 0);
    l.demand.demandTargetMW = 90;
    l.demand.rampRateMWs = 1e6;
    e.addLine(g.id, l.id);
    e.balance();
    run(e, 90);
    // Equilibrium: fcr(df) = -40*df must cover 10 MW minus load damping 2*df:
    // -40df - 2df = 10 -> df = -0.238 Hz
    const f = e.islands[0].freqHz;
    expect(f).toBeGreaterThan(49.7);
    expect(f).toBeLessThan(49.9);
    expect(g.dispatch.baseMW).toBeCloseTo(80, 1);
    expect(g.freq.fcrMW).toBeGreaterThan(9);
    expect(g.dispatch.outputMW).toBeCloseTo(g.dispatch.baseMW + g.freq.fcrMW + g.dispatch.agcMW, 6);
  });

  it('respects the FCR band clamp', () => {
    const e = new Engine();
    e.agcEnabled = false;
    const g = addGen(e, 0, 0);
    g.dispatch.committedMW = 100;
    g.freq.fcrEnabled = true;
    g.freq.fcrUpMW = 5; // tiny band, cannot cover the 10 MW deficit
    g.freq.fcrDownMW = 5;
    g.dispatch.rampRateMWs = 1e6;
    const l = addLoad(e, 1, 0);
    l.demand.demandTargetMW = 100; // offer cap is 95 -> 5 MW uncoverable
    l.demand.rampRateMWs = 1e6;
    e.addLine(g.id, l.id);
    e.balance();
    run(e, 30);
    expect(g.freq.fcrMW).toBeLessThanOrEqual(5.001);
  });
});

describe('AGC secondary restoration', () => {
  it('restores frequency to 50 Hz after a disturbance', () => {
    const e = new Engine();
    const g = addGen(e, 0, 0);
    g.dispatch.mode = 'fixed';
    g.dispatch.committedMW = 85;
    g.freq.fcrEnabled = true;
    g.freq.fcrUpMW = 0; // fixed at ceiling: only FCR-down
    g.freq.fcrDownMW = 20;
    const bal = addGen(e, 2, 0);
    bal.dispatch.mode = 'balancing';
    bal.dispatch.committedMW = 50;
    bal.freq.fcrEnabled = false;
    const l = addLoad(e, 1, 0);
    l.demand.demandTargetMW = 95; // 10 MW deficit vs the fixed unit
    l.demand.rampRateMWs = 1e6;
    e.addLine(g.id, l.id);
    e.addLine(bal.id, l.id);
    e.balance();
    run(e, 240);
    const f = e.islands[0].freqHz;
    expect(Math.abs(f - 50)).toBeLessThan(0.05);
    // The balancing unit's AGC component carries the deficit.
    expect(bal.dispatch.agcMW).toBeGreaterThan(8);
    expect(bal.dispatch.outputMW).toBeGreaterThan(8);
  });
});

describe('islanding', () => {
  it('splits into separate frequencies when the tie line trips', () => {
    const e = new Engine();
    const g1 = addGen(e, 0, 0);
    g1.dispatch.mode = 'fixed';
    g1.dispatch.committedMW = 85; // +5 MW surplus on its side after the split
    g1.freq.fcrEnabled = false;
    const l1 = addLoad(e, 1, 0);
    l1.demand.demandTargetMW = 80;
    l1.demand.rampRateMWs = 1e6;
    const g2 = addGen(e, 4, 0);
    g2.dispatch.mode = 'fixed';
    g2.dispatch.committedMW = 55; // -5 MW deficit on its side
    g2.freq.fcrEnabled = false;
    const l2 = addLoad(e, 5, 0);
    l2.demand.demandTargetMW = 60;
    l2.demand.rampRateMWs = 1e6;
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
    const l = addLoad(e, 0, 0);
    l.demand.demandTargetMW = 50;
    e.step(DT);
    expect(e.islands[0].energised).toBe(false);
    expect(Number.isNaN(e.islands[0].freqHz)).toBe(true);
    expect(l.demand.servedMW).toBe(0);
  });
});

describe('protection', () => {
  it('trips a line on sustained thermal overload', () => {
    const e = new Engine();
    const g = addGen(e, 0, 0);
    g.dispatch.mode = 'fixed';
    g.dispatch.committedMW = 100;
    const l = addLoad(e, 1, 0);
    l.demand.demandTargetMW = 100;
    l.demand.rampRateMWs = 1e6;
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
    const g = addGen(e, 0, 0);
    g.dispatch.mode = 'fixed';
    g.dispatch.committedMW = 20;
    g.freq.inertiaH = 2;
    const l = addLoad(e, 1, 0);
    l.demand.demandTargetMW = 100; // massive deficit -> frequency collapse
    l.demand.rampRateMWs = 1e6;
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
    const g = addGen(e, 0, 0);
    g.dispatch.committedMW = 200;
    g.dispatch.rampRateMWs = 1e6;
    g.freq.fcrEnabled = false;
    const s = addStorage(e, 1, 0);
    s.storage.capacityMWh = 10;
    s.storage.socMWh = 1;
    s.dispatch.committedMW = 60;
    s.dispatch.setpointMW = 60; // discharge hard
    s.freq.fcrEnabled = false;
    const l = addLoad(e, 2, 0);
    l.demand.demandTargetMW = 100;
    l.demand.rampRateMWs = 1e6;
    e.addLine(g.id, s.id);
    e.addLine(s.id, l.id);
    e.balance();
    run(e, 30);
    // 60 MW for 30 s = 0.5 MWh drawn from the 1 MWh stored.
    expect(s.storage.socMWh).toBeCloseTo(0.5, 1);
    run(e, 40); // empties after ~60s total, then output forced to 0
    expect(s.storage.socMWh).toBeCloseTo(0, 3);
    expect(s.dispatch.outputMW).toBe(0);
  });

  it('supports the definition-of-done scenario end to end', () => {
    const e = new Engine();
    // Big flexible unit, small fixed infeed, storage, junction hub, one load.
    const g1 = addGen(e, 0, 0);
    g1.dispatch.committedMW = 200;
    g1.dispatch.offerPrice = 25;
    const g2 = addGen(e, 0, 2);
    g2.dispatch.mode = 'fixed';
    g2.dispatch.committedMW = 40;
    g2.dispatch.offerPrice = 55;
    const st = addStorage(e, 2, 2);
    const j = e.addNode('junction', 1, 1);
    const ld = addLoad(e, 2, 0);
    ld.demand.demandTargetMW = 150;
    ld.demand.rampRateMWs = 1e6;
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
    g1.dispatch.offerPrice = 35;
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
    const g1after = [...e.nodes.values()].filter(isMarketUnit).find((gg) => gg.id === g1.id)!;
    expect(g1after.dispatch.outputMW).toBeGreaterThan(140);
  });
});
