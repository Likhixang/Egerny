/* IP 质检 — Surge / Loon / Egern 面板；默认双源 ipbot.net → ipok.io。
 * 仅查询所选源，最多 2 x 9s。
 * 模块总预算 20s。没有共同目标 IP 时不混合各站 self 报告。
 */
// BEGIN SHARED: identical source / response semantics in both hosts.
const SOURCE_IDS = ["ipbot", "ipok"];
const SOURCE_NAMES = { ipbot: "ipbot.net", ipok: "ipok.io" };
const REPORT_TIMEOUT = 9000;

function selectSources(settings = {}) {
  const keys = { ipbot: "SHOW_IPBOT", ipok: "SHOW_IPOK" };
  // 两个独立开关默认开启，仅 false 关闭对应来源。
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
function normalize(id, d) {
  const result = { id, name: SOURCE_NAMES[id], ok: true, ip: d.ip, score: null, countryCode: "", country: "", city: "", asn: "", org: "", rows: [] };
  const add = (label, value) => result.rows.push({ label, value: String(value == null || value === "" ? "未知" : value) });
  if (id === "ipok") {
    const geo = d.geo || {};
    result.ip = geo.ip;
    // IPOK 返回风险分；仅在明确可用时转换为越高越好的纯净度。
    const risk = (typeof d.risk === "number" || typeof d.risk === "string" && d.risk.trim()) ? Number(d.risk) : NaN;
    result.score = d.riskAssessment && d.riskAssessment.scoreAvailable === true && Number.isFinite(risk) && risk >= 0 && risk <= 100 ? numScore(100 - risk) : null;
    result.countryCode = geo.countryCode || ""; result.country = geo.country || "";
    result.city = geo.city || geo.region || ""; result.asn = geo.asn; result.org = geo.asName || geo.isp || "";
    add("网络类型", networkType(d.ipType || d.usageType));
    add("原生性", ({ native: "原生", broadcast: "广播", unknown: "未知" })[d.nativeType] || "未知");
    add("风险参考", d.purityBand && d.purityBand.label);
    add("评估状态", ({ current: "当前", limited: "有限", insufficient: "证据不足" })[d.riskAssessment && d.riskAssessment.status] || "未知");
    add("风险信号", Array.isArray(d.signals) && d.signals.length ? d.signals.join(" / ") : "未知");
    const lists = d.blocklist;
    add("DNSBL", lists && Array.isArray(lists.listed) && lists.checked > 0 ? lists.listed.length + "/" + lists.checked + " 命中" : "未知");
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
  if (id === "ipok") return "https://ipok.io/api/ip" + (ip ? "?ip=" + encodeURIComponent(ip) : "");
  return "https://api.ipbot.net/api/ip/health" + (ip ? "?ip=" + encodeURIComponent(ip) : "");
}
async function readReport(get, id, ip) {
  const headers = { accept: "application/json" };
  const r = await get(reportURL(id, ip), REPORT_TIMEOUT, headers);
  let d;
  try { d = JSON.parse(r.body); } catch (e) { throw new Error("JSON 响应无效"); }
  if (!d || typeof d !== "object") throw new Error("JSON 响应无效");
  const reportedIP = id === "ipok" ? d.geo && d.geo.ip : d.ip;
  if (!ipKey(reportedIP)) throw new Error("响应缺少有效 IP");
  if (ip && ipKey(reportedIP) !== ipKey(ip)) throw new Error("返回 IP 不一致");
  return normalize(id, d);
}
async function collect(get, selected, markIP) {
  let ip = "";
  const seeded = {};
  // Only selected sites are contacted. First successful self report sets the common target.
  // Failed seed is kept as a visible failure; no retries (max 2 x 9s).
  for (const id of selected) {
    try { seeded[id] = await readReport(get, id, ""); ip = seeded[id].ip; break; }
    catch (e) { seeded[id] = failed(id, e); }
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

function parseArg(raw) {
  let markIP = false;
  let policy;
  const settings = {};
  for (const token of String(raw == null ? "" : raw).split(/[;,|]/).map(t => t.trim()).filter(Boolean)) {
    const match = token.match(/^([^=]+)=(.*)$/);
    const key = match ? match[1].trim().toLowerCase() : "";
    const value = match ? match[2].trim() : token;
    if (key === "markip" || !key && /^(true|false)$/i.test(value)) markIP = value.toLowerCase() === "true";
    else if (key === "proxy" && value) policy = value;
    else if (["show_ipbot", "show_ipok"].includes(key)) settings[key.toUpperCase()] = value;
  }
  return { markIP, policy, source: selectSources(settings) };
}
function request(url, timeout, headers, policy) {
  return new Promise((resolve, reject) => {
    // Callback host timeout is seconds; watchdog also covers hosts that ignore it.
    let timer;
    if (typeof setTimeout === "function") timer = setTimeout(() => reject(new Error("请求超时")), timeout);
    $httpClient.get({ url, headers, ...(policy ? { policy } : {}), timeout: timeout / 1000 }, (err, resp, body) => {
      if (timer !== undefined && typeof clearTimeout === "function") clearTimeout(timer);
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
    const get = (url, timeout, headers) => request(url, timeout, headers, args.policy);
    const d = await collect(get, args.source, args.markIP);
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
