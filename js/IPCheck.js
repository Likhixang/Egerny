/* IP 质检 — Surge / Loon / Egern 面板；默认三源。
 * 仅查询所选源。含 NC：trace 6s + 并发报告 9s；其余：最多 2 x 9s。
 * 模块总预算 20s。没有共同目标 IP 时不混合各站 self 报告。
 */
// BEGIN SHARED: identical source / response semantics in both hosts.
const NC_BASE = "https://ip.net.coffee";
const SOURCE_IDS = ["nc", "ipx", "ipbot"];
const SOURCE_NAMES = { nc: "Net.Coffee", ipx: "ipx.al", ipbot: "ipbot.net" };
const TRACE_TIMEOUT = 6000;
const REPORT_TIMEOUT = 9000;

function parseSource(raw) {
  const text = String(raw == null ? "" : raw).trim().toLowerCase();
  if (!text || ["三源", "all", "auto", "默认"].includes(text)) return SOURCE_IDS.slice();
  const aliases = { "net.coffee": "nc", netcoffee: "nc", "net-coffee": "nc", coffee: "nc", nc: "nc", "ipx.al": "ipx", ipx: "ipx", "ipbot.net": "ipbot", ipbot: "ipbot" };
  const ids = text.replace(/^仅\s*/, "").split(/\s*\+\s*/).map(t => aliases[t.trim()]);
  if (ids.some(id => !id)) throw new Error("Source 无效：请选择三源或用 + 连接数据源");
  return SOURCE_IDS.filter(id => ids.includes(id));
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
  if (!d || typeof d !== "object" || !ipKey(d.ip)) throw new Error("响应缺少有效 IP");
  if (ip && ipKey(d.ip) !== ipKey(ip)) throw new Error("返回 IP 不一致");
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
    state: !usable.length ? "所有数据源不可用" : usable.length !== sources.length ? "部分数据源不可用" : "响应正常",
    note: "口径不同，仅供参考" };
}
function failed(id, e) { return { id, name: SOURCE_NAMES[id], ok: false, score: null, error: e.message || "请求失败", rows: [] }; }
// END SHARED

function parseArg(raw) {
  let markIP = false, source;
  for (const token of String(raw == null ? "" : raw).split(/[;,|]/).map(t => t.trim()).filter(Boolean)) {
    const match = token.match(/^([^=]+)=(.*)$/);
    const key = match ? match[1].trim().toLowerCase() : "";
    const value = match ? match[2].trim() : token;
    if (key === "markip" || !key && /^(true|false)$/i.test(value)) markIP = value.toLowerCase() === "true";
    else if (key === "source" || !key) source = value;
  }
  return { markIP, source: parseSource(source) };
}
function request(url, timeout, headers) {
  return new Promise((resolve, reject) => {
    // Callback host timeout is seconds; watchdog also covers hosts that ignore it.
    let timer;
    if (typeof setTimeout === "function") timer = setTimeout(() => reject(new Error("请求超时")), timeout);
    $httpClient.get({ url, headers, timeout: timeout / 1000 }, (err, resp, body) => {
      if (timer !== undefined) clearTimeout(timer);
      if (err) return reject(new Error("网络请求失败"));
      const status = resp && (resp.status || resp.statusCode);
      if (Number(status) !== 200) return reject(new Error("HTTP " + (status || "未知")));
      resolve({ body: typeof body === "string" ? body : String(body) });
    });
  });
}
async function main() {
  try {
    const args = parseArg(typeof $argument === "undefined" ? "" : $argument);
    const d = await collect(request, args.source, args.markIP);
    const lines = ["出口：" + d.displayIP + " · " + d.location, "网络：" + d.network];
    for (const s of d.sources) {
      lines.push(s.name + "：" + (!s.ok ? "不可用（" + s.error + "）" : (s.score === null ? "无评分" : s.score + "分") + " · " + s.rows.slice(0, 4).map(r => r.label + " " + r.value).join(" · ")));
    }
    lines.push(d.overall === null ? "参考均分：无评分" : "参考均分：" + d.overall + "分（" + d.scoreCount + "/" + d.sources.length + " 源）");
    lines.push(d.state + " · " + d.note);
    $done({ title: "IP 质检", content: lines.join("\n"), icon: d.overall === null ? "questionmark.circle" : "chart.bar.xaxis" });
  } catch (e) {
    $done({ title: "IP 质检", content: "检测失败：" + (e.message || "未知错误"), icon: "network.slash" });
  }
}
main();
