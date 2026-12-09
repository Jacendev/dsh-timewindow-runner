/**
 * Pure time-window math: parsing `HH:mm`, timezone-aware minute extraction,
 * same-day and overnight interval checks, and next-boundary computation.
 *
 * Every function here is pure and synchronous so it can be unit tested without
 * a running Harness. All timestamps are epoch milliseconds.
 */

import type { OverflowPolicy, TimeWindowExecutor } from './types.ts';

export const MINUTES_PER_DAY = 24 * 60;

/** A window expressed as minutes from local midnight, left-closed right-open. */
export interface WindowBounds {
  startMin: number;
  endMin: number;
}

/** Wall-clock parts of one instant in one IANA zone. */
export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
}

/** Where one instant sits relative to one executor's window. */
export interface WindowPhase {
  /** True when the instant is inside the window. */
  open: boolean;
  /** Start of the open window, or the next opening when closed. */
  opensAt: number | null;
  /** End of the open window; null when the window never closes (all day). */
  closesAt: number | null;
  /** Next opening strictly after the instant; null for an all-day window. */
  nextOpenAt: number | null;
}

const TIME_OF_DAY = /^(\d{1,2}):(\d{2})$/;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/** True for a syntactically valid IANA zone name the runtime understands. */
export function isValidTimezone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.length === 0) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse `H:mm` / `HH:mm` into minutes from midnight.
 * Returns null for anything outside `00:00`..`23:59`.
 */
export function parseTimeOfDay(value: string): number | null {
  if (typeof value !== 'string') return null;
  const match = TIME_OF_DAY.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/** True when `value` is a `HH:mm` time of day. */
export function isValidTimeOfDay(value: string): boolean {
  return parseTimeOfDay(value) !== null;
}

/** Format minutes from midnight back to zero-padded `HH:mm`. */
export function formatTimeOfDay(minutes: number): string {
  const normalized = ((Math.trunc(minutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const hours = Math.floor(normalized / 60);
  const rest = normalized % 60;
  return `${String(hours).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

/** Wall-clock parts of `now` in `timeZone`. */
export function zonedParts(now: number | Date, timeZone: string): ZonedParts {
  const instant = typeof now === 'number' ? new Date(now) : now;
  const parts = formatterFor(timeZone).formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((part) => part.type === type);
    return found ? Number(found.value) : 0;
  };
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    // Some ICU builds report midnight as hour 24 even with h23; normalize so
    // downstream minute-of-day math stays within 0..1439.
    hour: read('hour') % 24,
    minute: read('minute'),
    second: read('second'),
  };
}

/** Minutes from local midnight of `now` in `timeZone`, in `0..1439`. */
export function minutesOfDay(now: number | Date, timeZone: string): number {
  const parts = zonedParts(now, timeZone);
  return parts.hour * 60 + parts.minute;
}

/** Offset of `timeZone` at instant `ts`, in milliseconds east of UTC. */
function offsetAt(ts: number, timeZone: string): number {
  const parts = zonedParts(ts, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/**
 * Resolve wall-clock parts in `timeZone` to an epoch timestamp.
 *
 * Two passes converge across DST transitions: a nonexistent local time maps
 * forward past the jump, a repeated one resolves to the earlier instant.
 */
export function zonedToEpoch(parts: Partial<ZonedParts> & { year: number; month: number; day: number }, timeZone: string): number {
  const hour = parts.hour ?? 0;
  const minute = parts.minute ?? 0;
  const second = parts.second ?? 0;
  const target = Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute, second);
  const firstPass = target - offsetAt(target, timeZone);
  return target - offsetAt(firstPass, timeZone);
}

/** Add whole days to a calendar date, returning normalized wall-clock parts. */
export function addDays(parts: ZonedParts, days: number): Pick<ZonedParts, 'year' | 'month' | 'day'> {
  return addDaysToDate(parts, days);
}

function addDaysToDate(
  date: Pick<ZonedParts, 'year' | 'month' | 'day'>,
  days: number,
): Pick<ZonedParts, 'year' | 'month' | 'day'> {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/* ------------------------------------------------------------------ *
 * Calendar dates and the optional active date range                   *
 * ------------------------------------------------------------------ */

/**
 * Optional active date range of an executor: absolute `YYYY-MM-DD` bounds in
 * the executor's timezone, inclusive on both sides. A missing bound is
 * unbounded on that side, so an executor without a range repeats daily
 * forever (the historical behavior).
 */
export interface DateRangeBounds {
  dateStart?: string;
  dateEnd?: string;
}

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Parse a strict `YYYY-MM-DD` calendar date. Returns null for malformed
 * values and for dates that do not exist (e.g. `2026-02-30`).
 */
export function parseCalendarDate(value: unknown): Pick<ZonedParts, 'year' | 'month' | 'day'> | null {
  if (typeof value !== 'string') return null;
  const match = CALENDAR_DATE.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/** True when `value` is an existing calendar date in `YYYY-MM-DD` form. */
export function isValidCalendarDate(value: string): boolean {
  return parseCalendarDate(value) !== null;
}

/** Format calendar parts as a zero-padded `YYYY-MM-DD` key. */
export function formatCalendarDate(parts: Pick<ZonedParts, 'year' | 'month' | 'day'>): string {
  const year = String(parts.year).padStart(4, '0');
  const month = String(parts.month).padStart(2, '0');
  const day = String(parts.day).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Calendar date (`YYYY-MM-DD`) of `now` in `timeZone`. */
export function calendarDateKey(now: number | Date, timeZone: string): string {
  return formatCalendarDate(zonedParts(now, timeZone));
}

/** Compare two `YYYY-MM-DD` keys: negative, zero, or positive. */
export function compareCalendarDates(left: string, right: string): number {
  const a = parseCalendarDate(left);
  const b = parseCalendarDate(right);
  if (a && b) {
    if (a.year !== b.year) return a.year - b.year;
    if (a.month !== b.month) return a.month - b.month;
    return a.day - b.day;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Keep only the bounds that are real calendar dates. Invalid bounds are
 * ignored rather than trusted (the store applies the same repair on load), so
 * a hand-edited file degrades to a wider window instead of a broken one.
 */
function normalizedRange(range?: DateRangeBounds | null): DateRangeBounds {
  const normalized: DateRangeBounds = {};
  const dateStart = typeof range?.dateStart === 'string' ? range.dateStart.trim() : '';
  const dateEnd = typeof range?.dateEnd === 'string' ? range.dateEnd.trim() : '';
  if (dateStart && isValidCalendarDate(dateStart)) normalized.dateStart = dateStart;
  if (dateEnd && isValidCalendarDate(dateEnd)) normalized.dateEnd = dateEnd;
  return normalized;
}

/** True when the executor carries at least one valid date bound. */
export function hasDateRange(range?: DateRangeBounds | null): boolean {
  const normalized = normalizedRange(range);
  return normalized.dateStart !== undefined || normalized.dateEnd !== undefined;
}

/**
 * True when `dateKey` (`YYYY-MM-DD`) lies inside the range, inclusive. An
 * empty or invalid range contains every date; an inverted range
 * (`dateStart > dateEnd`) contains none.
 */
export function isDateInRange(dateKey: string, range?: DateRangeBounds | null): boolean {
  const normalized = normalizedRange(range);
  if (normalized.dateStart && compareCalendarDates(dateKey, normalized.dateStart) < 0) return false;
  if (normalized.dateEnd && compareCalendarDates(dateKey, normalized.dateEnd) > 0) return false;
  return true;
}

/** Equal bounds describe a window that is always open. */
export function isAllDayWindow(startMin: number, endMin: number): boolean {
  return startMin === endMin;
}

/** True when the window wraps midnight (`18:00-09:00`). */
export function isOvernightWindow(startMin: number, endMin: number): boolean {
  return startMin > endMin;
}

/**
 * Core interval test, left-closed and right-open.
 *
 * - equal bounds: always open;
 * - `startMin < endMin`: `nowMin >= startMin && nowMin < endMin`;
 * - `startMin > endMin`: `nowMin >= startMin || nowMin < endMin`.
 */
export function isWithinWindow(nowMin: number, startMin: number, endMin: number): boolean {
  if (isAllDayWindow(startMin, endMin)) return true;
  if (startMin < endMin) return nowMin >= startMin && nowMin < endMin;
  return nowMin >= startMin || nowMin < endMin;
}

/** Window bounds of an executor, or null when its `HH:mm` fields are invalid. */
export function windowBounds(executor: Pick<TimeWindowExecutor, 'startTime' | 'endTime'>): WindowBounds | null {
  const startMin = parseTimeOfDay(executor.startTime);
  const endMin = parseTimeOfDay(executor.endTime);
  if (startMin === null || endMin === null) return null;
  return { startMin, endMin };
}

type CalendarDateParts = Pick<ZonedParts, 'year' | 'month' | 'day'>;

/** Epoch ms at which the window instance starting on `date` opens. */
function instanceOpenEpoch(date: CalendarDateParts, startMin: number, timeZone: string): number {
  return zonedToEpoch(
    { ...date, hour: Math.floor(startMin / 60), minute: startMin % 60, second: 0 },
    timeZone,
  );
}

/**
 * Epoch ms at which the window instance starting on `date` closes: the same
 * day for a same-day window, the next morning for an overnight one, and the
 * next midnight for an all-day one.
 */
function instanceCloseEpoch(
  date: CalendarDateParts,
  startMin: number,
  endMin: number,
  timeZone: string,
): number {
  if (isAllDayWindow(startMin, endMin)) {
    return zonedToEpoch({ ...addDaysToDate(date, 1), hour: 0, minute: 0, second: 0 }, timeZone);
  }
  const closeDate = isOvernightWindow(startMin, endMin) ? addDaysToDate(date, 1) : date;
  return zonedToEpoch(
    { ...closeDate, hour: Math.floor(endMin / 60), minute: endMin % 60, second: 0 },
    timeZone,
  );
}

/**
 * Start date of the window instance containing `nowMin`, or null when the
 * daily window is closed at `nowMin`. An overnight instance that is still
 * running past midnight belongs to the date it started on (yesterday).
 */
function containingInstanceDate(
  today: ZonedParts,
  nowMin: number,
  startMin: number,
  endMin: number,
): CalendarDateParts | null {
  const todayDate: CalendarDateParts = { year: today.year, month: today.month, day: today.day };
  if (!isWithinWindow(nowMin, startMin, endMin)) return null;
  if (isOvernightWindow(startMin, endMin) && nowMin < endMin) return addDaysToDate(todayDate, -1);
  return todayDate;
}

/**
 * First daily opening strictly after `nowMs`, ignoring any date range. When
 * the window is already open this is the next instance's opening, never
 * `nowMs` itself — callers use it to find the next instance start.
 */
function nextDailyOpeningEpoch(
  nowMs: number,
  startMin: number,
  timeZone: string,
): { date: CalendarDateParts; opensAt: number } {
  const today = zonedParts(nowMs, timeZone);
  let date: CalendarDateParts = { year: today.year, month: today.month, day: today.day };
  let opensAt = instanceOpenEpoch(date, startMin, timeZone);
  if (opensAt <= nowMs) {
    date = addDaysToDate(date, 1);
    opensAt = instanceOpenEpoch(date, startMin, timeZone);
  }
  return { date, opensAt };
}

/**
 * First opening at or after `nowMs` whose instance start date lies inside
 * `range`, or null when the range never opens again. Without a range this is
 * the next daily opening.
 */
function nextEligibleOpenEpoch(
  nowMs: number,
  startMin: number,
  endMin: number,
  timeZone: string,
  range?: DateRangeBounds | null,
): number | null {
  const normalized = normalizedRange(range);
  const { date, opensAt } = nextDailyOpeningEpoch(nowMs, startMin, timeZone);
  const dateKey = formatCalendarDate(date);
  if (isDateInRange(dateKey, normalized)) return opensAt;
  // Before the range: the first eligible instance starts on `dateStart` —
  // unless that date is itself past `dateEnd` (an inverted range never opens).
  if (normalized.dateStart && compareCalendarDates(dateKey, normalized.dateStart) < 0) {
    const startDate = parseCalendarDate(normalized.dateStart);
    if (startDate && isDateInRange(normalized.dateStart, normalized)) {
      return instanceOpenEpoch(startDate, startMin, timeZone);
    }
  }
  return null;
}

/**
 * Next instant at or after `now` at which the window is open.
 *
 * Already inside (daily time and instance date both in range): returns
 * `now`. Otherwise the next eligible instance opening. Returns null when a
 * date range has passed (or is inverted) so the window never opens again;
 * without a range a next opening always exists.
 */
export function getNextWindowStart(
  now: number | Date,
  startMin: number,
  endMin: number,
  timeZone: string,
  dateRange?: DateRangeBounds | null,
): number | null {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const phase = windowPhase(nowMs, startMin, endMin, timeZone, dateRange);
  return phase.open ? nowMs : phase.nextOpenAt;
}

/**
 * Instant at which the window that is open at `now` closes.
 * Returns null when the window never closes (all day without a date end) or
 * is closed at `now`. With a date range an all-day window closes at the
 * midnight after `dateEnd`.
 */
export function getWindowEnd(
  now: number | Date,
  startMin: number,
  endMin: number,
  timeZone: string,
  dateRange?: DateRangeBounds | null,
): number | null {
  const phase = windowPhase(now, startMin, endMin, timeZone, dateRange);
  return phase.open ? phase.closesAt : null;
}

/**
 * Full phase description of `now` against one window.
 *
 * Daily intervals repeat every day; `dateRange` additionally requires the
 * window instance's start date to lie inside the range. An overnight window
 * is anchored to the date it starts on: the instance starting on `dateEnd`
 * still runs to its normal morning end, and the instance that started the
 * day before `dateStart` does not count as the range's first morning. An
 * all-day window with a range is open for whole calendar days inside it and
 * closes at the midnight after `dateEnd`.
 */
export function windowPhase(
  now: number | Date,
  startMin: number,
  endMin: number,
  timeZone: string,
  dateRange?: DateRangeBounds | null,
): WindowPhase {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const range = normalizedRange(dateRange);
  const bounded = range.dateStart !== undefined || range.dateEnd !== undefined;
  const parts = zonedParts(nowMs, timeZone);
  const nowMin = parts.hour * 60 + parts.minute;

  if (isAllDayWindow(startMin, endMin)) {
    if (!bounded) return { open: true, opensAt: null, closesAt: null, nextOpenAt: null };
    const todayKey = formatCalendarDate(parts);
    if (isDateInRange(todayKey, range)) {
      const endDate = range.dateEnd ? parseCalendarDate(range.dateEnd) : null;
      const closesAt = endDate
        ? zonedToEpoch({ ...addDaysToDate(endDate, 1), hour: 0, minute: 0, second: 0 }, timeZone)
        : null;
      return { open: true, opensAt: null, closesAt, nextOpenAt: null };
    }
    if (range.dateStart && compareCalendarDates(todayKey, range.dateStart) < 0) {
      const startDate = parseCalendarDate(range.dateStart);
      // An inverted range (dateStart past dateEnd) never opens, today included.
      const opensAt =
        startDate && isDateInRange(range.dateStart, range)
          ? zonedToEpoch({ ...startDate, hour: 0, minute: 0, second: 0 }, timeZone)
          : null;
      return { open: false, opensAt, closesAt: null, nextOpenAt: opensAt };
    }
    return { open: false, opensAt: null, closesAt: null, nextOpenAt: null };
  }

  const instanceDate = containingInstanceDate(parts, nowMin, startMin, endMin);
  if (instanceDate && isDateInRange(formatCalendarDate(instanceDate), range)) {
    const closesAt = instanceCloseEpoch(instanceDate, startMin, endMin, timeZone);
    // Reopening starts with the next eligible instance after this one closes.
    const nextOpenAt = nextEligibleOpenEpoch(closesAt + 1, startMin, endMin, timeZone, range);
    return { open: true, opensAt: null, closesAt, nextOpenAt };
  }
  const nextOpenAt = nextEligibleOpenEpoch(nowMs, startMin, endMin, timeZone, range);
  return { open: false, opensAt: nextOpenAt, closesAt: null, nextOpenAt };
}

/** Convenience wrapper over a stored executor record. */
export function executorPhase(now: number | Date, executor: TimeWindowExecutor): WindowPhase | null {
  const bounds = windowBounds(executor);
  if (!bounds) return null;
  if (!executor.enabled) return { open: false, opensAt: null, closesAt: null, nextOpenAt: null };
  return windowPhase(now, bounds.startMin, bounds.endMin, executor.timezone, {
    dateStart: executor.dateStart,
    dateEnd: executor.dateEnd,
  });
}

/**
 * True when a task bound to `executor` may start (or keep running) at `now`:
 * the daily time window and the optional date range must both contain the
 * current window instance. `continue` keeps a started task running past the
 * window (and past the date range), so callers pass `alreadyRunning` to
 * bypass the gate for work that already started inside it.
 */
export function canDispatchNow(
  now: number | Date,
  executor: TimeWindowExecutor,
  options: { policy?: OverflowPolicy; alreadyRunning?: boolean } = {},
): boolean {
  if (!executor.enabled) return false;
  const bounds = windowBounds(executor);
  if (!bounds) return false;
  if (options.alreadyRunning && options.policy === 'continue') return true;
  return executorPhase(now, executor)?.open ?? false;
}

/**
 * Human-readable schedule such as `每日 18:00-09:00 · Asia/Shanghai`, or with
 * a date range `2026-12-01 至 2026-12-05 每日 18:00-09:00（跨午夜） · Asia/Shanghai`.
 */
export function describeWindow(
  executor: Pick<TimeWindowExecutor, 'startTime' | 'endTime' | 'timezone' | 'dateStart' | 'dateEnd'>,
  language: 'zh' | 'en' = 'zh',
): string {
  const bounds = windowBounds(executor);
  if (!bounds) return executor.timezone;
  const { startMin, endMin } = bounds;
  const range = normalizedRange(executor);
  const { dateStart, dateEnd } = range;
  const dateText =
    language === 'zh'
      ? dateStart && dateEnd
        ? `${dateStart} 至 ${dateEnd}`
        : dateStart
          ? `自 ${dateStart} 起`
          : dateEnd
            ? `截至 ${dateEnd}`
            : ''
      : dateStart && dateEnd
        ? `${dateStart} to ${dateEnd}`
        : dateStart
          ? `from ${dateStart}`
          : dateEnd
            ? `until ${dateEnd}`
            : '';
  const allDay = isAllDayWindow(startMin, endMin);
  const span = allDay
    ? ''
    : ` ${formatTimeOfDay(startMin)}-${formatTimeOfDay(endMin)}${isOvernightWindow(startMin, endMin) ? (language === 'zh' ? '（跨午夜）' : ' (overnight)') : ''}`;
  let core: string;
  if (language === 'zh') {
    core = allDay ? (dateText ? `${dateText} 全天` : '全天') : dateText ? `${dateText} 每日${span}` : `每日${span}`;
  } else {
    core = allDay
      ? dateText
        ? `${dateText}, all day`
        : 'All day'
      : dateText
        ? `${dateText}, daily${span}`
        : `Daily${span}`;
  }
  return `${core} · ${executor.timezone}`;
}

