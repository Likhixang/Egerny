// 订阅流量 · Egern generic script（单文件，无外部依赖）
const DAY_MS = 86400000;
const UTC8 = 8 * 3600000;
const REGION_SLOTS = { systemSmall: 2, systemMedium: 4, systemLarge: 6, systemExtraLarge: 12,
  accessoryInline: 1, accessoryRectangular: 2, accessoryCircular: 0 };

function readConfig(ctx) {
  const env = ctx.env || {};
  const str = k => String(env[k] ?? '').trim();
  const num = (k, fallback, lo, hi) => {
    const n = Number(str(k));
    return str(k) && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
  };
  const testUrl = str('LATENCY_TEST_URL') || 'https://www.google.com/generate_204';
  const gb = Number(str('TOTAL_GB'));
  return { url: str('SUB_URL'), name: str('SUB_NAME') || '订阅流量', resetDay: str('RESET_DAY'),
    planGB: Number.isFinite(gb * 2 ** 30) && gb > 0 ? gb : null, ua: str('SUBSCRIPTION_USER_AGENT'),
    testUrl: /^https?:\/\//i.test(testUrl) ? testUrl : `https://${testUrl}`,
    regionPolicies: str('REGION_POLICIES'), policyName: str('POLICY_NAME'),
    sample: Math.floor(num('LATENCY_SAMPLE_COUNT', 6, 1, 12)), refreshHours: num('REFRESH_HOURS', 2, 0.5, 24) };
}

function parseUserInfo(header) {
  const fields = {};
  for (const part of String(header || '').split(';')) {
    const m = /^\s*(upload|download|total|expire)\s*=\s*(\d+)\s*$/i.exec(part);
    if (m && Number.isFinite(+m[2])) fields[m[1].toLowerCase()] = +m[2];
  }
  const { upload, download, total = null, expire = 0 } = fields;
  if (!Number.isFinite(upload) || !Number.isFinite(download)) return null;
  const used = upload + download;
  return { used, total: total || null, remaining: total > 0 ? Math.max(0, total - used) : null,
    unlimited: total === 0, expireAt: expire > 1e12 ? expire : expire * 1000 };
}

function parseBodyInfo(body) {
  const text = String(body || '').replace(/\\u([\da-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const amount = key => {
    const match = text.match(new RegExp(`(?:${key})[：:\\s]*([0-9]+(?:\\.[0-9]+)?)\\s*(PB|TB|GB|MB|KB|B)`, 'i'));
    return match ? Number(match[1]) * 1024 ** ['B','KB','MB','GB','TB','PB'].indexOf(match[2].toUpperCase()) : null;
  };
  const remaining = amount('剩余(?:流量)?');
  const total = amount('总流量|总量|套餐流量');
  const used = amount('已用(?:流量)?') ?? (remaining !== null && total !== null ? Math.max(0,total - remaining) : null);
  if (used === null && remaining === null) return null;
  const date = text.match(/(?:有效期|到期(?:时间)?|过期(?:时间)?)[：:\s]*([12]\d{3})[-/.](\d{1,2})[-/.](\d{1,2})/);
  return { used, total, remaining: remaining ?? (total === null ? null : Math.max(0,total - used)), unlimited: false,
    expireAt: date ? Date.UTC(+date[1], +date[2]-1, +date[3]+1) - UTC8 - 1 : 0 };
}

function applyPlanTotal(cfg, traffic) {
  if (!traffic || !cfg.planGB) return traffic;
  const total = cfg.planGB * 1024 ** 3;
  const used = traffic.used ?? Math.max(0, total - traffic.remaining);
  return { ...traffic, total, used, remaining: Math.max(0, total - used), unlimited: false };
}

function fmtBytes(b) {
  if (!Number.isFinite(b)) return '—';
  const units = ['B','KB','MB','GB','TB','PB'];
  const idx = Math.max(0,Math.min(units.length-1, Math.floor(Math.log(Math.max(b,1))/Math.log(1024))));
  const n = b / 1024 ** idx;
  return `${Number(n.toFixed(n >= 100 || idx === 0 ? 0 : 1))} ${units[idx]}`;
}

function nextReset(raw, now = Date.now()) {
  const day = Number(raw);
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const d = new Date(now + UTC8), y = d.getUTCFullYear(), m = d.getUTCMonth();
  const at = month => Date.UTC(y,month,Math.min(day,new Date(Date.UTC(y,month+1,0)).getUTCDate())) - UTC8;
  const date = at(m) > now ? at(m) : at(m+1);
  return { date, days: Math.ceil((date-now)/DAY_MS) };
}
function dailyBudget(state, cfg) {
  if (!Number.isFinite(state.traffic?.remaining)) return null;
  const now = Date.now();
  const end = Math.min(nextReset(cfg.resetDay,now)?.date ?? Infinity,state.traffic.expireAt || Infinity);
  return Number.isFinite(end) && end > now ? state.traffic.remaining / Math.ceil((end-now)/DAY_MS) : null;
}
function forecastDays(state) {
  const past = state.hist.slice(0,-1).filter(Number.isFinite);
  const sum = past.reduce((a,b) => a+b,0);
  return sum > 0 && Number.isFinite(state.traffic?.remaining) ? Math.floor(state.traffic.remaining * past.length / sum) : null;
}

function cacheKey(url) {
  let hash = 5381;
  for (let i=0; i<url.length; ++i) hash = ((hash << 5) + hash) ^ url.charCodeAt(i);
  return `sub-traffic.v3.${(hash >>> 0).toString(36)}`;
}
function readJSON(ctx,key) { try { return ctx.storage?.getJSON(key) || {}; } catch { return {}; } }
function saveJSON(ctx,key,value) { try { ctx.storage?.setJSON(key,value); } catch { /* Widget also runs without storage. */ } }

// 每天按 UTC+8 第一次到最后一次观测的差值统计；无观测保留 null，缓存不推进统计。
function recordDay(records, day, traffic) {
  const source = Number.isFinite(traffic.used) ? 'used' : 'remaining';
  const value = traffic[source];
  if (!Number.isFinite(value)) return;
  const prev = records[day];
  const delta = prev && prev.source === source ? (source === 'used' ? value - prev.last : prev.last - value) : null;
  records[day] = { source, last:value, amount: delta === null ? null : (prev.amount || 0) + Math.max(0,delta) };
}

async function fetchData(ctx,cfg,wantNodes) {
  const deadline = Date.now() + 12000;
  const agents = [...new Set([cfg.ua,'Surge/5.9.0','clash.meta','v2rayN/6.45'].filter(Boolean))];
  let traffic = null, nodes = [], nodeCount = 0, error = '无法连接订阅';
  for (const ua of agents) {
    if (deadline <= Date.now()) break;
    try {
      const r = await ctx.http.get(cfg.url,{ redirect:'follow', credentials:'omit', timeout: Math.max(1,Math.min(6000,deadline - Date.now())), headers:{'User-Agent':ua} });
      if (!(r.status >= 200 && r.status < 300)) { error = `订阅返回 HTTP ${Number(r.status) || '错误'}`; continue; }
      const headers = r.headers || {};
      const key = typeof headers.get === 'function' ? null : Object.keys(headers).find(k => k.toLowerCase() === 'subscription-userinfo');
      traffic ||= parseUserInfo(key ? headers[key] : headers.get?.('subscription-userinfo'));
      if (traffic && !wantNodes) break;
      let body = ''; try { body = await r.text(); } catch { /* header may be enough */ }
      traffic ||= parseBodyInfo(body);
      const parsed = parseNodes(body);
      if (parsed.nodes.length > nodes.length) nodes = parsed.nodes;
      nodeCount = Math.max(nodeCount, parsed.nodeCount);
      error = /信任\s*IP|IP\s*未授权/.test(body) ? '请检查机场的 IP 授权' : '订阅未提供可识别的数据';
      if (traffic && (!wantNodes || nodes.length)) break;
    } catch { /* Try the next subscription format within the same time budget. */ }
  }
  return { traffic, nodes, nodeCount, error };
}

async function loadState(ctx,cfg,wantNodes) {
  const empty = { traffic:null, nodes:[], nodeCount:0, today:null, hist:Array(7).fill(null), updatedAt:0, error:'' };
  if (!cfg.url) return { ...empty, mode:'setup', error:'在模块参数填写 SUB_URL' };
  if (!/^https?:\/\//i.test(cfg.url)) return { ...empty, mode:'error', error:'订阅链接需要以 http:// 或 https:// 开头' };
  const key = cacheKey(cfg.url), cache = readJSON(ctx,key);
  const result = await fetchData(ctx,cfg,wantNodes);
  const now = Date.now(), day = Math.floor((now+UTC8)/DAY_MS);
  const raw = result.traffic || cache.traffic || null;
  const traffic = applyPlanTotal(cfg,raw);
  const days = {}, previous = cache.days || {};
  for (let i=0; i<7; i++) if (previous[day-i]) days[day-i] = previous[day-i];
  if (result.traffic) recordDay(days,day,result.traffic);
  // Only quota samples are persisted; do not persist subscription/node credentials or old timings.
  const updatedAt = result.traffic ? now : cache.updatedAt || 0;
  if (result.traffic) saveJSON(ctx,key,{traffic:result.traffic,updatedAt,days});
  return { traffic, updatedAt, nodes:result.nodes, nodeCount:result.nodeCount, today:days[day]?.amount ?? null,
    hist:Array.from({length:7},(_,i) => days[day-6+i]?.amount ?? null), error:result.traffic ? '' : result.error,
    mode:result.traffic ? 'live' : traffic ? 'stale' : result.nodeCount ? 'nodesOnly' : 'error' };
}

/* 地区测速片段。nodes / targets 可能含凭据，勿显示、记录或缓存；只有测速结果用于展示。 */
const subRegTypes = /^(?:ss|ssr|vmess|vless|trojan|snell|tuic|hysteria2?|anytls|socks5(?:-tls)?|https?)$/i;
const subRegShareTypes = /^(?:ss|ssr|vmess|vless|trojan|snell|tuic|hysteria2|hy2|anytls|socks5?|wireguard|wg|https?)$/i;

// 标准 / URL-safe base64 → UTF-8。不依赖 Buffer、atob 或宿主字符集。
function subRegDecode64(value) {
  const s = value.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || (s.includes('=') && s.length % 4)) return '';
  const data = s.replace(/=+$/, '');
  if (data.length % 4 === 1) return '';
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let bits = 0, acc = 0, encoded = '';
  for (const c of data) {
    acc = (acc << 6) | alphabet.indexOf(c);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      encoded += '%' + ((acc >> bits) & 255).toString(16).padStart(2, '0');
    }
  }
  try { return decodeURIComponent(encoded); } catch { return ''; }
}

function subRegEndpoint(host, port) {
  return /^(?:[\w.-]+|\[?[0-9a-f:]+\]?)$/i.test(host) && /^\d+$/.test(port) && +port > 0 && +port <= 65535;
}

function subRegDescriptor(value) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return false;
  const [type, host, port] = value.split(',', 3).map(s => s.trim());
  return subRegTypes.test(type) && !!host && !!port && subRegEndpoint(host, port);
}

function subRegName(value) {
  return typeof value === 'string' && !!value.trim() && !/[\x00-\x1f\x7f]|:\/\//.test(value);
}

// 保留值里的逗号；遇到无法安全表示的值则放弃该描述符，不修改密码。
function subRegField(value) {
  if (/["\\\x00-\x1f\x7f]/.test(value)) throw new Error('无法编码参数');
  return /,|^\s|\s$/.test(value) ? `"${value}"` : value;
}

function subRegShare(type, body) {
  const q = body.indexOf('?');
  const params = Object.create(null);
  if (q >= 0) for (const pair of body.slice(q + 1).split('&')) {
    const i = pair.indexOf('=');
    if (i > 0) params[decodeURIComponent(pair.slice(0, i))] = decodeURIComponent(pair.slice(i + 1));
  }
  let authority = q < 0 ? body : body.slice(0, q);
  if (type === 'ss' && !authority.includes('@')) authority = subRegDecode64(decodeURIComponent(authority));
  const at = authority.lastIndexOf('@');
  const hp = authority.slice(at + 1).match(/^(\[[0-9a-f:]+\]|[\w.-]+):(\d+)\/?$/i);
  if (!hp || !subRegEndpoint(hp[1], hp[2])) return null;
  const raw = at < 0 ? '' : authority.slice(0, at);
  const out = [type, hp[1], hp[2]];
  const add = (key, value) => out.push(`${key}=${subRegField(value)}`);
  if (type === 'ss') {
    // 老式 ss://base64(method:password@host:port) 的密码已是明文，不再做 URI 解码。
    let cred = body.slice(0, q < 0 ? body.length : q).includes('@') ? decodeURIComponent(raw) : raw;
    if (!cred.includes(':')) cred = subRegDecode64(cred);
    const i = cred.indexOf(':');
    if (i <= 0 || i === cred.length - 1) return null;
    add('encrypt-method', cred.slice(0, i)); add('password', cred.slice(i + 1));
    if (params.plugin) {
      const [plugin, ...args] = params.plugin.split(';');
      if (!/^(simple-obfs|obfs-local|obfs)$/i.test(plugin)) return null;
      for (const arg of args) {
        const opt = arg.match(/^(obfs|obfs-host)=(.+)$/);
        if (opt) add(opt[1], opt[2]);
      }
    }
  } else if (type === 'trojan' || type === 'hysteria2' || type === 'hy2') {
    if (!raw) return null;
    if (type === 'hy2') out[0] = 'hysteria2';
    add('password', decodeURIComponent(raw));
    if (params.sni || params.peer) add('sni', params.sni || params.peer);
    if (params.allowInsecure === '1' || params.insecure === '1') add('skip-cert-verify', 'true');
    if (type === 'trojan') {
      if (params.type && !/^(ws|tcp)$/i.test(params.type)) return null;
      if (/^ws$/i.test(params.type)) {
        add('ws', 'true'); add('ws-path', params.path || '/');
        if (params.host) add('ws-headers', `Host:${params.host}`);
      }
    } else if (params.obfs) {
      if (params.obfs !== 'salamander' || !params['obfs-password']) return null;
      add('salamander-password', params['obfs-password']);
    }
  } else if (/^(http|https|socks|socks5)$/.test(type)) {
    const sep = raw.indexOf(':');
    const user = decodeURIComponent(sep < 0 ? raw : raw.slice(0, sep));
    const pass = sep < 0 ? '' : decodeURIComponent(raw.slice(sep + 1));
    if (type.startsWith('socks')) {
      out[0] = 'socks5';
      if (user) add('username', user);
      if (pass) add('password', pass);
    } else {
      if (!user) return null; // 普通网址不是代理
      out.push(subRegField(user), subRegField(pass));
    }
  } else return null; // vmess / vless 等分享链接只计数，不猜描述符
  return out.join(', ');
}

// Clash：仅解析 proxies 下常见的块列表及单行 {name: ..., ...}（name 首字段）。
// 不展开 YAML 锚点、多行标量或嵌套映射。策略须已安装且与此名称完全一致；
// ctx.http 没有枚举已安装策略的接口。未安装时报失败，不重试默认路由。
function subRegClash(text) {
  const section = /^proxies:[ \t]*(?:#.*)?\r?$/m.exec(text);
  if (!section) return null;
  const nodes = [];
  let nodeCount = 0, fieldIndent = -1, foundName = false, listIndent = -1;
  for (const line of text.slice(section.index + section[0].length).split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    if (/^[^\s-]/.test(line)) break;
    const item = /^( *)-( +)(.*)$/.exec(line);
    let field;
    if (item && (listIndent < 0 || item[1].length === listIndent)) {
      listIndent = item[1].length;
      fieldIndent = listIndent + 1 + item[2].length;
      nodeCount++; foundName = false; field = item[3];
    } else if (fieldIndent >= 0 && line.search(/\S/) === fieldIndent) field = line.trimStart();
    else continue;
    if (foundName) continue;
    const flow = field.startsWith('{');
    const match = /^(?:\{\s*)?(?:name|"name"|'name'):\s*(.*)$/.exec(field);
    if (!match) continue;
    let name = match[1].trim();
    if (name.startsWith('"')) {
      const str = /^"(?:\\.|[^"\\])*"/.exec(name);
      try { name = str ? JSON.parse(str[0]) : ''; } catch { name = ''; }
    } else if (name.startsWith("'")) {
      const str = /^'((?:''|[^'])*)'/.exec(name);
      name = str ? str[1].replace(/''/g, "'") : '';
    } else {
      name = (flow ? name.split(/[,}]/)[0] : name).replace(/\s+#.*$/, '').trim();
      if (/^[>|*&!{\[]/.test(name)) name = '';
    }
    foundName = true;
    if (subRegName(name)) nodes.push({ name, policy: name });
  }
  return { nodes, nodeCount };
}

function parseNodes(text) {
  let body = typeof text === 'string' ? text.trim() : '';
  if (body && /^[\w+/=\s-]+$/.test(body)) body = subRegDecode64(body).trim();
  const clash = subRegClash(body);
  if (clash) return clash;
  const nodes = [];
  let nodeCount = 0;
  for (const line of body.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || /^[#;]/.test(s)) continue;
    const surge = /^([^=]+?)\s*=\s*([\w-]+)\s*,\s*(.*)$/.exec(s);
    if (surge && subRegTypes.test(surge[2])) {
      const descriptor = `${surge[2].toLowerCase()}, ${surge[3]}`;
      if (subRegDescriptor(descriptor) && subRegName(surge[1])) {
        nodes.push({ name: surge[1].trim(), descriptor }); nodeCount++;
      }
      continue;
    }
    const share = /^([\w]+):\/\/([^#\s]+)(?:#(.*))?$/.exec(s);
    if (!share || !subRegShareTypes.test(share[1])) continue;
    const type = share[1].toLowerCase();
    if (/^https?$/.test(type) && !/^[^/?]+@/.test(share[2])) continue;
    nodeCount++; // 包括已识别但不能转换的协议；测速集合可能小于总数
    try {
      const descriptor = subRegShare(type, share[2]);
      let label = decodeURIComponent(share[3] || '').trim();
      if (!descriptor) {
        // 不猜协议参数；VLESS 等可通过 Egern 已导入的同名策略测速。
        if (!['vmess','vless','tuic','anytls','snell','wireguard','wg'].includes(type)) continue;
        if (!label && type === 'vmess') label = JSON.parse(subRegDecode64(share[2])).ps;
        if (subRegName(label)) nodes.push({name:label, policy:label});
        continue;
      }
      nodes.push({ name: subRegName(label) ? label : `${type.toUpperCase()} ${nodeCount}`, descriptor });
    } catch { /* 畸形转义或凭据只影响本行 */ }
  }
  return { nodes, nodeCount };
}

// UI 直接显示 region：常用地区转中文，其余旗帜保留两字母代码。
// 标签只能来自这张表或两个大写字母，不能是节点名、策略名或错误文本。
const subRegLabels = {
  HK: '香港', TW: '台湾', JP: '日本', SG: '新加坡', US: '美国', KR: '韩国', GB: '英国',
  DE: '德国', FR: '法国', AU: '澳大利亚', CA: '加拿大', MO: '澳门', CN: '中国', MY: '马来西亚',
  TH: '泰国', VN: '越南', IN: '印度', ID: '印度尼西亚', NL: '荷兰',
};
const subRegAliases = [
  ['HK', '香港', 'Hong Kong|HongKong|HKG'], ['TW', '台[灣湾北中南]|臺[灣北中南]|高雄', 'Taiwan|Taipei|TPE'],
  ['JP', '日本|东京|東京|大阪', 'Japan|Tokyo|Osaka|NRT|KIX'], ['SG', '新加坡|狮城|獅城', 'Singapore|SIN'],
  ['US', '美[国國]|洛杉矶|洛杉磯|纽约|紐約|西雅图|西雅圖|旧金山|舊金山', 'USA|United States|Los Angeles|New York|Seattle|San Francisco|LAX|SFO'],
  ['KR', '韩[国國]|韓國|首尔|首爾', 'Korea|Seoul|ICN'], ['GB', '英[国國]|伦敦|倫敦', 'UK|United Kingdom|London|LHR'],
  ['DE', '德[国國]|法兰克福|法蘭克福', 'Germany|Frankfurt|FRA'], ['FR', '法[国國]|巴黎', 'France|Paris|CDG'],
  ['AU', '澳大利亚|澳大利亞|澳洲|悉尼|雪梨', 'Australia|Sydney|SYD'], ['CA', '加拿大|多伦多|多倫多', 'Canada|Toronto|Vancouver'],
  ['MO', '澳[门門]', 'Macau|Macao'], ['CN', '中[国國]|大陆|大陸|北京|上海', 'China|Beijing|Shanghai'],
  ['MY', '马来西亚|馬來西亞|吉隆坡', 'Malaysia|Kuala Lumpur'], ['TH', '泰[国國]|曼谷', 'Thailand|Bangkok'],
  ['VN', '越南|河内|河內', 'Vietnam|Hanoi'], ['IN', '印度(?!尼)|孟买|孟買', 'India|Mumbai'],
  ['ID', '印尼|印度尼西[亚亞]|雅加达|雅加達', 'Indonesia|Jakarta'], ['NL', '荷兰|荷蘭|阿姆斯特丹', 'Netherlands|Amsterdam'],
].map(([code, chinese, english]) => [code, new RegExp(`${chinese}|(?:^|[^a-z])(?:${code}|${english})(?![a-z])`, 'i')]);

function subRegIdentify(name) {
  if (!subRegName(name)) return null;
  const flag = name.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u);
  if (flag) return [...flag[0]].map(c => String.fromCharCode(65 + c.codePointAt(0) - 0x1F1E6)).join('');
  return subRegAliases.find(([, re]) => re.test(name))?.[0] || null;
}

function subRegRoute(target) {
  if (!target || (target.policy != null && target.descriptor != null)) return null;
  if (subRegName(target.policy)) return { policy: target.policy };
  if (subRegDescriptor(target.descriptor)) return { descriptor: target.descriptor };
  return null;
}

function buildRegionalTargets(cfg, nodes) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return [];
  // 显式映射是完整覆盖，配置有误时不猜测路由，空对象明确禁用测速。
  if (cfg.regionPolicies != null && cfg.regionPolicies !== '') {
    if (typeof cfg.regionPolicies !== 'string') return [];
    let map;
    try { map = JSON.parse(cfg.regionPolicies); } catch { return []; }
    if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
    const targets = [], seen = new Set();
    for (const [key, policy] of Object.entries(map)) {
      const region = subRegIdentify(key) || (/^[A-Z]{2}$/i.test(key) ? key.toUpperCase() : null);
      if (!region || !subRegName(policy) || seen.has(region)) return [];
      targets.push({ region: subRegLabels[region] || region, policy }); seen.add(region);
    }
    return targets;
  }
  if (cfg.policyName != null && typeof cfg.policyName !== 'string') return [];
  const legacy = subRegIdentify(cfg.policyName);
  if (legacy) return [{ region: subRegLabels[legacy] || legacy, policy: cfg.policyName }];
  const targets = [], seen = new Set();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const region = subRegIdentify(node?.name), route = subRegRoute(node);
    if (region && route && !seen.has(region)) {
      targets.push({ region: subRegLabels[region] || region, ...route }); seen.add(region);
    }
  }
  return targets;
}

async function measureRegions(ctx, cfg, targets) {
  if (!Array.isArray(targets) || !ctx?.http || typeof ctx.http.get !== 'function') return [];
  let url;
  try { url = new URL(cfg.testUrl); } catch { return []; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return [];
  const probes = [];
  for (const target of targets) {
    const route = subRegRoute(target), region = target?.region;
    if (!route || typeof region !== 'string' || (!/^[A-Z]{2}$/.test(region) && !Object.values(subRegLabels).includes(region))) continue;
    const options = {
      timeout: 5000, credentials: 'omit', redirect: 'manual', headers: { 'Cache-Control': 'no-cache, no-store' },
      // Egern 内联描述符是一整条 Surge 节点定义，不是等号右侧的参数。
      ...(route.policy != null ? { policy: route.policy } : { policyDescriptor: `Widget-${region} = ${route.descriptor}` }),
    };
    probes.push((async () => {
      const started = Date.now();
      try {
        const response = await ctx.http.get(url.href, options);
        if (response?.status >= 200 && response.status < 300) return { region, ms: Math.max(0, Date.now() - started), status: 'ok' };
        const code = Number(response?.status);
        if (Number.isInteger(code) && code >= 100 && code <= 599) return { region, ms:null, status:'failed', reason:`HTTP ${code}` };
      } catch (err) {
        // 只展示固定类别，不展示可能包含订阅凭据的原始异常。
        const message = [err?.name, err?.code, err?.message, err?.error, err].filter(s => typeof s === 'string').join(' ');
        if (/timeout|timed\s*out|超时|逾時/i.test(message)) return { region, ms:null, status:'timeout' };
        const reason = /policy|descriptor|策略|描述符/i.test(message) ? (route.policy ? '策略错误' : '节点参数错误')
          : /tls|certificate|ssl|证书/i.test(message) ? 'TLS 错误'
          : /dns|enotfound|解析失败/i.test(message) ? 'DNS 错误' : '连接失败';
        return { region, ms:null, status:'failed', reason };
      }
      return { region, ms: null, status: 'failed' };
    })());
  }
  return Promise.all(probes);
}


/* 展示层：只消费快照，不请求、不排序、不写缓存。 */
function renderWidget(cfg, state, regions, family) {
  const small = family === 'systemSmall';
  const xl = family === 'systemExtraLarge';
  const large = family === 'systemLarge';
  const lock = ['accessoryInline', 'accessoryRectangular', 'accessoryCircular'].includes(family);
  const stale = state.mode === 'stale';
  const setup = state.mode === 'setup';
  const blocked = setup || state.mode === 'error';
  const t = state.traffic;
  const known = n => Number.isFinite(n) && n >= 0;
  const name = cfg.name || '订阅流量';
  const cap = REGION_SLOTS[family] ?? REGION_SLOTS.systemMedium;
  const refreshAfter = new Date(Date.now() + cfg.refreshHours * 3600000).toISOString();

  const color = (light, dark) => ({ light, dark });
  const paper = color('#F6F7F2', '#151B19');
  const inset = color('#E5EEE7', '#20322C');
  const ink = color('#192E28', '#E8F4ED');
  const quiet = color('#50645B', '#B4C4BC');
  const accent = color('#176952', '#85DABA');
  const amber = color('#84520F', '#F2C681');
  const rust = color('#994835', '#F5B19E');
  const text = (value, size, weight = 'regular', tone = ink, options = {}) => ({
    type: 'text', text: String(value), font: { size, weight }, maxLines: 1, minScale: 0.8,
    ...(lock ? {} : { textColor: tone }), ...options,
  });
  const row = (children, gap = 4, options = {}) => ({ type: 'stack', direction: 'row', alignItems: 'center', gap, children, ...options });
  const col = (children, gap = 3, options = {}) => ({ type: 'stack', direction: 'column', alignItems: 'start', gap, children, ...options });
  const space = () => ({ type: 'spacer' });
  const panel = { backgroundColor: inset, borderRadius: 12 };
  const root = (children, padding, gap = 0) => ({ type: 'widget', refreshAfter, padding, gap, children, ...(lock ? {} : { backgroundColor: paper }) });
  const mark = (tone, w = 4, h = 4) => ({ type: 'stack', width: w, height: h, borderRadius: Math.min(w,h)/2, backgroundColor: tone, children: [] });
  const caption = value => text(value, 10, 'medium', quiet);
  const field = (label, value, size = 14) => col([caption(label), text(value, size, 'semibold')], 1, { flex: 1 });
  const stamp = (ms, withTime) => {
    if (!ms) return '';
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return withTime ? `${d.getMonth()+1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}` : `${d.getFullYear()}/${d.getMonth()+1}/${d.getDate()}`;
  };
  const header = () => {
    const status = stale ? '缓存' : setup ? '待配置' : blocked ? '读取失败' : !t ? '仅节点' : '已更新';
    const time = !small && !blocked ? stamp(state.updatedAt, true) : '';
    return row([mark(accent, 3, 12), text(name, small ? 11 : 13, 'semibold', ink, { flex: 1 }),
      text([status, time].filter(Boolean).join(' · '), 10, 'medium', stale || blocked ? amber : quiet)]);
  };

  const unlimited = !!t && t.unlimited === true;
  const hasLeft = !!t && known(t.remaining);
  const useUsed = !unlimited && !hasLeft && !!t && known(t.used);
  const label = unlimited ? '套餐' : hasLeft ? '剩余' : useUsed ? '已用' : '额度';
  const value = unlimited ? '不限量' : hasLeft ? fmtBytes(t.remaining) : useUsed ? fmtBytes(t.used) : '未知';
  const pct = !unlimited && hasLeft && known(t.total) && t.total > 0 ? Math.round(100 * Math.min(1, t.remaining / t.total)) : null;
  const quotaLine = `${label} ${value}`;
  const prefix = stale ? '缓存 · ' : '';
  const issue = setup ? '尚未添加订阅' : '无法读取订阅';
  const detail = setup ? '在模块参数中填写 SUB_URL' : state.error || '请检查网络和订阅地址';
  const action = setup ? '保存参数后刷新小组件。' : '确认订阅链接有效后，再刷新小组件。';

  // 圆形的输入只有额度，即使收到地区结果也不读取。
  if (family === 'accessoryCircular') {
    const title = blocked ? '订阅' : `${stale ? '缓存' : ''}${label}`;
    const reading = blocked ? (setup ? '待配置' : '失败') : pct !== null ? `${pct}%` : value;
    return root([space(), row([space(), col([text(title, 9, 'medium'), text(reading, 13, 'bold')], 0, { alignItems: 'center' }), space()], 0), space()], [3, 4, 3, 4]);
  }

  // 顺序来自调用方；每个耗时必须带地区，失败和超时不伪装成 0 ms。
  const samples = (regions || []).filter(r => r && typeof r.region === 'string' && r.region.trim());
  const result = r => r.status === 'timeout' ? '超时' : r.status === 'failed' ? (r.reason || '无响应') : known(r.ms) ? `${Math.round(r.ms)} ms` : '未测';
  const probeLine = r => `${r.region} ${result(r)}`;
  if (family === 'accessoryInline') {
    const line = blocked ? (setup ? '请填写 SUB_URL' : issue) : [t ? quotaLine : '', samples[0] ? probeLine(samples[0]) : !t ? '暂无地区结果' : ''].filter(Boolean).join(' · ');
    return root([text(prefix + line, 12, 'semibold')], 0);
  }
  if (family === 'accessoryRectangular') {
    const title = blocked ? issue : quotaLine;
    const lines = samples.slice(0, cap).map(r => text(probeLine(r), 11, 'medium'));
    return root([text(prefix + title, 13, 'bold'), ...(blocked || !lines.length ? [text(blocked ? detail : '暂无地区结果', 11)] : lines)], [1, 3, 1, 3], 1);
  }

  if (blocked) {
    const headline = col([text(issue, small ? 16 : xl ? 27 : 21, 'bold'), text(detail, small ? 11 : 13, 'regular', quiet, { maxLines: 2 })], 5);
    if (small) return root([header(), space(), headline, space()], 11, 2);
    const guide = col([caption(setup ? '配置订阅' : '重新连接'), text(action, 13, 'medium', ink, { maxLines: 2 })], 5, { ...panel, padding: 12 });
    if (xl) return root([header(), space(), row([{ ...headline, flex: 1 }, { ...guide, flex: 1 }], 24), space()], 22);
    if (large) return root([header(), space(), headline, guide, space()], 16, 12);
    return root([header(), space(), row([mark(setup ? accent : rust, 3, 34), { ...headline, flex: 1 }], 10), space()], [10, 14, 10, 14], 3);
  }

  const probeRow = (r, size) => {
    const tone = r.status === 'timeout' ? amber : r.status === 'failed' ? rust : known(r.ms) ? accent : quiet;
    return row([mark(tone), text(r.region, size, 'medium', ink, { flex: 1 }), text(result(r), size, 'semibold', tone)], 5);
  };
  // 仅按宽度分栏，列内从上往下读；没有固定宽度的图或表。
  const atlas = (columns, size, gap) => {
    const shown = samples.slice(0, cap);
    if (!shown.length) return caption('暂无地区延迟结果');
    if (columns === 1) return col(shown.map(r => probeRow(r, size)), gap);
    const count = Math.min(columns, shown.length);
    let offset = 0;
    const groups = Array.from({ length: count }, (_, i) => {
      const length = Math.floor(shown.length / count) + (i < shown.length % count ? 1 : 0);
      const group = shown.slice(offset, offset + length);
      offset += length;
      return col(group.map(r => probeRow(r, size)), gap, { flex: 1 });
    });
    return row(groups, xl ? 22 : 14, { alignItems: 'start' });
  };
  const section = () => row([text('地区延迟', 11, 'semibold'), space(), caption(state.regionCount > samples.length ? `显示 ${samples.length}/${state.regionCount} 个地区` : `${samples.length} 个地区`)]);
  const hero = size => row([text(t ? value : '地区延迟', size, 'bold'), t ? caption(label) : space()], 5);
  const used = t ? fmtBytes(t.used) : '—';
  const total = unlimited ? '不限量' : t ? fmtBytes(t.total) : '—';
  const ledger = useUsed ? `总量 ${total} · 剩余未知` : `已用 ${used} · 总量 ${total}`;
  const nodeNote = known(state.nodeCount) ? `${state.nodeCount} 个节点 · 额度未知` : '订阅未提供额度';
  const today = fmtBytes(state.today);

  if (small) return root([header(), hero(20), caption(t ? `今日 ${today}` : nodeNote), space(), atlas(1, 11, 2)], [9, 10, 9, 10], 2);

  if (!large && !xl) {
    // 高度由较高的一栏决定，而不是两栏之和。
    const quota = col([hero(21), caption(t ? ledger : nodeNote), ...(t ? [caption(`今日 ${today}`)] : [])], 3, { flex: 1 });
    const table = col([text('地区延迟', 10, 'semibold', quiet), atlas(1, 11, 2)], 2, { flex: 1, ...panel, padding: [5, 8, 5, 8] });
    return root([header(), space(), row([quota, table], 8), space()], [8, 12, 8, 12], 1);
  }

  // 7 个按日位置，末端是快照当天。缺测用点，真实零用量用短横。
  const history = () => {
    const values = (Array.isArray(state.hist) ? state.hist : []).slice(-7);
    while (values.length < 7) values.unshift(null);
    const peak = Math.max(1, ...values.filter(known));
    const bars = row(values.map((v, i) => mark(!known(v) ? quiet : i === 6 ? accent : quiet,
      !known(v) ? 2 : 7, !known(v) ? 2 : v === 0 ? 1 : Math.max(3, Math.round(18*v/peak)))), 4, { alignItems: 'end' });
    return row([caption('近七日用量'), bars, space(), caption(`今日 ${today}`)], 7);
  };
  const period = () => {
    const reset = nextReset(cfg.resetDay);
    const expiry = stamp(t.expireAt, false);
    return [`重置 ${reset ? reset.days === 0 ? '今日' : `${reset.days} 天后` : '未设置'}`, `到期 ${expiry || '未知'}`].join(' · ');
  };
  const metrics = () => {
    const f = forecastDays(state);
    return row([field('日均可用', fmtBytes(dailyBudget(state, cfg))), field('预计可用', known(f) ? `约 ${Math.floor(f)} 天` : '—')], 10);
  };
  const overview = size => col([hero(size), caption(t ? ledger : nodeNote), ...(t && pct !== null ? [text(`剩余占比 ${pct}%`, 11, 'semibold', accent)] : [])], 2);
  const consumption = () => col([metrics(), history(), caption(period())], xl ? 9 : 5, { ...panel, padding: xl ? 14 : [8, 10, 8, 10] });
  const regionBlock = col([section(), atlas(xl ? 3 : 2, xl ? 14 : 12, xl ? 8 : 4)], xl ? 10 : 5);
  if (xl) {
    const top = row([{ ...overview(32), flex: 1 }, ...(t ? [{ ...consumption(), flex: 2 }] : [])], 20);
    return root([header(), top, space(), regionBlock, space()], 16, 6);
  }
  return root([header(), overview(24), ...(t ? [consumption()] : []), space(), regionBlock, space()], 13, 5);
}

export default async function (ctx) {
  const cfg = readConfig(ctx);
  const family = Object.hasOwn(REGION_SLOTS,ctx.widgetFamily) ? ctx.widgetFamily : 'systemMedium';
  const slots = REGION_SLOTS[family];
  const explicit = buildRegionalTargets(cfg,[]);
  const state = await loadState(ctx,cfg,slots > 0 && !cfg.regionPolicies && !explicit.length);
  const targets = slots && state.mode !== 'setup' && state.mode !== 'error' ? buildRegionalTargets(cfg,state.nodes) : [];
  state.regionCount = targets.length;
  const rows = await measureRegions(ctx,cfg,targets.slice(0,Math.min(slots,cfg.sample)));
  return renderWidget(cfg,state,rows,family);
}
