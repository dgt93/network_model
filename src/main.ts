import { Engine } from './sim/engine';
import { Renderer, type UiState } from './ui/renderer';
import { Interactions } from './ui/interactions';
import { PropsPanel } from './ui/panel';
import { StatsPanel } from './ui/stats';
import { FreqChart, MeritChart } from './ui/charts';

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
const freqChart = new FreqChart(document.getElementById('freq-chart') as HTMLCanvasElement, engine, tooltip);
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
  speedVal.textContent = `${engine.speed}×`;
});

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
  if (g1.kind === 'generator') {
    g1.name = 'Coal 1';
    g1.committedMW = 200;
    g1.offerPrice = 25;
    g1.fcrUpMW = 15;
    g1.fcrDownMW = 15;
  }
  const g2 = engine.addNode('generator', -240, 120);
  if (g2.kind === 'generator') {
    g2.name = 'Gas Peaker';
    g2.committedMW = 80;
    g2.offerPrice = 60;
  }
  const st = engine.addNode('storage', 0, 180);
  const j = engine.addNode('junction', 0, 20);
  const ld = engine.addNode('load', 240, 20);
  if (ld.kind === 'load') {
    ld.name = 'City';
    ld.demandTargetMW = 180;
    ld.rampRateMWs = 3;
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
syncPlayButton();

// --------------------------------------------------------------- main loop

let lastT = performance.now();
function frame(now: number) {
  const dt = (now - lastT) / 1000;
  lastT = now;
  engine.tick(dt);
  renderer.draw();
  freqChart.draw();
  meritChart.draw();
  props.refresh();
  stats.refresh(now);
  pumpToasts();
  clock.textContent = `t = ${engine.timeS.toFixed(1)} s`;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
