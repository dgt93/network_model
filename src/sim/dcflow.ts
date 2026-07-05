import type { Line } from './types';

/**
 * DC power flow for one island.
 *
 * B' theta = P with one reference bus (theta = 0), where B' is built from line
 * susceptances b = 1/x. Injections rarely sum to zero mid-transient (that
 * residual is what drives frequency), so the mismatch is removed with a
 * distributed slack before solving: subtracted pro-rata from the given slack
 * weights (generator inertia by default), which approximates the physical
 * reality that inertia of the machines absorbs the imbalance.
 *
 * Returns flows in MW keyed by line id, positive from -> to. Parallel lines
 * between the same pair of buses are each solved with their own susceptance.
 */
export function solveDcFlow(
  nodeIds: string[],
  injectionsMW: Map<string, number>,
  slackWeights: Map<string, number>,
  lines: Line[],
): Map<string, number> {
  const flows = new Map<string, number>();
  const active = lines.filter(
    (l) => l.status === 'healthy' && nodeIds.includes(l.from) && nodeIds.includes(l.to) && l.from !== l.to,
  );
  if (nodeIds.length < 2 || active.length === 0) {
    for (const l of active) flows.set(l.id, 0);
    return flows;
  }

  // Distributed slack: remove the net mismatch.
  const mismatch = nodeIds.reduce((s, id) => s + (injectionsMW.get(id) ?? 0), 0);
  let wSum = 0;
  for (const id of nodeIds) wSum += slackWeights.get(id) ?? 0;
  const inj = new Map<string, number>();
  for (const id of nodeIds) {
    const w = wSum > 0 ? (slackWeights.get(id) ?? 0) / wSum : 1 / nodeIds.length;
    inj.set(id, (injectionsMW.get(id) ?? 0) - mismatch * w);
  }

  // Index buses; last bus is the angle reference.
  const idx = new Map<string, number>();
  nodeIds.forEach((id, i) => idx.set(id, i));
  const n = nodeIds.length;
  const ref = n - 1;

  // Build reduced B matrix and injection vector (reference row/col removed).
  const dim = n - 1;
  const B: number[][] = Array.from({ length: dim }, () => new Array(dim).fill(0));
  const P = new Array(dim).fill(0);
  for (let i = 0; i < dim; i++) P[i] = inj.get(nodeIds[i]) ?? 0;
  for (const l of active) {
    const b = 1 / Math.max(l.reactance, 1e-6);
    const i = idx.get(l.from)!;
    const j = idx.get(l.to)!;
    if (i !== ref) B[i][i] += b;
    if (j !== ref) B[j][j] += b;
    if (i !== ref && j !== ref) {
      B[i][j] -= b;
      B[j][i] -= b;
    }
  }

  const theta = solveLinear(B, P);
  if (!theta) {
    // Singular system (e.g. disconnected input, which shouldn't happen for a
    // true island) — report zero flows rather than NaN-poisoning the UI.
    for (const l of active) flows.set(l.id, 0);
    return flows;
  }
  const angle = (i: number) => (i === ref ? 0 : theta[i]);
  for (const l of active) {
    const b = 1 / Math.max(l.reactance, 1e-6);
    flows.set(l.id, b * (angle(idx.get(l.from)!) - angle(idx.get(l.to)!)));
  }
  return flows;
}

/** Gaussian elimination with partial pivoting. Returns null if singular. */
export function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  if (n === 0) return [];
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    for (let r = col + 1; r < n; r++) {
      const f = M[r][col] / M[col][col];
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let c = r + 1; c < n; c++) s -= M[r][c] * x[c];
    x[r] = s / M[r][r];
  }
  return x;
}
