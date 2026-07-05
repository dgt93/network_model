---
name: verify
description: Build, launch and drive GridSim in a headless browser to verify changes end-to-end (project verify recipe).
---

# Verifying GridSim

## Build & serve

```bash
npm run build                 # tsc --noEmit + vite build → dist/
npx vite preview --port 4173  # serve the production build (background it)
```

## Drive it (headless browser)

No Playwright in package.json; use the npx-installed one. The headless shell
needs libnspr4/libnss3, which are not installed system-wide and there is no
passwordless sudo — extract them locally instead:

```bash
mkdir -p "$SCRATCH/libs" && cd "$SCRATCH/libs"
apt-get download libnspr4 libnss3
for f in *.deb; do dpkg -x "$f" extracted/; done
export LD_LIBRARY_PATH="$SCRATCH/libs/extracted/usr/lib/x86_64-linux-gnu"
```

Then run a Playwright script with `createRequire` pointing at the npx cache
(find it via `ls -d ~/.npm/_npx/*/node_modules/playwright`). If launch fails
with `libnspr4.so not found`, the LD_LIBRARY_PATH export is missing.

## Flows worth driving

- Dynamic: `#btn-play`, wait, read `#clock` and `#stats-body` (expect `Hz`,
  `SMP$…`). Starter scene clears at coal marginal cost ($34 at default fuels).
- Mode switch: `select #mode-select → planning`; `.plan-only` controls appear,
  `#btn-balance`/FCR/AGC hide; `#mix-box` replaces `#freq-box`.
- Planning run: `#btn-plan-run`, then check `#clock` shows `step N/N` and the
  stats panel shows kgCO₂/MWh. Hover `#mix-chart` for the tooltip.
- System save/load: `#btn-save-system` triggers a download (Playwright
  `download` event); `#btn-load-system` opens a filechooser — feed it a v1
  JSON. A garbage file must toast `Load failed: …` and leave the grid intact.
- Multi-tech scene: load `tests/`-style v1 JSON with several techs to see the
  stacked mix chart and tech-colored merit order.

Capture `pageerror` and console errors in every script — the app must run
with zero JS errors.
