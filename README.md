# ⚡ GridSim — keep the lights on

A browser-based interactive power-grid simulator with two run modes on one
network model:

- **Dynamic mode** — real-time, sub-second frequency physics: hold 50 Hz while
  the market clears, lines congest and trip, and islands form.
- **Planning mode** — a quasi-steady operational (production-cost) model:
  steps hourly or half-hourly over a simulation calendar (day → year),
  re-clearing economic dispatch and DC power flow each step, tracking
  generation mix, system cost and CO₂. No capacity expansion — units are fixed.

## Run it

```bash
npm install
npm run dev        # dev server → http://localhost:5173
```

Other commands:

```bash
npm test           # unit tests for the simulation core (vitest)
npm run build      # type-check + production build to dist/
npm run preview    # serve the production build
```

The app starts with a small demo grid (two generators, storage, a junction and
a city load) already balanced — press **▶ Play** and it runs.

## How to use it

| Action | How |
|---|---|
| Add equipment | Right-click empty canvas → Generator / Load / Storage / Junction |
| Draw a transmission line | Right-click a node → *Draw line from here* → click the target node |
| Move a node | Drag it |
| Edit anything live | Click a node or line → properties panel (right) |
| Delete | Select + `Delete`, or right-click → Delete |
| Trip a contingency | Top-bar **⚡ Trip line** then click a line (or right-click the line) |
| Pan / zoom | Drag empty canvas / mouse wheel |
| Play / pause | Top-bar button or `Space` |
| Balance | One-shot market clearing: jumps the system to the balanced point (dynamic mode) |
| Restart | Resets the run (time/frequency/protection/SoC, or the planning run); keeps your network |
| Save data | Downloads the run's time-series (dynamic samples and/or planning steps) |
| Save / load system | **⇩ System** / **⇧ Load** — whole system as a versioned v1 file (topology, units, market, mode settings) |

Top-bar toggles: **FCR** (primary droop response) and **AGC** (secondary
frequency restoration) can be switched globally to see what each layer does
(dynamic mode only).

## Selecting mode & horizon

The first top-bar control switches **Dynamic ↔ Planning**. Switching keeps the
network, unit configs, storage state-of-charge and outage states; each mode's
transient state re-initialises (see the handoff contract in DECISIONS.md).

In planning mode the top bar gains:

| Control | Meaning |
|---|---|
| **Hourly / 30-min** | step length |
| **1 day / 1 week / 1 month / 1 year** | horizon |
| date picker | simulation calendar start (weekday/weekend aware) |
| **⏯ Step** | solve one calendar step |
| **⏭ Run to end** | solve the whole remaining horizon in one burst |
| Speed slider | calendar steps per real second when playing |

Each step re-clears the merit order per island and solves DC flow; the left
chart becomes **generation mix over time** (average MW by technology, unserved
energy in red), with price and carbon intensity in the hover tooltip. The stats
panel shows per-step and cumulative energy, emissions (tCO₂) and grid carbon
intensity. Line overloads are reported as violations (planning mode never
runs the 5-second trip timer).

## Technology & costs

Every generator has a technology (coal, CCGT, OCGT, nuclear, hydro, wind,
solar, biomass). By default its offer price is its **short-run marginal cost**:
heat rate × fuel price + emissions rate × carbon price + variable O&M, from
the fuel and carbon prices in the **Market** panel — so the merit order comes
from tech economics in both modes. Tick *Manual offer override* in the
properties panel to bid a fixed price instead. Raising the carbon price above
≈$58/t flips the default coal/CCGT merit order.

## What's being simulated

**Both modes** share one network model, one merit-order clearing (behind a
pricing interface — single system price today, nodal-ready), and one DC power
flow.

**Dynamic mode** (sub-second, the original engine — behaviour pinned by
golden-master tests):

- **Frequency per island** — an aggregate swing model: supply–demand imbalance
  integrates through system inertia (`2·ΣH·S`), with load damping. FCR responds
  through a governor lag; AGC integrates the error back to 50 Hz. Generator
  output is shown decomposed as **base + FCR + AGC**.
- **DC power flow** — line flows from reactance and nodal angles, per island,
  with per-line thermal limits. Lines colour toward orange as they load;
  sustained overload (>100 % for 5 s) trips the line.
- **Merit-order dispatch** — generators clear against demand by offer price,
  setting a per-island System Marginal Price (scarcity = $3,000/MWh VOLL).
  Dispatch modes: Fixed / Load-Follow / Merchant (all-or-nothing) / Balancing
  (AGC-only). Generator base points move at ramp-rate speed, so redispatch is
  what frequency control has to bridge.
- **Protection** — generators trip outside 47.5–52.5 Hz; islands without a
  generator go dark (loads unserved). Cascades are possible. That's the game.

**Planning mode** (quasi-steady): per calendar step — demand at target,
storage on setpoint with SoC integration, merit-order dispatch from tech
marginal costs, DC flow, per-tech energy + emissions accounting. No swing
equation, no FCR/AGC, no ramp limits (a 30–60 min step dwarfs any ramp), no
protection timers.

See **DECISIONS.md** for the design choices: congestion vs. the single SMP,
the run-mode fork, the tech/cost taxonomy, the pricing seam, the v1 system
schema, and the dual-mode handoff contract.

## Things to try

1. Press Play, then raise the City's demand target and watch frequency sag,
   FCR arrest it, and AGC pull it back while the peaker ramps.
2. Undercut the coal unit's offer with the peaker and watch the merit-order
   stack and SMP reshuffle.
3. Trip the feeder line to the load and watch both resulting islands on the
   frequency chart — one over-speeds, one goes dark.
4. Turn FCR off and repeat. Then turn AGC off and see frequency settle at a
   droop offset instead of returning to 50 Hz.
5. Drop a line's thermal limit below its current flow and watch the 5-second
   overload countdown end in a trip.
6. Switch to **Planning**, pick 1 week / hourly, press **⏭ Run to end**, and
   hover the generation-mix chart: dispatch re-clears every hour at the coal
   margin. Set the carbon price to $100/t in the Market panel, press Restart,
   run again — gas now displaces coal and the grid's carbon intensity drops.
7. Save the system (**⇩ System**), switch back to Dynamic, confirm frequency
   behaviour is unchanged, then **⇧ Load** the file — everything (including
   mode and horizon settings) comes back.

## Layout

```
src/sim/     pure simulation core (no DOM):
             types, tech (taxonomy + marginal cost), network/islands,
             dcflow, dispatch (merit order), pricing (SMP scheme seam),
             calendar, planning (quasi-steady step solver),
             serialize (v1 system schema), engine (dual-mode driver)
src/ui/      canvas renderer, interactions, properties/market panels,
             charts (frequency, generation mix, merit order), stats
tests/       vitest unit tests, incl. golden masters for dynamic mode
```
