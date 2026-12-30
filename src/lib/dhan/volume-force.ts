/**
 * Live causal Volume-as-Force bounce & weight model (PAPER / INFORMATION ONLY; zero hindsight).
 *
 * Uses Dhan's live cumulative option volume (CE and PE) up to time t only:
 *   - Converts cumulative day volume into per-tick volume deltas (Δvol ≥ 0, safe across resets/missing data).
 *   - Tracks fast (τ ≈ 10 s) and baseline (τ ≈ 90 s) live volume rates per leg (contracts/sec).
 *   - Computes directional volume force on the cycle's gap (gap = top − bot):
 *       * When gap widens (Δgap > 0): volume contributes to expansion force (expForce).
 *       * When gap pulls back (Δgap < 0): volume on the rebounding bottom leg (point 3) and selling top leg (point 2)
 *         contributes to bounce/reversal force (bounceForce).
 *   - Outputs:
 *       * volForce      ∈ [-100, +100]: + = reversal/bounce force dominating, − = expansion force still pushing.
 *       * bounceWeight  ∈ [0, 1]: live confidence/weight (0–100%) of the bounce from volume surge + exhaustion.
 *       * predBouncePx  ≥ 0: causal ₹ estimate of expected bounce magnitude from the current captured gap.
 *       * volLabel      short human label ("Reversal surge", "Exhaustion", "Balanced", "Expanding", "No live vol").
 *       * thetaMult     bounded [0.80, 1.20] confirmation threshold multiplier (strictly 1.0 when volume is absent).
 *
 * Strict causality: output at time t depends ONLY on observations with timestamp ≤ t.
 */

export type VolumeForceSnap = {
  hasVolume: boolean;
  /** Signed force in [-100, +100]: positive = bounce/reversal force, negative = expansion force. */
  volForce: number | null;
  /** Bounce weight in [0, 1] (0–100%). */
  bounceWeight: number | null;
  /** Causal predicted bounce magnitude in ₹. */
  predBouncePx: number | null;
  /** Relative volume surge on the bottom (rebounding) leg vs its live baseline. */
  botRelVol: number | null;
  /** Relative volume surge on the top (stretched) leg vs its live baseline. */
  topRelVol: number | null;
  /** Short human-readable state label. */
  volLabel: string;
  /** Bounded causal multiplier for v5 confirmation threshold θ (1.0 when volume is absent). */
  thetaMult: number;
};

type LegVolState = {
  lastCum: number | null;
  lastT: number;
  fastRate: number;
  baseRate: number;
  samples: number;
};

type CycleVolState = {
  pairKey: string;
  side: number;
  lastGap: number | null;
  lastT: number;
  expForce: number;
  peakExpForce: number;
  bounceForce: number;
  obsWithVol: number;
};

const FAST_TAU_SEC = 10;
const BASE_TAU_SEC = 90;
const FORCE_TAU_SEC = 6;
const MIN_DT_SEC = 0.25;
const MAX_DT_SEC = 30;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function ewmaAlpha(dtSec: number, tauSec: number): number {
  const dt = clamp(dtSec, MIN_DT_SEC, MAX_DT_SEC);
  return 1 - Math.exp(-dt / tauSec);
}

export class VolumeForceTracker {
  private legs = new Map<string, LegVolState>();
  private cyc: CycleVolState | null = null;
  private lastSnap: VolumeForceSnap = emptyVolumeSnap();

  resetDay(): void {
    this.legs.clear();
    this.cyc = null;
    this.lastSnap = emptyVolumeSnap();
  }

  /** After a restart replay: saved volume is a sum of deltas, live volume is the exchange's day total. Take the next
   *  live reading as the new starting point, so the difference is never counted as one huge burst of volume. */
  rebaseCumulative(): void {
    for (const st of this.legs.values()) st.lastCum = null;
  }

  /** Start tracking a new cycle (keeps per-leg baseline volume rates from earlier today). */
  startCycle(pairKey: string, side: number, gap0: number, t: number): void {
    this.cyc = {
      pairKey,
      side,
      lastGap: gap0,
      lastT: t,
      expForce: 0,
      peakExpForce: 0,
      bounceForce: 0,
      obsWithVol: 0,
    };
    this.lastSnap = emptyVolumeSnap();
  }

  /** Clear active cycle state. */
  endCycle(): void {
    this.cyc = null;
  }

  /** Observe one leg's live cumulative volume. Returns { delta, relVol, valid }. */
  private observeLeg(id: string, cumVol: number | undefined, t: number): { delta: number; relVol: number; valid: boolean } {
    if (cumVol == null || !Number.isFinite(cumVol) || cumVol <= 0) {
      return { delta: 0, relVol: 1, valid: false };
    }
    let st = this.legs.get(id);
    if (!st) {
      st = { lastCum: cumVol, lastT: t, fastRate: 0, baseRate: 0, samples: 0 };
      this.legs.set(id, st);
      return { delta: 0, relVol: 1, valid: true };
    }
    if (t <= st.lastT) {
      const rel = st.baseRate > 0 ? clamp(st.fastRate / st.baseRate, 0, 6) : 1;
      return { delta: 0, relVol: rel, valid: true };
    }
    const dtSec = clamp((t - st.lastT) / 1000, MIN_DT_SEC, MAX_DT_SEC);
    const prev = st.lastCum ?? cumVol;
    const delta = cumVol >= prev ? cumVol - prev : 0; // guard against session reset
    st.lastCum = cumVol;
    st.lastT = t;
    const instRate = delta / dtSec;
    if (st.samples === 0) {
      st.fastRate = instRate;
      st.baseRate = Math.max(instRate, 1);
    } else {
      const aFast = ewmaAlpha(dtSec, FAST_TAU_SEC);
      const aBase = ewmaAlpha(dtSec, BASE_TAU_SEC);
      st.fastRate = aFast * instRate + (1 - aFast) * st.fastRate;
      st.baseRate = aBase * instRate + (1 - aBase) * st.baseRate;
    }
    st.samples += 1;
    const denom = Math.max(st.baseRate, 1);
    const relVol = st.fastRate > 0 ? clamp(st.fastRate / denom, 0.2, 6) : 0.2;
    return { delta, relVol, valid: true };
  }

  /**
   * Observe one causal tick of the active cycle's CE/PE pair and return the live VolumeForceSnap.
   * Never looks ahead; safe when volume is absent (returns hasVolume=false, thetaMult=1.0).
   */
  observe(input: {
    pairKey: string;
    side: number;
    ceId: string;
    peId: string;
    ceVol?: number;
    peVol?: number;
    gap: number;
    maxGap: number;
    t: number;
  }): VolumeForceSnap {
    const { pairKey, side, ceId, peId, ceVol, peVol, gap, maxGap, t } = input;
    if (!this.cyc || this.cyc.pairKey !== pairKey || this.cyc.side !== side) {
      this.startCycle(pairKey, side, gap, t);
    }
    const c = this.cyc!;
    const ce = this.observeLeg(ceId, ceVol, t);
    const pe = this.observeLeg(peId, peVol, t);
    const top = side > 0 ? ce : pe;
    const bot = side > 0 ? pe : ce;

    if (!ce.valid && !pe.valid) {
      c.lastGap = gap;
      c.lastT = t;
      this.lastSnap = emptyVolumeSnap();
      return this.lastSnap;
    }

    const dtSec = c.lastT > 0 && t > c.lastT ? clamp((t - c.lastT) / 1000, MIN_DT_SEC, MAX_DT_SEC) : 1;
    const dGap = c.lastGap == null ? 0 : gap - c.lastGap;
    c.lastGap = gap;
    c.lastT = t;

    const totalDelta = top.delta + bot.delta;
    if (totalDelta > 0) c.obsWithVol += 1;

    // Normalized directional impulse: relative volume * |Δgap|
    const relMix = (top.relVol + bot.relVol) / 2;
    const alpha = ewmaAlpha(dtSec, FORCE_TAU_SEC);
    const instExp = dGap > 0 ? dGap * (0.6 * top.relVol + 0.4 * relMix) : 0;
    const instBounce = dGap < 0 ? -dGap * (0.65 * bot.relVol + 0.35 * top.relVol) : 0;

    c.expForce = alpha * instExp + (1 - alpha) * c.expForce;
    c.bounceForce = alpha * instBounce + (1 - alpha) * c.bounceForce;
    if (c.expForce > c.peakExpForce) c.peakExpForce = c.expForce;

    // Need at least 2 observations with real volume deltas before emitting live volume force.
    if (c.obsWithVol < 2) {
      this.lastSnap = emptyVolumeSnap();
      return this.lastSnap;
    }

    // Signed force in [-100, +100]
    const forceSum = c.bounceForce + c.expForce;
    const rawForce = forceSum > 1e-6 ? ((c.bounceForce - c.expForce) / forceSum) * 100 : 0;
    const volForce = Math.round(clamp(rawForce, -100, 100) * 10) / 10;

    // Exhaustion: how much expansion force has faded from its cycle peak (0..1)
    const exhaustion = c.peakExpForce > 1e-6 ? clamp(1 - c.expForce / c.peakExpForce, 0, 1) : 0.5;
    // Bottom-leg reversal surge (0..1)
    const botSurge = clamp((bot.relVol - 0.6) / 2.2, 0, 1);
    // Directional balance (0..1)
    const dirShare = clamp((volForce + 100) / 200, 0, 1);

    const bounceWeight = Math.round(clamp(0.45 * dirShare + 0.35 * botSurge + 0.20 * exhaustion, 0, 1) * 1000) / 1000;
    const refGap = Math.max(0, maxGap);
    const predBouncePx = Math.round(refGap * clamp(0.25 + 0.55 * bounceWeight, 0.15, 0.85) * 100) / 100;

    let volLabel = "Balanced";
    if (bounceWeight >= 0.68 && volForce >= 20) volLabel = "Reversal surge";
    else if (bounceWeight >= 0.55 && exhaustion >= 0.6) volLabel = "Exhaustion";
    else if (volForce <= -25) volLabel = "Expanding";
    else if (bounceWeight <= 0.35) volLabel = "Weak bounce";

    // Bounded causal confirmation multiplier:
    //   strong reversal surge -> up to 20% faster confirmation (0.80)
    //   strong expansion surge -> up to 20% firmer hold (1.20)
    let thetaMult = 1.0;
    if (bounceWeight >= 0.65 && volForce > 15) {
      thetaMult = clamp(1 - 0.20 * clamp((bounceWeight - 0.65) / 0.35, 0, 1), 0.80, 1.0);
    } else if (volForce < -20) {
      thetaMult = clamp(1 + 0.20 * clamp((-volForce - 20) / 80, 0, 1), 1.0, 1.20);
    }
    thetaMult = Math.round(thetaMult * 1000) / 1000;

    this.lastSnap = {
      hasVolume: true,
      volForce,
      bounceWeight,
      predBouncePx,
      botRelVol: Math.round(bot.relVol * 100) / 100,
      topRelVol: Math.round(top.relVol * 100) / 100,
      volLabel,
      thetaMult,
    };
    return this.lastSnap;
  }

  snapshot(): VolumeForceSnap {
    return this.lastSnap;
  }
}

export function emptyVolumeSnap(): VolumeForceSnap {
  return {
    hasVolume: false,
    volForce: null,
    bounceWeight: null,
    predBouncePx: null,
    botRelVol: null,
    topRelVol: null,
    volLabel: "No live vol",
    thetaMult: 1.0,
  };
}
