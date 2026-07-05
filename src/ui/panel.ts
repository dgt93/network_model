import type { Engine } from '../sim/engine';
import { TECH_SPECS, TECH_TYPES, emissionsRate, type TechType } from '../sim/tech';
import { isGenerator, isLoad, isStorage, type DispatchMode, type GridNode, type Line } from '../sim/types';
import { NODE_COLORS } from './theme';
import type { UiState } from './renderer';

/**
 * Properties panel: rebuilt when the selection changes; numeric inputs write
 * straight into the live engine objects so edits apply while the sim runs.
 * Read-only live values are refreshed in place each animation frame.
 */
export class PropsPanel {
  onTopologyChange: () => void = () => {};
  private body = document.getElementById('props-body')!;
  private liveEls = new Map<string, HTMLElement>();
  private builtFor: string | null = null;

  constructor(
    private engine: Engine,
    private ui: UiState,
  ) {}

  /** Called when selection changes (rebuild) — and each frame (live refresh). */
  refresh() {
    const sel = this.ui.selection;
    const key = sel ? `${sel.type}:${sel.id}` : null;
    if (key !== this.builtFor) {
      this.builtFor = key;
      this.build();
    }
    this.updateLive();
  }

  private build() {
    this.body.innerHTML = '';
    this.liveEls.clear();
    const sel = this.ui.selection;
    if (!sel) {
      this.body.innerHTML = '<p class="hint">Click a node or line to edit it live.</p>';
      return;
    }
    if (sel.type === 'node') {
      const n = this.engine.nodes.get(sel.id);
      if (n) this.buildNode(n);
    } else {
      const l = this.engine.lines.get(sel.id);
      if (l) this.buildLine(l);
    }
  }

  private buildNode(n: GridNode) {
    this.title(n.name, NODE_COLORS[n.kind], n.kind);
    this.textRow('Name', n.name, (v) => {
      n.name = v || n.name;
    });

    if (isGenerator(n)) {
      this.numRow('Committed MW', n.committedMW, 0, 10000, 5, (v) => (n.committedMW = v));
      this.selectRow<TechType>(
        'Technology',
        n.tech,
        TECH_TYPES.map((t) => [t, TECH_SPECS[t].label] as [TechType, string]),
        (v) => {
          n.tech = v;
          n.inertiaH = TECH_SPECS[v].defaultInertiaH;
          n.rampRateMWs = TECH_SPECS[v].defaultRampMWs;
          this.builtFor = null; // rebuild: inertia/ramp/offers changed
          this.refresh();
        },
      );
      this.checkRow('Manual offer override', n.offerPrice !== null, (v) => {
        n.offerPrice = v ? Math.round(this.engine.offerOf(n)) : null;
        this.builtFor = null;
        this.refresh();
      });
      if (n.offerPrice !== null) {
        this.numRow('Offer price $/MWh', n.offerPrice, 0, 3000, 1, (v) => (n.offerPrice = v));
      }
      this.liveRow(n.offerPrice !== null ? 'Offer (manual)' : 'Offer (marginal cost)', 'gen-offer');
      this.selectRow<DispatchMode>(
        'Dispatch mode',
        n.mode,
        [
          ['loadfollow', 'Load-Follow'],
          ['fixed', 'Fixed'],
          ['merchant', 'Merchant'],
          ['balancing', 'Balancing'],
        ],
        (v) => (n.mode = v),
      );
      this.numRow('Ramp rate MW/s', n.rampRateMWs, 0.1, 1000, 0.5, (v) => (n.rampRateMWs = v));
      this.numRow('Inertia H (s)', n.inertiaH, 0, 20, 0.5, (v) => (n.inertiaH = v));
      this.checkRow('FCR enabled', n.fcrEnabled, (v) => (n.fcrEnabled = v));
      this.numRow('FCR-up band MW', n.fcrUpMW, 0, 1000, 1, (v) => (n.fcrUpMW = v));
      this.numRow('FCR-down band MW', n.fcrDownMW, 0, 1000, 1, (v) => (n.fcrDownMW = v));
      this.checkRow('Online', n.online, (v) => (n.online = v));
      this.liveRow('Output', 'gen-out');
      this.liveRow('= base + FCR + AGC', 'gen-split');
    } else if (isLoad(n)) {
      this.numRow('Demand target MW', n.demandTargetMW, 0, 10000, 5, (v) => (n.demandTargetMW = v));
      this.numRow('Ramp rate MW/s', n.rampRateMWs, 0.1, 1000, 0.5, (v) => (n.rampRateMWs = v));
      this.checkRow('Auto demand curve', n.autoCurve, (v) => (n.autoCurve = v));
      this.liveRow('Actual demand', 'load-act');
      this.liveRow('Served', 'load-srv');
    } else if (isStorage(n)) {
      this.numRow('Capacity MWh', n.capacityMWh, 0.1, 10000, 5, (v) => {
        n.capacityMWh = v;
        n.socMWh = Math.min(n.socMWh, v);
      });
      this.numRow('Max power MW', n.maxPowerMW, 0, 5000, 5, (v) => (n.maxPowerMW = v));
      this.numRow('Setpoint MW (− = charge)', n.setpointMW, -5000, 5000, 5, (v) => (n.setpointMW = v));
      this.checkRow('Frequency response', n.freqResponse, (v) => (n.freqResponse = v));
      this.liveRow('State of charge', 'sto-soc');
      this.liveRow('Actual power', 'sto-p');
    } else {
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = 'Junction — a pure network bus with no generation or demand.';
      this.body.appendChild(p);
    }

    this.actions([
      {
        label: '✕ Delete',
        danger: true,
        action: () => {
          this.engine.removeNode(n.id);
          this.ui.selection = null;
          this.onTopologyChange();
          this.refresh();
        },
      },
    ]);
  }

  private buildLine(l: Line) {
    this.title(this.engine.lineName(l), l.status === 'tripped' ? '#d03b3b' : '#898781', 'transmission line');
    this.numRow('Reactance p.u.', l.reactance, 0.001, 10, 0.01, (v) => (l.reactance = v));
    this.numRow('Thermal limit MW', l.limitMW, 1, 100000, 10, (v) => (l.limitMW = v));
    this.liveRow('Status', 'line-status');
    this.liveRow('Flow', 'line-flow');
    this.actions([
      {
        label: l.status === 'healthy' ? '⚡ Trip' : '↻ Reclose',
        action: () => {
          if (l.status === 'healthy') this.engine.tripLine(l.id);
          else this.engine.recloseLine(l.id);
          this.builtFor = null; // rebuild for new action label
          this.onTopologyChange();
          this.refresh();
        },
      },
      {
        label: '✕ Delete',
        danger: true,
        action: () => {
          this.engine.removeLine(l.id);
          this.ui.selection = null;
          this.onTopologyChange();
          this.refresh();
        },
      },
    ]);
  }

  private updateLive() {
    const sel = this.ui.selection;
    if (!sel) return;
    if (sel.type === 'node') {
      const n = this.engine.nodes.get(sel.id);
      if (!n) return;
      if (isGenerator(n)) {
        this.setLive(
          'gen-offer',
          `$${this.engine.offerOf(n).toFixed(1)}/MWh · ${emissionsRate(n.tech).toFixed(2)} tCO₂/MWh`,
        );
        this.setLive('gen-out', `${n.outputMW.toFixed(1)} MW${n.online ? '' : ' (offline)'}`);
        this.setLive(
          'gen-split',
          `${n.baseMW.toFixed(1)} ${fmtSigned(n.fcrMW)} ${fmtSigned(n.agcMW)}`,
        );
      } else if (isLoad(n)) {
        this.setLive('load-act', `${n.demandMW.toFixed(1)} MW`);
        this.setLive('load-srv', `${n.servedMW.toFixed(1)} MW`);
      } else if (isStorage(n)) {
        this.setLive(
          'sto-soc',
          `${n.socMWh.toFixed(1)} / ${n.capacityMWh.toFixed(0)} MWh (${((n.socMWh / Math.max(n.capacityMWh, 1e-9)) * 100).toFixed(0)}%)`,
        );
        this.setLive('sto-p', `${n.powerMW >= 0 ? '+' : ''}${n.powerMW.toFixed(1)} MW ${n.powerMW < 0 ? '(charging)' : n.powerMW > 0 ? '(discharging)' : ''}`);
      }
    } else {
      const l = this.engine.lines.get(sel.id);
      if (!l) return;
      this.setLive('line-status', l.status === 'healthy' ? 'healthy' : 'TRIPPED');
      const pct = l.limitMW > 0 ? (Math.abs(l.flowMW) / l.limitMW) * 100 : 0;
      this.setLive(
        'line-flow',
        l.status === 'healthy' ? `${l.flowMW.toFixed(1)} MW · ${pct.toFixed(0)}%` : '—',
      );
    }
  }

  // ------------------------------------------------------------ dom helpers

  private title(text: string, color: string, sub: string) {
    const div = document.createElement('div');
    div.className = 'prop-title';
    div.innerHTML = `<span class="swatch" style="background:${color}"></span>${esc(text)} <span class="hint" style="font-weight:400">· ${sub}</span>`;
    this.body.appendChild(div);
  }

  private row(labelText: string): HTMLElement {
    const row = document.createElement('div');
    row.className = 'prop-row';
    const label = document.createElement('label');
    label.textContent = labelText;
    row.appendChild(label);
    this.body.appendChild(row);
    return row;
  }

  private numRow(label: string, value: number, min: number, max: number, step: number, set: (v: number) => void) {
    const row = this.row(label);
    const input = document.createElement('input');
    input.type = 'number';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(value);
    input.addEventListener('input', () => {
      const v = parseFloat(input.value);
      if (Number.isFinite(v)) set(Math.min(max, Math.max(min, v)));
    });
    row.appendChild(input);
  }

  private textRow(label: string, value: string, set: (v: string) => void) {
    const row = this.row(label);
    const input = document.createElement('input');
    input.type = 'text';
    input.value = value;
    input.addEventListener('input', () => set(input.value.trim()));
    row.appendChild(input);
  }

  private checkRow(label: string, value: boolean, set: (v: boolean) => void) {
    const row = this.row(label);
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = value;
    input.addEventListener('change', () => set(input.checked));
    row.appendChild(input);
  }

  private selectRow<T extends string>(label: string, value: T, options: [T, string][], set: (v: T) => void) {
    const row = this.row(label);
    const sel = document.createElement('select');
    for (const [v, text] of options) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = text;
      if (v === value) o.selected = true;
      sel.appendChild(o);
    }
    sel.addEventListener('change', () => set(sel.value as T));
    row.appendChild(sel);
  }

  private liveRow(label: string, key: string) {
    const row = this.row(label);
    const span = document.createElement('span');
    span.className = 'prop-static mono';
    row.appendChild(span);
    this.liveEls.set(key, span);
  }

  private setLive(key: string, text: string) {
    const el = this.liveEls.get(key);
    if (el && el.textContent !== text) el.textContent = text;
  }

  private actions(items: { label: string; danger?: boolean; action: () => void }[]) {
    const div = document.createElement('div');
    div.className = 'prop-actions';
    for (const it of items) {
      const b = document.createElement('button');
      b.textContent = it.label;
      if (it.danger) b.className = 'danger';
      b.addEventListener('click', it.action);
      div.appendChild(b);
    }
    this.body.appendChild(div);
  }
}

function fmtSigned(v: number): string {
  return `${v >= 0 ? '+' : '−'} ${Math.abs(v).toFixed(1)}`;
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
