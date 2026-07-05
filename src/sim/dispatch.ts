import { VOLL, type GeneratorNode } from './types';

/**
 * Effective offer resolver: maps a generator to its offer price ($/MWh).
 * The default uses the manual override directly (0 if unset); the engine
 * passes a resolver that falls back to tech-derived marginal cost.
 */
export type OfferFn = (g: GeneratorNode) => number;
const rawOffer: OfferFn = (g) => g.offerPrice ?? 0;

export interface DispatchResult {
  /** Base-point instruction per generator id (MW). */
  targets: Map<string, number>;
  /** System marginal price for the island ($/MWh). */
  smp: number;
  /** Demand the offer stack could not cover (MW). */
  shortfallMW: number;
}

/**
 * Merit-order clearing for one island.
 *
 * demandMW is the residual energy demand the generators must meet: island load
 * plus storage charging minus storage discharging.
 *
 * Mode semantics:
 *  - fixed:      self-scheduled at committedMW, price-insensitive, never marginal.
 *  - loadfollow: offered into the stack, partially dispatchable (sets SMP when marginal).
 *  - merchant:   offered into the stack all-or-nothing — runs at full committed
 *                MW or not at all; its lumpiness can leave small imbalances for
 *                FCR/AGC to absorb, which is deliberate.
 *  - balancing:  withheld from the energy market; base point 0, moves on AGC only.
 *
 * Generators with FCR enabled have their FCR-up band carved out of the
 * capacity offered for energy, so primary reserve headroom actually exists.
 */
export function meritDispatch(
  gens: GeneratorNode[],
  demandMW: number,
  offerOf: OfferFn = rawOffer,
): DispatchResult {
  const targets = new Map<string, number>();
  const online = gens.filter((g) => g.online);
  for (const g of gens) targets.set(g.id, 0);

  let residual = demandMW;
  for (const g of online) {
    if (g.mode === 'fixed') {
      targets.set(g.id, g.committedMW);
      residual -= g.committedMW;
    }
  }

  const energyCap = (g: GeneratorNode) =>
    Math.max(0, g.committedMW - (g.fcrEnabled ? g.fcrUpMW : 0));

  const stack = online
    .filter((g) => g.mode === 'loadfollow' || g.mode === 'merchant')
    .sort((a, b) => offerOf(a) - offerOf(b) || a.id.localeCompare(b.id));

  let smp = 0;
  let anyDispatched = false;
  for (const g of stack) {
    if (residual <= 1e-9) break;
    const cap = energyCap(g);
    if (cap <= 0) continue;
    const take = g.mode === 'merchant' ? (residual >= cap ? cap : 0) : Math.min(cap, residual);
    if (take > 0) {
      targets.set(g.id, take);
      residual -= take;
      smp = offerOf(g);
      anyDispatched = true;
    }
  }

  const shortfallMW = Math.max(0, residual);
  if (shortfallMW > 1e-6) {
    smp = VOLL;
  } else if (!anyDispatched) {
    // Fixed/self-scheduled generation alone covers demand: price floors at the
    // cheapest available offer, or zero if there is no offer stack.
    smp = stack.length ? Math.min(...stack.map(offerOf)) : 0;
    if (demandMW <= 1e-9) smp = 0;
  }
  return { targets, smp, shortfallMW };
}

/**
 * Cumulative supply stack for the merit-order chart:
 * segments ordered by price with cumulative MW start/end.
 */
export interface MeritSegment {
  genId: string;
  name: string;
  tech: GeneratorNode['tech'];
  price: number;
  fromMW: number;
  toMW: number;
  dispatchedMW: number;
}

export function meritStack(gens: GeneratorNode[], offerOf: OfferFn = rawOffer): MeritSegment[] {
  const online = gens
    .filter((g) => g.online && g.mode !== 'balancing')
    .sort((a, b) => offerOf(a) - offerOf(b) || a.id.localeCompare(b.id));
  const segs: MeritSegment[] = [];
  let cum = 0;
  for (const g of online) {
    const cap = g.mode === 'fixed' ? g.committedMW : Math.max(0, g.committedMW - (g.fcrEnabled ? g.fcrUpMW : 0));
    if (cap <= 0) continue;
    segs.push({
      genId: g.id,
      name: g.name,
      tech: g.tech,
      price: g.mode === 'fixed' ? 0 : offerOf(g),
      fromMW: cum,
      toMW: cum + cap,
      dispatchedMW: g.baseTargetMW,
    });
    cum += cap;
  }
  // Fixed units price-insensitive: show them first at price 0.
  segs.sort((a, b) => a.price - b.price);
  let c = 0;
  for (const s of segs) {
    const w = s.toMW - s.fromMW;
    s.fromMW = c;
    s.toMW = c + w;
    c += w;
  }
  return segs;
}
