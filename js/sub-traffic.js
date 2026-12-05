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

async function fetchData(ctx,cfg) {
  const deadline = Date.now() + 12000;
  const agents = cfg.ua ? [cfg.ua] : ['Surge/5.9.0','clash.meta','v2rayN/6.45'];
  let error = '无法连接订阅', missing = false;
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
      if (traffic) return {traffic}; // 从响应头拿到用量后不再读取正文。
      const bodyInfo = parseBodyInfo(await r.text());
      if (bodyInfo) return {traffic:bodyInfo};
      missing = true;
    } catch { /* 限时尝试同一订阅的其他客户端格式。 */ }
  }
  return {traffic:null, missing, error:missing ? '订阅未提供用量' : error};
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
  // 只缓存用量，不缓存链接、请求头或订阅正文。
  const updatedAt = result.traffic ? now : cache.updatedAt || 0;
  if (result.traffic) saveJSON(ctx,key,{traffic:result.traffic,updatedAt,days});
  return { traffic, updatedAt, today:days[day]?.amount ?? null,
    hist:Array.from({length:7},(_,i) => days[day-6+i]?.amount ?? null), error:result.traffic ? '' : result.error,
    mode:result.traffic ? 'live' : traffic ? 'stale' : result.missing ? 'missing' : 'error' };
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
  const summary = useUsed ? '总量未提供' : `已用 ${used} · 总量 ${total}`;
  if (family === 'accessoryInline') return root([text(prefix + (blocked ? issue : quotaLine), 12, 'semibold')], 0);
  if (family === 'accessoryRectangular') return root([text(prefix + (blocked ? issue : quotaLine), 14, 'bold'), text(blocked ? detail : summary, 11)], 2, 2);

  if (blocked) {
    const headline = col([text(issue, small ? 16 : xl ? 27 : 21, 'bold'), text(detail, small ? 11 : 13, 'regular', quiet, { maxLines: 2 })], 5);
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
  if (small) return root([header(),space(),hero(23),...meter(),caption(summary),space()], 11, 3);
  if (!large && !xl) {
    const overview = col([hero(25),...meter()], 4, {flex:1});
    const details = col([caption(`已用 ${used}`),caption(`总量 ${total}`),caption(`今日观测 ${today}`)], 4, {flex:1,...panel,padding:8});
    return root([header(),space(),row([overview,details],10),space()], 12, 3);
  }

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
  if (xl) return root([header(),space(),row([{...overview,flex:1},{...details,flex:1}],22),history(),caption(period()),space()],18,9);
  return root([header(),space(),overview,details,history(),caption(period()),space()],13,5);
}

export default async function (ctx) {
  const cfg = readConfig(ctx);
  return renderWidget(cfg, await loadState(ctx,cfg), ctx.widgetFamily || 'systemMedium');
}
