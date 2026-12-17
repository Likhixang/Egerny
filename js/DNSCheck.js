/* DNSCheck — compare today's/rolling DNS counts for three configured services.
 * Credentials are read only from Egern module Env. No demo values or public aggregate fallback.
 */
const SERVICES = {
  dnsforge: { name: "DNSForge", origin: "https://adguardhome.lv10.ren" },
  xlxbk: { name: "XLXBK", origin: "https://www.xlxbk.cn" },
  yqiya: { name: "yqiya DNS", origin: "https://dns.yqiya.com" },
};
const COLORS = {
  primary: { light: "#101B2B", dark: "#F4F8FF" },
  secondary: { light: "#53657B", dark: "#A5B5CA" },
  accent: { light: "#1769C2", dark: "#73B7FF" },
  good: { light: "#16794A", dark: "#5ED99A" },
  warn: { light: "#A86107", dark: "#FFC166" },
  card: { light: "rgba(255,255,255,0.84)", dark: "rgba(18,37,58,0.88)" },
  border: { light: "rgba(47,91,138,0.13)", dark: "rgba(147,194,244,0.13)" },
  gradient: {
    type: "linear",
    colors: [{ light: "#F7FAFE", dark: "#0A1A2A" }, { light: "#E8F1FC", dark: "#10253A" }, { light: "#E2ECF8", dark: "#071321" }],
    stops: [0, 0.52, 1], startPoint: { x: 0, y: 0 }, endPoint: { x: 1, y: 1 },
  },
};

function text(value, size = 10, color = COLORS.primary, weight = "medium", extra = {}) {
  return { type: "text", text: String(value), font: { size, weight }, textColor: color, maxLines: 1, minScale: 0.65, ...extra };
}
function stack(direction, children, extra = {}) { return { type: "stack", direction, children, ...extra }; }
function number(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value.toLocaleString("zh-CN") : "—";
}
function metric(value, blocked, period, error = "") {
  return { value, blocked, period, error };
}
function httpError(status) {
  const e = new Error(status === 401 ? "登录失败或会话已过期（HTTP 401）" : `HTTP ${status}`);
  e.status = status;
  return e;
}
async function request(ctx, url, options = {}) {
  const method = options.method || "GET";
  const response = await ctx.http[method.toLowerCase()](url, {
    timeout: 10000,
    redirect: "error",
    credentials: "omit",
    headers: { Accept: "application/json", ...(options.cookie ? { Cookie: options.cookie } : {}), ...(options.headers || {}) },
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  let data;
  try { data = await response.json(); } catch (_) { data = null; }
  if (response.status < 200 || response.status >= 300) throw httpError(response.status);
  if (!data || typeof data !== "object") throw new Error("服务未返回 JSON 数据");
  return { data, response };
}
function readCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function cookieHeader(response) {
  const headers = response?.headers;
  let values = [];
  try { values = headers?.getAll?.("set-cookie") || []; } catch (_) {}
  if (!values.length) {
    try {
      const value = headers?.get?.("set-cookie");
      if (value) values = [value];
    } catch (_) {}
  }
  return values.map(value => String(value).split(";")[0].trim()).filter(Boolean).join("; ");
}
function cachedCookie(ctx, key) {
  try { return String(ctx.storage?.get(key) || ""); } catch (_) { return ""; }
}
function saveCookie(ctx, key, response) {
  const value = cookieHeader(response);
  if (value) {
    try { ctx.storage?.set(key, value); } catch (_) {}
  }
  return value;
}

async function dnsForge(ctx, env) {
  const username = String(env.DNSFORGE_USERNAME || "").trim();
  const password = String(env.DNSFORGE_PASSWORD || "");
  if (!username || !password) return metric(null, null, "今日", "未配置账号");
  const base = SERVICES.dnsforge.origin + "/api/v1";
  const publicConfig = await request(ctx, base + "/public/config");
  const config = publicConfig.data;
  const captchaEnabled = config.captcha?.enabled === true || config.captcha?.scenes?.login === true;
  if (captchaEnabled) throw new Error("登录启用了交互验证码，暂不支持自动登录");
  const body = { username, password, captcha: null };
  if (config.terms_enabled === true) {
    if (String(env.DNSFORGE_AGREE_TERMS || "").toLowerCase() !== "true") {
      throw new Error(`请先阅读并同意用户协议 ${config.terms_version || ""}，再启用 DNSFORGE_AGREE_TERMS`);
    }
    body.agree_terms = true;
  }
  const login = await request(ctx, base + "/auth/login", {
    method: "POST", body, headers: { "Content-Type": "application/json" },
  });
  const token = login.data.tokens?.access_token;
  if (typeof token !== "string" || !token) throw new Error("登录响应缺少 access_token");
  const result = await request(ctx, base + "/stats/summary?range=today", {
    headers: { Authorization: `Bearer ${token}` },
  });
  return metric(readCount(result.data.total), readCount(result.data.blocked), "今日");
}

async function solvePow(challenge) {
  if (!globalThis.crypto?.subtle || typeof TextEncoder === "undefined") throw new Error("此运行环境不支持 PoW 登录校验");
  const difficulty = challenge.difficulty;
  if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 20) throw new Error("PoW 难度超出小组件安全上限");
  const prefix = `xlxbk-auth-pow-v1\n${challenge.id}\n${challenge.nonce}\n${challenge.scene}\n${challenge.expires_at}\n${difficulty}\n`;
  const encoder = new TextEncoder();
  const expires = Number(challenge.expires_at) * 1000;
  for (let counter = 0; counter < 2 ** 53 - 1; counter++) {
    if (Date.now() >= expires) throw new Error("登录校验已过期，请稍后刷新重试");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(prefix + String(counter))));
    let valid = true;
    const fullBytes = Math.floor(difficulty / 8);
    for (let i = 0; i < fullBytes; i++) if (digest[i] !== 0) { valid = false; break; }
    const remainingBits = difficulty % 8;
    if (valid && remainingBits && (digest[fullBytes] & (255 << (8 - remainingBits))) !== 0) valid = false;
    if (valid) return { kind: "pow", challenge, counter: String(counter) };
    if (counter > 0 && counter % 256 === 0) await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error("登录校验计算失败");
}
async function xlxbkLogin(ctx, username, password) {
  const origin = SERVICES.xlxbk.origin;
  const challengeResult = await request(ctx, origin + "/api/auth/challenge?scene=login");
  if (challengeResult.data.mode !== "pow" || !challengeResult.data.challenge) {
    throw new Error("登录要求非 PoW 验证方式，暂不支持自动登录");
  }
  const proof = await solvePow(challengeResult.data.challenge);
  return request(ctx, origin + "/api/login", {
    method: "POST", body: { username, password, captcha_proof: proof },
    headers: { "Content-Type": "application/json" },
  });
}
async function xlxbkStats(ctx, cookie) {
  return request(ctx, SERVICES.xlxbk.origin + "/api/dns/stats", { cookie });
}
async function xlxbk(ctx, env) {
  const username = String(env.XLXBK_USERNAME || "").trim();
  const password = String(env.XLXBK_PASSWORD || "");
  if (!username || !password) return metric(null, null, "近 24 小时", "未配置账号");
  const key = "dnscheck_xlxbk_cookie";
  let cookie = cachedCookie(ctx, key);
  if (cookie) {
    try {
      const stats = await xlxbkStats(ctx, cookie);
      return metric(readCount(stats.data.total_queries), readCount(stats.data.blocked_queries), "近 24 小时");
    } catch (e) {
      if (e.status !== 401) throw e;
      try { ctx.storage?.delete(key); } catch (_) {}
    }
  }
  const login = await xlxbkLogin(ctx, username, password);
  cookie = saveCookie(ctx, key, login.response);
  const stats = await xlxbkStats(ctx, cookie);
  return metric(readCount(stats.data.total_queries), readCount(stats.data.blocked_queries), "近 24 小时");
}

async function yqiyaLogin(ctx, email, password) {
  return request(ctx, SERVICES.yqiya.origin + "/api/users/login", {
    method: "POST", body: { email, password }, headers: { "Content-Type": "application/json" },
  });
}
async function yqiyaUsage(ctx, cookie) {
  return request(ctx, SERVICES.yqiya.origin + "/api/users/usage", { cookie });
}
async function yqiya(ctx, env) {
  const email = String(env.YQIYA_EMAIL || "").trim();
  const password = String(env.YQIYA_PASSWORD || "");
  if (!email || !password) return metric(null, null, "UTC 今日", "未配置账号");
  const key = "dnscheck_yqiya_cookie";
  let cookie = cachedCookie(ctx, key);
  let usage;
  if (cookie) {
    try { usage = await yqiyaUsage(ctx, cookie); }
    catch (e) {
      if (e.status !== 401) throw e;
      try { ctx.storage?.delete(key); } catch (_) {}
      cookie = "";
    }
  }
  if (!usage) {
    const login = await yqiyaLogin(ctx, email, password);
    cookie = saveCookie(ctx, key, login.response);
    usage = await yqiyaUsage(ctx, cookie);
  }
  const today = new Date().toISOString().slice(0, 10);
  const daily = Array.isArray(usage.data.daily) ? usage.data.daily : [];
  const row = daily.find(item => item && item.day === today);
  return metric(readCount(row?.queries), readCount(row?.blocked), "UTC 今日");
}

function statusText(result) {
  if (result.error) return result.error;
  if (result.value === null && result.blocked === null) return "暂无统计数据";
  return result.period;
}
function providerCard(name, data, compact) {
  const detail = data.error
    ? text(data.error, compact ? 8 : 9, COLORS.warn, "medium")
    : stack("row", [
      text(`解析 ${number(data.value)}`, compact ? 9 : 11, COLORS.primary, "semibold", { flex: 1 }),
      text(`拦截 ${number(data.blocked)}`, compact ? 9 : 11, COLORS.warn, "semibold", { flex: 1 }),
    ], { gap: 3, alignItems: "center" });
  return stack("column", [
    stack("row", [text(name, compact ? 9 : 10, COLORS.accent, "bold"), { type: "spacer" }, text(statusText(data), 8, data.error ? COLORS.warn : COLORS.secondary)], { alignItems: "center", gap: 3 }),
    detail,
  ], { gap: 4, padding: compact ? [6, 8] : 9, flex: 1, backgroundColor: COLORS.card, borderRadius: 13, borderWidth: 0.5, borderColor: COLORS.border });
}
function render(data, family) {
  const base = { type: "widget", backgroundGradient: COLORS.gradient, padding: 11, gap: 7, refreshAfter: new Date(Date.now() + 5 * 60000).toISOString() };
  const items = [
    ["DNSForge", data.dnsforge], ["XLXBK", data.xlxbk], ["yqiya DNS", data.yqiya],
  ];
  if (family === "accessoryInline") {
    return { type: "widget", children: [text(items.map(([name, value]) => `${name} ${number(value.value)}/${number(value.blocked)}`).join(" · "), 10)] };
  }
  if (family === "accessoryCircular") {
    return { type: "widget", children: [
      text("DNS", 18, COLORS.accent, "bold"),
      text("Check", 8, COLORS.secondary, "medium"),
    ] };
  }
  if (family === "accessoryRectangular") {
    return { type: "widget", padding: 2, children: items.map(([name, value]) => text(`${name} ${number(value.value)} / 拦截 ${number(value.blocked)}`, 9, COLORS.primary, "medium")) };
  }
  const small = family === "systemSmall";
  const large = family === "systemLarge" || family === "systemExtraLarge";
  const configured = items.filter(([, value]) => value.error !== "未配置账号");
  const hasErrors = configured.some(([, value]) => Boolean(value.error));
  const state = configured.length === 0 ? "SETUP" : hasErrors ? "PARTIAL" : "LIVE";
  const header = stack("row", [
    { type: "image", src: "sf-symbol:point.3.connected.trianglepath.dashed", color: COLORS.accent, width: 13, height: 13 },
    text("DNS CHECK", 9, COLORS.accent, "bold"), { type: "spacer" },
    text(state, 8, hasErrors || configured.length === 0 ? COLORS.warn : COLORS.good, "bold"),
  ], { alignItems: "center", gap: 5 });
  const cards = small
    ? stack("column", items.map(([name, value]) => providerCard(name, value, true)), { gap: 4, flex: 1 })
    : large
      ? stack("column", items.map(([name, value]) => providerCard(name, value, false)), { gap: 6, flex: 1 })
      : stack("row", items.map(([name, value]) => providerCard(name, value, true)), { gap: 4, flex: 1 });
  const footer = text(items.map(([, value]) => value.period).filter(Boolean).join(" · "), 8, COLORS.secondary);
  return { ...base, padding: small ? 9 : large ? 14 : 10, children: [header, cards, footer] };
}

async function readService(fn, ctx, env) {
  try { return await fn(ctx, env); }
  catch (e) { return metric(null, null, "", e?.message || "请求失败"); }
}
export default async function(ctx) {
  const env = ctx.env || {};
  const [dnsforge, xlxbk, yqiya] = await Promise.all([
    readService(dnsForge, ctx, env),
    readService(xlxbk, ctx, env),
    readService(yqiya, ctx, env),
  ]);
  return render({ dnsforge, xlxbk, yqiya }, ctx.widgetFamily || "systemMedium");
}
