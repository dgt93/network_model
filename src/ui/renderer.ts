import type { Engine } from '../sim/engine';
import type { GridNode, Line } from '../sim/types';
import { isGridForming, unitSpec } from '../sim/unittypes';
import { AXIS, GRID, INK, INK2, MUTED, NODE_COLORS, PAGE, STATUS, loadingColor } from './theme';

export const NODE_R = 17;

export interface View {
  x: number; // world coord at canvas centre
  y: number;
  zoom: number;
}

export interface Selection {
  type: 'node' | 'line';
  id: string;
}

export interface UiState {
  view: View;
  selection: Selection | null;
  hover: Selection | null;
  drawFrom: string | null;
  tripArm: boolean;
  pointerWorld: { x: number; y: number };
}

export class Renderer {
  constructor(
    private canvas: HTMLCanvasElement,
    private engine: Engine,
    private ui: UiState,
  ) {}

  toWorld(sx: number, sy: number): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    const { view } = this.ui;
    return {
      x: (sx - r.left - r.width / 2) / view.zoom + view.x,
      y: (sy - r.top - r.height / 2) / view.zoom + view.y,
    };
  }

  toScreen(wx: number, wy: number): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    const { view } = this.ui;
    return {
      x: (wx - view.x) * view.zoom + r.width / 2,
      y: (wy - view.y) * view.zoom + r.height / 2,
    };
  }

  nodeAt(wx: number, wy: number): GridNode | null {
    let best: GridNode | null = null;
    let bestD = NODE_R + 4;
    for (const n of this.engine.nodes.values()) {
      const d = Math.hypot(n.x - wx, n.y - wy);
      if (d < bestD) {
        bestD = d;
        best = n;
      }
    }
    return best;
  }

  lineAt(wx: number, wy: number): Line | null {
    const tol = 7 / this.ui.view.zoom + 2;
    let best: Line | null = null;
    let bestD = tol;
    for (const l of this.engine.lines.values()) {
      const a = this.engine.nodes.get(l.from);
      const b = this.engine.nodes.get(l.to);
      if (!a || !b) continue;
      const d = distToSegment(wx, wy, a.x, a.y, b.x, b.y);
      if (d < bestD) {
        bestD = d;
        best = l;
      }
    }
    return best;
  }

  draw() {
    const c = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = PAGE;
    ctx.fillRect(0, 0, w, h);

    const { view } = this.ui;
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(view.zoom, view.zoom);
    ctx.translate(-view.x, -view.y);

    this.drawGrid(ctx, w, h);
    for (const l of this.engine.lines.values()) this.drawLine(ctx, l);
    this.drawGhostLine(ctx);
    for (const n of this.engine.nodes.values()) this.drawNode(ctx, n);

    ctx.restore();
  }

  private drawGrid(ctx: CanvasRenderingContext2D, w: number, h: number) {
    const { view } = this.ui;
    const step = 40;
    const x0 = view.x - w / 2 / view.zoom;
    const x1 = view.x + w / 2 / view.zoom;
    const y0 = view.y - h / 2 / view.zoom;
    const y1 = view.y + h / 2 / view.zoom;
    ctx.strokeStyle = GRID;
    ctx.lineWidth = 1 / view.zoom;
    ctx.beginPath();
    for (let x = Math.floor(x0 / step) * step; x <= x1; x += step) {
      ctx.moveTo(x, y0);
      ctx.lineTo(x, y1);
    }
    for (let y = Math.floor(y0 / step) * step; y <= y1; y += step) {
      ctx.moveTo(x0, y);
      ctx.lineTo(x1, y);
    }
    ctx.stroke();
  }

  private drawLine(ctx: CanvasRenderingContext2D, l: Line) {
    const a = this.engine.nodes.get(l.from);
    const b = this.engine.nodes.get(l.to);
    if (!a || !b) return;
    const sel = this.ui.selection?.type === 'line' && this.ui.selection.id === l.id;
    const hov = this.ui.hover?.type === 'line' && this.ui.hover.id === l.id;
    const frac = l.limitMW > 0 ? Math.abs(l.flowMW) / l.limitMW : 0;

    ctx.save();
    if (l.status === 'tripped') {
      ctx.strokeStyle = STATUS.critical;
      ctx.setLineDash([7, 7]);
      ctx.lineWidth = 2;
      ctx.globalAlpha = 0.7;
    } else {
      ctx.strokeStyle = loadingColor(frac);
      ctx.lineWidth = 2 + Math.min(3, frac * 3);
    }
    if (sel || hov) {
      ctx.shadowColor = '#ffffff';
      ctx.shadowBlur = sel ? 8 : 5;
    }
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.restore();

    // Power-flow direction chevrons, marching with flow.
    if (l.status === 'healthy' && Math.abs(l.flowMW) > 0.5) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len > 50) {
        const ux = dx / len;
        const uy = dy / len;
        const dir = Math.sign(l.flowMW);
        const phase = ((performance.now() / 1000) * 40 * dir) % 44;
        ctx.save();
        ctx.strokeStyle = INK2;
        ctx.globalAlpha = 0.75;
        ctx.lineWidth = 1.6;
        for (let s = 30 + ((phase % 44) + 44) % 44; s < len - 30; s += 44) {
          const px = a.x + ux * s;
          const py = a.y + uy * s;
          ctx.beginPath();
          ctx.moveTo(px - (ux * 5 - uy * 4) * dir, py - (uy * 5 + ux * 4) * dir);
          ctx.lineTo(px + ux * 5 * dir, py + uy * 5 * dir);
          ctx.lineTo(px - (ux * 5 + uy * 4) * dir, py - (uy * 5 - ux * 4) * dir);
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    // tripped marker
    if (l.status === 'tripped') {
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      ctx.save();
      ctx.strokeStyle = STATUS.critical;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(mx - 5, my - 5);
      ctx.lineTo(mx + 5, my + 5);
      ctx.moveTo(mx + 5, my - 5);
      ctx.lineTo(mx - 5, my + 5);
      ctx.stroke();
      ctx.restore();
    }
  }

  private drawGhostLine(ctx: CanvasRenderingContext2D) {
    if (!this.ui.drawFrom) return;
    const a = this.engine.nodes.get(this.ui.drawFrom);
    if (!a) return;
    const p = this.ui.pointerWorld;
    ctx.save();
    ctx.strokeStyle = INK2;
    ctx.setLineDash([6, 6]);
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 0.8;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    ctx.restore();
  }

  private drawNode(ctx: CanvasRenderingContext2D, n: GridNode) {
    const sel = this.ui.selection?.type === 'node' && this.ui.selection.id === n.id;
    const hov = this.ui.hover?.type === 'node' && this.ui.hover.id === n.id;
    const spec = unitSpec(n.kind);
    const color = NODE_COLORS[n.kind] ?? NODE_COLORS.junction;
    const island = this.engine.islandOf(n.id);
    const dark = island ? !island.energised : true;
    const r = n.kind === 'junction' ? 8 : NODE_R;

    ctx.save();
    if (sel || hov || this.ui.drawFrom === n.id) {
      ctx.shadowColor = '#ffffff';
      ctx.shadowBlur = sel ? 12 : 8;
    }
    ctx.beginPath();
    ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
    ctx.fillStyle = '#232322';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = dark ? MUTED : color;
    ctx.stroke();
    ctx.restore();

    // glyph
    ctx.save();
    ctx.fillStyle = dark ? MUTED : INK;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (spec.glyph) {
      ctx.font = '600 13px system-ui, sans-serif';
      ctx.fillText(spec.glyph, n.x, n.y + 0.5);
    } else {
      ctx.beginPath();
      ctx.arc(n.x, n.y, 2.5, 0, Math.PI * 2);
      ctx.fillStyle = dark ? MUTED : INK2;
      ctx.fill();
    }

    // offline cross for tripped grid-forming units
    if (isGridForming(n) && !n.online) {
      ctx.strokeStyle = STATUS.critical;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(n.x - r, n.y - r);
      ctx.lineTo(n.x + r, n.y + r);
      ctx.stroke();
    }

    // name + live value
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillStyle = INK2;
    ctx.fillText(n.name, n.x, n.y - r - 15);
    ctx.fillStyle = MUTED;
    let sub = '';
    let subCritical = false;
    if (n.dispatch && n.storage) {
      const p = n.dispatch.outputMW;
      sub = `${p >= 0 ? '+' : ''}${p.toFixed(0)} MW · ${((n.storage.socMWh / n.storage.capacityMWh) * 100).toFixed(0)}%`;
      if (isGridForming(n) && !n.online) sub = 'offline';
    } else if (n.dispatch) {
      sub = n.online ? `${n.dispatch.outputMW.toFixed(0)} MW` : 'offline';
    } else if (n.demand) {
      sub = dark ? `${n.demand.demandMW.toFixed(0)} MW unserved` : `${n.demand.demandMW.toFixed(0)} MW`;
      subCritical = dark;
    }
    if (sub) {
      if (subCritical) ctx.fillStyle = STATUS.critical;
      ctx.fillText(sub, n.x, n.y + r + 12);
    }

    // storage SoC arc
    if (n.storage) {
      const socFrac = n.storage.capacityMWh > 0 ? n.storage.socMWh / n.storage.capacityMWh : 0;
      ctx.beginPath();
      ctx.arc(n.x, n.y, r + 4.5, -Math.PI / 2, -Math.PI / 2 + socFrac * Math.PI * 2);
      ctx.strokeStyle = dark ? MUTED : NODE_COLORS.storage;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    ctx.restore();
  }
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export { AXIS };
