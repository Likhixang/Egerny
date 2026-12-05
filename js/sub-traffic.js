// 订阅流量 · Egern generic script（单文件，无外部依赖）
const DAY_MS = 86400000;
const UTC8 = 8 * 3600000;
function readConfig(ctx) {
  const env = ctx.env || {};
  const str = k => String(env[k] ?? '').trim();
  const num = (k, fallback, lo, hi) => {
    const n = Number(str(k));
    return str(k) && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
  };
  const gb = Number(str('TOTAL_GB'));
  return { url: str('SUB_URL'), name: str('SUB_NAME') || '订阅流量', resetDay: str('RESET_DAY'),
    planGB: Number.isFinite(gb * 2 ** 30) && gb > 0 ? gb : null, ua: str('SUBSCRIPTION_USER_AGENT'),
    refreshHours: num('REFRESH_HOURS', 2, 0.5, 24) };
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
  return { upload, download, used, total: total || null, remaining: total > 0 ? Math.max(0, total - used) : null,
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

function decode64(value) {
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

const regionLabels = {
  HK: '香港', TW: '台湾', JP: '日本', SG: '新加坡', US: '美国', KR: '韩国', GB: '英国',
  DE: '德国', FR: '法国', AU: '澳大利亚', CA: '加拿大', MO: '澳门', CN: '中国', MY: '马来西亚',
  TH: '泰国', VN: '越南', IN: '印度', ID: '印度尼西亚', NL: '荷兰',
};
const regionAliases = [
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

function identifyRegion(name) {
  if (!name) return null;
  const flag = name.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u);
  if (flag) return [...flag[0]].map(c => String.fromCharCode(65 + c.codePointAt(0) - 0x1F1E6)).join('');
  return regionAliases.find(([, re]) => re.test(name))?.[0] || null;
}

// 只取节点列表里的显示名称；不解析地址/凭据，也不把名称写入缓存。
function nodeInventory(raw) {
  let body = String(raw || '').trim();
  if (!body || body.length > 4*1024*1024) return null;
  if (/^[\w+/=\s-]+$/.test(body)) body = decode64(body).trim();
  const counts = new Map(); let total = 0;
  const add = name => {
    if (/(?:剩[余餘]流量|套餐到期|到期时间|过期时间|官网地址|流量重置|剩余天数)/i.test(name)) return;
    const code = identifyRegion(name);
    const label = regionLabels[code] || code || '未识别';
    counts.set(label,(counts.get(label)||0)+1); total++;
  };
  const scalar = s => {
    s = s.trim();
    if (s.startsWith('"')) { try { return JSON.parse(s.match(/^"(?:\\.|[^"\\])*"/)[0]); } catch { return ''; } }
    if (s.startsWith("'")) return (s.match(/^'((?:''|[^'])*)'/)?.[1] || '').replace(/''/g,"'");
    return s.replace(/\s+#.*$/,'').trim();
  };
  const yaml = /^proxies:[ \t]*(?:#.*)?\r?$/m.exec(body);
  if (yaml) {
    const lines = body.slice(yaml.index+yaml[0].length).split(/\r?\n/);
    let indent=null, entry=null, fieldIndent=null;
    for (const line of lines) {
      if (/^\s*(?:#|$)/.test(line)) continue;
      if (/^[^\s-]/.test(line)) break;
      const item=/^( *)- +(.*)$/.exec(line);
      if (item && (indent===null || item[1].length===indent)) {
        if (entry!==null) add(entry);
        indent=item[1].length; fieldIndent=null; entry='';
        const v=item[2];
        if (v.startsWith('{')) {
          const m=v.match(/(?:^\{\s*|,\s*)['"]?name['"]?\s*:\s*("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^,}]+)/);
          if (m) entry=scalar(m[1]);
        } else if (/^name:\s*/.test(v)) entry=scalar(v.slice(5));
        else if (!/^\w+:\s*$/.test(v)) fieldIndent=indent+2;
      } else if (entry!==null) {
        const depth=line.search(/\S/); if (fieldIndent===null) fieldIndent=depth;
        if (depth===fieldIndent && /^name:\s*/.test(line.trimStart())) entry=scalar(line.trimStart().slice(5));
      }
    }
    if (entry!==null) add(entry);
  } else {
    const sectioned=/^\[Proxy\]\s*$/im.test(body); let active=!sectioned;
    for (const line of body.split(/\r?\n/)) {
      const s=line.trim(); if (/^\[.+\]$/.test(s)) { active=/^\[Proxy\]$/i.test(s); continue; }
      if (!active || /^[#;]/.test(s)) continue;
      const surge=/^([^=]+?)\s*=\s*(?:ss|ssr|vmess|vless|trojan|snell|tuic|hysteria2?|anytls|socks5(?:-tls)?|https?|wireguard)\s*,/i.exec(s);
      if (surge) {add(surge[1].trim());continue;}
      const uri=/^(ss|ssr|vmess|vless|trojan|hysteria2?|hy2|tuic|anytls|socks5?|wireguard|wg|snell|https?):\/\/([^#\s]+)(?:#(.*))?$/i.exec(s);
      if (!uri || (/^https?$/i.test(uri[1]) && !/^[^/?]+@/.test(uri[2]))) continue;
      let name='';
      try { if (uri[3]) name=decodeURIComponent(uri[3]);
        else if (/^vmess$/i.test(uri[1])) name=JSON.parse(decode64(uri[2])).ps || '';
        else if (/^ssr$/i.test(uri[1])) name=decode64(decode64(uri[2]).match(/[?&]remarks=([^&]+)/)?.[1] || '');
      } catch { /* 名称无法解码的条目仍计入未识别。 */ }
      add(typeof name === 'string' ? name : '');
    }
  }
  return total ? {total, rows:Array.from(counts,([region,count])=>({region,count})).sort((a,b)=>b.count-a.count)} : null;
}

async function fetchData(ctx,cfg) {
  const deadline = Date.now() + 12000;
  const agents = cfg.ua ? [cfg.ua] : ['Surge/5.9.0','clash.meta','v2rayN/6.45'];
  let error = '无法连接订阅', missing = false, inventory = null;
  for (const ua of agents) {
    if (deadline <= Date.now()) break;
    try {
      const r = await ctx.http.get(cfg.url,{redirect:'follow', credentials:'omit', timeout:Math.max(1,Math.min(6000,deadline-Date.now())), headers:{'User-Agent':ua}});
      if (!(r.status >= 200 && r.status < 300)) {
        error = `订阅返回 HTTP ${Number(r.status) || '错误'}`;
        if ([401,403,404,410].includes(r.status)) break;
        continue;
      }
      const h = r.headers || {};
      const raw = typeof h.get === 'function' ? h.get('subscription-userinfo') : h[Object.keys(h).find(k => k.toLowerCase() === 'subscription-userinfo')];
      const traffic = parseUserInfo(raw);
      let body = ''; try { body = await r.text(); } catch { /* 流量头独立于正文。 */ }
      const current = nodeInventory(body);
      inventory = current || inventory; // UA 协商是同一订阅，不叠加节点数。
      const usage = traffic || parseBodyInfo(body);
      if (usage) return {traffic:usage, inventory};
      missing = true;
    } catch { /* 限时尝试同一订阅的其他客户端格式。 */ }
  }
  return {traffic:null, inventory, missing, error:missing ? '订阅未提供用量' : error};
}

async function loadState(ctx,cfg) {
  const empty = { traffic:null, today:null, hist:Array(7).fill(null), updatedAt:0, error:'' };
  if (!cfg.url) return { ...empty, mode:'setup', error:'在模块参数填写 SUB_URL' };
  if (!/^https?:\/\//i.test(cfg.url)) return { ...empty, mode:'error', error:'订阅链接需要以 http:// 或 https:// 开头' };
  const key = cacheKey(cfg.url), cache = readJSON(ctx,key);
  const result = await fetchData(ctx,cfg);
  const now = Date.now(), day = Math.floor((now+UTC8)/DAY_MS);
  const raw = result.traffic || cache.traffic || null;
  const traffic = applyPlanTotal(cfg,raw);
  const days = {}, previous = cache.days || {};
  for (let i=0; i<7; i++) if (previous[day-i]) days[day-i] = previous[day-i];
  if (result.traffic) recordDay(days,day,result.traffic);
  // 只缓存用量和聚合计数，不缓存节点名、地址、凭据或订阅正文。
  const updatedAt = result.traffic ? now : cache.updatedAt || 0;
  const refreshed = !!result.traffic || result.missing;
  const inventory = refreshed ? result.inventory : cache.inventory || null;
  if (refreshed) saveJSON(ctx,key,{traffic:raw,updatedAt,days,inventory});
  return { traffic, updatedAt, inventory, inventoryStale:!refreshed && !!inventory, today:days[day]?.amount ?? null,
    hist:Array.from({length:7},(_,i) => days[day-6+i]?.amount ?? null), error:result.traffic ? '' : result.error,
    mode:result.traffic ? 'live' : traffic ? 'stale' : result.missing ? 'missing' : 'error' };
}


const GRAD_HUE = 275; // 订阅流量 · 紫
function gradHsl(h, s, l) {
  const hue = ((h % 360) + 360) % 360;
  const amp = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const channel = n => {
    const k = (n + hue / 30) % 12;
    const c = l / 100 - amp * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, '0');
  };
  return '#' + channel(0) + channel(8) + channel(4);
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
function renderWidget(cfg, state, family) {
  const small = family === 'systemSmall';
  const xl = family === 'systemExtraLarge';
  const large = family === 'systemLarge';
  const lock = ['accessoryInline', 'accessoryRectangular', 'accessoryCircular'].includes(family);
  const stale = state.mode === 'stale';
  const setup = state.mode === 'setup';
  const missing = state.mode === 'missing';
  const blocked = !state.traffic;
  const t = state.traffic;
  const known = n => Number.isFinite(n) && n >= 0;
  const name = cfg.name || '订阅流量';
  const refreshAfter = new Date(Date.now() + cfg.refreshHours * 3600000).toISOString();

  const color = (light, dark) => ({ light, dark });
  const paper = color('#F6F7F2', '#151B19'); // legacy; root now uses gradient
  const inset = color('rgba(255,255,255,0.65)', 'rgba(255,255,255,0.08)');
  const ink = color('#151515', '#FFFFFF');
  const quiet = color('#6E6E73', '#98989D');
  const accent = color('#0F7A3C', '#52D085');
  const amber = color('#925000', '#FFBC56');
  const rust = color('#B81E1A', '#FF7066');
  const text = (value, size, weight = 'regular', tone = ink, options = {}) => ({
    type: 'text', text: String(value), font: { size, weight }, maxLines: 1, minScale: 0.8,
    ...(lock ? {} : { textColor: tone }), ...options,
  });
  const row = (children, gap = 4, options = {}) => ({ type: 'stack', direction: 'row', alignItems: 'center', gap, children, ...options });
  const col = (children, gap = 3, options = {}) => ({ type: 'stack', direction: 'column', alignItems: 'start', gap, children, ...options });
  const space = () => ({ type: 'spacer' });
  const cardBorder = color('rgba(0,0,0,0.07)', 'rgba(255,255,255,0.10)');
  const panel = { backgroundColor: inset, borderRadius: 12, borderWidth: 0.5, borderColor: cardBorder };
  const root = (children, padding, gap = 0) => ({ type: 'widget', refreshAfter, padding, gap, children, ...(lock ? {} : { backgroundGradient: softGradient() }) });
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
    const status = stale ? '缓存' : setup ? '待配置' : missing ? '无用量' : blocked ? '读取失败' : '已更新';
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
  const issue = setup ? '尚未添加订阅' : missing ? '订阅未提供用量' : '无法读取订阅';
  const detail = setup ? '在模块参数中填写 SUB_URL' : missing ? '订阅已读取，但没有流量信息。' : state.error || '请检查网络和订阅地址';
  const action = setup ? '保存参数后刷新小组件。' : missing ? '请使用服务商提供用量信息的订阅链接。' : '确认订阅链接有效后，再刷新小组件。';

  if (family === 'accessoryCircular') {
    const title = blocked ? '订阅' : `${stale ? '缓存' : ''}${label}`;
    const reading = blocked ? (setup ? '待配置' : missing ? '无用量' : '失败') : pct !== null ? `${pct}%` : value;
    return root([space(), row([space(), col([text(title, 9, 'medium'), text(reading, 13, 'bold')], 0, { alignItems: 'center' }), space()], 0), space()], [3, 4, 3, 4]);
  }

  const used = fmtBytes(t?.used), total = unlimited ? '不限量' : fmtBytes(t?.total);
  const inv = state.inventory;
  const inventoryTitle = inv ? `${state.inventoryStale ? '缓存 · ' : ''}${inv.total} 个节点` : '';
  // 保留排名最高的地区，空间不足时合并尾部；各格之和始终等于总数。
  function cells(limit) {
    if (!inv) return [];
    if (inv.rows.length <= limit) return inv.rows;
    const rest = inv.rows.slice(limit-1);
    return [...inv.rows.slice(0,limit-1),{region:'其余',count:rest.reduce((n,r)=>n+r.count,0)}];
  }
  const inventoryGrid = (limit,columns,compact=false) => {
    const entries=cells(limit), lines=[];
    for (let i=0;i<entries.length;i+=columns) {
      const slots=entries.slice(i,i+columns).map(({region,count})=>row([
        text(region,compact ? 10 : 12,'medium',ink,{flex:1}),text(count,compact ? 11 : 14,'bold',accent)
      ],3,{flex:1}));
      while(slots.length<columns) slots.push({type:'spacer',flex:1});
      lines.push(row(slots,compact ? 8 : 15));
    }
    return col([row([text('节点分布',compact ? 10 : 12,'semibold',ink,{flex:1}),caption(inventoryTitle)]),...lines],compact ? 4 : 6,
      {...panel,padding:compact ? 7 : 10});
  };
  // 地区占比始终相对于订阅总节点数，而不是当前可见行。
  function regionLedger(limit) {
    const data=cells(limit), lines=[];
    for(let i=0;i<data.length;i+=2) {
      const pair=data.slice(i,i+2).map(r=> text(`${r.region} ${r.count}  ·  ${Math.round(100*r.count/inv.total)}%`,12,'medium',ink,{flex:1}));
      if(pair.length===1) pair.push({type:'spacer',flex:1});
      lines.push(row(pair,10));
    }
    return col([text(`地区分布  ·  ${inventoryTitle}`,12,'semibold',accent),...lines],4,{...panel,padding:8});
  }
  const summary = useUsed ? '总量未提供' : `已用 ${used} · 总量 ${total}`;
  if (family === 'accessoryInline') return root([text(prefix + (blocked ? issue : quotaLine), 12, 'semibold')], 0);
  if (family === 'accessoryRectangular') return root([text(prefix + (blocked ? issue : quotaLine), 14, 'bold'), text(inv ? `${inventoryTitle} · ${inv.rows[0].region} ${inv.rows[0].count}` : blocked ? detail : summary, 11)], 2, 2);

  // 中号不嵌套文字列；每一行只交给一个原生 text，让长标签不能压到相邻数字。
  if ((family === 'systemMedium' || (!small && !large && !xl && !lock))) {
    const chars = Array.from(name.replace(/\s+/g,' '));
    const shortName = chars.length > 10 ? chars.slice(0,9).join('')+'…' : chars.join('');
    const title = [shortName, stale || state.inventoryStale ? '缓存' : '', inv ? `${inv.total} 个节点` : ''].filter(Boolean).join('  ·  ');
    const lines = [text(title,12,'semibold',quiet), text(blocked ? issue : quotaLine,blocked ? 17 : 22,'bold')];
    if (!blocked) lines.push(text([summary,known(state.today) ? `今日 ${fmtBytes(state.today)}` : ''].filter(Boolean).join('  ·  '),11));
    if (inv) {
      const compact=cells(4).map(r=>`${r.region} ${r.count}`);
      for (let i=0;i<compact.length;i+=2) lines.push(text(compact.slice(i,i+2).join('     ·     '),12,'medium',accent));
    } else if (blocked) lines.push(text(detail,12,'medium',quiet));
    else if (state.updatedAt) lines.push(caption(`更新 ${stamp(state.updatedAt,true)}`));
    return root(lines,10,3);
  }

  if (blocked) {
    const headline = col([text(issue, small ? 16 : xl ? 27 : 21, 'bold'), text(detail, small ? 11 : 13, 'regular', quiet, { maxLines: 2 })], 5);
    if (large && inv) return root([header(),headline,regionLedger(16)],12,6);
    if (inv) return root([header(), text(issue,small ? 12 : 15,'medium',quiet), inventoryGrid(small ? 2 : large ? 8 : xl ? 16 : 4,small ? 1 : xl ? 4 : 2,small || (!large && !xl))],small ? 9 : 12,4);
    if (small) return root([header(), space(), headline, space()], 11, 2);
    const guide = col([caption(setup ? '配置订阅' : '重新连接'), text(action, 13, 'medium', ink, { maxLines: 2 })], 5, { ...panel, padding: 12 });
    if (xl) return root([header(), space(), row([{ ...headline, flex: 1 }, { ...guide, flex: 1 }], 24), space()], 22);
    if (large) return root([header(), space(), headline, guide, space()], 16, 12);
    return root([header(), space(), row([mark(setup ? accent : rust, 3, 34), { ...headline, flex: 1 }], 10), space()], [10, 14, 10, 14], 3);
  }

  const today = fmtBytes(state.today);
  const hero = size => col([caption(label + (unlimited ? '' : '流量')), text(value, size, 'bold')], 1);
  const meter = () => {
    if (pct === null) return [];
    const segments = [[pct,accent],[100-pct,inset]].filter(([n]) => n > 0);
    return [row(segments.map(([flex,tone]) => ({type:'stack',flex,height:4,borderRadius:2,backgroundColor:tone,children:[]})),0)];
  };
  if (small) return root([header(),hero(23),...meter(),caption(summary),space(),
    ...(inv ? [caption(inventoryTitle),text(cells(2).map(r=>`${r.region} ${r.count}`).join(' · '),11,'semibold',accent)] : [])], 10, 2);


  // 7 个按日位置，末端是快照当天。缺测用点，真实零用量用短横。
  const history = () => {
    const values = (Array.isArray(state.hist) ? state.hist : []).slice(-7);
    while (values.length < 7) values.unshift(null);
    const peak = Math.max(1, ...values.filter(known));
    const bars = row(values.map((v, i) => mark(!known(v) ? quiet : i === 6 ? accent : quiet,
      !known(v) ? 2 : 7, !known(v) ? 2 : v === 0 ? 1 : Math.max(3, Math.round(18*v/peak)))), 4, { alignItems: 'end' });
    return row([caption('近七日用量'), bars, space(), caption(`今日观测 ${today}`)], 7);
  };
  const period = () => {
    const reset = nextReset(cfg.resetDay);
    const expiry = stamp(t.expireAt, false);
    return [`重置 ${reset ? reset.days === 0 ? '今日' : `${reset.days} 天后` : '未设置'}`, `到期 ${expiry || '未知'}`].join(' · ');
  };
  const overview = col([hero(xl ? 34 : 28),...meter(),caption(pct !== null ? `剩余 ${pct}% · 总量 ${total}` : summary)],5);
  const details = col([row([field('已用',used),field('总量',total)],12),
    ...(known(t.upload) && known(t.download) ? [row([field('上传',fmtBytes(t.upload)),field('下载',fmtBytes(t.download))],12)] : [])],8,{...panel,padding:12});
  if (xl && inv) return root([header(),row([
    col([overview,details,history(),caption(period())],10,{flex:1}),
    {...inventoryGrid(20,3),flex:1.45}],18,{alignItems:'start'})],16,12);
  if (large) {
    const values = state.hist;
    const peak = Math.max(1,...values.filter(known));
    const samples = values.filter(known);
    const day = Math.floor((Date.now()+UTC8)/DAY_MS);
    const week = col([text('近七日观测用量',12,'semibold',accent),row(values.map((v,i)=>{
      const d = new Date((day-6+i)*DAY_MS);
      return col([mark(known(v) ? accent : quiet,known(v) ? 12 : 3,known(v) ? Math.max(2,Math.round(18*v/peak)) : 2),
        text(fmtBytes(v),10,'medium'),caption(i===6 ? '今日' : `${d.getUTCMonth()+1}/${d.getUTCDate()}`)],1,{flex:1,alignItems:'center'});
    }),2,{alignItems:'end'})],3);
    const split = [known(t.upload) ? `上传 ${fmtBytes(t.upload)}` : '',known(t.download) ? `下载 ${fmtBytes(t.download)}` : ''].filter(Boolean).join('  ·  ');
    const quota = col([text(quotaLine,24,'bold'),...meter(),text(summary,12),...(split ? [caption(split)] : [])],2);
    const sections = [header(),quota];
    if(inv) sections.push(regionLedger(8));
    sections.push(samples.length ? week : col([text('近七日观测用量',12,'semibold',accent),caption('尚无用量差值记录')],3),caption(period()));
    return root(sections,10,3);
  }
  return root([header(),space(),row([{...overview,flex:1},{...details,flex:1}],22),history(),caption(period()),space()],18,9);
}

export default async function (ctx) {
  const cfg = readConfig(ctx);
  return renderWidget(cfg, await loadState(ctx,cfg), ctx.widgetFamily || 'systemMedium');
}
