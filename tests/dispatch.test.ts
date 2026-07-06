import { describe, expect, it } from 'vitest';
import { meritDispatch } from '../src/sim/dispatch';
import { VOLL, type DispatchMode, type Unit } from '../src/sim/types';

let seq = 0;
interface GenOpts {
  committedMW: number;
  offerPrice: number;
  mode?: DispatchMode;
  online?: boolean;
  fcrEnabled?: boolean;
  fcrUpMW?: number;
  fcrDownMW?: number;
}
function gen(opts: GenOpts): Unit {
  return {
    id: `g${++seq}`,
    kind: 'generator',
    name: `G${seq}`,
    x: 0,
    y: 0,
    online: opts.online ?? true,
    dispatch: {
      mode: opts.mode ?? 'loadfollow',
      committedMW: opts.committedMW,
      offerPrice: opts.offerPrice,
      rampRateMWs: 5,
      setpointMW: 0,
      baseTargetMW: 0,
      baseMW: 0,
      agcMW: 0,
      outputMW: 0,
    },
    freq: {
      fcrEnabled: opts.fcrEnabled ?? false,
      fcrUpMW: opts.fcrUpMW ?? 0,
      fcrDownMW: opts.fcrDownMW ?? 0,
      inertiaH: 5,
      fcrMW: 0,
    },
    emitting: { tech: 'ccgt' },
  };
}

describe('meritDispatch', () => {
  it('dispatches cheapest first and sets SMP to the marginal offer', () => {
    const cheap = gen({ committedMW: 100, offerPrice: 20 });
    const dear = gen({ committedMW: 100, offerPrice: 60 });
    const r = meritDispatch([dear, cheap], 150);
    expect(r.targets.get(cheap.id)).toBeCloseTo(100);
    expect(r.targets.get(dear.id)).toBeCloseTo(50);
    expect(r.smp).toBe(60);
    expect(r.shortfallMW).toBeCloseTo(0);
  });

  it('leaves the expensive unit off when demand is low', () => {
    const cheap = gen({ committedMW: 100, offerPrice: 20 });
    const dear = gen({ committedMW: 100, offerPrice: 60 });
    const r = meritDispatch([cheap, dear], 80);
    expect(r.targets.get(cheap.id)).toBeCloseTo(80);
    expect(r.targets.get(dear.id)).toBeCloseTo(0);
    expect(r.smp).toBe(20);
  });

  it('treats fixed units as price-insensitive must-run', () => {
    const fixed = gen({ committedMW: 50, offerPrice: 999, mode: 'fixed' });
    const flex = gen({ committedMW: 100, offerPrice: 30 });
    const r = meritDispatch([fixed, flex], 120);
    expect(r.targets.get(fixed.id)).toBeCloseTo(50);
    expect(r.targets.get(flex.id)).toBeCloseTo(70);
    expect(r.smp).toBe(30); // the fixed unit's price never sets SMP
  });

  it('dispatches merchant units all-or-nothing', () => {
    const merchant = gen({ committedMW: 100, offerPrice: 10, mode: 'merchant' });
    const flex = gen({ committedMW: 100, offerPrice: 40 });
    // Residual 60 < merchant's 100: merchant stays off, flexible unit covers it.
    const r = meritDispatch([merchant, flex], 60);
    expect(r.targets.get(merchant.id)).toBeCloseTo(0);
    expect(r.targets.get(flex.id)).toBeCloseTo(60);
    // Residual 130 >= 100: merchant runs whole.
    const r2 = meritDispatch([merchant, flex], 130);
    expect(r2.targets.get(merchant.id)).toBeCloseTo(100);
    expect(r2.targets.get(flex.id)).toBeCloseTo(30);
  });

  it('keeps balancing units out of the energy market', () => {
    const bal = gen({ committedMW: 100, offerPrice: 5, mode: 'balancing' });
    const flex = gen({ committedMW: 100, offerPrice: 40 });
    const r = meritDispatch([bal, flex], 80);
    expect(r.targets.get(bal.id)).toBeCloseTo(0);
    expect(r.targets.get(flex.id)).toBeCloseTo(80);
  });

  it('carves FCR-up reserve out of the energy offer', () => {
    const g = gen({ committedMW: 100, offerPrice: 25, fcrEnabled: true, fcrUpMW: 20, fcrDownMW: 20 });
    const r = meritDispatch([g], 100);
    expect(r.targets.get(g.id)).toBeCloseTo(80);
    expect(r.shortfallMW).toBeCloseTo(20);
  });

  it('prices scarcity at VOLL', () => {
    const g = gen({ committedMW: 50, offerPrice: 30 });
    const r = meritDispatch([g], 90);
    expect(r.shortfallMW).toBeCloseTo(40);
    expect(r.smp).toBe(VOLL);
  });

  it('ignores offline units', () => {
    const dead = gen({ committedMW: 100, offerPrice: 1, online: false });
    const alive = gen({ committedMW: 100, offerPrice: 50 });
    const r = meritDispatch([dead, alive], 60);
    expect(r.targets.get(dead.id)).toBeCloseTo(0);
    expect(r.targets.get(alive.id)).toBeCloseTo(60);
    expect(r.smp).toBe(50);
  });

  it('caps offered capacity through the capOf hook (profile availability)', () => {
    const g = gen({ committedMW: 100, offerPrice: 20 });
    const r = meritDispatch([g], 90, undefined, () => 40);
    expect(r.targets.get(g.id)).toBeCloseTo(40);
    expect(r.shortfallMW).toBeCloseTo(50);
    expect(r.smp).toBe(VOLL);
  });
});
