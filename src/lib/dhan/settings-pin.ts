/** PIN check for /settings changes (server side only). Pure apart from node:crypto, so it is tested. */
import { createHash, timingSafeEqual } from "node:crypto";

/** ARTHA_SETTINGS_PIN must be set and at least 4 characters; otherwise every change is refused. */
export function pinConfigured(env: NodeJS.Dict<string> = process.env): boolean {
  return (env.ARTHA_SETTINGS_PIN?.trim().length ?? 0) >= 4;
}

/** Constant-time compare of the hashes (lengths never leak). False when no PIN is configured. */
export function pinMatches(given: unknown, env: NodeJS.Dict<string> = process.env): boolean {
  if (!pinConfigured(env)) return false;
  if (typeof given !== "string" || !given.length || given.length > 64) return false;
  const want = createHash("sha256").update(env.ARTHA_SETTINGS_PIN!.trim()).digest();
  const got = createHash("sha256").update(given.trim()).digest();
  return timingSafeEqual(want, got);
}

/** Wrong PINs: at most `max` per `windowMs`, then every attempt is refused until the window passes. */
export class PinLimiter {
  private fails: number[] = [];
  private readonly max: number;
  private readonly windowMs: number;
  constructor(max = 5, windowMs = 5 * 60_000) {
    this.max = max;
    this.windowMs = windowMs;
  }
  blocked(now: number): boolean {
    this.fails = this.fails.filter((t) => now - t < this.windowMs);
    return this.fails.length >= this.max;
  }
  fail(now: number): void {
    this.fails.push(now);
  }
}
