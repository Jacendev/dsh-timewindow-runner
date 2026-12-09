/**
 * Time-window engine tests: interval boundaries, overnight intervals, exact
 * next-start timestamps, DST-safe zone math, and input validation.
 *
 * Run with `node --test tests/` (Node >= 22.18 strips the type annotations).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  addDays,
  calendarDateKey,
  canDispatchNow,
  compareCalendarDates,
  describeWindow,
  executorPhase,
  formatCalendarDate,
  formatTimeOfDay,
  getNextWindowStart,
  getWindowEnd,
  isAllDayWindow,
  isDateInRange,
  isOvernightWindow,
  isValidCalendarDate,
  isValidTimeOfDay,
  isValidTimezone,
  isWithinWindow,
  minutesOfDay,
  parseCalendarDate,
  parseTimeOfDay,
  windowBounds,
  windowPhase,
  zonedParts,
  zonedToEpoch,
} from '../src/shared/timewindow.ts';
import type { TimeWindowExecutor } from '../src/shared/types.ts';

const SHANGHAI = 'Asia/Shanghai';

/** Epoch ms for a Shanghai wall-clock time. */
function shanghai(wall: string): number {
  return Date.parse(`${wall}+08:00`);
}

function executor(overrides: Partial<TimeWindowExecutor> = {}): TimeWindowExecutor {
  return {
    id: 'night',
    name: '夜间错峰档',
    startTime: '18:00',
    endTime: '09:00',
    timezone: SHANGHAI,
    defaultOverflowPolicy: 'pause',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

describe('parseTimeOfDay / formatTimeOfDay', () => {
  it('parses 24-hour HH:mm into minutes', () => {
    assert.equal(parseTimeOfDay('00:00'), 0);
    assert.equal(parseTimeOfDay('09:00'), 540);
    assert.equal(parseTimeOfDay('12:00'), 720);
    assert.equal(parseTimeOfDay('18:30'), 1110);
    assert.equal(parseTimeOfDay('23:59'), 1439);
  });

  it('rejects malformed or out-of-range values', () => {
    for (const bad of ['24:00', '9:5', '09:60', 'noon', '', '  ', '-1:00', '12:0a', '1230']) {
      assert.equal(parseTimeOfDay(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
      assert.equal(isValidTimeOfDay(bad), false, `expected ${JSON.stringify(bad)} to be invalid`);
    }
  });

  it('round-trips every minute of the day', () => {
    for (let minute = 0; minute < 1440; minute += 1) {
      assert.equal(parseTimeOfDay(formatTimeOfDay(minute)), minute);
    }
    assert.equal(formatTimeOfDay(0), '00:00');
    assert.equal(formatTimeOfDay(1439), '23:59');
    assert.equal(formatTimeOfDay(1440), '00:00');
    assert.equal(formatTimeOfDay(-60), '23:00');
  });
});

describe('isWithinWindow: same-day interval 12:00-14:00', () => {
  const start = 12 * 60;
  const end = 14 * 60;

  it('is left-closed, right-open', () => {
    assert.equal(isWithinWindow(11 * 60 + 59, start, end), false, '11:59');
    assert.equal(isWithinWindow(12 * 60, start, end), true, '12:00');
    assert.equal(isWithinWindow(13 * 60 + 59, start, end), true, '13:59');
    assert.equal(isWithinWindow(14 * 60, start, end), false, '14:00');
    assert.equal(isWithinWindow(14 * 60 + 1, start, end), false, '14:01');
    assert.equal(isWithinWindow(0, start, end), false, '00:00');
  });
});

describe('isWithinWindow: overnight interval 18:00-09:00', () => {
  const start = 18 * 60;
  const end = 9 * 60;

  it('wraps midnight and is left-closed, right-open', () => {
    assert.equal(isWithinWindow(17 * 60 + 59, start, end), false, '17:59');
    assert.equal(isWithinWindow(18 * 60, start, end), true, '18:00');
    assert.equal(isWithinWindow(23 * 60 + 59, start, end), true, '23:59');
    assert.equal(isWithinWindow(0, start, end), true, '00:00');
    assert.equal(isWithinWindow(8 * 60 + 59, start, end), true, '08:59');
    assert.equal(isWithinWindow(9 * 60, start, end), false, '09:00');
    assert.equal(isWithinWindow(9 * 60 + 1, start, end), false, '09:01');
    assert.equal(isWithinWindow(12 * 60, start, end), false, '12:00');
  });

  it('classifies interval shape', () => {
    assert.equal(isOvernightWindow(start, end), true);
    assert.equal(isOvernightWindow(12 * 60, 14 * 60), false);
    assert.equal(isAllDayWindow(60, 60), true);
    assert.equal(isAllDayWindow(60, 61), false);
  });

  it('equal bounds mean the window is always open', () => {
    for (const minute of [0, 61, 720, 1439]) {
      assert.equal(isWithinWindow(minute, 60, 60), true);
    }
  });
});

describe('getNextWindowStart: same-day 12:00-14:00', () => {
  const start = 12 * 60;
  const end = 14 * 60;

  it('returns today at 12:00 when closed before the window', () => {
    const now = shanghai('2026-12-08T11:59:30');
    assert.equal(getNextWindowStart(now, start, end, SHANGHAI), shanghai('2026-12-08T12:00:00'));
  });

  it('returns now when inside the window', () => {
    const now = shanghai('2026-12-08T12:00:00');
    assert.equal(getNextWindowStart(now, start, end, SHANGHAI), now);
    const later = shanghai('2026-12-08T13:59:59');
    assert.equal(getNextWindowStart(later, start, end, SHANGHAI), later);
  });

  it('returns tomorrow at 12:00 when closed after the window', () => {
    const atEnd = shanghai('2026-12-08T14:00:00');
    assert.equal(getNextWindowStart(atEnd, start, end, SHANGHAI), shanghai('2026-12-09T12:00:00'));
    const late = shanghai('2026-12-08T23:30:00');
    assert.equal(getNextWindowStart(late, start, end, SHANGHAI), shanghai('2026-12-09T12:00:00'));
  });

  it('crosses a month boundary', () => {
    const now = shanghai('2026-12-31T15:00:00');
    assert.equal(getNextWindowStart(now, start, end, SHANGHAI), shanghai('2027-01-01T12:00:00'));
  });
});

describe('getNextWindowStart: overnight 18:00-09:00', () => {
  const start = 18 * 60;
  const end = 9 * 60;

  it('returns today at 18:00 during the closed daytime gap', () => {
    for (const wall of ['2026-12-08T09:00:00', '2026-12-08T12:00:00', '2026-12-08T17:59:00']) {
      const now = shanghai(wall);
      assert.equal(
        getNextWindowStart(now, start, end, SHANGHAI),
        shanghai('2026-12-08T18:00:00'),
        wall,
      );
    }
  });

  it('returns now while open before midnight and after midnight', () => {
    for (const wall of ['2026-12-08T18:00:00', '2026-12-08T23:59:00', '2026-12-09T00:00:00', '2026-12-09T08:59:59']) {
      const now = shanghai(wall);
      assert.equal(getNextWindowStart(now, start, end, SHANGHAI), now, wall);
    }
  });

  it('returns the same evening when the window closed in the morning', () => {
    const now = shanghai('2026-12-09T09:00:00');
    assert.equal(getNextWindowStart(now, start, end, SHANGHAI), shanghai('2026-12-09T18:00:00'));
  });

  it('returns now for an all-day window', () => {
    const now = shanghai('2026-12-08T03:15:00');
    assert.equal(getNextWindowStart(now, 600, 600, SHANGHAI), now);
  });
});

describe('getWindowEnd', () => {
  it('closes same-day windows on the same day', () => {
    const now = shanghai('2026-12-08T12:30:00');
    assert.equal(getWindowEnd(now, 720, 840, SHANGHAI), shanghai('2026-12-08T14:00:00'));
  });

  it('closes an overnight window after midnight on the next day', () => {
    const beforeMidnight = shanghai('2026-12-08T23:00:00');
    assert.equal(getWindowEnd(beforeMidnight, 1080, 540, SHANGHAI), shanghai('2026-12-09T09:00:00'));
  });

  it('closes an overnight window later the same morning', () => {
    const afterMidnight = shanghai('2026-12-09T02:00:00');
    assert.equal(getWindowEnd(afterMidnight, 1080, 540, SHANGHAI), shanghai('2026-12-09T09:00:00'));
  });

  it('returns null outside the window and for all-day windows', () => {
    assert.equal(getWindowEnd(shanghai('2026-12-08T11:00:00'), 720, 840, SHANGHAI), null);
    assert.equal(getWindowEnd(shanghai('2026-12-08T12:00:00'), 600, 600, SHANGHAI), null);
  });
});

describe('windowPhase / executorPhase', () => {
  it('describes a closed window with its next opening', () => {
    const phase = windowPhase(shanghai('2026-12-08T10:00:00'), 1080, 540, SHANGHAI);
    assert.equal(phase.open, false);
    assert.equal(phase.nextOpenAt, shanghai('2026-12-08T18:00:00'));
    assert.equal(phase.closesAt, null);
  });

  it('describes an open window with its closing time and next reopening', () => {
    const phase = windowPhase(shanghai('2026-12-08T20:00:00'), 1080, 540, SHANGHAI);
    assert.equal(phase.open, true);
    assert.equal(phase.closesAt, shanghai('2026-12-09T09:00:00'));
    assert.equal(phase.nextOpenAt, shanghai('2026-12-09T18:00:00'));
  });

  it('marks disabled executors as never dispatching', () => {
    const disabled = executorPhase(Date.now(), executor({ enabled: false }));
    assert.equal(disabled?.open, false);
    assert.equal(disabled?.nextOpenAt, null);
  });

  it('returns null phase for malformed executor times', () => {
    assert.equal(executorPhase(Date.now(), executor({ startTime: '25:00' })), null);
  });
});

describe('timezone handling', () => {
  it('extracts local minutes in the target zone', () => {
    const now = Date.parse('2026-12-08T00:30:00Z');
    assert.equal(minutesOfDay(now, 'UTC'), 30);
    assert.equal(minutesOfDay(now, SHANGHAI), 8 * 60 + 30);
    assert.equal(minutesOfDay(now, 'America/New_York'), 19 * 60 + 30);
  });

  it('resolves wall-clock time across a DST change', () => {
    // America/New_York: EDT (-04:00) in March, EST (-05:00) in December.
    assert.equal(
      zonedToEpoch({ year: 2026, month: 3, day: 9, hour: 18, minute: 0 }, 'America/New_York'),
      Date.parse('2026-03-09T18:00:00-04:00'),
    );
    assert.equal(
      zonedToEpoch({ year: 2026, month: 12, day: 9, hour: 18, minute: 0 }, 'America/New_York'),
      Date.parse('2026-12-09T18:00:00-05:00'),
    );
  });

  it('keeps the local opening time across a DST change', () => {
    const start = 18 * 60;
    const end = 9 * 60;
    // 2026-03-08 is the US spring-forward day.
    const afterJump = Date.parse('2026-03-08T12:00:00-04:00');
    assert.equal(
      getNextWindowStart(afterJump, start, end, 'America/New_York'),
      Date.parse('2026-03-08T18:00:00-04:00'),
    );
  });

  it('validates IANA zone names', () => {
    assert.equal(isValidTimezone('Asia/Shanghai'), true);
    assert.equal(isValidTimezone('UTC'), true);
    assert.equal(isValidTimezone('Mars/Olympus'), false);
    assert.equal(isValidTimezone(''), false);
  });

  it('reads identical wall-clock parts for the same zone', () => {
    const parts = zonedParts(shanghai('2026-12-08T23:59:00'), SHANGHAI);
    assert.deepEqual(parts, { year: 2026, month: 12, day: 8, hour: 23, minute: 59, second: 0 });
  });

  it('normalizes calendar day arithmetic across month ends', () => {
    const parts = zonedParts(shanghai('2026-12-31T10:00:00'), SHANGHAI);
    assert.deepEqual(addDays(parts, 1), { year: 2027, month: 1, day: 1 });
    assert.deepEqual(addDays(parts, -31), { year: 2026, month: 11, day: 30 });
  });
});

describe('executor helpers', () => {
  it('parses executor bounds and labels', () => {
    assert.deepEqual(windowBounds(executor()), { startMin: 1080, endMin: 540 });
    assert.equal(describeWindow(executor(), 'zh'), '每日 18:00-09:00（跨午夜） · Asia/Shanghai');
    assert.equal(describeWindow(executor({ startTime: '00:00', endTime: '00:00' }), 'en'), 'All day · Asia/Shanghai');
  });

  it('gates dispatch on the window and the overflow policy', () => {
    const night = executor();
    assert.equal(canDispatchNow(shanghai('2026-12-08T20:00:00'), night), true);
    assert.equal(canDispatchNow(shanghai('2026-12-08T12:00:00'), night), false);
    // `continue` lets an already running task keep going outside the window.
    assert.equal(
      canDispatchNow(shanghai('2026-12-08T12:00:00'), night, { policy: 'continue', alreadyRunning: true }),
      true,
    );
    assert.equal(canDispatchNow(shanghai('2026-12-08T12:00:00'), executor({ enabled: false })), false);
  });
});

describe('calendar dates', () => {
  it('parses strict YYYY-MM-DD and rejects nonexistent dates', () => {
    assert.deepEqual(parseCalendarDate('2026-12-01'), { year: 2026, month: 12, day: 1 });
    assert.equal(isValidCalendarDate('2028-02-29'), true, '2028 is a leap year');
    for (const bad of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-1-01', '2026-12-1', '12/01/2026', '', '20261201']) {
      assert.equal(parseCalendarDate(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
      assert.equal(isValidCalendarDate(bad), false, bad);
    }
    assert.equal(isValidCalendarDate(' 2026-12-01 '), true, 'surrounding whitespace is trimmed');
  });

  it('formats, compares, and ranges dates inclusively', () => {
    assert.equal(formatCalendarDate({ year: 2026, month: 1, day: 5 }), '2026-01-05');
    assert.ok(compareCalendarDates('2026-12-01', '2026-12-05') < 0);
    assert.equal(compareCalendarDates('2026-12-05', '2026-12-05'), 0);
    assert.ok(compareCalendarDates('2027-01-01', '2026-12-31') > 0);

    const range = { dateStart: '2026-12-01', dateEnd: '2026-12-05' };
    assert.equal(isDateInRange('2026-11-30', range), false);
    assert.equal(isDateInRange('2026-12-01', range), true, 'start is inclusive');
    assert.equal(isDateInRange('2026-12-03', range), true);
    assert.equal(isDateInRange('2026-12-05', range), true, 'end is inclusive');
    assert.equal(isDateInRange('2026-12-06', range), false);
    assert.equal(isDateInRange('2026-12-06', { dateStart: '2026-12-01' }), true, 'no end bound');
    assert.equal(isDateInRange('2026-11-30', { dateEnd: '2026-12-05' }), true, 'no start bound');
    assert.equal(isDateInRange('2026-12-03', { dateStart: '2026-12-05', dateEnd: '2026-12-01' }), false, 'inverted range is empty');
    assert.equal(isDateInRange('2026-12-03', undefined), true, 'no range contains every date');
  });

  it('takes the calendar date in the executor timezone', () => {
    const instant = Date.parse('2026-11-30T16:30:00Z'); // 2026-12-01 00:30 in Shanghai
    assert.equal(calendarDateKey(instant, SHANGHAI), '2026-12-01');
    assert.equal(calendarDateKey(instant, 'UTC'), '2026-11-30');
  });
});

describe('date range: same-day window 12:00-14:00 within 2026-12-01..2026-12-05', () => {
  const ranged = executor({
    startTime: '12:00',
    endTime: '14:00',
    dateStart: '2026-12-01',
    dateEnd: '2026-12-05',
  });

  it('stays closed before the range even inside the daily time', () => {
    const phase = executorPhase(shanghai('2026-11-30T13:00:00'), ranged)!;
    assert.equal(phase.open, false);
    assert.equal(phase.nextOpenAt, shanghai('2026-12-01T12:00:00'));
  });

  it('opens inside the range and reports the next daily opening', () => {
    const phase = executorPhase(shanghai('2026-12-03T13:00:00'), ranged)!;
    assert.equal(phase.open, true);
    assert.equal(phase.closesAt, shanghai('2026-12-03T14:00:00'));
    assert.equal(phase.nextOpenAt, shanghai('2026-12-04T12:00:00'));
  });

  it('never opens again after the last in-range window', () => {
    const last = executorPhase(shanghai('2026-12-05T13:00:00'), ranged)!;
    assert.equal(last.open, true);
    assert.equal(last.closesAt, shanghai('2026-12-05T14:00:00'));
    assert.equal(last.nextOpenAt, null, 'no instance starts after dateEnd');

    for (const wall of ['2026-12-05T14:00:00', '2026-12-06T13:00:00', '2027-01-03T13:00:00']) {
      const phase = executorPhase(shanghai(wall), ranged)!;
      assert.equal(phase.open, false, wall);
      assert.equal(phase.nextOpenAt, null, wall);
      assert.equal(phase.opensAt, null, wall);
    }
  });
});

describe('date range: overnight window 18:00-09:00 is anchored to its start date', () => {
  const ranged = executor({ dateStart: '2026-12-01', dateEnd: '2026-12-05' });

  it('does not count the morning of the instance that started before the range', () => {
    const phase = executorPhase(shanghai('2026-12-01T02:00:00'), ranged)!;
    assert.equal(phase.open, false, 'the running instance started on 2026-11-30');
    assert.equal(phase.nextOpenAt, shanghai('2026-12-01T18:00:00'));
  });

  it('runs the instance that starts on dateEnd to its normal morning end', () => {
    const evening = executorPhase(shanghai('2026-12-05T20:00:00'), ranged)!;
    assert.equal(evening.open, true);
    assert.equal(evening.closesAt, shanghai('2026-12-06T09:00:00'));
    assert.equal(evening.nextOpenAt, null);

    const morning = executorPhase(shanghai('2026-12-06T02:00:00'), ranged)!;
    assert.equal(morning.open, true, 'still the instance that started on 2026-12-05');
    assert.equal(morning.closesAt, shanghai('2026-12-06T09:00:00'));
  });

  it('is closed for good once that last instance ends', () => {
    for (const wall of ['2026-12-06T10:00:00', '2026-12-06T20:00:00']) {
      const phase = executorPhase(shanghai(wall), ranged)!;
      assert.equal(phase.open, false, wall);
      assert.equal(phase.nextOpenAt, null, wall);
    }
  });
});

describe('date range: all-day window and one-sided bounds', () => {
  it('bounds an all-day window to whole calendar days', () => {
    const ranged = executor({ startTime: '00:00', endTime: '00:00', dateStart: '2026-12-01', dateEnd: '2026-12-05' });
    const before = executorPhase(shanghai('2026-11-30T10:00:00'), ranged)!;
    assert.equal(before.open, false);
    assert.equal(before.nextOpenAt, shanghai('2026-12-01T00:00:00'));

    const inside = executorPhase(shanghai('2026-12-03T15:00:00'), ranged)!;
    assert.equal(inside.open, true);
    assert.equal(inside.closesAt, shanghai('2026-12-06T00:00:00'), 'closes at the midnight after dateEnd');
    assert.equal(inside.nextOpenAt, null);

    const after = executorPhase(shanghai('2026-12-06T00:00:00'), ranged)!;
    assert.equal(after.open, false);
    assert.equal(after.nextOpenAt, null);
  });

  it('supports a start-only bound (daily from that date on)', () => {
    const ranged = executor({ startTime: '12:00', endTime: '14:00', dateStart: '2026-12-03' });
    assert.equal(executorPhase(shanghai('2026-11-30T13:00:00'), ranged)!.nextOpenAt, shanghai('2026-12-03T12:00:00'));
    const later = executorPhase(shanghai('2026-12-20T13:00:00'), ranged)!;
    assert.equal(later.open, true);
    assert.equal(later.nextOpenAt, shanghai('2026-12-21T12:00:00'), 'unbounded future keeps repeating daily');
  });

  it('supports an end-only bound (daily until that date)', () => {
    const ranged = executor({ startTime: '12:00', endTime: '14:00', dateEnd: '2026-12-05' });
    assert.equal(executorPhase(shanghai('2026-01-15T13:00:00'), ranged)!.open, true, 'no lower bound');
    const last = executorPhase(shanghai('2026-12-05T13:00:00'), ranged)!;
    assert.equal(last.nextOpenAt, null);
    assert.equal(executorPhase(shanghai('2026-12-06T13:00:00'), ranged)!.open, false);
  });

  it('never opens for an inverted range', () => {
    const ranged = executor({ startTime: '12:00', endTime: '14:00', dateStart: '2026-12-05', dateEnd: '2026-12-01' });
    const phase = executorPhase(shanghai('2026-12-03T13:00:00'), ranged)!;
    assert.equal(phase.open, false);
    assert.equal(phase.nextOpenAt, null);
  });

  it('never opens for an inverted all-day range', () => {
    const ranged = executor({ startTime: '00:00', endTime: '00:00', dateStart: '2026-12-05', dateEnd: '2026-12-01' });
    const phase = executorPhase(shanghai('2026-12-03T10:00:00'), ranged)!;
    assert.equal(phase.open, false);
    assert.equal(phase.opensAt, null, 'must not promise an opening on dateStart that the range excludes');
    assert.equal(phase.nextOpenAt, null);
  });

  it('keeps the local opening across a DST jump at the range start', () => {
    // America/New_York springs forward on 2026-03-08 (02:00 EST -> 03:00 EDT).
    const ranged = executor({
      startTime: '18:00',
      endTime: '09:00',
      timezone: 'America/New_York',
      dateStart: '2026-03-08',
    });
    // 01:00 EST on Mar 8: the running instance started Mar 7, before the range.
    const morning = executorPhase(Date.parse('2026-03-08T06:00:00Z'), ranged)!;
    assert.equal(morning.open, false);
    assert.equal(morning.nextOpenAt, Date.parse('2026-03-08T18:00:00-04:00'), 'opens 18:00 local on the start date');
    // That evening the window is open and closes the next morning local time.
    const evening = executorPhase(Date.parse('2026-03-08T23:00:00-04:00'), ranged)!;
    assert.equal(evening.open, true);
    assert.equal(evening.closesAt, Date.parse('2026-03-09T09:00:00-04:00'));
  });
});

describe('date range: dispatch gate and overflow policy', () => {
  const ranged = executor({ startTime: '12:00', endTime: '14:00', dateStart: '2026-12-01', dateEnd: '2026-12-05' });

  it('gates fresh dispatch on the date range', () => {
    assert.equal(canDispatchNow(shanghai('2026-11-30T13:00:00'), ranged), false, 'before the range');
    assert.equal(canDispatchNow(shanghai('2026-12-03T13:00:00'), ranged), true, 'inside the range');
    assert.equal(canDispatchNow(shanghai('2026-12-06T13:00:00'), ranged), false, 'after the range');
  });

  it('lets a started continue task finish past the range end, but not a pause task', () => {
    const afterEnd = shanghai('2026-12-06T13:00:00');
    assert.equal(canDispatchNow(afterEnd, ranged, { policy: 'continue' }), false, 'fresh dispatch is still gated');
    assert.equal(canDispatchNow(afterEnd, ranged, { policy: 'continue', alreadyRunning: true }), true);
    assert.equal(canDispatchNow(afterEnd, ranged, { policy: 'pause', alreadyRunning: true }), false);
  });

  it('threads the range through getNextWindowStart / getWindowEnd', () => {
    const range = { dateStart: '2026-12-01', dateEnd: '2026-12-05' };
    assert.equal(getWindowEnd(shanghai('2026-12-05T20:00:00'), 1080, 540, SHANGHAI, range), shanghai('2026-12-06T09:00:00'));
    assert.equal(getNextWindowStart(shanghai('2026-12-06T10:00:00'), 1080, 540, SHANGHAI, range), null);
    assert.equal(getWindowEnd(shanghai('2026-11-30T13:00:00'), 720, 840, SHANGHAI, range), null);
    assert.equal(getNextWindowStart(shanghai('2026-11-30T13:00:00'), 720, 840, SHANGHAI, range), shanghai('2026-12-01T12:00:00'));
  });

  it('labels ranged schedules in both languages', () => {
    const ranged = executor({ dateStart: '2026-12-01', dateEnd: '2026-12-05' });
    assert.equal(describeWindow(ranged, 'zh'), '2026-12-01 至 2026-12-05 每日 18:00-09:00（跨午夜） · Asia/Shanghai');
    assert.equal(describeWindow(ranged, 'en'), '2026-12-01 to 2026-12-05, daily 18:00-09:00 (overnight) · Asia/Shanghai');
    assert.equal(
      describeWindow(executor({ dateStart: '2026-12-01' }), 'zh'),
      '自 2026-12-01 起 每日 18:00-09:00（跨午夜） · Asia/Shanghai',
    );
    assert.equal(
      describeWindow(executor({ startTime: '00:00', endTime: '00:00', dateEnd: '2026-12-05' }), 'en'),
      'until 2026-12-05, all day · Asia/Shanghai',
    );
    // Without a range the historical labels are unchanged.
    assert.equal(describeWindow(executor(), 'zh'), '每日 18:00-09:00（跨午夜） · Asia/Shanghai');
  });
});
