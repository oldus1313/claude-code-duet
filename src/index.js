import { getState, setup, sync } from "./libre.js";
import { DAY, jst, parseJst, summarize } from "./stats.js";

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const FRESH = 5 * 60_000;
const MAX_DAYS = 31;

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const TOOLS = [
  {
    name: "get_current_glucose",
    title: "いまの血糖値",
    description: "リブレの最新の血糖値(mg/dL)、測った時刻(日本時間)、向き、何分前の値かを返す。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: readOnly,
  },
  {
    name: "get_glucose_history",
    title: "血糖値の履歴",
    description: "指定した期間の血糖値を1行1件(日本時間とmg/dL)で返す。最長31日。食事や睡眠の時刻と突き合わせるときに使う。",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "開始。例: 2026-12-30 または 2026-12-30 08:00(日本時間)" },
        to: { type: "string", description: "終了(この時刻は含まない)。省略すると今まで" },
      },
      required: ["from"],
      additionalProperties: false,
    },
    annotations: readOnly,
  },
  {
    name: "get_glucose_summary",
    title: "血糖値のまとめ",
    description: "直近N日の平均・最低・最高・ばらつき・範囲内の割合を、全体・夜間・日ごと・時刻ごとに返す。「データがある割合」が低いときは断定しない。",
    inputSchema: {
      type: "object",
      properties: { days: { type: "integer", minimum: 1, maximum: MAX_DAYS, description: "日数。省略すると7" } },
      additionalProperties: false,
    },
    annotations: readOnly,
  },
];

async function range(db, from, to) {
  const { results } = await db
    .prepare("SELECT ts, mgdl FROM readings WHERE ts >= ? AND ts < ? ORDER BY ts")
    .bind(from, to)
    .all();
  return results;
}

async function runTool(env, name, args) {
  const now = Date.now();
  await setup(env.DB);
  // 古ければ取り直す。失敗しても、保存済みの値は注意書きつきで返す
  let state = await getState(env.DB);
  if (!(state.lastSync > now - FRESH)) {
    try {
      await sync(env, now);
    } catch (e) {
      console.error("sync failed:", e.message);
      if (!state.lastSync) throw e;
    }
    state = await getState(env.DB);
  }
  const warning = state.error ? { 注意: `最新の取得に失敗しています: ${state.error}` } : {};

  if (name === "get_current_glucose") {
    if (!state.current) return { ...warning, 値: null, 説明: "リブレから値が届いていません" };
    const { ts, mgdl, trend } = state.current;
    return { ...warning, 血糖値_mgdl: mgdl, 向き: trend, 時刻: jst(ts), 何分前: Math.round((now - ts) / 60_000) };
  }
  if (name === "get_glucose_history") {
    const from = parseJst(args.from);
    const to = args.to === undefined ? now : parseJst(args.to);
    if (to <= from) throw new RangeError("to は from より後にしてください");
    if (to - from > MAX_DAYS * DAY) throw new RangeError(`期間は${MAX_DAYS}日以内にしてください`);
    const rows = await range(env.DB, from, to);
    return { ...warning, 件数: rows.length, 値: rows.map((r) => `${jst(r.ts)} ${r.mgdl}`).join("\n") };
  }
  const days = args.days ?? 7;
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new RangeError(`days は1〜${MAX_DAYS}の整数にしてください`);
  return { ...warning, ...summarize(await range(env.DB, now - days * DAY, now), now - days * DAY, now) };
}

async function handleRpc(env, msg) {
  const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
  if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid Request");
  if (msg.id === undefined) return null; // 通知には返事をしない

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "libre-log", version: "1.0.0" },
        instructions: "本人のFreeStyleリブレの血糖値(読み取り専用)。値は間質液のもので、実際の血糖より5〜10分ほど遅れる。診断や薬の量の判断には使わない。",
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const { name, arguments: args = {} } = msg.params ?? {};
      if (!TOOLS.some((t) => t.name === name)) return fail(-32602, "Unknown tool");
      try {
        const out = await runTool(env, name, args ?? {});
        return reply({ content: [{ type: "text", text: JSON.stringify(out, null, 1) }] });
      } catch (e) {
        console.error(name, e.message);
        return reply({ isError: true, content: [{ type: "text", text: e.message }] });
      }
    }
    default:
      return fail(-32601, "Method not found");
  }
}

async function keyMatches(given, expected) {
  if (!given || !expected || expected.length < 20) return false; // 未設定や短すぎる鍵では開けない
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([given, expected].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const json = (body, status = 200) => Response.json(body, { status, headers: HEADERS });

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/mcp") return new Response("Not found", { status: 404, headers: HEADERS });
    const given = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!(await keyMatches(given, env.MCP_KEY))) {
      return new Response("Unauthorized", { status: 401, headers: { ...HEADERS, "www-authenticate": "Bearer" } });
    }
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...HEADERS, allow: "POST" } });

    const text = await request.text();
    if (text.length > 100_000) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Too large" } }, 413);
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }
    const out = await handleRpc(env, msg);
    return out ? json(out) : new Response(null, { status: 202, headers: HEADERS });
  },

  async scheduled(_event, env) {
    try {
      console.log("sync", JSON.stringify(await sync(env)));
    } catch (e) {
      console.error("sync failed:", e.message);
    }
  },
};
