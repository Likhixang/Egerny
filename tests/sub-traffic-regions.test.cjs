const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../js/sub-traffic.js'), 'utf8');
const load = new Function('Date', '"use strict";\n' + source.replace(/export\s+default\s+/, 'const widgetMain = ') + '\nreturn {parseNodes, buildRegionalTargets, measureRegions};');
const { parseNodes, buildRegionalTargets } = load(Date);
const b64 = value => Buffer.from(value, 'utf8').toString('base64url');

test('UTF-8/base64：顺序不按协议重排，只计数不猜测未实现的分享协议', () => {
  const payload = [
    'hy2://a%3Ab@x.example:443?sni=host&obfs=salamander&obfs-password=p#🇸🇬 新加坡 1',
    'vmess://opaque',
    `ss://${b64('aes-128-gcm:口,令')}@[2001:db8::1]:1234/?plugin=obfs-local%3Bobfs%3Dhttp#%E9%A6%99%E6%B8%AF`,
    `ss://${b64('aes-256-gcm:100%对@x.example:443')}#HK02`,
    'trojan://p%40ss@x.example:443?type=ws&path=%2Fchat&host=ws.example&allowInsecure=1#Tokyo',
    'socks5://a%3Ab:p%3Aq@x.example:1080#台北',
    'socks://x.example:1080#Paris',
    'https://u:p@x.example:8443#美国', 'http://user@x.example:8080#首尔', 'https://x.example:443/news',
  ].join('\r\n');
  const plain = parseNodes(payload);
  assert.deepEqual(parseNodes(b64(payload).match(/.{1,37}/g).join('\n')), plain);
  assert.equal(plain.nodeCount, 9);
  assert.deepEqual(plain.nodes.map(n => n.name), ['🇸🇬 新加坡 1', '香港', 'HK02', 'Tokyo', '台北', 'Paris', '美国', '首尔']);
  assert.deepEqual(plain.nodes.map(n => n.descriptor), [
    'hysteria2, x.example, 443, password=a:b, sni=host, salamander-password=p',
    'ss, [2001:db8::1], 1234, encrypt-method=aes-128-gcm, password="口,令", obfs=http',
    'ss, x.example, 443, encrypt-method=aes-256-gcm, password=100%对',
    'trojan, x.example, 443, password=p@ss, skip-cert-verify=true, ws=true, ws-path=/chat, ws-headers=Host:ws.example',
    'socks5, x.example, 1080, username=a:b, password=p:q', 'socks5, x.example, 1080',
    'https, x.example, 8443, u, p', 'http, x.example, 8080, user, ',
  ]);
});

test('VLESS 与 VMess 通过已导入的同名策略测速，不猜描述符', () => {
  const body = 'vless://id@jp.invalid:443#JP01\nvmess://' + b64(JSON.stringify({ps:'香港02'}));
  const targets = buildRegionalTargets({}, parseNodes(body).nodes);
  assert.deepEqual(targets,[{region:'日本', policy:'JP01'}, {region:'香港', policy:'香港02'}]);
});

test('Surge 描述符保持协议；未知格式、网页、坏行不污染后续节点', () => {
  const types = 'ss ssr vmess vless trojan snell tuic hysteria hysteria2 anytls socks5 socks5-tls http https'.split(' ');
  const descriptors = types.map(t => `${t}, x.example, 443, option=value`);
  const parsed = parseNodes(descriptors.map((d, i) => `HK${i} = ${d}`).join('\r\n'));
  assert.deepEqual(parsed.nodes.map(n => n.descriptor), descriptors);
  assert.equal(parsed.nodeCount, types.length);
  assert.deepEqual(parseNodes('abc==='), { nodes: [], nodeCount: 0 });
  const { nodes } = parseNodes('trojan://bad%@x:1#HK\nsocks://x:65536#JP\nhttps://page\n; HK = http, host, 80\nsocks://x:1080');
  assert.equal(nodes.length, 1);
  assert.deepEqual(buildRegionalTargets({}, nodes), []);
});

test('Clash 仅取 proxies 本级名称，保留策略字符串，不误取组名 / 嵌套名称', () => {
  const yaml = `proxies: # installed names only
  - {name: "HK01, #1", type: ss, password: never-display}
  - type: vmess
    opts:
      name: US-bogus
    name: 'Tokyo ''2''' # remark
  - name: 新加坡 03 # remark
proxy-groups:
  - name: Paris
`;
  const parsed = parseNodes(yaml);
  assert.equal(parsed.nodeCount, 3);
  assert.deepEqual(parsed.nodes.map(n => n.name), ['HK01, #1', "Tokyo '2'", '新加坡 03']);
  assert.deepEqual(parsed.nodes.map(n => n.policy), parsed.nodes.map(n => n.name));
  assert.deepEqual(buildRegionalTargets({}, parsed.nodes).map(t => t.region), ['香港', '日本', '新加坡']);
});

test('地区按首次可用节点排序去重；策略表优先，其次旧地区名，通用策略退回自动', () => {
  const nodes = ['AUSpicious', '🇯🇵 1', 'HK01', '香港 2', 'Tokyo 3', 'Los Angeles', '台北', 'SIN-01'].map(name => ({ name, policy: name }));
  nodes.unshift({ name: 'HK00' });
  const auto = buildRegionalTargets({ policyName: 'Auto-Select' }, nodes);
  assert.deepEqual(auto.map(t => t.region), ['日本', '香港', '美国', '台湾', '新加坡']);
  assert.equal(auto[1].policy, 'HK01');
  assert.deepEqual(buildRegionalTargets({ policyName: '香港专线' }, nodes), [{ region: '香港', policy: '香港专线' }]);
  assert.deepEqual(buildRegionalTargets({ regionPolicies: '{"SG":"A","HK":"B"}', policyName: 'JP01' }, nodes), [{ region: '新加坡', policy: 'A' }, { region: '香港', policy: 'B' }]);
  for (const regionPolicies of ['{}', '{', '[]', 'null', { HK: 'A' }, '{"HK":""}', '{"bad region":"x"}', '{"HK":1}', '{"HK":"x","香港":"y"}']) {
    assert.deepEqual(buildRegionalTargets({ regionPolicies, policyName: 'JP01' }, nodes), []);
  }
  assert.deepEqual(buildRegionalTargets(null, nodes), []);
  assert.deepEqual(buildRegionalTargets({}, []), []);
});

test('订阅节点在 HTTP 边界使用完整 Surge 行；命名策略保持原名', async () => {
  const { measureRegions } = load(Date);
  const { nodes } = parseNodes('香港 1 = socks5, localhost, 1080\ntrojan://example@localhost:443#JP02');
  const targets = buildRegionalTargets({}, nodes);
  const options = [];
  const ctx = { http: { async get(url, opts) {
    options.push(opts);
    if (!/^.+?\s*?=\s*?.+?\s*?,.+?/.test(opts.policyDescriptor)) throw new Error('invalid policy descriptor');
    return {status:204};
  } } };
  const rows = await measureRegions(ctx,{testUrl:'https://example.invalid'},targets);
  assert.deepEqual(rows.map(r => r.status),['ok','ok']);
  assert.ok(options.every(o => !('policy' in o)));
  assert.match(options[0].policyDescriptor,/ = socks5, localhost, 1080$/);
  assert.match(options[1].policyDescriptor,/ = trojan, localhost, 443, password=example$/);
});

test('ctx.http：每次恰有一个指定路由，结果有序，只接受 2xx，不回显凭据', async () => {
  let now = 100, calls = [];
  const { measureRegions } = load({ now: () => now });
  const descriptor = 'trojan, x.example, 443, password=never-display';
  const cfg = { testUrl: 'https://probe.example/ping' };
  const ctx = { http: { get: async (url, opts) => {
    calls.push({ url, opts });
    assert.ok(opts.timeout > 0 && opts.timeout <= 10000);
    assert.equal(opts.redirect, 'manual'); assert.equal(opts.credentials, 'omit');
    assert.notEqual('policy' in opts, 'policyDescriptor' in opts);
    if (opts.policy === 'timeout-policy') throw Object.assign(new Error('never-display'), { code: 'ETIMEDOUT' });
    if (opts.policy === 'missing') throw new Error('unknown policy never-display');
    if (opts.policy === 'redirect') return { status: 302 };
    if (opts.policy === 'denied') return { status: 403 };
    if (opts.policy === 'zero') return { status: 0 };
    now += 17; return { status: 204 };
  } } };
  const rows = await measureRegions(ctx, cfg, [
    { region: 'HK', descriptor }, { region: 'GB' }, { region: 'JP', policy: 'timeout-policy' },
    { region: 'SG', policy: 'missing' }, { region: 'TW', policy: 'redirect' }, { region: 'US', policy: 'denied' },
    { region: 'MO', policy: 'zero' }, { region: 'KR', policy: ' ', descriptor }, { region: descriptor, policy: 'x' },
  ]);
  assert.deepEqual(rows, [
    { region: 'HK', ms: 17, status: 'ok' }, { region: 'JP', ms: null, status: 'timeout' },
    ...['策略错误','HTTP 302','HTTP 403'].map((reason,i) => ({region:['SG','TW','US'][i], ms:null, status:'failed', reason})),
    {region:'MO', ms:null, status:'failed'},
  ]);
  assert.equal(calls.length, 6); assert.equal(calls[0].opts.policyDescriptor, `Widget-HK = ${descriptor}`);
  assert.ok(calls.every(c => c.url === cfg.testUrl));
  assert.equal(calls[2].opts.policy, 'missing');
  for (const targets of [[], [null, { region: 'HK' }, { region: 'JP', policy: ' ' }]]) assert.deepEqual(await measureRegions(ctx, cfg, targets), []);
  for (const testUrl of ['', 'bad', 'file:///local']) assert.deepEqual(await measureRegions(ctx, { testUrl }, [{ region: 'HK', descriptor }]), []);
  assert.equal(calls.length, 6);
});
