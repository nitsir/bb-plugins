// DeepSeek's direct API (provider `deepseek`) prices model calls by time:
// off-peak rates are half of peak rates. Peak hours are 01:00-04:00 and
// 06:00-10:00 UTC, Monday through Friday, excluding Chinese public holidays.
// All other hours are off-peak, including weekends and Chinese public
// holidays in full.
//
// Pi's model catalog carries the peak rates, so its calculated cost for a
// direct DeepSeek call is the peak price. The scanner applies this multiplier
// to Pi-calculated DeepSeek costs; provider-reported costs are already final.

export const DEEPSEEK_PROVIDER_ID = "deepseek";

/** Off-peak rates are exactly half of the peak rates. */
export const DEEPSEEK_OFF_PEAK_MULTIPLIER = 0.5;

// Official days off (including weekends adjacent to holiday blocks) from the
// State Council schedules for 2024-2027. Weekends are already off-peak, and
// make-up working weekends stay off-peak too ("including weekends"). Update
// this table when the following year's schedule is published.
const CHINESE_PUBLIC_HOLIDAYS: ReadonlySet<string> = new Set(`
  2024-01-01
  2024-02-10 2024-02-11 2024-02-12 2024-02-13 2024-02-14 2024-02-15 2024-02-16 2024-02-17
  2024-04-04 2024-04-05 2024-04-06
  2024-05-01 2024-05-02 2024-05-03 2024-05-04 2024-05-05
  2024-06-10
  2024-09-15 2024-09-16 2024-09-17
  2024-10-01 2024-10-02 2024-10-03 2024-10-04 2024-10-05 2024-10-06 2024-10-07
  2025-01-01
  2025-01-28 2025-01-29 2025-01-30 2025-01-31 2025-02-01 2025-02-02 2025-02-03 2025-02-04
  2025-04-04 2025-04-05 2025-04-06
  2025-05-01 2025-05-02 2025-05-03 2025-05-04 2025-05-05
  2025-05-31 2025-06-01 2025-06-02
  2025-10-01 2025-10-02 2025-10-03 2025-10-04 2025-10-05 2025-10-06 2025-10-07 2025-10-08
  2026-01-01 2026-01-02 2026-01-03
  2026-02-15 2026-02-16 2026-02-17 2026-02-18 2026-02-19 2026-02-20 2026-02-21 2026-02-22 2026-02-23
  2026-04-04 2026-04-05 2026-04-06
  2026-05-01 2026-05-02 2026-05-03 2026-05-04 2026-05-05
  2026-06-19 2026-06-20 2026-06-21
  2026-09-25 2026-09-26 2026-09-27
  2026-10-01 2026-10-02 2026-10-03 2026-10-04 2026-10-05 2026-10-06 2026-10-07
  2027-01-01 2027-01-02 2027-01-03
  2027-02-05 2027-02-06 2027-02-07 2027-02-08 2027-02-09 2027-02-10 2027-02-11 2027-02-12 2027-02-13
  2027-04-03 2027-04-04 2027-04-05
  2027-05-01 2027-05-02 2027-05-03 2027-05-04 2027-05-05
  2027-06-09
  2027-09-15
  2027-10-01 2027-10-02 2027-10-03 2027-10-04 2027-10-05 2027-10-06 2027-10-07
`
  .trim()
  .split(/\s+/));

function secondsSinceMidnightUtc(hours: number, minutes: number, seconds: number): number {
  return (hours * 60 + minutes) * 60 + seconds;
}

/** True when a call made at `timestampMs` bills at DeepSeek's off-peak rate. */
export function isDeepSeekOffPeak(timestampMs: number): boolean {
  if (!Number.isFinite(timestampMs)) return false;
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return false;

  const weekday = date.getUTCDay();
  if (weekday === 0 || weekday === 6) return true;

  const day = date.toISOString().slice(0, 10);
  if (CHINESE_PUBLIC_HOLIDAYS.has(day)) return true;

  const seconds = secondsSinceMidnightUtc(
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
  );
  const inPeak =
    (seconds >= 1 * 3600 && seconds < 4 * 3600) ||
    (seconds >= 6 * 3600 && seconds < 10 * 3600);
  return !inPeak;
}

/**
 * Price multiplier for a Pi-calculated direct DeepSeek call. Unknown or
 * invalid timestamps keep the peak rate (the conservative choice).
 */
export function deepSeekPriceMultiplier(timestampMs: number | null): number {
  if (timestampMs === null) return 1;
  return isDeepSeekOffPeak(timestampMs) ? DEEPSEEK_OFF_PEAK_MULTIPLIER : 1;
}
