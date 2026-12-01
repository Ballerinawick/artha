-- Paper reset: back up, then delete, the PAPER trades and positions only.
--
-- Deletes (after copying each table to artha_bak_20261201_<table>):
--   nifty_trade    every paper trade row (NIFTY, BANKNIFTY and stock symbols), open and closed
--   nifty_session  the per-day paper books the desk restores on start: open paper positions,
--                  the list of circles already seen, trade count and closed P&L
--   paper_book     the stock desks' per-day paper books (only if the table exists)
-- Never touches: live_order, live_fill (real Dhan orders and fills), tick_minute, nifty_tick
-- (price history), desk_lock.
--
-- Run ONLY while the app is stopped (pm2 stop artha): a running desk keeps its book in memory and
-- writes it back within 2 seconds. Do it after 15:30 IST.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/sql/paper-reset.sql
-- Undo: scripts/sql/paper-reset-undo.sql (same suffix).
-- If artha_bak_20261201_* already exists (run twice the same day), edit the suffix below first.

\set ON_ERROR_STOP on
begin;

create table artha_bak_20261201_nifty_trade as table nifty_trade;
create table artha_bak_20261201_nifty_session as table nifty_session;
select to_regclass('paper_book') is not null as has_paper_book \gset
\if :has_paper_book
create table artha_bak_20261201_paper_book as table paper_book;
\endif

-- The copies must hold every row before anything is deleted.
select 'backup check' as step,
       (select count(*) from nifty_trade) = (select count(*) from artha_bak_20261201_nifty_trade) as trade_ok,
       (select count(*) from nifty_session) = (select count(*) from artha_bak_20261201_nifty_session) as session_ok,
       (select count(*) from nifty_trade) as trade_rows,
       (select count(*) from nifty_session) as session_rows;
do $$
begin
  if (select count(*) from nifty_trade) <> (select count(*) from artha_bak_20261201_nifty_trade)
     or (select count(*) from nifty_session) <> (select count(*) from artha_bak_20261201_nifty_session) then
    raise exception 'backup row counts differ; nothing deleted';
  end if;
end $$;

delete from nifty_trade;
delete from nifty_session;
\if :has_paper_book
delete from paper_book;
\endif

commit;
select 'done: paper trades and positions cleared; backups artha_bak_20261201_*' as result;
