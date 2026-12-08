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
    hour: read('hour'),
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
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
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

/**
 * Next instant at or after `now` at which the window is open.
 *
 * Already inside: returns `now`. All-day: returns `now`. Otherwise the next
 * occurrence of `startMin` in the executor's zone (today or tomorrow).
 */
export function getNextWindowStart(
  now: number | Date,
  startMin: number,
  endMin: number,
  timeZone: string,
): number {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const nowMin = minutesOfDay(nowMs, timeZone);
  if (isWithinWindow(nowMin, startMin, endMin)) return nowMs;

  const today = zonedParts(nowMs, timeZone);
  let dayOffset = 0;
  if (startMin < endMin) {
    // Same-day window: closed either before the start (today) or after the end (tomorrow).
    dayOffset = nowMin < startMin ? 0 : 1;
  } else {
    // Overnight window: closed inside `[endMin, startMin)`.
    dayOffset = nowMin >= startMin ? 1 : 0;
  }
  return candidateStart(today, dayOffset, startMin, timeZone);
}

function candidateStart(
  today: ZonedParts,
  dayOffset: number,
  startMin: number,
  timeZone: string,
): number {
  const date = addDays(today, dayOffset);
  return zonedToEpoch(
    { ...date, hour: Math.floor(startMin / 60), minute: startMin % 60, second: 0 },
    timeZone,
  );
}

/**
 * Instant at which the window that is open at `now` closes.
 * Returns null when the window is open all day or closed at `now`.
 */
export function getWindowEnd(
  now: number | Date,
  startMin: number,
  endMin: number,
  timeZone: string,
): number | null {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const nowMin = minutesOfDay(nowMs, timeZone);
  if (!isWithinWindow(nowMin, startMin, endMin)) return null;
  if (isAllDayWindow(startMin, endMin)) return null;

  // Same-day windows close today. An overnight window closes today while the
  // clock is still before midnight (nowMin >= startMin) and tomorrow otherwise.
  let dayOffset = 0;
  if (isOvernightWindow(startMin, endMin) && nowMin >= startMin) dayOffset = 1;
  const today = zonedParts(nowMs, timeZone);
  return zonedToEpoch(
    {
      ...addDays(today, dayOffset),
      hour: Math.floor(endMin / 60),
      minute: endMin % 60,
      second: 0,
    },
    timeZone,
  );
}

/** Full phase description of `now` against one window. */
export function windowPhase(
  now: number | Date,
  startMin: number,
  endMin: number,
  timeZone: string,
): WindowPhase {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const open = isWithinWindow(minutesOfDay(nowMs, timeZone), startMin, endMin);
  if (!open) {
    const opensAt = getNextWindowStart(nowMs, startMin, endMin, timeZone);
    return { open: false, opensAt, closesAt: null, nextOpenAt: opensAt };
  }
  if (isAllDayWindow(startMin, endMin)) {
    return { open: true, opensAt: null, closesAt: null, nextOpenAt: null };
  }
  const closesAt = getWindowEnd(nowMs, startMin, endMin, timeZone);
  // Reopening starts one instant after this window closes.
  const nextOpenAt =
    closesAt === null ? null : getNextWindowStart(closesAt + 1, startMin, endMin, timeZone);
  return { open: true, opensAt: null, closesAt, nextOpenAt };
}

/** Convenience wrapper over a stored executor record. */
export function executorPhase(now: number | Date, executor: TimeWindowExecutor): WindowPhase | null {
  const bounds = windowBounds(executor);
  if (!bounds) return null;
  if (!executor.enabled) return { open: false, opensAt: null, closesAt: null, nextOpenAt: null };
  return windowPhase(now, bounds.startMin, bounds.endMin, executor.timezone);
}

/**
 * True when a task bound to `executor` may start (or keep running) at `now`.
 * `continue` keeps a started task running past the window, so callers pass
 * `alreadyRunning` to bypass the gate.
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
  const nowMs = typeof now === 'number' ? now : now.getTime();
  return isWithinWindow(minutesOfDay(nowMs, executor.timezone), bounds.startMin, bounds.endMin);
}

/** Human-readable schedule such as `每日 18:00-09:00 · Asia/Shanghai`. */
export function describeWindow(executor: Pick<TimeWindowExecutor, 'startTime' | 'endTime' | 'timezone'>, language: 'zh' | 'en' = 'zh'): string {
  const bounds = windowBounds(executor);
  if (!bounds) return executor.timezone;
  const { startMin, endMin } = bounds;
  const prefix = isAllDayWindow(startMin, endMin) ? (language === 'zh' ? '全天' : 'All day') : language === 'zh' ? '每日' : 'Daily';
  const span = isAllDayWindow(startMin, endMin)
    ? ''
    : ` ${formatTimeOfDay(startMin)}-${formatTimeOfDay(endMin)}${isOvernightWindow(startMin, endMin) ? (language === 'zh' ? '（跨午夜）' : ' (overnight)') : ''}`;
  return `${prefix}${span} · ${executor.timezone}`;
}

/** Milliseconds until `target`, never negative. */
export function millisecondsUntil(now: number, target: number | null): number | null {
  if (target === null) return null;
  return Math.max(0, target - now);
}

/** Compact duration such as `1天 03:08` or `42:00`, used by the UI. */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const clock = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  return days > 0 ? `${days}d ${clock}` : clock;
}