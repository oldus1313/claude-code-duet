// 本物の workerd と D1(ローカル)で動かし、LibreLinkUp だけを模擬サーバーに差し替える。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";
import { parseUtc } from "../src/libre.js";
import { jst, parseJst, summarize } from "../src/stats.js";

const KEY = "k".repeat(64);
const MIN = 60_000;
let mf;
afterEach(() => mf?.dispose());

const stamp = (ts) => {
  const d = new Date(ts);
  const h = d.getUTCHours();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()} ${h % 12 || 12}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${h < 12 ? "AM" : "PM"}`;
};
const item = (ts, v) => ({ FactoryTimestamp: stamp(ts), ValueInMgPerDl: v, TrendArrow: 3 });

function start(overrides = {}, bindings = {}) {
  const calls = [];
  const now = Date.now();
  const routes = {
    "/llu/auth/login": (req) =>
      new URL(req.url).hostname === "api-jp.libreview.io"
        ? { status: 0, data: { user: { id: "u1" }, authTicket: { token: "tok", expires: now / 1000 + 86400 * 100 } } }
        : null,
    "/llu/connections": () => ({ status: 0, data: [{ patientId: "p1" }] }),
    "/llu/connections/p1/graph": () => ({
      status: 0,
      data: {
        connection: { glucoseMeasurement: item(now - MIN, 91) },
        graphData: Array.from({ length: 47 }, (_, i) => item(now - (47 - i) * 15 * MIN, 100 + (i % 10))),
      },
    }),
    ...overrides,
  };
  mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: "src",
    modules: ["index.js", "libre.js", "stats.js"].map((f) => ({
      type: "ESModule",
      path: `src/${f}`,
      contents: readFileSync(`src/${f}`, "utf8"),
    })),
    compatibilityDate: "2026-12-01",
    d1Databases: ["DB"],
    bindings: { LIBRE_EMAIL: "a@example.com", LIBRE_PASSWORD: "pw", MCP_KEY: KEY, ...bindings },
    async outboundService(req) {
      const url = new URL(req.url);
      calls.push({ host: url.hostname, path: url.pathname, headers: Object.fromEntries(req.headers) });
      const out = await routes[url.pathname](req);
      return out instanceof Response ? out : Response.json(out);
    },
  }));
  return calls;
}

async function connect() {
  const client = new Client({ name: "test", version: "1" });
  const requestInit = { headers: { authorization: `Bearer ${KEY}` } };
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", await mf.ready), { requestInit }));
  const run = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    return r.isError ? { error: text } : JSON.parse(text);
  };
  return { client, run };
}

test("公式MCPクライアントでつながり、3つの道具が動く", async () => {
  const calls = start();
  const { client, run } = await connect();
  assert.equal((await client.listTools()).tools.length, 3);

  const cur = await run("get_current_glucose");
  assert.equal(cur.血糖値_mgdl, 91);
  assert.equal(cur.向き, "横ばい");
  assert.equal(cur.注意, undefined);

  const hist = await run("get_glucose_history", { from: jst(Date.now() - 86400_000) });
  assert.equal(hist.件数, 48);
  const sum = await run("get_glucose_summary", { days: 1 });
  assert.equal(sum.全体["70-180_pct"], 100);
  assert.ok(sum.データがある割合_pct < 55);

  // 5分以内の呼び出しでは取り直さず、ログインは1回だけ
  assert.equal(calls.filter((c) => c.path.endsWith("login")).length, 1);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].headers.version, "4.16.0");
  assert.equal(calls[2].headers["account-id"].length, 64);
});

test("鍵が違う・ない・未設定・短いと開かない", async () => {
  const calls = start();
  const post = (key, path = "/mcp") =>
    mf.dispatchFetch(`http://x${path}`, { method: "POST", body: "{}", headers: key === null ? {} : { authorization: `Bearer ${key}` } }).then((r) => r.status);
  assert.equal(await post(null), 401);
  assert.equal(await post("wrong"), 401);
  assert.equal(await post(KEY, "/"), 404);
  assert.equal(await post(KEY), 200);
  assert.equal(calls.length, 0);
  await mf.dispose();
  start({}, { MCP_KEY: "short" });
  assert.equal(await post("short"), 401);
  await mf.dispose();
  start({}, { MCP_KEY: "" });
  assert.equal(await post(""), 401);
  assert.equal(await post("undefined"), 401);
});

test("別の地域を案内されたら、その地域でログインし直す", async () => {
  const calls = start({
    "/llu/auth/login": (req) =>
      new URL(req.url).hostname === "api-jp.libreview.io"
        ? { status: 0, data: { redirect: true, region: "ap" } }
        : { status: 0, data: { user: { id: "u1" }, authTicket: { token: "tok", expires: Date.now() / 1000 + 86400 * 100 } } },
  });
  const { run } = await connect();
  assert.equal((await run("get_current_glucose")).血糖値_mgdl, 91);
  assert.ok(calls.slice(1).every((c) => c.host === "api-ap.libreview.io"));
});

test("おかしな地域名には接続しない", async () => {
  const calls = start({ "/llu/auth/login": () => ({ status: 0, data: { redirect: true, region: "x.evil.example/" } }) });
  const { run } = await connect();
  assert.match((await run("get_current_glucose")).error, /地域/);
  assert.equal(calls.length, 1);
});

test("締め出されたら休止し、連打しない", async () => {
  const calls = start({ "/llu/auth/login": () => new Response("{}", { status: 476 }) });
  const { run } = await connect();
  assert.match((await run("get_current_glucose")).error, /476/);
  const again = await run("get_current_glucose");
  assert.equal(again.値, null);
  assert.match(again.注意, /476/);
  assert.equal(calls.length, 1);
});

test("パスワード違いは分かる言葉で返す", async () => {
  start({ "/llu/auth/login": () => ({ status: 2, error: { message: "notAuthenticated" } }) });
  const { run } = await connect();
  assert.match((await run("get_current_glucose")).error, /パスワードが違います/);
});

test("期限切れのトークンは1回だけ取り直す", async () => {
  let first = true;
  const calls = start({
    "/llu/connections": () => {
      if (first) return { status: 0, data: [{ patientId: "p1" }] };
      first = true;
      return new Response("{}", { status: 401 });
    },
  });
  const worker = await mf.getWorker();
  await worker.scheduled({ cron: "7 * * * *" });
  first = false;
  await worker.scheduled({ cron: "7 * * * *" });
  assert.equal(calls.filter((c) => c.path.endsWith("login")).length, 2);
  const db = await mf.getD1Database("DB");
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM readings").first()).n, 48); // 重複しない
});

test("日時の指定を確かめる", async () => {
  start();
  const { run } = await connect();
  assert.match((await run("get_glucose_history", { from: "きのう" })).error, /日時/);
  assert.match((await run("get_glucose_history", { from: "2026-01-01", to: "2026-06-01" })).error, /31日/);
  assert.match((await run("get_glucose_summary", { days: 0 })).error, /1〜31/);
});

test("時刻の変換と集計", () => {
  assert.equal(jst(parseUtc("12/30/2026 2:08:00 AM")), "2026-12-30 11:08");
  assert.equal(jst(parseUtc("12/30/2026 12:05:00 AM")), "2026-12-30 09:05");
  assert.equal(jst(parseUtc("12/29/2026 3:00:00 PM")), "2026-12-30 00:00");
  const t = parseJst("2026-12-30");
  // 同じ15分枠に1分刻みの値が固まっても、1点として数える
  const rows = [...Array(15).keys()].map((i) => ({ ts: t + i * MIN, mgdl: 200 })).concat({ ts: t + 15 * MIN, mgdl: 100 });
  const s = summarize(rows, t, t + 30 * MIN);
  assert.equal(s.全体.平均, 150);
  assert.equal(s.全体["180超_pct"], 50);
  assert.equal(s.データがある割合_pct, 100);
  assert.equal(s["夜間0-6時"].時間数, 0.5);
});
