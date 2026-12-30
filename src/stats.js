// 集計。時刻はすべて日本時間で扱う。
const JST = 9 * 3600_000;
const DAY = 86400_000;
const SLOT = 15 * 60_000;

export const jst = (ts) => new Date(ts + JST).toISOString().slice(0, 16).replace("T", " ");

// "2026-12-30" か "2026-12-30 08:00"(日本時間)→ ミリ秒
export function parseJst(text) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?$/.exec(text ?? "");
  const ts = m ? Date.parse(`${m[1]}T${m[2] ?? "00:00"}:00+09:00`) : NaN;
  if (!Number.isFinite(ts)) throw new RangeError("日時は 2026-12-30 か 2026-12-30 08:00 の形で指定してください");
  return ts;
}

// 現在値は1分刻み、履歴は15分刻みで混ざる。偏らないよう15分ごとに平均して1点にする
export function toSlots(readings) {
  const slots = new Map();
  for (const { ts, mgdl } of readings) {
    const key = Math.floor(ts / SLOT) * SLOT;
    const s = slots.get(key) ?? { ts: key, sum: 0, n: 0 };
    s.sum += mgdl;
    s.n += 1;
    slots.set(key, s);
  }
  return [...slots.values()].sort((a, b) => a.ts - b.ts).map((s) => ({ ts: s.ts, mgdl: s.sum / s.n }));
}

const round = (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d;

function describe(slots) {
  if (!slots.length) return null;
  const v = slots.map((s) => s.mgdl);
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length);
  const pct = (f) => round((v.filter(f).length / v.length) * 100, 1);
  return {
    平均: round(mean),
    最低: round(Math.min(...v)),
    最高: round(Math.max(...v)),
    標準偏差: round(sd, 1),
    変動係数_pct: round((sd / mean) * 100, 1),
    "70未満_pct": pct((x) => x < 70),
    "70-140_pct": pct((x) => x >= 70 && x <= 140),
    "70-180_pct": pct((x) => x >= 70 && x <= 180),
    "180超_pct": pct((x) => x > 180),
    時間数: round(v.length / 4, 1),
  };
}

function groupBy(slots, key) {
  const groups = {};
  for (const s of slots) (groups[key(s)] ??= []).push(s);
  return groups;
}

export function summarize(readings, from, to) {
  const slots = toSlots(readings);
  const days = groupBy(slots, (s) => jst(s.ts).slice(0, 10));
  const hours = groupBy(slots, (s) => jst(s.ts).slice(11, 13));
  return {
    期間: `${jst(from)} 〜 ${jst(to)}`,
    単位: "mg/dL",
    データがある割合_pct: round(Math.min(1, (slots.length * SLOT) / (to - from)) * 100, 1),
    全体: describe(slots),
    "夜間0-6時": describe(slots.filter((s) => Number(jst(s.ts).slice(11, 13)) < 6)),
    日ごと: Object.fromEntries(Object.entries(days).map(([d, s]) => [d, describe(s)])),
    時刻ごとの平均: Object.fromEntries(
      Object.entries(hours)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([h, s]) => [`${h}時`, describe(s).平均]),
    ),
  };
}

export { DAY };
