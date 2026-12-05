const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const source = readFileSync(require.resolve('../js/sub-traffic.js'), 'utf8');
const load = suffix => import('data:text/javascript;base64,' + Buffer.from(source + suffix).toString('base64'));
const script = load('');
const sub = 'https://subscription.invalid/list?token=private';
const header = 'upload=0;download=1073741824;total=10737418240';
const nodes = ['香港 A','香港 B','日本','新加坡','美国','韩国','台湾','英国','德国'].map((s,i) => `${s} = trojan, n${i}.invalid, 443, password=private`).join('\n');
function harness(family, env = {}, info = header, body = nodes, cache = new Map()) {
  const probes = [];
  const ctx = { env: { SUB_URL: sub, ...env }, widgetFamily: family,
    http: { async get(url, opts) {
      if (url === sub) {
        if (body === null) throw Error('private network details');
        return { status: 200, headers: { get: key => key === 'subscription-userinfo' ? info : null }, text: async () => body };
      }
      probes.push(opts); return { status: 204 };
    } },
    storage: { getJSON: k => cache.has(k) ? JSON.parse(cache.get(k)) : null, setJSON: (k,v) => cache.set(k,JSON.stringify(v)) } };
  return { ctx, probes };
}
function text(w) { return [w.text, ...(w.children || []).map(text)].filter(Boolean).join(' '); }
const caps = { systemSmall:2, systemMedium:4, systemLarge:6, systemExtraLarge:12, accessoryInline:1, accessoryRectangular:2, accessoryCircular:0 };
for (const [family,cap] of Object.entries(caps)) {
  test(`${family}: 地区标签、测速上限与凭据隔离`, async () => {
    const {ctx,probes} = harness(family,{LATENCY_SAMPLE_COUNT:'12', SUB_NAME:'很长的订阅名'.repeat(10)});
    const widget = await (await script).default(ctx);
    assert.equal(widget.type,'widget'); assert.ok(Date.parse(widget.refreshAfter));
    assert.equal(probes.length,Math.min(cap,8));
    if (cap) assert.match(text(widget),/香港/);
    if (cap >= 2) assert.match(text(widget),/日本/);
    if (cap >= 6) assert.match(text(widget),/台湾/);
    if (family === 'systemExtraLarge') assert.match(text(widget),/德国/);
    if (!cap) assert.doesNotMatch(text(widget),/ms/);
    assert.doesNotMatch(text(widget),/最佳|平均延迟|最差|private|\.invalid/);
    assert.ok(probes.every(p => p.policy || p.policyDescriptor));
  });
}
test('无默认路由替代；总量缺失不是不限量', async () => {
  const {ctx,probes} = harness('systemMedium',{},'upload=0;download=1073741824','');
  const w = await (await script).default(ctx);
  assert.equal(probes.length,0); assert.match(text(w),/已用/); assert.doesNotMatch(text(w),/不限量|∞|\d+ ms/);
});
test('无 URL 不请求；纯节点订阅也展示地区',async () => {
  for (const family of Object.keys(caps)) {
    const w = await (await script).default({env:{},widgetFamily:family});
    assert.equal(w.type,'widget'); assert.ok(text(w).trim());
  }
  const {ctx} = harness('systemMedium',{},null);
  assert.match(text(await (await script).default(ctx)),/香港/);
});
test('各尺寸标注缓存；不复用旧测速、不保存凭据或显示原始异常',async () => {
  const cache = new Map(); const run = (await script).default;
  await run(harness('systemSmall',{},header,nodes,cache).ctx);
  for (const family of Object.keys(caps)) {
    const {ctx,probes} = harness(family,{},null,null,cache);
    const w = await run(ctx);
    assert.match(text(w),/缓存/); assert.doesNotMatch(text(w),/private|\d+ ms/); assert.equal(probes.length,0);
  }
  assert.doesNotMatch(JSON.stringify(Array.from(cache)),/private|\.invalid/);
});
// Conservative intrinsic height budget, not a WidgetKit screenshot.
function pointHeight(n) {
  if (n.type === 'text') return n.font.size * 1.3 * n.maxLines;
  if (n.type === 'spacer') return 0;
  const p = n.padding || 0;
  if (Array.isArray(p)) assert.equal(p.length,4,'Egern padding requires [top,right,bottom,left]');
  const heights = (n.children || []).map(pointHeight);
  const content = n.direction === 'row' ? Math.max(0,...heights) : heights.reduce((a,b)=>a+b,0) + (n.gap || 0)*Math.max(0,heights.length-1);
  return Math.max(n.height || 0, content + (Array.isArray(p) ? p[0]+p[2] : p*2));
}
test('七种尺寸在完整数据和配置提示下符合原生 DSL 与高度预算', async () => {
  const limits = {systemSmall:141,systemMedium:141,systemLarge:310,systemExtraLarge:310,accessoryInline:20,accessoryRectangular:55,accessoryCircular:48};
  const policies = Object.fromEntries(['HK','JP','SG','US','TW','KR','AU','FR','GB','DE','CA','NL'].map(k=>[k,k+' auto']));
  for (const [family,limit] of Object.entries(limits)) {
    for (const ctx of [harness(family,{REGION_POLICIES:JSON.stringify(policies),LATENCY_SAMPLE_COUNT:'12'}).ctx, {env:{},widgetFamily:family}]) {
      const w = await (await script).default(ctx); const h = pointHeight(w);
      assert.ok(h <= limit,`${family}: ${h} > ${limit}`);
    }
  }
});

test('套餐覆盖、文本回退、月底重置及配置默认值',async () => {
  const {parseUserInfo,parseBodyInfo,applyPlanTotal,nextReset,readConfig} = await load('\nexport {parseUserInfo,parseBodyInfo,applyPlanTotal,nextReset,readConfig};');
  assert.equal(parseUserInfo('upload=1'),null);
  assert.equal(parseUserInfo('upload=;download=0;total=0'),null);
  assert.equal(parseUserInfo('upload=2;download=3;total=0').unlimited,true);
  assert.equal(parseUserInfo('upload=2;download=3').remaining,null);
  assert.equal(applyPlanTotal({planGB:20},parseUserInfo(header)).remaining,19 * 1024 ** 3);
  assert.equal(applyPlanTotal({planGB:20},parseBodyInfo('剩余流量：3 GB')).used,17 * 1024 ** 3);
  assert.equal(nextReset('',0),null);
  assert.equal(nextReset('31',Date.parse('2024-02-01T00:00:00Z')).date,Date.parse('2024-02-28T16:00:00Z'));
  assert.equal(readConfig({env:{}}).refreshHours,2); assert.equal(readConfig({env:{}}).sample,6);
});
