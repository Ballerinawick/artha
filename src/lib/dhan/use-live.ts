import { useEffect, useRef, useState } from "react";
import type { LiveGapSnap } from "./cycle-v5";

/** One live message from /api/live: the strategy's pair and only its CE and PE prices. */
export type LiveSnap = {
  symbol: string; t: number; strike: number; atmStrike?: number; expiry: string;
  ce: { id: string; ltp: number; bid: number | null; ask: number | null; vol?: number | null; t: number } | null;
  pe: { id: string; ltp: number; bid: number | null; ask: number | null; vol?: number | null; t: number } | null;
  gap?: LiveGapSnap | null;
};
export type LiveStatus = "off" | "connecting" | "live" | "down";
export type LivePoint = { t: number; strike: number; ce: number | null; pe: number | null };

/** Down after this long without a message or a ping (the server pings every 15 s). */
const SILENT_MS = 35_000;
const MAX_POINTS = 4000;

/**
 * Live CE/PE prices over Server-Sent Events. EventSource reconnects by itself; when the stream is down
 * (an error, or silence > 35 s) the status says so and the page falls back to polling until it is back.
 * `onMark` runs when a paper trade or cycle of the symbol changed (reload the marks).
 */
export function useLiveStream(symbol: string, enabled: boolean, onMark: () => void, ms = 500, strike: number | null = null) {
  const [snap, setSnap] = useState<LiveSnap | null>(null);
  const [status, setStatus] = useState<LiveStatus>("off");
  const [points, setPoints] = useState<LivePoint[]>([]);
  const markRef = useRef(onMark);
  markRef.current = onMark;
  useEffect(() => {
    setSnap(null);
    setPoints([]);
    if (!enabled || typeof window === "undefined" || typeof EventSource === "undefined") {
      setStatus(enabled ? "down" : "off");
      return;
    }
    let es: EventSource | null = null;
    let heard = Date.now();
    let closed = false;
    let retry = 0;
    const open = () => {
      if (closed) return;
      setStatus((s) => (s === "live" ? s : "connecting"));
      const q = strike != null && strike > 0 ? `&strike=${strike}` : "";
      es = new EventSource(`/api/live?symbol=${encodeURIComponent(symbol)}&ms=${ms}${q}`);
      es.onopen = () => { heard = Date.now(); setStatus("live"); };
      es.addEventListener("px", (e) => {
        heard = Date.now();
        setStatus("live");
        try {
          const s = JSON.parse((e as MessageEvent).data) as LiveSnap;
          setSnap(s);
          const at = Math.max(s.ce?.t ?? 0, s.pe?.t ?? 0) || s.t;
          setPoints((cur) => {
            const next = cur.length && cur[cur.length - 1]!.strike !== s.strike ? [] : cur.slice(cur.length >= MAX_POINTS ? 1 : 0);
            next.push({ t: at, strike: s.strike, ce: s.ce?.ltp ?? null, pe: s.pe?.ltp ?? null });
            return next;
          });
        } catch { /* a bad frame */ }
      });
      es.addEventListener("mark", () => { heard = Date.now(); markRef.current(); });
      es.addEventListener("ping", () => { heard = Date.now(); });
      es.onmessage = () => { heard = Date.now(); };
      es.onerror = () => {
        setStatus("down");
        // The browser retries on its own unless the server refused (closed state): reopen with backoff then.
        if (es && es.readyState === EventSource.CLOSED) {
          es.close();
          retry = Math.min(retry + 1, 6);
          window.setTimeout(open, 1000 * 2 ** retry);
        }
      };
    };
    open();
    const watch = window.setInterval(() => {
      if (Date.now() - heard > SILENT_MS) {
        setStatus("down");
        es?.close();
        heard = Date.now();
        open();
      }
    }, 5000);
    // The server sends a "ping" event every 15 s, so silence beyond 35 s means the stream is really gone.
    return () => {
      closed = true;
      window.clearInterval(watch);
      es?.close();
    };
  }, [symbol, enabled, ms, strike]);
  return { snap, status, points };
}
