// Simulation calendar for planning mode: maps a step index onto a real
// date + time-of-day, with weekday/weekend classification. Pure functions.

export type StepMinutes = 30 | 60;

export interface CalendarConfig {
  /** Simulation start, ISO 8601 (interpreted as UTC to stay DST-free). */
  startISO: string;
  stepMinutes: StepMinutes;
}

export interface CalendarInstant {
  date: Date;
  iso: string;
  /** Hour of day with fraction (e.g. 13.5 for 13:30). */
  hourOfDay: number;
  /** 0 = Sunday … 6 = Saturday (UTC). */
  dayOfWeek: number;
  isWeekend: boolean;
}

export const DEFAULT_START_ISO = '2026-01-05T00:00:00Z'; // a Monday

export function instantAt(cfg: CalendarConfig, stepIndex: number): CalendarInstant {
  const start = new Date(cfg.startISO);
  const date = new Date(start.getTime() + stepIndex * cfg.stepMinutes * 60_000);
  const dayOfWeek = date.getUTCDay();
  return {
    date,
    iso: date.toISOString(),
    hourOfDay: date.getUTCHours() + date.getUTCMinutes() / 60,
    dayOfWeek,
    isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
  };
}

export type HorizonKey = 'day' | 'week' | 'month' | 'year';

export const HORIZONS: Record<HorizonKey, { label: string; hours: number }> = {
  day: { label: '1 day', hours: 24 },
  week: { label: '1 week', hours: 24 * 7 },
  month: { label: '1 month', hours: 24 * 30 },
  year: { label: '1 year', hours: 24 * 365 },
};

export function horizonSteps(horizon: HorizonKey, stepMinutes: StepMinutes): number {
  return Math.round((HORIZONS[horizon].hours * 60) / stepMinutes);
}
