/**
 * When a workflow's `schedule` comes round: the five fields of a cron line (minute, hour, day of the month, month, day
 * of the week), in UTC, as GitHub reads them, with lists, ranges and steps. The simulation's loop asks for the next
 * time after now and emits the `schedule` event at it, as GitHub does on the minute (GitHub is often late; the
 * simulation never is).
 */

const MINUTE = 60_000;
const DAY = 86_400_000;

interface Fields {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** Day of the month and day of the week are both restricted: either matching is a match, as cron has it. */
  either: boolean;
}

const NAMES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

function field(text: string, low: number, high: number, what: string): Set<number> {
  const values = new Set<number>();
  const number = (s: string) => {
    const n = NAMES[s.toLowerCase()] ?? Number(s);
    if (!Number.isInteger(n)) throw new Error(`cron: ${JSON.stringify(s)} is no ${what}`);
    return n;
  };
  for (const part of text.split(',')) {
    const [range = '', stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`cron: ${JSON.stringify(part)} has no step a cron reads`);
    let from: number;
    let to: number;
    if (range === '*') [from, to] = [low, high];
    else if (range.includes('-')) {
      const [a = '', b = ''] = range.split('-');
      [from, to] = [number(a), number(b)];
    } else {
      from = number(range);
      to = stepText === undefined ? from : high;
    }
    if (from < low || to > high || from > to) throw new Error(`cron: ${JSON.stringify(part)} is outside its ${what}`);
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values;
}

function parse(expression: string): Fields {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron: ${JSON.stringify(expression)} has not five fields`);
  const [minute = '', hour = '', day = '', month = '', weekday = ''] = parts;
  const weekdays = field(weekday, 0, 7, 'day of the week');
  // Sunday is 0 or 7.
  if (weekdays.has(7)) weekdays.add(0);
  return {
    minutes: field(minute, 0, 59, 'minute'),
    hours: field(hour, 0, 23, 'hour'),
    days: field(day, 1, 31, 'day of the month'),
    months: field(month, 1, 12, 'month'),
    weekdays,
    either: day !== '*' && weekday !== '*',
  };
}

function dayMatches(f: Fields, at: Date, dayStar: boolean, weekdayStar: boolean): boolean {
  if (!f.months.has(at.getUTCMonth() + 1)) return false;
  const byDay = f.days.has(at.getUTCDate());
  const byWeekday = f.weekdays.has(at.getUTCDay());
  if (f.either) return byDay || byWeekday;
  return (dayStar || byDay) && (weekdayStar || byWeekday);
}

/** The first time after `after` (strictly) that the cron line names, in milliseconds since the epoch. */
export function nextCron(expression: string, after: number): number {
  const f = parse(expression);
  const [, , dayText, , weekdayText] = expression.trim().split(/\s+/);
  const dayStar = dayText === '*';
  const weekdayStar = weekdayText === '*';
  let at = Math.floor(after / MINUTE) * MINUTE + MINUTE;
  // Four years and a day covers every line that names a date at all (29 February).
  const until = at + 4 * 366 * DAY;
  while (at < until) {
    const date = new Date(at);
    if (!dayMatches(f, date, dayStar, weekdayStar)) {
      at = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
      continue;
    }
    if (!f.hours.has(date.getUTCHours())) {
      at = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours() + 1);
      continue;
    }
    if (f.minutes.has(date.getUTCMinutes())) return at;
    at += MINUTE;
  }
  throw new Error(`cron: ${JSON.stringify(expression)} names no time in four years`);
}
