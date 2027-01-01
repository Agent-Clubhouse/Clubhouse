/** Calendar days as this computer's clock shows them. Calendar arithmetic, so a DST day keeps its own length. */

/** Local midnight that begins the day `at` falls on, or the day `daysBack` before it. */
export function localDayStart(at: number, daysBack = 0): number {
  const day = new Date(at);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - daysBack).getTime();
}

/** The local day `at` falls on, as `YYYY-MM-DD`. */
export function localDayString(at: number): string {
  const day = new Date(at);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
}
