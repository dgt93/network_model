import type { TechType } from './tech';
import { VOLL, type Unit } from './types';

/**
 * Effective offer resolver: maps a market unit to its offer price ($/MWh).
 * The default uses the manual override directly (0 if unset); the engine
 * passes a resolver that falls back to tech-derived marginal cost.
 */
export type OfferFn = (u: Unit) => number;
const rawOffer: OfferFn = (u) => u.dispatch?.offerPrice ?? 0;

export interface DispatchResult {
  /** Base-point instruction per unit id (MW). */
  targets: Map<string, number>;
  /** System marginal price for the island ($/MWh). */
  smp: number;
  /** Demand the offer stack could not cover (MW). */
  shortfallMW: number;
}

/**
 * Merit-order clearing for one island, over the island's MARKET units (any
 * unit with the dispatchable trait in a non-setpoint mode).
 *
 * demandMW is the residual energy demand the market must meet: island load
 * plus setpoint-unit charging minus setpoint-unit discharging.
 *
 * Mode semantics:
 *  - fixed:      self-scheduled at committedMW, price-insensitive, never marginal.
 *  - loadfollow: offered into the stack, partially dispatchable (sets SMP when marginal).
 *  - merchant:   offered into the stack all-or-nothing — runs at full committed
 *                MW or not at all; its lumpiness can leave small imbalances for
 *                FCR/AGC to absorb, which is deliberate.
 *  - balancing:  withheld from the energy market; base point 0, moves on AGC only.
 *
 * Units with FCR enabled have their FCR-up band carved out of the capacity
 * offered for energy, so primary reserve headroom actually exists.
 *
 * `capOf` optionally overrides the offered capacity per unit (profile-driven
 * availability, storage energy limits); default is the full committedMW.
 */
export function meritDispatch(
  units: Unit[],
  demandMW: number,
  offerOf: OfferFn = rawOffer,
  capOf: (u: Unit) => number = (u) => u.dispatch?.committedMW ?? 0,
): DispatchResult {
  const targets = new Map<string, number>();
  const online = units.filter((u) => u.online && u.dispatch);
  for (const u of units) targets.set(u.id, 0);

  let residual = demandMW;
  for (const u of online) {
    if (u.dispatch!.mode === 'fixed') {
      const cap = capOf(u);
      targets.set(u.id, cap);
      residual -= cap;
    }
  }

  const energyCap = (u: Unit) =>
    Math.max(0, capOf(u) - (u.freq?.fcrEnabled ? (u.freq.fcrUpMW ?? 0) : 0));

  const stack = online
    .filter((u) => u.dispatch!.mode === 'loadfollow' || u.dispatch!.mode === 'merchant')
    .sort((a, b) => offerOf(a) - offerOf(b) || a.id.localeCompare(b.id));

  let smp = 0;
  let anyDispatched = false;
  for (const u of stack) {
    if (residual <= 1e-9) break;
    const cap = energyCap(u);
    if (cap <= 0) continue;
    const take =
      u.dispatch!.mode === 'merchant' ? (residual >= cap ? cap : 0) : Math.min(cap, residual);
    if (take > 0) {
      targets.set(u.id, take);
      residual -= take;
      smp = offerOf(u);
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
  tech: TechType | null;
  price: number;
  fromMW: number;
  toMW: number;
  dispatchedMW: number;
}

export function meritStack(
  units: Unit[],
  offerOf: OfferFn = rawOffer,
  capOf: (u: Unit) => number = (u) => u.dispatch?.committedMW ?? 0,
): MeritSegment[] {
  const online = units
    .filter((u) => u.online && u.dispatch && u.dispatch.mode !== 'balancing' && u.dispatch.mode !== 'setpoint')
    .sort((a, b) => offerOf(a) - offerOf(b) || a.id.localeCompare(b.id));
  const segs: MeritSegment[] = [];
  let cum = 0;
  for (const u of online) {
    const d = u.dispatch!;
    const cap =
      d.mode === 'fixed'
        ? capOf(u)
        : Math.max(0, capOf(u) - (u.freq?.fcrEnabled ? (u.freq.fcrUpMW ?? 0) : 0));
    if (cap <= 0) continue;
    segs.push({
      genId: u.id,
      name: u.name,
      tech: u.emitting?.tech ?? null,
      price: d.mode === 'fixed' ? 0 : offerOf(u),
      fromMW: cum,
      toMW: cum + cap,
      dispatchedMW: d.baseTargetMW,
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
