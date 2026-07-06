import { describe, expect, it } from 'vitest';
import { instantAt, type CalendarConfig } from '../src/sim/calendar';
import {
  createProfile,
  dataFactor,
  parseProfileCsv,
  profileFactor,
  turbinePower01,
  type Profile,
  type ProfileContext,
} from '../src/sim/profiles';
import { defaultScenario, weatherAt, type WeatherState } from '../src/sim/weather';

const scn = defaultScenario();
const jan: CalendarConfig = { startISO: '2026-01-05T00:00:00Z', stepMinutes: 60 };
const jul: CalendarConfig = { startISO: '2026-07-06T00:00:00Z', stepMinutes: 60 };

function ctxAt(cfg: CalendarConfig, stepIndex: number, weather?: Partial<WeatherState>): ProfileContext {
  const instant = instantAt(cfg, stepIndex);
  const w = weatherAt(scn, instant);
  return { instant, stepIndex, stepMinutes: 60, weather: { ...w, ...weather }, scenario: scn };
}

describe('solar profile', () => {
  const solar = createProfile('solar', 'p1');

  it('is zero at night and positive at midday (sunrise/sunset from geometry)', () => {
    expect(profileFactor(solar, ctxAt(jul, 2))).toBe(0); // 02:00
    expect(profileFactor(solar, ctxAt(jul, 12, { cloud01: 0 }))).toBeGreaterThan(0.5); // clear noon
    expect(profileFactor(solar, ctxAt(jul, 23))).toBe(0); // 23:00
  });

  it('has a seasonal amplitude: July midday well above January midday', () => {
    const mean = (cfg: CalendarConfig) => {
      let s = 0;
      for (let d = 0; d < 14; d++) s += profileFactor(solar, ctxAt(cfg, d * 24 + 12));
      return s / 14;
    };
    const winter = mean(jan);
    const summer = mean(jul);
    expect(summer).toBeGreaterThan(winter * 2);
    expect(winter).toBeGreaterThan(0.02); // low winter sun, not none
  });

  it('winter days are shorter: sun down at 17:00 in January, up in July', () => {
    expect(profileFactor(solar, ctxAt(jan, 17))).toBe(0);
    expect(profileFactor(solar, ctxAt(jul, 17, { cloud01: 0.2 }))).toBeGreaterThan(0.05);
  });

  it('cloud cover attenuates output', () => {
    const clear = profileFactor(solar, ctxAt(jul, 12, { cloud01: 0 }));
    const overcast = profileFactor(solar, ctxAt(jul, 12, { cloud01: 1 }));
    expect(overcast).toBeLessThan(clear * 0.55);
  });

  it('orientation shifts the daily peak', () => {
    const east: Profile = { ...createProfile('solar', 'pe'), solar: { orientationDeg: -45, tilt01: 0.5 } };
    const west: Profile = { ...createProfile('solar', 'pw'), solar: { orientationDeg: 45, tilt01: 0.5 } };
    east.seed = west.seed = 1; // same local cloud detail
    const at = (p: Profile, h: number) => profileFactor(p, ctxAt(jul, h, { cloud01: 0 }));
    expect(at(east, 9)).toBeGreaterThan(at(west, 9)); // morning favours east
    expect(at(west, 16)).toBeGreaterThan(at(east, 16)); // evening favours west
  });

  it('is deterministic for a seed and changes with it', () => {
    const a = profileFactor(solar, ctxAt(jul, 12));
    const b = profileFactor(solar, ctxAt(jul, 12));
    expect(a).toBe(b);
    const reseeded = { ...solar, seed: solar.seed + 1 };
    const series = (p: Profile) => Array.from({ length: 24 }, (_, h) => profileFactor(p, ctxAt(jul, h)));
    expect(series(reseeded)).not.toEqual(series(solar));
  });
});

describe('wind profile', () => {
  const wind = createProfile('wind', 'p2');
  const prm = { cutInMps: 3, ratedMps: 12, cutOutMps: 25 };

  it('follows the turbine power curve regions', () => {
    expect(turbinePower01(1, prm)).toBe(0); // below cut-in
    expect(turbinePower01(3.1, prm)).toBeGreaterThan(0);
    expect(turbinePower01(7.5, prm)).toBeCloseTo(0.125, 2); // half-way, cubic
    expect(turbinePower01(15, prm)).toBe(1); // rated band
    expect(turbinePower01(26, prm)).toBe(0); // storm cut-out
  });

  it('maps shared weather wind speed through the curve', () => {
    expect(profileFactor(wind, ctxAt(jan, 0, { windMps: 0.5 }))).toBe(0);
    expect(profileFactor(wind, ctxAt(jan, 0, { windMps: 20 }))).toBe(1);
  });

  it('produces smooth, autocorrelated output with real lulls and highs', () => {
    const series = Array.from({ length: 24 * 60 }, (_, i) => profileFactor(wind, ctxAt(jan, i)));
    // Not white noise: consecutive-step changes are mostly small.
    const jumps = series.slice(1).map((v, i) => Math.abs(v - series[i]));
    const bigJumps = jumps.filter((j) => j > 0.5).length;
    expect(bigJumps / jumps.length).toBeLessThan(0.06);
    // Both dead-calm hours and (rarer) full-power hours occur within 60 days.
    expect(series.some((v) => v === 0)).toBe(true);
    expect(series.some((v) => v > 0.9)).toBe(true);
  });
});

describe('demand profiles', () => {
  const res = createProfile('demand', 'p3'); // residential
  const mild = { tempC: 18, cloud01: 0.5, windMps: 5, synoptic: 0 };

  it('residential: overnight base, morning ramp, midday dip, evening peak', () => {
    const at = (h: number) => profileFactor(res, ctxAt(jul, h, mild)); // Monday
    expect(at(3)).toBeLessThan(0.45);
    expect(at(8)).toBeGreaterThan(at(3) + 0.15);
    expect(at(13)).toBeLessThan(at(8)); // midday dip below the morning
    expect(at(19)).toBeGreaterThan(0.75); // evening peak is the daily max
    expect(at(19)).toBeGreaterThan(at(13) + 0.25);
  });

  it('residential: weekday/weekend shift', () => {
    const mon8 = profileFactor(res, ctxAt(jul, 8, mild));
    const sat8 = profileFactor(res, ctxAt(jul, 5 * 24 + 8, mild));
    const sat10 = profileFactor(res, ctxAt(jul, 5 * 24 + 10, mild));
    expect(sat8).toBeLessThan(mon8); // weekend morning starts later
    expect(sat10).toBeGreaterThan(sat8 - 0.05); // …and stays up later
  });

  it('temperature coupling: cold weather raises electrically-heated demand', () => {
    const coldEve = profileFactor(res, ctxAt(jan, 18, { tempC: -5 }));
    const mildEve = profileFactor(res, ctxAt(jan, 18, { tempC: 16 }));
    expect(coldEve).toBeGreaterThan(mildEve + 0.2);
  });

  it('commercial: business hours, much lower nights and weekends', () => {
    const com = createProfile('demand', 'p4');
    com.demand!.sector = 'commercial';
    const at = (i: number) => profileFactor(com, ctxAt(jul, i, mild));
    expect(at(11)).toBeGreaterThan(0.8); // Monday 11:00
    expect(at(2)).toBeLessThan(0.45); // night
    expect(at(5 * 24 + 11)).toBeLessThan(at(11) * 0.65); // Saturday 11:00
  });

  it('industrial: flat, shift-patterned, weekday-heavy', () => {
    const ind = createProfile('demand', 'p5');
    ind.demand!.sector = 'industrial';
    ind.demand!.heatingGain = 0;
    const at = (i: number) => profileFactor(ind, ctxAt(jul, i, mild));
    const day = at(10);
    const night = at(2);
    expect(night).toBeGreaterThan(0.6); // never far off
    expect(day).toBeGreaterThan(night); // shift pattern
    expect(day - night).toBeLessThan(0.3); // …but flat-ish
    expect(at(5 * 24 + 10)).toBeLessThan(day * 0.85); // weekend-light
  });
});

describe('CSV import onto a profile', () => {
  it('parses timestamped CSV, normalises to peak, keeps the interval', () => {
    const data = parseProfileCsv(
      'timestamp,mw\n2026-01-05T00:00:00Z,20\n2026-01-05T00:30:00Z,40\n2026-01-05T01:00:00Z,10\n',
    );
    expect(data.stepMinutes).toBe(30);
    expect(data.peakMW).toBe(40);
    expect(data.values01).toEqual([0.5, 1, 0.25]);
    expect(data.startISO).toBe('2026-01-05T00:00:00.000Z');
  });

  it('parses hour-offset CSV without timestamps', () => {
    const data = parseProfileCsv('hour,mw\n0,10\n1,30\n2,20\n');
    expect(data.stepMinutes).toBe(60);
    expect(data.startISO).toBeNull();
    expect(data.values01).toEqual([1 / 3, 1, 2 / 3]);
  });

  it('rejects junk with readable errors', () => {
    expect(() => parseProfileCsv('hello world')).toThrow(/2 data rows/);
    expect(() => parseProfileCsv('t,mw\n2026-01-05T00:00Z,5\n1.5,5\n')).toThrow(/mixes/);
    expect(() => parseProfileCsv('h,mw\n0,0\n1,0\n')).toThrow(/positive/);
  });

  it('data overrides the procedural model and wraps around', () => {
    const p = createProfile('demand', 'p6');
    p.data = parseProfileCsv('hour,mw\n0,10\n1,20\n'); // 2-hour series
    expect(profileFactor(p, ctxAt(jan, 0))).toBe(0.5);
    expect(profileFactor(p, ctxAt(jan, 1))).toBe(1);
    expect(profileFactor(p, ctxAt(jan, 2))).toBe(0.5); // wrapped
  });

  it('timestamped data aligns by absolute calendar time', () => {
    const data = parseProfileCsv('t,mw\n2026-01-05T00:00Z,10\n2026-01-05T01:00Z,20\n2026-01-05T02:00Z,5\n');
    // Run starting Jan 5: hour 1 hits the second sample regardless of stepIndex offset.
    expect(dataFactor(data, { instant: instantAt(jan, 1), stepIndex: 999, stepMinutes: 60 })).toBe(1);
    expect(dataFactor(data, { instant: instantAt(jan, 3), stepIndex: 0, stepMinutes: 60 })).toBe(0.5); // wraps
  });
});
