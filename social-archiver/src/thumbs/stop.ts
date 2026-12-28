/** First moment, after `now`, at which the local clock shows `HH:MM` (`stop_at`). */
export function nextStopTime(now: Date, hhmm: string): Date {
  const [h, m] = hhmm.split(':').map(Number);
  const at = new Date(now);
  at.setHours(h, m, 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

export const STOP_AT_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** `HH:MM` of the day of `now` (local time), or `undefined` when it is not in the future. */
export function todayStopTime(now: Date, hhmm: string): Date | undefined {
  const [h, m] = hhmm.split(':').map(Number);
  const at = new Date(now);
  at.setHours(h, m, 0, 0);
  return at.getTime() > now.getTime() ? at : undefined;
}
