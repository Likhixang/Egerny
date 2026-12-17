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
const ids = ['ipbot','ipok'];
const names = {ipbot:'ipbot.net',ipok:'ipok.io'};
const combinations = ['双源','ipbot.net','ipok.io'];
const sourceKeys = {ipbot:'SHOW_IPBOT',ipok:'SHOW_IPOK'};
const sourceSettings = source => Object.fromEntries(ids.map(id => [sourceKeys[id], String(source === '双源' || source.split(' + ').includes(names[id]))]));
const families = ['systemSmall','systemMedium','systemLarge','systemExtraLarge','accessoryCircular','accessoryRectangular','accessoryInline'];
const flatten = n => [n.text || '',n.src?.startsWith('data:image/svg') ? n.src : '',...(n.children || []).map(flatten)].join(' ');
const displayedScore = r => {
  const identity = r.output.children[1];
  if (identity.direction === 'column') return identity.children[0].text;
  return identity.children[0].src.match(/<text[^>]*>([^<]+)<\/text>/)?.[1] || '';
};
// Contract stubs only: boundary / failure inputs, NOT claimed to be live API measurements.
function payloads(ip='8.8.8.8') { return {
  ipbot:{ip,score:100,country:'United States',city:'Contract city',asn:15169,isp:'Contract organization '.repeat(20),status:'good',flags:{datacenter:true,proxy:null,vpn:false,tor:true}},
  ipok:{geo:{ip,version:ip.includes(':')?6:4,country:'United States',countryCode:'US',region:'Contract region',city:'Contract city',asn:'AS15169',asName:'Contract ASN',isp:'Contract ISP'},ipType:'hosting',usageType:'hosting',risk:45,riskAssessment:{scoreAvailable:true,status:'limited'},nativeType:'native',signals:['hosting'],blocklist:{listed:['Contract list'],checked:2,total:3},purityBand:{label:'Contract risk label'}}
}; }
function sourceID(url) {
  const u=new URL(url);
  if(u.hostname==='api.ipbot.net') return 'ipbot';
  if(u.hostname==='ipok.io') return 'ipok';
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
      assert.equal(r.calls[0].url,selected[0]==='ipbot'?'https://api.ipbot.net/api/ip/health':'https://ipok.io/api/ip');
      if(selected.length===2) assert.equal(r.calls[1].url,'https://ipok.io/api/ip?ip=8.8.8.8');
      for(const id of selected) assert.ok(r.text.includes(names[id]));
      if(host==='panel') assert.match(r.text,/参考/);
    }
  });
  test(host+': zero, missing, invalid scores; selected failures never become healthy',async()=>{
    const metric403=await run(host,'双源','systemLarge',payloads(),{status:{'api.ipbot.net':403}});
    assert.match(metric403.text,/HTTP 403/);assert.match(metric403.text,/55/);
    assert.equal(metric403.calls[1].url,'https://ipok.io/api/ip');
    const p=payloads();p.ipbot.score=0;p.ipok.risk='';
    let r=await run(host,'双源','systemLarge',p);
    if(host==='widget') assert.equal(displayedScore(r),'0'); else assert.match(r.text,/参考均分[ ：]+0/);
    assert.match(r.text,/0分/);assert.match(r.text,/无评分/);
    p.ipbot.score=NaN;
    r=await run(host,'双源','systemLarge',p);assert.match(r.text,/无评分/);assert.doesNotMatch(r.text,/参考均分[ ：]+0/);
    r=await run(host,'双源','systemLarge',payloads(),{fail:ids});assert.match(r.text,/所有数据源不可用/);assert.match(r.text,/无评分/);assert.equal(r.calls.length,2);
    r=await run(host,'双源','systemLarge',payloads(),{fail:['ipok']});assert.match(r.text,/100/);assert.match(r.text,/部分数据源不可用/);
    r=await run(host,'双源','systemLarge',payloads());
    if(host==='widget') assert.equal(displayedScore(r),'78'); else assert.match(r.text,/参考均分[ ：]+78/);
  });
  test(host+': invalid seed advances once to other selected self source, without retry',async()=>{
    for(const raw of ['{}','{"ip":"not-an-ip"}','not JSON','null']) {
      const r=await run(host,'双源','systemLarge',payloads(),{raw:{ipbot:raw}});
      assert.match(r.text,/不可用/);assert.match(r.text,/55/);
      assert.deepEqual(r.calls.map(c=>c.url),['https://api.ipbot.net/api/ip/health','https://ipok.io/api/ip']);
    }
    const data=payloads();data.ipbot.ip='';data.ipok.geo.ip='';
    const r=await run(host,'双源','systemLarge',data);
    assert.equal(r.calls.length,2);assert.match(r.text,/未知 IP/);assert.match(r.text,/所有数据源不可用/);
    const single=await run(host,'ipbot.net','systemLarge',data);
    assert.equal(single.calls.length,1);assert.match(single.text,/未知 IP/);
  });
  test(host+': failed seed leaves first failure visible, second self determines displayed IP',async()=>{
    const data=payloads();data.ipok.geo.ip='9.9.9.9';
    const r=await run(host,'双源','systemLarge',data,{fail:['ipbot']});
    assert.match(r.text,/9\.9\.9\.9/);assert.doesNotMatch(r.text,/8\.8\.8\.8/);
    assert.match(r.text,/55/);assert.match(r.text,/不可用/);
    assert.deepEqual(r.calls.map(c=>c.url),['https://api.ipbot.net/api/ip/health','https://ipok.io/api/ip']);
  });
  test(host+': report mismatch fails closed; IPv6 uses unmasked target and masks display only',async()=>{
    const p=payloads();p.ipok.geo.ip='8.8.8.9';
    let r=await run(host,'双源','systemLarge',p);assert.match(r.text,/返回 IP 不一致/);
    if(host==='widget') assert.equal(displayedScore(r),'100'); else assert.match(r.text,/参考均分[ ：]+100/);
    const v6='2001:db8:1234:5678:9abc:def0:1234:5678';
    r=await run(host,'双源','systemLarge',payloads(v6),{mark:true});assert.ok(!r.text.includes(v6));assert.ok(r.text.includes('2001:db8:*'));
    assert.equal(r.calls[0].url,'https://api.ipbot.net/api/ip/health');
    assert.equal(r.calls[1].url,'https://ipok.io/api/ip?ip='+encodeURIComponent(v6));
    r=await run(host,'双源','systemLarge',payloads(),{mark:true});assert.match(r.text,/8\.8\.\*\.\*/);assert.doesNotMatch(r.text,/8\.8\.8\.8/);
    const equivalent=payloads('2001:db8::1');equivalent.ipok.geo.ip='2001:0db8:0:0:0:0:0:1';
    r=await run(host,'双源','systemLarge',equivalent);assert.doesNotMatch(r.text,/不可用/);
  });
  test(host+': unset switches default to both sources and ignore old Source setting',async()=>{
    for(const oldSource of [undefined,'ipok.io','none']) {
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
    const env={SHOW_IPBOT:'false',SHOW_IPOK:'false'};
    for(const family of families) {
      const r=await run(host,'双源',family,payloads(),{env,argument:'SHOW_IPBOT=false;SHOW_IPOK=false'});
      assert.equal(r.calls.length,0);assert.match(r.text,/未启用数据源/);
      if(host==='widget') validate(r.output);
    }
  });
}

for(const family of families) for(const source of combinations) {
  test('widget '+family+' × '+source+': success/partial/all-failure/no-score/IPv6/masked',async()=>{
    const missing=payloads();missing.ipok.risk=null;missing.ipbot.score='invalid';
    for(const [data,opts] of [[payloads(),{}],[payloads(),{fail:['ipbot']}],[payloads(),{fail:ids}],[missing,{}],[payloads('2001:db8:1234:5678:9abc:def0:1234:5678'),{}],[payloads('2001:db8::1'),{mark:true}]]) {
      const r=await run('widget',source,family,data,opts);validate(r.output);
      if(opts.fail?.length===2) assert.match(r.text,/不可用|无评分/);
    }
  });
}
test('home widgets prioritize the aggregate score and IP, then location/network context',async()=>{
  for(const family of ['systemSmall','systemMedium','systemLarge','systemExtraLarge']) for(const source of combinations) {
    const r=await run('widget',source,family);
    const identity=r.output.children[1];
    if(family==='systemSmall') {
      assert.equal(identity.direction,'column');
      assert.equal(identity.children[0].text,source==='ipbot.net'?'100':source==='ipok.io'?'55':'78');
      assert.equal(identity.children[2].text,'8.8.8.8');
      assert.match(identity.children[3].text,/Contract city/);
    } else {
      assert.equal(identity.direction,'row');
      const facts=identity.children[1];
      if(family==='systemMedium') {
        assert.equal(identity.children[0].type,'text');
        assert.equal(identity.children[0].text,source==='ipbot.net'?'100':source==='ipok.io'?'55':'78');
      } else assert.equal(identity.children[0].type,'image');
      assert.equal(facts.children[0].text,'8.8.8.8');
      assert.match(facts.children[1].text,/Contract city/);
      if(family!=='systemMedium') assert.match(facts.children[2].text,/^AS|^未知网络$/);
    }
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
    assert.deepEqual(plain(api.selectSources({SHOW_IPBOT:false})),['ipok']);
    assert.deepEqual(plain(api.selectSources({SHOW_IPOK:' FALSE '})),['ipbot']);
    assert.deepEqual(plain(api.selectSources({SHOW_IPOK:'false',SHOW_IPBOT:'false'})),[]);
    for(const value of [null,undefined,'',' ',NaN,Infinity,true,'garbage']) assert.equal(api.numScore(value),null);
    assert.equal(api.numScore(0),0);assert.equal(api.numScore('0'),0);
    assert.equal(api.ipKey('2001:0db8::1'),api.ipKey('2001:db8:0:0:0:0:0:1'));
    for(const ip of ['','garbage','999.1.1.1','1:2:3','2001:::1','1::2::3']) assert.equal(api.ipKey(ip),'');
    assert.equal(api.flagEmoji('Australia'),'');
    const n=api.normalize('ipbot',payloads().ipbot);const rows=Object.fromEntries(n.rows.map(r=>[r.label,r.value]));
    assert.equal(rows['代理'],'未知');assert.equal(rows['VPN'],'未命中');assert.equal(rows['Tor'],'命中');
    const ipok=api.normalize('ipok',payloads().ipok);const orows=Object.fromEntries(ipok.rows.map(r=>[r.label,r.value]));
    assert.equal(ipok.score,55);assert.equal(ipok.name,'ipok.io');
    assert.equal(orows['DNSBL'],'1/2 命中');assert.equal(orows['风险信号'],'hosting');
    assert.equal(orows['原生性'],'原生');assert.equal(orows['风险参考'],'Contract risk label');assert.equal(orows['评估状态'],'有限');
    assert.equal(api.normalize('ipbot',{ip:'8.8.8.8',score:0}).score,0);
    assert.equal(api.normalize('ipok',{geo:{ip:'8.8.8.8'},risk:0,riskAssessment:{scoreAvailable:true}}).score,100);
    assert.equal(api.normalize('ipok',{geo:{ip:'8.8.8.8'},risk:100,riskAssessment:{scoreAvailable:true}}).score,0);
    assert.equal(api.reportURL('ipbot',''),'https://api.ipbot.net/api/ip/health');
    assert.equal(api.reportURL('ipbot','8.8.8.8'),'https://api.ipbot.net/api/ip/health?ip=8.8.8.8');
    assert.equal(api.reportURL('ipok',''),'https://ipok.io/api/ip');
    assert.equal(api.reportURL('ipok','8.8.8.8'),'https://ipok.io/api/ip?ip=8.8.8.8');
  }
  assert.equal(widgetSource.match(/\/\/ BEGIN SHARED[\s\S]*?\/\/ END SHARED/)[0],panelSource.match(/\/\/ BEGIN SHARED[\s\S]*?\/\/ END SHARED/)[0]);
});
test('modules expose two default-on switches in order, timeout/raw URLs match; 127 unique rules retained',()=>{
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
  assert.ok(yaml.indexOf('match: ipbot.net')<yaml.indexOf('match: ipok.io'));
  assert.ok(sg.indexOf('DOMAIN-SUFFIX,ipbot.net')<sg.indexOf('DOMAIN-SUFFIX,ipok.io'));
  for(const domain of ['ipbot.net','ipok.io']) {assert.ok(yaml.includes('match: '+domain));assert.ok(sg.includes('DOMAIN-SUFFIX,'+domain));}
  for(const [config,file] of [[yaml,'IPCheck-widget.js'],[sg,'IPCheck.js']]) assert.ok(config.includes('https://raw.githubusercontent.com/Likhixang/Egerny/main/js/'+file));
  const rules=fs.readFileSync(new URL('rules/IPCheck.list',root),'utf8');
  const domains=rules.split('\n').filter(l=>l.startsWith('DOMAIN'));
  assert.equal(domains.length,new Set(domains).size);assert.equal(domains.length,129);assert.match(rules,/# 覆盖: 129 个域名/);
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
  assert.deepEqual(calls,['https://api.ipbot.net/api/ip/health','https://ipok.io/api/ip']);
  assert.equal(timers.size,2);
  for(const t of timers) clearTimeout(t);
});

test('IPOK score availability, geo identity and native labels follow the API contract',async()=>{
  for(const api of [wc.api,pc.api]) {
    for(const risk of [null,undefined,'',' ',NaN,Infinity,true,'invalid',-1,101]) {
      assert.equal(api.normalize('ipok',{geo:{ip:'8.8.8.8'},risk,riskAssessment:{scoreAvailable:true}}).score,null);
    }
    for(const available of [undefined,false,null,'true',1]) {
      assert.equal(api.normalize('ipok',{geo:{ip:'8.8.8.8'},risk:10,riskAssessment:{scoreAvailable:available}}).score,null);
    }
    assert.equal(api.normalize('ipok',{geo:{ip:'8.8.8.8'},risk:11}).score,null);
    for(const [risk,score] of [[0,100],[100,0],[11.5,89],['11.5',89]]) {
      assert.equal(api.normalize('ipok',{geo:{ip:'8.8.8.8'},risk,riskAssessment:{scoreAvailable:true}}).score,score);
    }
    for(const [nativeType,label] of [['native','原生'],['broadcast','广播'],['unknown','未知']]) {
      const data=payloads().ipok;data.nativeType=nativeType;
      const n=api.normalize('ipok',data);
      assert.equal(n.rows.find(r=>r.label==='原生性').value,label);
    }
    const data=payloads().ipok;
    Object.assign(data,{ip:'9.9.9.9',country:'Wrong country',city:'Wrong city',asn:'Wrong ASN',org:'Wrong org'});
    const n=api.normalize('ipok',data);
    assert.equal(n.ip,'8.8.8.8');assert.equal(n.countryCode,'US');assert.equal(n.country,'United States');
    assert.equal(n.city,'Contract city');assert.equal(n.asn,'AS15169');assert.equal(n.org,'Contract ASN');
    delete data.geo.city;delete data.geo.asName;
    const regional=api.normalize('ipok',data);assert.equal(regional.city,'Contract region');assert.equal(regional.org,'Contract ISP');
    for(const blocklist of [undefined,{listed:[],checked:0,total:5}]) {
      data.blocklist=blocklist;
      assert.equal(api.normalize('ipok',data).rows.find(r=>r.label==='DNSBL').value,'未知');
    }
    data.blocklist={listed:[],checked:5,total:5};
    assert.equal(api.normalize('ipok',data).rows.find(r=>r.label==='DNSBL').value,'0/5 命中');
  }
  for(const host of ['widget','panel']) {
    const data=payloads();data.ipok.risk=10;data.ipok.riskAssessment.scoreAvailable=false;
    let r=await run(host,'双源','systemLarge',data);
    if(host==='widget') assert.equal(displayedScore(r),'100'); else assert.match(r.text,/参考均分[ ：]+100/);
    assert.doesNotMatch(r.text,/90分/);
    data.ipok.geo.ip='';data.ipok.ip='8.8.8.8';
    r=await run(host,'ipok.io','systemLarge',data);
    assert.match(r.text,/响应缺少有效 IP/);assert.equal(r.calls.length,1);
  }
});
test('IPOK attribution and documented tap URL are present without adding widget rows',async()=>{
  for(const family of families) for(const selection of combinations) {
    const r=await run('widget',selection,family);
    assert.equal(r.output.url,selection==='ipbot.net'?undefined:'https://ipok.io');
    if(selection!=='ipbot.net') assert.match(r.text,/ipok\.io|IPOK/);
  }
});

const fixtureDir=process.env.IPCHECK_FIXTURE_DIR;
test('optional captured LIVE two-source payload replay through both entries (not device/network execution)',{skip:!fixtureDir},async()=>{
  const data=Object.fromEntries(ids.map(id=>[id,JSON.parse(fs.readFileSync(fixtureDir+'/'+id+'.json','utf8'))]));
  assert.equal(data.ipbot.ip,data.ipok.geo.ip,'captured responses must describe one IP');
  assert.equal(data.ipok.risk,11);assert.equal(data.ipok.riskAssessment.scoreAvailable,true);
  for(const api of [wc.api,pc.api]) assert.equal(api.normalize('ipok',data.ipok).score,89);
  const scores=[pc.api.normalize('ipbot',data.ipbot).score,pc.api.normalize('ipok',data.ipok).score].filter(s=>s!==null);
  const expected=Math.round(scores.reduce((a,b)=>a+b,0)/scores.length);
  for(const host of ['widget','panel']) for(const source of combinations) {
    const r=await run(host,source,'systemLarge',data);
    assert.doesNotMatch(r.text,/不可用/);
    if(source==='双源') assert.ok(r.text.includes(String(expected)));
    if(host==='widget') validate(r.output);
  }
  for(const file of ['ipok-ipv6.json','ipok-self.json']) {
    const captured=JSON.parse(fs.readFileSync(fixtureDir+'/'+file,'utf8'));
    for(const api of [wc.api,pc.api]) {
      const n=api.normalize('ipok',captured);
      assert.equal(n.ip,captured.geo.ip);assert.equal(n.countryCode,captured.geo.countryCode);
      assert.equal(n.asn,captured.geo.asn);assert.equal(n.org,captured.geo.asName || captured.geo.isp);
      if(file==='ipok-ipv6.json') {
        assert.equal(captured.risk,10);assert.equal(captured.riskAssessment.scoreAvailable,false);assert.equal(n.score,null);
      }
    }
    for(const host of ['widget','panel']) {
      const r=await run(host,'ipok.io','systemLarge',{ipok:captured});
      assert.equal(r.calls.length,1);assert.equal(r.calls[0].url,'https://ipok.io/api/ip');
      assert.doesNotMatch(r.text,/不可用/);assert.ok(r.text.includes(captured.geo.ip));
      if(file==='ipok-ipv6.json') assert.match(r.text,/无评分/);
      if(host==='widget') validate(r.output);
    }
  }
});
