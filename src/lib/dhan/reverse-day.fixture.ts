import type { TapeLeg } from "./circle-chart.ts";

/** 1 Dec 2026 (Tuesday), IST hh:mm:ss -> epoch ms. */
export function istAt(h: number, m: number, s = 0): number {
  return Date.UTC(2026, 11, 1, h - 5, m - 30, s);
}

/**
 * BANKNIFTY 64600, 1 Dec 2026 13:08–13:42, rebuilt from the user's /circles screenshots. Keyed by the
 * CLOSE time the chart shows (a minute bar 13:34 closes at 13:35:00). CE prices at the trade closes are
 * the real paper fills (13:10 1187.30, 13:11 1179.25, 13:12 1196.00, 13:13 1187.75, 13:33 1188.00,
 * 13:35 1169.15) and the two circles land on the screenshot times/prices (13:32:32 ≈ 1177.6,
 * 13:34:28 ≈ 1176.0); 13:38 is CE ≈ 1143 / PE ≈ 1210. The PE prices are reconstructed (not in the
 * screenshots). They are the smallest values that fit the screenshots: the old rules then take exactly
 * the four trades the desk took (three losers), and the 13:12 circle lands at 13:11:20. `pe1311`
 * overrides the 13:11 PE close (the 13:12 PE close follows, to keep the 13:11:20 circle).
 */
export const REVERSE_DAY_CLOSES: [h: number, m: number, ce: number, pe: number][] = [
  [13, 0, 1175, 1182],
  [13, 9, 1178, 1186],
  [13, 10, 1187.3, 1185.5], // CE +1.80 (PE dipped): circle, confirmed under the old ₹1.18 gap
  [13, 11, 1179.25, 1186], // PE +6.75 (CE down, PE up): CE flipped out; this is also a PE circle
  [13, 12, 1196, 1182.5], // CE +13.50: circle 13:11:20 -> 13:12:00
  [13, 13, 1187.75, 1190], // PE +2.25: flipped
  [13, 14, 1186, 1190], // PE +4.00 (still under ₹5.9)
  [13, 16, 1176, 1184],
  [13, 20, 1168, 1181],
  [13, 32, 1165.5, 1180],
  [13, 33, 1188, 1176.4], // CE +11.60: circle 13:32:33, CE bought @ 1188
  [13, 34, 1182, 1172], // CE +10.00 (peak after entry)
  [13, 35, 1169.15, 1180.56], // PE +11.41: circle 13:34:28 (amber), CE "turned" out @ 1169.15
  [13, 36, 1160, 1192],
  [13, 37, 1150, 1203],
  [13, 38, 1143, 1210], // PE +67
  [13, 39, 1146, 1205], // PE +59: gave back 8 from the 67 peak
  [13, 40, 1150, 1199],
  [13, 41, 1155, 1195],
];

export function reverseDayCloses(pe1311 = 1186): typeof REVERSE_DAY_CLOSES {
  return REVERSE_DAY_CLOSES.map((row) => {
    if (row[0] === 13 && row[1] === 11) return [13, 11, row[2], pe1311];
    // Circle at 13:11:20 = one third of the way: CE−PE goes from −(pe1311 − 1179.25) to twice that.
    if (row[0] === 13 && row[1] === 12) return [13, 12, row[2], 1196 - 2 * (pe1311 - 1179.25)];
    return row;
  });
}

export function reverseDayLegs(end = istAt(13, 45), pe1311 = 1186): TapeLeg[] {
  const rows = reverseDayCloses(pe1311);
  const minutes = (pick: (row: (typeof REVERSE_DAY_CLOSES)[number]) => number) => {
    const out: { t: number; close: number }[] = [];
    let k = 0;
    let value = pick(rows[0]!);
    // A bar stamped t closes at t + 60 s: the close shown at hh:mm is the bar starting at hh:mm − 1.
    for (let t = istAt(12, 59); t <= end; t += 60_000) {
      while (k < rows.length && istAt(rows[k]![0], rows[k]![1]) - 60_000 <= t) value = pick(rows[k++]!);
      out.push({ t, close: value });
    }
    return out;
  };
  const flat = (v: number) => minutes(() => v);
  return [
    { securityId: "FUT", kind: "FUT", strike: 0, minutes: flat(64610) },
    { securityId: "ce64600", kind: "CE", strike: 64600, minutes: minutes((r) => r[2]) },
    { securityId: "pe64600", kind: "PE", strike: 64600, minutes: minutes((r) => r[3]) },
    { securityId: "ce64500", kind: "CE", strike: 64500, minutes: flat(1240) },
    { securityId: "pe64500", kind: "PE", strike: 64500, minutes: flat(1125) },
    { securityId: "ce64700", kind: "CE", strike: 64700, minutes: flat(1120) },
    { securityId: "pe64700", kind: "PE", strike: 64700, minutes: flat(1245) },
  ];
}
