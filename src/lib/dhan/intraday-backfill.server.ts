/**
 * Server-side rate-limited Dhan 1-minute intraday backfill for NIFTY days/strikes missing 1-second tick history.
 * Uses Dhan's /charts/intraday (interval "1") paced through the shared "data" lane and caches in memory per (day, securityId).
 * Never fabricates 1-second px[] arrays: every backfilled minute carries px: null so the chart renders honest 1-minute bars.
 */
import { dhan } from "./client";
import { paced } from "./pace";
import { loadNiftyWeeklyChain } from "./cycle-speed.server";
import { mintAccessToken, readDhanEnv } from "./dhan-auth.server";
import { istClock } from "../market/hours";
import { inCashSession } from "./day-tape";
import { pickExpiry } from "./week";
import type { TapeLeg } from "./circle-chart";

type CacheEntry = { at: number; legs: TapeLeg[] };
const cache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 10 * 60_000;

async function fetchOneMin(creds: { clientId: string; accessToken: string }, securityId: string, day: string): Promise<{ t: number; close: number; px: null; bid: null; ask: null }[]> {
  try {
    const data = await paced("data", () =>
      dhan<{ close?: number[]; timestamp?: number[] }>(creds, "/charts/intraday", {
        method: "POST",
        retry429: true,
        body: {
          securityId,
          exchangeSegment: "NSE_FNO",
          instrument: "OPTIDX",
          interval: "1",
          oi: false,
          fromDate: `${day} 09:15:00`,
          toDate: `${day} 15:30:00`,
        },
      }),
    );
    const closes = data.close ?? [];
    const out: { t: number; close: number; px: null; bid: null; ask: null }[] = [];
    for (let i = 0; i < closes.length; i++) {
      const close = closes[i] ?? 0;
      const ts = (data.timestamp?.[i] ?? 0) * 1000;
      if (!(close > 0) || ts < 1_000_000_000_000) continue;
      const t = Math.floor(ts / 60_000) * 60_000;
      if (!inCashSession(t) || istClock(new Date(t)).date !== day) continue;
      out.push({ t, close, px: null, bid: null, ask: null });
    }
    return out;
  } catch {
    return [];
  }
}

/** Backfill 1-minute option closes for a NIFTY expiry-week day when 1s tick_minute data is absent.
 *  Rate-limited and cached; returns [] cleanly if credentials or chain are unavailable. */
export async function backfillNiftyDay1m(day: string, expiryHint?: string, centerStrike?: number | null): Promise<TapeLeg[]> {
  const key = `${day}|${expiryHint ?? ""}|${centerStrike ?? ""}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.legs;
  const env = readDhanEnv();
  if (!env) return [];
  const accessToken = await mintAccessToken(env).catch(() => null);
  if (!accessToken) return [];
  const creds = { clientId: env.clientId, accessToken };
  try {
    const expiry = expiryHint || pickExpiry([day], day) || "";
    if (!expiry) return [];
    const chain = await loadNiftyWeeklyChain(expiry);
    if (!chain.length) return [];
    const strikes = [...new Set(chain.map((r) => r.strike))].sort((a, b) => a - b);
    const mid = centerStrike && centerStrike > 0 ? centerStrike : strikes[Math.floor(strikes.length / 2)]!;
    const wanted = strikes.filter((k) => Math.abs(k - mid) <= 150).slice(0, 7);
    const legs: TapeLeg[] = [];
    for (const strike of wanted) {
      const row = chain.find((r) => r.strike === strike);
      if (!row?.ce || !row?.pe) continue;
      const [ceMins, peMins] = await Promise.all([
        fetchOneMin(creds, row.ce, day),
        fetchOneMin(creds, row.pe, day),
      ]);
      if (ceMins.length) legs.push({ securityId: row.ce, kind: "CE", strike, minutes: ceMins, watch: false });
      if (peMins.length) legs.push({ securityId: row.pe, kind: "PE", strike, minutes: peMins, watch: false });
    }
    cache.set(key, { at: Date.now(), legs });
    return legs;
  } catch {
    return [];
  }
}
