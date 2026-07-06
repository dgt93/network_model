import { describe, expect, it } from 'vitest';
import { instantAt, type CalendarConfig } from '../src/sim/calendar';
import { createProfile, profileFactor, type ProfileContext } from '../src/sim/profiles';
import { defaultScenario, weatherAt } from '../src/sim/weather';

const jan: CalendarConfig = { startISO: '2026-01-05T00:00:00Z', stepMinutes: 60 };
const jul: CalendarConfig = { startISO: '2026-07-06T00:00:00Z', stepMinutes: 60 };

describe('shared weather layer', () => {
  const scn = defaultScenario();

  it('is deterministic for a seed and changes with the seed', () => {
    const w1 = weatherAt(scn, instantAt(jan, 42));
    const w2 = weatherAt(scn, instantAt(jan, 42));
    expect(w1).toEqual(w2);
    const other = { ...scn, seed: scn.seed + 1 };
    const s1 = Array.from({ length: 48 }, (_, i) => weatherAt(scn, instantAt(jan, i)).windMps);
    const s2 = Array.from({ length: 48 }, (_, i) => weatherAt(other, instantAt(jan, i)).windMps);
    expect(s1).not.toEqual(s2);
  });

  it('is tied to the calendar date, not the run window', () => {
    // The same instant reached from two different run starts gets identical weather.
    const a = weatherAt(scn, instantAt(jan, 24)); // Jan 6, 00:00
    const b = weatherAt(scn, instantAt({ startISO: '2026-01-06T00:00:00Z', stepMinutes: 60 }, 0));
    expect(a).toEqual(b);
  });

  it('stays in physical ranges over a year', () => {
    for (let i = 0; i < 365 * 24; i += 7) {
      const w = weatherAt(scn, instantAt(jan, i));
      expect(w.cloud01).toBeGreaterThanOrEqual(0);
      expect(w.cloud01).toBeLessThanOrEqual(1);
      expect(w.windMps).toBeGreaterThanOrEqual(0);
      expect(w.windMps).toBeLessThan(45);
      expect(w.tempC).toBeGreaterThan(-25);
      expect(w.tempC).toBeLessThan(45);
    }
  });

  it('has seasons: January colder than July (northern hemisphere)', () => {
    const mean = (cfg: CalendarConfig) => {
      let s = 0;
      const n = 14 * 24;
      for (let i = 0; i < n; i++) s += weatherAt(scn, instantAt(cfg, i)).tempC;
      return s / n;
    };
    expect(mean(jul) - mean(jan)).toBeGreaterThan(10);
  });

  it('couples wind and cloud through the shared synoptic driver', () => {
    let sw = 0, sc = 0, sww = 0, scc = 0, swc = 0, n = 0;
    for (let i = 0; i < 365 * 24; i += 3) {
      const w = weatherAt(scn, instantAt(jan, i));
      sw += w.windMps; sc += w.cloud01;
      sww += w.windMps ** 2; scc += w.cloud01 ** 2; swc += w.windMps * w.cloud01;
      n++;
    }
    const corr = (swc / n - (sw / n) * (sc / n)) /
      Math.sqrt((sww / n - (sw / n) ** 2) * (scc / n - (sc / n) ** 2));
    expect(corr).toBeGreaterThan(0.4); // fronts are windy AND cloudy
  });
});

describe('weather → profiles coupling (physical combinations)', () => {
  const scn = defaultScenario();
  const solar = createProfile('solar', 'w1');
  const wind = createProfile('wind', 'w2');
  const dem = createProfile('demand', 'w3'); // residential, heating-coupled

  function ctx(cfg: CalendarConfig, i: number): ProfileContext {
    const instant = instantAt(cfg, i);
    return { instant, stepIndex: i, stepMinutes: 60, weather: weatherAt(scn, instant), scenario: scn };
  }

  it('produces dunkelflaute: cold, wind-still, high-demand winter evenings with zero renewables', () => {
    let found = 0;
    for (let i = 0; i < 14 * 24; i++) {
      const c = ctx(jan, i);
      const h = c.instant.hourOfDay;
      if (h < 17 || h > 20) continue;
      if (
        c.weather.tempC < 2 &&
        c.weather.windMps < 4 &&
        profileFactor(dem, c) > 0.85 &&
        profileFactor(solar, c) === 0 &&
        profileFactor(wind, c) === 0
      ) {
        found++;
      }
    }
    expect(found).toBeGreaterThan(0); // the stress case is reachable, not hand-placed
  });

  it('produces sunny low-demand summer middays (oversupply case)', () => {
    let found = 0;
    for (let i = 0; i < 14 * 24; i++) {
      const c = ctx(jul, i);
      const h = c.instant.hourOfDay;
      if (h < 11 || h > 14) continue;
      if (profileFactor(solar, c) > 0.6 && profileFactor(dem, c) < 0.65) found++;
    }
    expect(found).toBeGreaterThan(5);
  });

  it('cold snaps move demand and temperature together (one weather, many profiles)', () => {
    // Correlation between temperature and residential demand over winter
    // should be strongly negative — both read the SAME weather.
    let st = 0, sd = 0, stt = 0, sdd = 0, std = 0, n = 0;
    for (let i = 0; i < 28 * 24; i++) {
      const c = ctx(jan, i);
      if (c.instant.hourOfDay !== 18) continue; // same hour each day isolates weather
      const t = c.weather.tempC;
      const d = profileFactor(dem, c);
      st += t; sd += d; stt += t * t; sdd += d * d; std += t * d;
      n++;
    }
    const corr = (std / n - (st / n) * (sd / n)) /
      Math.sqrt((stt / n - (st / n) ** 2) * (sdd / n - (sd / n) ** 2));
    // Weekend shifts and the stochastic residual dilute it, but the heating
    // coupling must dominate: clearly negative.
    expect(corr).toBeLessThan(-0.35);
  });
});
