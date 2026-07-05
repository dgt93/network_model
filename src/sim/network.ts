import type { GridNode, Line } from './types';

/**
 * Connected components over healthy lines. Each component is an electrical
 * island with its own frequency, dispatch and price.
 */
export function findIslands(nodes: GridNode[], lines: Line[]): string[][] {
  const adj = new Map<string, string[]>();
  for (const n of nodes) adj.set(n.id, []);
  for (const l of lines) {
    if (l.status !== 'healthy') continue;
    if (!adj.has(l.from) || !adj.has(l.to)) continue;
    adj.get(l.from)!.push(l.to);
    adj.get(l.to)!.push(l.from);
  }
  const seen = new Set<string>();
  const islands: string[][] = [];
  for (const n of nodes) {
    if (seen.has(n.id)) continue;
    const stack = [n.id];
    seen.add(n.id);
    const members: string[] = [];
    while (stack.length) {
      const id = stack.pop()!;
      members.push(id);
      for (const nb of adj.get(id) ?? []) {
        if (!seen.has(nb)) {
          seen.add(nb);
          stack.push(nb);
        }
      }
    }
    members.sort();
    islands.push(members);
  }
  return islands;
}
