// Versioned system serialization (schema v1).
//
// ONE schema for the whole system: topology + unit configs + market params +
// mode/horizon settings. Everything added in later runs must extend this
// schema (bumping `version` and adding a migration in `deserializeSystem`),
// never invent a parallel format. Persistent state (storage SoC, unit online
// flags, line trip status) is saved; transient dynamic state (frequency,
// FCR/AGC components, base points, flows, histories) is NOT — a loaded system
// re-initialises through the normal mode-entry handoff.

import type { Engine, PlanningConfig, RunMode } from './engine';
import type { MarketParams, TechType } from './tech';
import type { DispatchMode, GridNode, Line } from './types';
import { isGenerator, isLoad, isStorage } from './types';

export const SCHEMA_VERSION = 1;

export interface SystemFileV1 {
  schema: 'gridsim-system';
  version: 1;
  meta: { name: string; savedAt: string };
  mode: RunMode;
  planning: PlanningConfig;
  market: MarketParams;
  nodes: NodeV1[];
  lines: LineV1[];
}

export type NodeV1 =
  | {
      id: string; kind: 'generator'; name: string; x: number; y: number;
      committedMW: number; tech: TechType; offerPrice: number | null;
      mode: DispatchMode; rampRateMWs: number; inertiaH: number;
      fcrEnabled: boolean; fcrUpMW: number; fcrDownMW: number; online: boolean;
    }
  | {
      id: string; kind: 'load'; name: string; x: number; y: number;
      demandTargetMW: number; rampRateMWs: number; autoCurve: boolean;
    }
  | {
      id: string; kind: 'storage'; name: string; x: number; y: number;
      capacityMWh: number; maxPowerMW: number; setpointMW: number;
      freqResponse: boolean; socMWh: number;
    }
  | { id: string; kind: 'junction'; name: string; x: number; y: number };

export interface LineV1 {
  id: string; from: string; to: string;
  reactance: number; limitMW: number; status: 'healthy' | 'tripped';
}

export function serializeSystem(engine: Engine, name = 'gridsim system'): SystemFileV1 {
  const nodes: NodeV1[] = [...engine.nodes.values()].map(serializeNode);
  const lines: LineV1[] = [...engine.lines.values()].map((l) => ({
    id: l.id, from: l.from, to: l.to,
    reactance: l.reactance, limitMW: l.limitMW, status: l.status,
  }));
  return {
    schema: 'gridsim-system',
    version: SCHEMA_VERSION,
    meta: { name, savedAt: new Date().toISOString() },
    mode: engine.mode,
    planning: { ...engine.planningConfig },
    market: {
      carbonPricePerT: engine.market.carbonPricePerT,
      fuelPricesPerGJ: { ...engine.market.fuelPricesPerGJ },
    },
    nodes,
    lines,
  };
}

function serializeNode(n: GridNode): NodeV1 {
  const base = { id: n.id, name: n.name, x: n.x, y: n.y };
  if (isGenerator(n)) {
    return {
      ...base, kind: 'generator',
      committedMW: n.committedMW, tech: n.tech, offerPrice: n.offerPrice,
      mode: n.mode, rampRateMWs: n.rampRateMWs, inertiaH: n.inertiaH,
      fcrEnabled: n.fcrEnabled, fcrUpMW: n.fcrUpMW, fcrDownMW: n.fcrDownMW,
      online: n.online,
    };
  }
  if (isLoad(n)) {
    return {
      ...base, kind: 'load',
      demandTargetMW: n.demandTargetMW, rampRateMWs: n.rampRateMWs, autoCurve: n.autoCurve,
    };
  }
  if (isStorage(n)) {
    return {
      ...base, kind: 'storage',
      capacityMWh: n.capacityMWh, maxPowerMW: n.maxPowerMW,
      setpointMW: n.setpointMW, freqResponse: n.freqResponse, socMWh: n.socMWh,
    };
  }
  return { ...base, kind: 'junction' };
}

/** Parse + validate a system file. Throws with a readable message on bad input. */
export function parseSystemFile(json: string): SystemFileV1 {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('Not valid JSON');
  }
  const f = raw as Partial<SystemFileV1>;
  if (f?.schema !== 'gridsim-system') throw new Error('Not a gridsim system file');
  if (f.version !== SCHEMA_VERSION) {
    // Future versions add migrations here (vN → vN+1 chain).
    throw new Error(`Unsupported schema version ${f.version} (expected ${SCHEMA_VERSION})`);
  }
  if (!Array.isArray(f.nodes) || !Array.isArray(f.lines)) throw new Error('Malformed system file');
  return f as SystemFileV1;
}

/**
 * Replace the engine's system with the file's contents, then re-enter the
 * file's run mode through the normal handoff so all transient state is
 * consistently initialised.
 */
export function loadSystem(engine: Engine, file: SystemFileV1) {
  engine.running = false;
  engine.replaceSystem(file);
}

/** Hydrate a NodeV1 into a full runtime GridNode (transients zeroed). */
export function hydrateNode(s: NodeV1): GridNode {
  switch (s.kind) {
    case 'generator':
      return {
        id: s.id, kind: 'generator', name: s.name, x: s.x, y: s.y,
        committedMW: s.committedMW, tech: s.tech, offerPrice: s.offerPrice,
        mode: s.mode, rampRateMWs: s.rampRateMWs, inertiaH: s.inertiaH,
        fcrEnabled: s.fcrEnabled, fcrUpMW: s.fcrUpMW, fcrDownMW: s.fcrDownMW,
        online: s.online,
        baseTargetMW: 0, baseMW: 0, fcrMW: 0, agcMW: 0, outputMW: 0,
      };
    case 'load':
      return {
        id: s.id, kind: 'load', name: s.name, x: s.x, y: s.y,
        demandTargetMW: s.demandTargetMW, rampRateMWs: s.rampRateMWs, autoCurve: s.autoCurve,
        demandMW: 0, servedMW: 0,
      };
    case 'storage':
      return {
        id: s.id, kind: 'storage', name: s.name, x: s.x, y: s.y,
        capacityMWh: s.capacityMWh, maxPowerMW: s.maxPowerMW,
        setpointMW: s.setpointMW, freqResponse: s.freqResponse,
        socMWh: s.socMWh, fcrMW: 0, powerMW: 0,
      };
    case 'junction':
      return { id: s.id, kind: 'junction', name: s.name, x: s.x, y: s.y };
  }
}

/** Hydrate a LineV1 into a runtime Line (transients zeroed). */
export function hydrateLine(s: LineV1): Line {
  return {
    id: s.id, from: s.from, to: s.to,
    reactance: s.reactance, limitMW: s.limitMW, status: s.status,
    flowMW: 0, overloadS: 0,
  };
}
