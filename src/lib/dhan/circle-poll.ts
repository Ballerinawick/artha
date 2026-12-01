/** Polling helpers for the circle chart page. Pure, so they are tested. */

/** A short, human message for a failed request. Never the raw body: behind nginx a dead or
 *  restarting app answers with a whole "502 Bad Gateway" HTML page, which used to be shown as is. */
export function shortError(err: unknown): string {
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const code = /\b(50[0-9]|429|40[0-9])\b/.exec(text)?.[1];
  if (code === "502" || code === "503" || code === "504") return `Server not reachable (${code}), it may be restarting. Retrying…`;
  if (code) return `Couldn't refresh (HTTP ${code}). Retrying…`;
  if (/failed to fetch|network|load failed|aborted/i.test(text)) return "No connection. Retrying…";
  const plain = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (!plain || plain.length > 120 || /<|html/i.test(text)) return "Couldn't refresh. Retrying…";
  return `Couldn't refresh: ${plain}. Retrying…`;
}

/** Wait before the next poll: 5 s normally, backing off to 15 s while requests keep failing. */
export function nextDelay(failures: number, base = 5000, max = 15_000): number {
  if (failures <= 0) return base;
  return Math.min(max, base * 2 ** Math.min(failures, 4));
}

/**
 * Runs one request at a time. A tick that arrives while a request is in flight is skipped, so slow
 * answers never stack up behind each other (no overlapping polls).
 */
export class SingleFlight {
  private busy = false;

  get inFlight(): boolean {
    return this.busy;
  }

  async run<T>(work: () => Promise<T>): Promise<{ ran: false } | { ran: true; value: T }> {
    if (this.busy) return { ran: false };
    this.busy = true;
    try {
      return { ran: true, value: await work() };
    } finally {
      this.busy = false;
    }
  }
}
