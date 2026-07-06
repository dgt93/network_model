// Dark-mode palette (validated categorical set — see DECISIONS.md / dataviz).
import type { TechType } from '../sim/tech';

export const SURFACE = '#1a1a19';
export const PAGE = '#0d0d0d';
export const INK = '#ffffff';
export const INK2 = '#c3c2b7';
export const MUTED = '#898781';
export const GRID = '#2c2c2a';
export const AXIS = '#383835';

export const SERIES = [
  '#3987e5', // blue
  '#199e70', // aqua
  '#c98500', // yellow
  '#008300', // green
  '#9085e9', // violet
  '#e66767', // red
  '#d55181', // magenta
  '#d95926', // orange
];
/** Fold-over color once the 8 fixed categorical slots are exhausted. */
export const SERIES_OVERFLOW = '#898781';

export const STATUS = {
  good: '#0ca30c',
  warning: '#fab219',
  serious: '#ec835a',
  critical: '#d03b3b',
};

/**
 * Fixed tech → color assignment (color follows the entity, never its rank),
 * drawn from the validated categorical set with semantic leanings where the
 * palette allows (solar=yellow, hydro=blue, nuclear=violet…). Stack adjacency
 * in TECH_STACK_ORDER was re-validated on the dark surface: worst CVD pair is
 * in the floor band and is mitigated by legend + 2px gaps + hover tooltips.
 */
export const TECH_COLORS: Record<TechType, string> = {
  nuclear: '#9085e9',
  coal: '#d95926',
  biomass: '#199e70',
  ccgt: '#e66767',
  ocgt: '#d55181',
  hydro: '#3987e5',
  wind: '#008300',
  solar: '#c98500',
};

/** Bottom-to-top stacking order for the generation-mix chart (baseload first). */
export const TECH_STACK_ORDER: TechType[] = [
  'nuclear', 'coal', 'biomass', 'ccgt', 'ocgt', 'hydro', 'wind', 'solar',
];

export const NODE_COLORS: Record<string, string> = {
  generator: '#3987e5',
  load: '#d95926',
  storage: '#199e70',
  junction: '#898781',
  hydro: '#6db3f2',
  'pumped-hydro': '#31a883',
  'wind-farm': '#008300',
  'solar-farm': '#c98500',
};

/**
 * Stable slot assignment: color follows the entity for its lifetime, never its
 * rank. Slots are only reclaimed once their owner is gone.
 */
export class SlotAssigner {
  private slots = new Map<string, number>();

  colorFor(key: string, liveKeys: Iterable<string>): string {
    const live = new Set(liveKeys);
    for (const k of [...this.slots.keys()]) {
      if (!live.has(k)) this.slots.delete(k);
    }
    if (!this.slots.has(key)) {
      const used = new Set(this.slots.values());
      let i = 0;
      while (used.has(i)) i++;
      this.slots.set(key, i);
    }
    const slot = this.slots.get(key)!;
    return slot < SERIES.length ? SERIES[slot] : SERIES_OVERFLOW;
  }
}

/** Line loading -> color: recessive when idle, toward orange as it loads up. */
export function loadingColor(frac: number): string {
  if (!Number.isFinite(frac)) return MUTED;
  if (frac >= 1) return STATUS.critical;
  if (frac < 0.5) return lerpColor('#6f6e68', STATUS.warning, frac / 0.5 * 0.35);
  if (frac < 0.8) return lerpColor('#6f6e68', STATUS.warning, 0.35 + ((frac - 0.5) / 0.3) * 0.65);
  return lerpColor(STATUS.warning, STATUS.serious, (frac - 0.8) / 0.2);
}

export function lerpColor(a: string, b: string, t: number): string {
  const pa = hex(a);
  const pb = hex(b);
  const c = pa.map((v, i) => Math.round(v + (pb[i] - v) * Math.min(1, Math.max(0, t))));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

function hex(h: string): number[] {
  const m = h.replace('#', '');
  return [parseInt(m.slice(0, 2), 16), parseInt(m.slice(2, 4), 16), parseInt(m.slice(4, 6), 16)];
}
