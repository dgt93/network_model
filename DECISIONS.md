# Design decisions

Significant choices made while building GridSim, in rough order of importance.

## 0. Architecture survey (written before the dual-mode fork)

State of the codebase at commit `2a55197`, recorded before extending it:

- **Simulation core** (`src/sim/`, zero DOM imports, unit-tested headlessly):
  - `engine.ts` — the `Engine` class owns the system: `nodes: Map<id, GridNode>`,
    `lines: Map<id, Line>`, plus derived `islands: IslandState[]`. Topology CRUD
    (`addNode/addLine/remove*/trip/reclose`) lives here. Time advances via
    `tick(realDt)` → fixed `DT = 0.1 s` substeps of `step(dt)`. Each step: slew
    loads toward targets → recompute islands (connected components over healthy
    lines) → per island: storage FCR + SoC, merit dispatch of residual demand,
    generator base-point slew at ramp rate, lagged droop FCR, AGC integrator,
    aggregate swing equation `df/dt = f0·ΔP / (2ΣHS)` with load damping → DC
    flow → thermal line protection (>100 % for 5 s trips) and over/under-frequency
    generator protection. History buffers (frequency traces, a 0.5 s-interval
    run log) are kept on the engine for the UI and data export.
  - `types.ts` — the unit model: a discriminated union `GridNode =
    GeneratorNode | LoadNode | StorageNode | JunctionNode` of plain mutable
    interfaces (no classes); each carries **config fields** (committedMW,
    offerPrice, mode, ramp, inertia, FCR bands…) and **dynamic-state fields**
    (baseMW, fcrMW, agcMW, outputMW, demandMW, servedMW, socMWh…) side by side.
    Physics constants (nominal Hz, VOLL, droop, trip thresholds) are module
    constants here.
  - `dispatch.ts` — `meritDispatch(gens, demandMW)`: pure function, per-island
    merit-order clearing by `offerPrice` (a static number on the generator).
    Returns base-point targets, a single island SMP, and shortfall. Mode
    semantics: fixed (self-scheduled), loadfollow (marginal-capable), merchant
    (all-or-nothing), balancing (AGC-only). FCR-up reserve is carved out of the
    energy offer. `meritStack()` builds the supply-stack chart data.
  - `dcflow.ts` — `solveDcFlow(nodeIds, injections, slackWeights, lines)`: pure
    DC power flow (`B'θ = P`, Gaussian elimination) with a distributed slack
    weighted by generator inertia to absorb the mid-transient mismatch.
  - `network.ts` — `findIslands(nodes, lines)`: connected components over
    healthy lines; each island gets independent frequency/dispatch/price.
- **Dispatch/market structure**: one clearing per island per physics step;
  price formation is a single system price (SMP) per island, congestion is not
  priced (decision 1 below). The offer number is entered directly by the user —
  there is no cost model behind it.
- **Rendering / UI** (`src/ui/`, reads engine state, writes config fields):
  `renderer.ts` (canvas world view), `interactions.ts` (pan/zoom/drag/context
  menu), `panel.ts` (properties editor bound straight onto the live node/line
  objects), `stats.ts` (per-island HTML stats), `charts.ts` (frequency history
  + merit-order canvas charts), `theme.ts` (palette). `main.ts` wires one
  `requestAnimationFrame` loop: `engine.tick(dt)` then draw everything. The
  coupling direction is strictly UI → engine; the sim never imports UI.
- **Tests** (`tests/`, vitest): swing integration rate, FCR droop equilibrium,
  AGC restoration, islanding, protection, storage SoC, dispatch clearing cases,
  DC-flow cases. No golden-master/regression coverage of full time-series yet.

Implications for the fork: the engine is single-mode and hard-wires the 0.1 s
physics loop inside `step()`; dispatch assumes a static offer price; there is
no serialization of the *system* (only a time-series export); prices are a
single scalar per island throughout engine, stats and charts.

## 1. Congestion vs. the single SMP (the mandated decision)

**Decision: one uniform SMP per island, computed from *unconstrained* merit-order
clearing. Congestion is not priced — it is modelled physically: line loading is
displayed live, and a line held above its thermal limit for 5 s trips on
overload protection, splitting or degrading the network.**

The three candidate treatments were:

1. **Ignore congestion in the price** (chosen) — clear the whole island's stack
   against island demand; SMP is the marginal offer.
2. **Physical redispatch** — detect overloads and move generation between buses
   until flows are feasible (a security-constrained dispatch), still with one
   price.
3. **Nodal prices (LMP)** — solve an optimal power flow and let prices differ
   per bus when a constraint binds.

Why (1): this is an educational real-time toy whose core lesson is the
*frequency ↔ imbalance ↔ merit-order* feedback loop. Options (2) and (3) both
require an embedded LP/OPF solver running every tick; that is a lot of machinery
whose effect on screen is subtle, and it *obscures* the merit-order story the
Merit Order chart tells (the chart would no longer match what units actually do).
Option (1) keeps price formation transparently equal to the visible supply
stack, while congestion still has real consequences the user can see and feel:
the line colours toward orange, hits red, and five seconds later protection
removes it — often creating an island, a frequency excursion, and possibly a
cascade. That consequence chain ("uniform price ignored the constraint, the
constraint bit back") is itself the honest lesson about why real markets went
nodal or zonal. The choice is also the historically accurate one: many real
markets (e.g. GB) run exactly this model — uniform price plus physical
constraint management.

## 2. Stack & platform

Vite + TypeScript, **no framework**, Canvas 2D, Vitest. The app is one canvas
plus a couple of side panels; a framework would only add indirection between the
sim loop and the DOM. The sim core (`src/sim/`) has zero DOM imports and is unit
tested headlessly; the UI (`src/ui/`) only reads engine state and writes
parameters.

## 3. Frequency model: one aggregate swing equation per island

Each island has a single frequency state integrating
`df/dt = f0 · ΔP / (2·Σ Hᵢ·Sᵢ)` with load-frequency damping (2 %/Hz of island
load). Individual machine angles/electromechanical oscillations are out of scope
— DC flow has no dynamics, so per-machine swing would add complexity without
changing what the user sees. The visible dip-and-recover shape comes from the
interaction of inertia, the 1.5 s first-order lag on FCR delivery (a governor
time constant), the AGC integrator, and generator ramp limits.

Island identity across topology changes: frequency is carried on member nodes,
so a **split** inherits the parent frequency on both sides and a **merge** takes
the inertia-weighted average. The AGC integrator is keyed by the island's lowest
node id and resets when that changes — acceptable, since a topology change *is*
a disturbance.

## 4. Why frequency moves at all (generator ramp limits)

If merit dispatch rebalanced supply instantly every tick, frequency would never
deviate. Generators therefore slew their base point toward the dispatch target
at a configurable **ramp rate (MW/s)** — not in the original spec's parameter
list, but physically necessary for the spec's own requirement that frequency
"visibly dip and recover". The gap between where dispatch wants generation and
where it physically is, is exactly what FCR and AGC exist to bridge.

## 5. Dispatch-mode semantics

- **Fixed** — self-scheduled at committed MW; price-insensitive; never sets SMP.
- **Load-Follow** — offered into the stack; partially dispatchable; sets SMP
  when marginal.
- **Merchant** — offered into the stack **all-or-nothing** (runs whole or not at
  all). Its lumpiness can leave small imbalances for FCR/AGC to mop up, which is
  deliberate and instructive.
- **Balancing** — withheld from the energy market entirely; base point 0; moves
  only on the AGC signal (a pure regulation unit).

AGC distributes to Balancing units pro-rata capacity; if an island has none, it
falls back to FCR-enabled units, so secondary control still works on simple
grids.

## 6. FCR reserve is carved out of the energy offer

A merit-dispatched generator with FCR enabled offers `committed − FCR-up` into
the energy market, so primary reserve headroom genuinely exists. Without the
carve-out, a fully dispatched unit's advertised FCR-up band would be fiction
(output is capped at committed MW). Fixed-mode units get no carve-out — if you
self-schedule at maximum, you really do have FCR-down only. Scarcity beyond the
stack is priced at a VOLL of $3,000/MWh.

## 7. Protection & failure states

- **Line thermal**: >100 % loading sustained 5 s → trip (see decision 1).
- **Generator over/under-frequency**: outside 47.5–52.5 Hz every generator in
  the island trips, de-energising it (loads unserved, frequency shown as
  "de-energised"). This gives the "keep the lights on" game a real fail state
  and makes cascades possible. Recovery is manual: re-enable units in the
  properties panel (Online checkbox) or reclose lines, or press Restart.
- Islands with no online generator are **dark**: no inertia means no defined
  frequency, so storage alone cannot hold an island (grid-forming inverters are
  out of scope).

## 8. DC power flow details

Standard `B'θ = P` solve per island (Gaussian elimination — fine at toy scale).
Mid-transient the injections don't sum to zero (that residual is what drives
frequency), so a **distributed slack weighted by generator inertia** removes the
mismatch before solving — approximating where imbalance power physically comes
from (the machines' rotors).

## 9. Simulation timing

Fixed physics step of 0.1 s, accumulated from real frame time × the 1–10×
speed slider (up to 200 substeps/frame cap). Determinism lives in the fixed
step; the UI only chooses how many steps to take.

## 10. Charts (dynamic mode)

Built per the dataviz method: dark-surface palette validated with the skill's
CVD/contrast validator (categorical set passes; adjacent-pair CVD in the floor
band is mitigated with legends + direct labels, which both charts have).
Frequency history assigns island colors stably by island key (color follows the
entity); the merit chart colors segments by generator with 2 px surface gaps,
a demand line, and an SMP marker clamped at VOLL.

---

# The dual-mode fork (planning mode, taxonomy, and the three seams)

Decisions made while forking the engine into a dynamic/planning dual-mode
operational model. Golden-master tests (`tests/golden.test.ts`) were written
against the pre-fork engine first and stayed green throughout: dynamic-mode
numerics are bit-identical to the pre-fork behaviour.

## 11. Run-mode architecture: one Engine, two step paths

**Decision: keep a single `Engine` owning the system (nodes/lines/islands) and
fork inside it — `mode: 'dynamic' | 'planning'` selects which stepping path
`tick()` drives. The planning solver itself is a pure function
(`solvePlanningStep` in `planning.ts`) that takes the system maps and returns a
step record, so it is unit-testable with no Engine at all.**

Alternatives considered: (a) two engine classes over a shared network model —
rejected because every UI surface (renderer, panel, stats, interactions) holds
an `Engine` reference and reads the same node fields (`outputMW`, `flowMW`,
`servedMW`, `smp`); splitting the class would force an abstraction layer through
all of them for no testability gain, since the planning math already lives in a
pure module. (b) A mode strategy object — more indirection than two small
methods warrant at this scale.

Planning mode runs **no sub-second machinery at all**: no swing equation, no
FCR/AGC, no governor lag, no protection timers. Its simplifications, each
deliberate and documented here:

- **No ramp constraints between steps.** At 30–60 min per step, nearly every
  unit can traverse its full range (even 0.5 MW/s covers 900 MW in 30 min), so
  dispatch applies instantly. Inter-temporal ramp coupling arrives, if ever,
  with unit commitment — out of scope.
- **Loads sit exactly at their target** (no slew, no `autoCurve` wobble — that
  is a seconds-scale animation). Demand profiles are explicitly deferred.
- **Line overloads are violations, not trips.** The 5-second thermal timer is a
  dynamic phenomenon; a production-cost model reports the constraint breach
  (stats panel + step record) and keeps solving. Manually tripped lines do stay
  tripped — outage studies work in both modes.
- **Storage follows its setpoint** clamped by power rating and by average-power
  energy limits over the step, and SoC integrates per step. No arbitrage
  optimisation — that is a future co-optimisation, not a default behaviour.
- **Frequency is nominal by definition** (50 Hz energised, de-energised
  otherwise): quasi-steady state assumes balancing succeeded within the step.

The planning driver reuses the `speed` slider as *calendar steps per real
second* plus a "Run to end" burst button; the calendar (`calendar.ts`) maps
step index → UTC date/time with weekday/weekend classification (UTC on purpose:
no DST discontinuities in a toy calendar).

## 12. Technology & cost taxonomy

**Decision: `tech: TechType` on every generator (coal, CCGT, OCGT, nuclear,
hydro, wind, solar, biomass) with per-tech heat rate, fuel, emissions factor,
VOM and default inertia/ramp (`tech.ts`). Marginal cost = heat rate × fuel
price + emissions rate × carbon price + VOM, from system-wide `MarketParams`
(4 fuel prices + carbon price, editable in the Market panel).**

The manual override is encoded in the *existing* field: `offerPrice:
number | null`, where `null` (the default for new units) means "offer at tech
marginal cost" and a number is a manual offer. This kept every pre-fork test
and golden master green without edits — code that set `offerPrice = 25`
automatically means "manual offer $25" — while making tech-derived pricing the
default for new units. `effectiveOffer()` in `pricing.ts` is the single
resolution point.

Default numbers are deliberately textbook-flavoured (coal $34/MWh, CCGT
$64.2, OCGT $102.5, nuclear $9.35 at default fuel prices) and chosen so the
coal↔CCGT merit order flips at a carbon price of ≈$58/t — the fuel-switching
lesson falls out of the economics. Biomass stack emissions are counted 0
(biogenic accounting convention, noted in `tech.ts`). Emissions and carbon
intensity are tracked per planning step (per-tech MWh, tCO₂, tCO₂/MWh) and
cumulatively over the run.

## 13. Seam 1 — pricing module

**Decision: both modes clear each island through a `PricingScheme` interface
(`pricing.ts`): `clear(ClearingContext) → ClearingResult`. The context carries
the island's full network (nodes, per-node demand, lines with limits and
reactances), not just a generator list; the result returns a `PriceSet` with
`priceAt(nodeId)` plus a representative `systemPrice`. `SmpPricing` — the only
scheme today — wraps the unconstrained merit-order clearing and returns
`kind: 'uniform'`.**

The seam's contract is that *nothing downstream may assume one price*: the
engine copies `prices.systemPrice` into the legacy `IslandState.smp` for
display, but a future `LmpPricing` can return `kind: 'nodal'` with per-bus
prices and different dispatch targets (solved against line limits) without any
engine change. What LMP will still need when it lands: per-node price display
in the UI and a congestion-rent readout — additive work, not a retrofit.

The FCR-up reserve carve-out applies in both modes (one clearing path), so a
planning dispatch is exactly the operating point dynamic mode balances to on
handoff — keeping the two modes consistent was judged more valuable than
squeezing the last MW of planning-mode capacity.

## 14. Seam 2 — versioned system schema (v1)

**Decision: one schema, `serialize.ts`, `{ schema: 'gridsim-system',
version: 1 }`: topology + full unit/line configuration + market params + mode
and horizon settings. Persistent state is saved (storage SoC, generator
online/outage flags, line trip status); transient dynamic state is not
(frequency, FCR/AGC components, base points, flows, histories) — a loaded
system re-enters its saved mode through the normal handoff, which regenerates
all of it.** The rule for every later run: extend this schema and bump the
version with a migration in `parseSystemFile` (the version gate is already
there); never invent a parallel format. Round-trip identity and behavioural
equivalence are unit-tested; the topbar has minimal Save/Load buttons (full
save/load UI is a later run).

Rationale for excluding transients: they are meaningless across the mode
boundary (a planning file has no frequency), and regenerating them through
`balance()`/`stepPlanning()` guarantees a loaded system is always in a valid,
explainable state rather than a half-thawed one.

## 15. Seam 3 — dual-mode handoff contract

**Carries over (both directions):** topology, all unit and line configuration,
technology and market params, storage SoC, generator online flags (a tripped
unit stays out), line trip status.

**Resets (both directions):** every sub-second transient — frequency, FCR/AGC
components, AGC integrators, governor lag state, protection timers, frequency
histories — and the destination mode's clock.

**Entering dynamic:** the system is re-initialised at the market-cleared
balanced point at 50 Hz via `balance()`. Because both modes share one clearing
path (decision 13), this is the same operating point the last planning step
dispatched (when demand hasn't changed) — the planning schedule *is* the
dynamic starting point.

**Entering planning:** a fresh run starts at step 0 of the configured horizon
and the first step is solved immediately, so the canvas always shows a
dispatched system. Planning results (`planningHistory`) belong to the run, not
the system: they clear on re-entry, restart, or any horizon/step/start change.

Time is deliberately not shared: dynamic `timeS` (seconds) and the planning
calendar (date/step index) are different clocks for different questions, and
mapping one into the other would imply a continuity the model doesn't have.

## 16. Planning-mode output & chart decisions

Generation mix over time is a stacked area of average MW by tech per step
(fixed tech → color assignment from the validated categorical set, semantic
where the palette allows: solar=yellow, hydro=blue, nuclear=violet; stack
adjacency re-validated with the dataviz validator — worst CVD pair sits in the
floor band and is covered by legend + 2 px surface gaps + hover tooltip).
Unserved energy appears as a critical-status top band, so scarcity is visible
in the mix itself. Price and carbon intensity live in the tooltip and the stats
panel rather than a second axis (no dual-axis charts). The merit-order chart
now colors segments by tech too, so both charts read as one system. The
frequency chart and the mix chart swap with the mode — each mode shows the
output that is defined for it.
