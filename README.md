# ⚡ GridSim — keep the lights on

A browser-based, real-time interactive power-grid simulator. Build a network on
an infinite canvas, press Play, and try to hold 50 Hz while the market clears,
lines congest and trip, and islands form. Educational toy, not a planning tool.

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
| Balance | One-shot market clearing: jumps the system to the balanced point |
| Restart | Resets time, frequency, protection and SoC; keeps your network |
| Save data | Downloads the run's time-series (JSON: frequency, SMP, per-unit MW, flows) |

Top-bar toggles: **FCR** (primary droop response) and **AGC** (secondary
frequency restoration) can be switched globally to see what each layer does.

## What's being simulated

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

See **DECISIONS.md** for the design choices, including how congestion is
reconciled with a single SMP.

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

## Layout

```
src/sim/     pure simulation core (no DOM): types, network/islands,
             DC flow, merit dispatch, engine (swing + FCR/AGC + protection)
src/ui/      canvas renderer, interactions, properties panel, charts, stats
tests/       vitest unit tests for the sim core
```
