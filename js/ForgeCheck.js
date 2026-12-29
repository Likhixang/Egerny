/*
 * DNSForge check-in for Egern's Surge-compatible .sgmodule loader.
 * Configure credentials locally in the module arguments, never in this file.
 * Reserved characters in argument values must be encodeURIComponent-encoded.
 * Uses $httpClient / $persistentStore / $notification / $done, not ES modules.
 */
(async function () {
  const BASE = "https://adguardhome.lv10.ren/api/v1";
  const DONE_KEY = "dnsforge.checkin.done_date";
  const CLAIM_KEY = "dnsforge.checkin.claim_until";
  const TOKEN_KEY = "dnsforge.refresh_token";
  const REQUEST_TIMEOUT = 20000;
  const CLAIM_TTL = 180000;
  const DEFAULT_CRON = "* 8-22 * * *";
  const PLAN_KEY = "dnsforge.checkin.plan";
  const RETRY_KEY = "dnsforge.checkin.retry_after";
  const RETRY_INTERVAL = 15 * 60 * 1000;
  let claimed = false;

  function notify(title, body) {
    console.log(`${title}: ${body}`);
    $notification.post(title, "", body);
    return { title, content: body };
  }

  function store(key, value) {
    if ($persistentStore.write(String(value), key) === false) {
      throw new Error(`无法写入本地脚本存储：${key}`);
    }
  }

  function readArguments() {
    const raw = typeof $argument === "undefined" ? "" : String($argument);
    const values = {};
    for (const item of raw.split("&")) {
      const separator = item.indexOf("=");
      if (separator < 0) continue;
      const key = item.slice(0, separator);
      try {
        values[key] = decodeURIComponent(item.slice(separator + 1));
      } catch (_) {
        throw new Error(`模块参数 ${key} 的百分号编码无效，请使用 encodeURIComponent 编码`);
      }
    }
    return values;
  }

  function parseCronField(field, min, max) {
    const values = new Set();
    for (const item of field.split(",")) {
      const pieces = item.split("/");
      if (!item || pieces.length > 2) return null;
      const [rangeText, stepText] = pieces;
      if (stepText !== undefined && !/^\d+$/.test(stepText)) return null;
      const step = stepText === undefined ? 1 : Number(stepText);
      if (!Number.isInteger(step) || step < 1) return null;
      let start;
      let end;
      if (rangeText === "*") {
        start = min;
        end = max;
      } else if (/^\d+-\d+$/.test(rangeText)) {
        [start, end] = rangeText.split("-").map(Number);
      } else if (/^\d+$/.test(rangeText)) {
        start = Number(rangeText);
        end = stepText === undefined ? start : max;
      } else {
        return null;
      }
      if (start < min || end > max || start > end) return null;
      for (let value = start; value <= end; value += step) values.add(value);
    }
    return values.size ? values : null;
  }

  function dailyTarget(cron, now, dayKey) {
    const prefix = `${dayKey}|${cron}|`;
    const saved = $persistentStore.read(PLAN_KEY);
    if (saved && saved.startsWith(prefix)) return Number(saved.slice(prefix.length));
    const fields = cron.trim().split(/\s+/);
    if (fields.length !== 5 && fields.length !== 6) {
      throw new Error("CRON 必须为五字段或六字段表达式");
    }
    const sixFields = fields.length === 6;
    const secondField = sixFields ? fields.shift() : "0";
    const [minuteField, hourField, dayField, monthField, weekdayField] = fields;
    const seconds = parseCronField(secondField, 0, 59);
    const minutes = parseCronField(minuteField, 0, 59);
    const hours = parseCronField(hourField, 0, 23);
    const days = parseCronField(dayField, 1, 31);
    const months = parseCronField(monthField, 1, 12);
    const weekdays = parseCronField(weekdayField, 0, 7);
    if (!seconds || !minutes || !hours || !days || !months || !weekdays) {
      throw new Error("CRON 仅支持数字、*、范围、逗号和步长");
    }
    const dayMatches = days.has(now.getDate());
    const weekday = now.getDay();
    const weekdayMatches = weekdays.has(weekday) || (weekday === 0 && weekdays.has(7));
    const dayAny = dayField.startsWith("*");
    const weekdayAny = weekdayField.startsWith("*");
    const dateMatches = dayAny || weekdayAny
      ? dayMatches && weekdayMatches
      : dayMatches || weekdayMatches;
    if (!months.has(now.getMonth() + 1) || !dateMatches) return null;

    const candidates = [];
    for (const hour of hours) {
      for (const minute of minutes) candidates.push(hour * 60 + minute);
    }
    candidates.sort((left, right) => left - right);
    const minute = candidates[Math.floor(Math.random() * candidates.length)];
    const second = sixFields ? Math.min(...seconds) : cron === DEFAULT_CRON ? Math.floor(Math.random() * 60) : 0;
    const target = minute * 60 + second;
    store(PLAN_KEY, `${prefix}${target}`);
    const time = [Math.floor(minute / 60), minute % 60, second].map(n => String(n).padStart(2, "0")).join(":");
    console.log(`DNSForge 今日计划签到：${time}`);
    return target;
  }

  function request(method, path, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const options = {
        url: `${BASE}${path}`,
        headers: { Accept: "application/json", ...headers },
        timeout: REQUEST_TIMEOUT / 1000,
      };
      if (body !== undefined) {
        options.headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(body);
      }
      $httpClient[method](options, (error, response, text) => {
        if (error) {
          // Do not log callback payloads: they may contain credentials/tokens.
          reject(new Error(`网络请求失败：${method.toUpperCase()} ${path}`));
          return;
        }
        const status = Number(response && response.status);
        let data;
        try {
          data = text ? JSON.parse(text) : {};
        } catch (_) {
          data = null;
        }
        if (!Number.isFinite(status) || status < 200 || status >= 300) {
          const failure = new Error(`HTTP ${status || "未知"}：${path}`);
          failure.status = status;
          reject(failure);
          return;
        }
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          reject(new Error(`接口未返回有效 JSON 对象：${path}`));
          return;
        }
        resolve(data);
      });
    });
  }

  try {
    const args = readArguments();
    const manual = args.MODE === "manual";
    const now = new Date();
    const dayKey = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0"),
    ].join("-");
    if ($persistentStore.read(DONE_KEY) === dayKey) {
      return manual ? notify("DNSForge 签到", "今天已经处理过签到。") : undefined;
    }
    const cron = (args.CRON || DEFAULT_CRON).trim();
    const defaultSchedule = !manual && cron === DEFAULT_CRON;
    if (!manual) {
      if (defaultSchedule && Number($persistentStore.read(RETRY_KEY) || 0) > Date.now()) return;
      const target = dailyTarget(cron, now, dayKey);
      const current = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
      if (target === null) return;
      if (current < target) {
        if (!defaultSchedule || Math.floor(current / 60) !== Math.floor(target / 60)) return;
        await new Promise(resolve => setTimeout(resolve, (target - current) * 1000 - now.getMilliseconds()));
        if ($persistentStore.read(DONE_KEY) === dayKey) return;
      }
    }

    // Best-effort overlap guard, not an atomic lock. An interrupted run expires.
    if (Number($persistentStore.read(CLAIM_KEY) || 0) > Date.now()) {
      return manual ? notify("DNSForge 签到", "已有签到任务运行中，请稍后重试。") : undefined;
    }
    store(CLAIM_KEY, Date.now() + CLAIM_TTL);
    claimed = true;
    if (defaultSchedule) store(RETRY_KEY, Date.now() + RETRY_INTERVAL);
    const initialRefreshToken = $persistentStore.read(TOKEN_KEY) || args.REFRESH_TOKEN;

    async function login() {
      if (!args.USERNAME || !args.PASSWORD) {
        throw new Error("刷新令牌不可用，请在模块参数填写 USERNAME / PASSWORD 或有效令牌");
      }
      const data = await request("post", "/auth/login", {
        username: args.USERNAME,
        password: args.PASSWORD,
        captcha: null,
        agree_terms: true,
      });
      if (!data.tokens || !data.tokens.access_token) {
        throw new Error("登录失败：响应中没有 access_token");
      }
      return data.tokens;
    }

    let tokens;
    if (initialRefreshToken) {
      try {
        tokens = await request("post", "/auth/refresh", {
          refresh_token: initialRefreshToken,
        });
      } catch (error) {
        if (error.status !== 401 && error.status !== 403) throw error;
        tokens = await login();
      }
    } else {
      tokens = await login();
    }
    if (!tokens.access_token) {
      throw new Error("获取登录态失败：响应中没有 access_token");
    }
    const refreshToken = tokens.refresh_token || initialRefreshToken;
    if (refreshToken) store(TOKEN_KEY, refreshToken);
    const headers = { Authorization: `Bearer ${tokens.access_token}` };
    const status = await request("get", "/me/checkin", undefined, headers);
    if (typeof status.enabled !== "boolean") {
      throw new Error("签到状态响应中缺少 enabled 布尔值");
    }
    if (!status.enabled) {
      store(DONE_KEY, dayKey);
      return notify("DNSForge 签到未执行", "该账号当前未启用每日签到。");
    }
    if (typeof status.checked_today !== "boolean") {
      throw new Error("签到状态响应中缺少 checked_today 布尔值");
    }
    if (status.checked_today) {
      store(DONE_KEY, dayKey);
      return notify("DNSForge 签到", "今天已经签到过了。");
    }
    const result = await request("post", "/me/checkin", undefined, headers);
    store(DONE_KEY, dayKey);
    const details = [];
    if (typeof result.granted === "number") details.push(`+${result.granted} 天会员`);
    if (result.bonus_message) details.push(result.bonus_message);
    else if (typeof result.streak === "number") details.push(`连续签到 ${result.streak} 天`);
    return notify("DNSForge 签到成功", details.join("；") || "签到请求成功。");
  } catch (error) {
    return notify("DNSForge 签到失败", String(error && error.message || error));
  } finally {
    // Do not retain a date-long claim after a failed login or network request.
    if (claimed) store(CLAIM_KEY, "0");
  }
})().then(
  (result) => $done(result || {}),
  () => {
    console.log("DNSForge 签到未正常结束，请检查本地脚本存储和通知权限。");
    $done();
  },
);
