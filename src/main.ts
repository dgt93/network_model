import { Engine, type RunMode } from './sim/engine';
import { loadSystem, parseSystemFile, serializeSystem } from './sim/serialize';
import type { HorizonKey, StepMinutes } from './sim/calendar';
import { Renderer, type UiState } from './ui/renderer';
import { Interactions } from './ui/interactions';
import { PropsPanel } from './ui/panel';
import { StatsPanel } from './ui/stats';
import { MarketPanel } from './ui/market';
import { ProfilesPanel } from './ui/profiles';
import { FreqChart, MeritChart, MixChart } from './ui/charts';

const engine = new Engine();

const ui: UiState = {
  view: { x: 0, y: 0, zoom: 1 },
  selection: null,
  hover: null,
  drawFrom: null,
  tripArm: false,
  pointerWorld: { x: 0, y: 0 },
};

const canvas = document.getElementById('grid-canvas') as HTMLCanvasElement;
const tooltip = document.getElementById('tooltip')!;
const renderer = new Renderer(canvas, engine, ui);
const props = new PropsPanel(engine, ui);
const stats = new StatsPanel(engine);
const market = new MarketPanel(engine);
const profilesPanel = new ProfilesPanel(engine);
profilesPanel.onProfilesChange = () => {
  props.invalidate();
  props.refresh();
};
profilesPanel.onScenarioChange = () => {
  // Weather/profile parameters changed: the solved planning run is stale.
  if (engine.mode === 'planning') {
    engine.resetPlanningRun();
    engine.stepPlanning();
  }
};
const freqChart = new FreqChart(document.getElementById('freq-chart') as HTMLCanvasElement, engine, tooltip);
const mixChart = new MixChart(
  document.getElementById('mix-chart') as HTMLCanvasElement,
  engine,
  tooltip,
  document.getElementById('mix-title')!,
);
const meritChart = new MeritChart(
  document.getElementById('merit-chart') as HTMLCanvasElement,
  engine,
  ui,
  tooltip,
  document.getElementById('merit-title')!,
);

const interactions = new Interactions(canvas, engine, ui, renderer);
interactions.onSelectionChange = () => {
  props.refresh();
  syncTripButton();
};
props.onTopologyChange = () => props.refresh();

// ------------------------------------------------------------------ topbar

const btnPlay = document.getElementById('btn-play') as HTMLButtonElement;
const btnTrip = document.getElementById('btn-trip') as HTMLButtonElement;
const speedInput = document.getElementById('speed') as HTMLInputElement;
const speedVal = document.getElementById('speed-val')!;
const clock = document.getElementById('clock')!;

btnPlay.addEventListener('click', () => {
  engine.running = !engine.running;
  syncPlayButton();
});
window.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement).tagName;
  if (e.code === 'Space' && tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA' && tag !== 'BUTTON') {
    e.preventDefault();
    engine.running = !engine.running;
    syncPlayButton();
  }
});

document.getElementById('btn-restart')!.addEventListener('click', () => {
  engine.restart();
  props.refresh();
});

document.getElementById('btn-balance')!.addEventListener('click', () => {
  engine.balance();
});

speedInput.addEventListener('input', () => {
  engine.speed = parseInt(speedInput.value, 10);
  syncSpeedLabel();
});

function syncSpeedLabel() {
  // Dynamic: sim-time multiplier. Planning: calendar steps per real second.
  speedVal.textContent = engine.mode === 'planning' ? `${engine.speed} st/s` : `${engine.speed}×`;
}

(document.getElementById('chk-fcr') as HTMLInputElement).addEventListener('change', (e) => {
  engine.fcrEnabled = (e.target as HTMLInputElement).checked;
});
(document.getElementById('chk-agc') as HTMLInputElement).addEventListener('change', (e) => {
  engine.agcEnabled = (e.target as HTMLInputElement).checked;
});

btnTrip.addEventListener('click', () => {
  ui.tripArm = !ui.tripArm;
  ui.drawFrom = null;
  syncTripButton();
});

// -------------------------------------------------------------- mode switch

const modeSelect = document.getElementById('mode-select') as HTMLSelectElement;
const planStep = document.getElementById('plan-step') as HTMLSelectElement;
const planHorizon = document.getElementById('plan-horizon') as HTMLSelectElement;
const planStart = document.getElementById('plan-start') as HTMLInputElement;
const freqBox = document.getElementById('freq-box')!;
const mixBox = document.getElementById('mix-box')!;

modeSelect.addEventListener('change', () => {
  engine.setMode(modeSelect.value as RunMode);
  syncModeUI();
});

planStep.addEventListener('change', () => {
  engine.planningConfig.stepMinutes = parseInt(planStep.value, 10) as StepMinutes;
  engine.resetPlanningRun();
  engine.stepPlanning();
});
planHorizon.addEventListener('change', () => {
  engine.planningConfig.horizon = planHorizon.value as HorizonKey;
  engine.resetPlanningRun();
  engine.stepPlanning();
});
planStart.addEventListener('change', () => {
  if (!planStart.value) return;
  engine.planningConfig.startISO = `${planStart.value}T00:00:00Z`;
  engine.resetPlanningRun();
  engine.stepPlanning();
});

document.getElementById('btn-plan-step')!.addEventListener('click', () => {
  engine.stepPlanning();
});
document.getElementById('btn-plan-run')!.addEventListener('click', () => {
  engine.runPlanningToEnd();
  syncPlayButton();
});

function syncModeUI() {
  const planning = engine.mode === 'planning';
  document.body.classList.toggle('mode-planning', planning);
  modeSelect.value = engine.mode;
  planStep.value = String(engine.planningConfig.stepMinutes);
  planHorizon.value = engine.planningConfig.horizon;
  planStart.value = engine.planningConfig.startISO.slice(0, 10);
  freqBox.hidden = planning;
  mixBox.hidden = !planning;
  syncPlayButton();
  syncSpeedLabel();
  props.refresh();
}

// ------------------------------------------------------- system save / load

document.getElementById('btn-save-system')!.addEventListener('click', () => {
  const file = serializeSystem(engine);
  const blob = new Blob([JSON.stringify(file, null, 1)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'gridsim-system.json';
  a.click();
  URL.revokeObjectURL(url);
});

const fileInput = document.getElementById('file-load-system') as HTMLInputElement;
document.getElementById('btn-load-system')!.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', async () => {
  const f = fileInput.files?.[0];
  fileInput.value = '';
  if (!f) return;
  try {
    loadSystem(engine, parseSystemFile(await f.text()));
    ui.selection = null;
    market.refreshFromEngine();
    profilesPanel.refreshFromEngine();
    props.invalidate();
    props.refresh();
    syncModeUI();
  } catch (err) {
    engine.events.push({ t: engine.timeS, message: `Load failed: ${(err as Error).message}` });
  }
});

document.getElementById('btn-save')!.addEventListener('click', () => {
  const blob = new Blob([engine.exportData()], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `gridsim-run-${Math.round(engine.timeS)}s.json`;
  a.click();
  URL.revokeObjectURL(url);
});

function syncPlayButton() {
  btnPlay.textContent = engine.running ? '❚❚ Pause' : '▶ Play';
  btnPlay.classList.toggle('primary', !engine.running);
}
function syncTripButton() {
  btnTrip.classList.toggle('armed', ui.tripArm);
  btnTrip.textContent = ui.tripArm ? '⚡ Click a line…' : '⚡ Trip line';
}

// ------------------------------------------------------------- event toasts

const toasts = document.getElementById('toasts')!;
let seenEvents = 0;
function pumpToasts() {
  while (seenEvents < engine.events.length) {
    const ev = engine.events[seenEvents++];
    const div = document.createElement('div');
    div.className = 'toast';
    div.textContent = `t=${ev.t.toFixed(1)}s — ${ev.message}`;
    toasts.appendChild(div);
    setTimeout(() => div.remove(), 5000);
  }
}

// ------------------------------------------------------------ starter scene

function buildStarterScene() {
  const g1 = engine.addNode('generator', -240, -80);
  if (g1.dispatch && g1.freq && g1.emitting) {
    g1.name = 'Coal 1';
    g1.emitting.tech = 'coal';
    g1.dispatch.offerPrice = null; // offer at coal marginal cost
    g1.dispatch.committedMW = 200;
    g1.freq.inertiaH = 6;
    g1.dispatch.rampRateMWs = 2;
    g1.freq.fcrUpMW = 15;
    g1.freq.fcrDownMW = 15;
  }
  const g2 = engine.addNode('generator', -240, 120);
  if (g2.dispatch && g2.emitting) {
    g2.name = 'Gas Peaker';
    g2.emitting.tech = 'ocgt';
    g2.dispatch.offerPrice = null; // offer at OCGT marginal cost
    g2.dispatch.committedMW = 80;
    g2.dispatch.rampRateMWs = 5;
  }
  const st = engine.addNode('storage', 0, 180);
  const j = engine.addNode('junction', 0, 20);
  const ld = engine.addNode('load', 240, 20);
  if (ld.demand) {
    ld.name = 'City';
    ld.demand.demandTargetMW = 180;
    ld.demand.rampRateMWs = 3;
  }
  for (const [a, b] of [
    [g1.id, j.id],
    [g2.id, j.id],
    [st.id, j.id],
  ]) {
    const l = engine.addLine(a, b);
    if (l) l.limitMW = 220;
  }
  const feeder = engine.addLine(j.id, ld.id);
  if (feeder) feeder.limitMW = 250;
  engine.balance();
}

buildStarterScene();
syncModeUI();

// --------------------------------------------------------------- main loop

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function planningClockText(): string {
  const d = engine.planningInstant.date;
  const hh = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  const done = Math.min(engine.planningStepIndex, engine.planningTotalSteps);
  return `${DOW[d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1}/${d.getUTCFullYear()} ${hh} · step ${done}/${engine.planningTotalSteps}`;
}

let lastT = performance.now();
let wasRunning = engine.running;
function frame(now: number) {
  const dt = (now - lastT) / 1000;
  lastT = now;
  engine.tick(dt);
  if (engine.running !== wasRunning) {
    wasRunning = engine.running; // e.g. planning horizon completed
    syncPlayButton();
  }
  renderer.draw();
  if (engine.mode === 'planning') mixChart.draw();
  else freqChart.draw();
  meritChart.draw();
  props.refresh();
  stats.refresh(now);
  pumpToasts();
  clock.textContent =
    engine.mode === 'planning' ? planningClockText() : `t = ${engine.timeS.toFixed(1)} s`;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
