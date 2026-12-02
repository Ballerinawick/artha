import { istClock } from "../market/hours.ts";

/** Lightsail desk clock, IST, Monday to Friday.
 *  Wake early enough to load the chain. Orders wait until 09:15, new entries (paper and real) until
 *  ARTHA_NO_ENTRY_BEFORE (default 09:30). From ARTHA_FLAT_AT (default 15:15) everything open is squared
 *  and no new buy goes out. 15:30 the feed stops. */
export const PREP_MINUTE = 9 * 60 + 8;
export const ARM_MINUTE = 9 * 60 + 14;
export const LIVE_MINUTE = 9 * 60 + 15;
/** Defaults; the desk reads its own values from the env (deskCut). */
export const FIRST_ENTRY_MINUTE = 9 * 60 + 30;
export const FLAT_MINUTE = 15 * 60 + 15;
export const DOWN_MINUTE = 15 * 60 + 30;

export type DeskPhase = "sleep" | "arm" | "live" | "flatten" | "shutdown";

/** firstEntry: no new entry before this minute. lastEntry: none from this minute. flat: square off from here. */
export type SessionCut = { firstEntry?: number; lastEntry: number; flat: number };

/** "HH:MM" -> minutes of the day, inside [lo, hi]; anything else -> fallback. */
function clockEnv(raw: string | undefined, fallback: number, lo: number, hi: number): number {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(raw ?? "");
  if (!m) return fallback;
  const value = Number(m[1]) * 60 + Number(m[2]);
  return Number(m[2]) < 60 && value >= lo && value <= hi ? value : fallback;
}

function readEnv(): NodeJS.Dict<string> {
  return typeof process !== "undefined" && process.env ? process.env : {};
}

/**
 * The desk's session cut, the same for paper and real orders:
 * - ARTHA_NO_ENTRY_BEFORE (default 09:30, allowed 09:15-12:00): no new entry before it.
 * - ARTHA_FLAT_AT (default 15:15, allowed 14:00-15:29): everything is squared from it; no entry from it.
 */
export function deskCut(env: NodeJS.Dict<string> = readEnv()): Required<SessionCut> {
  const firstEntry = clockEnv(env.ARTHA_NO_ENTRY_BEFORE, FIRST_ENTRY_MINUTE, LIVE_MINUTE, 12 * 60);
  const flat = clockEnv(env.ARTHA_FLAT_AT, FLAT_MINUTE, 14 * 60, DOWN_MINUTE - 1);
  return { firstEntry, lastEntry: flat, flat };
}

/** Defaults only (09:30 / 15:15). The desk itself uses deskCut(), which reads the env. */
export const SERVER_CUT: Required<SessionCut> = { firstEntry: FIRST_ENTRY_MINUTE, lastEntry: FLAT_MINUTE, flat: FLAT_MINUTE };

export function deskPhase(now = new Date(), cut: SessionCut = deskCut()): DeskPhase {
  const clock = istClock(now);
  if (clock.weekday === 0 || clock.weekday === 6) return "sleep";
  const minute = clock.minutes;
  if (minute < PREP_MINUTE || minute >= DOWN_MINUTE) return minute >= DOWN_MINUTE ? "shutdown" : "sleep";
  if (minute < LIVE_MINUTE) return "arm";
  if (minute < cut.flat) return "live";
  return "flatten";
}

/** Is a new entry allowed at `now` (weekday, inside [firstEntry, lastEntry))? */
export function entryWindowOpen(now = new Date(), cut: SessionCut = deskCut()): boolean {
  const clock = istClock(now);
  if (clock.weekday === 0 || clock.weekday === 6) return false;
  return clock.minutes >= (cut.firstEntry ?? LIVE_MINUTE) && clock.minutes < cut.lastEntry;
}

/** BUY: only while live and inside the entry window. SELL: while live or flattening (exits must go out). */
export function ordersAllowed(phase: DeskPhase, side: "BUY" | "SELL", now = new Date(), cut: SessionCut = deskCut()): boolean {
  if (side === "BUY") return phase === "live" && entryWindowOpen(now, cut);
  return phase === "live" || phase === "flatten";
}

/** Milliseconds until the desk should be awake. Zero while it is arming, live, or flattening. */
export function msUntilSession(now = new Date()): number {
  const phase = deskPhase(now);
  if (phase === "arm" || phase === "live" || phase === "flatten") return 0;
  const clock = istClock(now);
  const [year, month, day] = clock.date.split("-").map(Number);
  for (let add = 0; add < 8; add++) {
    const target = utcFromIst(year!, month!, day! + add, 9, 8);
    if (target.getTime() <= now.getTime()) continue;
    const weekday = istClock(target).weekday;
    if (weekday === 0 || weekday === 6) continue;
    return target.getTime() - now.getTime();
  }
  return 60 * 60 * 1000;
}

function utcFromIst(year: number, month: number, day: number, hour: number, minute: number): Date {
  return new Date(Date.UTC(year, month - 1, day, hour, minute, 0) - (5 * 60 + 30) * 60 * 1000);
}
