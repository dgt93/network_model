/**
 * A system file EXACTLY as Run 1's serializeSystem(v1) wrote it, hardcoded so
 * tests keep proving that old saves load — through every future schema
 * migration — and behave identically. Do not regenerate this string.
 */
export const V1_FIXTURE = JSON.stringify({
  schema: 'gridsim-system',
  version: 1,
  meta: { name: 'run1 fixture', savedAt: '2026-07-05T00:00:00.000Z' },
  mode: 'planning',
  planning: { stepMinutes: 60, horizon: 'week', startISO: '2026-01-05T00:00:00Z' },
  market: { carbonPricePerT: 25, fuelPricesPerGJ: { coal: 3, gas: 9, uranium: 0.7, biomass: 2 } },
  nodes: [
    {
      id: 'n1', kind: 'generator', name: 'Coal 1', x: -240, y: -80,
      committedMW: 200, tech: 'coal', offerPrice: null, mode: 'loadfollow',
      rampRateMWs: 2, inertiaH: 6, fcrEnabled: true, fcrUpMW: 15, fcrDownMW: 15, online: true,
    },
    {
      id: 'n2', kind: 'generator', name: 'Gas Peaker', x: -240, y: 120,
      committedMW: 80, tech: 'ocgt', offerPrice: 95, mode: 'merchant',
      rampRateMWs: 5, inertiaH: 4, fcrEnabled: false, fcrUpMW: 10, fcrDownMW: 10, online: true,
    },
    {
      id: 'n3', kind: 'generator', name: 'Broken', x: -240, y: 220,
      committedMW: 50, tech: 'ccgt', offerPrice: null, mode: 'fixed',
      rampRateMWs: 2, inertiaH: 5, fcrEnabled: true, fcrUpMW: 5, fcrDownMW: 5, online: false,
    },
    {
      id: 'n4', kind: 'storage', name: 'Battery', x: 0, y: 180,
      capacityMWh: 50, maxPowerMW: 40, setpointMW: 10, freqResponse: true, socMWh: 33.5,
    },
    { id: 'n5', kind: 'junction', name: 'Bus 1', x: 0, y: 20 },
    {
      id: 'n6', kind: 'load', name: 'City', x: 240, y: 20,
      demandTargetMW: 190, rampRateMWs: 3, autoCurve: true,
    },
  ],
  lines: [
    { id: 'l7', from: 'n1', to: 'n5', reactance: 0.1, limitMW: 220, status: 'healthy' },
    { id: 'l8', from: 'n2', to: 'n5', reactance: 0.1, limitMW: 220, status: 'healthy' },
    { id: 'l9', from: 'n4', to: 'n5', reactance: 0.1, limitMW: 220, status: 'tripped' },
    { id: 'l10', from: 'n5', to: 'n6', reactance: 0.1, limitMW: 250, status: 'healthy' },
  ],
});
