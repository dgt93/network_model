# Design decisions

Significant choices made while building GridSim, in rough order of importance.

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

## 10. Charts

Built per the dataviz method: dark-surface palette validated with the skill's
CVD/contrast validator (categorical set passes; adjacent-pair CVD in the floor
band is mitigated with legends + direct labels, which both charts have).
Frequency history assigns island colors stably by island key (color follows the
entity); the merit chart colors segments by generator with 2 px surface gaps,
a demand line, and an SMP marker clamped at VOLL.
