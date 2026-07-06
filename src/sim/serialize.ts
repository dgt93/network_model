// Versioned system serialization (schema v3).
//
// ONE schema for the whole system: topology + unit configs + market params +
// mode/horizon settings. Everything added in later runs must extend this
// schema (bumping `version` and adding a migration in `parseSystemFile`),
// never invent a parallel format. Persistent state (storage SoC, unit online
// flags, line trip status) is saved; transient dynamic state (frequency,
// FCR/AGC components, base points, flows, histories) is NOT — a loaded system
// re-initialises through the normal mode-entry handoff.
//
// v1 → v2 (trait refactor): nodes went from four fixed shapes to a unit-type
// id plus per-trait config blocks. v1 files migrate losslessly: generator →
// dispatch+freq+emitting, load → demand, storage → dispatch(setpoint)+
// storage+freq, junction → no traits.
// v2 → v3 (profiles & weather): adds top-level `profiles` and `scenario`,
// plus per-node `profile` (attachment) and `inflow` blocks. v2 files migrate
// with an empty profile list and the default scenario.

import type { Engine, PlanningConfig, RunMode } from './engine';
import type { Profile } from './profiles';
import type { MarketParams, TechType } from './tech';
import type { DispatchMode, Line, Unit } from './types';
import { unitSpec } from './unittypes';
import { defaultScenario, type WeatherScenario } from './weather';

export const SCHEMA_VERSION = 3;

// ------------------------------------------------------------------ v1 (legacy)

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

// ------------------------------------------------------------------ v2 (legacy)

export interface SystemFileV2 {
  schema: 'gridsim-system';
  version: 2;
  meta: { name: string; savedAt: string };
  mode: RunMode;
  planning: PlanningConfig;
  market: MarketParams;
  nodes: NodeV2[];
  lines: LineV1[];
}

/** Persistent (non-transient) slice of each trait state. */
export interface NodeV2 {
  id: string;
  kind: string;
  name: string;
  x: number;
  y: number;
  online: boolean;
  dispatch?: {
    mode: DispatchMode;
    committedMW: number;
    offerPrice: number | null;
    rampRateMWs: number;
    setpointMW: number;
  };
  demand?: { demandTargetMW: number; rampRateMWs: number; autoCurve: boolean };
  storage?: { capacityMWh: number; socMWh: number };
  freq?: {
    fcrEnabled: boolean;
    fcrUpMW: number | null;
    fcrDownMW: number | null;
    inertiaH: number;
  };
  emitting?: { tech: TechType };
}

// ------------------------------------------------------------------ v3 (current)

export interface SystemFileV3 {
  schema: 'gridsim-system';
  version: 3;
  meta: { name: string; savedAt: string };
  mode: RunMode;
  planning: PlanningConfig;
  market: MarketParams;
  /** Reusable profile objects (procedural params + optional CSV data). */
  profiles: Profile[];
  /** Shared weather regime + seed. */
  scenario: WeatherScenario;
  nodes: NodeV3[];
  lines: LineV1[];
}

/** v3 node = v2 trait blocks + profile attachment + inflow. */
export interface NodeV3 extends NodeV2 {
  profile?: { profileId: string | null };
  inflow?: { inflowMW: number };
}

/** The schema version the app writes and the engine loads. */
export type SystemFile = SystemFileV3;

export function serializeSystem(engine: Engine, name = 'gridsim system'): SystemFile {
  const nodes: NodeV3[] = [...engine.nodes.values()].map(serializeNode);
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
    profiles: [...engine.profiles.values()].map((p) => structuredClone(p)),
    scenario: structuredClone(engine.scenario),
    nodes,
    lines,
  };
}

function serializeNode(n: Unit): NodeV3 {
  const out: NodeV3 = { id: n.id, kind: n.kind, name: n.name, x: n.x, y: n.y, online: n.online };
  if (n.dispatch) {
    out.dispatch = {
      mode: n.dispatch.mode,
      committedMW: n.dispatch.committedMW,
      offerPrice: n.dispatch.offerPrice,
      rampRateMWs: n.dispatch.rampRateMWs,
      setpointMW: n.dispatch.setpointMW,
    };
  }
  if (n.demand) {
    out.demand = {
      demandTargetMW: n.demand.demandTargetMW,
      rampRateMWs: n.demand.rampRateMWs,
      autoCurve: n.demand.autoCurve,
    };
  }
  if (n.storage) {
    out.storage = { capacityMWh: n.storage.capacityMWh, socMWh: n.storage.socMWh };
  }
  if (n.freq) {
    out.freq = {
      fcrEnabled: n.freq.fcrEnabled,
      fcrUpMW: n.freq.fcrUpMW,
      fcrDownMW: n.freq.fcrDownMW,
      inertiaH: n.freq.inertiaH,
    };
  }
  if (n.emitting) out.emitting = { tech: n.emitting.tech };
  if (n.profile) out.profile = { profileId: n.profile.profileId };
  if (n.inflow) out.inflow = { inflowMW: n.inflow.inflowMW };
  return out;
}

// ------------------------------------------------------------------ parsing

/**
 * Parse + validate a system file of ANY supported schema version, migrating
 * old versions up the vN → vN+1 chain. Throws with a readable message on bad
 * input.
 */
export function parseSystemFile(json: string): SystemFile {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('Not valid JSON');
  }
  const f = raw as { schema?: string; version?: number };
  if (f?.schema !== 'gridsim-system') throw new Error('Not a gridsim system file');
  let file = f as SystemFileV1 | SystemFileV2 | SystemFileV3;
  if (file.version === 1) file = migrateV1toV2(file);
  if (file.version === 2) file = migrateV2toV3(file);
  if (file.version !== SCHEMA_VERSION) {
    throw new Error(`Unsupported schema version ${(file as { version: number }).version} (expected ≤ ${SCHEMA_VERSION})`);
  }
  if (!Array.isArray(file.nodes) || !Array.isArray(file.lines)) throw new Error('Malformed system file');
  return file;
}

/** v2 → v3: no profiles yet, default weather scenario; nodes pass through. */
export function migrateV2toV3(f: SystemFileV2): SystemFileV3 {
  return {
    ...f,
    version: 3,
    profiles: [],
    scenario: defaultScenario(),
    nodes: f.nodes as NodeV3[],
  };
}

/** v1 (Run 1's fixed unit shapes) → v2 (trait blocks). Lossless. */
export function migrateV1toV2(f: SystemFileV1): SystemFileV2 {
  const nodes: NodeV2[] = f.nodes.map((n) => {
    const base = { id: n.id, name: n.name, x: n.x, y: n.y };
    switch (n.kind) {
      case 'generator':
        return {
          ...base, kind: 'generator', online: n.online,
          dispatch: {
            mode: n.mode, committedMW: n.committedMW, offerPrice: n.offerPrice,
            rampRateMWs: n.rampRateMWs, setpointMW: 0,
          },
          freq: {
            fcrEnabled: n.fcrEnabled, fcrUpMW: n.fcrUpMW, fcrDownMW: n.fcrDownMW,
            inertiaH: n.inertiaH,
          },
          emitting: { tech: n.tech },
        };
      case 'load':
        return {
          ...base, kind: 'load', online: true,
          demand: {
            demandTargetMW: n.demandTargetMW, rampRateMWs: n.rampRateMWs, autoCurve: n.autoCurve,
          },
        };
      case 'storage':
        return {
          ...base, kind: 'storage', online: true,
          dispatch: {
            mode: 'setpoint', committedMW: n.maxPowerMW, offerPrice: null,
            rampRateMWs: 0, setpointMW: n.setpointMW,
          },
          storage: { capacityMWh: n.capacityMWh, socMWh: n.socMWh },
          freq: { fcrEnabled: n.freqResponse, fcrUpMW: null, fcrDownMW: null, inertiaH: 0 },
        };
      case 'junction':
        return { ...base, kind: 'junction', online: true };
    }
  });
  return {
    schema: 'gridsim-system',
    version: 2,
    meta: f.meta,
    mode: f.mode,
    planning: f.planning,
    market: f.market,
    nodes,
    lines: f.lines,
  };
}

/**
 * Replace the engine's system with the file's contents, then re-enter the
 * file's run mode through the normal handoff so all transient state is
 * consistently initialised.
 */
export function loadSystem(engine: Engine, file: SystemFile) {
  engine.running = false;
  engine.replaceSystem(file);
}

/** Hydrate a NodeV3 into a full runtime Unit (transients zeroed). */
export function hydrateNode(s: NodeV3): Unit {
  const u: Unit = { id: s.id, kind: s.kind, name: s.name, x: s.x, y: s.y, online: s.online };
  if (s.dispatch) {
    u.dispatch = {
      ...s.dispatch,
      baseTargetMW: 0, baseMW: 0, agcMW: 0, outputMW: 0,
    };
  }
  if (s.demand) {
    u.demand = { ...s.demand, demandMW: 0, servedMW: 0 };
  }
  if (s.storage) {
    u.storage = { ...s.storage };
  }
  if (s.freq) {
    u.freq = { ...s.freq, fcrMW: 0 };
  }
  if (s.emitting) u.emitting = { ...s.emitting };
  if (s.profile) u.profile = { profileId: s.profile.profileId, factor: 1 };
  if (s.inflow) u.inflow = { inflowMW: s.inflow.inflowMW, spillMWh: 0 };
  // Normalise against the type's trait set: files saved before a trait was
  // added to a type (e.g. v2 loads pre-date the profile trait) gain the
  // factory-default state for any missing trait.
  const defaults = unitSpec(u.kind).create();
  for (const key of ['dispatch', 'demand', 'storage', 'freq', 'emitting', 'profile', 'inflow'] as const) {
    if (defaults[key] && !u[key]) (u as unknown as Record<string, unknown>)[key] = structuredClone(defaults[key]);
  }
  return u;
}

/** Hydrate a LineV1 into a runtime Line (transients zeroed). */
export function hydrateLine(s: LineV1): Line {
  return {
    id: s.id, from: s.from, to: s.to,
    reactance: s.reactance, limitMW: s.limitMW, status: s.status,
    flowMW: 0, overloadS: 0,
  };
}
