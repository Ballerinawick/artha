import { useEffect, useMemo, useState } from "react";
import { loadPositions, type PositionsDay } from "@/lib/dhan/positions-api";
import { groupSummary, summarize, type PositionRow, type Summary } from "@/lib/dhan/positions-math";
import { nextDelay, shortError, SingleFlight } from "@/lib/dhan/circle-poll";
import { formatInr, istDateKey } from "@/lib/market/hours";
import { cn } from "@/lib/utils";

const IST_MS = 5.5 * 3600_000;

function clock(ts: number | null): string {
  if (ts == null) return "–";
  const d = new Date(ts + IST_MS);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function tone(value: number | null): string {
  if (value == null || Math.abs(value) < 0.005) return "text-muted";
  return value > 0 ? "text-up" : "text-down";
}

function Money({ value, className }: { value: number | null; className?: string }) {
  if (value == null) return <span className="text-muted">–</span>;
  return <span className={cn("tabular-nums", tone(value), className)}>{value > 0 ? "+" : ""}{formatInr(value, 0)}</span>;
}

function px(value: number | null): string {
  return value == null ? "–" : value.toFixed(2);
}

function Est() {
  return <span className="ml-1 rounded bg-surface-2 px-1 text-[10px] uppercase text-warn" title="No bid/ask recorded: priced at LTP">est.</span>;
}

function Pair({ app, real, big }: { app: number | null; real: number | null; big?: boolean }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <div>
        <div className="text-[11px] uppercase tracking-wide text-muted">App figure</div>
        <Money value={app} className={big ? "text-2xl font-display" : "text-base"} />
      </div>
      <div>
        <div className="text-[11px] uppercase tracking-wide text-muted">Real cost</div>
        <Money value={real} className={big ? "text-2xl font-display" : "text-base"} />
      </div>
    </div>
  );
}

function GrandTotal({ s }: { s: Summary }) {
  return (
    <section className="rounded-xl border border-border bg-surface p-4" data-testid="positions-total">
      <h2 className="mb-3 text-sm text-muted">Total P&amp;L (realized + unrealized)</h2>
      <Pair app={s.totalApp} real={s.totalReal} big />
      <div className="mt-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <div>
          <div className="text-[11px] uppercase tracking-wide text-muted">Realized</div>
          <Pair app={s.realizedApp} real={s.realizedReal} />
        </div>
        <div>
          <div className="text-[11px] uppercase tracking-wide text-muted">Unrealized</div>
          <Pair app={s.unrealizedApp} real={s.unrealizedReal} />
        </div>
        <div>
          <div className="text-[11px] uppercase tracking-wide text-muted">Trades</div>
          <div className="tabular-nums">{s.trades} <span className="text-muted">({s.open} open, {s.closed} closed)</span></div>
        </div>
        <div>
          <div className="text-[11px] uppercase tracking-wide text-muted">Wins / losses (closed)</div>
          <div className="tabular-nums">
            <span className="text-up">{s.winsApp}</span> / <span className="text-down">{s.lossesApp}</span> <span className="text-muted">app</span>
            <br />
            <span className="text-up">{s.winsReal}</span> / <span className="text-down">{s.lossesReal}</span> <span className="text-muted">real</span>
          </div>
        </div>
      </div>
      <p className="mt-3 text-xs text-muted">
        App figure = paper fills at LTP minus ₹60 per trade (how the paper book counts). Real cost = buy at the ask, sell at the bid, ₹20 per order, STT 0.15% on the sell, exchange
        0.0355%, SEBI ₹10/crore, stamp 0.003% on the buy, GST 18%. An open position is marked at the bid, as if sold now.
        {s.est > 0 && <> {s.est} of {s.trades} rows had no bid/ask recorded and use LTP (est.).</>}
      </p>
    </section>
  );
}

function GroupTable({ title, rows, label }: { title: string; rows: { key: string; summary: Summary }[]; label: string }) {
  return (
    <section className="rounded-xl border border-border bg-surface" data-testid={`positions-by-${label}`}>
      <h2 className="px-4 pt-3 text-sm text-muted">{title}</h2>
      <div className="overflow-x-auto p-2">
        <table className="w-full min-w-[520px] text-sm">
          <thead className="text-left text-[11px] uppercase tracking-wide text-muted">
            <tr>
              <th className="px-2 py-1">{label}</th>
              <th className="px-2 py-1 text-right">Trades</th>
              <th className="px-2 py-1 text-right">W / L</th>
              <th className="px-2 py-1 text-right">App P&amp;L</th>
              <th className="px-2 py-1 text-right">Real P&amp;L</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={5} className="px-2 py-3 text-muted">No trades.</td>
              </tr>
            )}
            {rows.map(({ key, summary: s }) => (
              <tr key={key} className="border-t border-border">
                <td className="px-2 py-1.5 font-medium">{key}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{s.trades}{s.open ? <span className="text-muted"> ({s.open} open)</span> : null}</td>
                <td className="px-2 py-1.5 text-right tabular-nums"><span className="text-up">{s.winsApp}</span>/<span className="text-down">{s.lossesApp}</span></td>
                <td className="px-2 py-1.5 text-right"><Money value={s.totalApp} /></td>
                <td className="px-2 py-1.5 text-right"><Money value={s.totalReal} />{s.est > 0 && <Est />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** "0 · expiry-day" for rows that carry it (cycle-speed); a dash for the others. */
function dteLabel(r: PositionRow): string {
  return r.dayType == null ? "–" : `${r.dte ?? "?"} · ${r.dayType}`;
}

function OpenTable({ rows, now, live }: { rows: PositionRow[]; now: number; live: boolean }) {
  return (
    <section className="rounded-xl border border-border bg-surface" data-testid="positions-open">
      <h2 className="px-4 pt-3 text-sm text-muted">Open positions{live ? " (refreshes every few seconds)" : ""}</h2>
      <div className="overflow-x-auto p-2">
        <table className="w-full min-w-[860px] text-sm">
          <thead className="text-left text-[11px] uppercase tracking-wide text-muted">
            <tr>
              <th className="px-2 py-1">Instrument</th>
              <th className="px-2 py-1">Strategy</th>
              <th className="px-2 py-1">DTE / day type</th>
              <th className="px-2 py-1">Leg</th>
              <th className="px-2 py-1 text-right">Strike</th>
              <th className="px-2 py-1">Side</th>
              <th className="px-2 py-1 text-right">Qty</th>
              <th className="px-2 py-1">Entry time</th>
              <th className="px-2 py-1 text-right">Entry</th>
              <th className="px-2 py-1 text-right">LTP</th>
              <th className="px-2 py-1 text-right">Bid / Ask</th>
              <th className="px-2 py-1 text-right">Unrealized (app)</th>
              <th className="px-2 py-1 text-right">Unrealized (real)</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={13} className="px-2 py-3 text-muted">{live ? "No open positions right now." : "No open positions on this day."}</td>
              </tr>
            )}
            {rows.map((r) => {
              const age = r.quoteTs == null ? null : Math.max(0, Math.round((now - r.quoteTs) / 1000));
              return (
                <tr key={r.id} className="border-t border-border">
                  <td className="px-2 py-1.5 font-medium">{r.symbol}</td>
                  <td className="px-2 py-1.5">{r.strategy}</td>
                  <td className="px-2 py-1.5 text-muted">{dteLabel(r)}</td>
                  <td className="px-2 py-1.5">{r.kind}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{r.strike}</td>
                  <td className="px-2 py-1.5">{r.side}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{r.qty} <span className="text-muted">({r.lots}×{r.lot})</span></td>
                  <td className="px-2 py-1.5 tabular-nums">{clock(r.entryTs)}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{px(r.entry)}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">
                    {px(r.ltp)}
                    {age != null && age > 30 && <span className="ml-1 text-[10px] text-warn" title="Last recorded price is old">{age}s old</span>}
                  </td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{px(r.bid)} / {px(r.ask)}</td>
                  <td className="px-2 py-1.5 text-right"><Money value={r.app} /></td>
                  <td className="px-2 py-1.5 text-right"><Money value={r.real} />{r.est && <Est />}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function TradesTable({ rows }: { rows: PositionRow[] }) {
  return (
    <section className="rounded-xl border border-border bg-surface" data-testid="positions-trades">
      <h2 className="px-4 pt-3 text-sm text-muted">Closed trades</h2>
      <div className="overflow-x-auto p-2">
        <table className="w-full min-w-[860px] text-sm">
          <thead className="text-left text-[11px] uppercase tracking-wide text-muted">
            <tr>
              <th className="px-2 py-1">Instrument</th>
              <th className="px-2 py-1">Strategy</th>
              <th className="px-2 py-1">DTE / day type</th>
              <th className="px-2 py-1">Leg</th>
              <th className="px-2 py-1 text-right">Strike</th>
              <th className="px-2 py-1 text-right">Qty</th>
              <th className="px-2 py-1">In → out</th>
              <th className="px-2 py-1 text-right">Paper in / out</th>
              <th className="px-2 py-1 text-right">Real ask / bid</th>
              <th className="px-2 py-1">Exit</th>
              <th className="px-2 py-1 text-right">App</th>
              <th className="px-2 py-1 text-right">Real</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={12} className="px-2 py-3 text-muted">No closed trades.</td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-border">
                <td className="px-2 py-1.5 font-medium">{r.symbol}</td>
                <td className="px-2 py-1.5">{r.strategy}</td>
                <td className="px-2 py-1.5 text-muted">{dteLabel(r)}</td>
                <td className="px-2 py-1.5">{r.kind}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{r.strike}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{r.qty}</td>
                <td className="px-2 py-1.5 tabular-nums">{clock(r.entryTs)} → {clock(r.exitTs)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{px(r.entry)} / {px(r.exit)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{px(r.realEntry)} / {px(r.realExit)}</td>
                <td className="px-2 py-1.5 text-muted">{r.exitWhy ?? "–"}</td>
                <td className="px-2 py-1.5 text-right"><Money value={r.app} /></td>
                <td className="px-2 py-1.5 text-right"><Money value={r.real} />{r.est && <Est />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Read-only: open paper positions and the day's consolidated P&L, with the paper book's figure and the real-cost figure side by side. */
export function PositionsPanel() {
  const todayKey = istDateKey();
  const [day, setDay] = useState(todayKey);
  const [data, setData] = useState<PositionsDay | null>(null);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const isToday = day === todayKey;

  useEffect(() => {
    let stop = false;
    let timer = 0;
    let failures = 0;
    let loaded = false;
    const flight = new SingleFlight();
    setData(null);
    setError("");
    const tick = async () => {
      if (stop) return;
      try {
        const out = await flight.run(() => loadPositions({ data: { day } }));
        if (stop || !out.ran) return;
        failures = 0;
        loaded = true;
        setError("");
        setData(out.value);
        setNow(Date.now());
      } catch (err) {
        if (stop) return;
        failures += 1;
        setError(shortError(err));
      } finally {
        // Today refreshes every 3 s (backing off on errors); a past day loads once, retried until it works.
        if (!stop && (isToday || !loaded)) timer = window.setTimeout(() => void tick(), nextDelay(failures, 3000, 15_000));
      }
    };
    void tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [day, isToday]);

  const rows = useMemo(() => data?.rows ?? [], [data]);
  const total = useMemo(() => summarize(rows), [rows]);
  const bySymbol = useMemo(() => groupSummary(rows, (r) => r.symbol), [rows]);
  const byStrategy = useMemo(() => groupSummary(rows, (r) => r.strategy), [rows]);
  const byDayType = useMemo(() => groupSummary(rows.filter((r) => r.dayType != null), (r) => r.dayType ?? ""), [rows]);
  const open = useMemo(() => rows.filter((r) => r.open), [rows]);
  const closed = useMemo(() => rows.filter((r) => !r.open), [rows]);

  return (
    <div className="space-y-4" data-testid="positions">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <label className="flex items-center gap-2">
          <span className="text-muted">Day</span>
          <input
            type="date"
            value={day}
            max={todayKey}
            onChange={(e) => e.target.value && setDay(e.target.value)}
            className="h-11 rounded-lg border border-border bg-surface-2 px-3"
            data-testid="positions-day"
          />
        </label>
        {!isToday && (
          <button type="button" onClick={() => setDay(todayKey)} className="h-11 rounded-full px-4 text-muted hover:bg-surface-2 hover:text-fg">
            Today
          </button>
        )}
        {data && data.days.length > 1 && (
          <span className="text-muted">Days with trades: {data.days.slice(0, 6).map((d) => (
            <button key={d} type="button" onClick={() => setDay(d)} className={cn("mr-2 underline-offset-2 hover:underline", d === day && "text-fg")}>{d.slice(5)}</button>
          ))}</span>
        )}
        {data && <span className="ml-auto text-xs text-muted">{isToday ? `updated ${clock(data.serverNow)} IST` : "closed day"}</span>}
      </div>
      {error && <p className="text-sm text-down">{error}</p>}
      {!data && !error && <p className="text-sm text-muted">Loading…</p>}
      {data && !data.quotesOk && <p className="text-sm text-warn">Prices could not be read, so open positions have no mark and closed ones use LTP (est.).</p>}
      {data && (
        <>
          <GrandTotal s={total} />
          {isToday && <OpenTable rows={open} now={now} live />}
          {!isToday && open.length > 0 && <OpenTable rows={open} now={now} live={false} />}
          <div className="grid gap-4 lg:grid-cols-2">
            <GroupTable title="By instrument" rows={bySymbol} label="instrument" />
            <GroupTable title={data.hasStrategy ? "By strategy" : "By strategy (no strategy column yet: all trades count as gate)"} rows={byStrategy} label="strategy" />
          </div>
          {byDayType.length > 0 && (
            <GroupTable title="By day type (cycle-speed: expiry-day / expiry-week / normal)" rows={byDayType} label="day type" />
          )}
          <TradesTable rows={closed} />
        </>
      )}
    </div>
  );
}
