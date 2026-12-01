/**
 * Shared constants & pure helpers for the late-expenses deductions system.
 * Safe to import from both server and client code.
 */

/** Expense days before this date are never penalized (system starts "from today"). */
export const PENALTY_START_DATE = "2026-12-01";

/** Cairo hour (24h) after which the previous day's expenses are considered late. */
export const PENALTY_DEADLINE_HOUR = 3;

/** Deduction cycle runs from the 6th of a month to the 5th of the next one. */
export const CYCLE_START_DAY = 6;

/**
 * Deduction amount for the Nth late in a cycle:
 * 1st → 0, 2nd → 50, 3rd → 100, every following late → 100.
 */
export function getPenaltyAmount(penaltyNumber: number): number {
  if (penaltyNumber <= 1) return 0;
  if (penaltyNumber === 2) return 50;
  return 100;
}

const cairoDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Africa/Cairo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const cairoHourFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "Africa/Cairo",
  hour: "2-digit",
  hourCycle: "h23",
});

/** Current calendar date (YYYY-MM-DD) and hour in Egypt. */
export function getCairoNow(now: Date = new Date()): { dateStr: string; hour: number } {
  return {
    dateStr: cairoDateFormatter.format(now),
    hour: parseInt(cairoHourFormatter.format(now), 10),
  };
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Adds (or subtracts) whole days to a YYYY-MM-DD string without timezone drift. */
export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Start date (the 6th) of the deduction cycle that contains `dateStr`. */
export function getCycleStart(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (d >= CYCLE_START_DAY) return `${y}-${pad(m)}-${pad(CYCLE_START_DAY)}`;
  const prev = new Date(Date.UTC(y, m - 2, 1));
  return `${prev.getUTCFullYear()}-${pad(prev.getUTCMonth() + 1)}-${pad(CYCLE_START_DAY)}`;
}

/** Last date (the 5th of the next month) of the cycle starting at `cycleStart`. */
export function getCycleEnd(cycleStart: string): string {
  const [y, m] = cycleStart.split("-").map(Number);
  const next = new Date(Date.UTC(y, m, 1));
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(CYCLE_START_DAY - 1)}`;
}

/** The cycle start of the cycle before `cycleStart`. */
export function getPreviousCycleStart(cycleStart: string): string {
  return getCycleStart(addDays(cycleStart, -1));
}

/** Current and previous cycle starts (the only two cycles shown on the deductions page). */
export function getAvailableCycles(now: Date = new Date()): string[] {
  const current = getCycleStart(getCairoNow(now).dateStr);
  return [current, getPreviousCycleStart(current)];
}
