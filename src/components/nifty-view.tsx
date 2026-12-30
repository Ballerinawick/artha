import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { loadNiftyPage, type NiftyPageData } from "@/lib/dhan/nifty-api";
import { formatInr, istDateKey } from "@/lib/market/hours";
import { cn } from "@/lib/utils";

const IST_MS = 5.5 * 3600_000;

function clock(ts: number | null): string {
  if (ts == null) return "–";
  const d = new Date(ts + IST_MS);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function px(v: number | null | undefined): string {
  return v == null || !Number.isFinite(v) ? "–" : `₹${v.toFixed(2)}`;
}

function Money({ value, className }: { value: number | null; className?: string }) {
  if (value == null || !Number.isFinite(value)) return <span className={cn("text-muted", className)}>–</span>;
  const cls = value > 0 ? "text-up" : value < 0 ? "text-down" : "text-muted";
  return <span className={cn("tabular-nums font-medium", cls, className)}>{`${value > 0 ? "+" : ""}${formatInr(value, 0)}`}</span>;
}

export function NiftyPanel({ initial }: { initial?: NiftyPageData }) {
  const today = istDateKey();
  const [day, setDay] = useState(initial?.day ?? today);
  const [data, setData] = useState<NiftyPageData | null>(initial ?? null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initial && day === initial.day) return;
    let alive = true;
    const load = () => {
      loadNiftyPage({ data: { day } })
        .then((res) => { if (alive) { setData(res); setError(null); } })
        .catch((err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    };
    load();
    if (day !== today) return () => { alive = false; };
    const id = window.setInterval(load, 5000);
    return () => { alive = false; window.clearInterval(id); };
  }, [day, today, initial]);

  const d = data;
  const winPct = d && d.daySummary.trades > 0 ? Math.round((100 * d.daySummary.wins) / d.daySummary.trades) : null;
  const totWinPct = d && d.totalSummary.trades > 0 ? Math.round((100 * d.totalSummary.wins) / d.totalSummary.trades) : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs font-medium text-warn" data-testid="paper-only-badge">
            Paper only (after brokerage &amp; taxes)
          </span>
          {d ? (
            <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs text-muted tabular-nums">
              Cap: {d.config.maxLotsPerPos} lots · Max loss: {d.config.maxLossInr != null ? `₹${d.config.maxLossInr.toLocaleString("en-IN")}` : "Off"}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2 text-xs">
          <select
            aria-label="Select day"
            value={day}
            onChange={(e) => setDay(e.target.value)}
            className="h-9 rounded-full bg-surface px-3 text-xs shadow-[var(--shadow-border)]"
          >
            {(d?.days ?? [day]).map((x) => (
              <option key={x} value={x}>{x === today ? `${x} (Today)` : x}</option>
            ))}
          </select>
          <Link to="/settings" className="rounded-full bg-surface-2 px-3 py-1.5 text-muted hover:text-fg">
            Settings
          </Link>
        </div>
      </div>

      {error ? <p className="text-xs text-warn">{error}</p> : null}

      {/* Top P&L summary */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-border bg-surface p-3.5" data-testid="nifty-day-pnl">
          <div className="text-[11px] uppercase tracking-wide text-muted">Day P&amp;L (Paper)</div>
          <Money value={d?.daySummary.totalPnl ?? null} className="mt-1 block font-display text-2xl" />
          <div className="mt-1 text-[11px] text-muted tabular-nums">
            Realised <Money value={d?.daySummary.realisedPnl ?? null} />
          </div>
        </div>
        <div className="rounded-xl border border-border bg-surface p-3.5" data-testid="nifty-total-pnl">
          <div className="text-[11px] uppercase tracking-wide text-muted">Total P&amp;L (Paper)</div>
          <Money value={d?.totalSummary.totalPnl ?? null} className="mt-1 block font-display text-2xl" />
          <div className="mt-1 text-[11px] text-muted tabular-nums">
            {d ? `${d.totalSummary.trades} trades across ${d.totalSummary.daysCount} d` : "–"}
          </div>
        </div>
        <div className="rounded-xl border border-border bg-surface p-3.5">
          <div className="text-[11px] uppercase tracking-wide text-muted">Day Win Rate</div>
          <div className="mt-1 font-display text-2xl tabular-nums">
            {winPct != null ? `${winPct}%` : "–"}
          </div>
          <div className="mt-1 text-[11px] text-muted tabular-nums">
            {d ? `${d.daySummary.wins}W / ${d.daySummary.losses}L` : "–"}
          </div>
        </div>
        <div className="rounded-xl border border-border bg-surface p-3.5">
          <div className="text-[11px] uppercase tracking-wide text-muted">Total Win Rate</div>
          <div className="mt-1 font-display text-2xl tabular-nums">
            {totWinPct != null ? `${totWinPct}%` : "–"}
          </div>
          <div className="mt-1 text-[11px] text-muted tabular-nums">
            {d ? `${d.totalSummary.wins}W / ${d.totalSummary.losses}L` : "–"}
          </div>
        </div>
      </div>

      {/* Open Paper Position */}
      <section className="rounded-xl border border-border bg-surface p-4" data-testid="nifty-open-pos">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium">Open Paper Position</h2>
          <Link to="/circles" className="text-xs text-muted hover:text-fg underline underline-offset-2">
            Open chart
          </Link>
        </div>
        {d?.open ? (
          <div className="mt-3 space-y-3">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-6 tabular-nums">
              <div>
                <div className="text-[11px] text-muted">Strike &amp; Leg</div>
                <div className="mt-0.5 text-base font-medium">
                  {d.open.strike}{" "}
                  <span className={d.open.kind === "CE" ? "text-up" : "text-down"}>{d.open.kind}</span>
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted">Lots</div>
                <div className="mt-0.5 text-base font-medium">
                  {d.open.lots} / {d.config.maxLotsPerPos} <span className="text-xs text-muted">({d.open.lots * d.open.lot} qty)</span>
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted">Avg Price</div>
                <div className="mt-0.5 text-base font-medium">{px(d.open.avgEntryFill)}</div>
              </div>
              <div>
                <div className="text-[11px] text-muted">Live Price</div>
                <div className="mt-0.5 text-base font-medium">{px(d.open.liveLtp)}</div>
              </div>
              <div className="col-span-2">
                <div className="text-[11px] text-muted">Live P&amp;L (Paper, after est. costs)</div>
                <Money value={d.open.livePnl} className="mt-0.5 block text-xl font-display" />
              </div>
            </div>
            <div className="rounded-lg bg-surface-2 px-3 py-2 text-xs tabular-nums">
              <div className="text-[11px] text-muted mb-1">Entry &amp; Averaging Adds (IST)</div>
              <div className="flex flex-wrap gap-3">
                <span>
                  <span className="font-medium text-up">3 in</span> @ {clock(d.open.entryTs)} · {px(d.open.avgEntryLtp)} (1 lot)
                </span>
                {d.open.adds.map((a) => (
                  <span key={a.label}>
                    <span className="font-medium text-up">+{a.label}</span> @ {clock(a.ts)} · {px(a.fill)} (+1 lot)
                  </span>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <p className="mt-2 text-xs text-muted">
            {day === today ? "No open NIFTY paper position right now." : "No open position carried on this day."}
          </p>
        )}
      </section>

      {/* Monitored Strikes (Live) */}
      {d && d.strikes.length > 0 ? (
        <section className="rounded-xl border border-border bg-surface p-4" data-testid="nifty-live-strikes">
          <h2 className="text-sm font-medium mb-2">Monitored NIFTY Strikes (Live Gap)</h2>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-5 text-xs tabular-nums">
            {d.strikes.map((s) => (
              <div key={s.strike} className="rounded-lg bg-surface-2 px-2.5 py-2">
                <div className="flex items-center justify-between font-medium">
                  <span>{s.strike}</span>
                  <span className={s.status === "locked" ? "text-up" : "text-warn"}>
                    {s.status === "forming" ? "Forming" : s.status === "forming_sub" ? `Forming 2.${s.subIndex}` : "Locked"}
                  </span>
                </div>
                <div className="mt-1 text-muted">
                  Gap ₹{s.currentGap.toFixed(1)} · Max ₹{s.maxGap.toFixed(1)}
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Day Entries, Adds & Exits Table */}
      <section className="rounded-xl border border-border bg-surface" data-testid="nifty-trades-table">
        <div className="px-4 py-3 border-b border-border flex items-center justify-between">
          <h2 className="text-sm font-medium">Entries, Adds &amp; Exits ({day})</h2>
          <span className="text-xs text-muted">{d?.trades.length ?? 0} positions</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs tabular-nums">
            <thead className="border-b border-border text-muted">
              <tr>
                <th className="px-3 py-2 font-normal">Strike</th>
                <th className="px-3 py-2 font-normal">Leg</th>
                <th className="px-3 py-2 font-normal text-right">Lots</th>
                <th className="px-3 py-2 font-normal">Entry &amp; Adds (IST)</th>
                <th className="px-3 py-2 font-normal">Exit (IST)</th>
                <th className="px-3 py-2 font-normal">Reason</th>
                <th className="px-3 py-2 font-normal text-right">P&amp;L (after costs)</th>
              </tr>
            </thead>
            <tbody>
              {!d || d.trades.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-4 text-muted">No NIFTY paper trades on {day}.</td>
                </tr>
              ) : (
                d.trades.map((t) => (
                  <tr key={t.id} className="border-t border-border">
                    <td className="px-3 py-2 font-medium">{t.strike}</td>
                    <td className={cn("px-3 py-2 font-medium", t.kind === "CE" ? "text-up" : "text-down")}>{t.kind}</td>
                    <td className="px-3 py-2 text-right">{t.lots}</td>
                    <td className="px-3 py-2">
                      <div>{clock(t.entryTs)} · avg {px(t.entryFill)}</div>
                      {t.adds.length > 0 ? (
                        <div className="text-[11px] text-muted">
                          {t.adds.map((a) => `+${a.label} ${clock(a.ts)} @ ${px(a.fill)}`).join(" · ")}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-3 py-2">
                      {t.exitTs != null ? `${clock(t.exitTs)} · ${px(t.exitFill)}` : <span className="text-warn">Open</span>}
                    </td>
                    <td className="px-3 py-2 text-muted">{t.exitWhy ?? "–"}</td>
                    <td className="px-3 py-2 text-right">
                      <Money value={t.pnlReal} />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <p className="text-xs text-muted">
        All figures on this page are paper trades with real-cost brokerage and statutory charges. Averaging adds (3.1, 3.2) are strictly paper only and never send real orders. Real-order switches live in Settings.
      </p>
    </div>
  );
}
