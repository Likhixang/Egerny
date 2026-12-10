/* IP 质检 — Egern 原生小组件；默认三源，支持任意单源 / 两源。
 * 仅查询所选源；同一出口 IP。总预算 20s：含 NC 时 6s + 并发 9s，
 * 不含 NC 时选中源 self 9s + 同 IP 报告 9s（或另一个选中源 self）。
 */
const CHECK_LOGO = "data:image/png;base64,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";
// BEGIN SHARED: identical source / response semantics in both hosts.
const NC_BASE = "https://ip.net.coffee";
const SOURCE_IDS = ["nc", "ipx", "ipbot"];
const SOURCE_NAMES = { nc: "Net.Coffee", ipx: "ipx.al", ipbot: "ipbot.net" };
const TRACE_TIMEOUT = 6000;
const REPORT_TIMEOUT = 9000;

function selectSources(settings = {}) {
  const keys = { nc: "SHOW_NETCOFFEE", ipx: "SHOW_IPX", ipbot: "SHOW_IPBOT" };
  // 三个独立开关默认开启，仅 false 关闭对应来源。
  return SOURCE_IDS.filter(id => String(settings[keys[id]] ?? "").trim().toLowerCase() !== "false");
}
function numScore(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
}
// Canonical identity accepts equivalent IPv6 spellings, not malformed / missing IPs.
function ipKey(raw) {
  const ip = String(raw || "").toLowerCase();
  function v4(s) {
    const p = s.split(".");
    return p.length === 4 && p.every(v => /^\d{1,3}$/.test(v) && Number(v) <= 255) ? p.map(Number) : null;
  }
  if (!ip.includes(":")) { const p = v4(ip); return p ? p.join(".") : ""; }
  let value = ip;
  if (value.includes(".")) {
    const last = value.lastIndexOf(":");
    const tail = v4(value.slice(last + 1));
    if (!tail) return "";
    value = value.slice(0, last + 1) + ((tail[0] << 8) | tail[1]).toString(16) + ":" + ((tail[2] << 8) | tail[3]).toString(16);
  }
  if (!/^[0-9a-f:]+$/.test(value) || value.split("::").length > 2) return "";
  const halves = value.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  if (![...left, ...right].every(v => /^[0-9a-f]{1,4}$/.test(v))) return "";
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return "";
  return [...left, ...Array(missing).fill("0"), ...right].map(v => parseInt(v, 16).toString(16)).join(":");
}
function maskIP(ip) {
  if (!ip) return "";
  if (ip.includes(":")) return ipKey(ip).split(":").slice(0, 2).join(":") + ":*:*:*:*:*:*";
  return ip.split(".").slice(0, 2).join(".") + ".*.*";
}
function flagEmoji(cc) {
  if (!/^[a-z]{2}$/i.test(cc || "")) return "";
  const code = cc.toUpperCase() === "TW" ? "CN" : cc.toUpperCase();
  return String.fromCodePoint(...code.split("").map(c => 127397 + c.charCodeAt(0)));
}
function tri(value) { return value === true ? "命中" : value === false ? "未命中" : "未知"; }
function networkType(kind) {
  return ({ hosting: "机房 IP", datacenter: "机房 IP", residential: "住宅 IP", mobile: "移动网络", business: "企业网络", isp: "ISP 网络" })[kind] || kind || "类型未知";
}
function abuserZh(level) {
  return ({ "very low": "极低", low: "低", elevated: "偏高", high: "高" })[String(level).toLowerCase()] || level || "未知";
}
function normalize(id, d) {
  const result = { id, name: SOURCE_NAMES[id], ok: true, ip: d.ip, score: null, countryCode: "", country: "", city: "", asn: "", org: "", rows: [] };
  const add = (label, value) => result.rows.push({ label, value: String(value == null || value === "" ? "未知" : value) });
  if (id === "nc") {
    result.score = numScore(d.trust_score);
    result.countryCode = d.countryCode || ""; result.country = d.country || "";
    result.city = d.city || d.region || ""; result.asn = d.asn; result.org = d.asOrganization || "";
    add("网络类型", d.isResidential === true ? "住宅 IP" : d.is_datacenter === true ? "机房 IP" : "类型未知");
    add("滥用等级", abuserZh((String(d.abuser_score || "").match(/\(([^)]+)\)/) || [])[1]));
    add("AI 判定", d.ai_verdict && d.ai_verdict.label);
    add("RPKI", d.rpki_status);
    for (const [key, label] of [["is_proxy", "代理"], ["is_vpn", "VPN"], ["is_tor", "Tor"], ["is_abuser", "滥用"], ["is_crawler", "爬虫"]]) add(label, tri(d[key]));
  } else if (id === "ipx") {
    result.score = numScore(d.health && d.health.score);
    result.countryCode = d.location && d.location.country || "";
    result.city = d.location && d.location.city || ""; result.asn = d.asn; result.org = d.org || "";
    add("网络类型", networkType(d.type && d.type.verdict || d.health && d.health.ipType));
    const native = d.native && d.native.verdict;
    add("原生性", native === "native" ? "原生 IP" : native || "未知");
    const human = d.network && d.network.humanPct;
    add("ASN 人类流量", typeof human === "number" && Number.isFinite(human) && human >= 0 && human <= 100 ? human + "%" : "未知");
    add("健康等级", d.health && d.health.grade);
    const lists = d.dnsbl && d.dnsbl.supported === true && Array.isArray(d.dnsbl.list) ? d.dnsbl.list : [];
    const checked = lists.filter(v => v && ["listed", "clean"].includes(v.status));
    add("DNSBL", checked.length ? checked.filter(v => v.status === "listed").length + "/" + checked.length + " 命中" : "未知");
    add("RPKI", d.routing && d.routing.rpki);
    const cov = d.health && d.health.coverage;
    add("情报覆盖", cov && Number.isFinite(cov.intel) && Number.isFinite(cov.intelTotal) ? cov.intel + "/" + cov.intelTotal : "未知");
  } else {
    result.score = numScore(d.score);
    // API country is a name, never an ISO2 flag code.
    result.country = d.country || ""; result.city = d.city || d.region || ""; result.asn = d.asn; result.org = d.isp || "";
    const f = d.flags || {};
    add("网络类型", f.residential === true ? "住宅 IP" : f.mobile === true ? "移动网络" : f.datacenter === true ? "机房 IP" : "类型未知");
    add("健康状态", ({ good: "良好", moderate: "一般", poor: "较差", unknown: "未知" })[d.status] || "未知");
    for (const [key, label] of [["proxy", "代理"], ["vpn", "VPN"], ["tor", "Tor"], ["abuser", "滥用"], ["crawler", "爬虫"]]) add(label, tri(f[key]));
  }
  result.asn = result.asn ? "AS" + String(result.asn).replace(/^AS/i, "") : "AS --";
  return result;
}
function reportURL(id, ip) {
  if (id === "nc") return NC_BASE + "/api/iprisk/" + encodeURIComponent(ip);
  if (id === "ipx") return "https://ipx.al/" + (ip ? encodeURIComponent(ip) + "/" : "") + "json";
  return "https://api.ipbot.net/api/ip/health" + (ip ? "?ip=" + encodeURIComponent(ip) : "");
}
async function readReport(get, id, ip) {
  const headers = { accept: "application/json" };
  if (id === "nc") headers.referer = NC_BASE + "/ip/" + ip;
  const r = await get(reportURL(id, ip), REPORT_TIMEOUT, headers);
  let d;
  try { d = JSON.parse(r.body); } catch (e) { throw new Error("JSON 响应无效"); }
  if (!d || typeof d !== "object") throw new Error("JSON 响应无效");
  if (id !== "nc") {
    if (!ipKey(d.ip)) throw new Error("响应缺少有效 IP");
    if (ip && ipKey(d.ip) !== ipKey(ip)) throw new Error("返回 IP 不一致");
  }
  return normalize(id, d);
}
async function collect(get, selected, markIP) {
  let ip = "";
  const seeded = {};
  if (selected.includes("nc")) {
    try {
      const r = await get(NC_BASE + "/cdn-cgi/trace", TRACE_TIMEOUT, {});
      const line = r.body.split(/\r?\n/).find(l => l.startsWith("ip="));
      ip = line ? line.slice(3).trim() : "";
      if (!ipKey(ip)) ip = "";
    } catch (e) { ip = ""; }
  } else {
    // Only selected sites are contacted. First successful self report sets the common target.
    // Failed seed is kept as a visible failure; no unbounded retries (max 2 x 9s).
    for (const id of selected) {
      try { seeded[id] = await readReport(get, id, ""); ip = seeded[id].ip; break; }
      catch (e) { seeded[id] = failed(id, e); }
    }
  }
  const sources = await Promise.all(selected.map(async id => {
    if (seeded[id]) return seeded[id];
    if (!ip) return failed(id, new Error("出口 IP 不可用"));
    try { return await readReport(get, id, ip); }
    catch (e) { return failed(id, e); }
  }));
  const usable = sources.filter(s => s.ok);
  const scores = usable.map(s => s.score).filter(s => s !== null);
  const overall = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  const geo = usable.find(s => s.countryCode || s.country || s.city);
  const net = usable.find(s => s.org || s.asn !== "AS --");
  return { sources, overall, scoreCount: scores.length, displayIP: ip ? markIP ? maskIP(ip) : ip : "未知 IP",
    ipv6: ip.includes(":"), location: geo ? [flagEmoji(geo.countryCode), geo.city, geo.country || geo.countryCode].filter(Boolean).join(" ") : "未知位置",
    network: net ? [net.asn, net.org].filter(Boolean).join(" · ") : "未知网络",
    state: !sources.length ? "未启用数据源" : !usable.length ? "所有数据源不可用" : usable.length !== sources.length ? "部分数据源不可用" : "响应正常",
    note: "口径不同，仅供参考" };
}
function failed(id, e) { return { id, name: SOURCE_NAMES[id], ok: false, score: null, error: e.message || "请求失败", rows: [] }; }
// END SHARED

const C = {
  textPrimary: { light: "#151515", dark: "#FFFFFF" },
  textSecondary: { light: "#6E6E73", dark: "#98989D" },
  textTertiary: { light: "#8E8E93", dark: "#636366" },

  widgetBg: { light: "#FFFFFF", dark: "#151515" },
  cardBg: { light: "rgba(255,255,255,0.65)", dark: "rgba(255,255,255,0.08)" },
  cardBorder: { light: "rgba(0,0,0,0.07)", dark: "rgba(255,255,255,0.10)" },
  pillBg: { light: "rgba(0,0,0,0.05)", dark: "rgba(255,255,255,0.10)" }
};

// 统一渐变：四个组件共用同一套深度（浅色明度 97.6% → 93.6%，深色 14.5% → 6.8%），
// 色相随当前时刻缓慢漂移，并按小时桶做确定性微调 —— 每次刷新都可能略有不同。
const GRAD_HUE = 160; // IP 质检 · 绿

function gradHsl(h, s, l) {
  const hue = ((h % 360) + 360) % 360;
  const amp = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const channel = n => {
    const k = (n + hue / 30) % 12;
    const c = l / 100 - amp * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, "0");
  };
  return "#" + channel(0) + channel(8) + channel(4);
}

function softGradient() {
  const now = new Date();
  const hours = now.getHours() + now.getMinutes() / 60;
  const slow = Math.sin((hours / 24) * Math.PI * 2) * 9;
  const jitter = Math.abs((Math.sin(Math.floor(now.getTime() / 3600000) * 12.9898) * 43758.5453) % 1);
  const hue = (GRAD_HUE + slow + (jitter - 0.5) * 6 + 360) % 360;
  const lift = (jitter - 0.5) * 1.8;
  const mix = (a, b, t) => a + (b - a) * t;
  const stop = (dh, t) => ({
    light: gradHsl(hue + dh, mix(56, 44, t), mix(97.6, 93.6, t) + lift * 0.5),
    dark: gradHsl(hue + dh, mix(38, 30, t), mix(14.5, 6.8, t) + lift * 0.6)
  });
  return {
    type: "linear",
    colors: [stop(0, 0), stop(16, 0.5), stop(-12, 1)],
    stops: [0, 0.55, 1],
    startPoint: { x: 0, y: 0 },
    endPoint: { x: 1, y: 1 }
  };
}



export default async function (ctx) {
  try {
    const env = ctx.env || {};
    const selected = selectSources(env);
    const mark = String(env.MarkIP ?? env.mark_ip ?? "false").toLowerCase() === "true";
    const d = await collect(async (url, timeout, headers) => {
      const r = await ctx.http.get(url, { timeout, headers });
      if (r.status !== 200) throw new Error("HTTP " + r.status);
      return { body: await r.text() };
    }, selected, mark);
    return renderWidget(d, ctx.widgetFamily || "systemMedium");
  } catch (e) {
    return { type: "widget", backgroundGradient: softGradient(), padding: 10,
      children: [txt("IP质检", 12, "bold"), txt(e.message || "检测失败", 10)] };
  }
}
function scoreColor(score) {
  return score === null ? C.textSecondary : score >= 80 ? "rgb(52,199,89)" : score >= 60 ? "rgb(48,176,199)" : score >= 40 ? "rgb(255,149,0)" : "rgb(255,59,48)";
}
function txt(text, size = 10, weight = "medium", color = C.textPrimary, extra = {}) {
  return { type: "text", text: String(text), font: { size, weight }, textColor: color, maxLines: 1, minScale: 0.65, ...extra };
}
function stack(direction, children, extra = {}) { return { type: "stack", direction, children, ...extra }; }
function card(children, extra = {}) {
  return stack("column", children, { gap: 3, padding: 8, backgroundColor: C.cardBg, borderRadius: 12, borderWidth: 0.5, borderColor: C.cardBorder, ...extra });
}
function sourceRow(s, small = false) {
  return stack("row", [txt(s.name, small ? 9 : 10, "bold", C.textSecondary), { type: "spacer" },
    txt(s.ok ? s.score === null ? "无评分" : s.score + "分" : "不可用", small ? 10 : 12, "bold", scoreColor(s.score))], { alignItems: "center", gap: 3 });
}
function sourceCard(s, detailCount, compact) {
  return card([txt(s.name, 10, "bold", C.textSecondary),
    txt(s.ok ? s.score === null ? "无评分" : s.score + "分" : "不可用", compact ? 17 : 22, "heavy", scoreColor(s.score)),
    ...(s.ok ? s.rows.slice(0, detailCount).map(r => txt(r.label + " · " + r.value, compact ? 9 : 10, "medium", C.textSecondary))
      : [txt(s.error, 9, "medium", C.textSecondary, { maxLines: 2 })])], { flex: 1 });
}
function summary(d) { return d.overall === null ? "无评分" : "参考均分 " + d.overall; }
function sourceStatus(d) { return d.sources.map(s => s.name + (s.ok ? s.score === null ? " 无评分" : " " + s.score : " 不可用")).join(" · "); }
function renderWidget(d, family) {
  const base = { type: "widget", backgroundGradient: softGradient(), padding: 12 };
  if (!d.sources.length) return { ...base, children: [txt("IP质检", 12, "bold"), txt("未启用数据源", 10)] };
  // Lockscreen families have intentionally minimal layouts, not shrunken home cards.
  if (family === "accessoryInline") return { type: "widget", children: [txt("IP质检 · " + summary(d) + " · " + sourceStatus(d), 10)] };
  if (family === "accessoryCircular") {
    const failed = d.sources.filter(s => !s.ok);
    return { type: "widget", children: [
      { type: "image", src: gauge(d.overall, d.overall === null ? "无评分" : "参考"), width: 56, height: 56 },
      txt(failed.length ? failed.map(s => s.id === "nc" ? "NC" : s.id).join("/") + "不可用" : d.sources.length + "源", 8, "medium", C.textSecondary)
    ] };
  }
  if (family === "accessoryRectangular") return { type: "widget", padding: 2, children: [
    txt("IP质检 · " + summary(d), 11, "bold"), txt(d.displayIP, d.ipv6 ? 9 : 11, "semibold"),
    ...d.sources.map(s => sourceRow(s, true))
  ] };
  const small = family === "systemSmall";
  const large = family === "systemLarge" || family === "systemExtraLarge";
  const header = stack("row", [{ type: "image", src: CHECK_LOGO, width: 12, height: 12, borderRadius: 3 },
    txt("IP质检", 12, "semibold"), { type: "spacer" }, txt(summary(d), small ? 9 : 10, "bold", scoreColor(d.overall))], { gap: 4, alignItems: "center" });
  const identity = stack("column", [
    txt(d.displayIP, d.ipv6 ? small ? 12 : 15 : small ? 15 : 18, "bold"),
    stack("row", [{ type: "spacer" }, txt(d.location + (small ? "" : " · " + (d.ipv6 ? "IPv6" : "IP")), 10, "medium", C.textSecondary), { type: "spacer" }], { alignItems: "center" }),
    ...(!small ? [stack("row", [{ type: "spacer" }, txt(d.network, 9, "medium", C.textTertiary), { type: "spacer" }], { alignItems: "center" })] : [])
  ], { gap: 2 });
  if (small) return { ...base, padding: 10, gap: 5, children: [header, identity,
    card(d.sources.map(s => sourceRow(s, true)), { padding: [5, 6], gap: 3 }),
    ...(d.sources.length === 1 ? [txt(d.sources[0].ok ? d.sources[0].rows[0].value : d.sources[0].error, 9, "medium", C.textSecondary)] : []),
    txt(d.state === "响应正常" ? "仅供参考" : d.state, 8, "medium", C.textTertiary)
  ] };
  // Single source expands to detail; 2/3 sources retain equal-width failure placeholders.
  const count = large ? d.sources.length === 3 ? 4 : 6 : d.sources.length === 1 ? 2 : 1;
  const cards = stack("row", d.sources.map(s => sourceCard(s, count, !large || d.sources.length === 3)), { gap: 6, flex: 1 });
  return { ...base, padding: large ? 16 : [10, 12], gap: large ? 9 : 4, children: [header, identity, cards,
    ...(large ? [card([txt(d.state, 11, "semibold", C.textSecondary),
      txt(d.scoreCount + "/" + d.sources.length + " 源有评分 · " + d.note, 10, "medium", C.textTertiary),
      ...d.sources.filter(s => !s.ok).map(s => txt(s.name + " · " + s.error, 10, "medium", C.textSecondary))])] : []),
    txt(large ? sourceStatus(d) : d.state + " · " + d.note, 9, "medium", C.textTertiary)
  ] };
}
function gauge(value, label) {
  const score = value === null ? "—" : String(value);
  const color = value === null ? "rgb(142,142,147)" : scoreColor(value);
  const dash = (value === null ? 0 : value / 100) * 150.8;
  return "data:image/svg+xml," + `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 56 56'><circle cx='28' cy='28' r='24' fill='none' stroke='rgba(128,128,128,0.18)' stroke-width='4'/><circle cx='28' cy='28' r='24' fill='none' stroke='${color}' stroke-width='4' stroke-dasharray='${dash} 150.8' transform='rotate(-90 28 28)'/><text x='28' y='29' text-anchor='middle' font-family='-apple-system,sans-serif' font-size='18' font-weight='800' fill='${color}'>${score}</text><text x='28' y='41' text-anchor='middle' font-family='-apple-system,sans-serif' font-size='8' fill='rgb(142,142,147)'>${label}</text></svg>`;
}
