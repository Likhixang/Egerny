// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// BEGIN SHARED: IPQry response parsing across Reka, Egern and Surge.
const API = "https://api.ipqry.com";
const DOCS = "https://ipqry.com/docs/";
const HEADERS = { accept: "application/json" };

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

async function collect(get, markIP) {
  const geo = await get(API + "/myip?lang=zh-CN", 4000);
  const key = ipKey(geo?.ip);
  if (!key) throw new Error("IPQry 未返回有效的出口 IP");
  const an = String(geo.asn ?? "").replace(/^AS/i, "");
  const result = {
    displayIP: markIP ? maskIP(geo.ip) : geo.ip,
    ipv6: geo.ip.includes(":"),
    location: [geo.country || geo.countryCode, geo.city || geo.regionName].filter(Boolean).join(" · "),
    network: [/^\d+$/.test(an) ? "AS" + an : "", geo.isp || geo.org].filter(Boolean).join(" · "),
    scores: [],
  };
  try {
    const report = await get(API + "/analysis?ip=" + encodeURIComponent(geo.ip), 13000);
    if (report?.ok !== true || !report.sources || typeof report.sources !== "object" || Array.isArray(report.sources)) {
      throw new Error("分析响应无效");
    }
    if (ipKey(report.ip) !== key) throw new Error("分析结果的 IP 与出口不一致");
    for (const [source, data] of Object.entries(report.sources)) {
      if (data?.status !== "success" || (data.ip && ipKey(data.ip) !== key)) continue;
      const score = data.risk;
      if (Number.isFinite(score) && score >= 0 && score <= 100) result.scores.push({ source, score });
    }
  } catch (error) {
    result.error = error.message || "请求失败";
  }
  return result;
}

function scoreStatus(data) {
  return data.error ? "分析不可用：" + data.error : data.scores.length ? "风险分" : "无可用风险分";
}

// END SHARED

const C = {
  textPrimary: { light: "#101B2B", dark: "#F4F8FF" },
  textSecondary: { light: "#53657B", dark: "#A5B5CA" },
  textTertiary: { light: "#718197", dark: "#7E91AA" },
  widgetBg: { light: "#F3F7FC", dark: "#071321" },
  cardBg: { light: "rgba(255,255,255,0.84)", dark: "rgba(18,37,58,0.88)" },
  cardBorder: { light: "rgba(47,91,138,0.13)", dark: "rgba(147,194,244,0.13)" },
  accent: { light: "#1769C2", dark: "#73B7FF" },
  warn: { light: "#A86107", dark: "#FFC166" },
};

function softGradient() {
  return {
    type: "linear",
    colors: [
      { light: "#F7FAFE", dark: "#0A1A2A" },
      { light: "#E8F1FC", dark: "#10253A" },
      { light: "#E2ECF8", dark: "#071321" }
    ],
    stops: [0, 0.52, 1], startPoint: { x: 0, y: 0 }, endPoint: { x: 1, y: 1 }
  };
}

export default async function (ctx) {
  try {
    const markIP = String(ctx.env?.MarkIP ?? false).toLowerCase() === "true";
    const data = await collect(async (url, timeout) => {
      const response = await ctx.http.get(url, { timeout, headers: HEADERS, redirect: "error", credentials: "omit" });
      if (response.status !== 200) throw new Error("HTTP " + response.status);
      return response.json();
    }, markIP);
    return { ...renderWidget(data, ctx.widgetFamily || "systemMedium"), url: DOCS };
  } catch (error) {
    return { type: "widget", backgroundGradient: softGradient(), padding: 14,
      children: [txt("IPQry", 9, "bold", C.accent), txt("检测暂不可用", 18, "bold"),
        txt(error.message || "请求失败", 10, "medium", C.textSecondary)] };
  }
}

function txt(text, size = 10, weight = "medium", color = C.textPrimary, extra = {}) {
  return { type: "text", text: String(text), font: { size, weight }, textColor: color, maxLines: 1, minScale: 0.65, ...extra };
}
function stack(direction, children, extra = {}) { return { type: "stack", direction, children, ...extra }; }
function scoreRow({source, score}) {
  return stack("row", [txt(source, 9, "semibold", C.textSecondary), { type: "spacer" }, txt(score + "/100", 11, "bold")], { alignItems: "center", gap: 4 });
}
function renderWidget(data, family) {
  const status = scoreStatus(data);
  const compact = family.startsWith("accessory");
  if (compact) {
    const score = data.scores[0];
    const brief = score ? score.source + " " + score.score + "/100" : status;
    if (family === "accessoryInline") return { type: "widget", children: [txt("IPQry · " + brief)] };
    return { type: "widget", padding: 2, children: [txt("IPQry", 10, "bold"), txt(brief, 9)] };
  }
  const small = family === "systemSmall";
  const large = family === "systemLarge" || family === "systemExtraLarge";
  const scores = data.scores.slice(0, large ? 6 : small ? 2 : 3);
  return { type: "widget", backgroundGradient: softGradient(), padding: small ? 10 : 12, gap: 6, children: [
    txt("IPQry · " + status, 9, "bold", data.error ? C.warn : C.accent),
    txt(data.displayIP, data.ipv6 ? 10 : 15, "bold"),
    ...(data.location ? [txt(data.location, 9, "medium", C.textSecondary)] : []),
    ...(!small && data.network ? [txt(data.network, 9, "medium", C.textTertiary)] : []),
    ...(scores.length ? [stack("column", scores.map(scoreRow), { gap: 4, padding: 8, backgroundColor: C.cardBg,
      borderRadius: 12, borderWidth: 0.5, borderColor: C.cardBorder })] : []),
  ] };
}
