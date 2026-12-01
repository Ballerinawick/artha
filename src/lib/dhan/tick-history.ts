/** Tick history for the circle chart. Pure parts only (no database, no timers), so they are tested.
 *
 *  Storage: one row per contract per minute, holding that minute's close and a 60-slot array of the
 *  last traded price in each second (null when nothing printed). The minute close is exactly what the
 *  desk's 1-minute bar holds (the last tick of the minute), so a stored day replays through the same
 *  reduceAtm() the desk runs. The recorder only touches memory on a tick; rows are written later, in
 *  batches, on their own database connection (tick-history.server.ts). */

import { istDateKey } from "../market/hours.ts";

export const MINUTE_MS = 60_000;

export type LegKind = "FUT" | "CE" | "PE";

export type MinuteRow = {
  day: string;
  symbol: string;
  securityId: string;
  kind: LegKind;
  strike: number;
  /** Minute start, epoch ms. */
  t: number;
  /** Last price of the minute. */
  close: number;
  /** 60 slots, last price in each second, null when none. */
  px: (number | null)[];
};

type Open = { symbol: string; securityId: string; kind: LegKind; strike: number; t: number; px: Float64Array };

/** Two decimals is the tick size of an option premium; keeps rows and the page payload small. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function finish(open: Open): MinuteRow | null {
  const px: (number | null)[] = new Array(60);
  let close = 0;
  for (let i = 0; i < 60; i++) {
    const value = open.px[i]!;
    if (Number.isFinite(value) && value > 0) {
      px[i] = round2(value);
      close = px[i]!;
    } else px[i] = null;
  }
  if (!(close > 0)) return null;
  return { day: istDateKey(new Date(open.t)), symbol: open.symbol, securityId: open.securityId, kind: open.kind, strike: open.strike, t: open.t, close, px };
}

/**
 * In-memory minute builder. add() is O(1) and never throws; it is called from the desk's tick loop.
 * Completed minutes wait in a bounded queue until the writer takes them.
 */
export class MinuteRecorder {
  private open = new Map<string, Open>();
  private done: MinuteRow[] = [];
  private dropped = 0;
  private readonly maxQueue: number;

  constructor(maxQueue = 14 * 240) {
    this.maxQueue = maxQueue;
  }

  add(symbol: string, securityId: string, kind: LegKind, strike: number, ts: number, ltp: number): void {
    if (!(ltp > 0) || !(ts > 0) || !securityId) return;
    const t = Math.floor(ts / MINUTE_MS) * MINUTE_MS;
    let cur = this.open.get(securityId);
    if (cur && cur.t !== t) {
      if (t < cur.t) return; // a late print for a minute already closed: the close is already fixed
      this.close(cur);
      cur = undefined;
    }
    if (!cur) {
      cur = { symbol, securityId, kind, strike, t, px: new Float64Array(60).fill(Number.NaN) };
      this.open.set(securityId, cur);
    }
    cur.px[Math.floor((ts - t) / 1000)] = ltp;
  }

  /** Close every minute that ended before `now` (a quiet contract has no next tick to close it). */
  roll(now: number): void {
    const forming = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    for (const [id, cur] of this.open) {
      if (cur.t < forming) {
        this.close(cur);
        this.open.delete(id);
      }
    }
  }

  /** Up to `max` completed minutes for the writer. */
  take(max: number): MinuteRow[] {
    return this.done.splice(0, max);
  }

  /** A failed write goes back to the front, still bounded. */
  putBack(rows: MinuteRow[]): void {
    this.done.unshift(...rows);
    this.trim();
  }

  /** Completed but not yet written, plus the minute still forming (for the live chart). */
  unsaved(): MinuteRow[] {
    const forming: MinuteRow[] = [];
    for (const cur of this.open.values()) {
      const row = finish(cur);
      if (row) forming.push(row);
    }
    return [...this.done, ...forming];
  }

  queued(): number {
    return this.done.length;
  }

  /** Minutes thrown away because the database was down for longer than the queue holds. */
  droppedCount(): number {
    return this.dropped;
  }

  private close(cur: Open) {
    const row = finish(cur);
    if (row) this.done.push(row);
    this.trim();
  }

  private trim() {
    const over = this.done.length - this.maxQueue;
    if (over > 0) {
      this.done.splice(0, over);
      this.dropped += over;
    }
  }
}

/** Rows for one batched insert: column arrays, `px` as JSON text per row (cast to real[] in SQL). */
export function minuteColumns(rows: MinuteRow[]) {
  return [
    rows.map((row) => row.day),
    rows.map((row) => row.symbol),
    rows.map((row) => Number(row.securityId)),
    rows.map((row) => row.kind),
    rows.map((row) => row.strike),
    rows.map((row) => row.t),
    rows.map((row) => row.close),
    rows.map((row) => `{${row.px.map((value) => (value == null ? "NULL" : String(value))).join(",")}}`),
  ];
}

// ---------- Dhan order book -> fill events ----------

export type FillRow = {
  orderId: string;
  day: string;
  symbol: string;
  tag: string;
  desk: boolean;
  side: "BUY" | "SELL";
  securityId: string;
  qty: number;
  filledQty: number;
  avgPrice: number | null;
  status: string;
  placedTs: number | null;
  fillTs: number | null;
};

const DESK_TAG = /^[bsx][0-9a-f]{18}$/;

/** Dhan stamps orders as "YYYY-MM-DD HH:mm:ss" in IST. "NA", empty and 0001-01-01 mean none. */
export function dhanTime(value: unknown): number | null {
  const text = String(value ?? "").trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(text);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number) as number[];
  if (y! < 2000) return null;
  return Date.UTC(y!, mo! - 1, d!, h!, mi!, s!) - (5 * 60 + 30) * 60_000;
}

function indexOf(tradingSymbol: string): string {
  const name = tradingSymbol.toUpperCase();
  if (name.startsWith("BANKNIFTY")) return "BANKNIFTY";
  if (name.startsWith("NIFTY")) return "NIFTY";
  return "";
}

/** F&O orders from Dhan's /orders list, as fill events. Unknown shapes are skipped, never thrown. */
export function fillsFromOrders(rows: unknown[], now = Date.now()): FillRow[] {
  const out: FillRow[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const orderId = String(rec.orderId ?? "");
    const side = String(rec.transactionType ?? "").toUpperCase();
    if (!orderId || (side !== "BUY" && side !== "SELL")) continue;
    const segment = String(rec.exchangeSegment ?? "NSE_FNO");
    if (segment !== "NSE_FNO") continue;
    const tag = String(rec.correlationId ?? "");
    const placedTs = dhanTime(rec.createTime);
    const status = String(rec.orderStatus ?? "").toUpperCase();
    const filledQty = Number(rec.filledQty) || 0;
    const avg = Number(rec.averageTradedPrice);
    const fillTs = filledQty > 0 ? (dhanTime(rec.exchangeTime) ?? dhanTime(rec.updateTime)) : null;
    out.push({
      orderId,
      day: istDateKey(new Date(placedTs ?? now)),
      symbol: indexOf(String(rec.tradingSymbol ?? "")),
      tag,
      desk: DESK_TAG.test(tag),
      side,
      securityId: String(rec.securityId ?? ""),
      qty: Number(rec.quantity) || 0,
      filledQty,
      avgPrice: filledQty > 0 && avg > 0 ? avg : null,
      status,
      placedTs,
      fillTs,
    });
  }
  return out;
}

/** Only orders that changed since the last look (the desk reads the list every 5 s). */
export function changedFills(rows: FillRow[], seen: Map<string, string>): FillRow[] {
  const out: FillRow[] = [];
  for (const row of rows) {
    const key = `${row.status}|${row.filledQty}|${row.avgPrice ?? ""}|${row.fillTs ?? ""}`;
    if (seen.get(row.orderId) === key) continue;
    seen.set(row.orderId, key);
    out.push(row);
  }
  if (seen.size > 2000) {
    const keep = [...seen.entries()].slice(-1000);
    seen.clear();
    for (const [id, key] of keep) seen.set(id, key);
  }
  return out;
}

// ---------- size estimate ----------

/** Bytes per stored minute row in Postgres: tuple header + columns + 60-slot real[] (+ null bitmap),
 *  plus its primary-key entry. Measured shape, rounded up. */
export const ROW_BYTES = 24 + 4 + 11 + 10 + 4 + 4 + 4 + 8 + 4 + (24 + 60 * 4 + 8) + 4 + 48;

/** Estimated MB per trading day: legs x 375 minutes x ROW_BYTES. */
export function megabytesPerDay(legs: number, minutes = 375): number {
  return (legs * minutes * ROW_BYTES) / (1024 * 1024);
}
