const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const source = readFileSync(require.resolve('../js/sub-traffic.js'), 'utf8');
const load = suffix => import('data:text/javascript;base64,' + Buffer.from(source + suffix).toString('base64'));
const script = load('');
const sub = 'https://subscription.invalid/list?token=private';
const header = 'upload=0;download=1073741824;total=10737418240';
const families = ['systemSmall','systemMedium','systemLarge','systemExtraLarge','accessoryInline','accessoryCircular','accessoryRectangular'];
function harness(family,info=header,body='',cache=new Map(),status=200) {
  const calls=[]; let reads=0;
  const ctx={widgetFamily:family,env:{SUB_URL:sub},http:{async get(url, opts) {
    calls.push({url,opts}); return {status,headers:{get:k=> k==='subscription-userinfo'?info:null},text:async()=>{ reads++; return body; }};
  }},storage:{getJSON:k=>cache.has(k)?JSON.parse(cache.get(k)):null,setJSON:(k,v)=>cache.set(k,JSON.stringify(v))}};
  return {ctx,calls,reads:()=>reads};
}
function text(w) {return [w.text,...(w.children||[]).map(text)].filter(Boolean).join(' ');}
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
const limits = [141,141,310,310,20,48,55];
for (const [i,family] of families.entries()) test(`${family} 只读取订阅并展示用量`,async()=>{
  const run=(await script).default;
  const cache=new Map(), h=harness(family,header,'',cache);
  h.ctx.env.LATENCY_TEST_URL='https://unexpected.invalid'; // 升级时的旧参数不影响请求。
  const w=await run(h.ctx);
  assert.equal(w.type,'widget'); assert.ok(Date.parse(w.refreshAfter)); assert.ok(pointHeight(w)<=limits[i]);
  assert.match(text(w),family==='accessoryCircular' ? /90%/ : /9 GB/);
  assert.deepEqual(h.calls.map(c=>c.url),[sub]); assert.equal(h.reads(),1);
  const stale=await run(harness(family,null,'',cache,404).ctx); assert.match(text(stale),/缓存/);
  const missing=harness(family,null,'trojan://private@node.invalid:443#HK');
  const empty=await run(missing.ctx); assert.match(text(empty),/无用量|未提供用量/);
  assert.ok(missing.calls.every(c=>c.url===sub));
  assert.doesNotMatch(text(empty),/private|\.invalid|测[速试]|延迟|0 B/);
  assert.ok(pointHeight(empty)<=limits[i]);
  const setup=await run({env:{},widgetFamily:family}); assert.ok(pointHeight(setup)<=limits[i]);
  assert.doesNotMatch(JSON.stringify([...cache]),/private|\.invalid/);
});
test('总量缺失与明确不限量不同，正文剩余可独立显示',async()=>{
  const run=(await script).default;
  const unknown=text(await run(harness('systemSmall','upload=0;download=1073741824').ctx));
  assert.match(unknown,/已用/); assert.match(unknown,/1 GB/);assert.doesNotMatch(unknown,/不限量|100%/);
  assert.match(text(await run(harness('systemSmall','upload=0;download=1;total=0').ctx)),/不限量/);
  const h=harness('systemSmall',null,'剩余流量：3 GB');assert.match(text(await run(h.ctx)),/3 GB/);assert.equal(h.calls.length,1);
});
test('节点分布：读取标签、忽略策略组及订阅提示、不合并同地区的不同节点',async()=>{
  const {nodeInventory}=await load('\nexport {nodeInventory};');
  const b64=s=>Buffer.from(s).toString('base64url');
  const render=s=>Object.fromEntries(nodeInventory(s).rows.map(r=>[r.region,r.count]));
  const uris=`ss://private#HK01\nvless://private#${encodeURIComponent('香港02')}\nvmess://${b64(JSON.stringify({ps:'東京'}))}\ntrojan://private#A01\nss://private#剩余流量：30GB`;
  assert.deepEqual(render(uris),{香港:2,日本:1,未识别:1}); assert.deepEqual(render(b64(uris)),render(uris));
  assert.deepEqual(render('[Proxy]\nJP = ss, host, 123\n[Proxy Group]\n香港 = select, JP'),{日本:1});
  assert.deepEqual(render('proxies:\n  - {type: ss, name: "HK01"}\n  - type: vless\n    name: Tokyo\nproxy-groups:\n  - name: US'),{香港:1,日本:1});
  assert.deepEqual(render('proxies:\n- trojan:\n    name: 香港\n- ss:\n    name: 日本'),{香港:1,日本:1});
  assert.equal(nodeInventory('no readable list'),null);
});
test('完整分布：各尺寸高度、地区合计、存储脱敏和单订阅请求',async()=>{
  const run=(await script).default;
  const names='HK JP SG US KR GB DE FR AU CA MO CN MY TH VN IN ID NL 🇪🇬 🇦🇪 🇪🇸'.split(' ');
  const body=names.map(n=>`trojan://private@node.invalid:443#${n}`).join('\n');
  for (const [i,f] of families.entries()) {
    const cache=new Map(),h=harness(f,header,body,cache),w=await run(h.ctx);
    assert.ok(pointHeight(w)<=limits[i],`${f}: ${pointHeight(w)}`);
    assert.deepEqual(h.calls.map(c=>c.url),[sub]);assert.equal(h.reads(),1);
    if (f.startsWith('system')) {assert.match(text(w),/21 个节点/);assert.match(text(w),/其余/);assert.match(text(w),/香港/);}
    const stored=JSON.parse([...cache.values()][0]); assert.equal(stored.inventory.total,21);
    assert.equal(stored.inventory.rows.reduce((n,r)=>n+r.count,0),21);assert.doesNotMatch(JSON.stringify(stored),/private|\.invalid/);
  }
});

test('中号使用整行读数，大号展示每日读数和节点数量占比',async()=>{
  const {renderWidget}=await load('\nexport {renderWidget};');
  const cfg={name:'超长订阅名称'.repeat(12),refreshHours:2};
  const regions=['印度尼西亚','澳大利亚','新加坡','香港','美国','日本','台湾','德国','韩国'];
  const rows=regions.map((region,i)=>({region,count:1234-i}));
  const state={traffic:{remaining:9*2**30,total:10*2**30,used:2**30,upload:2**29,download:2**29}, inventory:{total:rows.reduce((s,r)=>s+r.count,0),rows}, mode:'live', updatedAt:Date.now(),hist:[null,0,1e6,2e6,3e6,null,4e6],today:4e6};
  const containsText=n=>n.type==='text'||(n.children||[]).some(containsText);
  function safeRows(n){if(n.direction==='row')assert.ok(n.children.filter(containsText).length<=1,'two text-bearing children compete for width');(n.children||[]).forEach(safeRows);}
  for(const snapshot of [state,{...state,inventory:null},{...state,traffic:null,mode:'missing'},{...state,mode:'stale'}]){
    const w=renderWidget(cfg,snapshot,'systemMedium');safeRows(w);assert.ok(pointHeight(w)<=141);
  }
  const big=renderWidget(cfg,state,'systemLarge');assert.ok(pointHeight(big)<=310,pointHeight(big));
  assert.match(text(big),/977 KB/);assert.match(text(big),/0 B/);assert.match(text(big),/印度尼西亚 1234/);assert.match(text(big),/其余/);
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
  assert.equal(readConfig({env:{}}).refreshHours,2);
});
