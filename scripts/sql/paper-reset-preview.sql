-- Read-only: what scripts/sql/paper-reset.sql would back up and delete. Changes nothing.
-- psql "$DATABASE_URL" -f scripts/sql/paper-reset-preview.sql
select 'nifty_trade (paper trades, all instruments)' as "table", count(*) as rows, min(day) as first_day, max(day) as last_day,
       count(*) filter (where status = 'open') as open_rows
  from nifty_trade;
select 'nifty_session (paper books: open positions + seen circles)' as "table", count(*) as rows, min(day) as first_day, max(day) as last_day
  from nifty_session;
select to_regclass('paper_book') is not null as has_paper_book \gset
\if :has_paper_book
select 'paper_book (stock paper books)' as "table", count(*) as rows, min(day) as first_day, max(day) as last_day from paper_book;
\endif
-- Kept, never touched by the reset:
select 'KEPT live_order' as "table", count(*) as rows from live_order;
select to_regclass('live_fill') is not null as has_live_fill \gset
\if :has_live_fill
select 'KEPT live_fill' as "table", count(*) as rows from live_fill;
\endif
