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

function reportLines(data) {
  return [
    ["出口：" + data.displayIP, data.location].filter(Boolean).join(" · "),
    ...(data.network ? ["网络：" + data.network] : []),
    "IPQry · " + scoreStatus(data),
    ...data.scores.map(({ source, score }) => source + "：" + score + "/100"),
  ];
}
// END SHARED

function getJSON(url, timeout, policy) {
  return new Promise((resolve, reject) => {
    $httpClient.get({ url, headers: HEADERS, policy, timeout: timeout / 1000, "auto-redirect": false }, (error, response, body) => {
      if (error) return reject(new Error("网络请求失败"));
      const status = response?.status ?? response?.statusCode;
      if (Number(status) !== 200) return reject(new Error("HTTP " + status));
      try { resolve(JSON.parse(body)); }
      catch { reject(new Error("JSON 响应无效")); }
    });
  });
}

async function main() {
  const title = "IP 质检";
  const args = {};
  for (const part of String(typeof $argument === "undefined" ? "" : $argument).split(";")) {
    const i = part.indexOf("=");
    if (i >= 0) args[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  try {
    const data = await collect((url, timeout) => getJSON(url, timeout, args.proxy || "DIRECT"),
      String(args.markip).toLowerCase() === "true");
    $done({ title, content: reportLines(data).join("\n"), icon: data.error ? "questionmark.circle" : "chart.bar.xaxis" });
  } catch (error) {
    $done({ title, content: "检测失败：" + (error.message || "请求失败"), icon: "network.slash" });
  }
}
main();
