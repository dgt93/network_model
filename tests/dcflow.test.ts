import { describe, expect, it } from 'vitest';
import { solveDcFlow, solveLinear } from '../src/sim/dcflow';
import type { Line } from '../src/sim/types';

function line(id: string, from: string, to: string, reactance: number, limitMW = 999): Line {
  return { id, from, to, reactance, limitMW, status: 'healthy', flowMW: 0, overloadS: 0 };
}

describe('solveLinear', () => {
  it('solves a 2x2 system', () => {
    const x = solveLinear([[2, 1], [1, 3]], [5, 10]);
    expect(x![0]).toBeCloseTo(1);
    expect(x![1]).toBeCloseTo(3);
  });
  it('returns null for singular systems', () => {
    expect(solveLinear([[1, 1], [2, 2]], [1, 2])).toBeNull();
  });
});

describe('solveDcFlow', () => {
  it('sends injection across a single line', () => {
    const flows = solveDcFlow(
      ['a', 'b'],
      new Map([['a', 50], ['b', -50]]),
      new Map([['a', 1]]),
      [line('l1', 'a', 'b', 0.1)],
    );
    expect(flows.get('l1')).toBeCloseTo(50);
  });

  it('splits flow across parallel paths by susceptance', () => {
    // a->b direct (x=0.2) vs a->c->b (x=0.1+0.1=0.2): equal split.
    const flows = solveDcFlow(
      ['a', 'b', 'c'],
      new Map([['a', 90], ['b', -90], ['c', 0]]),
      new Map([['a', 1]]),
      [line('l1', 'a', 'b', 0.2), line('l2', 'a', 'c', 0.1), line('l3', 'c', 'b', 0.1)],
    );
    expect(flows.get('l1')).toBeCloseTo(45);
    expect(flows.get('l2')).toBeCloseTo(45);
    expect(flows.get('l3')).toBeCloseTo(45);
  });

  it('favours the lower-reactance path', () => {
    // direct x=0.1 vs series path x=0.3 -> 3:1 split
    const flows = solveDcFlow(
      ['a', 'b', 'c'],
      new Map([['a', 80], ['b', -80], ['c', 0]]),
      new Map([['a', 1]]),
      [line('l1', 'a', 'b', 0.1), line('l2', 'a', 'c', 0.15), line('l3', 'c', 'b', 0.15)],
    );
    expect(flows.get('l1')).toBeCloseTo(60);
    expect(flows.get('l2')).toBeCloseTo(20);
  });

  it('removes imbalance via the weighted distributed slack', () => {
    // 10 MW surplus at "a" (the only slack machine) is absorbed there.
    const flows = solveDcFlow(
      ['a', 'b'],
      new Map([['a', 60], ['b', -50]]),
      new Map([['a', 1]]),
      [line('l1', 'a', 'b', 0.1)],
    );
    expect(flows.get('l1')).toBeCloseTo(50);
  });

  it('routes junction-hub flows correctly', () => {
    // gen(100) -> junction -> load(100): both lines carry 100 MW.
    const flows = solveDcFlow(
      ['g', 'j', 'd'],
      new Map([['g', 100], ['j', 0], ['d', -100]]),
      new Map([['g', 1]]),
      [line('l1', 'g', 'j', 0.1), line('l2', 'j', 'd', 0.1)],
    );
    expect(flows.get('l1')).toBeCloseTo(100);
    expect(flows.get('l2')).toBeCloseTo(100);
  });

  it('ignores tripped lines', () => {
    const dead = line('l2', 'a', 'b', 0.1);
    dead.status = 'tripped';
    const flows = solveDcFlow(
      ['a', 'b'],
      new Map([['a', 30], ['b', -30]]),
      new Map([['a', 1]]),
      [line('l1', 'a', 'b', 0.1), dead],
    );
    expect(flows.get('l1')).toBeCloseTo(30);
    expect(flows.has('l2')).toBe(false);
  });
});
