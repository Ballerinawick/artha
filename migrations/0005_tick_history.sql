-- Circle chart history. The app also creates these at runtime (tick-history.server.ts HISTORY_SCHEMA),
-- so running this by hand is optional. Retention: rows older than ARTHA_TICK_KEEP_DAYS trading days
-- (default 30) are deleted hourly by the writer. About 2.4 MB per day for NIFTY + BANKNIFTY
-- (7 desk legs each: FUT + ATM-1/ATM/ATM+1 CE and PE).

-- One row per contract per minute: the minute close (= the desk's 1m bar) and 60 per-second LTPs.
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

-- Dhan order events as read from the order book the desk already polls (fill price and exchange time).
-- Linked to the paper trade through live_order.tag = live_fill.tag -> live_order.trade_id.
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
