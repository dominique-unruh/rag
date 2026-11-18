/**
 * Formatting for progress status lines (see Logger.status).
 */

/** 31179 → "31,179". */
export function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

/** A rough human duration: "40 s", "12 min", "3 h 10 min", "2 d 4 h". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/**
 * Estimated time until `total` items are done, from the average rate so far;
 * undefined while there is too little data for a meaningful estimate.
 */
export function remainingMs(done: number, total: number, elapsedMs: number): number | undefined {
  if (done < 5 || elapsedMs < 10_000) return undefined;
  return ((total - done) * elapsedMs) / done;
}
