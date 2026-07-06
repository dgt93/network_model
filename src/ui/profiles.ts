import type { Engine } from '../sim/engine';
import { parseProfileCsv, type DemandSector, type Profile, type ProfileKind } from '../sim/profiles';

/**
 * Profiles & weather panel.
 *
 * Weather scenario: the knobs of the ONE shared weather state (seed, latitude,
 * temperatures, wind climate) that drives every profile simultaneously.
 * Profiles: create/edit/delete reusable profile objects and import CSV data
 * onto them. Attachment to units happens in the unit properties panel.
 */
export class ProfilesPanel {
  /** Fired when profiles are added/removed/renamed (props panel re-lists them). */
  onProfilesChange: () => void = () => {};
  /** Fired when scenario or profile parameters change (planning run is stale). */
  onScenarioChange: () => void = () => {};

  private body = document.getElementById('profiles-body')!;
  private fileInput: HTMLInputElement;
  private csvTarget: string | null = null;

  constructor(private engine: Engine) {
    this.fileInput = document.createElement('input');
    this.fileInput.type = 'file';
    this.fileInput.accept = '.csv,text/csv';
    this.fileInput.hidden = true;
    document.body.appendChild(this.fileInput);
    this.fileInput.addEventListener('change', () => void this.importCsv());
    this.build();
  }

  /** Rebuild from engine state (after a system load). */
  refreshFromEngine() {
    this.build();
  }

  private build() {
    this.body.innerHTML = '';

    // ---- weather scenario ----
    const scn = this.engine.scenario;
    this.subhead(`Weather — ${esc(scn.name)}`);
    this.numRow('Seed', scn.seed, 0, 2 ** 31, 1, (v) => { scn.seed = Math.round(v); this.onScenarioChange(); });
    this.numRow('Latitude °N', scn.regime.latitudeDeg, -70, 70, 1, (v) => { scn.regime.latitudeDeg = v; this.onScenarioChange(); });
    this.numRow('Avg temp °C', scn.regime.avgTempC, -20, 35, 1, (v) => { scn.regime.avgTempC = v; this.onScenarioChange(); });
    this.numRow('Season swing ±°C', scn.regime.seasonalAmpC, 0, 30, 1, (v) => { scn.regime.seasonalAmpC = v; this.onScenarioChange(); });
    this.numRow('Day/night ±°C', scn.regime.diurnalAmpC, 0, 15, 0.5, (v) => { scn.regime.diurnalAmpC = v; this.onScenarioChange(); });
    this.numRow('Mean wind m/s', scn.regime.windMeanMps, 0.5, 15, 0.5, (v) => { scn.regime.windMeanMps = v; this.onScenarioChange(); });
    this.numRow('Weibull k', scn.regime.windK, 1.2, 3.5, 0.1, (v) => { scn.regime.windK = v; this.onScenarioChange(); });

    // ---- profile list ----
    this.subhead('Profiles');
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = this.engine.profiles.size
      ? 'Attach profiles to units in the Properties panel. One profile can drive many units.'
      : 'Create a profile, then attach it to a wind/solar farm or a load in the Properties panel.';
    this.body.appendChild(hint);

    for (const p of this.engine.profiles.values()) this.profileBlock(p);

    // ---- creator ----
    const row = document.createElement('div');
    row.className = 'prop-actions';
    const sel = document.createElement('select');
    for (const [v, label] of [
      ['solar', 'Solar'],
      ['wind', 'Wind'],
      ['demand:residential', 'Demand — residential'],
      ['demand:commercial', 'Demand — commercial'],
      ['demand:industrial', 'Demand — industrial'],
    ]) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      sel.appendChild(o);
    }
    const btn = document.createElement('button');
    btn.textContent = '+ New profile';
    btn.addEventListener('click', () => {
      const [kind, sector] = sel.value.split(':') as [ProfileKind, DemandSector | undefined];
      const p = this.engine.addProfile(kind);
      if (kind === 'demand' && sector && p.demand) {
        p.demand.sector = sector;
        p.name = `${sector[0].toUpperCase()}${sector.slice(1)} ${p.name.split(' ').pop()}`;
        if (sector !== 'residential') p.demand.heatingGain = 0.1;
      }
      this.build();
      this.onProfilesChange();
    });
    row.appendChild(sel);
    row.appendChild(btn);
    this.body.appendChild(row);
  }

  private profileBlock(p: Profile) {
    const box = document.createElement('div');
    box.className = 'profile-block';
    const head = document.createElement('div');
    head.className = 'prop-row';
    const name = document.createElement('input');
    name.type = 'text';
    name.value = p.name;
    name.addEventListener('input', () => {
      p.name = name.value.trim() || p.name;
      this.onProfilesChange();
    });
    const kind = document.createElement('span');
    kind.className = 'hint mono';
    kind.textContent = p.kind + (p.demand ? `·${p.demand.sector.slice(0, 3)}` : '');
    head.appendChild(kind);
    head.appendChild(name);
    box.appendChild(head);
    this.body.appendChild(box);

    const num = (label: string, value: number, min: number, max: number, step: number, set: (v: number) => void) =>
      this.numRow(label, value, min, max, step, (v) => { set(v); this.onScenarioChange(); }, box);

    num('Seed', p.seed, 0, 2 ** 31, 1, (v) => (p.seed = Math.round(v)));
    if (p.solar) {
      const s = p.solar;
      num('Orientation ° (−E/+W)', s.orientationDeg, -45, 45, 5, (v) => (s.orientationDeg = v));
      num('Tilt (0 flat…1 steep)', s.tilt01, 0, 1, 0.1, (v) => (s.tilt01 = v));
    }
    if (p.wind) {
      const w = p.wind;
      num('Cut-in m/s', w.cutInMps, 0, 10, 0.5, (v) => (w.cutInMps = v));
      num('Rated m/s', w.ratedMps, 5, 20, 0.5, (v) => (w.ratedMps = v));
      num('Cut-out m/s', w.cutOutMps, 15, 40, 1, (v) => (w.cutOutMps = v));
    }
    if (p.demand) {
      const d = p.demand;
      num('Heating gain', d.heatingGain, 0, 1, 0.05, (v) => (d.heatingGain = v));
      num('Cooling gain', d.coolingGain, 0, 1, 0.05, (v) => (d.coolingGain = v));
    }

    const actions = document.createElement('div');
    actions.className = 'prop-actions';
    if (p.data) {
      const info = document.createElement('span');
      info.className = 'hint mono';
      info.textContent = `CSV: ${p.data.values01.length} pts · peak ${p.data.peakMW.toFixed(0)} MW`;
      actions.appendChild(info);
      const clear = document.createElement('button');
      clear.textContent = '✕ Clear CSV';
      clear.addEventListener('click', () => {
        p.data = null;
        this.build();
        this.onScenarioChange();
      });
      actions.appendChild(clear);
    } else {
      const imp = document.createElement('button');
      imp.textContent = '⇪ Import CSV';
      imp.title = 'Override the procedural model with metered data: lines of "timestamp,mw" or "hour,mw"';
      imp.addEventListener('click', () => {
        this.csvTarget = p.id;
        this.fileInput.click();
      });
      actions.appendChild(imp);
    }
    const used = this.engine.unitsUsingProfile(p.id).length;
    const del = document.createElement('button');
    del.className = 'danger';
    del.textContent = used ? `✕ Delete (detaches ${used})` : '✕ Delete';
    del.addEventListener('click', () => {
      this.engine.removeProfile(p.id);
      this.build();
      this.onProfilesChange();
      this.onScenarioChange();
    });
    actions.appendChild(del);
    box.appendChild(actions);
  }

  private async importCsv() {
    const f = this.fileInput.files?.[0];
    this.fileInput.value = '';
    const target = this.csvTarget ? this.engine.profiles.get(this.csvTarget) : null;
    this.csvTarget = null;
    if (!f || !target) return;
    try {
      target.data = parseProfileCsv(await f.text(), f.name);
      this.engine.events.push({
        t: this.engine.timeS,
        message: `${target.name}: imported ${target.data.values01.length} points from ${f.name} (peak ${target.data.peakMW.toFixed(0)} MW)`,
      });
      this.build();
      this.onScenarioChange();
    } catch (err) {
      this.engine.events.push({ t: this.engine.timeS, message: `CSV import failed: ${(err as Error).message}` });
    }
  }

  // ------------------------------------------------------------ dom helpers

  private subhead(text: string) {
    const div = document.createElement('div');
    div.className = 'prop-title';
    div.textContent = text;
    this.body.appendChild(div);
  }

  private numRow(
    label: string,
    value: number,
    min: number,
    max: number,
    step: number,
    set: (v: number) => void,
    parent: HTMLElement = this.body,
  ) {
    const row = document.createElement('div');
    row.className = 'prop-row';
    const lab = document.createElement('label');
    lab.textContent = label;
    row.appendChild(lab);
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
    parent.appendChild(row);
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
