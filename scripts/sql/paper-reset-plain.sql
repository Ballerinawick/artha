-- Same as paper-reset.sql, in plain SQL for the Neon SQL editor (no psql commands). Run it as one
-- statement while the app is stopped (pm2 stop artha). Backs up nifty_trade, nifty_session and
-- paper_book (if present) to artha_bak_20261201_*, checks the copies, then deletes the paper rows.
-- live_order, live_fill, tick_minute, nifty_tick and desk_lock are not touched.
do $$
declare
  has_pb boolean := to_regclass('paper_book') is not null;
begin
  create table artha_bak_20261201_nifty_trade as table nifty_trade;
  create table artha_bak_20261201_nifty_session as table nifty_session;
  if has_pb then
    execute 'create table artha_bak_20261201_paper_book as table paper_book';
  end if;
  if (select count(*) from nifty_trade) <> (select count(*) from artha_bak_20261201_nifty_trade)
     or (select count(*) from nifty_session) <> (select count(*) from artha_bak_20261201_nifty_session) then
    raise exception 'backup row counts differ; nothing deleted';
  end if;
  delete from nifty_trade;
  delete from nifty_session;
  if has_pb then
    execute 'delete from paper_book';
  end if;
  raise notice 'paper trades and positions cleared; backups artha_bak_20261201_*';
end $$;
