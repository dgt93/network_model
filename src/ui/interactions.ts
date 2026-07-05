import type { Engine } from '../sim/engine';
import type { NodeKind } from '../sim/types';
import { Renderer, type UiState } from './renderer';

interface MenuItem {
  label: string;
  danger?: boolean;
  action: () => void;
}

export class Interactions {
  onSelectionChange: () => void = () => {};
  onTopologyChange: () => void = () => {};

  private ctxMenu = document.getElementById('ctx-menu')!;
  private tooltip = document.getElementById('tooltip')!;
  private dragNode: string | null = null;
  private panning = false;
  private moved = false;
  private lastSx = 0;
  private lastSy = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    private engine: Engine,
    private ui: UiState,
    private renderer: Renderer,
  ) {
    canvas.addEventListener('contextmenu', (e) => this.onContextMenu(e));
    canvas.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    window.addEventListener('pointermove', (e) => this.onPointerMove(e));
    window.addEventListener('pointerup', (e) => this.onPointerUp(e));
    canvas.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    window.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('pointerdown', (e) => {
      if (!this.ctxMenu.contains(e.target as Node)) this.hideMenu();
    });
  }

  // ------------------------------------------------------------------ menu

  private showMenu(x: number, y: number, items: MenuItem[]) {
    this.ctxMenu.innerHTML = '';
    for (const it of items) {
      if (it.label === '---') {
        const sep = document.createElement('div');
        sep.className = 'sep';
        this.ctxMenu.appendChild(sep);
        continue;
      }
      const mi = document.createElement('div');
      mi.className = 'mi' + (it.danger ? ' danger' : '');
      mi.textContent = it.label;
      mi.addEventListener('click', () => {
        this.hideMenu();
        it.action();
      });
      this.ctxMenu.appendChild(mi);
    }
    this.ctxMenu.hidden = false;
    const rect = this.ctxMenu.getBoundingClientRect();
    this.ctxMenu.style.left = `${Math.min(x, window.innerWidth - rect.width - 8)}px`;
    this.ctxMenu.style.top = `${Math.min(y, window.innerHeight - rect.height - 8)}px`;
  }

  private hideMenu() {
    this.ctxMenu.hidden = true;
  }

  private onContextMenu(e: MouseEvent) {
    e.preventDefault();
    const w = this.renderer.toWorld(e.clientX, e.clientY);
    this.ui.pointerWorld = w;
    const node = this.renderer.nodeAt(w.x, w.y);
    const line = node ? null : this.renderer.lineAt(w.x, w.y);

    if (node) {
      this.showMenu(e.clientX, e.clientY, [
        {
          label: '→ Draw line from here',
          action: () => {
            this.ui.drawFrom = node.id;
          },
        },
        { label: '---', action: () => {} },
        {
          label: `✕ Delete ${node.name}`,
          danger: true,
          action: () => {
            this.engine.removeNode(node.id);
            this.clearSelectionIfGone();
            this.onTopologyChange();
          },
        },
      ]);
    } else if (line) {
      const items: MenuItem[] = [];
      if (line.status === 'healthy') {
        items.push({ label: '⚡ Trip line', action: () => { this.engine.tripLine(line.id); this.onTopologyChange(); } });
      } else {
        items.push({ label: '↻ Reclose line', action: () => { this.engine.recloseLine(line.id); this.onTopologyChange(); } });
      }
      items.push({ label: '---', action: () => {} });
      items.push({
        label: '✕ Delete line',
        danger: true,
        action: () => {
          this.engine.removeLine(line.id);
          this.clearSelectionIfGone();
          this.onTopologyChange();
        },
      });
      this.showMenu(e.clientX, e.clientY, items);
    } else {
      const add = (kind: NodeKind) => () => {
        const n = this.engine.addNode(kind, snap(w.x), snap(w.y));
        this.ui.selection = { type: 'node', id: n.id };
        this.onSelectionChange();
        this.onTopologyChange();
      };
      this.showMenu(e.clientX, e.clientY, [
        { label: '⚙ Add Generator', action: add('generator') },
        { label: '◼ Add Load', action: add('load') },
        { label: '▤ Add Storage', action: add('storage') },
        { label: '• Add Junction', action: add('junction') },
      ]);
    }
  }

  // --------------------------------------------------------------- pointer

  private onPointerDown(e: PointerEvent) {
    if (e.button !== 0) return;
    this.hideMenu();
    const w = this.renderer.toWorld(e.clientX, e.clientY);
    const node = this.renderer.nodeAt(w.x, w.y);
    this.moved = false;
    this.lastSx = e.clientX;
    this.lastSy = e.clientY;

    // Complete a pending line draw.
    if (this.ui.drawFrom) {
      if (node && node.id !== this.ui.drawFrom) {
        const l = this.engine.addLine(this.ui.drawFrom, node.id);
        this.ui.drawFrom = null;
        if (l) {
          this.ui.selection = { type: 'line', id: l.id };
          this.onSelectionChange();
          this.onTopologyChange();
        }
      } else {
        this.ui.drawFrom = null;
      }
      return;
    }

    const line = node ? null : this.renderer.lineAt(w.x, w.y);

    // Armed trip-line mode from the top bar.
    if (this.ui.tripArm) {
      if (line) {
        this.engine.tripLine(line.id);
        this.onTopologyChange();
      }
      this.ui.tripArm = false;
      this.onSelectionChange(); // refresh button state via main
      return;
    }

    if (node) {
      this.dragNode = node.id;
      this.ui.selection = { type: 'node', id: node.id };
      this.onSelectionChange();
    } else if (line) {
      this.ui.selection = { type: 'line', id: line.id };
      this.onSelectionChange();
    } else {
      this.panning = true;
    }
  }

  private onPointerMove(e: PointerEvent) {
    const w = this.renderer.toWorld(e.clientX, e.clientY);
    this.ui.pointerWorld = w;
    const dx = e.clientX - this.lastSx;
    const dy = e.clientY - this.lastSy;

    if (this.dragNode) {
      const n = this.engine.nodes.get(this.dragNode);
      if (n) {
        n.x = w.x;
        n.y = w.y;
      }
      this.moved = true;
    } else if (this.panning) {
      this.ui.view.x -= dx / this.ui.view.zoom;
      this.ui.view.y -= dy / this.ui.view.zoom;
      this.moved = true;
    } else {
      this.updateHover(e, w);
    }
    this.lastSx = e.clientX;
    this.lastSy = e.clientY;
  }

  private onPointerUp(e: PointerEvent) {
    if (this.dragNode) {
      const n = this.engine.nodes.get(this.dragNode);
      if (n && this.moved) {
        n.x = snap(n.x);
        n.y = snap(n.y);
      }
    }
    if (this.panning && !this.moved && e.target === this.canvas) {
      // Plain click on empty canvas clears the selection.
      this.ui.selection = null;
      this.onSelectionChange();
    }
    this.dragNode = null;
    this.panning = false;
  }

  private updateHover(e: PointerEvent, w: { x: number; y: number }) {
    if (e.target !== this.canvas) {
      this.ui.hover = null;
      this.tooltip.hidden = true;
      return;
    }
    const node = this.renderer.nodeAt(w.x, w.y);
    const line = node ? null : this.renderer.lineAt(w.x, w.y);
    this.ui.hover = node
      ? { type: 'node', id: node.id }
      : line
        ? { type: 'line', id: line.id }
        : null;

    if (line) {
      const pct = line.limitMW > 0 ? (Math.abs(line.flowMW) / line.limitMW) * 100 : 0;
      this.tooltip.innerHTML =
        line.status === 'tripped'
          ? `<b>${this.engine.lineName(line)}</b><div class="tt-sub">TRIPPED</div>`
          : `<b>${this.engine.lineName(line)}</b><div class="tt-sub">${Math.abs(line.flowMW).toFixed(1)} / ${line.limitMW.toFixed(0)} MW · ${pct.toFixed(0)}% loaded</div>`;
      this.tooltip.hidden = false;
      this.tooltip.style.left = `${e.clientX + 14}px`;
      this.tooltip.style.top = `${e.clientY + 14}px`;
    } else {
      this.tooltip.hidden = true;
    }
    this.canvas.style.cursor = node || line ? 'pointer' : this.ui.drawFrom || this.ui.tripArm ? 'crosshair' : 'default';
  }

  private onWheel(e: WheelEvent) {
    e.preventDefault();
    const { view } = this.ui;
    const before = this.renderer.toWorld(e.clientX, e.clientY);
    view.zoom = Math.min(3, Math.max(0.25, view.zoom * Math.exp(-e.deltaY * 0.0012)));
    const after = this.renderer.toWorld(e.clientX, e.clientY);
    view.x += before.x - after.x;
    view.y += before.y - after.y;
  }

  private onKey(e: KeyboardEvent) {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (e.key === 'Escape') {
      this.ui.drawFrom = null;
      this.ui.tripArm = false;
      this.hideMenu();
      this.onSelectionChange();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      const sel = this.ui.selection;
      if (!sel) return;
      if (sel.type === 'node') this.engine.removeNode(sel.id);
      else this.engine.removeLine(sel.id);
      this.ui.selection = null;
      this.onSelectionChange();
      this.onTopologyChange();
    }
  }

  private clearSelectionIfGone() {
    const sel = this.ui.selection;
    if (!sel) return;
    const gone =
      sel.type === 'node' ? !this.engine.nodes.has(sel.id) : !this.engine.lines.has(sel.id);
    if (gone) {
      this.ui.selection = null;
      this.onSelectionChange();
    }
  }
}

function snap(v: number): number {
  return Math.round(v / 20) * 20;
}
