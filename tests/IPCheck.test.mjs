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
const clone = v => structuredClone(v);
const ids = ['nc','ipbot','ipx'];
const names = {nc:'Net.Coffee',ipbot:'ipbot.net',ipx:'ipx.al'};
const combinations = ['三源','Net.Coffee','ipx.al','ipbot.net','Net.Coffee + ipx.al','Net.Coffee + ipbot.net','ipx.al + ipbot.net'];
const sourceKeys = {nc:'SHOW_NETCOFFEE',ipbot:'SHOW_IPBOT',ipx:'SHOW_IPX'};
const sourceSettings = source => Object.fromEntries(ids.map(id => [sourceKeys[id], String(source === '三源' || source.split(' + ').includes(names[id]))]));
const families = ['systemSmall','systemMedium','systemLarge','systemExtraLarge','accessoryCircular','accessoryRectangular','accessoryInline'];
const flatten = n => [n.text || '',n.src?.startsWith('data:image/svg') ? n.src : '',...(n.children || []).map(flatten)].join(' ');
// Contract stubs only: boundary / failure inputs, NOT claimed to be live API measurements.
function payloads(ip='8.8.8.8') { return {
  nc:{ip,trust_score:63,asn:15169,asOrganization:'Contract organization '.repeat(20),countryCode:'us',country:'United States',is_datacenter:true,abuser_score:'0.0039 (Low)'},
  ipx:{ip,health:{score:55,ipType:'hosting',grade:'一般'},location:{country:'US',city:'Contract city'},type:{verdict:'hosting'},native:{verdict:'native'},network:{humanPct:0},dnsbl:{supported:true,list:[{status:'clean'},{status:'listed'},{status:'unknown'}]}},
  ipbot:{ip,score:100,country:'United States',status:'good',flags:{datacenter:true,proxy:null,vpn:false,tor:true}}
}; }
function dispatch(data=payloads(), opts={}) {
  const calls=[];
  const get=async(url,timeout,headers)=>{
    calls.push({url,timeout,headers});
    if(url.endsWith('/cdn-cgi/trace')) {
      if(opts.traceFail) throw new Error('trace unavailable');
      return {body:opts.traceText ?? 'ip='+data.nc.ip+'\n'};
    }
    const id=url.startsWith('https://ip.net.coffee/')?'nc':url.startsWith('https://ipx.al/')?'ipx':url.startsWith('https://api.ipbot.net/')?'ipbot':null;
    assert.ok(id,'unexpected URL '+url);
    if(opts.fail?.includes(id)) throw new Error('HTTP 503');
    return {body:opts.raw?.[id] ?? JSON.stringify(data[id])};
  };
  return {calls,get};
}
async function run(host,source='三源',family='systemMedium',data=payloads(),opts={}) {
  const d=dispatch(data,opts);
  if(host==='widget') {
    const output=await wc.entry({widgetFamily:family,env:opts.env ?? {...sourceSettings(source),MarkIP:opts.mark?'true':'false'},http:{get:async(url,o)=>{
      assert.ok([6000,9000].includes(o.timeout));
      const r=await d.get(url,o.timeout,o.headers); return {status:opts.status?.[new URL(url).hostname] ?? 200,text:async()=>r.body};
    }}});
    return {...d,output,text:flatten(output)};
  }
  let finish;
  const completed=new Promise(resolve=>{finish=resolve;});
  const context=vm.createContext({console,$argument:opts.argument ?? Object.entries({MarkIP:String(!!opts.mark),...sourceSettings(source)}).map(([k,v])=>k+'='+v).join(';'),
    $httpClient:{get:(o,cb)=>{
      assert.ok([6,9].includes(o.timeout));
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
  test(host+': seven selections only contact selected domains and one common IP',async()=>{
    for(const selection of combinations) {
      const selected=ids.filter(id=>sourceSettings(selection)[sourceKeys[id]]==='true');
      const r=await run(host,selection);
      if(host==='widget') validate(r.output);
      const displayed=host==='widget' ? plain(r.output.children[2].children.map(card=>card.children[0].text))
        : r.text.split('\n').filter(line=>selected.some(id=>line.startsWith(names[id]+'：'))).map(line=>line.split('：')[0]);
      assert.deepEqual(displayed,selected.map(id=>names[id]));
      for(const call of r.calls) {
        const domain=new URL(call.url).hostname;
        const id=domain==='ip.net.coffee'?'nc':domain==='ipx.al'?'ipx':'ipbot';
        assert.ok(selected.includes(id),selection+' called '+id);
        if(!call.url.endsWith('/cdn-cgi/trace') && !call.url.endsWith('ipx.al/json') && !call.url.endsWith('/ip/health')) assert.ok(decodeURIComponent(call.url).includes('8.8.8.8'));
      }
      assert.equal(r.calls.length,selected.length+(selected.includes('nc')?1:0));
      if(host==='panel' || !r.output.children.some(n=>n.src?.startsWith('data:image/svg'))) for(const id of selected) assert.ok(r.text.includes(names[id]));
      assert.match(r.text,/参考/);
    }
  });
  test(host+': zero, missing, invalid scores; selected failures never become healthy',async()=>{
    const unavailable=await run(host,'三源','systemLarge',payloads(),{status:{'ip.net.coffee':403}});
    assert.match(unavailable.text,/不可用/);
    const metric403=await run(host,'ipx.al + ipbot.net','systemLarge',payloads(),{status:{'api.ipbot.net':403}});
    assert.match(metric403.text,/HTTP 403/);assert.match(metric403.text,/55/);
    const p=payloads(); p.nc.trust_score=0;p.ipx.health.score='';p.ipbot.score=null;
    let r=await run(host,'三源','systemLarge',p);
    assert.match(r.text,/0分/);assert.match(r.text,/无评分/);assert.match(r.text,/参考均分[ ：]+0/);
    p.nc.trust_score=NaN;
    r=await run(host,'三源','systemLarge',p);assert.match(r.text,/无评分/);assert.doesNotMatch(r.text,/参考均分[ ：]+0/);
    r=await run(host,'三源','systemLarge',payloads(),{fail:['nc']});assert.match(r.text,/Net.Coffee/);assert.match(r.text,/不可用/);assert.match(r.text,/78/);
    r=await run(host,'三源','systemLarge',payloads(),{fail:ids});assert.match(r.text,/所有数据源不可用/);assert.match(r.text,/无评分/);
    r=await run(host,'ipx.al + ipbot.net','systemLarge',payloads(),{fail:['ipx']});assert.match(r.text,/100/);assert.match(r.text,/不可用/);assert.ok(r.calls.every(c=>!c.url.includes('coffee')));
  });
  test(host+': no IP, malformed JSON, report mismatch fail closed; IPv6 and masking',async()=>{
    let r=await run(host,'三源','systemLarge',payloads(),{traceText:'ip=not-an-ip'});assert.equal(r.calls.length,1);assert.match(r.text,/未知 IP/);assert.match(r.text,/所有数据源不可用/);
    r=await run(host,'三源','systemLarge',payloads(),{raw:{nc:'{}',ipx:'not JSON'}});assert.match(r.text,/不可用/);assert.match(r.text,/100/);
    const p=payloads();p.ipx.ip='8.8.8.9';
    r=await run(host,'三源','systemLarge',p,{traceText:'ip=8.8.8.8'});assert.match(r.text,/返回 IP 不一致/);assert.ok(r.text.includes(String(Math.round((63+100)/2))));
    const v6='2001:db8:1234:5678:9abc:def0:1234:5678';
    r=await run(host,'三源','systemLarge',payloads(v6),{mark:true});assert.ok(!r.text.includes(v6));assert.ok(r.text.includes('2001:db8:*'));
    for(const call of r.calls.filter(c=>!c.url.endsWith('trace'))) assert.ok(call.url.includes(encodeURIComponent(v6)));
    r=await run(host,'三源','systemLarge',payloads(),{mark:true});assert.match(r.text,/8\.8\.\*\.\*/);assert.doesNotMatch(r.text,/8\.8\.8\.8/);
    r=await run(host,'ipbot.net','systemMedium',payloads(),{argument:'MarkIP=true;SHOW_NETCOFFEE=false;SHOW_IPX=false;SHOW_IPBOT=true'});if(host==='panel') assert.match(r.text,/8\.8\.\*\.\*/);
  });
}

test('all seven widget families x seven source choices x success/partial/all-failure/no-score/IPv6/masked states',async()=>{
  for(const family of families) for(const source of combinations) {
    const missing=payloads();missing.nc.trust_score='';missing.ipx.health.score=null;missing.ipbot.score='invalid';
    for(const [data,opts] of [[payloads(),{}],[payloads(),{fail:['nc','ipx']}],[payloads(),{fail:ids}],[missing,{}],[payloads('2001:db8:1234:5678:9abc:def0:1234:5678'),{}],[payloads('2001:db8::1'),{mark:true}]]) {
      const r=await run('widget',source,family,data,opts);validate(r.output);
      if(opts.fail?.length===3) assert.match(r.text,/不可用|无评分/);
    }
  }
});
test('widget location and ASN rows are horizontally centered without changing IP alignment',async()=>{
  for(const family of ['systemSmall','systemMedium','systemLarge','systemExtraLarge']) {
    for(const source of combinations) {
      const r=await run('widget',source,family);
      const identity=r.output.children[1];
      assert.equal(identity.children[0].type,'text');
      assert.equal(identity.children[0].text,'8.8.8.8');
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
  }
});
test('large widgets share one aligned footer row with no separate status card',async()=>{
  for(const family of ['systemLarge','systemExtraLarge']) for(const source of combinations) {
    const selected=ids.filter(id=>sourceSettings(source)[sourceKeys[id]]==='true');
    for(const fail of [[],['nc'],ids]) {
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
      assert.doesNotMatch(r.text,/源有评分/);
      validate(r.output);
    }
  }
});
test('switch semantics remain identical and default-on',()=>{
  for(const api of [wc.api,pc.api]) {
    assert.deepEqual(plain(api.selectSources()),ids);
    for(const value of [undefined, null, '', ' ', true, 'true']) assert.deepEqual(plain(api.selectSources({SHOW_NETCOFFEE:value})),ids);
    assert.deepEqual(plain(api.selectSources({SHOW_NETCOFFEE:false})),['ipbot','ipx']);
    assert.deepEqual(plain(api.selectSources({SHOW_IPX:' FALSE ',SHOW_IPBOT:'false'})),['nc']);
    assert.deepEqual(plain(api.selectSources({SHOW_NETCOFFEE:'false',SHOW_IPX:'false',SHOW_IPBOT:'false'})),[]);
    for(const value of [null,undefined,'',' ',NaN,Infinity,true,'garbage']) assert.equal(api.numScore(value),null);
    assert.equal(api.numScore(0),0);assert.equal(api.numScore('0'),0);
    assert.equal(api.ipKey('2001:0db8::1'),api.ipKey('2001:db8:0:0:0:0:0:1'));
    for(const ip of ['','garbage','999.1.1.1','1:2:3','2001:::1','1::2::3']) assert.equal(api.ipKey(ip),'');
    assert.equal(api.flagEmoji('Australia'),'');
    const n=api.normalize('ipbot',payloads().ipbot);const rows=Object.fromEntries(n.rows.map(r=>[r.label,r.value]));
    assert.equal(rows['代理'],'未知');assert.equal(rows['VPN'],'未命中');assert.equal(rows['Tor'],'命中');
    const ipx=api.normalize('ipx',payloads().ipx);const xrows=Object.fromEntries(ipx.rows.map(r=>[r.label,r.value]));
    assert.equal(xrows['DNSBL'],'1/2 命中');assert.equal(xrows['ASN 人类流量'],'0%');
  }
  assert.equal(widgetSource.match(/\/\/ BEGIN SHARED[\s\S]*?\/\/ END SHARED/)[0],panelSource.match(/\/\/ BEGIN SHARED[\s\S]*?\/\/ END SHARED/)[0]);
});
test('modules expose independent default-on switches, matching timeouts/raw URLs; rules preserved',()=>{
  const yaml=fs.readFileSync(new URL('sgmodule/IPCheck.yaml',root),'utf8');
  const sg=fs.readFileSync(new URL('sgmodule/IPCheck.sgmodule',root),'utf8');
  for(const key of Object.values(sourceKeys)) {
    assert.match(yaml,new RegExp(key+':[\\s\\S]*?default_value: \"true\"'));
    assert.ok(yaml.includes(key+': \"true\"'));
    assert.ok(sg.includes(key+':true'));assert.ok(sg.includes(key+'={{{'+key+'}}}'));
  }
  for(const config of [yaml,sg]) {
    const positions=Object.values(sourceKeys).map(key=>config.indexOf(key));
    assert.ok(positions[0]<positions[1] && positions[1]<positions[2]);
  }
  assert.doesNotMatch(yaml,/\bSource:/);assert.doesNotMatch(sg,/Source:/);
  assert.match(yaml,/timeout: 20/);assert.match(sg,/timeout=20/);
  for(const domain of ['ip.net.coffee','ipx.al','ipbot.net']) {assert.ok(yaml.includes('match: '+domain));assert.ok(sg.includes('DOMAIN-SUFFIX,'+domain));}
  for(const [config,file] of [[yaml,'IPCheck-widget.js'],[sg,'IPCheck.js']]) assert.ok(config.includes('https://raw.githubusercontent.com/Likhixang/Egerny/main/js/'+file));
  const rules=fs.readFileSync(new URL('rules/IPCheck.list',root),'utf8');
  const domains=rules.split('\n').filter(l=>l.startsWith('DOMAIN'));
  assert.equal(domains.length,new Set(domains).size);assert.equal(domains.length,128);assert.match(rules,/# 覆盖: 128 个域名/);
  assert.ok(domains.includes('DOMAIN-SUFFIX,ipfinal.com'));
  for(const code of [panelSource,widgetSource]) assert.doesNotMatch(code,/ipfinal|ipfSession|ipcheck:|\bpow\b|sha256|aesGcm|K256|GHASH|\/api\/ip\/lookup|\/ip\/report|\/ip\/current/i);
});


test('panel watchdog finishes a stalled callback, no healthy score is synthesized',async()=>{
  let finish;
  const completed=new Promise(resolve=>{finish=resolve;});
  const timers=new Set();
  const c=vm.createContext({console,$argument:'SHOW_NETCOFFEE=false;SHOW_IPX=false;SHOW_IPBOT=true',
    setTimeout:(fn,ms)=>{assert.equal(ms,9000);const t=setTimeout(fn,1);timers.add(t);return t;},clearTimeout,
    $httpClient:{get:()=>{}},$done:finish});
  vm.runInContext(panelSource,c);
  const result=await completed;
  assert.match(result.content,/请求超时/);assert.match(result.content,/无评分/);
  for(const t of timers) clearTimeout(t);
});

for (const host of ['widget', 'panel']) {
  test(host + ': unset switches use all three by default', async () => {
    const r = await run(host, '三源', 'systemLarge', payloads(), {
      env: {}, argument: ''
    });
    assert.equal(r.calls.length, 4);
    for (const name of Object.values(names)) assert.ok(r.text.includes(name));
  });
  test(host + ': independent default-on switches disable only selected sources', async () => {
    const r = await run(host, '三源', 'systemLarge', payloads(), {
      env: { SHOW_NETCOFFEE: 'false' }, argument: 'SHOW_NETCOFFEE=false'
    });
    assert.equal(r.calls.length, 2);
    assert.ok(r.calls.every(c => !c.url.includes('ip.net.coffee')));
  });
  test(host + ': all switches off makes no HTTP calls', async () => {
    const env = { SHOW_NETCOFFEE: 'false', SHOW_IPX: 'false', SHOW_IPBOT: 'false' };
    const r = await run(host, '三源', 'systemLarge', payloads(), {
      env, argument: Object.entries(env).map(([k,v]) => k + '=' + v).join(';')
    });
    assert.equal(r.calls.length, 0);
    assert.match(r.text, /未启用数据源/);
  });
  test(host + ': Net.Coffee response IP is not validated', async () => {
    const data = payloads(); data.nc.ip = '8.8.8.9';
    const r = await run(host, '三源', 'systemLarge', data, { traceText: 'ip=8.8.8.8' });
    assert.doesNotMatch(r.text, /返回 IP 不一致|Net.Coffee.*不可用/);
    assert.match(r.text, /63分/);
  });
}

const fixtureDir=process.env.IPCHECK_FIXTURE_DIR;
test('optional captured LIVE payload replay through both host entries (not device/network execution)',{skip:!fixtureDir},async()=>{
  const data=Object.fromEntries(ids.map(id=>[id,JSON.parse(fs.readFileSync(fixtureDir+'/'+id+'.json','utf8'))]));
  assert.ok(ids.every(id=>data[id].ip===data.nc.ip),'captured responses must describe one IP');
  const expected=Math.round((data.nc.trust_score+data.ipx.health.score+data.ipbot.score)/3);
  for(const host of ['widget','panel']) for(const source of combinations) {
    const r=await run(host,source,'systemLarge',data);
    assert.doesNotMatch(r.text,/不可用/);
    if(source==='三源') assert.ok(r.text.includes(String(expected)));
    if(host==='widget') validate(r.output);
  }
});
