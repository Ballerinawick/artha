/**
 * Isolated-cross gate (research "contraBr5", edge1 study, Dec 4 2026). OFF unless ARTHA_BREADTH_GATE=contra.
 *
 * At a stock's confirmed circle, look at the OTHER Nifty 50 stocks' futures (the traded stocks' futures plus the
 * watch-only breadth futures, stock-desk.ts NIFTY50) over the last `mins` completed minutes. Futures with less
 * history than that are simply not counted.
 * "Aligned" = the share of them that moved the same way as the leg we would buy (up for CE, down for PE).
 * The circle is taken only when aligned <= maxAligned: the cross is the stock's own move, not a late echo of a
 * market-wide push (on 11-30..12-04 those echoes were the worst trades). Fewer than 3 readable futures -> take
 * (no information). It can only skip entries; it never creates or changes an order.
 */
import type { Hit } from "./cross-math";

export type BreadthConfig = { mode: "off" | "contra"; mins: number; maxAligned: number };
export const BREADTH_OFF: BreadthConfig = { mode: "off", mins: 5, maxAligned: 0.4 };

type Bar = { t: number; c: number };
const MINUTE = 60_000;

export function breadthConfig(env: Record<string, string | undefined> = process.env): BreadthConfig {
  const mode = env.ARTHA_BREADTH_GATE?.trim().toLowerCase() === "contra" ? "contra" : "off";
  const mins = Number(env.ARTHA_BREADTH_MINS);
  const max = Number(env.ARTHA_BREADTH_MAX);
  return {
    mode,
    mins: Number.isInteger(mins) && mins >= 1 && mins <= 30 ? mins : BREADTH_OFF.mins,
    maxAligned: Number.isFinite(max) && max >= 0 && max <= 1 ? max : BREADTH_OFF.maxAligned,
  };
}

/** Close of the last minute that had completed by t (bars are keyed by minute start). */
export function closeBy(bars: Bar[], t: number): number {
  for (let i = bars.length - 1; i >= 0; i--) if (bars[i]!.t + MINUTE <= t && bars[i]!.c > 0) return bars[i]!.c;
  return Number.NaN;
}

export type BreadthRead = { share: number; aligned: number; all: number };
export type BreadthSkip = { t: number; side: "CE" | "PE"; strike: number; aligned: number; all: number };

/** How many of the other futures moved with `side` over the last `mins` minutes at t (share NaN if fewer than 3 readable). */
export function breadthRead(others: Bar[][], side: "CE" | "PE", t: number, mins: number): BreadthRead {
  let up = 0;
  let all = 0;
  for (const bars of others) {
    const r = closeBy(bars, t) - closeBy(bars, t - mins * MINUTE);
    if (!Number.isFinite(r) || r === 0) continue;
    all += 1;
    if (r > 0) up += 1;
  }
  const aligned = side === "CE" ? up : all - up;
  return { share: all < 3 ? Number.NaN : aligned / all, aligned, all };
}

/** Share of the other futures that moved with `side` over the last `mins` minutes at t; NaN if fewer than 3 readable. */
export function alignedShare(others: Bar[][], side: "CE" | "PE", t: number, mins: number): number {
  return breadthRead(others, side, t, mins).share;
}

/** The gate for one stock desk; `others` are the other stocks' future minute bars (live arrays, read at call time). */
export function breadthGate(cfg: BreadthConfig, others: () => Bar[][], onSkip?: (skip: BreadthSkip) => void): ((hit: Hit) => boolean) | undefined {
  if (cfg.mode !== "contra") return undefined;
  return (hit) => {
    const side = hit.ceDelta > 0 ? "CE" : "PE";
    const read = breadthRead(others(), side, hit.t, cfg.mins);
    const take = !Number.isFinite(read.share) || read.share <= cfg.maxAligned;
    if (!take) onSkip?.({ t: hit.t, side, strike: hit.ceStrike, aligned: read.aligned, all: read.all });
    return take;
  };
}
