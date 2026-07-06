import { describe, expect, it } from 'vitest';
import { Engine } from '../src/sim/engine';
import {
  SCHEMA_VERSION,
  loadSystem,
  migrateV1toV2,
  parseSystemFile,
  serializeSystem,
  type SystemFileV1,
} from '../src/sim/serialize';
import { addGen, addLoad, addStorage } from './units';
import { V1_FIXTURE } from './fixtures';

function buildSystem(): Engine {
  const e = new Engine();
  const g = addGen(e, -100, 0);
  g.name = 'Coal A';
  g.emitting.tech = 'coal';
  g.dispatch.offerPrice = null;
  g.dispatch.committedMW = 150;
  g.freq.fcrUpMW = 12;
  const g2 = addGen(e, -100, 100);
  g2.emitting.tech = 'ocgt';
  g2.dispatch.offerPrice = 75; // manual override survives round-trip
  g2.online = false; // outage state persists
  const st = addStorage(e, 0, 100);
  st.storage.capacityMWh = 40;
  st.storage.socMWh = 13.5;
  const j = e.addNode('junction', 0, 0);
  const l = addLoad(e, 100, 0);
  l.demand.demandTargetMW = 120;
  l.demand.autoCurve = true;
  e.addLine(g.id, j.id)!.limitMW = 180;
  e.addLine(g2.id, j.id);
  e.addLine(st.id, j.id);
  const feeder = e.addLine(j.id, l.id)!;
  feeder.reactance = 0.23;
  e.tripLine(feeder.id); // trip status persists
  e.market.carbonPricePerT = 42;
  e.market.fuelPricesPerGJ.gas = 11;
  e.planningConfig = { stepMinutes: 30, horizon: 'month', startISO: '2026-03-01T00:00:00Z' };
  return e;
}

describe('system serialization (schema v2)', () => {
  it('round-trips the whole system intact', () => {
    const e = buildSystem();
    const file = serializeSystem(e, 'roundtrip');
    expect(file.schema).toBe('gridsim-system');
    expect(file.version).toBe(SCHEMA_VERSION);

    const e2 = new Engine();
    loadSystem(e2, parseSystemFile(JSON.stringify(file)));

    // Re-serializing yields the identical system (modulo savedAt).
    const file2 = serializeSystem(e2, 'roundtrip');
    expect({ ...file2, meta: { ...file2.meta, savedAt: '' } }).toEqual({
      ...file,
      meta: { ...file.meta, savedAt: '' },
    });

    // Spot-check persistent state and config.
    expect(e2.nodes.size).toBe(5);
    expect(e2.lines.size).toBe(4);
    const g2 = [...e2.nodes.values()].find((n) => n.kind === 'generator' && n.name === 'Gen 2')!;
    expect(g2.dispatch!.offerPrice).toBe(75);
    expect(g2.online).toBe(false);
    const st = [...e2.nodes.values()].find((n) => n.kind === 'storage')!;
    expect(st.storage!.socMWh).toBeCloseTo(13.5);
    const tripped = [...e2.lines.values()].find((l) => l.status === 'tripped');
    expect(tripped?.reactance).toBeCloseTo(0.23);
    expect(e2.market.carbonPricePerT).toBe(42);
    expect(e2.planningConfig).toEqual({ stepMinutes: 30, horizon: 'month', startISO: '2026-03-01T00:00:00Z' });
  });

  it('does not collide ids for nodes added after a load', () => {
    const e = buildSystem();
    const file = serializeSystem(e);
    const e2 = new Engine();
    loadSystem(e2, file);
    const existing = new Set([...e2.nodes.keys(), ...e2.lines.keys()]);
    const fresh = e2.addNode('generator', 0, 0);
    expect(existing.has(fresh.id)).toBe(false);
  });

  it('mode and horizon settings are part of the schema', () => {
    const e = buildSystem();
    e.setMode('planning');
    const file = serializeSystem(e);
    expect(file.mode).toBe('planning');
    const e2 = new Engine();
    loadSystem(e2, file);
    expect(e2.mode).toBe('planning');
    expect(e2.planningTotalSteps).toBe((30 * 24 * 60) / 30);
  });

  it('rejects malformed and wrong-version files', () => {
    expect(() => parseSystemFile('not json')).toThrow(/JSON/);
    expect(() => parseSystemFile('{"schema":"other"}')).toThrow(/gridsim/);
    expect(() => parseSystemFile('{"schema":"gridsim-system","version":99}')).toThrow(/version/);
  });

  it('loaded dynamic system reproduces engine behaviour', () => {
    // Behavioural round-trip: a fresh engine loaded from the file must clear
    // to the same operating point as the original.
    const e = new Engine();
    const g = addGen(e, 0, 0);
    g.emitting.tech = 'coal';
    g.dispatch.offerPrice = null;
    g.dispatch.committedMW = 120;
    const l = addLoad(e, 100, 0);
    l.demand.demandTargetMW = 90;
    e.addLine(g.id, l.id);
    e.balance();
    const file = serializeSystem(e);
    const e2 = new Engine();
    loadSystem(e2, file);
    const g2 = [...e2.nodes.values()].find((n) => n.kind === 'generator')!;
    expect(g2.dispatch!.outputMW).toBeCloseTo(g.dispatch.outputMW);
    expect(e2.islands[0].smp).toBeCloseTo(e.islands[0].smp);
  });
});

describe('v1 → v2 migration (trait refactor)', () => {
  it('maps every Run-1 node shape onto the right trait combination', () => {
    const v1 = JSON.parse(V1_FIXTURE) as SystemFileV1;
    const v2 = migrateV1toV2(v1);
    expect(v2.version).toBe(2);

    const gen = v2.nodes.find((n) => n.id === 'n1')!;
    expect(gen.kind).toBe('generator');
    expect(gen.dispatch).toEqual({
      mode: 'loadfollow', committedMW: 200, offerPrice: null, rampRateMWs: 2, setpointMW: 0,
    });
    expect(gen.freq).toEqual({ fcrEnabled: true, fcrUpMW: 15, fcrDownMW: 15, inertiaH: 6 });
    expect(gen.emitting).toEqual({ tech: 'coal' });
    expect(gen.online).toBe(true);

    const broken = v2.nodes.find((n) => n.id === 'n3')!;
    expect(broken.online).toBe(false); // outage state carried through migration

    const sto = v2.nodes.find((n) => n.id === 'n4')!;
    expect(sto.dispatch).toEqual({
      mode: 'setpoint', committedMW: 40, offerPrice: null, rampRateMWs: 0, setpointMW: 10,
    });
    expect(sto.storage).toEqual({ capacityMWh: 50, socMWh: 33.5 });
    expect(sto.freq).toEqual({ fcrEnabled: true, fcrUpMW: null, fcrDownMW: null, inertiaH: 0 });

    const load = v2.nodes.find((n) => n.id === 'n6')!;
    expect(load.demand).toEqual({ demandTargetMW: 190, rampRateMWs: 3, autoCurve: true });
    expect(load.dispatch).toBeUndefined();

    const junction = v2.nodes.find((n) => n.id === 'n5')!;
    expect(junction.dispatch).toBeUndefined();
    expect(junction.demand).toBeUndefined();
    expect(junction.storage).toBeUndefined();
  });

  it('parseSystemFile migrates v1 transparently and re-saves as v2', () => {
    const parsed = parseSystemFile(V1_FIXTURE);
    expect(parsed.version).toBe(SCHEMA_VERSION);
    const e = new Engine();
    loadSystem(e, parsed);
    const file = serializeSystem(e);
    expect(file.version).toBe(SCHEMA_VERSION);
    // Round-trip through the new schema preserves the migrated system.
    const e2 = new Engine();
    loadSystem(e2, parseSystemFile(JSON.stringify(file)));
    expect(e2.nodes.size).toBe(e.nodes.size);
    expect([...e2.nodes.values()].map((n) => n.kind).sort()).toEqual(
      [...e.nodes.values()].map((n) => n.kind).sort(),
    );
  });
});
