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
  canDispatchNow,
  describeWindow,
  executorPhase,
  formatTimeOfDay,
  getNextWindowStart,
  getWindowEnd,
  isAllDayWindow,
  isOvernightWindow,
  isValidTimeOfDay,
  isValidTimezone,
  isWithinWindow,
  minutesOfDay,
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