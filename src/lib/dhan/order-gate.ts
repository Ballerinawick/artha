/**
 * The one gate every real Dhan order passes (ten1). Pure: no I/O, so tests can prove that with the
 * defaults, or with ARTHA_LIVE off, no real order goes out for any instrument.
 *
 * A real BUY (an entry) goes out only when ALL of these hold:
 *   1. ARTHA_LIVE=1 (env);
 *   2. the instrument is traded by this desk: NIFTY or one of the configured stocks (never BANKNIFTY);
 *   3. that instrument's switch on /settings is ON (default OFF; stored in desk_setting);
 *   4. the entry window is open (not before ARTHA_NO_ENTRY_BEFORE, default 09:30, and not from
 *      ARTHA_FLAT_AT, default 15:15) on a weekday.
 * A real SELL only ever closes a lot this desk itself bought (reconcile/planExits). It needs ARTHA_LIVE=1
 * and a traded instrument, but NOT the switch or the entry window: switching an instrument off, or 15:15,
 * must never strand an open real position.
 * Quantity = lots from /settings, clamped to 1..ARTHA_MAX_LOTS (default 1), times the exchange lot.
 */
import { entryWindowOpen, type SessionCut } from "./session-clock.ts";
import { stockList } from "./stock-desk.ts";

export type DeskSetting = { symbol: string; live: boolean; lots: number };
export type DeskSettings = ReadonlyMap<string, DeskSetting>;

export const NO_SETTINGS: DeskSettings = new Map();
/** Hard upper bound for ARTHA_MAX_LOTS, whatever the env says. */
export const MAX_LOTS_CEILING = 20;

/** ARTHA_MAX_LOTS: whole number 1..20, default 1. Anything else falls back to 1. */
export function maxLots(env: NodeJS.Dict<string> = process.env): number {
  const raw = env.ARTHA_MAX_LOTS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return 1;
  const n = Number(raw);
  return n >= 1 && n <= MAX_LOTS_CEILING ? n : 1;
}

/** What this desk trades: NIFTY plus the configured stocks (ARTHA_STOCKS, default ten). Never BANKNIFTY. */
export function tradedSymbols(env: NodeJS.Dict<string> = process.env): string[] {
  return ["NIFTY", ...stockList(env)];
}

/** Lots clamped to 1..cap (a bad or missing value is 1). */
export function clampLots(lots: unknown, cap: number): number {
  const n = Math.floor(Number(lots));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, Math.max(1, cap));
}

/** The setting for one symbol; a symbol with no row is OFF with 1 lot. */
export function settingFor(settings: DeskSettings, symbol: string): DeskSetting {
  const row = settings.get(symbol);
  return { symbol, live: row?.live === true, lots: row ? clampLots(row.lots, MAX_LOTS_CEILING) : 1 };
}

export type GateInput = {
  side: "BUY" | "SELL";
  symbol: string;
  /** Symbols this desk trades now: NIFTY plus the configured stocks. */
  traded: readonly string[];
  settings: DeskSettings;
  now: Date;
  cut: SessionCut;
  /** Averaging adds (2.1/3.1, 2.2/3.2) are strictly paper-only and must never send a real order. */
  isAveragingAdd?: boolean;
  env?: NodeJS.Dict<string>;
};

export type GateResult = { ok: true; lots: number } | { ok: false; reason: string };

export function realOrderGate(input: GateInput): GateResult {
  if (input.isAveragingAdd) return { ok: false, reason: "averaging adds are paper only" };
  const env = input.env ?? process.env;
  if (env.ARTHA_LIVE !== "1") return { ok: false, reason: "ARTHA_LIVE is not 1" };
  if (input.symbol === "BANKNIFTY" || !input.traded.includes(input.symbol)) return { ok: false, reason: `${input.symbol} is not traded by this desk` };
  const setting = settingFor(input.settings, input.symbol);
  const lots = clampLots(setting.lots, maxLots(env));
  if (input.side === "SELL") return { ok: true, lots };
  if (!setting.live) return { ok: false, reason: `real orders are OFF for ${input.symbol} (/settings)` };
  if (!entryWindowOpen(input.now, input.cut)) return { ok: false, reason: "outside the entry window" };
  return { ok: true, lots };
}

/** Real quantity for an entry: clamped lots times the exchange lot (0 when the lot is unknown). */
export function realQty(lots: number, lot: number): number {
  return lot > 0 ? lots * lot : 0;
}
