// Technology & cost taxonomy: fuel/tech types, heat rates, emissions factors,
// and marginal-cost derivation. Pure data + functions, no engine dependency.

export type TechType =
  | 'coal'
  | 'ccgt'
  | 'ocgt'
  | 'nuclear'
  | 'hydro'
  | 'wind'
  | 'solar'
  | 'biomass';

export type FuelType = 'coal' | 'gas' | 'uranium' | 'biomass';

export interface TechSpec {
  label: string;
  /** Fuel burned, or null for fuel-free techs (hydro/wind/solar). */
  fuel: FuelType | null;
  /** Thermal input per MWh of electricity (GJ/MWh); 0 for non-thermal. */
  heatRateGJPerMWh: number;
  /** Stack CO2 (t/MWh). Biomass counted 0 (biogenic accounting convention). */
  emissionsTPerMWh: number;
  /** Variable O&M ($/MWh). */
  vomPerMWh: number;
  /** Sensible defaults applied when the user switches a unit to this tech. */
  defaultInertiaH: number;
  defaultRampMWs: number;
}

export const TECH_SPECS: Record<TechType, TechSpec> = {
  coal:    { label: 'Coal',    fuel: 'coal',    heatRateGJPerMWh: 10.0, emissionsTPerMWh: 0.90, vomPerMWh: 4.0, defaultInertiaH: 6, defaultRampMWs: 1 },
  ccgt:    { label: 'CCGT',    fuel: 'gas',     heatRateGJPerMWh: 6.8,  emissionsTPerMWh: 0.38, vomPerMWh: 3.0, defaultInertiaH: 5, defaultRampMWs: 2 },
  ocgt:    { label: 'OCGT',    fuel: 'gas',     heatRateGJPerMWh: 10.5, emissionsTPerMWh: 0.59, vomPerMWh: 8.0, defaultInertiaH: 4, defaultRampMWs: 5 },
  nuclear: { label: 'Nuclear', fuel: 'uranium', heatRateGJPerMWh: 10.5, emissionsTPerMWh: 0,    vomPerMWh: 2.0, defaultInertiaH: 7, defaultRampMWs: 0.5 },
  hydro:   { label: 'Hydro',   fuel: null,      heatRateGJPerMWh: 0,    emissionsTPerMWh: 0,    vomPerMWh: 7.0, defaultInertiaH: 4, defaultRampMWs: 10 },
  wind:    { label: 'Wind',    fuel: null,      heatRateGJPerMWh: 0,    emissionsTPerMWh: 0,    vomPerMWh: 1.0, defaultInertiaH: 0.5, defaultRampMWs: 20 },
  solar:   { label: 'Solar',   fuel: null,      heatRateGJPerMWh: 0,    emissionsTPerMWh: 0,    vomPerMWh: 0.5, defaultInertiaH: 0, defaultRampMWs: 30 },
  biomass: { label: 'Biomass', fuel: 'biomass', heatRateGJPerMWh: 12.0, emissionsTPerMWh: 0,    vomPerMWh: 5.0, defaultInertiaH: 5, defaultRampMWs: 1.5 },
};

export const TECH_TYPES = Object.keys(TECH_SPECS) as TechType[];

/** System-wide economic inputs to price formation. */
export interface MarketParams {
  carbonPricePerT: number; // $/tCO2
  fuelPricesPerGJ: Record<FuelType, number>; // $/GJ
}

export function defaultMarketParams(): MarketParams {
  return {
    carbonPricePerT: 0,
    fuelPricesPerGJ: { coal: 3.0, gas: 9.0, uranium: 0.7, biomass: 2.0 },
  };
}

/**
 * Short-run marginal cost ($/MWh):
 *   heat rate × fuel price + emissions factor × carbon price + variable O&M.
 */
export function marginalCost(tech: TechType, market: MarketParams): number {
  const spec = TECH_SPECS[tech];
  const fuel = spec.fuel ? spec.heatRateGJPerMWh * market.fuelPricesPerGJ[spec.fuel] : 0;
  return fuel + spec.emissionsTPerMWh * market.carbonPricePerT + spec.vomPerMWh;
}

/** Stack emissions rate for a tech (tCO2 per MWh generated). */
export function emissionsRate(tech: TechType): number {
  return TECH_SPECS[tech].emissionsTPerMWh;
}
