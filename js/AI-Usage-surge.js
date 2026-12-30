/* AI Usage — Surge 信息面板。平台适配和指标归一化来自 AI-Usage.js。
 * 修改平台接口时同步两版；Surge 面板只渲染纯文本，不使用 Egern Widget DSL。
 */

// 配置、HTTP 与指标归一化。所有余额/配额只来自上游，不生成演示数据。
const PROVIDER_METAS = {
  cliproxyapi: { title: "CLIProxyAPI" },
  codex2api: { title: "Codex2API" },
  axonhub: { title: "AxonHub" },
  sub2api: { title: "Sub2API" },
  newapi: { title: "New API" },
  deepseek: { title: "DeepSeek" },
  agy: { title: "Agy Tools" },
};

function envText(env, ...keys) {
  for (const key of keys) {
    if (env[key] !== undefined && env[key] !== null && String(env[key]).trim()) return String(env[key]).trim();
  }
  return "";
}

function normalizeProvider(value) {
  const key = String(value || "CLIProxyAPI").trim().toLowerCase().replace(/[\s_-]+/g, "");
  return ({ cliproxy: "cliproxyapi", agytools: "agy" })[key] || key;
}

function readConfig(ctx) {
  const env = ctx.env || {};
  const provider = normalizeProvider(envText(env, "PROVIDER", "provider"));
  if (!PROVIDER_METAS[provider]) throw new Error("不支持的平台，请在 PROVIDER 中选择服务平台");
  const rawUrl = envText(env, "SERVER_URL", "server_url") || (provider === "deepseek" ? "https://api.deepseek.com" : "");
  if (!rawUrl) throw new Error("请填写 SERVER_URL（手机可访问的服务地址，不是服务器自身的 localhost）");
  // 不自动猜端口，不向另一个 origin 回退，也不接受 URL 内嵌凭据。
  if (/[\\\u0000-\u0020]/.test(rawUrl)) throw new Error("SERVER_URL 不能包含空白、反斜杠或控制字符");
  if (!/^https?:\/\/[^\s/?#@]+(?::\d+)?(?:\/[^\s?#]*)?$/i.test(rawUrl)) throw new Error("SERVER_URL 必须是 http(s) 地址，不能包含账号密码、query 或 fragment");
  let baseUrl = rawUrl.replace(/\/+$/, "");
  const suffixes = {
    cliproxyapi: /\/v(?:0|8)\/management$/i,
    codex2api: /\/api\/admin$/i,
    axonhub: /\/admin(?:\/graphql)?$/i,
    sub2api: /\/(?:api\/v1|v1)$/i,
    newapi: /\/(?:api|v1)$/i,
    deepseek: /\/v1$/i,
  };
  if (suffixes[provider]) baseUrl = baseUrl.replace(suffixes[provider], "");
  const apiKey = envText(env, "API_KEY", "api_key", "MANAGEMENT_KEY", "ADMIN_KEY").replace(/^Bearer\s+/i, "");
  const modeValue = envText(env, "AUTH_MODE").toLowerCase();
  const mode = ({ "api key": "api_key", "api-key": "api_key", "user token": "user", "admin key": "admin" })[modeValue] || modeValue || "auto";
  if (!["auto", "admin", "api_key", "user"].includes(mode)) throw new Error("AUTH_MODE 只能是 Auto / Admin / API Key / User");
  const email = envText(env, "EMAIL", "email");
  const password = String(env.PASSWORD ?? env.password ?? "");
  const userId = envText(env, "USER_ID");
  const maskAccount = envText(env, "MASK_ACCOUNT", "MaskAccount", "mask_account").toLowerCase() === "true";
  return { provider, baseUrl, apiKey, mode, email, password, userId, maskAccount, filter: envText(env, "FILTER") };
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean" || (typeof value === "string" && !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function timestampMs(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = numberOrNull(value);
  const ms = numeric !== null ? (numeric < 1e12 ? numeric * 1000 : numeric) : Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function percentMetric(label, used, resetAt) {
  const n = numberOrNull(used);
  return { label, kind: "percent", remaining: n === null || n < 0 ? null : Math.max(0, Math.min(1, 1 - n / 100)), used: n, resetAt: timestampMs(resetAt) };
}

function balanceMetric(label, remaining, currency, total) {
  return { label, kind: currency ? "balance" : "number", remaining: numberOrNull(remaining), currency: currency || "", total: numberOrNull(total) };
}

function accountRecord(raw = {}) {
  return { id: String(raw.id ?? raw.name ?? "account"), name: String(raw.name || raw.email || "账号"), email: String(raw.email || ""), provider: String(raw.provider || ""), plan: String(raw.plan || ""), status: raw.status || "unknown", statusLabel: raw.statusLabel || "", metrics: raw.metrics || [], error: raw.error || null };
}

function statusFrom(value, disabled, unavailable) {
  const s = String(value || "").toLowerCase();
  if (disabled || ["disabled", "inactive", "banned"].includes(s)) return "disabled";
  if (unavailable || ["error", "abnormal", "expired", "unauthorized", "cooldown", "rate_limited", "quota_exhausted"].includes(s)) return "error";
  if (["ready", "active", "enabled", "healthy", "ok"].includes(s)) return "ready";
  return "unknown";
}

function httpError(status) {
  const hints = { 400: "请求参数不匹配", 401: "凭据无效或已过期", 403: "权限不足或远程管理未开放", 404: "接口不存在，请核对服务类型和地址", 429: "请求过于频繁，请稍后刷新" };
  const error = new Error(`HTTP ${status} · ${hints[status] || "服务返回异常"}`);
  error.status = status;
  return error;
}

async function requestJSON(ctx, url, options = {}) {
  let response;
  try {
    const { method = "GET", ...rest } = options;
    response = await ctx.http[method.toLowerCase()](url, { timeout: 5000, redirect: "error", credentials: "omit", ...rest });
  } catch (_) {
    throw new Error("连接失败或超时，请检查地址、网络和 TLS 证书");
  }
  if (!response || response.status < 200 || response.status >= 300) throw httpError(response?.status || 0);
  try { return await response.json(); } catch (_) { throw new Error("接口返回的不是有效 JSON，请检查服务地址"); }
}

function authHeaders(key, extra = {}) {
  return { Accept: "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}), ...extra };
}

function requireKey(config) {
  if (!config.apiKey) throw new Error("请填写 API_KEY，凭据类型以当前平台说明为准");
}

function filterAccounts(accounts, filter) {
  if (!filter) return accounts;
  const terms = filter.split(/[,，]/).map(s => s.trim().toLowerCase()).filter(Boolean);
  return accounts.flatMap((acc, index) => {
    const identity = [acc.name, acc.email, acc.provider, acc.plan].join(" ").toLowerCase();
    if (terms.some(term => /^\d+$/.test(term) ? index + 1 === Number(term) : identity.includes(term))) return [acc];
    const metrics = (acc.metrics || []).filter(metric => terms.some(term => !/^\d+$/.test(term) && String(metric.label || "").toLowerCase().includes(term)));
    return metrics.length ? [{ ...acc, metrics }] : [];
  });
}

// 非加密指纹只用于缓存隔离，不用于鉴权；不持久化密钥、密码、请求头或原始 API 响应。
function cacheFingerprint(text) {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 16777619);
    b = Math.imul(b ^ text.charCodeAt(i), 2246822519);
  }
  return `${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}`;
}

function redactSnapshot(snapshot, config) {
  const secrets = [config.apiKey, config.password].filter(Boolean).sort((a, b) => b.length - a.length);
  return JSON.parse(JSON.stringify(snapshot, (key, value) => {
    if (typeof value !== "string") return value;
    let text = value;
    secrets.forEach(secret => { text = text.split(secret).join("[REDACTED]"); });
    return text.replace(/Bearer\s+[^\s"<>]+/gi, "Bearer [REDACTED]");
  }));
}

function cacheKey(config) {
  return `ai_usage_v2_${cacheFingerprint(JSON.stringify([config.provider, config.baseUrl, config.mode, config.email, config.userId, config.apiKey, config.password, config.filter]))}`;
}


// CLIProxyAPI official management API adapter.
// v0 is tried first for existing deployments; v8 is used only after a 404.

const CLIPROXY_CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CLIPROXY_CODEX_HEADERS = {
  Authorization: "Bearer $TOKEN$",
  "Content-Type": "application/json",
  "User-Agent": "codex-tui/0.149.1 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.149.1)",
};
const CLIPROXY_QUOTA_CONCURRENCY = 6;
const CLIPROXY_MAX_QUOTA_ACCOUNTS = 6;
const CLIPROXY_UNKNOWN_METRIC = "配额（未知）";

function cliproxyManagementHeaders(config) {
  return authHeaders("", { "X-Management-Key": config.apiKey });
}

function cliproxyErrorMessage(error) {
  return String(error?.message || "CLIProxyAPI 请求失败").replace(/Bearer\s+[^\s"<>]+/gi, "Bearer [REDACTED]");
}

async function cliproxyManagementJSON(ctx, config, v0Path, v8Path) {
  const headers = cliproxyManagementHeaders(config);
  try {
    return await requestJSON(ctx, `${config.baseUrl}/v0/management${v0Path}`, { headers });
  } catch (error) {
    // A credential/auth failure is not a version probe. Never retry 401/403.
    if (error?.status !== 404) throw error;
    return requestJSON(ctx, `${config.baseUrl}/v8/management${v8Path}`, { headers });
  }
}

async function cliproxyGenericJSON(ctx, config, v0Path, v8Path, body) {
  const headers = cliproxyManagementHeaders(config);
  let response;
  try {
    response = await ctx.http.post(`${config.baseUrl}/v0/management${v0Path}`, {
      timeout: 4000, redirect: "error", credentials: "omit", headers, body,
    });
  } catch (_) {
    throw new Error("连接失败或超时，请检查地址、网络和 TLS 证书");
  }
  if (response?.status === 404) {
    try {
      response = await ctx.http.post(`${config.baseUrl}/v8/management${v8Path}`, {
        timeout: 4000, redirect: "error", credentials: "omit", headers, body,
      });
    } catch (_) {
      throw new Error("连接失败或超时，请检查地址、网络和 TLS 证书");
    }
  }
  if (!response || response.status < 200 || response.status >= 300) throw httpError(response?.status || 0);
  try { return await response.json(); } catch (_) { throw new Error("接口返回的不是有效 JSON，请检查服务地址"); }
}

function cliproxyJSONBody(value) {
  if (value && typeof value === "object") return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (_) { return null; }
  }
  return null;
}

function cliproxyUnknownMetric(detail = "该账号类型暂无已适配配额接口") {
  const metric = percentMetric(CLIPROXY_UNKNOWN_METRIC, null, null);
  metric.detail = detail;
  return metric;
}

function cliproxyAuthRecord(raw) {
  const type = String(raw?.type || raw?.provider || "").trim();
  const email = String(raw?.email || "").trim();
  const claims = raw?.id_token && typeof raw.id_token === "object" ? raw.id_token : {};
  const plan = String(raw?.plan || raw?.plan_type || claims.plan_type || "").trim();
  const statusValue = raw?.status || (raw?.disabled ? "disabled" : raw?.unavailable ? "error" : "unknown");
  const unavailable = raw?.unavailable === true || ["error", "abnormal", "expired", "unauthorized", "cooldown", "rate_limited"].includes(String(statusValue).toLowerCase());
  const id = raw?.auth_index ?? raw?.id ?? raw?.name ?? "account";
  return {
    raw,
    record: accountRecord({
      id,
      name: raw?.name || email || raw?.label || raw?.account || "账号",
      email,
      provider: type,
      plan,
      status: statusFrom(statusValue, raw?.disabled === true, unavailable),
      statusLabel: String(raw?.status_message || raw?.status || ""),
      metrics: [],
    }),
  };
}

function cliproxyCodexWindowMetrics(payload) {
  if (!payload || typeof payload !== "object") return [];
  const windows = [];
  const add = (label, window) => {
    if (!window || typeof window !== "object") return;
    const rawUsed = window.used_percent ?? window.usedPercent;
    const used = numberOrNull(rawUsed);
    const seconds = numberOrNull(window.limit_window_seconds ?? window.limitWindowSeconds);
    let windowLabel = label;
    if (seconds !== null && seconds >= 28 * 86400 && seconds <= 31 * 86400) windowLabel = "月窗配额";
    else if (seconds !== null && seconds >= 6 * 86400 && seconds <= 8 * 86400) windowLabel = "7D 配额";
    else if (seconds !== null && seconds >= 4 * 3600 && seconds <= 6 * 3600) windowLabel = "5H 配额";
    const explicitReset = timestampMs(window.reset_at ?? window.resetAt);
    const afterSeconds = numberOrNull(window.reset_after_seconds ?? window.resetAfterSeconds);
    const resetAt = explicitReset ?? (afterSeconds !== null && afterSeconds >= 0 ? Date.now() + afterSeconds * 1000 : null);
    windows.push(percentMetric(label === "Codex 配额" ? windowLabel : `${label} · ${windowLabel}`, used, resetAt));
  };
  const addRateLimit = (label, rate) => {
    if (!rate || typeof rate !== "object") return;
    const primary = rate.primary_window ?? rate.primaryWindow;
    const secondary = rate.secondary_window ?? rate.secondaryWindow;
    add(label, primary);
    add(label, secondary);
  };
  addRateLimit("Codex 配额", payload.rate_limit ?? payload.rateLimit);
  addRateLimit("Codex Code Review 配额", payload.code_review_rate_limit ?? payload.codeReviewRateLimit);
  const additional = payload.additional_rate_limits ?? payload.additionalRateLimits;
  if (Array.isArray(additional)) {
    for (const item of additional) {
      const name = String(item?.limit_name ?? item?.limitName ?? item?.metered_feature ?? item?.meteredFeature ?? "附加配额");
      addRateLimit(name, item?.rate_limit ?? item?.rateLimit);
    }
  }
  return windows;
}

function cliproxyHasCodex(raw) {
  return String(raw?.type || raw?.provider || "").trim().toLowerCase() === "codex" && Boolean(raw?.auth_index);
}

async function cliproxyFetchCodexQuota(ctx, config, raw) {
  const authIndex = String(raw.auth_index);
  const result = await cliproxyGenericJSON(ctx, config, "/api-call", "/requests/api-call", {
    auth_index: authIndex,
    method: "GET",
    url: CLIPROXY_CODEX_USAGE_URL,
    header: {
      ...CLIPROXY_CODEX_HEADERS,
      ...((raw.chatgpt_account_id || raw.metadata?.chatgpt_account_id || raw.attributes?.chatgpt_account_id || raw.id_token?.chatgpt_account_id) ? { "Chatgpt-Account-Id": String(raw.chatgpt_account_id || raw.metadata?.chatgpt_account_id || raw.attributes?.chatgpt_account_id || raw.id_token?.chatgpt_account_id) } : {}),
    },
  });
  const statusCode = numberOrNull(result?.status_code);
  if (statusCode === null || statusCode < 200 || statusCode >= 300) {
    const error = new Error(`Codex 配额请求失败（上游 HTTP ${statusCode ?? "unknown"}）`);
    error.status = statusCode;
    throw error;
  }
  const payload = cliproxyJSONBody(result.body);
  if (!payload) throw new Error("Codex 配额响应不是有效 JSON");
  const metrics = cliproxyCodexWindowMetrics(payload);
  return metrics.length ? metrics : [cliproxyUnknownMetric("Codex 配额响应未包含可识别的 usage window")];
}

function cliproxySupportsQuota(raw) {
  return ["codex", "claude"].includes(String(raw?.type || raw?.provider || "").toLowerCase()) && Boolean(raw?.auth_index);
}

async function cliproxyFetchQuota(ctx, config, raw) {
  if (cliproxyHasCodex(raw)) return cliproxyFetchCodexQuota(ctx, config, raw);
  const result = await cliproxyGenericJSON(ctx, config, "/api-call", "/requests/api-call", {
    auth_index: String(raw.auth_index), method: "GET", url: "https://api.anthropic.com/api/oauth/usage",
    header: { Authorization: "Bearer $TOKEN$", "Content-Type": "application/json", Accept: "application/json", "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-cli/2.1.280 (external, cli)" },
  });
  const status = numberOrNull(result?.status_code);
  if (status === null || status < 200 || status >= 300) throw new Error(`Claude 配额请求失败（上游 HTTP ${status ?? "unknown"}）`);
  const data = cliproxyJSONBody(result.body);
  if (!data) throw new Error("Claude 配额响应不是有效 JSON");
  const metrics = [];
  for (const [key,label] of [["five_hour","5H 配额"],["seven_day","7D 配额"],["seven_day_opus","Opus 7D"],["seven_day_sonnet","Sonnet 7D"]]) {
    if (data[key] && typeof data[key] === "object") metrics.push(percentMetric(label, data[key].utilization, data[key].resets_at));
  }
  return metrics.length ? metrics : [cliproxyUnknownMetric("Claude 未返回可识别窗口")];
}

async function cliproxyMapWithLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      try { results[index] = await worker(items[index], index); }
      catch (error) { results[index] = { error }; }
    }
  });
  await Promise.all(runners);
  return results;
}

async function fetchCLIProxyData(ctx, config) {
  requireKey(config);
  if (!["auto", "admin"].includes(config.mode)) throw new Error("CLIProxyAPI 请使用 Auto 或 Admin 模式的管理密钥");

  const response = await cliproxyManagementJSON(ctx, config, "/auth-files", "/credentials");
  if (!Array.isArray(response?.files)) throw new Error("CLIProxyAPI 账号结构不匹配（缺少 files）");

  const mapped = response.files.map(cliproxyAuthRecord);
  const selected = new Set(filterAccounts(mapped.map(item => ({ ...item.record, metrics: cliproxyHasCodex(item.raw) ? [{label: "Codex 配额 5H 7D 月窗 Code Review"}] : String(item.raw?.type || item.raw?.provider || "").trim().toLowerCase() === "claude" ? [{label: "Claude 配额 5H 7D Opus Sonnet"}] : [] })), config.filter).map(item => item.id));
  const quotaTargets = mapped.filter(item => (!config.filter || selected.has(item.record.id)) && cliproxySupportsQuota(item.raw) && item.record.status !== "disabled").slice(0, CLIPROXY_MAX_QUOTA_ACCOUNTS);
  const quotaResults = await cliproxyMapWithLimit(quotaTargets, CLIPROXY_QUOTA_CONCURRENCY, item => cliproxyFetchQuota(ctx, config, item.raw));
  const quotaById = new Map(quotaTargets.map((item, index) => [String(item.raw.auth_index), quotaResults[index]]));

  return mapped.map(item => {
    const key = String(item.raw?.auth_index ?? "");
    if (cliproxySupportsQuota(item.raw) && quotaById.has(key)) {
      const result = quotaById.get(key);
      if (result?.error) {
        item.record.error = cliproxyErrorMessage(result.error);
        item.record.metrics = [cliproxyUnknownMetric("配额读取失败；未猜测额度")];
      } else {
        item.record.metrics = result;
      }
    } else {
      item.record.metrics = [cliproxyUnknownMetric(cliproxySupportsQuota(item.raw) ? (item.record.status === "disabled" ? "已禁用，未请求配额" : "本次最多读取 6 个账号配额；请用 FILTER 选择关注账号") : "该账号类型暂无已适配配额接口")];
    }
    delete item.raw;
    return accountRecord(item.record);
  });
}


// Codex2API: james-6-23/codex2api docs/API.md, admin/key_usage_public.go.
async function fetchCodex2APIData(ctx, config) {
  requireKey(config);
  const mode = config.mode === "auto" ? "admin" : config.mode;
  if (!["admin", "api_key"].includes(mode)) throw new Error("Codex2API 请选 Admin（管理密钥）或 API Key（公开自助用量）");
  if (mode === "admin") {
    const response = await requestJSON(ctx, `${config.baseUrl}/api/admin/accounts`, { headers: authHeaders("", { "X-Admin-Key": config.apiKey }) });
    if (!Array.isArray(response?.accounts)) throw new Error("Codex2API 账号结构不匹配（缺少 accounts）");
    return response.accounts.map(raw => accountRecord({
      id: raw.id, name: raw.name, email: raw.email, provider: raw.channel || "Codex", plan: raw.plan_type,
      status: statusFrom(raw.status, raw.enabled === false, ["banned", "risky"].includes(raw.health_tier)),
      statusLabel: raw.health_tier ? String(raw.health_tier) : "",
      metrics: [percentMetric("5H 配额", raw.usage_percent_5h, raw.reset_5h_at), percentMetric(raw.usage_window_7d_kind === "monthly" ? "月窗配额" : "7D 配额", raw.usage_percent_7d, raw.reset_7d_at)],
    }));
  }
  const response = await requestJSON(ctx, `${config.baseUrl}/api/key-usage/summary`, { headers: authHeaders(config.apiKey) });
  if (!response?.key || typeof response.key !== "object") throw new Error("Codex2API 公开用量结构不匹配；需在后台启用 API Key 自助用量页");
  const key = response.key;
  const limit = numberOrNull(key.quota_limit), used = numberOrNull(key.quota_used);
  const metrics = [{ ...balanceMetric("Key 累计余额", limit !== null && limit > 0 && used !== null ? Math.max(0, limit - used) : null, "USD", limit > 0 ? limit : null), used, detail: limit === 0 ? "Key 未设累计额度上限" : "累计美元额度 · 非周配额" }];
  if (Array.isArray(response.model_request_usage)) {
    for (const rule of response.model_request_usage) {
      const metric = balanceMetric(`${rule.model || "模型"} ${rule.window || "窗口"} 剩余次数`, rule.remaining, "", rule.limit);
      metric.used = numberOrNull(rule.used);
      metric.resetAt = timestampMs(rule.reset_at);
      metric.detail = `请求次数${rule.timezone ? " · " + rule.timezone : ""}`;
      metrics.push(metric);
    }
  }
  return [accountRecord({ id: "codex2api-key", name: key.name || "API Key", provider: "Codex2API", status: statusFrom(key.status), statusLabel: key.status === "active" ? "已读取" : String(key.status || ""), metrics })];
}


// AxonHub official unstable GraphQL adapter.
// Sources (looplj/axonhub, unstable):
// - frontend/src/lib/api-client.ts (/admin/auth/signin)
// - frontend/src/lib/auth-session.ts + frontend/src/gql/graphql.ts (/admin/graphql, Bearer JWT)
// - internal/server/gql/axonhub.graphql (queryChannels, providerQuotaStatus, APIKeyQuota schema)
// - internal/server/gql/ent.graphql (ProviderQuotaStatus fields)
// Provider quota is read from providerQuotaStatus.quotaData._limits[].usageRatio.
// periodQuota is deliberately ignored: the upstream code documents it as an estimate, not balance.

const AXONHUB_GRAPHQL_QUERY = `
  query WidgetProviderQuotas($input: QueryChannelInput!) {
    queryChannels(input: $input) {
      edges {
        node {
          id
          name
          type
          providerQuotaStatus {
            providerType
            status
            ready
            nextResetAt
            nextCheckAt
            updatedAt
            accountKey
            quotaData
          }
        }
        cursor
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

function axonhubGraphQLError(data) {
  if (!data || !Array.isArray(data.errors) || !data.errors.length) return "";
  return data.errors.map(error => String(error?.message || "GraphQL 请求失败")).join("；");
}

function axonhubObject(value) {
  if (value && typeof value === "object") return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return null;
}

function axonhubLoginRequired(config) {
  if (!config.email || !config.password) throw new Error("AxonHub User/Admin 模式需 EMAIL 与 PASSWORD，或填写已有 API_KEY / JWT");
}

async function axonhubGetToken(ctx, config, mode) {
  if (config.apiKey) return config.apiKey;
  if (mode === "api_key") requireKey(config);
  axonhubLoginRequired(config);
  const response = await requestJSON(ctx, `${config.baseUrl}/admin/auth/signin`, {
    method: "POST",
    headers: authHeaders("", { "Content-Type": "application/json" }),
    body: { email: config.email, password: config.password },
  });
  if (!response || typeof response.token !== "string" || !response.token.trim()) {
    throw new Error("AxonHub 登录失败：响应缺少顶层 token");
  }
  // Deliberately scoped to this invocation; never written to storage or returned.
  return response.token.trim();
}

function axonhubStatus(value, ready) {
  const status = String(value || "").toLowerCase();
  if (["disabled", "inactive", "banned"].includes(status)) return "disabled";
  if (["exhausted", "error", "failed"].includes(status)) return "error";
  if (ready === true || ["available", "warning", "ready", "active", "ok"].includes(status)) return "ready";
  return "unknown";
}

function axonhubStatusLabel(value, ready) {
  const status = String(value || "").trim();
  if (status) return status;
  if (ready === true) return "ready";
  return "unknown";
}

function axonhubLimitMetrics(quotaStatus, channelName) {
  const quotaData = axonhubObject(quotaStatus?.quotaData);
  // _limits and usageRatio are the official normalized quota fields. Do not
  // interpret requestCount, totalTokens, cost, or periodQuota as a balance.
  const limits = Array.isArray(quotaData?._limits) ? quotaData._limits : [];
  return limits.map((limit, index) => {
    const ratio = numberOrNull(limit?.usageRatio);
    const validRatio = ratio !== null && ratio >= 0 && ratio <= 1 ? ratio : null;
    const window = String(limit?.window || limit?.type || `窗口 ${index + 1}`);
    const type = String(limit?.type || "");
    const label = channelName ? `${channelName} · ${window} 配额` : `${window} 配额`;
    const detailParts = [type, limit?.status, "AxonHub usageRatio"].filter(Boolean).map(String);
    return {
      label,
      kind: "percent",
      remaining: validRatio === null ? null : 1 - validRatio,
      used: validRatio === null ? null : validRatio * 100,
      resetAt: timestampMs(limit?.nextResetAt ?? quotaStatus?.nextResetAt),
      detail: detailParts.join(" · "),
    };
  });
}

function axonhubAccountKey(channel, quotaStatus) {
  const accountKey = String(quotaStatus?.accountKey || "").trim();
  return accountKey || `channel:${String(channel?.id || channel?.name || "unknown")}`;
}

function axonhubAddChannel(accounts, channel) {
  const quotaStatus = channel?.providerQuotaStatus;
  const key = axonhubAccountKey(channel, quotaStatus);
  let account = accounts.get(key);
  const channelName = String(channel?.name || channel?.id || "AxonHub channel");
  if (!account) {
    const statusValue = quotaStatus?.status;
    const status = axonhubStatus(statusValue, quotaStatus?.ready);
    account = {
      id: key,
      name: String(quotaStatus?.accountKey || channelName),
      email: "",
      provider: "AxonHub",
      plan: String(quotaStatus?.providerType || channel?.type || ""),
      status,
      statusLabel: axonhubStatusLabel(statusValue, quotaStatus?.ready),
      metrics: [],
      error: null,
    };
    accounts.set(key, account);
  }
  const metrics = axonhubLimitMetrics(quotaStatus, channelName);
  const seen = new Set(account.metrics.map(metric => `${metric.label}|${metric.resetAt || ""}`));
  for (const metric of metrics) {
    const metricKey = `${metric.label}|${metric.resetAt || ""}`;
    if (!seen.has(metricKey)) {
      account.metrics.push(metric);
      seen.add(metricKey);
    }
  }
  return account;
}

async function axonhubQueryChannels(ctx, config, token) {
  const headers = authHeaders(token, { "Content-Type": "application/json" });
  const channels = [];
  let after = null;
  let page = 0;
  while (page++ < 1000) {
    const input = { first: 100 };
    if (after) input.after = after;
    const response = await requestJSON(ctx, `${config.baseUrl}/admin/graphql`, {
      method: "POST",
      headers,
      body: { query: AXONHUB_GRAPHQL_QUERY, variables: { input }, operationName: "WidgetProviderQuotas" },
    });
    const graphqlError = axonhubGraphQLError(response);
    if (graphqlError) throw new Error(`AxonHub GraphQL 查询失败：${graphqlError}`);
    const connection = response?.data?.queryChannels;
    if (!connection || !Array.isArray(connection.edges) || !connection.pageInfo) {
      throw new Error("AxonHub GraphQL 响应结构不匹配：缺少 queryChannels");
    }
    for (const edge of connection.edges) if (edge?.node) channels.push(edge.node);
    if (connection.pageInfo.hasNextPage !== true) break;
    const next = connection.pageInfo.endCursor;
    if (!next || next === after) throw new Error("AxonHub 分页游标无效");
    after = next;
  }
  if (page > 1000) throw new Error("AxonHub 分页超过安全上限");
  return channels;
}

async function fetchAxonHubData(ctx, config) {
  const requestedMode = config.mode || "auto";
  if (!["auto", "admin", "api_key", "user"].includes(requestedMode)) throw new Error("AxonHub mode 只能是 auto / admin / api_key / user");
  const mode = requestedMode === "auto"
    ? (config.email && config.password && !config.apiKey ? "user" : config.apiKey ? "admin" : "user")
    : requestedMode;
  if (mode === "api_key" && !config.apiKey) requireKey(config);
  const token = await axonhubGetToken(ctx, config, mode);
  const channels = await axonhubQueryChannels(ctx, config, token);
  const accounts = new Map();
  for (const channel of channels) axonhubAddChannel(accounts, channel);
  return Array.from(accounts.values()).map(accountRecord);
}


// Sub2API: Wei-Shaw/sub2api backend/internal/server/routes/{gateway,auth}.go
// gateway_handler.go 的 /v1/usage 返回原始对象；面板接口使用 {code:0,data}。
async function fetchSub2APIData(ctx, config) {
  const mode = config.mode === "auto" ? (config.email && config.password && !config.apiKey ? "user" : "api_key") : config.mode;
  if (!["api_key", "user"].includes(mode)) throw new Error("Sub2API 请选择 API Key（调用密钥）或 User（用户 JWT / 邮箱登录）");
  if (mode === "user") {
    let token = config.apiKey;
    if (!token) {
      if (!config.email || !config.password) throw new Error("Sub2API User 模式需用户访问令牌，或 EMAIL 与 PASSWORD");
      const login = await requestJSON(ctx, `${config.baseUrl}/api/v1/auth/login`, { method: "POST", headers: authHeaders("", { "Content-Type": "application/json" }), body: { email: config.email, password: config.password } });
      if (login?.data?.requires_2fa) throw new Error("Sub2API 需要 2FA，请先在网页登录，再填写用户访问令牌");
      if (login?.code !== 0 || !login.data?.access_token) throw new Error("Sub2API 登录失败；启用验证码 / MFA 时请使用用户访问令牌");
      token = login.data.access_token;
    }
    const response = await requestJSON(ctx, `${config.baseUrl}/api/v1/auth/me`, { headers: authHeaders(token) });
    if (response?.code !== 0 || !response?.data || typeof response.data !== "object") throw new Error("Sub2API 用户资料结构不匹配");
    const user = response.data;
    return [accountRecord({ id: user.id, name: user.username || user.email, email: user.email, provider: "Sub2API", status: statusFrom(user.status), metrics: [balanceMetric("钱包余额", user.balance, "USD")] })];
  }
  requireKey(config);
  const data = await requestJSON(ctx, `${config.baseUrl}/v1/usage`, { headers: authHeaders(config.apiKey) });
  if (!data || !["quota_limited", "unrestricted"].includes(data.mode)) throw new Error("Sub2API 用量结构不匹配（缺少 mode）");
  const metrics = [];
  if (data.quota && typeof data.quota === "object") metrics.push({ ...balanceMetric("Key 累计余额", data.quota.remaining, data.quota.unit || "USD", data.quota.limit), used: numberOrNull(data.quota.used) });
  if (Array.isArray(data.rate_limits)) {
    for (const window of data.rate_limits) {
      metrics.push({ ...balanceMetric(`${String(window.window || "窗口").toUpperCase()} 余额`, window.remaining, "USD", window.limit), used: numberOrNull(window.used), resetAt: timestampMs(window.reset_at) });
    }
  }
  if (data.subscription && typeof data.subscription === "object") {
    const sub = data.subscription;
    for (const [key, label] of [["daily", "日"], ["weekly", "周"], ["monthly", "月"]]) {
      const limit = numberOrNull(sub[`${key}_limit_usd`]), used = numberOrNull(sub[`${key}_usage_usd`]);
      if (limit !== null && limit > 0) metrics.push({ ...balanceMetric(`${label}订阅余额`, used !== null ? Math.max(0, limit - used) : null, "USD", limit), used });
    }
  }
  if (!metrics.length) {
    const remaining = numberOrNull(data.balance ?? data.remaining);
    metrics.push({ ...balanceMetric("钱包 / 订阅余额", remaining !== null && remaining >= 0 ? remaining : null, data.unit || "USD"), detail: remaining === -1 ? "订阅未设额度上限" : "" });
  }
  const expiry = timestampMs(data.expires_at || data.subscription?.expires_at);
  const expired = expiry !== null && expiry <= Date.now();
  return [accountRecord({ id: "sub2api-key", name: data.planName || "API Key", provider: "Sub2API", status: expired || data.isValid === false ? "error" : statusFrom(data.status || (data.isValid === true ? "active" : "unknown")), error: expired ? "API Key / 订阅已过期" : null, metrics })];
}


// New API: router/api-router.go + controller/token.go, controller/user.go.
// quota 是站点内部额度单位；不假设 QuotaPerUnit，也不伪装美元/周配额。
async function fetchNewAPIData(ctx, config) {
  requireKey(config);
  const mode = config.mode === "auto" ? "api_key" : config.mode;
  if (!["api_key", "user"].includes(mode)) throw new Error("New API 请选 API Key（模型调用密钥）或 User（后台访问令牌）");
  if (mode === "user") {
    if (config.userId && !/^[1-9]\d*$/.test(config.userId)) throw new Error("USER_ID 如需填写，必须为正整数");
    const response = await requestJSON(ctx, `${config.baseUrl}/api/user/self`, { headers: authHeaders(config.apiKey, config.userId ? { "New-Api-User": config.userId } : {}) });
    if (response?.success !== true || !response.data || typeof response.data !== "object") throw new Error("New API 用户信息读取失败，请检查后台访问令牌和权限");
    const data = response.data;
    return [accountRecord({ id: data.id, name: data.display_name || data.username, email: data.email, provider: "New API", status: data.status === 1 ? "ready" : data.status === undefined ? "unknown" : "disabled", metrics: [{ ...balanceMetric("账户剩余额度", data.quota, ""), used: numberOrNull(data.used_quota), detail: "站点额度单位 · 非美元" }] })];
  }
  const response = await requestJSON(ctx, `${config.baseUrl}/api/usage/token/`, { headers: authHeaders(config.apiKey) });
  if (response?.success === false || response?.code === false || !response?.data || response.data.object !== "token_usage") throw new Error("New API 令牌额度结构不匹配，请确认使用模型调用 API Key");
  const data = response.data;
  const expiredAt = timestampMs(data.expires_at);
  const expired = expiredAt !== null && expiredAt <= Date.now();
  const metric = { ...balanceMetric("令牌剩余额度", data.unlimited_quota ? null : data.total_available, "", data.unlimited_quota ? null : data.total_granted), used: numberOrNull(data.total_used), detail: data.unlimited_quota ? "令牌未设上限 · 仍受账户余额约束" : "站点额度单位 · 非美元" };
  const metrics = [metric];
  if (data.user_quota && typeof data.user_quota === "object") metrics.push({ ...balanceMetric("账户剩余额度", data.user_quota.total_available, ""), used: numberOrNull(data.user_quota.total_used), detail: "站点额度单位 · 非美元" });
  return [accountRecord({ id: "newapi-key", name: data.name || "API Key", provider: "New API", status: expired ? "error" : "ready", statusLabel: expired ? "已过期" : data.unlimited_quota ? "未设上限" : "已读取", error: expired ? "API Key 已过期" : null, metrics })];
}


// DeepSeek: https://api-docs.deepseek.com/api/get-user-balance
async function fetchDeepSeekData(ctx, config) {
  requireKey(config);
  if (!["auto", "api_key"].includes(config.mode)) throw new Error("DeepSeek 请使用 API Key 模式与官方模型调用密钥");
  const data = await requestJSON(ctx, `${config.baseUrl}/user/balance`, { headers: authHeaders(config.apiKey) });
  if (!Array.isArray(data?.balance_infos)) throw new Error("DeepSeek 余额结构不匹配（缺少 balance_infos）");
  if (typeof data.is_available !== "boolean") throw new Error("DeepSeek 余额结构不匹配（缺少 is_available）");
  return [accountRecord({
    id: "deepseek-balance", name: "DeepSeek", provider: "DeepSeek", status: data.is_available ? "ready" : "error",
    statusLabel: data.is_available ? "可调用" : "余额不足",
    metrics: data.balance_infos.map(info => balanceMetric("账户余额", info.total_balance, info.currency)),
  })];
}


// Antigravity-Manager (lbjlaq/Antigravity-Manager) adapter.
// Sources checked with gh api (main):
// - https://github.com/lbjlaq/Antigravity-Manager/blob/main/src-tauri/src/proxy/server.rs
//   GET /api/accounts -> { accounts: AccountResponse[], current_account_id }
//   The response includes the persisted quota snapshot on each account.
// - https://github.com/lbjlaq/Antigravity-Manager/blob/main/src-tauri/src/proxy/middleware/auth.rs
//   Management routes require Authorization: Bearer <admin_password>; when
//   admin_password is unset, the server falls back to api_key. A user token is
//   not an admin credential for this route.
// - https://github.com/lbjlaq/Antigravity-Manager/blob/main/src-tauri/src/models/quota.rs
//   quota_groups[].buckets[].remaining_fraction is already a 0..1 remainder;
//   legacy quota.models[].percentage is a 0..100 remainder.
//
// This deliberately performs only GET /api/accounts. Do not call
// /api/accounts/refresh or /api/accounts/:accountId/quota: those handlers fetch
// upstream quota and persist it, so they are not read-only.

function agyMetricDetail(quota, observedAt) {
  const lastUpdated = timestampMs(quota?.last_updated);
  const observed = timestampMs(observedAt) || lastUpdated;
  if (observed !== null && observed < Date.now() - 5 * 60 * 1000) {
    return `服务缓存 · ${new Date(observed).toISOString()}`;
  }
  return undefined;
}

function agyRemainingFraction(value) {
  const n = numberOrNull(value);
  return n !== null && n >= 0 && n <= 1 ? n : null;
}

function agyQuotaMetrics(quota) {
  if (!quota || typeof quota !== "object") return [];
  const metrics = [];

  if (Array.isArray(quota.quota_groups)) {
    for (const group of quota.quota_groups) {
      if (!group || typeof group !== "object" || !Array.isArray(group.buckets)) continue;
      for (const bucket of group.buckets) {
        if (!bucket || typeof bucket !== "object") continue;
        const bucketName = bucket.display_name || bucket.bucket_id || bucket.window || "配额";
        const groupName = group.display_name || "配额";
        metrics.push({
          label: `${groupName} · ${bucketName}`,
          kind: "percent",
          remaining: agyRemainingFraction(bucket.remaining_fraction),
          resetAt: timestampMs(bucket.reset_time),
          detail: agyMetricDetail(quota, bucket.observed_at),
        });
      }
    }
  }

  // Older servers expose only models[].percentage. Prefer quota_groups when it
  // yielded buckets, otherwise retain every legacy model supplied by upstream.
  if (!metrics.length && Array.isArray(quota.models)) {
    for (const model of quota.models) {
      if (!model || typeof model !== "object") continue;
      const percentage = numberOrNull(model.percentage);
      metrics.push({
        label: model.display_name || model.name || "模型配额",
        kind: "percent",
        remaining: percentage !== null && percentage >= 0 && percentage <= 100 ? percentage / 100 : null,
        resetAt: timestampMs(model.reset_time),
        detail: agyMetricDetail(quota),
      });
    }
  }

  return metrics;
}

function agyAccountStatus(account, quota) {
  if (account?.disabled || account?.proxy_disabled) return "disabled";
  if (account?.validation_blocked || quota?.is_forbidden) return "error";
  if (quota && typeof quota === "object") return "ready";
  return "unknown";
}

function agyAccountStatusLabel(account, quota, status) {
  if (status === "disabled") {
    return account.disabled_reason || account.proxy_disabled_reason || "已禁用";
  }
  if (status === "error") {
    return quota?.forbidden_reason || account.validation_blocked_reason || "配额不可用";
  }
  if (status === "ready") return agyMetricDetail(quota) ? "服务缓存" : "可用";
  return "暂无配额快照";
}

async function fetchAgyData(ctx, config) {
  if (config.mode === "user") {
    throw new Error("Agy Tools 管理接口不接受普通用户 token，请使用 Admin 密码或 API Key");
  }

  // auth.rs gives admin_password precedence over api_key for strict management
  // routes. This also mirrors its api_key fallback when no admin password is set.
  const credential = config.mode === "api_key"
    ? config.apiKey
    : (config.password || config.apiKey);
  if (!credential) throw new Error("Agy Tools 请填写 PASSWORD（admin_password）或 API_KEY");

  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const data = await requestJSON(ctx, `${baseUrl}/api/accounts`, {
    method: "GET",
    headers: authHeaders(credential),
  });
  if (!data || !Array.isArray(data.accounts)) {
    throw new Error("Agy Tools 账号结构不匹配（GET /api/accounts 缺少 accounts）");
  }

  return data.accounts.map((account, index) => {
    const quota = account && typeof account.quota === "object" ? account.quota : null;
    const status = agyAccountStatus(account, quota);
    const error = status === "error"
      ? (quota?.forbidden_reason || account.validation_blocked_reason || "账号配额不可用")
      : null;
    return accountRecord({
      id: account?.id || account?.email || `agy-account-${index + 1}`,
      name: account?.name || account?.email || `账号 ${index + 1}`,
      email: account?.email || "",
      provider: "Agy Tools",
      plan: quota?.subscription_tier || "",
      status,
      statusLabel: agyAccountStatusLabel(account, quota, status),
      metrics: agyQuotaMetrics(quota),
      error,
    });
  });
}


const ADAPTERS = {
  cliproxyapi: fetchCLIProxyData,
  codex2api: fetchCodex2APIData,
  axonhub: fetchAxonHubData,
  sub2api: fetchSub2APIData,
  newapi: fetchNewAPIData,
  deepseek: fetchDeepSeekData,
  agy: fetchAgyData,
};

async function syncAIUsage(ctx, config) {
  const key = cacheKey(config);
  try {
    const accounts = await ADAPTERS[config.provider](ctx, config);
    if (!Array.isArray(accounts)) throw new Error("服务返回的账号结构不匹配");
    const snapshot = redactSnapshot({ provider: config.provider, providerTitle: PROVIDER_METAS[config.provider].title, accounts, lastUpdated: Date.now(), error: null, stale: false }, config);
    try { ctx.storage?.setJSON(key, snapshot); } catch (_) { /* 缓存不可用不影响本次真实结果。 */ }
    return snapshot;
  } catch (error) {
    const failure = redactSnapshot({ error: String(error?.message || "读取失败") }, config).error;
    let cached;
    try { cached = ctx.storage?.getJSON(key); } catch (_) { cached = null; }
    // 只使用同配置、六小时内的归一化快照；失败时间不能覆盖最后成功时间。
    const age = Date.now() - (cached?.lastUpdated || 0);
    if (cached?.provider === config.provider && Array.isArray(cached.accounts) && cached.accounts.length && age >= 0 && age <= 6 * 3600000) {
      return { ...cached, stale: true, error: failure };
    }
    return { provider: config.provider, providerTitle: PROVIDER_METAS[config.provider].title, accounts: [], lastUpdated: null, error: failure, stale: false };
  }
}

function uiUsageText(value, fallback) {
  return value === null || value === undefined || value === '' ? (fallback || '') : String(value);
}
function uiUsageNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function uiUsageISO(value) {
  const number = uiUsageNumber(value);
  if (number === null) return null;
  const date = new Date(number);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function uiUsageNormalize(snapshot) {
  const source = snapshot || {};
  const accounts = (Array.isArray(source.accounts) ? source.accounts : []).map((item, index) => {
    const account = item || {};
    const status = ['ready', 'disabled', 'error', 'unknown'].includes(account.status) ? account.status : 'unknown';
    const metrics = (Array.isArray(account.metrics) ? account.metrics : []).filter(item => item && ['percent', 'balance', 'number'].includes(item.kind)).map(item => {
      let remaining = uiUsageNumber(item.remaining);
      // Invalid percentages are unknown, not silently clamped into an apparently valid quota.
      if (item.kind === 'percent' && remaining !== null && (remaining < 0 || remaining > 1)) remaining = null;
      return { label: uiUsageText(item.label, '指标'), kind: item.kind, remaining,
        used: uiUsageNumber(item.used), total: uiUsageNumber(item.total), currency: uiUsageText(item.currency),
        resetAt: uiUsageISO(item.resetAt) ? item.resetAt : null, detail: uiUsageText(item.detail) };
    });
    // Preserve source order among known values, then unknown values: no invented primary metric.
    const ordered = metrics.filter(item => item.remaining !== null).concat(metrics.filter(item => item.remaining === null));
    return { id: uiUsageText(account.id), name: uiUsageText(account.name, `账号 ${index + 1}`),
      email: uiUsageText(account.email), provider: uiUsageText(account.provider), plan: uiUsageText(account.plan), status,
      statusLabel: uiUsageText(account.statusLabel), metrics: ordered, error: uiUsageText(account.error) };
  });
  return { provider: uiUsageText(source.provider), providerTitle: uiUsageText(source.providerTitle), accounts,
    lastUpdated: uiUsageISO(source.lastUpdated) ? source.lastUpdated : null, stale: source.stale === true,
    error: uiUsageText(source.error) };
}
function uiUsagePrivacy(snapshot) {
  // Mask all identities, including short names and identities embedded in API error/detail strings.
  const tokens = [];
  snapshot.accounts.forEach(account => {
    [account.email, account.name, account.id].forEach(value => { if (value && value.length >= 3) tokens.push(value); });
  });
  tokens.sort((a, b) => b.length - a.length);
  function scrub(value) {
    let text = value;
    tokens.forEach(token => { text = text.split(token).join('•••'); });
    return text.replace(/[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+/g, '•••');
  }
  const result = Object.assign({}, snapshot, { error: scrub(snapshot.error), providerTitle: scrub(snapshot.providerTitle) });
  result.accounts = snapshot.accounts.map((account, index) => Object.assign({}, account, {
    id: '', name: `账号 •••${index + 1}`, email: '', plan: scrub(account.plan), provider: scrub(account.provider),
    error: scrub(account.error), statusLabel: scrub(account.statusLabel),
    metrics: account.metrics.map(metric => Object.assign({}, metric, { label: scrub(metric.label), detail: scrub(metric.detail), currency: scrub(metric.currency) })),
  }));
  return result;
}
function uiUsageFormatNumber(number) {
  if (number === null) return '—';
  // Keep raw balance/count semantics. No pseudo percentages or assumed currency conversion.
  const absolute = Math.abs(number);
  if (absolute !== 0 && absolute < 0.001) return number.toExponential(2);
  const places = absolute < 1 ? 4 : 2;
  return String(Number(number.toFixed(places)));
}
function uiUsageValue(metric) {
  if (!metric || metric.remaining === null) return '—';
  if (metric.kind === 'percent') {
    if (metric.remaining > 0 && metric.remaining < 0.001) return '<0.1%';
    if (metric.remaining < 1 && metric.remaining > 0.999) return '>99.9%';
    return `${Number((metric.remaining * 100).toFixed(1))}%`;
  }
  const value = uiUsageFormatNumber(metric.remaining);
  return metric.kind === 'balance' && metric.currency ? `${metric.currency} ${value}` : value;
}
function parseSurgeArguments(raw) {
  const env = Object.create(null);
  for (const item of raw.split("&")) {
    const i = item.indexOf("=");
    if (i <= 0) continue;
    const key = item.slice(0, i);
    try {
      env[key] = decodeURIComponent(item.slice(i + 1));
    } catch (_) {
      throw new Error(`${key} 的编码无效，请在本机用 encodeURIComponent 编码后填写`);
    }
  }
  return env;
}

function surgeRequest(method, url, { headers, body, timeout }) {
  return new Promise((resolve, reject) => {
    const options = { url, headers, timeout: Math.ceil(timeout / 1000), "auto-redirect": false, "auto-cookie": false };
    if (body !== undefined) options.body = body;
    $httpClient[method](options, (error, response, data) => {
      if (error || !response) return reject(new Error("HTTP 请求失败"));
      resolve({ status: Number(response.status || response.statusCode), json: () => JSON.parse(data) });
    });
  });
}

function panelResult(title, lines, style) {
  return { title, content: lines.join("\n"), style };
}

function formatPanelTime(time) {
  const date = new Date(time);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function renderSurgePanel(snapshot, config) {
  let view = uiUsageNormalize(snapshot);
  if (config.maskAccount) view = uiUsagePrivacy(view);
  const title = `AI Usage · ${PROVIDER_METAS[config.provider].title}`;
  const lines = [];
  if (view.stale) lines.push("刷新失败 · 显示缓存");
  if (view.error) lines.push(view.error);
  if (!view.accounts.length && !view.error) lines.push("暂无账号");
  const statuses = { ready: "就绪", disabled: "已禁用", error: "账号异常", unknown: "状态未知" };
  const maxAccounts = 6;
  const maxMetrics = 3;
  for (const account of view.accounts.slice(0, maxAccounts)) {
    const status = account.statusLabel || (account.error ? statuses.error : statuses[account.status]);
    lines.push(`${account.email || account.name} · ${status}`);
    const results = account.metrics.slice(0, maxMetrics).map((metric) =>
      `${metric.label} ${uiUsageValue(metric)}${metric.resetAt === null ? "" : `（${formatPanelTime(metric.resetAt)} 重置）`}`);
    if (results.length) lines.push(`  ${results.join(" · ")}`);
    else lines.push("  暂无可用指标");
    if (account.metrics.length > maxMetrics) lines.push(`  另有 ${account.metrics.length - maxMetrics} 项指标，可用 FILTER 筛选`);
  }
  if (view.accounts.length > maxAccounts) lines.push(`另有 ${view.accounts.length - maxAccounts} 个账号，可用 FILTER 筛选`);
  if (view.lastUpdated !== null) lines.push(`上次成功：${formatPanelTime(view.lastUpdated)}`);
  const issue = view.stale || view.error || view.accounts.some((a) => a.error || a.status === "error");
  return panelResult(title, lines, issue ? (view.accounts.length ? "alert" : "error") : "info");
}

async function runSurgePanel() {
  const ctx = {
    env: parseSurgeArguments(typeof $argument === "string" ? $argument : ""),
    http: {
      get: (url, options) => surgeRequest("get", url, options),
      post: (url, options) => surgeRequest("post", url, options),
    },
    storage: {
      getJSON: (key) => JSON.parse($persistentStore.read(key) || "null"),
      setJSON: (key, value) => $persistentStore.write(JSON.stringify(value), key),
    },
  };
  const config = readConfig(ctx);
  const snapshot = await syncAIUsage(ctx, config);
  const filtered = { ...snapshot, accounts: filterAccounts(snapshot.accounts, config.filter) };
  if (config.filter && snapshot.accounts.length && !filtered.accounts.length) filtered.error = "没有匹配 FILTER 的账号或模型";
  return renderSurgePanel(filtered, config);
}

runSurgePanel().then($done, (error) => $done(panelResult("AI Usage 聚合监控", [error.message], "error")));
