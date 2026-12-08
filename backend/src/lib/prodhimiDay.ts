/**
 * The production ("prodhimi") day flips at 16:00 Albania time (Europe/Tirane,
 * DST-aware). From 16:00 onward, "today" points at the NEXT calendar day's entry
 * (the day being produced for); before 16:00 it stays on the current calendar day.
 * Returns the UTC-midnight label of that business day, matching how DailyStock
 * dates are stored. Keep in sync with the frontend prodhimi helpers in date.ts.
 */
export function prodhimiToday(now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Tirane',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);

  const date = new Date(Date.UTC(get('year'), get('month') - 1, get('day')));
  if (get('hour') >= 16) {
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return date;
}

/** YYYY-MM-DD of a UTC-midnight DailyStock date. */
export function stockDateISO(d: Date): string {
  return d.toISOString().slice(0, 10);
}
