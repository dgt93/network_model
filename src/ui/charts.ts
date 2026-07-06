import type { Engine } from '../sim/engine';
import { meritStack } from '../sim/dispatch';
import type { PlanningStepRecord } from '../sim/planning';
import { TECH_SPECS, type TechType } from '../sim/tech';
import { NOMINAL_HZ, VOLL } from '../sim/types';
import { AXIS, GRID, INK, INK2, MUTED, STATUS, SlotAssigner, SURFACE, TECH_COLORS, TECH_STACK_ORDER } from './theme';
import type { UiState } from './renderer';

const FREQ_WINDOW_S = 120;

function prepCanvas(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (w < 10 || h < 10) return null;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = SURFACE;
  ctx.fillRect(0, 0, w, h);
  return { ctx, w, h };
}

/** Island display name = the name of its key node. */
function islandLabel(engine: Engine, key: string): string {
  return engine.nodes.get(key)?.name ?? key;
}

// ---------------------------------------------------------------- frequency

export class FreqChart {
  private slots = new SlotAssigner();
  private mouse: { x: number; y: number } | null = null;

  constructor(
    private canvas: HTMLCanvasElement,
    private engine: Engine,
    private tooltip: HTMLElement,
  ) {
    canvas.addEventListener('pointermove', (e) => {
      const r = canvas.getBoundingClientRect();
      this.mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    canvas.addEventListener('pointerleave', () => {
      this.mouse = null;
      this.tooltip.hidden = true;
    });
  }

  draw() {
    const p = prepCanvas(this.canvas);
    if (!p) return;
    const { ctx, w, h } = p;
    const padL = 40;
    const padR = 8;
    const padT = 8;
    const padB = 18;
    const pw = w - padL - padR;
    const ph = h - padT - padB;

    const t1 = this.engine.timeS;
    const t0 = Math.max(0, t1 - FREQ_WINDOW_S);
    const series = [...this.engine.freqHistory.entries()];

    // y-range: at least ±0.6 Hz around nominal, expanded to fit the data.
    let fMin = NOMINAL_HZ - 0.6;
    let fMax = NOMINAL_HZ + 0.6;
    for (const [, buf] of series) {
      for (const s of buf) {
        if (s.t < t0 || !Number.isFinite(s.f)) continue;
        if (s.f < fMin) fMin = s.f;
        if (s.f > fMax) fMax = s.f;
      }
    }
    fMin = Math.max(45, fMin - 0.1);
    fMax = Math.min(55, fMax + 0.1);

    const xOf = (t: number) => padL + ((t - t0) / Math.max(t1 - t0, 1)) * pw;
    const yOf = (f: number) => padT + (1 - (f - fMin) / (fMax - fMin)) * ph;

    // recessive gridlines + ticks
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = MUTED;
    ctx.strokeStyle = GRID;
    ctx.lineWidth = 1;
    const yStep = fMax - fMin > 3 ? 1 : fMax - fMin > 1.2 ? 0.5 : 0.2;
    for (let f = Math.ceil(fMin / yStep) * yStep; f <= fMax + 1e-9; f += yStep) {
      const y = yOf(f);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(f.toFixed(1), padL - 5, y);
    }
    for (let t = Math.ceil(t0 / 30) * 30; t <= t1; t += 30) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(`${t.toFixed(0)}s`, xOf(t), h - padB + 4);
    }

    // 50 Hz reference
    const yRef = yOf(NOMINAL_HZ);
    ctx.save();
    ctx.strokeStyle = INK2;
    ctx.globalAlpha = 0.55;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(padL, yRef);
    ctx.lineTo(w - padR, yRef);
    ctx.stroke();
    ctx.restore();

    // traces (2px), direct-labeled at the line end
    const liveKeys = series.map(([k]) => k);
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    for (const [key, buf] of series) {
      const color = this.slots.colorFor(key, liveKeys);
      ctx.strokeStyle = color;
      ctx.beginPath();
      let pen = false;
      let lastX = 0;
      let lastY = 0;
      for (const s of buf) {
        if (s.t < t0) continue;
        if (!Number.isFinite(s.f)) {
          pen = false;
          continue;
        }
        const x = xOf(s.t);
        const y = yOf(s.f);
        if (!pen) {
          ctx.moveTo(x, y);
          pen = true;
        } else {
          ctx.lineTo(x, y);
        }
        lastX = x;
        lastY = y;
      }
      ctx.stroke();
      if (pen && series.length > 1) {
        ctx.fillStyle = color;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'bottom';
        ctx.font = '600 10px system-ui, sans-serif';
        ctx.fillText(islandLabel(this.engine, key), Math.min(lastX, w - padR) - 2, lastY - 3);
      }
    }

    // legend (top-left) when more than one island
    if (series.length > 1) {
      let lx = padL + 6;
      ctx.font = '10px system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      for (const [key] of series) {
        const color = this.slots.colorFor(key, liveKeys);
        ctx.fillStyle = color;
        ctx.fillRect(lx, padT + 3, 8, 8);
        ctx.fillStyle = INK2;
        ctx.textAlign = 'left';
        const label = islandLabel(this.engine, key);
        ctx.fillText(label, lx + 11, padT + 7);
        lx += 11 + ctx.measureText(label).width + 12;
      }
    }

    // hover crosshair + tooltip
    if (this.mouse && this.mouse.x >= padL && this.mouse.x <= w - padR) {
      const tAt = t0 + ((this.mouse.x - padL) / pw) * (t1 - t0);
      ctx.save();
      ctx.strokeStyle = AXIS;
      ctx.beginPath();
      ctx.moveTo(this.mouse.x, padT);
      ctx.lineTo(this.mouse.x, h - padB);
      ctx.stroke();
      ctx.restore();
      const rows: string[] = [`<div class="tt-sub">t = ${tAt.toFixed(1)} s</div>`];
      for (const [key, buf] of series) {
        let nearest: { t: number; f: number } | null = null;
        for (const s of buf) {
          if (!nearest || Math.abs(s.t - tAt) < Math.abs(nearest.t - tAt)) nearest = s;
        }
        if (nearest) {
          const color = this.slots.colorFor(key, liveKeys);
          const val = Number.isFinite(nearest.f) ? `${nearest.f.toFixed(3)} Hz` : 'de-energised';
          rows.push(
            `<div><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${color};margin-right:5px"></span>${islandLabel(this.engine, key)}: <b>${val}</b></div>`,
          );
        }
      }
      const r = this.canvas.getBoundingClientRect();
      this.tooltip.innerHTML = rows.join('');
      this.tooltip.hidden = false;
      this.tooltip.style.left = `${r.left + Math.min(this.mouse.x + 14, r.width - 150)}px`;
      this.tooltip.style.top = `${r.top + 8}px`;
    }
  }
}

// -------------------------------------------------------------- merit order

export class MeritChart {
  private mouse: { x: number; y: number } | null = null;

  constructor(
    private canvas: HTMLCanvasElement,
    private engine: Engine,
    private ui: UiState,
    private tooltip: HTMLElement,
    private titleEl: HTMLElement,
  ) {
    canvas.addEventListener('pointermove', (e) => {
      const r = canvas.getBoundingClientRect();
      this.mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    canvas.addEventListener('pointerleave', () => {
      this.mouse = null;
      this.tooltip.hidden = true;
    });
  }

  /** Chart the island of the current selection, else the largest energised one. */
  private pickIsland() {
    const sel = this.ui.selection;
    if (sel) {
      const nodeId =
        sel.type === 'node'
          ? sel.id
          : this.engine.lines.get(sel.id)?.from;
      if (nodeId) {
        const isl = this.engine.islandOf(nodeId);
        if (isl) return isl;
      }
    }
    return [...this.engine.islands].sort(
      (a, b) => Number(b.energised) - Number(a.energised) || b.demandMW - a.demandMW,
    )[0];
  }

  draw() {
    const p = prepCanvas(this.canvas);
    if (!p) return;
    const { ctx, w, h } = p;
    const isl = this.pickIsland();
    const sub = ' <span class="chart-sub">supply stack · demand · SMP</span>';
    if (!isl) {
      this.titleEl.innerHTML = 'Merit order' + sub;
      ctx.fillStyle = MUTED;
      ctx.font = '12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No network yet — right-click the canvas to add equipment.', w / 2, h / 2);
      return;
    }
    this.titleEl.innerHTML = `Merit order — island ${esc(islandLabel(this.engine, isl.key))}${sub}`;

    const gens = this.engine.islandMarketUnits(isl);
    const segs = meritStack(gens, this.engine.offerOf);
    const demand = Math.max(0, isl.demandMW - this.engine.islandSetpointUnits(isl).reduce((s, st) => s + st.dispatch.outputMW, 0));
    if (!segs.length) {
      ctx.fillStyle = MUTED;
      ctx.font = '12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No generators offering in this island.', w / 2, h / 2);
      return;
    }

    const padL = 40;
    const padR = 8;
    const padT = 10;
    const padB = 18;
    const pw = w - padL - padR;
    const ph = h - padT - padB;
    const xMax = Math.max(segs[segs.length - 1].toMW, demand) * 1.06 + 1;
    const smpShown = Math.min(isl.smp, VOLL);
    const yMax = Math.max(...segs.map((s) => s.price), smpShown, 10) * 1.2;
    const xOf = (mw: number) => padL + (mw / xMax) * pw;
    const yOf = (v: number) => padT + (1 - Math.min(v, yMax) / yMax) * ph;

    // grid + ticks
    ctx.font = '10px system-ui, sans-serif';
    ctx.strokeStyle = GRID;
    ctx.fillStyle = MUTED;
    ctx.lineWidth = 1;
    const priceStep = niceStep(yMax / 4);
    for (let v = 0; v <= yMax; v += priceStep) {
      const y = yOf(v);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(`$${v.toFixed(0)}`, padL - 5, y);
    }
    const mwStep = niceStep(xMax / 5);
    for (let v = 0; v <= xMax; v += mwStep) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(`${v.toFixed(0)}`, xOf(v), h - padB + 4);
    }
    ctx.textAlign = 'left';
    ctx.fillText('MW', w - padR - 22, h - padB + 4);

    // stack segments: filled steps with a 2px surface gap between them,
    // colored by technology (consistent with the generation-mix chart)
    for (const seg of segs) {
      const color = seg.tech ? TECH_COLORS[seg.tech] : MUTED;
      const x0 = xOf(seg.fromMW) + 1;
      const x1 = xOf(seg.toMW) - 1;
      const yTop = yOf(Math.max(seg.price, yMax * 0.015));
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.9;
      roundTopRect(ctx, x0, yTop, Math.max(1, x1 - x0), h - padB - yTop, 3);
      ctx.fill();
      ctx.globalAlpha = 1;
      // direct label when the segment is wide enough
      if (x1 - x0 > 46) {
        ctx.fillStyle = INK2;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(seg.name, (x0 + x1) / 2, yTop - 2);
      }
    }

    // demand line (vertical, secondary ink dashed)
    const xd = xOf(demand);
    ctx.save();
    ctx.strokeStyle = INK;
    ctx.globalAlpha = 0.85;
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(xd, padT);
    ctx.lineTo(xd, h - padB);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = INK;
    ctx.textAlign = xd > w - 90 ? 'right' : 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(`demand ${demand.toFixed(0)} MW`, xd + (xd > w - 90 ? -4 : 4), padT);
    ctx.restore();

    // SMP marker (horizontal dashed at the clearing price)
    const ySmp = yOf(smpShown);
    ctx.save();
    ctx.strokeStyle = INK2;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(padL, ySmp);
    ctx.lineTo(w - padR, ySmp);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = INK;
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = ySmp < padT + 14 ? 'top' : 'bottom';
    const smpLabel = isl.smp >= VOLL ? `SMP $${VOLL} (scarcity)` : `SMP $${isl.smp.toFixed(0)}/MWh`;
    ctx.fillText(smpLabel, w - padR - 2, ySmp + (ySmp < padT + 14 ? 2 : -2));
    ctx.restore();

    // hover tooltip per segment
    if (this.mouse) {
      const mw = ((this.mouse.x - padL) / pw) * xMax;
      const seg = segs.find((s) => mw >= s.fromMW && mw < s.toMW);
      if (seg && this.mouse.y > padT) {
        const r = this.canvas.getBoundingClientRect();
        this.tooltip.innerHTML = `<b>${esc(seg.name)}</b><div class="tt-sub">offer $${seg.price.toFixed(0)}/MWh · ${(seg.toMW - seg.fromMW).toFixed(0)} MW offered · ${seg.dispatchedMW.toFixed(0)} MW dispatched</div>`;
        this.tooltip.hidden = false;
        this.tooltip.style.left = `${r.left + Math.min(this.mouse.x + 14, r.width - 180)}px`;
        this.tooltip.style.top = `${r.top + this.mouse.y - 40}px`;
      } else {
        this.tooltip.hidden = true;
      }
    }
  }
}

// ----------------------------------------------------- generation mix (plan)

/**
 * Planning-mode output chart: stacked area of average MW by technology per
 * step, with unserved demand as a critical-status top band. Legend + hover
 * tooltip carry identity (the CVD floor-band pairs are never color-alone);
 * price and carbon intensity are reported in the tooltip, not on a second
 * axis (no dual-axis charts).
 */
export class MixChart {
  private mouse: { x: number; y: number } | null = null;

  constructor(
    private canvas: HTMLCanvasElement,
    private engine: Engine,
    private tooltip: HTMLElement,
    private titleEl: HTMLElement,
  ) {
    canvas.addEventListener('pointermove', (e) => {
      const r = canvas.getBoundingClientRect();
      this.mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    canvas.addEventListener('pointerleave', () => {
      this.mouse = null;
      this.tooltip.hidden = true;
    });
  }

  draw() {
    const p = prepCanvas(this.canvas);
    if (!p) return;
    const { ctx, w, h } = p;
    const hist = this.engine.planningHistory;
    const sub = ' <span class="chart-sub">average MW by technology · per step</span>';
    this.titleEl.innerHTML = 'Generation mix' + sub;
    if (hist.length === 0) {
      ctx.fillStyle = MUTED;
      ctx.font = '12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No planning steps yet — press ▶ Play or ⏯ Step.', w / 2, h / 2);
      return;
    }

    const hours = this.engine.planningConfig.stepMinutes / 60;
    const total = this.engine.planningTotalSteps;
    const padL = 44;
    const padR = 8;
    const padT = 8;
    const padB = 18;
    const pw = w - padL - padR;
    const ph = h - padT - padB;

    const unservedMW = (r: PlanningStepRecord) => r.unservedMWh / hours;
    const techs = TECH_STACK_ORDER.filter((t) => hist.some((r) => (r.mwByTech[t] ?? 0) > 1e-6));
    const anyUnserved = hist.some((r) => unservedMW(r) > 1e-6);

    let yMax = 10;
    for (const r of hist) {
      const tot = techs.reduce((s, t) => s + (r.mwByTech[t] ?? 0), 0) + unservedMW(r);
      if (tot > yMax) yMax = tot;
    }
    yMax *= 1.12;

    const xOf = (step: number) => padL + (step / Math.max(total - 1, 1)) * pw;
    const yOf = (mw: number) => padT + (1 - mw / yMax) * ph;

    // grid + ticks
    ctx.font = '10px system-ui, sans-serif';
    ctx.strokeStyle = GRID;
    ctx.fillStyle = MUTED;
    ctx.lineWidth = 1;
    const mwStep = niceStep(yMax / 4);
    for (let v = 0; v <= yMax; v += mwStep) {
      const y = yOf(v);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(v.toFixed(0), padL - 5, y);
    }
    // time ticks: pick a step spacing that yields ~5–8 labels
    const stepsPerDay = Math.round(24 / hours);
    const tickCandidates = [stepsPerDay / 4, stepsPerDay / 2, stepsPerDay, stepsPerDay * 7, stepsPerDay * 30, stepsPerDay * 91];
    const tickEvery = tickCandidates.find((c) => total / c <= 8) ?? stepsPerDay * 182;
    for (let s = 0; s < total; s += tickEvery) {
      const rec = s < hist.length ? hist[s] : null;
      const label = rec
        ? this.tickLabel(rec, tickEvery >= stepsPerDay)
        : this.tickLabelForStep(s, tickEvery >= stepsPerDay);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(label, xOf(s), h - padB + 4);
    }

    // stacked bands, bottom→top, with a 2px surface stroke between fills
    const bands: { key: string; color: string; label: string }[] = techs.map((t) => ({
      key: t,
      color: TECH_COLORS[t],
      label: TECH_SPECS[t].label,
    }));
    if (anyUnserved) bands.push({ key: '__unserved', color: STATUS.critical, label: 'Unserved ⚠' });

    const cumBottom = new Array(hist.length).fill(0);
    for (const band of bands) {
      const tops: number[] = [];
      for (let i = 0; i < hist.length; i++) {
        const r = hist[i];
        const v = band.key === '__unserved' ? unservedMW(r) : (r.mwByTech[band.key as TechType] ?? 0);
        tops.push(cumBottom[i] + v);
      }
      ctx.beginPath();
      for (let i = 0; i < hist.length; i++) {
        const x = xOf(hist[i].stepIndex);
        const y = yOf(tops[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      for (let i = hist.length - 1; i >= 0; i--) {
        ctx.lineTo(xOf(hist[i].stepIndex), yOf(cumBottom[i]));
      }
      ctx.closePath();
      ctx.fillStyle = band.color;
      ctx.globalAlpha = 0.88;
      ctx.fill();
      ctx.globalAlpha = 1;
      // 2px surface gap along the band's top edge
      ctx.beginPath();
      for (let i = 0; i < hist.length; i++) {
        const x = xOf(hist[i].stepIndex);
        const y = yOf(tops[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = SURFACE;
      ctx.lineWidth = 2;
      ctx.stroke();
      for (let i = 0; i < hist.length; i++) cumBottom[i] = tops[i];
    }

    // legend (identity is never color-alone)
    let lx = padL + 6;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    for (const band of bands) {
      ctx.fillStyle = band.color;
      ctx.fillRect(lx, padT + 3, 8, 8);
      ctx.fillStyle = INK2;
      ctx.textAlign = 'left';
      ctx.fillText(band.label, lx + 11, padT + 7);
      lx += 11 + ctx.measureText(band.label).width + 12;
    }

    // hover crosshair + per-step tooltip
    if (this.mouse && this.mouse.x >= padL && this.mouse.x <= w - padR) {
      const step = Math.round(((this.mouse.x - padL) / pw) * Math.max(total - 1, 1));
      const rec = hist[Math.min(step, hist.length - 1)];
      if (rec) {
        ctx.save();
        ctx.strokeStyle = AXIS;
        ctx.beginPath();
        const cx = xOf(rec.stepIndex);
        ctx.moveTo(cx, padT);
        ctx.lineTo(cx, h - padB);
        ctx.stroke();
        ctx.restore();
        const when = new Date(rec.timeISO);
        const rows: string[] = [
          `<div class="tt-sub">${fmtDateTime(when)}${rec.isWeekend ? ' · weekend' : ''}</div>`,
        ];
        for (const band of [...bands].reverse()) {
          const v = band.key === '__unserved' ? unservedMW(rec) : (rec.mwByTech[band.key as TechType] ?? 0);
          if (v <= 1e-6) continue;
          rows.push(
            `<div><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${band.color};margin-right:5px"></span>${band.label}: <b>${v.toFixed(1)} MW</b></div>`,
          );
        }
        rows.push(
          `<div class="tt-sub">price $${rec.avgPrice.toFixed(0)}/MWh · ${(rec.carbonIntensity * 1000).toFixed(0)} kgCO₂/MWh · ${rec.emissionsT.toFixed(1)} t this step</div>`,
        );
        const r = this.canvas.getBoundingClientRect();
        this.tooltip.innerHTML = rows.join('');
        this.tooltip.hidden = false;
        this.tooltip.style.left = `${r.left + Math.min(this.mouse.x + 14, r.width - 200)}px`;
        this.tooltip.style.top = `${r.top + 8}px`;
      }
    }
  }

  private tickLabel(rec: PlanningStepRecord, dayScale: boolean): string {
    return this.fmtTick(new Date(rec.timeISO), dayScale);
  }

  private tickLabelForStep(step: number, dayScale: boolean): string {
    const start = new Date(this.engine.planningConfig.startISO);
    const d = new Date(start.getTime() + step * this.engine.planningConfig.stepMinutes * 60_000);
    return this.fmtTick(d, dayScale);
  }

  private fmtTick(d: Date, dayScale: boolean): string {
    if (dayScale) {
      return `${DOW[d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
    }
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  }
}

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function fmtDateTime(d: Date): string {
  return `${DOW[d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1}/${d.getUTCFullYear()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function roundTopRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, w / 2, Math.max(0, h));
  ctx.beginPath();
  ctx.moveTo(x, y + h);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h);
  ctx.closePath();
}

function niceStep(raw: number): number {
  const mag = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-9))));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
