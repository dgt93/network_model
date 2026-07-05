// Planning-mode solver: quasi-steady operational model.
//
// One call = one calendar step (30 or 60 min). No sub-second dynamics run in
// this mode: no swing equation, no FCR/AGC, no ramp slew (a step is long
// enough for any unit to traverse its range), no protection timers. Each step
// re-clears economic dispatch per island through the pricing scheme and solves
// a DC power flow. Line overloads are reported as violations, not tripped —
// thermal protection is a seconds-scale dynamic phenomenon.
//
// The function mutates the passed system state (it IS the planning step):
// generator outputs, load served, storage SoC and line flows are written back
// so the renderer and a later dynamic-mode handoff see the dispatched state.

import type { CalendarInstant } from './calendar';
import { solveDcFlow } from './dcflow';
import { findIslands } from './network';
import type { PricingScheme } from './pricing';
import { emissionsRate, type MarketParams, type TechType } from './tech';
import {
  NOMINAL_HZ,
  isGenerator,
  isLoad,
  isStorage,
  type GridNode,
  type Line,
} from './types';

export interface PlanningIslandResult {
  key: string;
  nodeIds: string[];
  energised: boolean;
  price: number;
  demandMW: number;
  suppliedMW: number;
  unservedMW: number;
}

export interface PlanningStepRecord {
  stepIndex: number;
  timeISO: string;
  hourOfDay: number;
  isWeekend: boolean;
  islands: PlanningIslandResult[];
  /** Average MW by technology over the step (system-wide). */
  mwByTech: Partial<Record<TechType, number>>;
  /** Energy by technology over the step (MWh). */
  mwhByTech: Partial<Record<TechType, number>>;
  /** Total generation this step (MWh). */
  generationMWh: number;
  /** Total CO2 this step (t). */
  emissionsT: number;
  /** Grid carbon intensity this step (tCO2/MWh); 0 when no generation. */
  carbonIntensity: number;
  /** Energy demand that could not be served this step (MWh). */
  unservedMWh: number;
  /** Demand-weighted average price ($/MWh) across energised islands. */
  avgPrice: number;
  /** Lines loaded above their thermal limit (violations, not trips). */
  overloadedLineIds: string[];
}

export function solvePlanningStep(
  nodes: Map<string, GridNode>,
  lines: Map<string, Line>,
  market: MarketParams,
  pricing: PricingScheme,
  instant: CalendarInstant,
  stepMinutes: number,
  stepIndex: number,
): PlanningStepRecord {
  const hours = stepMinutes / 60;
  const allNodes = [...nodes.values()];
  const allLines = [...lines.values()];
  const islands = findIslands(allNodes, allLines);

  const islandResults: PlanningIslandResult[] = [];
  const mwByTech: Partial<Record<TechType, number>> = {};
  let emissionsT = 0;
  let generationMWh = 0;
  let unservedMWh = 0;
  let priceWeighted = 0;
  let priceWeight = 0;

  for (const nodeIds of islands) {
    const members = nodeIds.map((id) => nodes.get(id)!);
    const gens = members.filter(isGenerator);
    const loads = members.filter(isLoad);
    const stores = members.filter(isStorage);
    const online = gens.filter((g) => g.online);
    const energised = online.length > 0;

    // Loads: quasi-steady — demand is the target, instantly (no slew).
    for (const l of loads) l.demandMW = l.demandTargetMW;
    const demandMW = loads.reduce((s, l) => s + l.demandMW, 0);

    if (!energised) {
      for (const g of gens) {
        g.baseTargetMW = 0; g.baseMW = 0; g.fcrMW = 0; g.agcMW = 0; g.outputMW = 0;
      }
      for (const st of stores) { st.fcrMW = 0; st.powerMW = 0; }
      for (const l of loads) l.servedMW = 0;
      unservedMWh += demandMW * hours;
      islandResults.push({
        key: nodeIds[0], nodeIds, energised: false,
        price: 0, demandMW, suppliedMW: 0, unservedMW: demandMW,
      });
      continue;
    }

    // Storage: follows its setpoint, limited by power rating and by the
    // energy available/storable over this step (average-power equivalent).
    let storageNet = 0;
    for (const st of stores) {
      st.fcrMW = 0;
      let p = clamp(st.setpointMW, -st.maxPowerMW, st.maxPowerMW);
      const maxDischarge = st.socMWh / hours;
      const maxCharge = (st.capacityMWh - st.socMWh) / hours;
      p = clamp(p, -maxCharge, maxDischarge);
      st.powerMW = p;
      st.socMWh = clamp(st.socMWh - p * hours, 0, st.capacityMWh);
      storageNet += p;
    }

    // Clear the market for the residual demand.
    const demandByNode = new Map<string, number>();
    for (const l of loads) demandByNode.set(l.id, (demandByNode.get(l.id) ?? 0) + l.demandMW);
    const residual = demandMW - storageNet;
    const res = pricing.clear({
      gens, demandMW: residual, nodeIds, demandByNode, lines: allLines, market,
    });
    const price = res.prices.systemPrice;
    const unservedMW = res.shortfallMW;

    // Apply dispatch directly: no ramp slew, no FCR/AGC components.
    for (const g of gens) {
      const target = g.online ? clamp(res.targets.get(g.id) ?? 0, 0, g.committedMW) : 0;
      g.baseTargetMW = target;
      g.baseMW = target;
      g.fcrMW = 0;
      g.agcMW = 0;
      g.outputMW = target;
    }

    // Shed unserved demand pro-rata so injections stay physical.
    const servedFrac = demandMW > 1e-9 ? Math.max(0, demandMW - unservedMW) / demandMW : 1;
    for (const l of loads) l.servedMW = l.demandMW * servedFrac;

    const suppliedMW = gens.reduce((s, g) => s + g.outputMW, 0) + storageNet;
    for (const g of gens) {
      if (g.outputMW <= 0) continue;
      mwByTech[g.tech] = (mwByTech[g.tech] ?? 0) + g.outputMW;
      generationMWh += g.outputMW * hours;
      emissionsT += g.outputMW * hours * emissionsRate(g.tech);
    }
    unservedMWh += unservedMW * hours;
    priceWeighted += price * Math.max(demandMW, 1e-9);
    priceWeight += Math.max(demandMW, 1e-9);

    islandResults.push({
      key: nodeIds[0], nodeIds, energised: true,
      price, demandMW, suppliedMW, unservedMW,
    });
  }

  // DC power flow per island (same solver/slack convention as dynamic mode).
  const overloadedLineIds: string[] = [];
  for (const l of allLines) if (l.status === 'healthy') { l.flowMW = 0; l.overloadS = 0; }
  for (const isl of islandResults) {
    const inj = new Map<string, number>();
    const slack = new Map<string, number>();
    for (const id of isl.nodeIds) {
      const n = nodes.get(id)!;
      let p = 0;
      if (isGenerator(n)) {
        p = n.outputMW;
        slack.set(id, n.online ? n.inertiaH * n.committedMW : 0);
      } else if (isLoad(n)) {
        p = -n.servedMW;
      } else if (isStorage(n)) {
        p = n.powerMW;
      }
      inj.set(id, p);
    }
    const flows = solveDcFlow(isl.nodeIds, inj, slack, allLines);
    for (const [id, f] of flows) {
      const l = lines.get(id);
      if (l) l.flowMW = f;
    }
  }
  for (const l of allLines) {
    if (l.status === 'healthy' && Math.abs(l.flowMW) > l.limitMW) overloadedLineIds.push(l.id);
  }

  const mwhByTech: Partial<Record<TechType, number>> = {};
  for (const [tech, mw] of Object.entries(mwByTech)) {
    mwhByTech[tech as TechType] = mw * hours;
  }

  return {
    stepIndex,
    timeISO: instant.iso,
    hourOfDay: instant.hourOfDay,
    isWeekend: instant.isWeekend,
    islands: islandResults,
    mwByTech,
    mwhByTech,
    generationMWh,
    emissionsT,
    carbonIntensity: generationMWh > 1e-9 ? emissionsT / generationMWh : 0,
    unservedMWh,
    avgPrice: priceWeight > 0 ? priceWeighted / priceWeight : 0,
    overloadedLineIds,
  };
}

/** Quasi-steady frequency for display: nominal when energised, NaN when dark. */
export function planningFreq(energised: boolean): number {
  return energised ? NOMINAL_HZ : NaN;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}
