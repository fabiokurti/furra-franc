const DAYS = ['E Diel', 'E Hënë', 'E Martë', 'E Mërkurë', 'E Enjte', 'E Premte', 'E Shtunë'];

function toLocalDate(date: Date | string): Date {
  if (typeof date === 'string') {
    // Date-only strings like "2026-05-12" are UTC midnight — shift to local
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const [y, m, d] = date.split('-').map(Number);
      return new Date(y, m - 1, d);
    }
    return new Date(date);
  }
  return date;
}

function pad(n: number) {
  return String(n).padStart(2, '0');
}

export function formatDateAL(date: Date | string, showWeekday = false): string {
  const d = toLocalDate(date);
  const formatted = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
  return showWeekday ? `${DAYS[d.getDay()]}, ${formatted}` : formatted;
}

export function formatDateTimeAL(date: Date | string): string {
  const d = toLocalDate(date);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatTimeAL(date: Date | string): string {
  const d = toLocalDate(date);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function todayLocalISO(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The prodhimi (daily production) day flips at 16:00 Albania time. From 16:00
 * onward it points at the next calendar day (the day being produced for); before
 * 16:00 it stays on the current day. Mirror of todayDate() in the backend
 * dailyStock.controller.ts — keep the two in sync.
 */
function prodhimiDay(now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Tirane',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);

  const d = new Date(get('year'), get('month') - 1, get('day'));
  if (get('hour') >= 16) {
    d.setDate(d.getDate() + 1);
  }
  return d;
}

/** ISO date (YYYY-MM-DD) of the current prodhimi day. */
export function prodhimiTodayISO(): string {
  const d = prodhimiDay();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** ISO date (YYYY-MM-DD) of the prodhimi day after the current one. */
export function prodhimiTomorrowISO(): string {
  const d = prodhimiDay();
  d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
