import {
  AGC_KI,
  FCR_LAG_S,
  GEN_TRIP_HIGH_HZ,
  GEN_TRIP_LOW_HZ,
  LINE_OVERLOAD_TRIP_S,
  LOAD_DAMPING_PER_HZ,
  NOMINAL_HZ,
  hasDemand,
  hasStorage,
  isMarketUnit,
  isSetpointUnit,
  type IslandState,
  type Line,
  type NodeKind,
  type Unit,
} from './types';
import { findIslands } from './network';
import { solveDcFlow } from './dcflow';
import { SmpPricing, effectiveOffer, type PricingScheme } from './pricing';
import { defaultMarketParams, type MarketParams } from './tech';
import {
  clamp,
  clampToBand,
  demandTargetNow,
  droopResponseMW,
  integrateSocDynamic,
  lagToward,
  slewToward,
  socGate,
} from './traits';
import { UNIT_TYPES, isGridForming, unitSpec } from './unittypes';
import {
  DEFAULT_START_ISO,
  HORIZONS,
  horizonSteps,
  instantAt,
  type CalendarInstant,
  type HorizonKey,
  type StepMinutes,
} from './calendar';
import { planningFreq, solvePlanningStep, type PlanningStepRecord } from './planning';
import { createProfile, profileFactor, type Profile, type ProfileKind } from './profiles';
import { defaultScenario, weatherAt, type WeatherScenario, type WeatherState } from './weather';
import { hydrateLine, hydrateNode, type SystemFile } from './serialize';

export const DT = 0.1; // fixed physics step (s of sim time)
const HISTORY_WINDOW_S = 180;
const LOG_INTERVAL_S = 0.5;
const LOG_MAX_SAMPLES = 40000;

export interface FreqSample {
  t: number;
  f: number;
}

export interface ProtectionEvent {
  t: number;
  message: string;
}

export type RunMode = 'dynamic' | 'planning';

export interface PlanningConfig {
  stepMinutes: StepMinutes;
  horizon: HorizonKey;
  startISO: string;
}

export class Engine {
  nodes = new Map<string, Unit>();
  lines = new Map<string, Line>();
  islands: IslandState[] = [];
  timeS = 0;
  running = false;
  speed = 1;
  fcrEnabled = true;
  agcEnabled = true;
  events: ProtectionEvent[] = [];

  /** Economic inputs to price formation (fuel prices, carbon price). */
  market: MarketParams = defaultMarketParams();
  /** Pricing seam: swap for a nodal scheme later without touching the engine. */
  pricing: PricingScheme = new SmpPricing();

  /** Reusable time profiles, attached to profile-driven units by id. */
  profiles = new Map<string, Profile>();
  /** Shared weather scenario driving solar, wind and demand profiles together. */
  scenario: WeatherScenario = defaultScenario();
  /** Weather of the last solved planning step (display). */
  currentWeather: WeatherState | null = null;

  // ---- run mode (dynamic = sub-second physics; planning = quasi-steady) ----
  mode: RunMode = 'dynamic';
  planningConfig: PlanningConfig = { stepMinutes: 60, horizon: 'week', startISO: DEFAULT_START_ISO };
  planningStepIndex = 0;
  planningHistory: PlanningStepRecord[] = [];
  private planningAccum = 0;

  /** Per-island frequency traces for charting, keyed by island key. */
  freqHistory = new Map<string, FreqSample[]>();

  private idCounter = 0;
  private counters: Record<string, number> = {};
  private nodeFreq = new Map<string, number>(); // last island frequency seen at each node
  private agcIntegral = new Map<string, number>(); // keyed by island key
  private accumulator = 0;
  private lastLogT = -Infinity;
  private log: Record<string, unknown>[] = [];

  // ---------------------------------------------------------------- topology

  addNode(kind: NodeKind, x: number, y: number): Unit {
    const spec = UNIT_TYPES[kind] ?? UNIT_TYPES.junction;
    const id = `n${++this.idCounter}`;
    const seq = (this.counters[spec.id] = (this.counters[spec.id] ?? 0) + 1);
    const node: Unit = {
      id,
      kind: spec.id,
      x,
      y,
      name: `${spec.nameBase} ${seq}`,
      online: true,
      ...spec.create(),
    };
    this.nodes.set(id, node);
    this.nodeFreq.set(id, NOMINAL_HZ);
    this.refreshStatics();
    return node;
  }

  addLine(fromId: string, toId: string): Line | null {
    if (fromId === toId || !this.nodes.has(fromId) || !this.nodes.has(toId)) return null;
    const exists = [...this.lines.values()].some(
      (l) => (l.from === fromId && l.to === toId) || (l.from === toId && l.to === fromId),
    );
    if (exists) return null;
    const id = `l${++this.idCounter}`;
    const line: Line = {
      id, from: fromId, to: toId,
      reactance: 0.1,
      limitMW: 100,
      status: 'healthy',
      flowMW: 0,
      overloadS: 0,
    };
    this.lines.set(id, line);
    this.refreshStatics();
    return line;
  }

  removeNode(id: string) {
    this.nodes.delete(id);
    this.nodeFreq.delete(id);
    for (const l of [...this.lines.values()]) {
      if (l.from === id || l.to === id) this.lines.delete(l.id);
    }
    this.refreshStatics();
  }

  removeLine(id: string) {
    this.lines.delete(id);
    this.refreshStatics();
  }

  tripLine(id: string) {
    const l = this.lines.get(id);
    if (l && l.status === 'healthy') {
      l.status = 'tripped';
      l.flowMW = 0;
      l.overloadS = 0;
      this.events.push({ t: this.timeS, message: `${this.lineName(l)} tripped (manual)` });
      this.refreshStatics();
    }
  }

  recloseLine(id: string) {
    const l = this.lines.get(id);
    if (l && l.status === 'tripped') {
      l.status = 'healthy';
      l.overloadS = 0;
      this.refreshStatics();
    }
  }

  lineName(l: Line): string {
    const a = this.nodes.get(l.from)?.name ?? l.from;
    const b = this.nodes.get(l.to)?.name ?? l.to;
    return `Line ${a}–${b}`;
  }

  // ---------------------------------------------------------------- profiles

  addProfile(kind: ProfileKind): Profile {
    const p = createProfile(kind, `p${++this.idCounter}`);
    this.profiles.set(p.id, p);
    return p;
  }

  /** Delete a profile and detach it from every unit that used it. */
  removeProfile(id: string) {
    this.profiles.delete(id);
    for (const n of this.nodes.values()) {
      if (n.profile?.profileId === id) {
        n.profile.profileId = null;
        n.profile.factor = 1;
      }
    }
  }

  /** Units currently driven by a given profile (one profile → many units). */
  unitsUsingProfile(id: string): Unit[] {
    return [...this.nodes.values()].filter((n) => n.profile?.profileId === id);
  }

  /** Weather at a planning step index under the current scenario + calendar. */
  weatherFor(stepIndex: number): WeatherState {
    const cfg = { startISO: this.planningConfig.startISO, stepMinutes: this.planningConfig.stepMinutes };
    return weatherAt(this.scenario, instantAt(cfg, stepIndex));
  }

  /**
   * Replace the whole system from a system file: topology, configs,
   * market and mode/horizon settings. All transient state is discarded and
   * the file's run mode is re-entered through the normal handoff.
   */
  replaceSystem(file: SystemFile) {
    this.running = false;
    this.nodes.clear();
    this.lines.clear();
    this.nodeFreq.clear();
    this.events = [];
    this.freqHistory.clear();
    this.log = [];
    this.lastLogT = -Infinity;
    this.agcIntegral.clear();
    this.timeS = 0;
    this.accumulator = 0;
    this.counters = {};
    let maxId = 0;
    for (const sn of file.nodes) {
      const n = hydrateNode(sn);
      this.nodes.set(n.id, n);
      this.nodeFreq.set(n.id, NOMINAL_HZ);
      this.counters[n.kind] = (this.counters[n.kind] ?? 0) + 1;
      maxId = Math.max(maxId, idNum(n.id));
    }
    for (const sl of file.lines) {
      if (!this.nodes.has(sl.from) || !this.nodes.has(sl.to)) continue;
      const l = hydrateLine(sl);
      this.lines.set(l.id, l);
      maxId = Math.max(maxId, idNum(l.id));
    }
    this.profiles.clear();
    for (const p of file.profiles) {
      this.profiles.set(p.id, structuredClone(p));
      maxId = Math.max(maxId, idNum(p.id));
    }
    this.scenario = structuredClone(file.scenario);
    this.currentWeather = null;
    this.idCounter = maxId;
    this.market = {
      carbonPricePerT: file.market.carbonPricePerT,
      fuelPricesPerGJ: { ...file.market.fuelPricesPerGJ },
    };
    this.planningConfig = { ...file.planning };
    this.resetPlanningRun();
    this.mode = file.mode;
    if (this.mode === 'planning') this.stepPlanning();
    else this.balance();
  }

  // ---------------------------------------------------------------- controls

  /** One-shot solve: clear the market and jump the system to the balanced point. */
  balance() {
    for (const n of this.nodes.values()) {
      if (hasDemand(n)) n.demand.demandMW = this.loadTargetNow(n);
    }
    this.recomputeIslands();
    for (const isl of this.islands) {
      const units = this.islandMarketUnits(isl);
      const demand = this.islandDemand(isl);
      const { targets } = this.clearIsland(isl, demand);
      for (const u of units) {
        u.dispatch.baseTargetMW = targets.get(u.id) ?? 0;
        u.dispatch.baseMW = u.dispatch.baseTargetMW;
        u.dispatch.agcMW = 0;
      }
      this.agcIntegral.set(isl.key, 0);
      for (const id of isl.nodeIds) this.nodeFreq.set(id, NOMINAL_HZ);
    }
    for (const n of this.nodes.values()) {
      if (n.freq) n.freq.fcrMW = 0;
    }
    this.step(0); // refresh outputs/flows/island stats without advancing time
  }

  /** Reset the run (time, dynamics, protection) but keep the built network. */
  restart() {
    this.timeS = 0;
    this.accumulator = 0;
    this.freqHistory.clear();
    this.log = [];
    this.lastLogT = -Infinity;
    this.events = [];
    this.agcIntegral.clear();
    for (const l of this.lines.values()) {
      l.status = 'healthy';
      l.flowMW = 0;
      l.overloadS = 0;
    }
    for (const n of this.nodes.values()) {
      this.nodeFreq.set(n.id, NOMINAL_HZ);
      n.online = true;
      if (n.dispatch) {
        n.dispatch.baseTargetMW = 0;
        n.dispatch.baseMW = 0;
        n.dispatch.agcMW = 0;
        n.dispatch.outputMW = 0;
      }
      if (n.freq) n.freq.fcrMW = 0;
      if (n.demand) {
        n.demand.demandMW = 0;
        n.demand.servedMW = 0;
      }
      if (n.storage) n.storage.socMWh = n.storage.capacityMWh / 2;
      if (n.inflow) n.inflow.spillMWh = 0;
    }
    this.resetPlanningRun();
    if (this.mode === 'planning') {
      this.stepPlanning();
    } else {
      this.balance();
    }
  }

  /**
   * Advance the simulation by real elapsed time.
   * Dynamic mode: speed × real time in fixed DT physics substeps.
   * Planning mode: `speed` calendar steps per real second, until the horizon.
   */
  tick(realDtS: number) {
    if (!this.running) return;
    if (this.mode === 'planning') {
      this.planningAccum += Math.min(realDtS, 0.25) * this.speed;
      let steps = 0;
      while (this.planningAccum >= 1 && steps < 50) {
        if (!this.stepPlanning()) {
          this.running = false;
          break;
        }
        this.planningAccum -= 1;
        steps++;
      }
      return;
    }
    this.accumulator += Math.min(realDtS, 0.25) * this.speed;
    let steps = 0;
    while (this.accumulator >= DT && steps < 200) {
      this.step(DT);
      this.accumulator -= DT;
      steps++;
    }
  }

  // ------------------------------------------------------------ mode switch

  /**
   * Dual-mode handoff contract (see DECISIONS.md):
   * carries over — topology, all unit/line configuration, storage SoC,
   * unit online flags, line trip status, market params.
   * resets — every sub-second transient (frequency, FCR/AGC components, AGC
   * integrators, histories, protection timers) and the mode's own clock.
   * Entering dynamic re-initialises at the market-cleared balanced point at
   * nominal frequency; entering planning starts a fresh run at step 0 and
   * solves the first step immediately.
   */
  setMode(mode: RunMode) {
    if (mode === this.mode) return;
    this.running = false;
    this.mode = mode;
    if (mode === 'planning') {
      this.resetPlanningRun();
      this.stepPlanning();
    } else {
      this.timeS = 0;
      this.accumulator = 0;
      this.freqHistory.clear();
      this.log = [];
      this.lastLogT = -Infinity;
      this.agcIntegral.clear();
      for (const l of this.lines.values()) l.overloadS = 0;
      for (const n of this.nodes.values()) this.nodeFreq.set(n.id, NOMINAL_HZ);
      this.balance();
    }
  }

  // -------------------------------------------------------- planning driver

  get planningTotalSteps(): number {
    return horizonSteps(this.planningConfig.horizon, this.planningConfig.stepMinutes);
  }

  get planningDone(): boolean {
    return this.planningStepIndex >= this.planningTotalSteps;
  }

  /** Calendar instant of the last solved step (or the start before any). */
  get planningInstant(): CalendarInstant {
    const cfg = { startISO: this.planningConfig.startISO, stepMinutes: this.planningConfig.stepMinutes };
    return instantAt(cfg, Math.max(0, this.planningStepIndex - 1));
  }

  get planningHorizonLabel(): string {
    return HORIZONS[this.planningConfig.horizon].label;
  }

  /** Restart the planning run (keeps network, market, config). */
  resetPlanningRun() {
    this.planningStepIndex = 0;
    this.planningHistory = [];
    this.planningAccum = 0;
  }

  /** Solve one planning step. Returns false when the horizon is complete. */
  stepPlanning(): boolean {
    if (this.mode !== 'planning' || this.planningDone) return false;
    const cfg = { startISO: this.planningConfig.startISO, stepMinutes: this.planningConfig.stepMinutes };
    const instant = instantAt(cfg, this.planningStepIndex);
    const weather = weatherAt(this.scenario, instant);
    this.currentWeather = weather;
    const ctx = {
      instant,
      stepIndex: this.planningStepIndex,
      stepMinutes: this.planningConfig.stepMinutes,
      weather,
      scenario: this.scenario,
    };
    const hooks = {
      profileFactor: (u: Unit): number => {
        const p = u.profile?.profileId ? this.profiles.get(u.profile.profileId) : undefined;
        return p ? profileFactor(p, ctx) : 1;
      },
    };
    const rec = solvePlanningStep(
      this.nodes,
      this.lines,
      this.market,
      this.pricing,
      instant,
      this.planningConfig.stepMinutes,
      this.planningStepIndex,
      hooks,
    );
    rec.weather = weather;
    this.planningHistory.push(rec);
    this.planningStepIndex++;
    this.applyPlanningToIslands(rec);
    return true;
  }

  /** Solve the remaining horizon in one burst. */
  runPlanningToEnd() {
    let guard = 0;
    while (this.stepPlanning() && guard++ < 100000) {
      /* advance */
    }
    this.running = false;
  }

  private applyPlanningToIslands(rec: PlanningStepRecord) {
    this.recomputeIslands();
    for (const isl of this.islands) {
      const r = rec.islands.find((x) => x.key === isl.key);
      if (!r) continue;
      isl.smp = r.price;
      isl.demandMW = r.demandMW;
      isl.suppliedMW = r.suppliedMW;
      isl.shortfallMW = r.unservedMW;
      isl.energised = r.energised;
      isl.freqHz = planningFreq(r.energised);
      isl.inertiaMWs = 0;
      for (const id of isl.nodeIds) this.nodeFreq.set(id, isl.freqHz);
    }
  }

  // ------------------------------------------------------------ physics step

  step(dt: number) {
    this.timeS += dt;

    // 1. Demand units slew toward their (possibly time-varying) targets;
    //    inflow-driven reservoirs keep filling in real time.
    for (const n of this.nodes.values()) {
      if (n.inflow && n.storage && dt > 0) {
        n.storage.socMWh = Math.min(
          n.storage.capacityMWh,
          n.storage.socMWh + (Math.max(0, n.inflow.inflowMW) * dt) / 3600,
        );
      }
      if (!hasDemand(n)) continue;
      const target = this.loadTargetNow(n);
      n.demand.demandMW = slewToward(n.demand.demandMW, target, n.demand.rampRateMWs, dt);
      if (dt === 0) n.demand.demandMW = target;
    }

    this.recomputeIslands();

    for (const isl of this.islands) {
      this.stepIsland(isl, dt);
    }

    // 6. DC power flow per island, then thermal protection.
    this.solveFlows();
    if (dt > 0) this.thermalProtection(dt);

    this.recordHistory();
  }

  private stepIsland(isl: IslandState, dt: number) {
    const members = isl.nodeIds.map((id) => this.nodes.get(id)!);
    const marketUnits = members.filter(isMarketUnit);
    const setpointUnits = members.filter(isSetpointUnit);
    const demandUnits = members.filter(hasDemand);
    const onlineMarket = marketUnits.filter((u) => u.online);
    const formingOnline = members.filter((u) => u.online && isGridForming(u));

    isl.inertiaMWs =
      2 * onlineMarket.reduce((s, u) => s + (u.freq?.inertiaH ?? 0) * u.dispatch.committedMW, 0);
    isl.energised = formingOnline.length > 0;
    isl.demandMW = demandUnits.reduce((s, d) => s + d.demand.demandMW, 0);

    if (!isl.energised) {
      // De-energised island: nothing runs, loads are unserved.
      isl.freqHz = NaN;
      isl.smp = 0;
      isl.shortfallMW = isl.demandMW;
      isl.suppliedMW = 0;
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
      for (const id of isl.nodeIds) this.nodeFreq.set(id, NaN);
      this.agcIntegral.set(isl.key, 0);
      return;
    }

    for (const d of demandUnits) d.demand.servedMW = d.demand.demandMW;

    // Island frequency carried on member nodes (inertia-weighted on merge).
    let f = this.islandFreqFromNodes(isl, onlineMarket);
    const df = f - NOMINAL_HZ;

    // 2. Setpoint units (batteries): signed setpoint + frequency response,
    //    clamped by power rating and SoC gates.
    for (const u of setpointUnits) {
      const d = u.dispatch;
      if (u.freq && u.freq.fcrEnabled && this.fcrEnabled) {
        const raw = clampToBand(droopResponseMW(df, d.committedMW), u.freq.fcrDownMW, u.freq.fcrUpMW);
        u.freq.fcrMW = lagToward(u.freq.fcrMW, raw, dt, FCR_LAG_S);
      } else if (u.freq) {
        u.freq.fcrMW = 0;
      }
      let p = clamp(d.setpointMW + (u.freq?.fcrMW ?? 0), -d.committedMW, d.committedMW);
      if (u.storage) {
        p = socGate(p, u.storage);
        integrateSocDynamic(u.storage, p, dt);
      }
      d.baseTargetMW = d.setpointMW;
      d.baseMW = d.setpointMW;
      d.agcMW = 0;
      d.outputMW = p;
    }
    const setpointNet = setpointUnits.reduce((s, u) => s + u.dispatch.outputMW, 0);

    // 3. Merit-order economic dispatch against residual demand.
    const residualDemand = isl.demandMW - setpointNet;
    const { targets, smp, shortfallMW } = this.clearIsland(isl, residualDemand);
    isl.smp = smp;
    isl.shortfallMW = shortfallMW;
    for (const u of onlineMarket) u.dispatch.baseTargetMW = targets.get(u.id) ?? 0;

    // 4. Market-unit dynamics: base slews at ramp rate, FCR is lagged droop,
    //    AGC integral distributes the restoration signal.
    let agcI = this.agcIntegral.get(isl.key) ?? 0;
    if (this.agcEnabled) {
      const capBase = onlineMarket.reduce((s, u) => s + u.dispatch.committedMW, 0);
      agcI += -df * AGC_KI * capBase * dt;
      const regRange =
        0.5 * capBase + setpointUnits.reduce((s, u) => s + u.dispatch.committedMW, 0);
      agcI = clamp(agcI, -regRange, regRange);
    } else {
      agcI = 0;
    }
    this.agcIntegral.set(isl.key, agcI);

    const agcPool = onlineMarket.filter((u) => u.dispatch.mode === 'balancing');
    const agcUnits: Unit[] = agcPool.length
      ? agcPool
      : onlineMarket.filter((u) => u.freq?.fcrEnabled);
    const agcCapSum = agcUnits.reduce((s, u) => s + u.dispatch!.committedMW, 0);

    for (const u of marketUnits) {
      const d = u.dispatch;
      if (!u.online) {
        d.baseMW = 0;
        d.agcMW = 0;
        d.outputMW = 0;
        if (u.freq) u.freq.fcrMW = 0;
        continue;
      }
      d.baseMW = slewToward(d.baseMW, d.baseTargetMW, d.rampRateMWs, dt);

      if (u.freq && u.freq.fcrEnabled && this.fcrEnabled) {
        const raw = clampToBand(droopResponseMW(df, d.committedMW), u.freq.fcrDownMW, u.freq.fcrUpMW);
        u.freq.fcrMW = lagToward(u.freq.fcrMW, raw, dt, FCR_LAG_S);
      } else if (u.freq) {
        u.freq.fcrMW = 0;
      }

      d.agcMW =
        this.agcEnabled && agcCapSum > 0 && agcUnits.includes(u)
          ? agcI * (d.committedMW / agcCapSum)
          : 0;

      let out = clamp(d.baseMW + (u.freq?.fcrMW ?? 0) + d.agcMW, 0, d.committedMW);
      // Storage-backed market units (hydro dams) cannot generate from empty.
      if (u.storage) {
        out = socGate(out, u.storage);
        integrateSocDynamic(u.storage, out, dt);
      }
      d.outputMW = out;
    }

    // 5. Aggregate swing: frequency integrates the residual imbalance.
    const supply = onlineMarket.reduce((s, u) => s + u.dispatch.outputMW, 0) + setpointNet;
    isl.suppliedMW = supply;
    const damping = LOAD_DAMPING_PER_HZ * isl.demandMW * df;
    const imbalance = supply - isl.demandMW - damping;
    if (dt > 0 && isl.inertiaMWs > 0) {
      f += ((imbalance * NOMINAL_HZ) / isl.inertiaMWs) * dt;
    }
    isl.freqHz = f;
    for (const id of isl.nodeIds) this.nodeFreq.set(id, f);

    // Over/under-frequency protection on grid-forming units.
    if (f < GEN_TRIP_LOW_HZ || f > GEN_TRIP_HIGH_HZ) {
      for (const g of formingOnline) {
        g.online = false;
        this.events.push({
          t: this.timeS,
          message: `${g.name} tripped on ${f < GEN_TRIP_LOW_HZ ? 'under' : 'over'}-frequency (${f.toFixed(2)} Hz)`,
        });
      }
    }
  }

  private solveFlows() {
    for (const l of this.lines.values()) if (l.status === 'healthy') l.flowMW = 0;
    const allLines = [...this.lines.values()];
    for (const isl of this.islands) {
      const inj = new Map<string, number>();
      const slack = new Map<string, number>();
      for (const id of isl.nodeIds) {
        const n = this.nodes.get(id)!;
        const p = (n.dispatch?.outputMW ?? 0) - (n.demand?.servedMW ?? 0);
        if (isMarketUnit(n) && n.freq) {
          slack.set(id, n.online ? n.freq.inertiaH * n.dispatch.committedMW : 0);
        }
        inj.set(id, p);
      }
      const flows = solveDcFlow(isl.nodeIds, inj, slack, allLines);
      for (const [id, f] of flows) {
        const l = this.lines.get(id);
        if (l) l.flowMW = f;
      }
    }
  }

  private thermalProtection(dt: number) {
    let changed = false;
    for (const l of this.lines.values()) {
      if (l.status !== 'healthy') continue;
      if (Math.abs(l.flowMW) > l.limitMW) {
        l.overloadS += dt;
        if (l.overloadS >= LINE_OVERLOAD_TRIP_S) {
          l.status = 'tripped';
          l.flowMW = 0;
          l.overloadS = 0;
          this.events.push({ t: this.timeS, message: `${this.lineName(l)} tripped on thermal overload` });
          changed = true;
        }
      } else {
        l.overloadS = Math.max(0, l.overloadS - dt);
      }
    }
    if (changed) this.refreshStatics();
  }

  // ------------------------------------------------------------------ helpers

  /** Effective offer for a unit under current market params ($/MWh). */
  offerOf = (u: Unit): number => effectiveOffer(u, this.market);

  /** Offered capacity in dynamic mode: rating × last-known profile factor. */
  private dynamicCapOf = (u: Unit): number =>
    (u.dispatch?.committedMW ?? 0) * (u.profile?.factor ?? 1);

  /** Clear one island's energy market through the pricing scheme. */
  private clearIsland(isl: IslandState, demandMW: number) {
    const demandByNode = new Map<string, number>();
    for (const d of this.islandDemandUnits(isl)) {
      demandByNode.set(d.id, (demandByNode.get(d.id) ?? 0) + d.demand.demandMW);
    }
    const res = this.pricing.clear({
      units: this.islandMarketUnits(isl),
      demandMW,
      nodeIds: isl.nodeIds,
      demandByNode,
      lines: [...this.lines.values()],
      market: this.market,
      capOf: this.dynamicCapOf,
    });
    return { targets: res.targets, smp: res.prices.systemPrice, shortfallMW: res.shortfallMW };
  }

  private recomputeIslands() {
    const groups = findIslands([...this.nodes.values()], [...this.lines.values()]);
    this.islands = groups.map((nodeIds) => ({
      key: nodeIds[0],
      nodeIds,
      freqHz: NOMINAL_HZ,
      smp: 0,
      agcIntegralMW: 0,
      demandMW: 0,
      suppliedMW: 0,
      shortfallMW: 0,
      inertiaMWs: 0,
      energised: false,
    }));
    // Drop AGC integrators for islands that no longer exist.
    const keys = new Set(this.islands.map((i) => i.key));
    for (const k of [...this.agcIntegral.keys()]) {
      if (!keys.has(k)) this.agcIntegral.delete(k);
    }
    for (const isl of this.islands) {
      isl.agcIntegralMW = this.agcIntegral.get(isl.key) ?? 0;
    }
  }

  private refreshStatics() {
    this.recomputeIslands();
  }

  private islandFreqFromNodes(isl: IslandState, onlineMarket: (Unit & { dispatch: NonNullable<Unit['dispatch']> })[]): number {
    // Inertia-weighted average of the members' previous island frequency:
    // on a merge the heavier island dominates; on a split both halves
    // inherit the parent's frequency.
    let wSum = 0;
    let fSum = 0;
    for (const u of onlineMarket) {
      const f = this.nodeFreq.get(u.id);
      if (f !== undefined && Number.isFinite(f)) {
        const w = (u.freq?.inertiaH ?? 0) * u.dispatch.committedMW;
        wSum += w;
        fSum += f * w;
      }
    }
    if (wSum > 0) return fSum / wSum;
    for (const id of isl.nodeIds) {
      const f = this.nodeFreq.get(id);
      if (f !== undefined && Number.isFinite(f)) return f;
    }
    return NOMINAL_HZ;
  }

  private loadTargetNow(l: Unit & { demand: NonNullable<Unit['demand']> }): number {
    // In dynamic mode a profile-driven load holds the factor last evaluated
    // in planning (the dual-mode handoff carries the operating point over).
    return demandTargetNow(l.demand, this.timeS) * (l.profile?.factor ?? 1);
  }

  /** Market units (dispatchable, non-setpoint) in an island — the old "gens". */
  islandMarketUnits(isl: IslandState) {
    return isl.nodeIds.map((id) => this.nodes.get(id)!).filter(isMarketUnit);
  }
  /** Setpoint (self-scheduled) units in an island — the old "storage". */
  islandSetpointUnits(isl: IslandState) {
    return isl.nodeIds.map((id) => this.nodes.get(id)!).filter(isSetpointUnit);
  }
  /** Demand-trait units in an island — the old "loads". */
  islandDemandUnits(isl: IslandState) {
    return isl.nodeIds.map((id) => this.nodes.get(id)!).filter(hasDemand);
  }
  islandDemand(isl: IslandState): number {
    return (
      this.islandDemandUnits(isl).reduce((s, d) => s + d.demand.demandMW, 0) -
      this.islandSetpointUnits(isl).reduce((s, u) => s + u.dispatch.outputMW, 0)
    );
  }
  islandOf(nodeId: string): IslandState | undefined {
    return this.islands.find((i) => i.nodeIds.includes(nodeId));
  }

  // ------------------------------------------------------------------ history

  private recordHistory() {
    const liveKeys = new Set<string>();
    for (const isl of this.islands) {
      liveKeys.add(isl.key);
      let buf = this.freqHistory.get(isl.key);
      if (!buf) {
        buf = [];
        this.freqHistory.set(isl.key, buf);
      }
      buf.push({ t: this.timeS, f: isl.freqHz });
      const cutoff = this.timeS - HISTORY_WINDOW_S;
      while (buf.length && buf[0].t < cutoff) buf.shift();
    }
    for (const k of [...this.freqHistory.keys()]) {
      if (!liveKeys.has(k)) this.freqHistory.delete(k);
    }

    if (this.timeS - this.lastLogT >= LOG_INTERVAL_S && this.log.length < LOG_MAX_SAMPLES) {
      this.lastLogT = this.timeS;
      const all = [...this.nodes.values()];
      this.log.push({
        t: round3(this.timeS),
        islands: this.islands.map((i) => ({
          key: i.key,
          freqHz: Number.isFinite(i.freqHz) ? round3(i.freqHz) : null,
          smp: round3(i.smp),
          demandMW: round3(i.demandMW),
          suppliedMW: round3(i.suppliedMW),
          shortfallMW: round3(i.shortfallMW),
        })),
        generators: all.filter(isMarketUnit).map((u) => ({
          id: u.id, name: u.name, online: u.online,
          baseMW: round3(u.dispatch.baseMW), fcrMW: round3(u.freq?.fcrMW ?? 0),
          agcMW: round3(u.dispatch.agcMW), outputMW: round3(u.dispatch.outputMW),
        })),
        storage: all.filter((u) => isSetpointUnit(u) && hasStorage(u)).map((u) => ({
          id: u.id, name: u.name, powerMW: round3(u.dispatch!.outputMW), socMWh: round3(u.storage!.socMWh),
        })),
        loads: all.filter(hasDemand).map((u) => ({
          id: u.id, name: u.name, demandMW: round3(u.demand.demandMW), servedMW: round3(u.demand.servedMW),
        })),
        lines: [...this.lines.values()].map((l) => ({
          id: l.id, status: l.status, flowMW: round3(l.flowMW), limitMW: l.limitMW,
        })),
      });
    }
  }

  exportData(): string {
    return JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        mode: this.mode,
        simTimeS: round3(this.timeS),
        events: this.events,
        samples: this.log,
        planning: this.planningHistory.length
          ? { config: this.planningConfig, steps: this.planningHistory }
          : undefined,
      },
      null,
      1,
    );
  }
}

function idNum(id: string): number {
  const m = id.match(/\d+/);
  return m ? parseInt(m[0], 10) : 0;
}
function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

export { unitSpec };
