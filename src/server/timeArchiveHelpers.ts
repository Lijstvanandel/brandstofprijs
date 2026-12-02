export const AMSTERDAM_TZ = 'Europe/Amsterdam';
export const ISO_WEEK_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;
export const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const amsDateTimeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: AMSTERDAM_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export interface LocalDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number;
  second: number;
}

export function getAmsterdamParts(tsMs: number): LocalDateParts {
  const parts = amsDateTimeFmt.formatToParts(new Date(tsMs));
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = Number(p.value);
    }
  }
  return {
    year: map.year || 1970,
    month: map.month || 1,
    day: map.day || 1,
    hour: (map.hour || 0) % 24,
    minute: map.minute || 0,
    second: map.second || 0,
  };
}

export function formatDayKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function getAmsterdamDayKey(tsMs: number): string {
  const p = getAmsterdamParts(tsMs);
  return formatDayKey(p.year, p.month, p.day);
}

/**
 * Resolves the exact UTC epoch ms corresponding to local midnight (00:00:00.000)
 * in Europe/Amsterdam for a given calendar date (year, month 1..12, day 1..31), DST-safe.
 */
export function amsterdamMidnightMs(year: number, month: number, day: number): number {
  const targetUtcAsLocal = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  // Start with a CET (+1h) guess and refine twice against Europe/Amsterdam offset
  let guess = targetUtcAsLocal - 3_600_000;
  for (let i = 0; i < 3; i++) {
    const p = getAmsterdamParts(guess);
    const actualAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const diff = targetUtcAsLocal - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function parseDayKeyToBoundsMs(dayKey: string): {
  dayKey: string;
  startMs: number;
  endMs: number;
  label: string;
} | null {
  if (!ISO_DAY_RE.test(dayKey)) return null;
  const [yStr, mStr, dStr] = dayKey.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== m ||
    check.getUTCDate() !== d
  ) {
    return null;
  }
  const startMs = amsterdamMidnightMs(y, m, d);
  const nextUtc = new Date(Date.UTC(y, m - 1, d + 1));
  const endMs = amsterdamMidnightMs(
    nextUtc.getUTCFullYear(),
    nextUtc.getUTCMonth() + 1,
    nextUtc.getUTCDate()
  );
  const label = new Date(startMs + 12 * 3_600_000).toLocaleDateString('nl-NL', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: AMSTERDAM_TZ,
  });
  return { dayKey, startMs, endMs, label };
}

/**
 * Computes the ISO-8601 week key ('YYYY-Www') for a UTC timestamp in Europe/Amsterdam.
 */
export function getAmsterdamIsoWeekKey(tsMs: number): string {
  const p = getAmsterdamParts(tsMs);
  const utcDate = new Date(Date.UTC(p.year, p.month - 1, p.day));
  // ISO weekday: Monday = 1 .. Sunday = 7
  const isoDow = utcDate.getUTCDay() || 7;
  // Move to Thursday of the same ISO week to determine ISO week-year
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - isoDow);
  const isoYear = utcDate.getUTCFullYear();
  const jan1 = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil(((utcDate.getTime() - jan1.getTime()) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
}

export interface IsoWeekBounds {
  weekKey: string;
  isoYear: number;
  weekNo: number;
  startMs: number;
  endMs: number;
  label: string;
  shortLabel: string;
}

/**
 * Resolves Monday 00:00:00 Europe/Amsterdam through next Monday 00:00:00 Europe/Amsterdam
 * for an ISO week key like '2026-W49'.
 */
export function parseIsoWeekKeyToBoundsMs(weekKey: string): IsoWeekBounds | null {
  if (!ISO_WEEK_RE.test(weekKey)) return null;
  const [yStr, wStr] = weekKey.split('-W');
  const isoYear = Number(yStr);
  const weekNo = Number(wStr);
  if (!Number.isFinite(isoYear) || !Number.isFinite(weekNo) || weekNo < 1 || weekNo > 53) {
    return null;
  }

  // Jan 4 is always in ISO week 1
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4IsoDow = jan4.getUTCDay() || 7;
  const mondayWeek1 = new Date(Date.UTC(isoYear, 0, 4 - (jan4IsoDow - 1)));
  const mondayTarget = new Date(mondayWeek1.getTime() + (weekNo - 1) * 7 * 86_400_000);
  const nextMonday = new Date(mondayTarget.getTime() + 7 * 86_400_000);
  const sundayTarget = new Date(mondayTarget.getTime() + 6 * 86_400_000);

  // Validate week 53 actually belongs to isoYear
  const startMs = amsterdamMidnightMs(
    mondayTarget.getUTCFullYear(),
    mondayTarget.getUTCMonth() + 1,
    mondayTarget.getUTCDate()
  );
  if (getAmsterdamIsoWeekKey(startMs + 12 * 3_600_000) !== weekKey) {
    return null;
  }

  const endMs = amsterdamMidnightMs(
    nextMonday.getUTCFullYear(),
    nextMonday.getUTCMonth() + 1,
    nextMonday.getUTCDate()
  );

  const monFmt = new Date(startMs + 12 * 3_600_000).toLocaleDateString('nl-NL', {
    day: 'numeric',
    month: 'short',
    timeZone: AMSTERDAM_TZ,
  });
  const sunMid = amsterdamMidnightMs(
    sundayTarget.getUTCFullYear(),
    sundayTarget.getUTCMonth() + 1,
    sundayTarget.getUTCDate()
  );
  const sunFmt = new Date(sunMid + 12 * 3_600_000).toLocaleDateString('nl-NL', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: AMSTERDAM_TZ,
  });

  return {
    weekKey,
    isoYear,
    weekNo,
    startMs,
    endMs,
    label: `Week ${weekNo} · ${monFmt} – ${sunFmt}`,
    shortLabel: `W${String(weekNo).padStart(2, '0')} ${isoYear}`,
  };
}

export function formatNlDateTimeFull(tsMs: number): string {
  try {
    return new Date(tsMs).toLocaleString('nl-NL', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZone: AMSTERDAM_TZ,
    });
  } catch {
    return new Date(tsMs).toISOString();
  }
}
