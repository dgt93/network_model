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
// unit outputs, load served, storage SoC and line flows are written back
// so the renderer and a later dynamic-mode handoff see the dispatched state.
//
// Trait orchestration per island: demand units set the load; inflow-driven
// units top up their reservoirs; setpoint-mode units (batteries) self-schedule
// against SoC limits; the residual clears through the pricing seam over the
// market units, with offered capacity capped by profile availability and by
// reservoir energy for storage-backed market units (dams).

import type { CalendarInstant } from './calendar';
import { solveDcFlow } from './dcflow';
import { findIslands } from './network';
import type { PricingScheme } from './pricing';
import { emissionsRate, type MarketParams, type TechType } from './tech';
import {
  applyInflow,
  clamp,
  energyCappedMW,
  integrateSocPlanning,
  planningStoragePower,
} from './traits';
import { isGridForming } from './unittypes';
import type { WeatherState } from './weather';
import {
  NOMINAL_HZ,
  hasDemand,
  isMarketUnit,
  isSetpointUnit,
  type Line,
  type Unit,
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
  /** Shared weather this step (attached by the engine; absent in bare solves). */
  weather?: WeatherState;
}

/** Per-unit planning-step context hooks (profile availability), set by the engine. */
export interface PlanningStepHooks {
  /** Profile factor 0..1 for a profile-driven unit this step; 1 when absent. */
  profileFactor(u: Unit): number;
}

const DEFAULT_HOOKS: PlanningStepHooks = { profileFactor: () => 1 };

export function solvePlanningStep(
  nodes: Map<string, Unit>,
  lines: Map<string, Line>,
  market: MarketParams,
  pricing: PricingScheme,
  instant: CalendarInstant,
  stepMinutes: number,
  stepIndex: number,
  hooks: PlanningStepHooks = DEFAULT_HOOKS,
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
    const marketUnits = members.filter(isMarketUnit);
    const demandUnits = members.filter(hasDemand);
    const setpointUnits = members.filter(isSetpointUnit);
    const energised = members.some((u) => u.online && isGridForming(u));

    // Inflow-driven reservoirs fill first (independent of energisation —
    // the river keeps flowing when the grid is dark).
    for (const u of members) {
      if (u.inflow && u.storage) {
        u.inflow.spillMWh = applyInflow(u.storage, u.inflow.inflowMW, hours);
      }
    }

    // Demand: quasi-steady — target (scaled by any attached profile), no slew.
    for (const d of demandUnits) {
      const factor = d.profile ? hooks.profileFactor(d) : 1;
      if (d.profile) d.profile.factor = factor;
      d.demand.demandMW = d.demand.demandTargetMW * factor;
    }
    const demandMW = demandUnits.reduce((s, d) => s + d.demand.demandMW, 0);

    if (!energised) {
      for (const u of members) {
        if (u.dispatch) {
          u.dispatch.baseTargetMW = 0;
          u.dispatch.baseMW = 0;
          u.dispatch.agcMW = 0;
          u.dispatch.outputMW = 0;
        }
        if (u.freq) u.freq.fcrMW = 0;
        if (u.demand) u.demand.servedMW = 0;
      }
      unservedMWh += demandMW * hours;
      islandResults.push({
        key: nodeIds[0], nodeIds, energised: false,
        price: 0, demandMW, suppliedMW: 0, unservedMW: demandMW,
      });
      continue;
    }

    // Setpoint units (batteries, manually pumped hydro): follow the signed
    // setpoint, limited by power rating and by the energy available/storable
    // over this step (average-power equivalent).
    let setpointNet = 0;
    for (const u of setpointUnits) {
      if (u.freq) u.freq.fcrMW = 0;
      const d = u.dispatch;
      let p: number;
      if (u.storage) {
        p = planningStoragePower(d.setpointMW, d.committedMW, u.storage, hours);
        integrateSocPlanning(u.storage, p, hours);
      } else {
        p = clamp(d.setpointMW, -d.committedMW, d.committedMW);
      }
      d.baseTargetMW = p;
      d.baseMW = p;
      d.agcMW = 0;
      d.outputMW = p;
      setpointNet += p;
    }

    // Offered capacity this step: committedMW × profile availability, and for
    // storage-backed market units also capped by reservoir energy.
    const capOf = (u: Unit): number => {
      const d = u.dispatch!;
      let cap = d.committedMW;
      if (u.profile) {
        const factor = hooks.profileFactor(u);
        u.profile.factor = factor;
        cap *= factor;
      }
      if (u.storage) cap = energyCappedMW(cap, u.storage, hours);
      return cap;
    };

    // Clear the market for the residual demand.
    const demandByNode = new Map<string, number>();
    for (const d of demandUnits) {
      demandByNode.set(d.id, (demandByNode.get(d.id) ?? 0) + d.demand.demandMW);
    }
    const residual = demandMW - setpointNet;
    const res = pricing.clear({
      units: marketUnits, demandMW: residual, nodeIds, demandByNode, lines: allLines, market, capOf,
    });
    const price = res.prices.systemPrice;
    const unservedMW = res.shortfallMW;

    // Apply dispatch directly: no ramp slew, no FCR/AGC components.
    for (const u of marketUnits) {
      const d = u.dispatch;
      const target = u.online ? clamp(res.targets.get(u.id) ?? 0, 0, d.committedMW) : 0;
      d.baseTargetMW = target;
      d.baseMW = target;
      d.agcMW = 0;
      d.outputMW = target;
      if (u.freq) u.freq.fcrMW = 0;
      // Storage-backed market units (dams) drain the reservoir as they run.
      if (u.storage) integrateSocPlanning(u.storage, target, hours);
    }

    // Shed unserved demand pro-rata so injections stay physical.
    const servedFrac = demandMW > 1e-9 ? Math.max(0, demandMW - unservedMW) / demandMW : 1;
    for (const d of demandUnits) d.demand.servedMW = d.demand.demandMW * servedFrac;

    const suppliedMW = marketUnits.reduce((s, u) => s + u.dispatch.outputMW, 0) + setpointNet;
    for (const u of marketUnits) {
      if (!u.emitting || u.dispatch.outputMW <= 0) continue;
      const tech = u.emitting.tech;
      mwByTech[tech] = (mwByTech[tech] ?? 0) + u.dispatch.outputMW;
      generationMWh += u.dispatch.outputMW * hours;
      emissionsT += u.dispatch.outputMW * hours * emissionsRate(tech);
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
      const p = (n.dispatch?.outputMW ?? 0) - (n.demand?.servedMW ?? 0);
      if (isMarketUnit(n) && n.freq) {
        slack.set(id, n.online ? n.freq.inertiaH * n.dispatch.committedMW : 0);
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
