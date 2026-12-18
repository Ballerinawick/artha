/** Tick history writer and reader (Neon). Isolation from the desk is the point of this file:
 *  - recordTick() and observeOrders() only touch memory and swallow every error;
 *  - writes run on a timer, one batch at a time, on this module's own connection pool
 *    (never the desk pool that carries the desk-lock heartbeat and order bookkeeping);
 *  - a failed write is logged at most once a minute and retried later; nothing is awaited by the desk.
 *  Turn it off with ARTHA_TICK_HISTORY=0.
 *  Rolling retention: ARTHA_TICK_KEEP_DAYS trading days are kept (default 30, minimum 2). For the
 *  user's "today and yesterday" set ARTHA_TICK_KEEP_DAYS=2 in .env; older days go at the next hourly trim.
 *  Every contract the desk follows is recorded: per instrument the future plus CE and PE of ATM±2
 *  (1 ATM, 2 ITM, 2 OTM), re-centred on the future as it moves. The watch column (true = chart-only
 *  strike) is kept for older rows; this desk writes watch=false. */

import { Pool } from "pg";
import { changedFills, fillsFromOrders, minuteColumns, MinuteRecorder, type FillRow, type LegKind, type MinuteRow } from "./tick-history.ts";

export const HISTORY_SCHEMA = `
create table if not exists tick_minute (
  day text not null,
  symbol text not null,
  security_id integer not null,
  kind text not null,
  strike real not null default 0,
  t bigint not null,
  close real not null,
  px real[] not null,
  primary key (symbol, security_id, t)
);
create index if not exists tick_minute_day_idx on tick_minute (day, symbol);
alter table tick_minute add column if not exists watch boolean not null default false;
-- Best bid / ask per second (ten1). Null on rows written before it.
alter table tick_minute add column if not exists bid real[];
alter table tick_minute add column if not exists ask real[];
-- Per-second volume delta (from Dhan cumulative volume). Null on rows written before it.
alter table tick_minute add column if not exists vol real[];
create table if not exists live_fill (
  order_id text primary key,
  day text not null,
  symbol text not null,
  tag text not null default '',
  desk boolean not null default false,
  side text not null,
  security_id text not null,
  qty integer not null default 0,
  filled_qty integer not null default 0,
  avg_price double precision,
  status text not null default '',
  placed_ts bigint,
  fill_ts bigint,
  updated_at timestamptz not null default now()
);
create index if not exists live_fill_day_idx on live_fill (day, symbol);
`;

type State = {
  recorder: MinuteRecorder;
  fills: FillRow[];
  seenFills: Map<string, string>;
  pool: Pool | null;
  ready: Promise<void> | null;
  timer: ReturnType<typeof setInterval> | null;
  writing: boolean;
  lastWarn: number;
  lastTrim: number;
  written: number;
  trimmedAt: number;
};

/** On globalThis: the build bundles server code twice (plugin chunk and SSR chunk). The desk records
 *  into one copy and the page reads from the other, so the state must be shared. */
const ref = globalThis as typeof globalThis & { __arthaTickHistory?: State };

function state(): State {
  ref.__arthaTickHistory ??= {
    recorder: new MinuteRecorder(),
    fills: [],
    seenFills: new Map(),
    pool: null,
    ready: null,
    timer: null,
    writing: false,
    lastWarn: 0,
    lastTrim: 0,
    written: 0,
    trimmedAt: 0,
  };
  return ref.__arthaTickHistory;
}

export function historyEnabled(): boolean {
  return process.env.ARTHA_TICK_HISTORY !== "0" && !!process.env.DATABASE_URL?.trim();
}

function keepDays(): number {
  const raw = Number(process.env.ARTHA_TICK_KEEP_DAYS);
  return Number.isFinite(raw) && raw >= 2 && raw <= 3650 ? Math.round(raw) : 30;
}

function warn(message: string) {
  const s = state();
  const now = Date.now();
  if (now - s.lastWarn < 60_000) return;
  s.lastWarn = now;
  console.warn(`[history] ${message}`);
}

function pool(): Pool {
  const s = state();
  if (!s.pool) {
    const next = new Pool({
      connectionString: process.env.DATABASE_URL?.trim(),
      ssl: { rejectUnauthorized: false },
      max: 2,
      connectionTimeoutMillis: 8000,
      query_timeout: 15_000,
      idleTimeoutMillis: 60_000,
    });
    next.on("error", () => {
      // Neon closes idle connections; the next query opens a new one.
    });
    s.pool = next;
  }
  return s.pool;
}

export async function historyQuery<T>(text: string, params: unknown[] = []): Promise<T[]> {
  const s = state();
  s.ready ??= pool()
    .query(HISTORY_SCHEMA)
    .then(() => undefined)
    .catch((err) => {
      s.ready = null;
      throw err;
    });
  await s.ready;
  const result = await pool().query(text, params);
  return result.rows as T[];
}

/** Called for every feed tick of a desk leg. Memory only; cannot throw. */
export function recordTick(symbol: string, securityId: string, kind: LegKind, strike: number, ts: number, ltp: number, bid = 0, ask = 0, watch = false, cumVol = 0): void {
  try {
    if (!historyEnabled()) return;
    state().recorder.add(symbol, securityId, kind, strike, ts, ltp, bid, ask, watch, cumVol);
    startWriter();
  } catch {
    /* history must never affect the desk */
  }
}

/** Called with the Dhan order list the desk already read. Memory only; cannot throw. */
export function observeOrders(rows: unknown): void {
  try {
    if (!historyEnabled() || !Array.isArray(rows)) return;
    const s = state();
    const changed = changedFills(fillsFromOrders(rows), s.seenFills);
    if (!changed.length) return;
    s.fills.push(...changed);
    if (s.fills.length > 500) s.fills.splice(0, s.fills.length - 500);
    startWriter();
  } catch {
    /* history must never affect the desk */
  }
}

function startWriter() {
  const s = state();
  if (s.timer) return;
  s.timer = setInterval(() => void writeOnce(), 2000);
  s.timer.unref?.();
}

/** One batch at a time. Exported for the shutdown flush and tests. */
export async function writeOnce(): Promise<void> {
  const s = state();
  if (s.writing) return;
  s.writing = true;
  try {
    s.recorder.roll(Date.now());
    const rows = s.recorder.take(400);
    if (rows.length) {
      try {
        await insertMinutes(rows);
        s.written += rows.length;
      } catch (err) {
        s.recorder.putBack(rows);
        warn(`minute write failed (${s.recorder.queued()} queued, ${s.recorder.droppedCount()} dropped): ${err instanceof Error ? err.message : err}`);
      }
    }
    const fills = s.fills.splice(0, 200);
    if (fills.length) {
      try {
        await insertFills(fills);
      } catch (err) {
        s.fills.unshift(...fills);
        warn(`fill write failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    // Hourly, and only after new rows: an idle night must not wake the Neon compute.
    if (s.written !== s.trimmedAt && Date.now() - s.lastTrim > 60 * 60_000) {
      s.lastTrim = Date.now();
      s.trimmedAt = s.written;
      try {
        await trimOld();
      } catch (err) {
        warn(`trim failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  } finally {
    s.writing = false;
  }
}

async function insertMinutes(rows: MinuteRow[]) {
  // A restart can write the same minute twice (part before, part after): merge second by second.
  await historyQuery(
    `insert into tick_minute (day, symbol, security_id, kind, strike, t, close, px, watch, bid, ask, vol)
     select day, symbol, security_id, kind, strike, t, close, px::real[], watch, bid::real[], ask::real[], vol::real[]
       from unnest($1::text[], $2::text[], $3::int[], $4::text[], $5::real[], $6::bigint[], $7::real[], $8::text[], $9::bool[], $10::text[], $11::text[], $12::text[])
         as u(day, symbol, security_id, kind, strike, t, close, px, watch, bid, ask, vol)
     on conflict (symbol, security_id, t) do update set
       watch = tick_minute.watch and excluded.watch,
       bid = case when excluded.bid is null then tick_minute.bid when tick_minute.bid is null then excluded.bid
                  else (select array_agg(coalesce(n, o) order by i) from unnest(excluded.bid, tick_minute.bid) with ordinality as m(n, o, i)) end,
       ask = case when excluded.ask is null then tick_minute.ask when tick_minute.ask is null then excluded.ask
                  else (select array_agg(coalesce(n, o) order by i) from unnest(excluded.ask, tick_minute.ask) with ordinality as m(n, o, i)) end,
       vol = case when excluded.vol is null then tick_minute.vol when tick_minute.vol is null then excluded.vol
                  else (select array_agg(coalesce(n, o) order by i) from unnest(excluded.vol, tick_minute.vol) with ordinality as m(n, o, i)) end,
       px = (select array_agg(coalesce(n, o) order by i)
             from unnest(excluded.px, tick_minute.px) with ordinality as m(n, o, i)),
       close = coalesce((select coalesce(n, o)
                           from unnest(excluded.px, tick_minute.px) with ordinality as m(n, o, i)
                          where coalesce(n, o) is not null order by i desc limit 1), excluded.close)`,
    minuteColumns(rows),
  );
}

async function insertFills(rows: FillRow[]) {
  await historyQuery(
    `insert into live_fill (order_id, day, symbol, tag, desk, side, security_id, qty, filled_qty, avg_price, status, placed_ts, fill_ts)
     select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::bool[], $6::text[], $7::text[], $8::int[], $9::int[],
                          $10::float8[], $11::text[], $12::bigint[], $13::bigint[])
     on conflict (order_id) do update set
       status = excluded.status, filled_qty = excluded.filled_qty,
       avg_price = coalesce(excluded.avg_price, live_fill.avg_price),
       fill_ts = coalesce(excluded.fill_ts, live_fill.fill_ts),
       symbol = case when excluded.symbol = '' then live_fill.symbol else excluded.symbol end,
       updated_at = now()`,
    [
      rows.map((row) => row.orderId),
      rows.map((row) => row.day),
      rows.map((row) => row.symbol),
      rows.map((row) => row.tag),
      rows.map((row) => row.desk),
      rows.map((row) => row.side),
      rows.map((row) => row.securityId),
      rows.map((row) => row.qty),
      rows.map((row) => row.filledQty),
      rows.map((row) => row.avgPrice),
      rows.map((row) => row.status),
      rows.map((row) => row.placedTs),
      rows.map((row) => row.fillTs),
    ],
  );
}

/** Retention: keep the newest ARTHA_TICK_KEEP_DAYS trading days of tick_minute. Fills are tiny and kept. */
async function trimOld() {
  const rows = await historyQuery<{ day: string }>(
    "select day from (select distinct day from tick_minute where day >= to_char(now() - interval '400 days', 'YYYY-MM-DD')) d order by day desc offset $1 limit 1",
    [keepDays() - 1],
  );
  const oldestKept = rows[0]?.day;
  if (oldestKept) await historyQuery("delete from tick_minute where day < $1", [oldestKept]);
}

/** Minutes not in the database yet (queued, or still forming), for the live chart. */
export function unsavedMinutes(symbol: string, day: string): MinuteRow[] {
  try {
    return state().recorder.unsaved().filter((row) => row.symbol === symbol && row.day === day);
  } catch {
    return [];
  }
}

export function unsavedFills(day: string): FillRow[] {
  try {
    return state().fills.filter((row) => row.day === day);
  } catch {
    return [];
  }
}

export function historyStatus() {
  const s = state();
  return { enabled: historyEnabled(), queued: s.recorder.queued(), dropped: s.recorder.droppedCount(), written: s.written, keepDays: keepDays() };
}
