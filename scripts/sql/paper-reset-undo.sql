-- Undo scripts/sql/paper-reset.sql: put the backed-up paper rows back (rows written since are kept).
-- Run while the app is stopped:  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/sql/paper-reset-undo.sql
\set ON_ERROR_STOP on
begin;
insert into nifty_trade select * from artha_bak_20261201_nifty_trade on conflict (id) do nothing;
insert into nifty_session select * from artha_bak_20261201_nifty_session on conflict (day) do nothing;
select to_regclass('artha_bak_20261201_paper_book') is not null as has_bak \gset
\if :has_bak
insert into paper_book select * from artha_bak_20261201_paper_book on conflict (day, symbol) do nothing;
\endif
commit;
-- When you no longer need them: drop table artha_bak_20261201_nifty_trade, artha_bak_20261201_nifty_session, artha_bak_20261201_paper_book;
