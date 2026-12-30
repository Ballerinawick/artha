import { Pool, types } from "pg";

function databaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim() ?? "";
  if (!url) throw new Error("DATABASE_URL is not set.");
  return url;
}

const OID_INT8 = 20;
types.setTypeParser(OID_INT8, Number);

const globalRef = globalThis as typeof globalThis & { __niftyPool__?: Pool };

function pool(): Pool {
  if (!globalRef.__niftyPool__) {
    const next = new Pool({
      connectionString: databaseUrl(),
      ssl: { rejectUnauthorized: false },
      max: 3,
      connectionTimeoutMillis: 8000,
    });
    next.on("error", () => {
      // Neon closes idle connections. The next query opens a new one.
    });
    globalRef.__niftyPool__ = next;
  }
  return globalRef.__niftyPool__;
}

const SCHEMA = `
create table if not exists nifty_session (
  day text primary key,
  expiry text not null,
  legs jsonb not null,
  book jsonb not null,
  updated_at timestamptz not null default now()
);
create table if not exists nifty_tick (
  day text not null,
  ts bigint not null,
  security_id text not null,
  kind text not null,
  strike double precision not null default 0,
  ltp double precision not null
);
create index if not exists nifty_tick_day_ts_idx on nifty_tick (day, ts);
create table if not exists nifty_trade (
  id text primary key,
  day text not null,
  expiry text not null,
  security_id text not null,
  kind text not null,
  strike double precision not null,
  entry_ts bigint not null,
  exit_ts bigint,
  entry double precision not null,
  exit double precision,
  status text not null,
  reason text not null,
  exit_why text,
  lots integer not null,
  lot integer not null,
  pnl double precision,
  updated_at timestamptz not null default now()
);
alter table nifty_session add column if not exists bank_expiry text;
alter table nifty_session add column if not exists bank_book jsonb;
alter table nifty_trade add column if not exists symbol text not null default 'NIFTY';
alter table nifty_trade add column if not exists buy_order_id text;
alter table nifty_trade add column if not exists sell_order_id text;
-- When the circle that triggered the trade formed (the close where its CE and PE changed sides).
alter table nifty_trade add column if not exists circle_ts bigint;
create index if not exists nifty_trade_day_idx on nifty_trade (day, symbol);
-- Which strategy wrote the row: 'circle' = the desk (every existing row), 'cycle-speed' = the paper-only
-- cycle strategy (cycle-speed.server.ts). pnl stays app style (LTP - 60); pnl_real = bid/ask fills + charges.
alter table nifty_trade add column if not exists strategy text not null default 'circle';
alter table nifty_trade add column if not exists leg text;
alter table nifty_trade add column if not exists entry_fill double precision;
alter table nifty_trade add column if not exists exit_fill double precision;
alter table nifty_trade add column if not exists pnl_real double precision;
alter table nifty_trade add column if not exists cost_real double precision;
-- cycle-speed only: trading days to the option expiry when the trade opened, and its day type (expiry-day / expiry-week / normal).
alter table nifty_trade add column if not exists dte integer;
alter table nifty_trade add column if not exists day_type text;
-- Paper books of the stock option desks (indices keep theirs in nifty_session).
create table if not exists paper_book (
  day text not null,
  symbol text not null,
  expiry text not null,
  book jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (day, symbol)
);
create table if not exists live_order (
  tag text primary key,
  day text not null,
  symbol text not null,
  trade_id text not null,
  side text not null,
  security_id text not null,
  qty integer not null,
  order_id text,
  created_at timestamptz not null default now()
);
create table if not exists desk_lock (
  id integer primary key,
  owner text not null,
  beat timestamptz not null default now()
);
insert into desk_lock (id, owner, beat) values (1, '', now()) on conflict (id) do nothing;
-- /settings: per-instrument real-order switch and lots (ten1). No row = OFF, 1 lot.
create table if not exists desk_setting (
  symbol text primary key,
  live boolean not null default false,
  lots integer not null default 1 check (lots between 1 and 20),
  updated_at timestamptz not null default now()
);
-- Cycle log (cycle-log.ts): one row per circle-to-circle cycle of an instrument, written by the paper engine.
-- Data only: nothing here changes a trading rule. cycle_no counts the day's cycles of the instrument.
create table if not exists cycle_log (
  id text primary key,
  day text not null,
  symbol text not null,
  expiry text not null default '',
  cycle_no integer,
  start_ts bigint not null,
  end_ts bigint,
  status text not null,
  end_reason text,
  duration_sec double precision not null default 0,
  strike double precision,
  top_kind text,
  gap0 double precision,
  max_gap double precision,
  max_gap_pct double precision,
  t_max_sec double precision,
  gap_speed double precision,
  max_gap_cost double precision,
  small boolean not null default false,
  skipped text,
  skipped_small boolean not null default false,
  decided boolean not null default false,
  dte integer,
  day_type text,
  events jsonb not null default '[]'::jsonb,
  n_entries integer not null default 0,
  n_exits integer not null default 0,
  hold_sec double precision not null default 0,
  updated_at timestamptz not null default now()
);
-- cycle-speed v2 "diamond" (point 1 -> 2/3 -> 4/1): rules version and point tags on each trade.
alter table nifty_trade add column if not exists rule_ver text;
alter table nifty_trade add column if not exists entry_point text;
alter table nifty_trade add column if not exists exit_point text;
-- cycle_log v2: P2/3 (confirmation time, peak time, gap), P4, the previous cycle's gap and duration, this gap's history percentile.
alter table cycle_log add column if not exists p23_ts bigint;
alter table cycle_log add column if not exists p23_peak_ts bigint;
alter table cycle_log add column if not exists p23_gap double precision;
alter table cycle_log add column if not exists p4_ts bigint;
alter table cycle_log add column if not exists prev_gap_pct double precision;
alter table cycle_log add column if not exists prev_dur_sec double precision;
alter table cycle_log add column if not exists gap_pctile double precision;
alter table cycle_log add column if not exists rule_ver text;
create index if not exists cycle_log_day_idx on cycle_log (day, symbol, start_ts);
-- cycle_log v5 (point 3 entry -> next point 2 exit): prices at the cross and the peak, the angle of expansion
-- (information only: slopes in ₹/s and % of premium per minute, gap widening/closing rates in ₹/s, angles in degrees
-- with 10 % of premium per minute = 45°), the live confirmation threshold θ, and the point 3 / point 2 paper actions.
alter table cycle_log add column if not exists cross_px double precision;
alter table cycle_log add column if not exists peak_top_px double precision;
alter table cycle_log add column if not exists peak_bot_px double precision;
alter table cycle_log add column if not exists top_slope double precision;
alter table cycle_log add column if not exists bot_slope double precision;
alter table cycle_log add column if not exists top_slope_pct_min double precision;
alter table cycle_log add column if not exists bot_slope_pct_min double precision;
alter table cycle_log add column if not exists gap_rate double precision;
alter table cycle_log add column if not exists rise_angle_deg double precision;
alter table cycle_log add column if not exists close_rate double precision;
alter table cycle_log add column if not exists close_angle_deg double precision;
alter table cycle_log add column if not exists theta double precision;
alter table cycle_log add column if not exists entry3_ts bigint;
alter table cycle_log add column if not exists entry3_kind text;
alter table cycle_log add column if not exists entry3_px double precision;
alter table cycle_log add column if not exists entry3_fill double precision;
alter table cycle_log add column if not exists exit2_ts bigint;
alter table cycle_log add column if not exists exit2_kind text;
alter table cycle_log add column if not exists exit2_px double precision;
alter table cycle_log add column if not exists exit2_fill double precision;
alter table cycle_log add column if not exists exit2_pnl_real double precision;
alter table cycle_log add column if not exists exit2_pnl_app double precision;
-- opening angle (information only, 1 ₹ = 1 minute): CE and PE legs from the cross to the peak (CE up +, PE down −) and the total opening
alter table cycle_log add column if not exists ce_angle_deg double precision;
alter table cycle_log add column if not exists pe_angle_deg double precision;
alter table cycle_log add column if not exists open_angle_deg double precision;
alter table cycle_log add column if not exists cross_ts bigint;
-- live causal volume-force & bounce weight at 2/3 confirmation
alter table cycle_log add column if not exists vol_force double precision;
alter table cycle_log add column if not exists bounce_weight double precision;
alter table cycle_log add column if not exists pred_bounce_px double precision;
alter table cycle_log add column if not exists vol_label text;
-- strike of the exited trade on point 2 (prevents cross-strike label confusion) and 2.1/3.1 sub-peaks JSON
alter table cycle_log add column if not exists exit2_strike double precision;
alter table cycle_log add column if not exists sub_peaks_json text;
alter table cycle_log add column if not exists is_atm double precision;
-- averaging adds JSON on multi-lot paper trades (nifty_trade)
alter table nifty_trade add column if not exists adds_json text;
`;

let ready: Promise<void> | null = null;

export function niftyReady(): Promise<void> {
  ready ??= pool()
    .query(SCHEMA)
    .then(() => undefined)
    .catch((err) => {
      ready = null;
      throw err;
    });
  return ready;
}

export async function niftyQuery<T>(text: string, params: unknown[] = []): Promise<T[]> {
  await niftyReady();
  const result = await pool().query(text, params);
  return result.rows as T[];
}

const lockRef = globalThis as typeof globalThis & { __niftyLockPool__?: Pool };

/** Desk-lock heartbeats get their own single connection, so they never wait behind tick inserts,
 *  book saves or page reads on the shared 3-connection pool (a queued heartbeat that waited more than
 *  connectionTimeoutMillis failed, and the desk paused live orders although nobody else held the lock). */
export async function lockQuery<T>(text: string, params: unknown[] = []): Promise<T[]> {
  await niftyReady();
  if (!lockRef.__niftyLockPool__) {
    const next = new Pool({
      connectionString: databaseUrl(),
      ssl: { rejectUnauthorized: false },
      max: 1,
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
      idleTimeoutMillis: 60_000,
    });
    next.on("error", () => {
      // The next heartbeat opens a new connection.
    });
    lockRef.__niftyLockPool__ = next;
  }
  const result = await lockRef.__niftyLockPool__.query(text, params);
  return result.rows as T[];
}
