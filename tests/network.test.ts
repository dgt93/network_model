import { describe, expect, it } from 'vitest';
import { findIslands } from '../src/sim/network';
import type { GridNode, Line } from '../src/sim/types';

function node(id: string): GridNode {
  return { id, kind: 'junction', name: id, x: 0, y: 0, online: true };
}
function line(id: string, from: string, to: string, status: 'healthy' | 'tripped' = 'healthy'): Line {
  return { id, from, to, reactance: 0.1, limitMW: 100, status, flowMW: 0, overloadS: 0 };
}

describe('findIslands', () => {
  it('groups connected nodes into one island', () => {
    const islands = findIslands([node('a'), node('b'), node('c')], [line('l1', 'a', 'b'), line('l2', 'b', 'c')]);
    expect(islands).toHaveLength(1);
    expect(islands[0]).toEqual(['a', 'b', 'c']);
  });

  it('splits across tripped lines', () => {
    const islands = findIslands(
      [node('a'), node('b'), node('c')],
      [line('l1', 'a', 'b'), line('l2', 'b', 'c', 'tripped')],
    );
    expect(islands).toHaveLength(2);
    expect(islands).toContainEqual(['a', 'b']);
    expect(islands).toContainEqual(['c']);
  });

  it('treats isolated nodes as single-node islands', () => {
    const islands = findIslands([node('a'), node('b')], []);
    expect(islands).toHaveLength(2);
  });
});
