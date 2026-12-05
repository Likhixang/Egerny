/**
 * Egern 小组件：订阅流量 + 延迟 v2（单订阅）
 *
 * 只读取一个订阅，同时展示两类真实数据：
 *   1. 流量：剩余 / 已用 / 总量、今日已用、近 7 天用量、日均可用、用完预测、到期与重置倒计时
 *   2. 延迟：向 LATENCY_TEST_URL 发起 HTTP 请求并计时，测速目标按以下优先级选择
 *        - POLICY_NAME 指定的 Egern 策略组 / 节点名（最可靠）
 *        - 订阅正文里的 Surge 格式节点行（本身就是合法策略描述符）
 *        - 订阅正文为 URI 列表时，转换 ss / trojan / hysteria2 / socks5 / http(s) 节点
 *        - 都取不到时，用默认路由测一次并在组件中标明
 *
 * 关于测速方式：Egern 脚本 API 只提供 ctx.http，没有 TCP socket 或 ICMP 能力，
 * 所以脚本层能测的只有 HTTP 连通性延迟（建连 + TLS + 请求往返）。tcp / icmp 需要内核级能力，
 * 本组件不做假实现。Env 里 LATENCY_METHOD 保留给后续版本，当前只有 connect。
 *
 * Env：
 *   SUB_URL                  订阅链接（必填，仅一个）
 *   SUB_NAME                 显示名称
 *   TOTAL_GB                 套餐总量（GB），填了优先用，留空用订阅返回的 total
 *   RESET_DAY                每月几号 0 点（UTC+8）重置，留空 = 永久
 *   LATENCY_METHOD           connect（HTTP 连通性延迟）
 *   LATENCY_TEST_URL         延迟测试地址，默认 https://www.google.com/generate_204
 *   POLICY_NAME              指定测速策略名（留空则从订阅节点自动取）
 *   LATENCY_SAMPLE_COUNT     最多测几个节点，默认 6
 *   REFRESH_HOURS            刷新间隔（小时），默认 2
 *   SUBSCRIPTION_USER_AGENT  自定义 UA
 */

const STORE_NS = 'egern.sub-traffic.v2';
const DEFAULT_TEST_URL = 'https://www.google.com/generate_204';
const TEST_ATTEMPTS = 2;
const REQUEST_TIMEOUT = 7000;
const MEASURE_BUDGET = 13000;
const FETCH_BUDGET = 12000;
const LATENCY_SCALE_MS = 800;

const PROBE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  Accept: '*/*',
  'Cache-Control': 'no-cache, no-store, must-revalidate',
  Pragma: 'no-cache',
};

const CLIENT_AGENTS = [
  'Surge/5.9.0',
  'clash.meta',
  'clash-verge/v2.2.3',
  'v2rayN/6.45',
  'mihomo/1.19.0',
  'Shadowrocket/2070',
  'Quantumult%20X/1.5.0',
];

/* ---------------------------------------------------------------------------
 * 基础工具
 * ------------------------------------------------------------------------- */

function hashString(value) {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) hash = ((hash << 5) + hash) ^ value.charCodeAt(i);
  return (hash >>> 0).toString(36);
}

function storageKey(url) {
  return `${STORE_NS}.${hashString(url)}`;
}

function readHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const target = String(name).toLowerCase();
  const key = Object.keys(headers).find(k => k.toLowerCase() === target);
  return key ? headers[key] : '';
}

function base64ToString(base64) {
  const cleaned = String(base64 || '').replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/=]/g, '');
  if (!cleaned) return '';
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let output = '';
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const char = cleaned[i];
    if (char === '=') break;
    const index = alphabet.indexOf(char);
    if (index < 0) continue;
    buffer = (buffer << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output += String.fromCharCode((buffer >> bits) & 0xFF);
    }
  }
  return output;
}

function splitHostPort(value) {
  const raw = String(value || '').trim();
  if (!raw) return [null, null];
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return [null, null];
    const host = raw.slice(1, end);
    const rest = raw.slice(end + 1).replace(/^:/, '');
    return [host, rest ? Number(rest) : null];
  }
  const index = raw.lastIndexOf(':');
  if (index < 0) return [raw, null];
  return [raw.slice(0, index), Number(raw.slice(index + 1))];
}

// 描述符里含逗号或引号的值需要双引号包裹，否则会被当成新参数
function surgeValue(value) {
  const text = String(value == null ? '' : value);
  return /[,"]/.test(text) ? `"${text.replace(/"/g, '')}"` : text;
}

function normalizeTestUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return DEFAULT_TEST_URL;
  if (/^https?:\/\//i.test(value)) return value;
  return `https://${value.replace(/^\/+/, '')}`;
}

function bust(url, stamp) {
  const separator = url.indexOf('?') < 0 ? '?' : '&';
  return `${url}${separator}_=${stamp}`;
}

function parseQuery(query) {
  const out = {};
  String(query || '').split('&').forEach(pair => {
    if (!pair) return;
    const index = pair.indexOf('=');
    const key = index < 0 ? pair : pair.slice(0, index);
    const value = index < 0 ? '' : pair.slice(index + 1);
    if (key) out[decodeURIComponent(key)] = decodeURIComponent(value);
  });
  return out;
}

/* ---------------------------------------------------------------------------
 * 配置
 * ------------------------------------------------------------------------- */

function readConfig(ctx) {
  const env = (ctx && ctx.env) || {};
  const s = key => String(env[key] == null ? '' : env[key]).trim();
  const planGB = Number(s('TOTAL_GB'));
  const sample = Math.round(Number(s('LATENCY_SAMPLE_COUNT')));
  const refresh = Number(s('REFRESH_HOURS'));
  const method = s('LATENCY_METHOD').toLowerCase();
  return {
    url: s('SUB_URL'),
    name: s('SUB_NAME') || '订阅流量',
    planGB: Number.isFinite(planGB) && planGB > 0 ? planGB : null,
    resetDay: s('RESET_DAY'),
    testUrl: normalizeTestUrl(s('LATENCY_TEST_URL')),
    policyName: s('POLICY_NAME'),
    method: method === 'connect' || method === '' ? 'connect' : method,
    sample: Number.isFinite(sample) ? Math.min(12, Math.max(1, sample)) : 6,
    refreshHours: Number.isFinite(refresh) ? Math.min(24, Math.max(0.5, refresh)) : 2,
    ua: s('SUBSCRIPTION_USER_AGENT'),
  };
}

/* ---------------------------------------------------------------------------
 * 流量解析
 * ------------------------------------------------------------------------- */

function parseUserInfo(raw) {
  const values = {};
  String(raw || '').split(';').forEach(part => {
    const index = part.indexOf('=');
    if (index < 1) return;
    const key = part.slice(0, index).trim().toLowerCase();
    const value = Number(part.slice(index + 1).trim());
    if (Number.isFinite(value)) values[key] = value;
  });

  if (!Number.isFinite(values.upload) || !Number.isFinite(values.download)) return null;

  const upload = Math.max(0, values.upload);
  const download = Math.max(0, values.download);
  // total 缺失 = 上游没说总量；total = 0 = 机场明确标不限量，两者都按 ∞ 展示
  const hasTotal = Number.isFinite(values.total);
  const total = hasTotal ? Math.max(0, values.total) : Infinity;
  const used = upload + download;
  const unlimited = !hasTotal || total === 0;
  const remaining = unlimited ? Infinity : Math.max(0, total - used);
  const expireValue = Number(values.expire) || 0;
  const expireAt = expireValue > 1000000000000 ? expireValue : expireValue * 1000;

  return { upload, download, total, used, remaining, unlimited, totalUnknown: !hasTotal, expireAt };
}

function unitBytes(value, unit) {
  const powers = { B: 0, KB: 1, MB: 2, GB: 3, TB: 4, PB: 5 };
  const power = powers[String(unit || '').toUpperCase()];
  if (power == null) return null;
  return Number(value) * (1024 ** power);
}

// 纯节点列表订阅没有 Subscription-Userinfo 头，退回到解析机场的 HTML / 文本说明
function parseBodyInfo(body) {
  const source = String(body || '').replace(/\\u([0-9a-fA-F]{4})/g, (_, code) => String.fromCharCode(parseInt(code, 16)));
  const expireMatch = source.match(/(?:有效期|到期(?:时间)?|过期(?:时间)?)[：:\s]*([12]\d{3}[-/.]\d{1,2}[-/.]\d{1,2})/i);
  const remainingMatch = source.match(/剩余(?:流量)?[：:\s]*([0-9]+(?:\.[0-9]+)?)\s*(PB|TB|GB|MB|KB|B)/i);
  if (!remainingMatch) return null;

  const remaining = unitBytes(remainingMatch[1], remainingMatch[2]);
  if (!Number.isFinite(remaining)) return null;

  const totalMatch = source.match(/(?:总(?:流量|量)|套餐流量)[：:\s]*([0-9]+(?:\.[0-9]+)?)\s*(PB|TB|GB|MB|KB|B)/i);
  const usedMatch = source.match(/已用(?:流量)?[：:\s]*([0-9]+(?:\.[0-9]+)?)\s*(PB|TB|GB|MB|KB|B)/i);
  const total = totalMatch ? unitBytes(totalMatch[1], totalMatch[2]) : null;
  const explicitUsed = usedMatch ? unitBytes(usedMatch[1], usedMatch[2]) : null;
  const used = Number.isFinite(explicitUsed)
    ? explicitUsed
    : Number.isFinite(total)
      ? Math.max(0, total - remaining)
      : null;

  let expireAt = 0;
  if (expireMatch) {
    const normalized = expireMatch[1].replace(/[/.]/g, '-');
    const parsed = new Date(`${normalized}T23:59:59`);
    if (!Number.isNaN(parsed.getTime())) expireAt = parsed.getTime();
  }

  return {
    upload: null,
    download: null,
    total,
    used,
    remaining,
    unlimited: false,
    totalUnknown: !Number.isFinite(total),
    expireAt,
    source: 'body',
  };
}

// 总量优先级：Env 的 TOTAL_GB → 订阅返回的 total → 都没有则 ∞
function applyPlanTotal(cfg, traffic) {
  if (!traffic) return traffic;
  const hasUpstreamTotal = Number.isFinite(traffic.total) && traffic.total > 0;

  if (cfg.planGB) {
    const total = cfg.planGB * (1024 ** 3);
    const usedKnown = Number.isFinite(traffic.used);
    const remKnown = Number.isFinite(traffic.remaining);
    const used = usedKnown ? traffic.used : remKnown ? Math.max(0, total - traffic.remaining) : null;
    const remaining = usedKnown ? Math.max(0, total - used) : remKnown ? traffic.remaining : total;
    return {
      ...traffic,
      total,
      used,
      remaining,
      unlimited: false,
      totalUnknown: false,
      totalEstimated: !hasUpstreamTotal,
    };
  }

  if (hasUpstreamTotal || traffic.unlimited) return traffic;

  return {
    ...traffic,
    total: Infinity,
    remaining: Number.isFinite(traffic.remaining) ? traffic.remaining : Infinity,
    unlimited: !Number.isFinite(traffic.remaining),
    totalUnknown: true,
  };
}

/* ---------------------------------------------------------------------------
 * 订阅正文里的节点识别
 * ------------------------------------------------------------------------- */

const URI_SCHEMES = ['vmess://', 'vless://', 'trojan://', 'hysteria2://', 'hy2://', 'tuic://', 'ssr://', 'ss://', 'snell://', 'anytls://', 'wireguard://', 'wg://', 'socks5://', 'socks://'];

// Surge 格式节点行 `名称 = ss, host, port, ...`：去掉名称后就是合法的 Egern 策略描述符
function surgeNodesFromText(text) {
  if (!text) return [];
  const nodes = [];
  const re = /^[ \t]*([^#;\n=]+?)[ \t]*=[ \t]*(ss|ssr|vmess|vless|trojan|snell|tuic|hysteria2?|anytls|socks5(?:-tls)?|https?)[ \t]*,([^\n]*)$/gim;
  let match;
  while ((match = re.exec(text)) !== null) {
    const name = match[1].trim();
    const type = match[2].toLowerCase();
    const rest = match[3].trim();
    if (!rest) continue;
    nodes.push({ name: name || type, descriptor: `${type}, ${rest}` });
  }
  return nodes;
}

function urisFromText(text) {
  if (!text) return [];
  const raw = String(text);
  const found = [];
  for (const scheme of URI_SCHEMES) {
    const re = new RegExp(`${scheme.replace(/\+/g, '\\+')}[^\\s"'<>\\\\]+`, 'g');
    const matches = raw.match(re);
    if (matches) found.push(...matches);
  }
  if (found.length) return found;

  // 整段 base64（v2rayN / Shadowrocket 常见导出格式）
  const trimmed = raw.trim();
  if (trimmed.length > 20 && /^[A-Za-z0-9+/=_\-\s]+$/.test(trimmed)) {
    const decoded = base64ToString(trimmed);
    if (decoded) return urisFromText(decoded);
  }
  return [];
}

function countClashProxies(text) {
  const flow = text.match(/^proxies:\s*\[([\s\S]*?)\]\s*$/m);
  if (flow) {
    const m = flow[1].match(/name:/g);
    return m ? m.length : 0;
  }
  const startMatch = text.match(/^proxies:[ \t]*(#.*)?$/m);
  if (!startMatch) return 0;
  const rest = text.slice(startMatch.index + startMatch[0].length);
  const endMatch = rest.match(/\n[^\s#\-][^\n]*:/);
  const section = endMatch ? rest.slice(0, endMatch.index) : rest;
  const nameMatches = section.match(/(^|\n)\s*-\s*(\{\s*)?['"]?name['"]?\s*:/g);
  return nameMatches ? nameMatches.length : 0;
}

function countNodes(bodyText) {
  if (!bodyText) return 0;
  const raw = String(bodyText);
  const surge = surgeNodesFromText(raw).length;
  if (surge > 0) return surge;
  const uris = urisFromText(raw);
  if (uris.length > 0) return uris.length;
  return countClashProxies(raw);
}

/* ---------------------------------------------------------------------------
 * URI → 策略描述符
 * 只转换语法能确认的协议；vmess / vless / tuic 参数过多且易错，这里跳过而不瞎猜
 * ------------------------------------------------------------------------- */

function descriptorFromSs(uri) {
  const body = uri.slice(5).split('#')[0];
  const parts = body.split('?');
  const main = parts[0];
  const query = parts[1] || '';
  let method = '';
  let password = '';
  let host = null;
  let port = null;

  const at = main.lastIndexOf('@');
  if (at >= 0) {
    let userinfo = main.slice(0, at);
    if (userinfo.indexOf(':') < 0) userinfo = base64ToString(decodeURIComponent(userinfo));
    const sep = userinfo.indexOf(':');
    if (sep < 0) return null;
    method = userinfo.slice(0, sep);
    password = userinfo.slice(sep + 1);
    [host, port] = splitHostPort(main.slice(at + 1));
  } else {
    const decoded = base64ToString(decodeURIComponent(main));
    const at2 = decoded.lastIndexOf('@');
    if (at2 < 0) return null;
    const cred = decoded.slice(0, at2);
    const sep = cred.indexOf(':');
    if (sep < 0) return null;
    method = cred.slice(0, sep);
    password = cred.slice(sep + 1);
    [host, port] = splitHostPort(decoded.slice(at2 + 1));
  }

  if (!host || !port || !method) return null;

  const out = ['ss', host, port, `encrypt-method=${surgeValue(method)}`, `password=${surgeValue(password)}`];
  const plugin = String(parseQuery(query).plugin || '');
  if (/obfs/i.test(plugin)) {
    const obfs = plugin.match(/obfs=([^;]+)/);
    const obfsHost = plugin.match(/obfs-host=([^;]+)/);
    if (obfs) out.push(`obfs=${obfs[1]}`);
    if (obfsHost) out.push(`obfs-host=${obfsHost[1]}`);
  }
  return out.join(', ');
}

function parseShareUrl(uri, fallbackScheme) {
  const tail = uri.slice(uri.indexOf('://') + 3).split('#')[0];
  const match = tail.match(/^(?:([^@]*)@)?([^/?]+)(\/[^?]*)?(?:\?(.*))?$/);
  if (!match) return null;
  const port = splitHostPort(match[2]);
  if (!port[0] || !port[1]) return null;
  return {
    credentials: match[1] ? match[1].split(':') : [],
    host: port[0],
    port: port[1],
    params: parseQuery(match[4] || ''),
    scheme: fallbackScheme,
  };
}

function descriptorFromTrojan(uri) {
  const parsed = parseShareUrl(uri);
  if (!parsed) return null;
  const password = decodeURIComponent(parsed.credentials[0] || '');
  if (!password) return null;
  const out = ['trojan', parsed.host, parsed.port, `password=${surgeValue(password)}`];
  const sni = parsed.params.sni || parsed.params.peer;
  if (sni) out.push(`sni=${sni}`);
  if (parsed.params.allowInsecure === '1' || parsed.params.insecure === '1') out.push('skip-cert-verify=true');
  if ((parsed.params.type || '').toLowerCase() === 'ws') {
    out.push('ws=true', `ws-path=${parsed.params.path || '/'}`);
    if (parsed.params.host) out.push(`ws-headers=Host:${parsed.params.host}`);
  }
  return out.join(', ');
}

function descriptorFromHy2(uri) {
  const parsed = parseShareUrl(uri);
  if (!parsed) return null;
  const auth = decodeURIComponent(parsed.credentials[0] || '');
  if (!auth) return null;
  const out = ['hysteria2', parsed.host, parsed.port, `password=${surgeValue(auth)}`];
  const sni = parsed.params.sni || parsed.params.peer;
  if (sni) out.push(`sni=${sni}`);
  if (parsed.params.insecure === '1' || parsed.params.allowInsecure === '1') out.push('skip-cert-verify=true');
  if ((parsed.params.obfs || '').toLowerCase() === 'salamander' && parsed.params['obfs-password']) {
    out.push(`salamander-password=${surgeValue(parsed.params['obfs-password'])}`);
  }
  return out.join(', ');
}

function descriptorFromSocks(uri) {
  const parsed = parseShareUrl(uri);
  if (!parsed) return null;
  const out = ['socks5', parsed.host, parsed.port];
  const user = decodeURIComponent(parsed.credentials[0] || '');
  const pass = decodeURIComponent(parsed.credentials[1] || '');
  if (user) out.push(`username=${surgeValue(user)}`);
  if (pass) out.push(`password=${surgeValue(pass)}`);
  return out.join(', ');
}

function descriptorFromHttp(uri) {
  const isTls = /^https:\/\//i.test(uri);
  const parsed = parseShareUrl(uri);
  if (!parsed) return null;
  const user = decodeURIComponent(parsed.credentials[0] || '');
  const pass = decodeURIComponent(parsed.credentials[1] || '');
  // 没有凭据的地址多半是网页而不是节点，不拿来做策略描述符
  if (!user) return null;
  return [isTls ? 'https' : 'http', parsed.host, parsed.port, surgeValue(user), surgeValue(pass)].join(', ');
}

function descriptorFromUri(uri) {
  const text = String(uri || '').trim();
  const lower = text.toLowerCase();
  try {
    if (lower.startsWith('ss://')) return descriptorFromSs(text);
    if (lower.startsWith('trojan://')) return descriptorFromTrojan(text);
    if (lower.startsWith('hysteria2://') || lower.startsWith('hy2://')) return descriptorFromHy2(text);
    if (lower.startsWith('socks5://') || lower.startsWith('socks://')) return descriptorFromSocks(text);
    if (lower.startsWith('http://') || lower.startsWith('https://')) return descriptorFromHttp(text);
  } catch {
    return null;
  }
  return null;
}

function nodesFromUris(uris) {
  const nodes = [];
  (uris || []).forEach((uri, index) => {
    const descriptor = descriptorFromUri(uri);
    if (!descriptor) return;
    const scheme = uri.slice(0, uri.indexOf('://')).replace(/:$/, '');
    nodes.push({ name: `${scheme.toUpperCase()} ${index + 1}`, descriptor });
  });
  return nodes;
}

/* ---------------------------------------------------------------------------
 * 订阅请求
 * ------------------------------------------------------------------------- */

async function fetchSubscription(ctx, cfg) {
  const agents = [...new Set([cfg.ua, ...CLIENT_AGENTS].filter(Boolean))];
  const deadline = Date.now() + FETCH_BUDGET;
  let traffic = null;
  let nodes = [];
  let nodeCount = 0;
  let denied = '';
  let responded = false;

  const consume = async response => {
    const headerData = parseUserInfo(readHeader(response && response.headers, 'subscription-userinfo'));
    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    const status = Number((response && response.status) || 0);
    if (!headerData && (status >= 400 || /访问被拒绝|IP\s*未授权|信任\s*IP/.test(text))) {
      const m = text.match(/当前\s*IP[：:]\s*(?:<[^>]+>\s*)*([0-9a-fA-F.:]+)/);
      denied = /IP\s*未授权|信任\s*IP/.test(text)
        ? `机场拒绝：当前 IP${m ? ' ' + m[1] : ''} 未授权，去机场用户中心添加信任 IP`
        : `机场拒绝访问（HTTP ${status}），检查订阅链接是否失效`;
      return { traffic: null, nodes: [], nodeCount: 0 };
    }

    const surgeNodes = surgeNodesFromText(text);
    const converted = surgeNodes.length ? [] : nodesFromUris(urisFromText(text));
    const parsedNodes = surgeNodes.length ? surgeNodes : converted;
    return {
      traffic: headerData || parseBodyInfo(text),
      nodes: parsedNodes,
      nodeCount: parsedNodes.length || countNodes(text),
    };
  };

  for (const agent of agents) {
    if (Date.now() > deadline) break;
    if (traffic && nodes.length > 0) break;
    try {
      const response = await ctx.http.get(cfg.url, {
        timeout: 8000,
        redirect: 'manual',
        headers: { 'User-Agent': agent },
      });
      responded = true;
      let result = await consume(response);

      const location = readHeader(response.headers, 'location');
      if (!result.traffic && location && response.status >= 300 && response.status < 400) {
        const target = new URL(location, cfg.url).toString();
        const redirected = await ctx.http.get(target, {
          timeout: 8000,
          redirect: 'follow',
          headers: { 'User-Agent': agent },
        });
        result = await consume(redirected);
      }

      if (!traffic && result.traffic) traffic = result.traffic;
      if (result.nodes.length > nodes.length) nodes = result.nodes;
      if (result.nodeCount > nodeCount) nodeCount = result.nodeCount;
      if (traffic && nodes.length > 0) break;
    } catch {
      // 换下一个常见客户端标识继续尝试
    }
  }

  if (!responded) throw new Error('订阅请求失败，请检查链接或网络');
  if (!traffic && !nodeCount && denied) throw new Error(denied);
  return { traffic, nodes, nodeCount };
}

/* ---------------------------------------------------------------------------
 * 测速
 * ------------------------------------------------------------------------- */

function buildTargets(cfg, state) {
  if (cfg.policyName) {
    return {
      mode: 'policy',
      label: `策略 ${cfg.policyName}`,
      targets: [{ name: cfg.policyName, policy: cfg.policyName }],
    };
  }
  if (state && state.nodes && state.nodes.length) {
    return {
      mode: 'nodes',
      label: `${state.nodes.length} 节点`,
      targets: state.nodes.slice(0, cfg.sample).map(node => ({ name: node.name, descriptor: node.descriptor })),
    };
  }
  return { mode: 'default', label: '默认路由', targets: [{ name: '默认路由' }] };
}

async function measureTargets(ctx, cfg, targets) {
  const deadline = Date.now() + MEASURE_BUDGET;

  const probe = async target => {
    let best = null;
    let error = '';
    for (let attempt = 0; attempt < TEST_ATTEMPTS; attempt += 1) {
      if (Date.now() > deadline) {
        error = error || '超时';
        break;
      }
      const started = Date.now();
      try {
        const options = {
          timeout: REQUEST_TIMEOUT,
          redirect: 'follow',
          credentials: 'omit',
          headers: PROBE_HEADERS,
        };
        if (target.policy) options.policy = target.policy;
        else if (target.descriptor) options.policyDescriptor = target.descriptor;

        const response = await ctx.http.get(bust(cfg.testUrl, started), options);
        const ms = Date.now() - started;
        if (response && Number(response.status) > 0) {
          if (best == null || ms < best) best = ms;
          break;
        }
        error = '无响应';
      } catch (err) {
        error = String((err && (err.message || err.error)) || err || '连接失败');
      }
    }
    return { name: target.name, ms: best, error: best == null ? error : '' };
  };

  const results = await Promise.all(targets.map(probe));
  const ok = results.filter(item => item.ms != null).slice().sort((a, b) => a.ms - b.ms);
  const failed = results.filter(item => item.ms == null);

  if (!ok.length) {
    return {
      ok: false,
      best: null,
      worst: null,
      average: null,
      successCount: 0,
      totalCount: results.length,
      error: (failed[0] && failed[0].error) || '测速失败',
      rows: results,
    };
  }

  const sum = ok.reduce((acc, item) => acc + item.ms, 0);
  return {
    ok: true,
    best: ok[0].ms,
    worst: ok[ok.length - 1].ms,
    average: Math.round(sum / ok.length),
    successCount: ok.length,
    totalCount: results.length,
    error: '',
    rows: ok.concat(failed),
  };
}

/* ---------------------------------------------------------------------------
 * 加载 + 缓存
 * ------------------------------------------------------------------------- */

function dayKey(date) {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function safeGet(ctx, key) {
  try {
    return ctx.storage && ctx.storage.getJSON ? ctx.storage.getJSON(key) : null;
  } catch {
    return null;
  }
}

function safeSet(ctx, key, value) {
  try {
    if (ctx.storage && ctx.storage.setJSON) ctx.storage.setJSON(key, value);
  } catch {
    // 存储不可用时只是缺今日统计，不影响主数据
  }
}

// 今日已用：当天第一次刷新记下剩余量作为起点
function todayUsed(ctx, key, traffic) {
  if (!traffic || traffic.unlimited || !Number.isFinite(traffic.remaining)) return null;
  const k = `${key}.day`;
  const today = dayKey(new Date());
  let snapshot = safeGet(ctx, k);
  if (!snapshot || snapshot.date !== today || traffic.remaining > snapshot.start + 1048576) {
    snapshot = { date: today, start: traffic.remaining };
    safeSet(ctx, k, snapshot);
  }
  const used = Math.max(0, snapshot.start - traffic.remaining);

  const hk = `${key}.hist`;
  const hist = safeGet(ctx, hk) || {};
  hist[today] = used;
  const keep = {};
  for (let i = 0; i < 8; i += 1) {
    const d = dayKey(new Date(Date.now() - i * 86400000));
    if (hist[d] != null) keep[d] = hist[d];
  }
  safeSet(ctx, hk, keep);
  return used;
}

function readHist(ctx, key) {
  const hist = safeGet(ctx, `${key}.hist`) || {};
  const arr = [];
  for (let i = 6; i >= 0; i -= 1) {
    const d = dayKey(new Date(Date.now() - i * 86400000));
    arr.push(hist[d] == null ? null : hist[d]);
  }
  return arr;
}

async function loadSubscription(ctx, cfg) {
  const key = storageKey(cfg.url);
  const cached = safeGet(ctx, key);

  try {
    const fetched = await fetchSubscription(ctx, cfg);
    // 上次有流量、这次没拿到：不覆盖缓存，按缓存展示并提示
    if (!fetched.traffic && cached && cached.traffic) throw new Error('本次机场未返回用量，显示上次数据');
    if (!fetched.traffic && !fetched.nodeCount) throw new Error('订阅未返回可识别的流量信息');

    const traffic = fetched.traffic ? applyPlanTotal(cfg, fetched.traffic) : null;
    const nodeCount = fetched.nodeCount || (cached && cached.nodeCount) || 0;
    const updatedAt = Date.now();

    safeSet(ctx, key, { traffic, nodeCount, updatedAt });

    return {
      traffic,
      nodes: fetched.nodes,
      nodeCount,
      updatedAt,
      mode: traffic ? 'live' : 'nodesOnly',
      error: '',
      today: traffic ? todayUsed(ctx, key, traffic) : null,
      hist: readHist(ctx, key),
    };
  } catch (error) {
    const message = String((error && error.message) || error || '加载失败');
    if (cached && (cached.traffic || cached.nodeCount)) {
      return {
        traffic: cached.traffic || null,
        nodes: [],
        nodeCount: cached.nodeCount || 0,
        updatedAt: cached.updatedAt || 0,
        mode: 'stale',
        error: message,
        today: cached.traffic ? todayUsed(ctx, key, cached.traffic) : null,
        hist: readHist(ctx, key),
      };
    }
    return {
      traffic: null,
      nodes: [],
      nodeCount: 0,
      updatedAt: 0,
      mode: 'error',
      error: message,
      today: null,
      hist: [null, null, null, null, null, null, null],
    };
  }
}

/* ---------------------------------------------------------------------------
 * 计算
 * ------------------------------------------------------------------------- */

const RESET_TZ_OFFSET = 8 * 3600000;

function daysUntil(ts) {
  if (!ts) return null;
  return Math.ceil((ts - Date.now()) / 86400000);
}

function resetDayOf(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text || /^(0|off|no|none|不重置|永久|不限)$/i.test(text)) return 0;
  const day = Math.floor(Number(text));
  if (!Number.isFinite(day) || day < 1 || day > 31) return 0;
  return day;
}

function nextReset(raw) {
  const resetDay = resetDayOf(raw);
  if (resetDay === 0) return null;
  const nowUtc8 = new Date(Date.now() + RESET_TZ_OFFSET);
  const year = nowUtc8.getUTCFullYear();
  const month = nowUtc8.getUTCMonth();
  const todayIndex = Date.UTC(year, month, nowUtc8.getUTCDate());
  const lastDay = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  let ty = year;
  let tm = month;
  let target = Date.UTC(ty, tm, Math.min(resetDay, lastDay(ty, tm)));
  if (target < todayIndex) {
    tm += 1;
    if (tm > 11) {
      tm = 0;
      ty += 1;
    }
    target = Date.UTC(ty, tm, Math.min(resetDay, lastDay(ty, tm)));
  }
  return { days: Math.round((target - todayIndex) / 86400000), date: target - RESET_TZ_OFFSET };
}

function pctLeft(t) {
  if (!t || t.unlimited || !Number.isFinite(t.total) || t.total <= 0) return null;
  if (!Number.isFinite(t.remaining)) return null;
  return Math.max(0, Math.min(1, t.remaining / t.total));
}

function remainKnown(t) {
  return !!t && (t.unlimited === true || Number.isFinite(t.remaining));
}

function ringPct(t) {
  if (!t) return 0;
  if (t.unlimited || !Number.isFinite(t.total)) return 1;
  const p = pctLeft(t);
  return p == null ? 0 : p;
}

function pctLabel(t) {
  if (!t) return '--';
  if (t.unlimited) return '∞';
  const p = pctLeft(t);
  return p == null ? '∞' : `${Math.round(p * 100)}%`;
}

function valueTitle(t) {
  return remainKnown(t) ? '剩余流量' : '已用流量';
}

function totalLabel(t) {
  if (!t) return '--';
  if (t.unlimited || !Number.isFinite(t.total)) return '∞';
  return `${t.totalEstimated ? '≈' : ''}${fmtBytes(t.total)}`;
}

function fmtBytes(bytes, decimals = 1) {
  if (!Number.isFinite(bytes)) return '∞';
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.max(0, Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024))));
  const v = bytes / (1024 ** i);
  return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? Math.min(1, decimals) : decimals)} ${units[i]}`;
}

function splitBytes(bytes) {
  const text = fmtBytes(bytes);
  const index = text.lastIndexOf(' ');
  return index > 0 ? { n: text.slice(0, index), u: text.slice(index + 1) } : { n: text, u: '' };
}

function fmtDate(ts) {
  if (!ts) return '长期有效';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtTime(ts) {
  if (!ts) return '--';
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return '--';
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

function latencyTone(ms) {
  if (ms == null) return C.fail;
  if (ms <= 150) return C.ok;
  if (ms <= 400) return C.warn;
  return C.fail;
}

function dailyBudget(state) {
  const t = state.traffic;
  if (!t || t.unlimited || !Number.isFinite(t.remaining)) return null;
  const candidates = [];
  const reset = nextReset(state.resetDay);
  if (reset) candidates.push(Math.max(1, reset.days));
  const expire = daysUntil(t.expireAt);
  if (expire != null && expire > 0) candidates.push(expire);
  if (!candidates.length) return null;
  return t.remaining / Math.min(...candidates);
}

function forecast(state) {
  const t = state.traffic;
  if (!t) return { text: '--', color: C.dim };
  if (t.unlimited) return { text: '∞ 不限量', color: C.ok };
  if (!Number.isFinite(t.remaining)) return { text: '∞', color: C.dim };
  const past = (state.hist || []).slice(0, 6).filter(v => v != null && v > 0);
  const values = past.length ? past : state.today > 0 ? [state.today] : [];
  if (!values.length) return { text: '用量统计中…', color: C.dim };
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  const days = Math.floor(t.remaining / avg);
  const reset = nextReset(state.resetDay);
  const expire = daysUntil(t.expireAt);
  const limit = Math.min(...[reset ? reset.days : Infinity, expire != null ? expire : Infinity]);
  if (days > 999) return { text: '按近期速度 充足', color: C.ok };
  if (Number.isFinite(limit) && days >= limit) return { text: `够用 ${days} 天`, color: C.ok };
  if (Number.isFinite(limit)) return { text: `约 ${days} 天用完`, color: C.warn };
  return { text: `约 ${days} 天`, color: days <= 7 ? C.warn : C.ok };
}

function trafficStatus(state) {
  if (state.mode === 'error') return { label: '失败', color: C.fail };
  if (state.mode === 'stale') return { label: '缓存', color: C.warn };
  if (!state.traffic) return { label: '无用量', color: C.warn };
  const t = state.traffic;
  const days = daysUntil(t.expireAt);
  const p = pctLeft(t);
  if ((Number.isFinite(t.remaining) && t.remaining <= 0) || (days != null && days <= 0)) {
    return { label: '已到期', color: C.fail };
  }
  if ((p != null && p <= 0.2) || (days != null && days <= 7)) return { label: '偏低', color: C.warn };
  return { label: '正常', color: C.ok };
}

/* ---------------------------------------------------------------------------
 * 视觉
 * ------------------------------------------------------------------------- */

const C = {
  text: { light: '#000000', dark: '#FFFFFF' },
  dim: { light: '#3C3C4399', dark: '#EBEBF599' },
  glass: { light: '#FFFFFFA6', dark: '#FFFFFF1A' },
  accent: '#BF5AF2',
  ok: '#30D158',
  warn: '#FF9F0A',
  fail: '#FF453A',
};

const GRAD_HUE = 272;

function gradHsl(h, s, l) {
  const hue = ((h % 360) + 360) % 360;
  const amp = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const channel = n => {
    const k = (n + hue / 30) % 12;
    const c = l / 100 - amp * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

// 深浅色统一渐变底，色相随时间缓慢漂移，与仓库其他小组件保持同一套视觉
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
    dark: gradHsl(hue + dh, mix(38, 30, t), mix(14.5, 6.8, t) + lift * 0.6),
  });
  return {
    type: 'linear',
    colors: [stop(0, 0), stop(16, 0.5), stop(-12, 1)],
    stops: [0, 0.55, 1],
    startPoint: { x: 0, y: 0 },
    endPoint: { x: 1, y: 1 },
  };
}

function svgUri(svg) {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// 本地 SVG 圆环，不依赖外部图片服务
function ringSvg(pct, color, size, stroke) {
  const half = size / 2;
  const radius = half - stroke / 2;
  const p = Math.max(0, Math.min(1, Number(pct) || 0));
  let body = `<circle cx='${half}' cy='${half}' r='${radius.toFixed(2)}' fill='none' stroke='${color}' stroke-opacity='0.22' stroke-width='${stroke}'/>`;
  if (p >= 0.999) {
    body += `<circle cx='${half}' cy='${half}' r='${radius.toFixed(2)}' fill='none' stroke='${color}' stroke-width='${stroke}'/>`;
  } else if (p > 0) {
    const angle = p * 2 * Math.PI;
    const x = (half + radius * Math.sin(angle)).toFixed(2);
    const y = (half - radius * Math.cos(angle)).toFixed(2);
    body += `<path d='M ${half} ${(half - radius).toFixed(2)} A ${radius.toFixed(2)} ${radius.toFixed(2)} 0 ${p > 0.5 ? 1 : 0} 1 ${x} ${y}' fill='none' stroke='${color}' stroke-width='${stroke}' stroke-linecap='round'/>`;
  }
  return svgUri(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${size} ${size}'>${body}</svg>`);
}

// 延迟半圆表：越慢弧越短
function latencyGaugeSvg(ms, color, width) {
  const p = ms == null ? 0 : Math.max(0, Math.min(1, ms / LATENCY_SCALE_MS));
  const stroke = 11;
  const radius = (width - stroke) / 2;
  const cx = width / 2;
  const cy = width / 2;
  const height = width / 2 + stroke / 2;
  const point = angle => [
    (cx - radius * Math.cos(angle)).toFixed(2),
    (cy - radius * Math.sin(angle)).toFixed(2),
  ];
  const [x0, y0] = point(0);
  const [x1, y1] = point(Math.PI);
  const [xp, yp] = point(Math.PI * p);
  let body = `<path d='M ${x0} ${y0} A ${radius} ${radius} 0 0 1 ${x1} ${y1}' fill='none' stroke='${color}' stroke-opacity='0.22' stroke-width='${stroke}' stroke-linecap='round'/>`;
  if (p > 0.005) {
    body += `<path d='M ${x0} ${y0} A ${radius} ${radius} 0 0 1 ${xp} ${yp}' fill='none' stroke='${color}' stroke-width='${stroke}' stroke-linecap='round'/>`;
  }
  return svgUri(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${width} ${height}'>${body}</svg>`);
}

function barSvg(pct, color, w, h) {
  const p = Math.max(0, Math.min(1, Number(pct) || 0));
  const radius = h / 2;
  const filled = p > 0 ? Math.max(h, w * p) : 0;
  return svgUri(
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${w} ${h}'><rect width='${w}' height='${h}' rx='${radius}' fill='${color}' fill-opacity='0.2'/>` +
      (filled ? `<rect width='${filled.toFixed(1)}' height='${h}' rx='${radius}' fill='${color}'/>` : '') +
      '</svg>'
  );
}

function sparkSvg(values, color, w, h) {
  const n = values.length;
  const gap = 3;
  const bw = (w - gap * (n - 1)) / n;
  const max = Math.max(1, ...values.map(v => v || 0));
  let body = '';
  values.forEach((v, i) => {
    const x = (i * (bw + gap)).toFixed(1);
    const bh = v ? Math.max(2, (v / max) * h) : 2;
    const opacity = v == null ? 0.15 : i === n - 1 ? 1 : 0.55;
    body += `<rect x='${x}' y='${(h - bh).toFixed(1)}' width='${bw.toFixed(1)}' height='${bh.toFixed(1)}' rx='${Math.min(2, bw / 2).toFixed(1)}' fill='${color}' fill-opacity='${opacity}'/>`;
  });
  return svgUri(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${w} ${h}'>${body}</svg>`);
}

function T(value, size, color, weight = 'regular', extra = {}) {
  return {
    type: 'text',
    text: String(value),
    font: { size, weight },
    textColor: color || C.text,
    maxLines: 1,
    minScale: 0.6,
    ...extra,
  };
}

function icon(name, color, size = 12) {
  return { type: 'image', src: `sf-symbol:${name}`, width: size, height: size, color };
}

function dot(color, size = 6) {
  return { type: 'stack', width: size, height: size, borderRadius: size / 2, backgroundColor: color, children: [] };
}

function glass(children, extra = {}) {
  return {
    type: 'stack',
    direction: 'column',
    alignItems: 'start',
    gap: 6,
    padding: 12,
    borderRadius: 20,
    backgroundColor: C.glass,
    children,
    ...extra,
  };
}

function bigRemain(traffic, size) {
  const b = splitBytes(remainKnown(traffic) ? traffic.remaining : traffic.used);
  return {
    type: 'stack',
    direction: 'row',
    alignItems: 'end',
    gap: 2,
    children: [T(b.n, size, C.text, 'bold'), T(b.u, Math.round(size * 0.45), C.dim, 'semibold')],
  };
}

function refreshAt(cfg) {
  return new Date(Date.now() + cfg.refreshHours * 3600000).toISOString();
}

function countdownLine(state) {
  const parts = [];
  if (state.traffic) {
    const expire = daysUntil(state.traffic.expireAt);
    parts.push(expire == null ? '长期有效' : `到期 ${Math.max(0, expire)} 天`);
  }
  const reset = nextReset(state.resetDay);
  parts.push(reset ? (reset.days === 0 ? '今日重置' : `重置 ${reset.days} 天`) : '永久');
  if (state.nodeCount > 0) parts.push(`${state.nodeCount} 节点`);
  return parts.join(' · ');
}

/* ---------- 空状态 ---------- */

function emptyWidget(cfg, message, detail, family) {
  if (family === 'accessoryInline') {
    return { type: 'widget', children: [{ type: 'text', text: `${cfg.name} ${message}`, maxLines: 1, minScale: 0.6 }] };
  }
  return {
    type: 'widget',
    padding: 14,
    gap: 6,
    backgroundGradient: softGradient(),
    children: [
      {
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 5,
        children: [icon('chart.pie.fill', C.accent, 13), T(cfg.name, 13, C.text, 'semibold')],
      },
      { type: 'spacer' },
      icon('link.badge.plus', C.dim, 20),
      T(message, 13.5, C.text, 'semibold', { maxLines: 2 }),
      T(detail || '', 10, C.dim, 'regular', { maxLines: 3 }),
      { type: 'spacer' },
    ],
  };
}

/* ---------- 小号 ---------- */

function renderSmall(cfg, state, latency) {
  const t = state.traffic;
  const status = trafficStatus(state);
  const tone = latency.ok ? latencyTone(latency.best) : C.dim;

  return {
    type: 'widget',
    padding: 14,
    gap: 5,
    backgroundGradient: softGradient(),
    refreshAfter: refreshAt(cfg),
    children: [
      {
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 5,
        children: [
          icon('chart.pie.fill', C.accent, 12),
          T(cfg.name, 11.5, C.text, 'semibold', { flex: 1 }),
          dot(status.color, 6),
        ],
      },
      { type: 'spacer' },
      {
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 6,
        children: [
          {
            type: 'stack',
            direction: 'column',
            alignItems: 'start',
            gap: 0,
            children: [T(valueTitle(t), 9.5, C.dim, 'medium'), bigRemain(t, 23)],
          },
          { type: 'spacer' },
          { type: 'image', src: ringSvg(ringPct(t), C.accent, 100, 14), width: 42, height: 42 },
        ],
      },
      {
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 4,
        children: [
          icon('speedometer', tone, 11),
          T(latency.ok ? fmtMs(latency.best) : '测速失败', 12.5, tone, 'bold'),
          { type: 'spacer' },
          T(latency.label || '', 9, C.dim, 'medium', { maxLines: 1, minScale: 0.5 }),
        ],
      },
      { type: 'spacer' },
      T(state.today != null ? `今日 ${fmtBytes(state.today)}` : countdownLine(state), 9.5, C.dim, 'regular', {
        maxLines: 1,
        minScale: 0.5,
      }),
    ],
  };
}

/* ---------- 中号 ---------- */

function renderMedium(cfg, state, latency) {
  const t = state.traffic;
  const p = pctLeft(t);
  const daily = dailyBudget(state);
  const status = trafficStatus(state);
  const tone = latency.ok ? latencyTone(latency.best) : C.fail;
  const kv = (k, v) => ({
    type: 'stack',
    direction: 'column',
    alignItems: 'start',
    gap: 1,
    flex: 1,
    children: [T(k, 9.5, C.dim, 'medium'), T(v, 12.5, C.text, 'semibold')],
  });

  const latencyBlock = latency.ok
    ? {
        type: 'stack',
        direction: 'row',
        alignItems: 'end',
        gap: 4,
        children: [
          T(fmtMs(latency.best), 19, tone, 'bold'),
          T('最佳', 9, C.dim, 'medium'),
          { type: 'spacer' },
          T(`平均 ${fmtMs(latency.average)}`, 9.5, C.dim, 'medium'),
          T(`${latency.successCount}/${latency.totalCount}`, 9.5, C.dim, 'medium'),
        ],
      }
    : {
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 4,
        children: [
          icon('exclamationmark.triangle.fill', C.fail, 10),
          T('延迟测速失败', 11, C.fail, 'semibold'),
          { type: 'spacer' },
          T(latency.error || '', 9, C.dim, 'medium', { maxLines: 1, minScale: 0.5 }),
        ],
      };

  return {
    type: 'widget',
    padding: [11, 12, 11, 12],
    gap: 7,
    backgroundGradient: softGradient(),
    refreshAfter: refreshAt(cfg),
    children: [
      {
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 5,
        children: [
          icon('chart.pie.fill', C.accent, 13),
          T(cfg.name, 13, C.text, 'semibold', { flex: 1 }),
          ...(status.label === '正常' ? [dot(status.color, 6)] : [dot(status.color, 6), T(status.label, 9.5, status.color, 'semibold')]),
          T(`更新 ${fmtTime(state.updatedAt)}`, 9.5, C.dim, 'regular'),
        ],
      },
      {
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 10,
        flex: 1,
        children: [
          {
            type: 'stack',
            direction: 'column',
            alignItems: 'center',
            gap: 2,
            width: 82,
            children: [
              { type: 'image', src: ringSvg(ringPct(t), C.accent, 120, 14), width: 72, height: 72 },
              T(t.unlimited ? '∞ 不限量' : p == null ? '总量 ∞' : `剩 ${Math.round(p * 100)}%`, 10, C.accent, 'semibold'),
            ],
          },
          glass(
            [
              T(valueTitle(t), 9.5, C.dim, 'medium'),
              bigRemain(t, 24),
              {
                type: 'stack',
                direction: 'row',
                gap: 6,
                children: [kv('已用', fmtBytes(t.used)), kv('总量', totalLabel(t)), kv('日均', daily == null ? '--' : fmtBytes(daily))],
              },
              T(countdownLine(state), 9, C.dim, 'regular', { minScale: 0.5 }),
            ],
            { flex: 1, gap: 3, padding: [9, 11, 9, 11] }
          ),
        ],
      },
      glass(
        [
          {
            type: 'stack',
            direction: 'row',
            alignItems: 'center',
            gap: 5,
            children: [
              icon('speedometer', tone, 12),
              T('延迟', 10, C.dim, 'medium'),
              { type: 'spacer' },
              T(latency.label || '', 9, C.dim, 'medium', { maxLines: 1 }),
            ],
          },
          latencyBlock,
          {
            type: 'image',
            src: barSvg(latency.ok ? Math.min(1, latency.best / LATENCY_SCALE_MS) : 0, tone, 290, 3),
            width: 280,
            height: 3,
          },
        ],
        { gap: 3, padding: [8, 11, 8, 11], borderRadius: 14 }
      ),
    ],
  };
}

/* ---------- 大号 ---------- */

function renderLarge(cfg, state, latency) {
  const t = state.traffic;
  const p = pctLeft(t);
  const daily = dailyBudget(state);
  const reset = nextReset(state.resetDay);
  const forecastInfo = forecast(state);
  const status = trafficStatus(state);
  const tone = latency.ok ? latencyTone(latency.best) : C.fail;

  const cell = (label, value, color) =>
    glass([T(label, 9.5, C.dim, 'medium'), T(value, 14, color || C.text, 'bold')], {
      flex: 1,
      padding: [9, 11, 9, 11],
      borderRadius: 15,
      gap: 2,
    });

  const nodeRows = latency.ok
    ? latency.rows.slice(0, 4).map(row => ({
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 5,
        children: [
          dot(row.ms == null ? C.fail : latencyTone(row.ms), 5),
          T(row.name, 10, C.text, 'medium', { flex: 1, maxLines: 1, minScale: 0.55 }),
          T(row.ms == null ? '失败' : fmtMs(row.ms), 10, row.ms == null ? C.fail : latencyTone(row.ms), 'semibold'),
        ],
      }))
    : [
        {
          type: 'stack',
          direction: 'row',
          alignItems: 'center',
          gap: 4,
          children: [
            icon('exclamationmark.triangle.fill', C.fail, 10),
            T(latency.error || '测速失败', 10, C.fail, 'medium', { flex: 1, maxLines: 2 }),
          ],
        },
      ];

  return {
    type: 'widget',
    padding: 16,
    gap: 9,
    backgroundGradient: softGradient(),
    refreshAfter: refreshAt(cfg),
    children: [
      {
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 5,
        children: [
          icon('chart.pie.fill', C.accent, 13),
          T(cfg.name, 13, C.text, 'semibold', { flex: 1 }),
          dot(status.color, 6),
          T(`${status.label} · ${fmtTime(state.updatedAt)}`, 9.5, C.dim, 'regular'),
        ],
      },
      {
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 14,
        children: [
          { type: 'image', src: ringSvg(ringPct(t), C.accent, 140, 16), width: 92, height: 92 },
          {
            type: 'stack',
            direction: 'column',
            alignItems: 'start',
            gap: 2,
            children: [
              T(valueTitle(t), 10.5, C.dim, 'medium'),
              bigRemain(t, 32),
              T(p == null ? totalLabel(t) : `剩余 ${Math.round(p * 100)}% · 共 ${totalLabel(t)}`, 10, C.accent, 'semibold'),
            ],
          },
          { type: 'spacer' },
        ],
      },
      { type: 'image', src: barSvg(ringPct(t), C.accent, 300, 5), width: 300, height: 5 },
      {
        type: 'stack',
        direction: 'row',
        gap: 7,
        children: [
          cell('已用', fmtBytes(t.used)),
          cell('今日已用', state.today == null ? '--' : fmtBytes(state.today)),
          cell('日均可用', daily == null ? '--' : fmtBytes(daily), C.ok),
        ],
      },
      {
        type: 'stack',
        direction: 'row',
        gap: 7,
        children: [
          cell('套餐到期', fmtDate(t.expireAt)),
          cell('流量重置', reset ? (reset.days === 0 ? '今日' : `${reset.days} 天后`) : '永久', C.accent),
          cell('预测', forecastInfo.text, forecastInfo.color),
        ],
      },
      glass(
        [
          {
            type: 'stack',
            direction: 'row',
            alignItems: 'center',
            gap: 5,
            children: [
              icon('speedometer', tone, 12),
              T('延迟测速', 10.5, C.dim, 'medium'),
              { type: 'spacer' },
              T(latency.label || '', 9, C.dim, 'medium', { maxLines: 1 }),
              T(`${latency.successCount}/${latency.totalCount}`, 9, C.dim, 'medium'),
            ],
          },
          {
            type: 'stack',
            direction: 'row',
            alignItems: 'end',
            gap: 6,
            children: [
              T(latency.ok ? fmtMs(latency.best) : '--', 24, tone, 'bold'),
              T('最佳', 9.5, C.dim, 'medium'),
              { type: 'spacer' },
              T(latency.ok ? `平均 ${fmtMs(latency.average)}` : '-', 10, C.dim, 'medium'),
              latency.ok ? T(`最差 ${fmtMs(latency.worst)}`, 10, C.dim, 'medium') : T('', 10, C.dim),
            ],
          },
          ...nodeRows,
          { type: 'image', src: latencyGaugeSvg(latency.best, tone, 64), width: 64, height: 38 },
          { type: 'image', src: sparkSvg(state.hist, C.accent, 290, 20), width: 280, height: 18 },
        ],
        { gap: 4, padding: [9, 11, 9, 11], borderRadius: 15 }
      ),
      { type: 'spacer' },
    ],
  };
}

/* ---------- 锁屏 ---------- */

function renderLock(cfg, state, latency, family) {
  const t = state.traffic;
  const ms = latency.ok ? fmtMs(latency.best) : '--';
  const remain = t ? fmtBytes(remainKnown(t) ? t.remaining : t.used) : '--';
  const tone = latency.ok ? latencyTone(latency.best) : C.fail;

  if (family === 'accessoryInline') {
    return {
      type: 'widget',
      children: [{ type: 'text', text: `${cfg.name} ${remain} · ${ms}`, maxLines: 1, minScale: 0.6 }],
    };
  }

  if (family === 'accessoryCircular') {
    return {
      type: 'widget',
      padding: 6,
      backgroundImage: ringSvg(ringPct(t), 'white', 60, 6),
      children: [
        { type: 'spacer' },
        { type: 'text', text: pctLabel(t), font: { size: 13, weight: 'bold' }, textAlign: 'center' },
        {
          type: 'text',
          text: ms,
          font: { size: 8.5, weight: 'semibold' },
          textAlign: 'center',
          opacity: 0.75,
          maxLines: 1,
          minScale: 0.5,
        },
        { type: 'spacer' },
      ],
    };
  }

  return {
    type: 'widget',
    padding: [2, 4, 2, 4],
    gap: 2,
    children: [
      {
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 4,
        children: [icon('chart.pie.fill', C.accent, 9), T(cfg.name, 11, C.text, 'semibold', { flex: 1 }), T(remain, 11, C.text, 'bold')],
      },
      {
        type: 'stack',
        direction: 'row',
        alignItems: 'center',
        gap: 4,
        children: [
          icon('speedometer', tone, 9),
          T(ms, 10.5, tone, 'semibold'),
          { type: 'spacer' },
          T(pctLabel(t), 9.5, C.dim, 'medium'),
        ],
      },
    ],
  };
}

/* ---------------------------------------------------------------------------
 * 入口
 * ------------------------------------------------------------------------- */

export default async function (ctx) {
  const cfg = readConfig(ctx);
  const family = ctx.widgetFamily || 'systemMedium';

  if (!cfg.url) {
    return emptyWidget(cfg, '等待订阅地址', '在模块参数里填 SUB_URL，仅支持单个订阅', family);
  }

  const state = await loadSubscription(ctx, cfg);
  state.resetDay = cfg.resetDay;

  const { mode, label, targets } = buildTargets(cfg, state);
  const latency = await measureTargets(ctx, cfg, targets);
  latency.mode = mode;
  latency.label = label;

  if (family.startsWith('accessory')) return renderLock(cfg, state, latency, family);
  if (!state.traffic) {
    return emptyWidget(
      cfg,
      state.mode === 'error' ? '无法读取订阅' : '订阅未提供流量信息',
      state.error || (state.nodeCount > 0 ? `${state.nodeCount} 个节点` : ''),
      family
    );
  }
  if (family === 'systemSmall') return renderSmall(cfg, state, latency);
  if (family === 'systemLarge' || family === 'systemExtraLarge') return renderLarge(cfg, state, latency);
  return renderMedium(cfg, state, latency);
}
