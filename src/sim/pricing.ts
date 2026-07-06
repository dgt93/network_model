// Pricing module (seam for future nodal/LMP schemes).
//
// Both run modes clear each island's energy market through a PricingScheme.
// The contract deliberately does NOT assume one system-wide price:
//  - the scheme receives the island's network (units + lines), not just the
//    market-unit list, so a nodal scheme can solve a constrained dispatch;
//  - the result returns prices per node (PriceSet.priceAt), with systemPrice
//    only as a representative scalar for legacy displays.
// SmpPricing is the only scheme today: unconstrained merit-order clearing with
// one uniform price per island. An LmpPricing would implement the same
// interface and return kind: 'nodal' with per-bus prices.

import { meritDispatch, type OfferFn } from './dispatch';
import type { MarketParams } from './tech';
import { marginalCost } from './tech';
import type { Line, Unit } from './types';

export interface ClearingContext {
  /** All market units in the island (online filtering is the scheme's job). */
  units: Unit[];
  /** Residual demand the market units must meet (load − net setpoint units), MW. */
  demandMW: number;
  /** Island membership, for nodal schemes and per-node price reporting. */
  nodeIds: string[];
  /** Demand located at each node (MW), for nodal schemes. */
  demandByNode: Map<string, number>;
  /** Network lines (a nodal scheme needs limits/reactances). */
  lines: Line[];
  market: MarketParams;
  /**
   * Effective offered capacity per unit (MW) this clearing: committedMW
   * reduced by profile availability and storage energy limits. Optional —
   * default is the full committedMW.
   */
  capOf?: (u: Unit) => number;
}

export interface PriceSet {
  kind: 'uniform' | 'nodal';
  /** Price at a given node ($/MWh); uniform schemes ignore the node id. */
  priceAt(nodeId: string): number;
  /** Representative system price for scalar displays (SMP, log export). */
  systemPrice: number;
}

export interface ClearingResult {
  /** Base-point instruction per unit id (MW). */
  targets: Map<string, number>;
  prices: PriceSet;
  /** Demand the offer stack could not cover (MW). */
  shortfallMW: number;
}

export interface PricingScheme {
  readonly id: string;
  clear(ctx: ClearingContext): ClearingResult;
}

/** Effective offer: manual override if set, else tech marginal cost (0 for tech-less units). */
export function effectiveOffer(u: Unit, market: MarketParams): number {
  return u.dispatch?.offerPrice ?? (u.emitting ? marginalCost(u.emitting.tech, market) : 0);
}

/** Single system-price scheme: unconstrained merit order, uniform price. */
export class SmpPricing implements PricingScheme {
  readonly id = 'smp';

  clear(ctx: ClearingContext): ClearingResult {
    const offerOf: OfferFn = (u) => effectiveOffer(u, ctx.market);
    const { targets, smp, shortfallMW } = meritDispatch(ctx.units, ctx.demandMW, offerOf, ctx.capOf);
    return {
      targets,
      shortfallMW,
      prices: { kind: 'uniform', systemPrice: smp, priceAt: () => smp },
    };
  }
}
