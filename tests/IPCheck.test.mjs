import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const widgetSource = fs.readFileSync(new URL('js/IPCheck-widget.js', root), 'utf8');
const panelSource = fs.readFileSync(new URL('js/IPCheck.js', root), 'utf8');
const expose = '\nglobalThis.api={selectSources,numScore,ipKey,normalize,collect,reportURL,maskIP,flagEmoji};';
const wc = vm.createContext({ console });
vm.runInContext(widgetSource.replace('export default async function (ctx)', 'async function main(ctx)') + expose + '\nglobalThis.entry=main;', wc);
const pc = vm.createContext({ console, $argument:'', $httpClient:{get(_o,cb){ cb('unit-test no network'); }}, $done(){} });
vm.runInContext(panelSource + expose, pc);
const plain = v => JSON.parse(JSON.stringify(v));
const ids = ['ipbot','ipx'];
const names = {ipbot:'ipbot.net',ipx:'ipx.al'};
const combinations = ['双源','ipbot.net','ipx.al'];
const sourceKeys = {ipbot:'SHOW_IPBOT',ipx:'SHOW_IPX'};
const sourceSettings = source => Object.fromEntries(ids.map(id => [sourceKeys[id], String(source === '双源' || source.split(' + ').includes(names[id]))]));
const families = ['systemSmall','systemMedium','systemLarge','systemExtraLarge','accessoryCircular','accessoryRectangular','accessoryInline'];
const flatten = n => [n.text || '',n.src?.startsWith('data:image/svg') ? n.src : '',...(n.children || []).map(flatten)].join(' ');
// Contract stubs only: boundary / failure inputs, NOT claimed to be live API measurements.
function payloads(ip='8.8.8.8') { return {
  ipbot:{ip,score:100,country:'United States',city:'Contract city',asn:15169,isp:'Contract organization '.repeat(20),status:'good',flags:{datacenter:true,proxy:null,vpn:false,tor:true}},
  ipx:{ip,health:{score:55,ipType:'hosting',grade:'一般'},location:{country:'US',city:'Contract city'},type:{verdict:'hosting'},native:{verdict:'native'},network:{humanPct:0},dnsbl:{supported:true,list:[{status:'clean'},{status:'listed'},{status:'unknown'}]}}
}; }
function sourceID(url) {
  const u=new URL(url);
  if(u.hostname==='api.ipbot.net') return 'ipbot';
  if(u.hostname==='ipx.al') return 'ipx';
  assert.fail('unexpected URL '+url);
}
function dispatch(data=payloads(), opts={}) {
  const calls=[];
  const get=async(url,timeout,headers)=>{
    calls.push({url,timeout,headers});
    const id=sourceID(url);
    assert.equal(timeout,9000);
    assert.deepEqual(plain(headers),{accept:'application/json'});
    if(opts.fail?.includes(id)) throw new Error('HTTP 503');
    return {body:opts.raw?.[id] ?? JSON.stringify(data[id])};
  };
  return {calls,get};
}
async function run(host,source='双源',family='systemMedium',data=payloads(),opts={}) {
  const d=dispatch(data,opts);
  if(host==='widget') {
    const output=await wc.entry({widgetFamily:family,env:opts.env ?? {...sourceSettings(source),MarkIP:opts.mark?'true':'false'},http:{get:async(url,o)=>{
      assert.equal(o.timeout,9000);
      const r=await d.get(url,o.timeout,o.headers); return {status:opts.status?.[new URL(url).hostname] ?? 200,text:async()=>r.body};
    }}});
    return {...d,output,text:flatten(output)};
  }
  let finish;
  const completed=new Promise(resolve=>{finish=resolve;});
  const context=vm.createContext({console,$argument:opts.argument ?? Object.entries({MarkIP:String(!!opts.mark),...sourceSettings(source)}).map(([k,v])=>k+'='+v).join(';'),
    $httpClient:{get:(o,cb)=>{
      assert.equal(o.timeout,9);
      d.get(o.url,o.timeout*1000,o.headers).then(r=>cb(null,{status:opts.status?.[new URL(o.url).hostname] ?? 200},r.body),e=>cb(String(e),null,''));
    }},$done:finish});
  vm.runInContext(panelSource,context);
  const output=await completed;
  return {...d,output,text:output.content};
}
function validate(node) {
  assert.ok(['widget','stack','text','image','spacer'].includes(node.type));
  if(node.text!==undefined) assert.equal(typeof node.text,'string');
  if(node.flex!==undefined) assert.ok(node.flex>0 && Number.isFinite(node.flex));
  if(node.direction) assert.ok(['row','column'].includes(node.direction));
  if(node.type==='text') {assert.ok(node.maxLines>=1);assert.ok(node.minScale>0 && node.minScale<=1);}
  for(const child of node.children||[]) validate(child);
  assert.doesNotMatch(JSON.stringify(node),/NaN|undefined/);
}
for(const host of ['widget','panel']) {
  test(host+': three selections only contact selected domains, in order, for one common IP',async()=>{
    for(const selection of combinations) {
      const selected=ids.filter(id=>sourceSettings(selection)[sourceKeys[id]]==='true');
      const r=await run(host,selection);
      if(host==='widget') validate(r.output);
      const displayed=host==='widget' ? plain(r.output.children[2].children.map(card=>card.children[0].text))
        : r.text.split('\n').filter(line=>selected.some(id=>line.startsWith(names[id]+'：'))).map(line=>line.split('：')[0]);
      assert.deepEqual(displayed,selected.map(id=>names[id]));
      assert.deepEqual(r.calls.map(call=>sourceID(call.url)),selected);
      assert.equal(r.calls.length,selected.length);
      assert.equal(r.calls[0].url,selected[0]==='ipbot'?'https://api.ipbot.net/api/ip/health':'https://ipx.al/json');
      if(selected.length===2) assert.equal(r.calls[1].url,'https://ipx.al/8.8.8.8/json');
      for(const id of selected) assert.ok(r.text.includes(names[id]));
      assert.match(r.text,/参考/);
    }
  });
  test(host+': zero, missing, invalid scores; selected failures never become healthy',async()=>{
    const metric403=await run(host,'双源','systemLarge',payloads(),{status:{'api.ipbot.net':403}});
    assert.match(metric403.text,/HTTP 403/);assert.match(metric403.text,/55/);
    assert.equal(metric403.calls[1].url,'https://ipx.al/json');
    const p=payloads();p.ipbot.score=0;p.ipx.health.score='';
    let r=await run(host,'双源','systemLarge',p);
    assert.match(r.text,/0分/);assert.match(r.text,/无评分/);assert.match(r.text,/参考均分[ ：]+0/);
    p.ipbot.score=NaN;
    r=await run(host,'双源','systemLarge',p);assert.match(r.text,/无评分/);assert.doesNotMatch(r.text,/参考均分[ ：]+0/);
    r=await run(host,'双源','systemLarge',payloads(),{fail:ids});assert.match(r.text,/所有数据源不可用/);assert.match(r.text,/无评分/);assert.equal(r.calls.length,2);
    r=await run(host,'双源','systemLarge',payloads(),{fail:['ipx']});assert.match(r.text,/100/);assert.match(r.text,/部分数据源不可用/);
    r=await run(host,'双源','systemLarge',payloads());assert.match(r.text,/参考均分[ ：]+78/);
  });
  test(host+': invalid seed advances once to other selected self source, without retry',async()=>{
    for(const raw of ['{}','{"ip":"not-an-ip"}','not JSON','null']) {
      const r=await run(host,'双源','systemLarge',payloads(),{raw:{ipbot:raw}});
      assert.match(r.text,/不可用/);assert.match(r.text,/55/);
      assert.deepEqual(r.calls.map(c=>c.url),['https://api.ipbot.net/api/ip/health','https://ipx.al/json']);
    }
    const data=payloads();data.ipbot.ip='';data.ipx.ip='';
    const r=await run(host,'双源','systemLarge',data);
    assert.equal(r.calls.length,2);assert.match(r.text,/未知 IP/);assert.match(r.text,/所有数据源不可用/);
    const single=await run(host,'ipbot.net','systemLarge',data);
    assert.equal(single.calls.length,1);assert.match(single.text,/未知 IP/);
  });
  test(host+': failed seed leaves first failure visible, second self determines displayed IP',async()=>{
    const data=payloads();data.ipx.ip='9.9.9.9';
    const r=await run(host,'双源','systemLarge',data,{fail:['ipbot']});
    assert.match(r.text,/9\.9\.9\.9/);assert.doesNotMatch(r.text,/8\.8\.8\.8/);
    assert.match(r.text,/55/);assert.match(r.text,/不可用/);
    assert.deepEqual(r.calls.map(c=>c.url),['https://api.ipbot.net/api/ip/health','https://ipx.al/json']);
  });
  test(host+': report mismatch fails closed; IPv6 uses unmasked target and masks display only',async()=>{
    const p=payloads();p.ipx.ip='8.8.8.9';
    let r=await run(host,'双源','systemLarge',p);assert.match(r.text,/返回 IP 不一致/);assert.match(r.text,/参考均分[ ：]+100/);
    const v6='2001:db8:1234:5678:9abc:def0:1234:5678';
    r=await run(host,'双源','systemLarge',payloads(v6),{mark:true});assert.ok(!r.text.includes(v6));assert.ok(r.text.includes('2001:db8:*'));
    assert.equal(r.calls[0].url,'https://api.ipbot.net/api/ip/health');
    assert.equal(r.calls[1].url,'https://ipx.al/'+encodeURIComponent(v6)+'/json');
    r=await run(host,'双源','systemLarge',payloads(),{mark:true});assert.match(r.text,/8\.8\.\*\.\*/);assert.doesNotMatch(r.text,/8\.8\.8\.8/);
    const equivalent=payloads('2001:db8::1');equivalent.ipx.ip='2001:0db8:0:0:0:0:0:1';
    r=await run(host,'双源','systemLarge',equivalent);assert.doesNotMatch(r.text,/不可用/);
  });
  test(host+': unset switches default to both sources and ignore old Source setting',async()=>{
    for(const oldSource of [undefined,'ipx.al','none']) {
      const r=await run(host,'双源','systemLarge',payloads(),{env:oldSource?{Source:oldSource}:{},argument:oldSource?'Source='+oldSource:''});
      assert.equal(r.calls.length,2);
      for(const name of Object.values(names)) assert.ok(r.text.includes(name));
    }
  });
  test(host+': each independent default-on switch disables only its own source',async()=>{
    for(const id of ids) {
      const env={[sourceKeys[id]]:'false'};
      const r=await run(host,'双源','systemLarge',payloads(),{env,argument:sourceKeys[id]+'=false'});
      assert.equal(r.calls.length,1);assert.notEqual(sourceID(r.calls[0].url),id);
    }
  });
  test(host+': all switches off makes no HTTP calls in any family',async()=>{
    const env={SHOW_IPBOT:'false',SHOW_IPX:'false'};
    for(const family of families) {
      const r=await run(host,'双源',family,payloads(),{env,argument:'SHOW_IPBOT=false;SHOW_IPX=false'});
      assert.equal(r.calls.length,0);assert.match(r.text,/未启用数据源/);
      if(host==='widget') validate(r.output);
    }
  });
}

for(const family of families) for(const source of combinations) {
  test('widget '+family+' × '+source+': success/partial/all-failure/no-score/IPv6/masked',async()=>{
    const missing=payloads();missing.ipx.health.score=null;missing.ipbot.score='invalid';
    for(const [data,opts] of [[payloads(),{}],[payloads(),{fail:['ipbot']}],[payloads(),{fail:ids}],[missing,{}],[payloads('2001:db8:1234:5678:9abc:def0:1234:5678'),{}],[payloads('2001:db8::1'),{mark:true}]]) {
      const r=await run('widget',source,family,data,opts);validate(r.output);
      if(opts.fail?.length===2) assert.match(r.text,/不可用|无评分/);
    }
  });
}
test('widget location and ASN rows stay centered without changing IP alignment',async()=>{
  for(const family of ['systemSmall','systemMedium','systemLarge','systemExtraLarge']) for(const source of combinations) {
    const r=await run('widget',source,family);
    const identity=r.output.children[1];
    assert.equal(identity.children[0].type,'text');assert.equal(identity.children[0].text,'8.8.8.8');
    const rows=identity.children.slice(1);
    assert.equal(rows.length,family==='systemSmall'?1:2);
    for(const row of rows) {
      assert.equal(row.direction,'row');assert.equal(row.alignItems,'center');
      assert.deepEqual(plain(row.children.map(n=>n.type)),['spacer','text','spacer']);
      assert.equal(row.children[0].length,undefined);assert.equal(row.children[2].length,undefined);
    }
    if(family!=='systemSmall') assert.match(rows[1].children[1].text,/^AS|^未知网络$/);
    validate(r.output);
  }
});
test('large widgets share one bottom footer row, matching text sizes, without status card',async()=>{
  for(const family of ['systemLarge','systemExtraLarge']) for(const source of combinations) {
    const selected=ids.filter(id=>sourceSettings(source)[sourceKeys[id]]==='true');
    for(const fail of [[],['ipbot'],ids]) {
      const r=await run('widget',source,family,payloads(),{fail});
      assert.equal(r.output.children.length,4);
      const cards=r.output.children[2];
      assert.deepEqual(plain(cards.children.map(card=>card.children[0].text)),selected.map(id=>names[id]));
      const footer=r.output.children[3];
      assert.equal(footer.type,'stack');assert.equal(footer.direction,'row');assert.equal(footer.alignItems,'center');
      assert.equal(footer.children.length,2);assert.equal(footer.backgroundColor,undefined);
      const [left,right]=footer.children;
      assert.equal(left.type,'text');assert.equal(right.type,'text');assert.equal(left.flex,1);
      assert.equal(left.font.size,9);assert.equal(right.font.size,9);
      assert.equal(left.font.weight,right.font.weight);assert.deepEqual(plain(left.textColor),plain(right.textColor));
      assert.equal(left.maxLines,1);assert.equal(right.maxLines,1);
      const failed=selected.filter(id=>fail.includes(id)).length;
      const state=failed===selected.length?'所有数据源不可用':failed?'部分数据源不可用':'响应正常';
      assert.equal(right.text,state+' · 口径不同，仅供参考');
      assert.doesNotMatch(r.text,/源有评分/);validate(r.output);
    }
  }
});
test('shared switch, score and normalization semantics match, including missing scores',()=>{
  for(const api of [wc.api,pc.api]) {
    assert.deepEqual(plain(api.selectSources()),ids);
    for(const key of Object.values(sourceKeys)) {
      for(const value of [undefined,null,'',' ',true,'true']) assert.deepEqual(plain(api.selectSources({[key]:value})),ids);
    }
    assert.deepEqual(plain(api.selectSources({SHOW_IPBOT:false})),['ipx']);
    assert.deepEqual(plain(api.selectSources({SHOW_IPX:' FALSE '})),['ipbot']);
    assert.deepEqual(plain(api.selectSources({SHOW_IPX:'false',SHOW_IPBOT:'false'})),[]);
    for(const value of [null,undefined,'',' ',NaN,Infinity,true,'garbage']) assert.equal(api.numScore(value),null);
    assert.equal(api.numScore(0),0);assert.equal(api.numScore('0'),0);
    assert.equal(api.ipKey('2001:0db8::1'),api.ipKey('2001:db8:0:0:0:0:0:1'));
    for(const ip of ['','garbage','999.1.1.1','1:2:3','2001:::1','1::2::3']) assert.equal(api.ipKey(ip),'');
    assert.equal(api.flagEmoji('Australia'),'');
    const n=api.normalize('ipbot',payloads().ipbot);const rows=Object.fromEntries(n.rows.map(r=>[r.label,r.value]));
    assert.equal(rows['代理'],'未知');assert.equal(rows['VPN'],'未命中');assert.equal(rows['Tor'],'命中');
    const ipx=api.normalize('ipx',payloads().ipx);const xrows=Object.fromEntries(ipx.rows.map(r=>[r.label,r.value]));
    assert.equal(xrows['DNSBL'],'1/2 命中');assert.equal(xrows['ASN 人类流量'],'0%');
    assert.equal(api.normalize('ipbot',{ip:'8.8.8.8',health:{score:100}}).score,null);
    assert.equal(api.normalize('ipx',{ip:'8.8.8.8',score:100}).score,null);
    assert.equal(api.normalize('ipbot',{ip:'8.8.8.8',score:0}).score,0);
    assert.equal(api.normalize('ipx',{ip:'8.8.8.8',health:{score:0}}).score,0);
    assert.equal(api.reportURL('ipbot',''),'https://api.ipbot.net/api/ip/health');
    assert.equal(api.reportURL('ipbot','8.8.8.8'),'https://api.ipbot.net/api/ip/health?ip=8.8.8.8');
    assert.equal(api.reportURL('ipx',''),'https://ipx.al/json');
    assert.equal(api.reportURL('ipx','8.8.8.8'),'https://ipx.al/8.8.8.8/json');
  }
  assert.equal(widgetSource.match(/\/\/ BEGIN SHARED[\s\S]*?\/\/ END SHARED/)[0],panelSource.match(/\/\/ BEGIN SHARED[\s\S]*?\/\/ END SHARED/)[0]);
});
test('modules expose two default-on switches in order, timeout/raw URLs match; 128 rules retained',()=>{
  const yaml=fs.readFileSync(new URL('sgmodule/IPCheck.yaml',root),'utf8');
  const sg=fs.readFileSync(new URL('sgmodule/IPCheck.sgmodule',root),'utf8');
  for(const key of Object.values(sourceKeys)) {
    assert.match(yaml,new RegExp(key+':[\\s\\S]*?default_value: \"true\"'));
    assert.ok(yaml.includes(key+': "true"'));
    assert.ok(sg.includes(key+':true'));assert.ok(sg.includes(key+'={{{'+key+'}}}'));
  }
  for(const config of [yaml,sg]) {
    const positions=Object.values(sourceKeys).map(key=>config.indexOf(key));
    assert.ok(positions[0]<positions[1]);
    assert.doesNotMatch(config,/Source:|NETCOFFEE|net\.coffee|Net\.Coffee|三源|TRACE_TIMEOUT|NC_BASE/);
  }
  assert.match(yaml,/timeout: 20/);assert.match(sg,/timeout=20/);
  assert.ok(yaml.indexOf('match: ipbot.net')<yaml.indexOf('match: ipx.al'));
  assert.ok(sg.indexOf('DOMAIN-SUFFIX,ipbot.net')<sg.indexOf('DOMAIN-SUFFIX,ipx.al'));
  for(const domain of ['ipbot.net','ipx.al']) {assert.ok(yaml.includes('match: '+domain));assert.ok(sg.includes('DOMAIN-SUFFIX,'+domain));}
  for(const [config,file] of [[yaml,'IPCheck-widget.js'],[sg,'IPCheck.js']]) assert.ok(config.includes('https://raw.githubusercontent.com/Likhixang/Egerny/main/js/'+file));
  const rules=fs.readFileSync(new URL('rules/IPCheck.list',root),'utf8');
  const domains=rules.split('\n').filter(l=>l.startsWith('DOMAIN'));
  assert.equal(domains.length,new Set(domains).size);assert.equal(domains.length,128);assert.match(rules,/# 覆盖: 128 个域名/);
  assert.ok(domains.includes('DOMAIN-SUFFIX,ipfinal.com'));
  const [required,ordinary]=rules.split('# 多源聚合 / IP 纯净度 / 风险评分');
  assert.doesNotMatch(required,/net\.coffee/);assert.match(ordinary,/DOMAIN-SUFFIX,ip\.net\.coffee/);
  for(const code of [panelSource,widgetSource]) assert.doesNotMatch(code,/NETCOFFEE|net\.coffee|Net\.Coffee|NC_BASE|TRACE_TIMEOUT|cdn-cgi|abuserZh|trust_score|三源|ipfinal|ipfSession|ipcheck:|\bpow\b|sha256|aesGcm|K256|GHASH|\/api\/ip\/lookup|\/ip\/report|\/ip\/current/i);
});
test('panel watchdog finishes both stalled callbacks within two report budgets, without synthetic score',async()=>{
  let finish;
  const completed=new Promise(resolve=>{finish=resolve;});
  const timers=new Set();const calls=[];
  const c=vm.createContext({console,$argument:'',
    setTimeout:(fn,ms)=>{assert.equal(ms,9000);const t=setTimeout(fn,1);timers.add(t);return t;},clearTimeout,
    $httpClient:{get:o=>{calls.push(o.url);}},$done:finish});
  vm.runInContext(panelSource,c);
  const result=await completed;
  assert.match(result.content,/请求超时/);assert.match(result.content,/无评分/);assert.match(result.content,/所有数据源不可用/);
  assert.deepEqual(calls,['https://api.ipbot.net/api/ip/health','https://ipx.al/json']);
  assert.equal(timers.size,2);
  for(const t of timers) clearTimeout(t);
});

const fixtureDir=process.env.IPCHECK_FIXTURE_DIR;
test('optional captured LIVE two-source payload replay through both entries (not device/network execution)',{skip:!fixtureDir},async()=>{
  const data=Object.fromEntries(ids.map(id=>[id,JSON.parse(fs.readFileSync(fixtureDir+'/'+id+'.json','utf8'))]));
  assert.equal(data.ipbot.ip,data.ipx.ip,'captured responses must describe one IP');
  const expected=Math.round((data.ipbot.score+data.ipx.health.score)/2);
  for(const host of ['widget','panel']) for(const source of combinations) {
    const r=await run(host,source,'systemLarge',data);
    assert.doesNotMatch(r.text,/不可用/);
    if(source==='双源') assert.ok(r.text.includes(String(expected)));
    if(host==='widget') validate(r.output);
  }
});
