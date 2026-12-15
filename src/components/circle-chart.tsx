import { useEffect, useMemo, useRef, useState } from "react";
import { loadCircleDay, type CircleDay } from "@/lib/dhan/circle-api";
import { nextDelay, shortError, SingleFlight } from "@/lib/dhan/circle-poll";
import { atmLines, checkTrades, circlesOf, clock, groupByCircle, marketSteps, paritySteps, replayDay, type Check, type Circle, type Step, type TapeLeg } from "@/lib/dhan/circle-chart";
import { cn } from "@/lib/utils";
import { cyclePoints, strikeAt, v5Marks } from "@/lib/dhan/cycle-points";
import { useLiveStream } from "@/lib/dhan/use-live";

/** Read-only chart: the CE and PE of the pair the paper strategy watches (NIFTY: the weekly parity ATM; 1-minute closes,
 *  1-second prices when zoomed in, and live prices streamed from the server), the v5 cycle points, angles, entries and
 *  exits, the old desk's circles (off by default) and the real Dhan fills. It never sends anything. */

type Win = { t0: number; t1: number };
type YWin = { lo: number; hi: number };
type Pt = { t: number; v: number };
type Tf = "1s" | "1m" | "5m" | "15m";
const TFS: Tf[] = ["1s", "1m", "5m", "15m"];
/** Smallest time window the zoom allows. */
const MIN_SPAN = 2 * 60_000;

const MINUTE = 60_000;
const SECONDS_SPAN = 2 * 60 * 60_000;
const H = 420;
const PAD = { l: 52, r: 12, t: 14, b: 26 };

function istDay(ts = Date.now()): string {
  return new Date(ts + (5 * 60 + 30) * 60_000).toISOString().slice(0, 10);
}

function dayStart(day: string): number {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d) - (5 * 60 + 30) * 60_000;
}

function hm(ts: number): string {
  return clock(ts).slice(0, 5);
}

function money(v: number | null | undefined): string {
  return v == null ? "–" : v.toFixed(2);
}

function signed(v: number | null | undefined, digits = 2, unit = ""): string {
  if (v == null) return "–";
  const s = v.toFixed(digits);
  return `${v > 0 ? "+" : ""}${s}${unit}`;
}

/** Merge newer minutes (by contract and minute) into what we have. */
function mergeLegs(have: TapeLeg[], next: TapeLeg[], keepPx: boolean): TapeLeg[] {
  const map = new Map(have.map((leg) => [leg.securityId, { ...leg, minutes: [...leg.minutes] }]));
  for (const leg of next) {
    const cur = map.get(leg.securityId);
    if (!cur) {
      map.set(leg.securityId, { ...leg, minutes: [...leg.minutes] });
      continue;
    }
    const at = new Map(cur.minutes.map((row, i) => [row.t, i]));
    for (const row of leg.minutes) {
      const i = at.get(row.t);
      if (i == null) cur.minutes.push(row);
      else {
        const old = cur.minutes[i]!;
        cur.minutes[i] = { ...row, px: row.px ?? (keepPx ? old.px : null), bid: row.bid ?? (keepPx ? old.bid : null), ask: row.ask ?? (keepPx ? old.ask : null) };
      }
    }
    cur.minutes.sort((a, b) => a.t - b.t);
  }
  return [...map.values()];
}

export function CircleChart() {
  const [symbol, setSymbol] = useState<string>("NIFTY");
  const [tradeFilter, setTradeFilter] = useState<string>("ALL");
  const [day, setDay] = useState(istDay());
  const [data, setData] = useState<CircleDay | null>(null);
  const [legs, setLegs] = useState<TapeLeg[]>([]);
  const [win, setWin] = useState<Win | null>(null);
  const [yWin, setYWin] = useState<YWin | null>(null);
  const [tf, setTf] = useState<Tf>("1m");
  const [error, setError] = useState("");
  const [hover, setHover] = useState<number | null>(null);
  // The old desk's replay holds and its 1-minute circles do not line up with the live crosses: off by default.
  const [showReplay, setShowReplay] = useState(false);
  const [showDesk, setShowDesk] = useState(false);
  const [showCycles, setShowCycles] = useState(true);
  const [strikeView, setStrikeView] = useState<StrikeView>("strategy");
  const [width, setWidth] = useState(900);
  const box = useRef<HTMLDivElement>(null);
  const legsRef = useRef<TapeLeg[]>([]);
  legsRef.current = legs;
  const today = day === istDay();
  // Live CE/PE over Server-Sent Events (today only). A "mark" message (new paper trade or cycle) reloads the data now.
  const kickRef = useRef<() => void>(() => undefined);
  const live = useLiveStream(symbol, today, () => kickRef.current());
  const liveRef = useRef(live.status);
  liveRef.current = live.status;

  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const measure = () => setWidth(Math.max(320, Math.round(node.getBoundingClientRect().width)));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    return () => ro.disconnect();
  }, []);

  // Day load (closes only), then live polling for today. One request at a time: a poll is skipped
  // while another is in flight, and the next one is scheduled only after the answer (no stacking).
  // A failed request shows one short line and is retried with backoff; the last good chart stays.
  useEffect(() => {
    let stop = false;
    let timer = 0;
    let failures = 0;
    let loaded = false;
    const flight = new SingleFlight();
    setLegs([]);
    setData(null);
    setWin(null);
    setYWin(null);
    setError("");
    const tick = async () => {
      if (stop) return;
      window.clearTimeout(timer);
      const last = Math.max(0, ...legsRef.current.flatMap((leg) => leg.minutes.map((row) => row.t)));
      const input = loaded
        ? { symbol, day, since: Math.max(0, last - MINUTE), from: last - MINUTE, to: last + 10 * MINUTE, days: false }
        : { symbol, day, since: 0, from: 0, to: 0, days: true };
      try {
        const out = await flight.run(() => loadCircleDay({ data: input }));
        if (stop || !out.ran) return;
        const res = out.value;
        failures = 0;
        setError("");
        setData((prev) => (res.days.length || !prev ? res : { ...res, days: prev.days }));
        setLegs((cur) => (loaded ? mergeLegs(cur, res.legs, true) : res.legs));
        loaded = true;
      } catch (err) {
        if (stop) return;
        failures += 1;
        setError(shortError(err));
      } finally {
        // Past days need no polling once loaded; a failed first load is retried until it works. While the live stream
        // runs, prices arrive by push and the stored minutes/marks refresh every 30 s; polling every 5 s only if it is down.
        if (!stop && (today || !loaded)) timer = window.setTimeout(() => void tick(), liveRef.current === "live" && loaded ? Math.max(30_000, nextDelay(failures)) : nextDelay(failures));
      }
    };
    kickRef.current = () => {
      if (!stop && loaded) void tick();
    };
    void tick();
    return () => {
      stop = true;
      kickRef.current = () => undefined;
      window.clearTimeout(timer);
    };
  }, [symbol, day, today]);

  // 1-second prices for a zoomed window (one request at a time; errors keep the closes view).
  const secFlight = useRef(new SingleFlight());
  useEffect(() => {
    if (!win || win.t1 - win.t0 > SECONDS_SPAN) return;
    let stop = false;
    const input = { symbol, day, since: win.t0 - MINUTE, from: win.t0 - MINUTE, to: win.t1, days: false };
    const timer = window.setTimeout(() => {
      void secFlight.current
        .run(() => loadCircleDay({ data: input }))
        .then((out) => {
          if (!stop && out.ran) setLegs((cur) => mergeLegs(cur, out.value.legs, true));
        })
        .catch(() => undefined);
    }, 250);
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [win?.t0, win?.t1, symbol, day]);

  const closesKey = legs.map((leg) => `${leg.securityId}:${leg.minutes.length}:${leg.minutes[leg.minutes.length - 1]?.close ?? 0}`).join("|");
  const model = useMemo(() => {
    if (!data || !legs.length) return null;
    // The replay sees closes only, so it never depends on what is zoomed in.
    const closes = legs.map((leg) => ({ ...leg, minutes: leg.minutes.map((row) => ({ t: row.t, close: row.close })) }));
    const until = today ? data.serverNow : undefined;
    const local = replayDay(closes, { lot: data.lot || 1, expiry: data.expiry, tune: data.tune, until, cut: data.cut });
    const steps = local.steps;
    // Trades: the server's replay (every stored 1 s price, so the exit watcher sees what it saw live);
    // the closes-only replay here is the fallback.
    const book = data.replay ? { ...local.book, trades: data.replay.trades } : local.book;
    const circles = circlesOf(closes, steps, data.tune, book.trades, data.cut);
    const checks = checkTrades(data.paper, circles, book.trades, data.fills);
    return { book, steps, circles, checks, server: !!data.replay };
  }, [closesKey, data]);

  const steps = model?.steps ?? [];
  // Fixed time axis: the whole session, 09:15 to 15:30 IST. Today's future stays empty.
  const full: Win = { t0: dayStart(day) + (9 * 60 + 15) * MINUTE, t1: dayStart(day) + (15 * 60 + 30) * MINUTE };
  const view = win ?? full;
  const symbols = data?.symbols?.length ? data.symbols : ["NIFTY"];

  const byId = useMemo(() => new Map(legs.map((leg) => [leg.securityId, leg])), [legs]);
  // Lines only: circles, trades and checks always come from the desk replay above.
  const drawSteps = useMemo(() => {
    if (!data) return steps;
    if (strikeView === "strategy") {
      if (symbol !== "NIFTY") return steps;
      const closes = legs.map((leg) => ({ ...leg, minutes: leg.minutes.map((row) => ({ t: row.t, close: row.close })) }));
      return paritySteps(closes, today ? data.serverNow : undefined);
    }
    if (strikeView === "desk") return steps;
    const closes = legs.map((leg) => ({ ...leg, minutes: leg.minutes.map((row) => ({ t: row.t, close: row.close })) }));
    return marketSteps(closes, STRIKE_OFFSET[strikeView], today ? data.serverNow : undefined);
  }, [strikeView, steps, closesKey, data]);
  const lines = useMemo(() => {
    const out = buildLines(drawSteps, byId, view);
    if (tf === "5m" || tf === "15m") {
      const ms = (tf === "5m" ? 5 : 15) * MINUTE;
      const open = dayStart(day) + (9 * 60 + 15) * MINUTE;
      return { ...out, ce: resample(out.ce, ms, open), pe: resample(out.pe, ms, open), ceSec: [], peSec: [] };
    }
    return out;
  }, [drawSteps, byId, view.t0, view.t1, tf, day]);
  const secOn = tf === "1s" || tf === "1m";
  const secMissing = tf === "1s" && view.t1 - view.t0 > SECONDS_SPAN;
  // Live tail: the forming minute's last price of the pair on screen, drawn at the server's "now".
  const tail = useMemo(() => {
    const lastStep = drawSteps[drawSteps.length - 1];
    if (!today || !data || !lastStep) return null;
    const at = (id: string) => {
      const leg = byId.get(id);
      const row = leg?.minutes[leg.minutes.length - 1];
      return row && row.t >= lastStep.t - MINUTE ? row.close : null;
    };
    const ce = at(lastStep.ceId);
    const pe = at(lastStep.peId);
    const snap = live.snap;
    if (live.status === "live" && snap && snap.strike === lastStep.strike && (snap.ce || snap.pe)) {
      // Streamed: the newest CE and PE prices of this pair, at their own tick time.
      return { t: Math.max(lastStep.t, snap.ce?.t ?? 0, snap.pe?.t ?? 0), ce: snap.ce?.ltp ?? ce, pe: snap.pe?.ltp ?? pe, from: lastStep };
    }
    if (ce == null && pe == null) return null;
    return { t: Math.max(lastStep.t, data.serverNow), ce, pe, from: lastStep };
  }, [drawSteps, byId, today, data, live.snap, live.status]);
  // Streamed points since the last stored close of the pair on screen (drawn as the live end of both lines).
  const liveTrace = useMemo(() => {
    const lastStep = drawSteps[drawSteps.length - 1];
    if (!today || !lastStep || live.status !== "live") return { ce: [] as Pt[], pe: [] as Pt[] };
    const pts = live.points.filter((p) => p.strike === lastStep.strike && p.t > lastStep.t);
    return {
      ce: [...(lastStep.ce != null ? [{ t: lastStep.t, v: lastStep.ce }] : []), ...pts.filter((p) => p.ce != null).map((p) => ({ t: p.t, v: p.ce! }))],
      pe: [...(lastStep.pe != null ? [{ t: lastStep.t, v: lastStep.pe }] : []), ...pts.filter((p) => p.pe != null).map((p) => ({ t: p.t, v: p.pe! }))],
    };
  }, [drawSteps, live.points, live.status, today]);

  // What is drawn: 1s / 1m show the CE and PE LTP (1-second prices, the 1-minute close only where no 1-second price is
  // stored, e.g. the full-day view) plus the live streamed end. 5m / 15m show one resampled CE and PE line, with the
  // live end joined onto it. Lines break at every ATM strike change.
  const ltp = useMemo(() => (secOn ? ltpLines(drawSteps, byId) : { ce: lines.ce, pe: lines.pe }), [secOn, drawSteps, byId, lines, closesKey]);
  const drawn = useMemo(() => {
    const join = (segs: Pt[][], live: Pt[]) => {
      if (!live.length) return segs;
      const out = segs.map((s) => [...s]);
      const last = out[out.length - 1];
      if (!last) return [live];
      const end = last[last.length - 1]!.t;
      last.push(...live.filter((p) => p.t > end));
      return out;
    };
    return { ce: join(ltp.ce, liveTrace.ce), pe: join(ltp.pe, liveTrace.pe) };
  }, [ltp, liveTrace]);
  const tailPts: Pt[] = tail ? [...(tail.ce != null ? [{ t: tail.t, v: tail.ce }] : []), ...(tail.pe != null ? [{ t: tail.t, v: tail.pe }] : [])] : [];
  const visible = [...drawn.ce, ...drawn.pe, tailPts].flat().filter((p) => p.t >= view.t0 && p.t <= view.t1);
  const fills = (data?.fills ?? []).filter((f) => f.avgPrice != null && (f.fillTs ?? f.seenTs) != null);
  const paper = data?.paper ?? [];
  const cycleCycles = showCycles ? (data?.cycleMarks?.cycles ?? []) : [];
  const cycleTrades = showCycles ? (data?.cycleMarks?.trades ?? []) : [];
  const nowEdge = today && data ? Math.min(view.t1, data.serverNow) : view.t1;
  const yVals = [
    ...visible.map((p) => p.v),
    ...cycleTrades.flatMap((t) => [t.entryTs >= view.t0 && t.entryTs <= view.t1 ? (t.entryLtp ?? t.entryFill ?? NaN) : NaN, t.exitTs && t.exitTs >= view.t0 && t.exitTs <= view.t1 ? (t.exitLtp ?? t.exitFill ?? NaN) : NaN]),
    ...paper.flatMap((t) => [t.entryTs >= view.t0 && t.entryTs <= view.t1 ? t.entry : NaN, t.exitTs && t.exitTs >= view.t0 && t.exitTs <= view.t1 ? (t.exit ?? NaN) : NaN]),
  ].filter((v) => Number.isFinite(v));
  const lo = yVals.length ? Math.min(...yVals) : 0;
  const hi = yVals.length ? Math.max(...yVals) : 1;
  const padY = Math.max(1, (hi - lo) * 0.08);
  // Manual y range (axis drag / vertical pan) wins over the automatic one until Reset.
  const y0 = yWin ? yWin.lo : lo - padY;
  const y1 = yWin ? yWin.hi : hi + padY;
  const plotW = width - PAD.l - PAD.r;
  const plotH = H - PAD.t - PAD.b;
  const x = (t: number) => PAD.l + ((t - view.t0) / (view.t1 - view.t0)) * plotW;
  const y = (v: number) => PAD.t + (1 - (v - y0) / (y1 - y0)) * plotH;
  const path = (seg: Pt[]) => seg.filter((p) => p.t >= view.t0 - 5 * MINUTE && p.t <= view.t1 + 5 * MINUTE).map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("");

  // Old desk circles (1-minute closes, desk ATM): only on request, and only on the desk's own lines.
  const circles = showDesk && (strikeView === "desk" || (strikeView === "strategy" && symbol !== "NIFTY")) ? (model?.circles ?? []).filter((c) => c.t >= view.t0 && c.t <= view.t1) : [];
  const marks5 = v5Marks(cycleCycles, view);
  const angleText = new Set(
    [...placeLabels([...marks5.peaks].filter((m) => m.label).sort((a, b) => a.t - b.t), (m) => ({ x: x(m.t) + 5, y: y(m.top) - 16, w: (m.label ?? "").length * 6.2 + 4, h: 12 }))].map((m) => m.key),
  );
  const right = width - PAD.r;
  const markText = new Set(
    [...placeLabels(lines.strikeMarks, (m) => ({ x: x(m.t) + 4, y: 0, w: `@${m.strike}`.length * 6 + 8, h: 12 }))].map((m) => m.t),
  );
  const circleText = new Set(
    [...placeLabels(
      [...circles].sort((a, b) => a.t - b.t).filter((c) => c.status === "entered" || c.status === "confirmed"),
      (c) => {
        // Phone width: marks only (tap a circle for its details); the text would cover the lines.
        if (width < 640) return null;
        const w = `${clock(c.t)} ${c.strike} CE/PE ${c.price.toFixed(2)}`.length * 5.8;
        const cx = x(c.t);
        return { x: cx + 150 > right ? cx - 9 - w : cx + 9, y: y(c.price) - 19, w, h: 12 };
      },
    )].map((c) => c.id),
  );
  const replay = model?.book.trades ?? [];
  const hoverStep = hover == null ? null : nearestStep(steps, hover);

  function zoomTo(t0: number, t1: number) {
    const lo = full.t0;
    const hiT = full.t1 + 30 * MINUTE;
    let span = Math.min(hiT - lo, Math.max(MIN_SPAN, t1 - t0));
    let a = t0 + (t1 - t0 - span) / 2;
    if (a < lo) a = lo;
    if (a + span > hiT) a = hiT - span;
    span = Math.min(span, hiT - a);
    setWin({ t0: a, t1: a + span });
  }
  function resetView() {
    setWin(null);
    setYWin(null);
  }

  // Gestures: wheel / pinch zoom time, drag pans (time and price), drag on the price axis stretches
  // prices, drag on the time axis stretches time. Reset puts both back.
  const svgRef = useRef<SVGSVGElement>(null);
  const hasData = data != null;
  const geo = useRef({ view, y0, y1, plotW, plotH, zoomTo, setYWin });
  geo.current = { view, y0, y1, plotW, plotH, zoomTo, setYWin };
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<null | { mode: "pan" | "x" | "y" | "pinch"; x: number; y: number; view: Win; y0: number; y1: number; dist: number; mid: number; moved: boolean }>(null);
  useEffect(() => {
    const node = svgRef.current;
    if (!node) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const g = geo.current;
      const rect = node.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const factor = Math.exp(Math.max(-0.5, Math.min(0.5, e.deltaY * 0.0015)));
      if (px < PAD.l) {
        const mid = (g.y0 + g.y1) / 2;
        const half = ((g.y1 - g.y0) / 2) * factor;
        g.setYWin({ lo: mid - half, hi: mid + half });
        return;
      }
      const at = g.view.t0 + ((px - PAD.l) / g.plotW) * (g.view.t1 - g.view.t0);
      g.zoomTo(at - (at - g.view.t0) * factor, at + (g.view.t1 - at) * factor);
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [hasData]);

  function local(e: React.PointerEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  function timeAt(px: number, v: Win = view) {
    return v.t0 + ((px - PAD.l) / plotW) * (v.t1 - v.t0);
  }
  function onDown(e: React.PointerEvent<SVGSVGElement>) {
    const p = local(e);
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, p);
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      gesture.current = { mode: "pinch", x: p.x, y: p.y, view, y0, y1, dist: Math.max(10, Math.abs(a.x - b.x)), mid: timeAt((a.x + b.x) / 2), moved: true };
      return;
    }
    const mode = p.x < PAD.l ? "y" : p.y > PAD.t + plotH ? "x" : "pan";
    gesture.current = { mode, x: p.x, y: p.y, view, y0, y1, dist: 0, mid: 0, moved: false };
  }
  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const p = local(e);
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, p);
    const g = gesture.current;
    if (!g) {
      if (p.x < PAD.l || p.x > width - PAD.r) return setHover(null);
      return setHover(timeAt(p.x));
    }
    const dx = p.x - g.x;
    const dy = p.y - g.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) g.moved = true;
    if (!g.moved) return;
    const span = g.view.t1 - g.view.t0;
    if (g.mode === "pinch" && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      const ratio = g.dist / Math.max(10, Math.abs(a.x - b.x));
      const next = span * ratio;
      const frac = (g.mid - g.view.t0) / span;
      zoomTo(g.mid - next * frac, g.mid + next * (1 - frac));
    } else if (g.mode === "pan") {
      const dt = (-dx / plotW) * span;
      zoomTo(g.view.t0 + dt, g.view.t1 + dt);
      if (Math.abs(dy) > 6 || yWin) {
        const dv = (dy / plotH) * (g.y1 - g.y0);
        setYWin({ lo: g.y0 + dv, hi: g.y1 + dv });
      }
    } else if (g.mode === "x") {
      const next = span * Math.exp(-dx / 160);
      const mid = (g.view.t0 + g.view.t1) / 2;
      zoomTo(mid - next / 2, mid + next / 2);
    } else if (g.mode === "y") {
      const mid = (g.y0 + g.y1) / 2;
      const half = ((g.y1 - g.y0) / 2) * Math.exp(dy / 160);
      setYWin({ lo: mid - half, hi: mid + half });
    }
  }
  function onUp(e: React.PointerEvent<SVGSVGElement>) {
    const p = local(e);
    pointers.current.delete(e.pointerId);
    const g = gesture.current;
    if (g && !g.moved && g.mode === "pan" && p.x >= PAD.l && p.x <= width - PAD.r) setHover(timeAt(p.x)); // a tap shows the values
    if (pointers.current.size === 0) gesture.current = null;
    else if (g?.mode === "pinch") {
      const [rest] = [...pointers.current.values()] as [{ x: number; y: number }];
      gesture.current = { mode: "pan", x: rest.x, y: rest.y, view, y0, y1, dist: 0, mid: 0, moved: true };
    }
  }
  function zoomSpan(span: number) {
    const end = today ? full.t1 : view.t1;
    zoomTo(end - span, end);
  }
  function shift(dir: number) {
    const span = view.t1 - view.t0;
    zoomTo(view.t0 + dir * span * 0.5, view.t1 + dir * span * 0.5);
  }

  const ticksX = timeTicks(view);
  const ticksY = priceTicks(y0, y1);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {symbols.map((s) => (
          <button key={s} type="button" onClick={() => setSymbol(s)} className={cn("h-9 rounded-full px-4 text-sm", s === symbol ? "bg-accent text-accent-fg" : "text-muted shadow-[var(--shadow-border)] hover:text-fg")}>
            {symbolLabel(s)}
          </button>
        ))}
        <select value={day} onChange={(e) => setDay(e.target.value)} className="h-9 rounded-full bg-surface px-3 text-sm shadow-[var(--shadow-border)]">
          {[...new Set([istDay(), ...(data?.days ?? [])])].map((d) => (
            <option key={d} value={d}>
              {d}
              {d === istDay() ? " (today)" : ""}
            </option>
          ))}
        </select>
        <div className="flex items-center gap-1">
          <ZoomButton onClick={resetView} on={!win && !yWin}>Day</ZoomButton>
          <ZoomButton onClick={() => zoomSpan(60 * MINUTE)}>1h</ZoomButton>
          <ZoomButton onClick={() => zoomSpan(30 * MINUTE)}>30m</ZoomButton>
          <ZoomButton onClick={() => shift(-1)}>◀</ZoomButton>
          <ZoomButton onClick={() => shift(1)}>▶</ZoomButton>
          <ZoomButton onClick={resetView}>Reset</ZoomButton>
        </div>
        <div className="flex items-center gap-1" role="group" aria-label="Timeframe">
          {TFS.map((t) => (
            <ZoomButton key={t} onClick={() => setTf(t)} on={tf === t}>
              {t === "1s" ? "1s/tick" : t}
            </ZoomButton>
          ))}
        </div>
        <label className="flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" checked={showReplay} onChange={(e) => setShowReplay(e.target.checked)} />
          Desk replay
        </label>
        <label className="flex items-center gap-1.5 text-xs text-muted" title="The old desk's 1-minute circles (amber/grey). They come from 1-minute closes on the desk ATM and do not line up with the live crosses.">
          <input type="checkbox" checked={showDesk} onChange={(e) => setShowDesk(e.target.checked)} />
          Old desk circles
        </label>
        <label className="flex items-center gap-1.5 text-xs text-muted" title="Cycle points 1 / 2 / 3 / 4, the live crosses, the angle of expansion, v5 entries and exits and the holding band (paper)">
          <input type="checkbox" checked={showCycles} onChange={(e) => setShowCycles(e.target.checked)} />
          Cycles
        </label>
        <select
          value={strikeView}
          onChange={(e) => setStrikeView(e.target.value as StrikeView)}
          title="Which strike's CE and PE lines to draw. Circles are marked on the desk's ATM only."
          className="h-9 rounded-full bg-surface px-3 text-sm shadow-[var(--shadow-border)]"
        >
          <option value="strategy">{symbol === "NIFTY" ? "Weekly ATM (strategy pair)" : "ATM (strategy pair)"}</option>
          <option value="desk">Desk ATM (old desk)</option>
          <option value="atm">Market ATM (nearest the future)</option>
          <option value="lower">One strike lower (CE ITM / PE OTM)</option>
          <option value="higher">One strike higher (CE OTM / PE ITM)</option>
        </select>
        {today ? (
          <span className={cn("rounded-full bg-surface-2 px-2.5 py-1 text-xs", live.status === "live" ? "text-up" : "text-warn")} data-live-status={live.status}>
            {live.status === "live" ? "Live · streaming" : live.status === "connecting" ? "Live · connecting…" : "Live stream down · polling every 5 s"}
          </span>
        ) : null}
        {today && live.snap ? (
          <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs tabular-nums" data-live-px="1">
            {live.snap.strike} <span className="text-up">CE {money(live.snap.ce?.ltp)}</span> · <span className="text-down">PE {money(live.snap.pe?.ltp)}</span>
          </span>
        ) : null}
        {expiryNote(symbol, live.snap?.expiry || data?.optionExpiry || data?.expiry || "") ? (
          <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs text-muted">{expiryNote(symbol, live.snap?.expiry || data?.optionExpiry || data?.expiry || "")}</span>
        ) : null}
        {secMissing ? <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs text-warn">1 s needs a window of 2 h or less: zoom in</span> : null}
      </div>

      <div ref={box} className="relative rounded-lg bg-surface shadow-[var(--shadow-border)]">
        {error ? <p className="px-4 pt-3 text-xs text-warn" role="status">{error}</p> : null}
        {!data ? <p className="p-4 text-sm text-muted">Loading…</p> : null}
        {data && !steps.length ? (
          <p className="px-4 pt-3 text-xs text-muted">No stored candles for this instrument and day yet. Recording starts with the desk's feed at 09:08 IST.</p>
        ) : null}
        {data ? (
          <svg
            ref={svgRef}
            width={width}
            height={H}
            className="block cursor-grab touch-none select-none active:cursor-grabbing"
            data-testid="circle-svg"
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
            onPointerLeave={(e) => {
              // Touch: the values of a tap stay up after the finger lifts.
              if (e.pointerType !== "mouse") return;
              if (gesture.current) onUp(e);
              else setHover(null);
            }}
          >
            {/* Axis gutters: drag to stretch (price on the left, time at the bottom). */}
            <rect x={0} y={PAD.t} width={PAD.l} height={plotH} fill="transparent" style={{ cursor: "ns-resize" }} />
            <rect x={PAD.l} y={PAD.t + plotH} width={plotW} height={PAD.b} fill="transparent" style={{ cursor: "ew-resize" }} />
            <defs>
              <clipPath id="circle-plot">
                <rect x={PAD.l} y={PAD.t} width={plotW} height={plotH} />
              </clipPath>
              {/* Desk-replay holds: hatched + outlined, so they never look like the solid cycle-speed hold bands. */}
              <pattern id="desk-hatch-ce" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <line x1="0" y1="0" x2="0" y2="6" stroke="var(--color-up)" strokeOpacity="0.35" strokeWidth="1.2" />
              </pattern>
              <pattern id="desk-hatch-pe" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <line x1="0" y1="0" x2="0" y2="6" stroke="var(--color-down)" strokeOpacity="0.35" strokeWidth="1.2" />
              </pattern>
            </defs>
            {ticksY.map((v) => (
              <g key={`y${v}`}>
                <line x1={PAD.l} x2={width - PAD.r} y1={y(v)} y2={y(v)} stroke="var(--color-border)" />
                <text x={PAD.l - 6} y={y(v) + 3} textAnchor="end" fontSize="10" fill="var(--color-subtle)">{v.toFixed(0)}</text>
              </g>
            ))}
            {ticksX.map((t) => (
              <text key={`x${t}`} x={x(t)} y={H - 8} textAnchor="middle" fontSize="10" fill="var(--color-subtle)">{hm(t)}</text>
            ))}
            <g clipPath="url(#circle-plot)">
              {showReplay
                ? replay.map((t) => (
                    <rect key={`r${t.id}`} x={x(t.entryTs)} y={PAD.t} width={Math.max(1, x(t.exitTs ?? (today && data ? Math.min(view.t1, data.serverNow) : view.t1)) - x(t.entryTs))} height={plotH}
                      fill={t.buy.type === "CE" ? "url(#desk-hatch-ce)" : "url(#desk-hatch-pe)"} stroke={t.buy.type === "CE" ? "var(--color-up)" : "var(--color-down)"}
                      strokeOpacity="0.45" strokeDasharray="4 3" data-desk-hold={t.id} />
                  ))
                : null}
              {cycleTrades.map((t) => (
                <rect key={`cb${t.id}`} x={x(t.entryTs)} y={PAD.t} width={Math.max(1, x(t.exitTs ?? nowEdge) - x(t.entryTs))} height={plotH}
                  fill={t.kind === "CE" ? "var(--color-up)" : "var(--color-down)"} fillOpacity={t.exitTs == null ? 0.2 : 0.14} data-cycle-hold={t.id} />
              ))}
              {cyclePoints(cycleCycles, view, (t) => strikeAt(drawSteps, t)).map((m) => (
                <g key={`cp${m.key}`} data-cycle-point={m.label}>
                  <title>{m.title}</title>
                  <line x1={x(m.t)} x2={x(m.t)} y1={PAD.t} y2={PAD.t + plotH} stroke={m.small ? "var(--color-subtle)" : m.label === "2/3" ? "var(--color-warn)" : "var(--color-fg)"}
                    strokeOpacity={m.small ? 0.45 : 0.7} strokeDasharray={m.label === "2/3" ? "2 3" : "5 3"} />
                  <text x={x(m.t) + 3} y={PAD.t + plotH - 4} fontSize="10" fontWeight="600" fill={m.small ? "var(--color-subtle)" : m.label === "2/3" ? "var(--color-warn)" : "var(--color-fg)"}>
                    {m.label}{m.strikeNote ? ` @${m.strikeNote}` : ""}
                  </text>
                </g>
              ))}
              {lines.strikeMarks.map((m) => (
                <g key={`s${m.t}`} data-strike-switch={m.strike}>
                  {markText.has(m.t) ? <text x={x(m.t) + 4} y={PAD.t + 10} fontSize="10" fill="var(--color-muted)">@{m.strike}</text> : null}
                </g>
              ))}
              {drawn.ce.map((seg, i) => (seg.length > 1 ? <path key={`c${i}`} d={path(seg)} stroke="var(--color-up)" strokeWidth={1.6} fill="none" data-ltp-line="ce" /> : seg.length ? <circle key={`c${i}`} cx={x(seg[0]!.t)} cy={y(seg[0]!.v)} r="2" fill="var(--color-up)" /> : null))}
              {drawn.pe.map((seg, i) => (seg.length > 1 ? <path key={`p${i}`} d={path(seg)} stroke="var(--color-down)" strokeWidth={1.6} fill="none" data-ltp-line="pe" /> : seg.length ? <circle key={`p${i}`} cx={x(seg[0]!.t)} cy={y(seg[0]!.v)} r="2" fill="var(--color-down)" /> : null))}
              {tail ? (
                <g>
                  {/* Latest CE / PE LTP: a dot and its value only (no straight tail line). */}
                  {tail.ce != null ? <circle cx={x(tail.t)} cy={y(tail.ce)} r="3" fill="var(--color-up)" /> : null}
                  {tail.pe != null ? <circle cx={x(tail.t)} cy={y(tail.pe)} r="3" fill="var(--color-down)" /> : null}
                  {tail.ce != null ? <text x={x(tail.t) + 5} y={y(tail.ce) - 4} fontSize="10" fill="var(--color-up)">{tail.ce.toFixed(2)}</text> : null}
                  {tail.pe != null ? <text x={x(tail.t) + 5} y={y(tail.pe) + 11} fontSize="10" fill="var(--color-down)">{tail.pe.toFixed(2)}</text> : null}
                </g>
              ) : null}
              {circles.map((c) => <CircleMark key={c.id} c={c} x={x(c.t)} y={y(c.price)} right={width - PAD.r} label={circleText.has(c.id)} />)}
              {paper.map((t) => (
                <g key={`pt${t.id}`}>
                  <title>{`${t.kind} ${t.strike} · circle ${t.circleTs ? clock(t.circleTs) : "?"} · buy ${clock(t.entryTs)} @ ${money(t.entry)}${t.exitTs ? ` · sell ${clock(t.exitTs)} @ ${money(t.exit)}` : ""}`}</title>
                  <path d={tri(x(t.entryTs), y(t.entry), true)} fill="var(--color-fg)" />
                  {t.exitTs != null && t.exit != null ? (
                    <>
                      <line x1={x(t.entryTs)} y1={y(t.entry)} x2={x(t.exitTs)} y2={y(t.exit)} stroke="var(--color-fg)" strokeOpacity="0.5" strokeDasharray="3 3" />
                      <path d={tri(x(t.exitTs), y(t.exit), false)} fill="var(--color-fg)" />
                    </>
                  ) : null}
                </g>
              ))}
              {cycleTrades.map((t) => {
                // At the exact tick: time and LTP (the marker sits on the line); the fill (bid/ask) is in the title.
                const ein = t.entryLtp ?? t.entryFill;
                const eout = t.exitLtp ?? t.exitFill;
                const inTag = t.entryPoint === "3" ? "3 in" : t.entryPoint ? `${t.entryPoint} in` : `${t.leg} in`;
                const outTag = t.exitPoint === "2" ? "2 out" : t.exitPoint ? `${t.exitPoint} out` : `${t.leg} out`;
                return (
                  <g key={`cm${t.id}`} data-cycle-trade={t.ruleVer ?? ""}>
                    <title>{`paper ${t.ruleVer ?? ""} ${t.kind} ${t.strike} · entry (point ${t.entryPoint ?? "?"}) ${clock(t.entryTs)} LTP ${money(t.entryLtp)} fill ${money(t.entryFill)}${t.exitTs ? ` · exit (point ${t.exitPoint ?? "?"}) ${clock(t.exitTs)} LTP ${money(t.exitLtp)} fill ${money(t.exitFill)} (${t.exitWhy ?? ""}) · real ₹${t.pnlReal?.toFixed(0) ?? "–"} · app ₹${t.pnlApp?.toFixed(0) ?? "–"}` : " · holding"}`}</title>
                    {ein != null ? <path d={tri(x(t.entryTs), y(ein), true)} fill="var(--color-up)" stroke="var(--color-bg)" strokeWidth="1" data-cycle-entry={t.entryPoint ?? ""} /> : null}
                    {ein != null && width >= 640 ? <text x={x(t.entryTs) + 7} y={y(ein) + 14} fontSize="9" fill="var(--color-up)">{inTag}</text> : null}
                    {t.exitTs != null && eout != null ? (
                      <>
                        {ein != null ? <line x1={x(t.entryTs)} y1={y(ein)} x2={x(t.exitTs)} y2={y(eout)} stroke="var(--color-fg)" strokeOpacity="0.5" strokeWidth="1.2" strokeDasharray="3 3" /> : null}
                        <path d={tri(x(t.exitTs), y(eout), false)} fill={t.exitPoint === "escape" || t.exitPoint === "stop" ? "var(--color-warn)" : "var(--color-down)"} stroke="var(--color-bg)" strokeWidth="1" data-cycle-exit={t.exitPoint ?? ""} />
                        {width >= 640 ? <text x={x(t.exitTs) + 7} y={y(eout) - 8} fontSize="9" fill={t.exitPoint === "escape" || t.exitPoint === "stop" ? "var(--color-warn)" : "var(--color-down)"}>{outTag}</text> : null}
                      </>
                    ) : null}
                  </g>
                );
              })}
              {marks5.crosses.map((m) => (
                <g key={m.key} data-cross-mark="1">
                  <title>{m.title}</title>
                  <path d={`M${x(m.t) - 4},${y(m.px) - 4} L${x(m.t) + 4},${y(m.px) + 4} M${x(m.t) - 4},${y(m.px) + 4} L${x(m.t) + 4},${y(m.px) - 4}`} stroke="var(--color-fg)" strokeWidth="1.8" />
                </g>
              ))}
              {marks5.peaks.map((m) => (
                <g key={m.key} data-peak-mark="1">
                  <title>{m.title}</title>
                  <line x1={x(m.t)} x2={x(m.t)} y1={y(m.top)} y2={y(m.bot)} stroke="var(--color-warn)" strokeOpacity="0.8" strokeWidth="1.2" />
                  <circle cx={x(m.t)} cy={y(m.top)} r="3.5" fill="var(--color-warn)" />
                  <circle cx={x(m.t)} cy={y(m.bot)} r="3.5" fill="var(--color-warn)" />
                  <text x={x(m.t) - 9} y={y(m.top) + 3} fontSize="9" fontWeight="700" fill="var(--color-warn)" textAnchor="end">2</text>
                  <text x={x(m.t) - 9} y={y(m.bot) + 3} fontSize="9" fontWeight="700" fill="var(--color-warn)" textAnchor="end">3</text>
                  {m.label && angleText.has(m.key) ? <text x={x(m.t) + 5} y={y(m.top) - 6} fontSize="10" fill="var(--color-warn)" data-angle-label="1">{m.label}</text> : null}
                </g>
              ))}
              {fills.map((f) => {
                const at = (f.fillTs ?? f.seenTs)!;
                return <path key={`f${f.orderId}`} d={diamond(x(at), y(f.avgPrice!))} fill="var(--color-warn)" stroke="var(--color-bg)" strokeWidth="1" />;
              })}
              {hover != null ? <line x1={x(hover)} x2={x(hover)} y1={PAD.t} y2={PAD.t + plotH} stroke="var(--color-border-strong)" /> : null}
            </g>
          </svg>
        ) : null}
        {hoverStep ? (
          <div className="pointer-events-none absolute top-2 right-3 rounded-md bg-bg/90 px-2.5 py-1.5 text-xs shadow-[var(--shadow-border)]">
            <p className="text-muted">{clock(hoverStep.t)} close · ATM {hoverStep.strike}</p>
            <p>
              <span className="text-up">CE {money(hoverStep.ce)}</span> · <span className="text-down">PE {money(hoverStep.pe)}</span> · gap{" "}
              {hoverStep.ce != null && hoverStep.pe != null ? signed(hoverStep.ce - hoverStep.pe) : "–"}
            </p>
          </div>
        ) : null}
      </div>

      <Legend tune={data?.tune} frame={data?.frame} history={data?.history} cut={data?.cut} server={!!model?.server} breadth={data?.symbol === "NIFTY" ? undefined : data?.breadth} skipped={data?.replay?.skipped} />

      <TradesByCircle
        trades={data?.allTrades ?? []}
        symbols={symbols}
        filter={tradeFilter}
        setFilter={setTradeFilter}
        onPick={(sym, from, to) => {
          if (sym !== symbol) setSymbol(sym);
          else zoomTo(from, to);
        }}
      />

      <section className="space-y-2">
        <h2 className="text-sm font-medium">Paper vs Dhan, trade by trade</h2>
        {model?.checks.length ? (
          <div className="overflow-x-auto rounded-lg shadow-[var(--shadow-border)]">
            <table className="w-full min-w-[760px] text-xs">
              <thead className="text-left text-muted">
                <tr className="border-b border-border">
                  <th className="p-2">Trade</th>
                  <th className="p-2">Circle</th>
                  <th className="p-2">Paper buy</th>
                  <th className="p-2">Dhan buy</th>
                  <th className="p-2">Paper sell</th>
                  <th className="p-2">Dhan sell</th>
                  <th className="p-2">Check</th>
                </tr>
              </thead>
              <tbody>
                {model.checks.map((row) => (
                  <CheckRow key={row.trade.id} row={row} onPick={() => zoomTo(row.trade.entryTs - 12 * MINUTE, (row.trade.exitTs ?? row.trade.entryTs) + 12 * MINUTE)} />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-xs text-muted">No paper trades stored for this day.</p>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium">Circles ({model?.circles.length ?? 0})</h2>
        <ul className="divide-y divide-border rounded-lg text-xs shadow-[var(--shadow-border)]">
          {(model?.circles ?? []).map((c) => (
            <li key={c.id}>
              <button type="button" className="flex w-full flex-wrap items-start gap-x-3 gap-y-0.5 p-2 text-left hover:bg-surface-2" onClick={() => zoomTo(c.crossT - 15 * MINUTE, c.crossT + 15 * MINUTE)}>
                <span className="w-16 shrink-0 tabular-nums">{clock(c.t)}</span>
                <span className="w-24 shrink-0">{c.strike} {c.side ?? "–"}</span>
                <StatusChip status={c.status} />
                <span className="basis-full text-muted sm:basis-0 sm:grow">{c.note}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/** "Weekly · exp 15 Dec" for NIFTY, "Monthly · exp 29 Dec" for stocks. */
function expiryNote(symbol: string, expiry: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return "";
  const [, m, d] = expiry.split("-").map(Number) as [number, number, number];
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1];
  return `${symbol === "NIFTY" ? "Weekly" : "Monthly"} · exp ${d} ${mon}`;
}

function symbolLabel(s: string): string {
  return s === "NIFTY" ? "Nifty" : s === "BANKNIFTY" ? "Bank Nifty" : s === "BHARTIARTL" ? "Airtel" : s;
}

/** 5m / 15m: keep the last close of each bucket (buckets counted from 09:15). */
function resample(segs: Pt[][], ms: number, open: number): Pt[][] {
  return segs.map((seg) => {
    const out: Pt[] = [];
    let key = Number.NaN;
    for (const p of seg) {
      const k = Math.floor((p.t - open - 1) / ms);
      if (k === key) out[out.length - 1] = p;
      else out.push(p);
      key = k;
    }
    return out;
  });
}

/** Paper trades of the day, grouped by the circle (instrument, strike, circle time) that triggered them. */
function TradesByCircle(props: {
  trades: NonNullable<CircleDay["allTrades"]>;
  symbols: string[];
  filter: string;
  setFilter: (v: string) => void;
  onPick: (symbol: string, from: number, to: number) => void;
}) {
  const shown = props.filter === "ALL" ? props.trades : props.trades.filter((t) => t.symbol === props.filter);
  const groups = groupByCircle(shown);
  const total = groups.reduce((sum, g) => sum + g.pnl, 0);
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-medium">Paper trades by circle ({groups.length})</h2>
        <select value={props.filter} onChange={(e) => props.setFilter(e.target.value)} className="h-8 rounded-full bg-surface px-3 text-xs shadow-[var(--shadow-border)]">
          <option value="ALL">All instruments</option>
          {props.symbols.map((s) => (
            <option key={s} value={s}>{symbolLabel(s)}</option>
          ))}
        </select>
        <span className={cn("text-xs tabular-nums", total >= 0 ? "text-up" : "text-down")}>Closed P&L {signed(total, 0)}</span>
        <span className="text-xs text-muted">Real orders only for instruments switched ON in Settings.</span>
      </div>
      {groups.length ? (
        <ul className="divide-y divide-border rounded-lg text-xs shadow-[var(--shadow-border)]">
          {groups.map((g) => (
            <li key={g.key}>
              <button
                type="button"
                className="flex w-full flex-wrap items-start gap-x-3 gap-y-0.5 p-2 text-left hover:bg-surface-2"
                onClick={() => props.onPick(g.symbol, g.circleTs - 15 * MINUTE, Math.max(...g.trades.map((t) => t.exitTs ?? t.entryTs)) + 15 * MINUTE)}
              >
                <span className="w-20 shrink-0 tabular-nums">◯ {clock(g.circleTs)}</span>
                <span className="w-32 shrink-0">{symbolLabel(g.symbol)} {g.strike}</span>
                <span className="grow">
                  {g.trades.map((t) => (
                    <span key={t.id} className="mr-3 inline-block tabular-nums">
                      {t.kind} buy {clock(t.entryTs)} @ {money(t.entry)}
                      {t.exitTs ? ` → sell ${clock(t.exitTs)} @ ${money(t.exit)} (${t.exitWhy ?? ""})` : " · open"}
                      {t.peak != null ? <span className="text-muted"> · peak {money(t.peak)}{t.exit != null ? ` (exit ${signed(t.exit - t.peak, 2)})` : ""}</span> : null}
                      {t.pnl != null ? <span className={t.pnl >= 0 ? "text-up" : "text-down"}> {signed(t.pnl, 0)}</span> : null}
                    </span>
                  ))}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted">No paper trades for this day{props.filter === "ALL" ? "" : ` on ${symbolLabel(props.filter)}`}.</p>
      )}
    </section>
  );
}

type StrikeView = "strategy" | "desk" | "atm" | "lower" | "higher";
const STRIKE_OFFSET: Record<Exclude<StrikeView, "desk" | "strategy">, number> = { atm: 0, lower: -1, higher: 1 };

function buildLines(steps: Step[], byId: Map<string, TapeLeg>, view: Win) {
  const { ce, pe, joins, marks } = atmLines(steps);
  const ceSec: Pt[][] = [];
  const peSec: Pt[][] = [];
  let last = "";
  for (const step of steps) {
    const key = `${step.ceId}|${step.peId}`;
    if (key !== last) {
      for (const out of [ceSec, peSec]) out.push([]);
      last = key;
    }
    const m = step.t - MINUTE;
    if (m < view.t0 - MINUTE || m > view.t1) continue;
    const put = (slots: (number | null)[] | null | undefined, out: Pt[][]) => {
      if (!slots) return;
      slots.forEach((v, i) => {
        if (v != null) out[out.length - 1]!.push({ t: m + (i + 1) * 1000, v });
      });
    };
    const ce = byId.get(step.ceId)?.minutes.find((r) => r.t === m);
    const pe = byId.get(step.peId)?.minutes.find((r) => r.t === m);
    put(ce?.px, ceSec);
    put(pe?.px, peSec);
  }
  return { ce, pe, ceSec, peSec, joins, strikeMarks: marks };
}


/** One CE and one PE LTP line per ATM strike run: the stored 1-second prices of each minute, or that minute's close
 *  when no 1-second price is stored for it. A new strike (or a gap over 3 minutes) starts a new segment, so the line
 *  breaks at a strike change instead of jumping across. */
function ltpLines(steps: Step[], byId: Map<string, TapeLeg>): { ce: Pt[][]; pe: Pt[][] } {
  const ce: Pt[][] = [];
  const pe: Pt[][] = [];
  const rows = new Map<string, Map<number, TapeLeg["minutes"][number]>>();
  const rowOf = (id: string, t: number) => {
    let m = rows.get(id);
    if (!m) {
      m = new Map((byId.get(id)?.minutes ?? []).map((r) => [r.t, r]));
      rows.set(id, m);
    }
    return m.get(t);
  };
  let lastKey = "";
  let lastT = 0;
  for (const step of steps) {
    const key = `${step.ceId}|${step.peId}`;
    if (key !== lastKey || (lastT > 0 && step.t - lastT > 3 * MINUTE)) {
      ce.push([]);
      pe.push([]);
      lastKey = key;
    }
    lastT = step.t;
    const m = step.t - MINUTE;
    const put = (id: string, close: number | null, out: Pt[][]) => {
      const seg = out[out.length - 1]!;
      const slots = rowOf(id, m)?.px;
      let any = false;
      if (slots) {
        slots.forEach((v, i) => {
          if (v != null) {
            seg.push({ t: m + (i + 1) * 1000, v });
            any = true;
          }
        });
      }
      if (!any && close != null) seg.push({ t: step.t, v: close });
    };
    put(step.ceId, step.ce, ce);
    put(step.peId, step.pe, pe);
  }
  return { ce: ce.filter((s) => s.length), pe: pe.filter((s) => s.length) };
}

function nearestStep(steps: Step[], t: number): Step | null {
  let best: Step | null = null;
  for (const step of steps) if (!best || Math.abs(step.t - t) < Math.abs(best.t - t)) best = step;
  return best;
}

function timeTicks(view: Win): number[] {
  const span = view.t1 - view.t0;
  const step = span > 4 * 3600_000 ? 60 * MINUTE : span > 90 * MINUTE ? 30 * MINUTE : span > 40 * MINUTE ? 10 * MINUTE : 5 * MINUTE;
  const out: number[] = [];
  for (let t = Math.ceil(view.t0 / step) * step; t <= view.t1; t += step) out.push(t);
  return out;
}

function priceTicks(lo: number, hi: number): number[] {
  const raw = (hi - lo) / 5;
  const mag = 10 ** Math.floor(Math.log10(Math.max(raw, 0.01)));
  const step = [1, 2, 5, 10].map((k) => k * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(v);
  return out;
}

function tri(cx: number, cy: number, up: boolean): string {
  const s = 6;
  return up ? `M${cx},${cy - s} L${cx + s},${cy + s} L${cx - s},${cy + s} Z` : `M${cx},${cy + s} L${cx + s},${cy - s} L${cx - s},${cy - s} Z`;
}

function diamond(cx: number, cy: number): string {
  const s = 5.5;
  return `M${cx},${cy - s} L${cx + s},${cy} L${cx},${cy + s} L${cx - s},${cy} Z`;
}

/** Labels that would overlap an earlier one are left out (the mark stays; hover/tap still zooms). */
function placeLabels<T>(items: T[], box: (item: T) => { x: number; y: number; w: number; h: number } | null): Set<T> {
  const placed: { x: number; y: number; w: number; h: number }[] = [];
  const shown = new Set<T>();
  for (const item of items) {
    const b = box(item);
    if (!b) continue;
    if (placed.some((p) => b.x < p.x + p.w && p.x < b.x + b.w && b.y < p.y + p.h && p.y < b.y + b.h)) continue;
    placed.push(b);
    shown.add(item);
  }
  return shown;
}

function CircleMark({ c, x, y, right, label = true }: { c: Circle; x: number; y: number; right: number; label?: boolean }) {
  const color = c.status === "entered" ? "var(--color-accent)" : c.status === "confirmed" ? "var(--color-warn)" : "var(--color-subtle)";
  const big = c.status === "entered" || c.status === "confirmed";
  return (
    <g>
      <circle cx={x} cy={y} r={big ? 7 : 4.5} fill="none" stroke={color} strokeWidth={big ? 2.2 : 1.4} />
      {big && label ? (
        <text x={x + 150 > right ? x - 9 : x + 9} y={y - 9} textAnchor={x + 150 > right ? "end" : "start"} fontSize="10" fill="var(--color-fg)">
          {clock(c.t)} {c.strike} CE/PE {c.price.toFixed(2)}
        </text>
      ) : null}
    </g>
  );
}

function ZoomButton({ children, onClick, on }: { children: React.ReactNode; onClick: () => void; on?: boolean }) {
  return (
    <button type="button" onClick={onClick} className={cn("h-9 min-w-9 rounded-full px-3 text-sm", on ? "bg-surface-2 text-fg" : "text-muted shadow-[var(--shadow-border)] hover:text-fg")}>
      {children}
    </button>
  );
}

function StatusChip({ status }: { status: Circle["status"] }) {
  const label = { entered: "Entered", confirmed: "Confirmed, not taken", weak: "Gap too small", faded: "Swapped back", mixed: "No rising leg" }[status];
  return (
    <span className={cn("w-36 shrink-0", status === "entered" ? "text-fg" : status === "confirmed" ? "text-warn" : "text-muted")}>{label}</span>
  );
}

function CheckRow({ row, onPick }: { row: Check; onPick: () => void }) {
  const t = row.trade;
  const verdict = { ok: "On the circle", late: "Late fill", "no-live": "No Dhan order", "no-circle": "No circle" }[row.verdict];
  return (
    <tr className="cursor-pointer border-b border-border last:border-0 hover:bg-surface-2" onClick={onPick} title={row.note}>
      <td className="p-2 whitespace-nowrap">
        <span className={t.kind === "CE" ? "text-up" : "text-down"}>{t.strike} {t.kind}</span>
        <span className="text-muted"> · {t.exitWhy ?? t.status}</span>
      </td>
      <td className="p-2 whitespace-nowrap">{row.circle ? `${clock(row.circle.t)} → ${clock(row.circle.confirmT!)}` : "–"}</td>
      <td className="p-2 whitespace-nowrap tabular-nums">{clock(t.entryTs)} @ {money(t.entry)}</td>
      <td className="p-2 whitespace-nowrap tabular-nums">
        {row.buy ? (
          <>
            {clock((row.buy.fillTs ?? row.buy.seenTs ?? row.buy.placedTs)!)} @ {money(row.buy.avgPrice)}
            <span className="text-muted"> ({signed(row.buyLagS, 0, "s")}, {signed(row.buySlip)}) #{row.buy.orderId}</span>
          </>
        ) : (
          "–"
        )}
      </td>
      <td className="p-2 whitespace-nowrap tabular-nums">{t.exitTs != null ? `${clock(t.exitTs)} @ ${money(t.exit)}` : "open"}</td>
      <td className="p-2 whitespace-nowrap tabular-nums">
        {row.sell ? (
          <>
            {clock((row.sell.fillTs ?? row.sell.seenTs ?? row.sell.placedTs)!)} @ {money(row.sell.avgPrice)}
            <span className="text-muted"> ({signed(row.sellLagS, 0, "s")}, {signed(row.sellSlip)}) #{row.sell.orderId}</span>
          </>
        ) : (
          "–"
        )}
      </td>
      <td className={cn("p-2 whitespace-nowrap", row.verdict === "ok" ? "text-up" : row.verdict === "late" ? "text-warn" : "text-muted")}>{verdict}</td>
    </tr>
  );
}

function Legend({ tune, frame, history, cut, server, breadth, skipped }: { tune?: CircleDay["tune"]; frame?: CircleDay["frame"]; history?: CircleDay["history"]; cut?: CircleDay["cut"]; server?: boolean; breadth?: CircleDay["breadth"]; skipped?: NonNullable<CircleDay["replay"]>["skipped"] }) {
  const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const exit = tune?.exit;
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted">
      <span><span className="text-up">━</span> CE · <span className="text-down">━</span> PE of the strategy pair (NIFTY: weekly ATM by CE/PE parity; stocks: the ATM nearest the future) · LTP only: 1-second prices (1 s / 1m) or one point per bar (5m / 15m), live end streamed · the line breaks at an ATM strike change, marked @strike</span>
      <span>
        Cycle-speed v5 (paper): <span className="text-fg">×</span> live cross (point 1, where CE = PE) · <span className="text-warn">● 2</span> top leg and <span className="text-warn">● 3</span> bottom leg at the cycle's max expansion (confirmed live once the gap has shrunk by θ = 6 × the pair's live noise) · <span className="text-warn">∠°</span> angle of expansion (gap widening in % of premium per minute; 10 %/min = 45°; tap for slopes) · <span className="text-fg">┆4/1</span> next cross · <span className="text-up">▲ 3 in</span> buy the bottom leg at point 3 · <span className="text-down">▼ 2 out</span> sell it at the next cycle's point 2 (and buy that cycle's bottom leg) · ▼ flat at 15:15 · solid band = holding (green CE, red PE) · @strike when the cycle runs on another strike than the lines · small cycle in grey
      </span>
      <span>Wheel or pinch: zoom · drag: pan · drag the price or time axis: stretch · Reset</span>
      <span>Old desk (off by default): ◯ circle <span className="text-fg">bright</span> entered · <span className="text-warn">amber</span> confirmed, not taken · grey no entry; hatched = its replay holds</span>
      <span>▲▼ paper buy / sell · <span className="text-warn">◆</span> Dhan fill (price, exchange time)</span>
      <span>Shaded: desk replay of these candles</span>
      {tune ? (
        <span>
          Rule: {frame === "close" ? "confirmed 1m close" : `frame ${frame}`}, gap ≥ max(₹{tune.minGap}, {tune.minGapPct}%), {tune.confirmBars} close{tune.confirmBars > 1 ? "s" : ""}
          {exit
            ? exit.mode === "dyn"
              ? ` · exit: stop ${exit.dyn?.kInit ?? "?"}× the contract's own 1-minute noise below entry until it is ${exit.dyn?.armK ?? "?"}× noise up, then sell when the LTP is ${exit.dyn?.k ?? "?"}× noise back from its peak (each distance ${exit.dyn?.floorPct ?? "?"}–${exit.dyn?.capPct ?? "?"}% of premium)${exit.dyn?.lockAt ? `, never below costs once ${exit.dyn.lockAt}× costs up` : ""}`
              : exit.mode === "watch"
                ? ` · exit: lead gives back max(₹${exit.giveMin}${exit.giveMinPct ? `, ${exit.giveMinPct}% of premium` : ""}, ${exit.givePct}% of gain) from its peak`
                : " · exit: turned (old rule)"
            : ""}
          {cut ? ` · entries ${hhmm(cut.firstEntry ?? 555)}–${hhmm(cut.lastEntry)}, square-off ${hhmm(cut.flat)}` : ""}
          {server ? " · replay with 1 s prices (server)" : " · replay on closes"}
        </span>
      ) : null}
      {breadth?.mode === "contra" ? (
        <span className="text-warn">
          Isolated-cross gate ON: a circle is skipped (paper entry only) when more than {Math.round(breadth.maxAligned * 100)}% of the other Nifty 50 stocks' futures moved the same way over the last {breadth.mins} min.{" "}
          {skipped?.length
            ? `Skipped today: ${skipped.map((s) => `${clock(s.t)} ${s.side} ${s.strike} (${s.aligned}/${s.all} moved the same way)`).join(" · ")}`
            : server
              ? "No circle skipped on this day."
              : ""}
        </span>
      ) : null}
      {history ? (
        <span>
          History {history.enabled ? "recording" : "off"} · keeps {history.keepDays} days{history.queued ? ` · ${history.queued} min queued` : ""}
          {history.dropped ? ` · ${history.dropped} min dropped` : ""}
        </span>
      ) : null}
    </div>
  );
}

