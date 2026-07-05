import {
  AGC_KI,
  DROOP,
  FCR_LAG_S,
  GEN_TRIP_HIGH_HZ,
  GEN_TRIP_LOW_HZ,
  LINE_OVERLOAD_TRIP_S,
  LOAD_DAMPING_PER_HZ,
  NOMINAL_HZ,
  isGenerator,
  isLoad,
  isStorage,
  type GeneratorNode,
  type GridNode,
  type IslandState,
  type Line,
  type LoadNode,
  type NodeKind,
  type StorageNode,
} from './types';
import { findIslands } from './network';
import { solveDcFlow } from './dcflow';
import { SmpPricing, effectiveOffer, type PricingScheme } from './pricing';
import { defaultMarketParams, type MarketParams } from './tech';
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
import { hydrateLine, hydrateNode, type SystemFileV1 } from './serialize';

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
  nodes = new Map<string, GridNode>();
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

  // ---- run mode (dynamic = sub-second physics; planning = quasi-steady) ----
  mode: RunMode = 'dynamic';
  planningConfig: PlanningConfig = { stepMinutes: 60, horizon: 'week', startISO: DEFAULT_START_ISO };
  planningStepIndex = 0;
  planningHistory: PlanningStepRecord[] = [];
  private planningAccum = 0;

  /** Per-island frequency traces for charting, keyed by island key. */
  freqHistory = new Map<string, FreqSample[]>();

  private idCounter = 0;
  private counters: Record<NodeKind, number> = { generator: 0, load: 0, storage: 0, junction: 0 };
  private nodeFreq = new Map<string, number>(); // last island frequency seen at each node
  private agcIntegral = new Map<string, number>(); // keyed by island key
  private accumulator = 0;
  private lastLogT = -Infinity;
  private log: Record<string, unknown>[] = [];

  // ---------------------------------------------------------------- topology

  addNode(kind: NodeKind, x: number, y: number): GridNode {
    const id = `n${++this.idCounter}`;
    const seq = ++this.counters[kind];
    let node: GridNode;
    switch (kind) {
      case 'generator':
        node = {
          id, kind, x, y,
          name: `Gen ${seq}`,
          committedMW: 100,
          tech: 'ccgt',
          offerPrice: null, // offer at tech marginal cost unless overridden
          mode: 'loadfollow',
          rampRateMWs: 2,
          inertiaH: 5,
          fcrEnabled: true,
          fcrUpMW: 10,
          fcrDownMW: 10,
          online: true,
          baseTargetMW: 0,
          baseMW: 0,
          fcrMW: 0,
          agcMW: 0,
          outputMW: 0,
        } satisfies GeneratorNode;
        break;
      case 'load':
        node = {
          id, kind, x, y,
          name: `Load ${seq}`,
          demandTargetMW: 80,
          rampRateMWs: 2,
          autoCurve: false,
          demandMW: 0,
          servedMW: 0,
        } satisfies LoadNode;
        break;
      case 'storage':
        node = {
          id, kind, x, y,
          name: `Storage ${seq}`,
          capacityMWh: 50,
          maxPowerMW: 40,
          setpointMW: 0,
          freqResponse: true,
          socMWh: 25,
          fcrMW: 0,
          powerMW: 0,
        } satisfies StorageNode;
        break;
      case 'junction':
        node = { id, kind, x, y, name: `Bus ${seq}` };
        break;
    }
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

  /**
   * Replace the whole system from a v1 system file: topology, configs,
   * market and mode/horizon settings. All transient state is discarded and
   * the file's run mode is re-entered through the normal handoff.
   */
  replaceSystem(file: SystemFileV1) {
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
    this.counters = { generator: 0, load: 0, storage: 0, junction: 0 };
    let maxId = 0;
    for (const sn of file.nodes) {
      const n = hydrateNode(sn);
      this.nodes.set(n.id, n);
      this.nodeFreq.set(n.id, NOMINAL_HZ);
      this.counters[n.kind]++;
      maxId = Math.max(maxId, idNum(n.id));
    }
    for (const sl of file.lines) {
      if (!this.nodes.has(sl.from) || !this.nodes.has(sl.to)) continue;
      const l = hydrateLine(sl);
      this.lines.set(l.id, l);
      maxId = Math.max(maxId, idNum(l.id));
    }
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
      if (isLoad(n)) n.demandMW = this.loadTargetNow(n);
    }
    this.recomputeIslands();
    for (const isl of this.islands) {
      const gens = this.islandGens(isl);
      const demand = this.islandDemand(isl);
      const { targets } = this.clearIsland(isl, demand);
      for (const g of gens) {
        g.baseTargetMW = targets.get(g.id) ?? 0;
        g.baseMW = g.baseTargetMW;
        g.fcrMW = 0;
        g.agcMW = 0;
      }
      this.agcIntegral.set(isl.key, 0);
      for (const id of isl.nodeIds) this.nodeFreq.set(id, NOMINAL_HZ);
    }
    for (const n of this.nodes.values()) {
      if (isStorage(n)) n.fcrMW = 0;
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
      if (isGenerator(n)) {
        n.online = true;
        n.baseTargetMW = 0;
        n.baseMW = 0;
        n.fcrMW = 0;
        n.agcMW = 0;
        n.outputMW = 0;
      } else if (isLoad(n)) {
        n.demandMW = 0;
        n.servedMW = 0;
      } else if (isStorage(n)) {
        n.socMWh = n.capacityMWh / 2;
        n.fcrMW = 0;
        n.powerMW = 0;
      }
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
   * generator online flags, line trip status, market params.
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
    const rec = solvePlanningStep(
      this.nodes,
      this.lines,
      this.market,
      this.pricing,
      instant,
      this.planningConfig.stepMinutes,
      this.planningStepIndex,
    );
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

    // 1. Loads slew toward their (possibly time-varying) targets.
    for (const n of this.nodes.values()) {
      if (!isLoad(n)) continue;
      const target = this.loadTargetNow(n);
      const maxStep = n.rampRateMWs * dt;
      n.demandMW += clamp(target - n.demandMW, -maxStep, maxStep);
      if (dt === 0) n.demandMW = target;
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
    const gens = this.islandGens(isl);
    const stores = this.islandStorage(isl);
    const loads = this.islandLoads(isl);
    const online = gens.filter((g) => g.online);

    isl.inertiaMWs = 2 * online.reduce((s, g) => s + g.inertiaH * g.committedMW, 0);
    isl.energised = online.length > 0;
    isl.demandMW = loads.reduce((s, l) => s + l.demandMW, 0);

    if (!isl.energised) {
      // De-energised island: nothing runs, loads are unserved.
      isl.freqHz = NaN;
      isl.smp = 0;
      isl.shortfallMW = isl.demandMW;
      isl.suppliedMW = 0;
      for (const g of gens) {
        g.baseTargetMW = 0; g.baseMW = 0; g.fcrMW = 0; g.agcMW = 0; g.outputMW = 0;
      }
      for (const s of stores) { s.fcrMW = 0; s.powerMW = 0; }
      for (const l of loads) l.servedMW = 0;
      for (const id of isl.nodeIds) this.nodeFreq.set(id, NaN);
      this.agcIntegral.set(isl.key, 0);
      return;
    }

    for (const l of loads) l.servedMW = l.demandMW;

    // Island frequency carried on member nodes (inertia-weighted on merge).
    let f = this.islandFreqFromNodes(isl, online);
    const df = f - NOMINAL_HZ;

    // 2. Storage: setpoint + frequency response, clamped by power and SoC.
    for (const s of stores) {
      if (s.freqResponse && this.fcrEnabled) {
        const raw = (-df / (DROOP * NOMINAL_HZ)) * s.maxPowerMW;
        s.fcrMW += dt > 0 ? ((raw - s.fcrMW) * dt) / FCR_LAG_S : 0;
      } else {
        s.fcrMW = 0;
      }
      let p = clamp(s.setpointMW + s.fcrMW, -s.maxPowerMW, s.maxPowerMW);
      if (s.socMWh <= 0 && p > 0) p = 0; // empty: can't discharge
      if (s.socMWh >= s.capacityMWh && p < 0) p = 0; // full: can't charge
      s.powerMW = p;
      if (dt > 0) s.socMWh = clamp(s.socMWh - (p * dt) / 3600, 0, s.capacityMWh);
    }
    const storageNet = stores.reduce((s, st) => s + st.powerMW, 0);

    // 3. Merit-order economic dispatch against residual demand.
    const residualDemand = isl.demandMW - storageNet;
    const { targets, smp, shortfallMW } = this.clearIsland(isl, residualDemand);
    isl.smp = smp;
    isl.shortfallMW = shortfallMW;
    for (const g of online) g.baseTargetMW = targets.get(g.id) ?? 0;

    // 4. Generator dynamics: base slews at ramp rate, FCR is lagged droop,
    //    AGC integral distributes the restoration signal.
    let agcI = this.agcIntegral.get(isl.key) ?? 0;
    if (this.agcEnabled) {
      const capBase = online.reduce((s, g) => s + g.committedMW, 0);
      agcI += -df * AGC_KI * capBase * dt;
      const regRange = 0.5 * capBase + stores.reduce((s, st) => s + st.maxPowerMW, 0);
      agcI = clamp(agcI, -regRange, regRange);
    } else {
      agcI = 0;
    }
    this.agcIntegral.set(isl.key, agcI);

    const agcPool = online.filter((g) => g.mode === 'balancing');
    const agcUnits: GeneratorNode[] = agcPool.length
      ? agcPool
      : online.filter((g) => g.fcrEnabled);
    const agcCapSum = agcUnits.reduce((s, g) => s + g.committedMW, 0);

    for (const g of gens) {
      if (!g.online) {
        g.baseMW = 0; g.fcrMW = 0; g.agcMW = 0; g.outputMW = 0;
        continue;
      }
      const maxStep = g.rampRateMWs * dt;
      g.baseMW += clamp(g.baseTargetMW - g.baseMW, -maxStep, maxStep);

      if (g.fcrEnabled && this.fcrEnabled) {
        const raw = clamp((-df / (DROOP * NOMINAL_HZ)) * g.committedMW, -g.fcrDownMW, g.fcrUpMW);
        g.fcrMW += dt > 0 ? ((raw - g.fcrMW) * dt) / FCR_LAG_S : 0;
      } else {
        g.fcrMW = 0;
      }

      g.agcMW = this.agcEnabled && agcCapSum > 0 && agcUnits.includes(g)
        ? agcI * (g.committedMW / agcCapSum)
        : 0;

      g.outputMW = clamp(g.baseMW + g.fcrMW + g.agcMW, 0, g.committedMW);
    }

    // 5. Aggregate swing: frequency integrates the residual imbalance.
    const supply = online.reduce((s, g) => s + g.outputMW, 0) + storageNet;
    isl.suppliedMW = supply;
    const damping = LOAD_DAMPING_PER_HZ * isl.demandMW * df;
    const imbalance = supply - isl.demandMW - damping;
    if (dt > 0 && isl.inertiaMWs > 0) {
      f += ((imbalance * NOMINAL_HZ) / isl.inertiaMWs) * dt;
    }
    isl.freqHz = f;
    for (const id of isl.nodeIds) this.nodeFreq.set(id, f);

    // Over/under-frequency generator protection.
    if (f < GEN_TRIP_LOW_HZ || f > GEN_TRIP_HIGH_HZ) {
      for (const g of online) {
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
  offerOf = (g: GeneratorNode): number => effectiveOffer(g, this.market);

  /** Clear one island's energy market through the pricing scheme. */
  private clearIsland(isl: IslandState, demandMW: number) {
    const demandByNode = new Map<string, number>();
    for (const l of this.islandLoads(isl)) {
      demandByNode.set(l.id, (demandByNode.get(l.id) ?? 0) + l.demandMW);
    }
    const res = this.pricing.clear({
      gens: this.islandGens(isl),
      demandMW,
      nodeIds: isl.nodeIds,
      demandByNode,
      lines: [...this.lines.values()],
      market: this.market,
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

  private islandFreqFromNodes(isl: IslandState, online: GeneratorNode[]): number {
    // Inertia-weighted average of the members' previous island frequency:
    // on a merge the heavier island dominates; on a split both halves
    // inherit the parent's frequency.
    let wSum = 0;
    let fSum = 0;
    for (const g of online) {
      const f = this.nodeFreq.get(g.id);
      if (f !== undefined && Number.isFinite(f)) {
        const w = g.inertiaH * g.committedMW;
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

  private loadTargetNow(l: LoadNode): number {
    if (!l.autoCurve) return l.demandTargetMW;
    const t = this.timeS;
    const wobble =
      0.25 * Math.sin((2 * Math.PI * t) / 120) + 0.08 * Math.sin((2 * Math.PI * t) / 37 + 1.3);
    return Math.max(0, l.demandTargetMW * (1 + wobble));
  }

  islandGens(isl: IslandState): GeneratorNode[] {
    return isl.nodeIds.map((id) => this.nodes.get(id)!).filter(isGenerator);
  }
  islandLoads(isl: IslandState): LoadNode[] {
    return isl.nodeIds.map((id) => this.nodes.get(id)!).filter(isLoad);
  }
  islandStorage(isl: IslandState): StorageNode[] {
    return isl.nodeIds.map((id) => this.nodes.get(id)!).filter(isStorage);
  }
  islandDemand(isl: IslandState): number {
    return (
      this.islandLoads(isl).reduce((s, l) => s + l.demandMW, 0) -
      this.islandStorage(isl).reduce((s, st) => s + st.powerMW, 0)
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
        generators: [...this.nodes.values()].filter(isGenerator).map((g) => ({
          id: g.id, name: g.name, online: g.online,
          baseMW: round3(g.baseMW), fcrMW: round3(g.fcrMW), agcMW: round3(g.agcMW), outputMW: round3(g.outputMW),
        })),
        storage: [...this.nodes.values()].filter(isStorage).map((s) => ({
          id: s.id, name: s.name, powerMW: round3(s.powerMW), socMWh: round3(s.socMWh),
        })),
        loads: [...this.nodes.values()].filter(isLoad).map((l) => ({
          id: l.id, name: l.name, demandMW: round3(l.demandMW), servedMW: round3(l.servedMW),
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

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}
function idNum(id: string): number {
  const m = id.match(/\d+/);
  return m ? parseInt(m[0], 10) : 0;
}
function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}
