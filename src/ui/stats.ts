import type { Engine } from '../sim/engine';
import { TECH_SPECS } from '../sim/tech';
import { VOLL } from '../sim/types';
import { SlotAssigner, TECH_COLORS } from './theme';

/**
 * System stats panel: per-island frequency/SMP/energy balance plus the
 * base + FCR + AGC decomposition for every generator. Rebuilt as HTML a few
 * times a second (cheap at toy scale).
 */
export class StatsPanel {
  private body = document.getElementById('stats-body')!;
  private slots = new SlotAssigner();
  private lastRender = 0;

  constructor(private engine: Engine) {}

  refresh(nowMs: number) {
    if (nowMs - this.lastRender < 250) return;
    this.lastRender = nowMs;
    const e = this.engine;
    if (e.nodes.size === 0) {
      this.body.innerHTML = '<p class="hint">The grid is empty. Right-click the canvas to place a generator, load, storage or junction.</p>';
      return;
    }
    if (e.mode === 'planning') {
      this.refreshPlanning();
      return;
    }
    const liveKeys = e.islands.map((i) => i.key);
    const parts: string[] = [];
    for (const isl of e.islands) {
      const color = this.slots.colorFor(isl.key, liveKeys);
      const name = esc(e.nodes.get(isl.key)?.name ?? isl.key);
      const freq = Number.isFinite(isl.freqHz) ? `${isl.freqHz.toFixed(3)} Hz` : 'de-energised';
      const dev = Math.abs(isl.freqHz - 50);
      const cls = !Number.isFinite(isl.freqHz) || dev > 0.5 ? 'bad' : dev > 0.1 ? 'warn' : 'ok';
      const gens = e.islandGens(isl);
      const stores = e.islandStorage(isl);
      const storageNet = stores.reduce((s, st) => s + st.powerMW, 0);
      const smp = isl.energised ? (isl.smp >= VOLL ? `$${VOLL} (scarcity)` : `$${isl.smp.toFixed(0)}/MWh`) : '—';

      let rows = '';
      for (const g of gens) {
        rows += `<tr><td class="name${g.online ? '' : ' off'}">${esc(g.name)}${g.online ? '' : ' ✕'}</td><td>${g.baseMW.toFixed(1)}</td><td>${signed(g.fcrMW)}</td><td>${signed(g.agcMW)}</td><td><b>${g.outputMW.toFixed(1)}</b></td></tr>`;
      }
      const genTable = gens.length
        ? `<table class="units"><tr><th>Generator</th><th>Base</th><th>FCR</th><th>AGC</th><th>MW</th></tr>${rows}</table>`
        : '';

      let stoRows = '';
      for (const s of stores) {
        stoRows += `<tr><td class="name">${esc(s.name)}</td><td>${signed(s.powerMW)}</td><td>${signed(s.fcrMW)}</td><td>${s.socMWh.toFixed(1)}</td><td>${((s.socMWh / Math.max(s.capacityMWh, 1e-9)) * 100).toFixed(0)}%</td></tr>`;
      }
      const stoTable = stores.length
        ? `<table class="units"><tr><th>Storage</th><th>MW</th><th>FCR</th><th>MWh</th><th>SoC</th></tr>${stoRows}</table>`
        : '';

      parts.push(`
        <div class="island-block">
          <div class="island-head"><span class="swatch" style="background:${color}"></span>Island ${name}
            <span class="spacer" style="flex:1"></span>
            <span class="island-freq ${cls} mono">${freq}</span>
          </div>
          <div class="kv"><span>SMP</span><span>${smp}</span></div>
          <div class="kv"><span>Demand / supplied</span><span>${isl.demandMW.toFixed(1)} / ${isl.suppliedMW.toFixed(1)} MW</span></div>
          ${isl.shortfallMW > 0.1 ? `<div class="kv"><span>Unserved (stack short)</span><span style="color:var(--critical)">${isl.shortfallMW.toFixed(1)} MW</span></div>` : ''}
          ${stores.length ? `<div class="kv"><span>Storage net</span><span>${signed(storageNet)} MW</span></div>` : ''}
          ${genTable}
          ${stoTable}
        </div>`);
    }

    const evs = e.events.slice(-5).reverse();
    if (evs.length) {
      parts.push(
        `<div class="events">${evs
          .map((ev) => `<div class="ev"><b>t=${ev.t.toFixed(1)}s</b> ${esc(ev.message)}</div>`)
          .join('')}</div>`,
      );
    }
    this.body.innerHTML = parts.join('');
  }

  /** Planning-mode stats: prices, emissions, carbon intensity, tech mix. */
  private refreshPlanning() {
    const e = this.engine;
    const parts: string[] = [];
    const hist = e.planningHistory;
    const last = hist[hist.length - 1];

    if (last) {
      let cumGenMWh = 0;
      let cumEmisT = 0;
      let cumUnservedMWh = 0;
      for (const r of hist) {
        cumGenMWh += r.generationMWh;
        cumEmisT += r.emissionsT;
        cumUnservedMWh += r.unservedMWh;
      }
      const avgIntensity = cumGenMWh > 1e-9 ? cumEmisT / cumGenMWh : 0;
      parts.push(`
        <div class="island-block">
          <div class="island-head">This step
            <span class="spacer" style="flex:1"></span>
            <span class="mono">${last.stepIndex + 1} / ${e.planningTotalSteps}</span>
          </div>
          <div class="kv"><span>Price (demand-wtd)</span><span>${last.avgPrice >= VOLL ? `$${VOLL} (scarcity)` : `$${last.avgPrice.toFixed(0)}/MWh`}</span></div>
          <div class="kv"><span>Generation</span><span>${last.generationMWh.toFixed(0)} MWh</span></div>
          <div class="kv"><span>Emissions</span><span>${last.emissionsT.toFixed(1)} tCO₂</span></div>
          <div class="kv"><span>Carbon intensity</span><span>${(last.carbonIntensity * 1000).toFixed(0)} kgCO₂/MWh</span></div>
          ${last.unservedMWh > 0.01 ? `<div class="kv"><span>Unserved</span><span style="color:var(--critical)">${last.unservedMWh.toFixed(1)} MWh</span></div>` : ''}
          ${last.overloadedLineIds.length ? `<div class="kv"><span>Line overloads</span><span style="color:var(--critical)">${last.overloadedLineIds.length} violation(s)</span></div>` : ''}
          <div class="island-head" style="margin-top:8px">Run so far</div>
          <div class="kv"><span>Energy served</span><span>${fmtEnergy(cumGenMWh)}</span></div>
          <div class="kv"><span>Emissions</span><span>${cumEmisT.toFixed(0)} tCO₂</span></div>
          <div class="kv"><span>Avg intensity</span><span>${(avgIntensity * 1000).toFixed(0)} kgCO₂/MWh</span></div>
          ${cumUnservedMWh > 0.01 ? `<div class="kv"><span>Unserved energy</span><span style="color:var(--critical)">${fmtEnergy(cumUnservedMWh)}</span></div>` : ''}
        </div>`);
    } else {
      parts.push('<p class="hint">Press ▶ Play (or ⏯ Step) to run the planning horizon.</p>');
    }

    for (const isl of e.islands) {
      const name = esc(e.nodes.get(isl.key)?.name ?? isl.key);
      const gens = e.islandGens(isl);
      let rows = '';
      for (const g of gens) {
        const sw = `<span class="swatch" style="background:${TECH_COLORS[g.tech]}"></span>`;
        rows += `<tr><td class="name${g.online ? '' : ' off'}">${sw}${esc(g.name)}${g.online ? '' : ' ✕'}</td><td>${TECH_SPECS[g.tech].label}</td><td>$${e.offerOf(g).toFixed(0)}</td><td><b>${g.outputMW.toFixed(1)}</b></td></tr>`;
      }
      const genTable = gens.length
        ? `<table class="units"><tr><th>Generator</th><th>Tech</th><th>Offer</th><th>MW</th></tr>${rows}</table>`
        : '';
      const price = isl.energised ? (isl.smp >= VOLL ? `$${VOLL} (scarcity)` : `$${isl.smp.toFixed(0)}/MWh`) : '—';
      parts.push(`
        <div class="island-block">
          <div class="island-head">Island ${name}
            <span class="spacer" style="flex:1"></span>
            <span class="island-freq ${isl.energised ? 'ok' : 'bad'} mono">${isl.energised ? 'energised' : 'dark'}</span>
          </div>
          <div class="kv"><span>Price</span><span>${price}</span></div>
          <div class="kv"><span>Demand / supplied</span><span>${isl.demandMW.toFixed(1)} / ${isl.suppliedMW.toFixed(1)} MW</span></div>
          ${isl.shortfallMW > 0.1 ? `<div class="kv"><span>Unserved</span><span style="color:var(--critical)">${isl.shortfallMW.toFixed(1)} MW</span></div>` : ''}
          ${genTable}
        </div>`);
    }
    this.body.innerHTML = parts.join('');
  }
}

function fmtEnergy(mwh: number): string {
  return mwh >= 10000 ? `${(mwh / 1000).toFixed(1)} GWh` : `${mwh.toFixed(0)} MWh`;
}

function signed(v: number): string {
  return `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`;
}
function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
