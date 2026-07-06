import type { Engine } from '../sim/engine';
import { TECH_SPECS, TECH_TYPES, emissionsRate, type TechType } from '../sim/tech';
import { isGridForming, unitSpec } from '../sim/unittypes';
import type { DispatchMode, Line, Unit } from '../sim/types';
import { NODE_COLORS } from './theme';
import type { UiState } from './renderer';

/**
 * Properties panel: rebuilt when the selection changes; numeric inputs write
 * straight into the live engine objects so edits apply while the sim runs.
 * Read-only live values are refreshed in place each animation frame.
 *
 * Sections are built PER TRAIT, so composed units (a dam = inflow + storage +
 * dispatchable + frequency-responsive) get exactly the controls their traits
 * carry — nothing is keyed off the unit type except cosmetics.
 */
export class PropsPanel {
  onTopologyChange: () => void = () => {};
  private body = document.getElementById('props-body')!;
  private liveEls = new Map<string, HTMLElement>();
  private builtFor: string | null = null;

  /** Force a rebuild on the next refresh (e.g. the profile list changed). */
  invalidate() {
    this.builtFor = null;
  }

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

  private buildNode(n: Unit) {
    const spec = unitSpec(n.kind);
    const traitBadge = spec.traits.length ? spec.traits.join(' + ') : 'network node';
    this.title(n.name, NODE_COLORS[n.kind] ?? NODE_COLORS.junction, traitBadge);
    this.textRow('Name', n.name, (v) => {
      n.name = v || n.name;
    });

    const d = n.dispatch;
    const isSetpoint = d?.mode === 'setpoint';

    // --- dispatchable (market) ---
    if (d && !isSetpoint) {
      this.numRow('Committed MW', d.committedMW, 0, 10000, 5, (v) => (d.committedMW = v));
      if (n.emitting && n.kind === 'generator') {
        const em = n.emitting;
        this.selectRow<TechType>(
          'Technology',
          em.tech,
          TECH_TYPES.map((t) => [t, TECH_SPECS[t].label] as [TechType, string]),
          (v) => {
            em.tech = v;
            if (n.freq) n.freq.inertiaH = TECH_SPECS[v].defaultInertiaH;
            d.rampRateMWs = TECH_SPECS[v].defaultRampMWs;
            this.builtFor = null; // rebuild: inertia/ramp/offers changed
            this.refresh();
          },
        );
      }
      this.checkRow('Manual offer override', d.offerPrice !== null, (v) => {
        d.offerPrice = v ? Math.round(this.engine.offerOf(n)) : null;
        this.builtFor = null;
        this.refresh();
      });
      if (d.offerPrice !== null) {
        this.numRow('Offer price $/MWh', d.offerPrice, 0, 3000, 1, (v) => (d.offerPrice = v));
      }
      this.liveRow(d.offerPrice !== null ? 'Offer (manual)' : 'Offer (marginal cost)', 'gen-offer');
      const modes: [DispatchMode, string][] = [
        ['loadfollow', 'Load-Follow'],
        ['fixed', 'Fixed'],
        ['merchant', 'Merchant'],
        ['balancing', 'Balancing'],
      ];
      if (n.storage) modes.push(['setpoint', 'Setpoint (manual)']);
      this.selectRow<DispatchMode>('Dispatch mode', d.mode, modes, (v) => {
        d.mode = v;
        this.builtFor = null; // setpoint mode swaps the control set
        this.refresh();
      });
      this.numRow('Ramp rate MW/s', d.rampRateMWs, 0.1, 1000, 0.5, (v) => (d.rampRateMWs = v));
    }

    // --- dispatchable (setpoint / self-scheduled) ---
    if (d && isSetpoint) {
      this.numRow('Max power MW', d.committedMW, 0, 5000, 5, (v) => (d.committedMW = v));
      this.numRow('Setpoint MW (− = charge)', d.setpointMW, -5000, 5000, 5, (v) => (d.setpointMW = v));
      if (n.storage && unitSpec(n.kind).traits.includes('dispatchable') && n.kind !== 'storage') {
        // Composed units can go back to market dispatch; plain batteries stay manual.
        this.selectRow<DispatchMode>(
          'Dispatch mode',
          d.mode,
          [
            ['setpoint', 'Setpoint (manual)'],
            ['loadfollow', 'Load-Follow'],
            ['fixed', 'Fixed'],
            ['merchant', 'Merchant'],
            ['balancing', 'Balancing'],
          ],
          (v) => {
            d.mode = v;
            this.builtFor = null;
            this.refresh();
          },
        );
      }
    }

    // --- profile-driven: attach a reusable profile of the type's kind ---
    if (n.profile && spec.profileKind) {
      const pr = n.profile;
      const options: [string, string][] = [
        ['', spec.profileKind === 'demand' ? '— none (manual target) —' : '— none (full availability) —'],
        ...[...this.engine.profiles.values()]
          .filter((p) => p.kind === spec.profileKind)
          .map((p) => [p.id, p.name + (p.data ? ' (CSV)' : '')] as [string, string]),
      ];
      this.selectRow('Profile', pr.profileId ?? '', options, (v) => {
        pr.profileId = v || null;
        if (!pr.profileId) pr.factor = 1;
      });
      this.liveRow('Profile factor', 'prof-fac');
    }

    // --- inflow-driven (dam): external water inflow feeding the reservoir ---
    if (n.inflow) {
      const inf = n.inflow;
      this.numRow('Inflow MW (river)', inf.inflowMW, 0, 5000, 5, (v) => (inf.inflowMW = v));
      this.liveRow('Spill (last step)', 'inflow-spill');
    }

    // --- demand ---
    if (n.demand) {
      const dm = n.demand;
      this.numRow('Demand target MW', dm.demandTargetMW, 0, 10000, 5, (v) => (dm.demandTargetMW = v));
      this.numRow('Ramp rate MW/s', dm.rampRateMWs, 0.1, 1000, 0.5, (v) => (dm.rampRateMWs = v));
      this.checkRow('Auto demand curve', dm.autoCurve, (v) => (dm.autoCurve = v));
      this.liveRow('Actual demand', 'load-act');
      this.liveRow('Served', 'load-srv');
    }

    // --- storage-backed ---
    if (n.storage) {
      const st = n.storage;
      this.numRow('Capacity MWh', st.capacityMWh, 0.1, 10000, 5, (v) => {
        st.capacityMWh = v;
        st.socMWh = Math.min(st.socMWh, v);
      });
      this.liveRow('State of charge', 'sto-soc');
    }

    // --- frequency-responsive ---
    if (n.freq) {
      const fr = n.freq;
      if (fr.fcrUpMW !== null || fr.fcrDownMW !== null) {
        this.checkRow('FCR enabled', fr.fcrEnabled, (v) => (fr.fcrEnabled = v));
        this.numRow('FCR-up band MW', fr.fcrUpMW ?? 0, 0, 1000, 1, (v) => (fr.fcrUpMW = v));
        this.numRow('FCR-down band MW', fr.fcrDownMW ?? 0, 0, 1000, 1, (v) => (fr.fcrDownMW = v));
        this.numRow('Inertia H (s)', fr.inertiaH, 0, 20, 0.5, (v) => (fr.inertiaH = v));
      } else {
        this.checkRow('Frequency response', fr.fcrEnabled, (v) => (fr.fcrEnabled = v));
      }
    }

    // --- output / status ---
    if (isGridForming(n)) {
      this.checkRow('Online', n.online, (v) => (n.online = v));
    }
    if (d && !isSetpoint) {
      this.liveRow('Output', 'gen-out');
      this.liveRow('= base + FCR + AGC', 'gen-split');
    } else if (d && isSetpoint) {
      this.liveRow('Actual power', 'sto-p');
    }
    if (!d && !n.demand && !n.storage) {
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
      const d = n.dispatch;
      if (d && d.mode !== 'setpoint') {
        const emis = n.emitting ? ` · ${emissionsRate(n.emitting.tech).toFixed(2)} tCO₂/MWh` : '';
        this.setLive('gen-offer', `$${this.engine.offerOf(n).toFixed(1)}/MWh${emis}`);
        this.setLive('gen-out', `${d.outputMW.toFixed(1)} MW${n.online ? '' : ' (offline)'}`);
        this.setLive(
          'gen-split',
          `${d.baseMW.toFixed(1)} ${fmtSigned(n.freq?.fcrMW ?? 0)} ${fmtSigned(d.agcMW)}`,
        );
      } else if (d) {
        this.setLive(
          'sto-p',
          `${d.outputMW >= 0 ? '+' : ''}${d.outputMW.toFixed(1)} MW ${d.outputMW < 0 ? '(charging)' : d.outputMW > 0 ? '(discharging)' : ''}`,
        );
      }
      if (n.demand) {
        this.setLive('load-act', `${n.demand.demandMW.toFixed(1)} MW`);
        this.setLive('load-srv', `${n.demand.servedMW.toFixed(1)} MW`);
      }
      if (n.storage) {
        const st = n.storage;
        this.setLive(
          'sto-soc',
          `${st.socMWh.toFixed(1)} / ${st.capacityMWh.toFixed(0)} MWh (${((st.socMWh / Math.max(st.capacityMWh, 1e-9)) * 100).toFixed(0)}%)`,
        );
      }
      if (n.profile) {
        const p = n.profile.profileId ? this.engine.profiles.get(n.profile.profileId) : null;
        this.setLive(
          'prof-fac',
          p ? `${(n.profile.factor * 100).toFixed(0)}% of rating · ${p.name}` : '— none attached',
        );
      }
      if (n.inflow) {
        this.setLive(
          'inflow-spill',
          n.inflow.spillMWh > 0.01 ? `${n.inflow.spillMWh.toFixed(1)} MWh over the dam` : 'none',
        );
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
    div.innerHTML = `<span class="swatch" style="background:${color}"></span>${esc(text)} <span class="hint" style="font-weight:400">· ${esc(sub)}</span>`;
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
