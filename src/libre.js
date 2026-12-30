// LibreLinkUp(非公式API)から血糖値を取り、D1にためる。
const VERSION = "4.16.0";
const USER_AGENT = "okhttp/4.9.3"; // Workers 既定の User-Agent は 403 になる
const HOUR = 3600_000;

export class LibreError extends Error {
  constructor(message, { status = 0, waitMs = 0 } = {}) {
    super(message);
    this.status = status;
    this.waitMs = waitMs;
  }
}

export async function setup(db) {
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS readings (ts INTEGER PRIMARY KEY, mgdl INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL)"),
  ]);
}

export async function getState(db) {
  const { results } = await db.prepare("SELECT k, v FROM state").all();
  return Object.fromEntries(results.map((r) => [r.k, JSON.parse(r.v)]));
}

async function setState(db, values) {
  const put = db.prepare("INSERT INTO state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v");
  await db.batch(Object.entries(values).map(([k, v]) => put.bind(k, JSON.stringify(v))));
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function call(base, path, { method = "GET", body, session } = {}) {
  const headers = {
    "user-agent": USER_AGENT,
    "content-type": "application/json",
    accept: "application/json",
    "cache-control": "no-cache",
    product: "llu.android",
    version: VERSION,
  };
  if (session) {
    headers.authorization = `Bearer ${session.token}`;
    headers["account-id"] = session.accountId;
  }
  const res = await fetch(`${base}/llu/${path}`, {
    method,
    headers,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const min = json?.data?.minimumVersion;
    if (min) {
      throw new LibreError(`Abbott側が新しいバージョン(${min}以上)を求めています。src/libre.js の VERSION を上げてください`, { status: res.status, waitMs: 6 * HOUR });
    }
    // 403/429/476 などは連打すると締め出しが延びるので、長めに休む
    const blocked = [403, 429, 430, 476].includes(res.status);
    throw new LibreError(`LibreLinkUp が HTTP ${res.status} を返しました`, { status: res.status, waitMs: blocked ? 6 * HOUR : 0 });
  }
  if (!json) throw new LibreError("LibreLinkUp の応答を読めませんでした");
  return json;
}

async function login(env, base, redirected = false) {
  const json = await call(base, "auth/login", {
    method: "POST",
    body: { email: env.LIBRE_EMAIL, password: env.LIBRE_PASSWORD },
  });
  if (json.data?.redirect) {
    const region = String(json.data.region);
    if (redirected || !/^[a-z]{2}\d?$/.test(region)) throw new LibreError("地域の切り替えに失敗しました", { waitMs: HOUR });
    return login(env, `https://api-${region}.libreview.io`, true);
  }
  if (json.status === 2) {
    throw new LibreError("メールアドレスかパスワードが違います。Cloudflareのシークレットを直してください", { waitMs: 24 * HOUR });
  }
  if (json.status === 4) {
    throw new LibreError("規約への同意が必要です。リブレLinkUpアプリを開いて同意してください", { waitMs: 6 * HOUR });
  }
  const token = json.data?.authTicket?.token;
  const userId = json.data?.user?.id;
  if (!token || !userId) throw new LibreError("ログインの応答が想定と違います", { waitMs: 6 * HOUR });
  return { base, token, accountId: await sha256(userId), expires: (json.data.authTicket.expires ?? 0) * 1000 };
}

// "12/30/2026 2:08:00 AM"(FactoryTimestamp は UTC)→ ミリ秒
export function parseUtc(text) {
  const m = /^(\d+)\/(\d+)\/(\d{4}) (\d+):(\d+):(\d+)(?: (AM|PM))?$/.exec(text ?? "");
  if (!m) return NaN;
  let hour = Number(m[4]);
  if (m[7]) hour = (hour % 12) + (m[7] === "PM" ? 12 : 0);
  return Date.UTC(m[3], m[1] - 1, m[2], hour, m[5], m[6]);
}

const TRENDS = { 1: "急降下", 2: "下降", 3: "横ばい", 4: "上昇", 5: "急上昇" };

function toReading(item) {
  const ts = parseUtc(item?.FactoryTimestamp);
  const mgdl = Number(item?.ValueInMgPerDl);
  return Number.isFinite(ts) && mgdl > 0 ? { ts, mgdl } : null;
}

async function fetchGraph(session) {
  const list = await call(session.base, "connections", { session });
  if (!list.data?.length) {
    throw new LibreError("共有元が見つかりません。リブレのアプリからLinkUpに招待し、LinkUp側で承認してください", { waitMs: 5 * 60_000 });
  }
  if (list.data.length > 1) throw new LibreError("共有元が2人以上あります。自分専用のLinkUpアカウントを使ってください", { waitMs: HOUR });
  return call(session.base, `connections/${encodeURIComponent(list.data[0].patientId)}/graph`, { session });
}

/** 取得して保存する。休止中なら何もしない。 */
export async function sync(env, now = Date.now()) {
  if (!env.LIBRE_EMAIL || !env.LIBRE_PASSWORD) throw new LibreError("LIBRE_EMAIL と LIBRE_PASSWORD がまだ設定されていません");
  const db = env.DB;
  await setup(db);
  const state = await getState(db);
  // シークレットを直したら、休止を待たずにやり直す
  const credentials = await sha256(`${env.LIBRE_EMAIL}\n${env.LIBRE_PASSWORD}`);
  const same = state.credentials === credentials;
  if (same && state.waitUntil > now) return { skipped: true, error: state.error };

  try {
    let session = same ? state.session : null;
    if (session?.expires <= now + HOUR) session = null;
    const reused = Boolean(session);
    if (!session) {
      session = await login(env, "https://api-jp.libreview.io");
      await setState(db, { session, credentials });
    }
    let graph;
    try {
      graph = await fetchGraph(session);
    } catch (e) {
      if (!(reused && e.status === 401)) throw e;
      session = await login(env, session.base);
      await setState(db, { session });
      graph = await fetchGraph(session);
    }

    const item = graph.data?.connection?.glucoseMeasurement;
    const current = toReading(item);
    const readings = [...(graph.data?.graphData ?? []).map(toReading), current].filter(Boolean);
    const put = db.prepare("INSERT INTO readings (ts, mgdl) VALUES (?, ?) ON CONFLICT(ts) DO NOTHING");
    if (readings.length) await db.batch(readings.map((r) => put.bind(r.ts, r.mgdl)));
    await setState(db, {
      lastSync: now,
      waitUntil: 0,
      error: null,
      current: current && { ...current, trend: TRENDS[item.TrendArrow] ?? null },
    });
    return { saved: readings.length };
  } catch (e) {
    const message = e instanceof LibreError ? e.message : `通信に失敗しました(${e.name})`;
    await setState(db, { credentials, error: message, waitUntil: now + (e.waitMs ?? 0) });
    throw new LibreError(message, e);
  }
}
