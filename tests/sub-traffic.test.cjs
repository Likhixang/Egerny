const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../js/sub-traffic.js'), 'utf8');
const context = vm.createContext({ console, Date, URL, JSON, Math, Promise, setTimeout, clearTimeout, encodeURIComponent, decodeURIComponent, RegExp, String, Number, Object, Array, Error });
vm.runInContext(
  source.replace('export default async function (ctx)', 'async function main(ctx)') +
    `\nglobalThis.api = {
      main, readConfig, parseUserInfo, parseBodyInfo, applyPlanTotal,
      surgeNodesFromText, urisFromText, countNodes, descriptorFromUri, nodesFromUris,
      buildTargets, measureTargets, renderSmall, renderMedium, renderLarge, renderLock,
      fmtBytes, fmtMs, nextReset, pctLeft, trafficStatus, dailyBudget, forecast
    };`,
  context
);
const api = context.api;

const TEST_URL = 'https://www.google.com/generate_204';

// 只用于契约 / 回归测试的构造响应，不声称已联机实测
function makeCtx({ env = {}, family = 'systemMedium', subResponse, latencyMs = {}, failUrls = [], storage = new Map() } = {}) {
  const calls = [];
  const http = {
    get: async (url, options = {}) => {
      calls.push({ url, options });
      if (url.startsWith('http://sub.test')) {
        if (typeof subResponse === 'function') return subResponse(options);
        return subResponse;
      }
      // 测速请求：按配置的真实毫秒数等待，模拟建连 + 请求往返
      // 目标可能是策略名（policy）或描述符（policyDescriptor），两者都按子串匹配延迟表
      const label = options.policy || options.policyDescriptor || 'default';
      if (failUrls.some(name => label === name || label.indexOf(name) >= 0)) throw new Error('connect timeout');
      const matched = Object.keys(latencyMs).find(name => label === name || label.indexOf(name) >= 0);
      const ms = matched != null ? latencyMs[matched] : 120;
      await new Promise(resolve => setTimeout(resolve, ms));
      return { status: 204, headers: { get: () => null }, text: async () => '' };
    },
  };
  return {
    env,
    widgetFamily: family,
    calls,
    http,
    storage: {
      getJSON: key => (storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : null),
      setJSON: (key, value) => storage.set(key, JSON.parse(JSON.stringify(value))),
    },
  };
}

function response({ headers = {}, body = '', status = 200 }) {
  return {
    status,
    headers: { get: name => headers[String(name).toLowerCase()] || null },
    text: async () => body,
  };
}

function flatten(node) {
  const parts = [String(node.text == null ? '' : node.text)];
  (node.children || []).forEach(child => parts.push(flatten(child)));
  return parts.join(' ');
}

test('解析 Subscription-Userinfo，total=0 视为不限量', () => {
  const info = api.parseUserInfo('upload=100; download=200; total=1000; expire=1700000000');
  assert.equal(info.upload, 100);
  assert.equal(info.download, 200);
  assert.equal(info.used, 300);
  assert.equal(info.remaining, 700);
  assert.equal(info.unlimited, false);
  assert.equal(info.expireAt, 1700000000000);

  const unlimited = api.parseUserInfo('upload=1; download=2; total=0; expire=0');
  assert.equal(unlimited.unlimited, true);
  assert.equal(unlimited.remaining, Infinity);

  assert.equal(api.parseUserInfo('upload=1'), null);
});

test('Env 里填 TOTAL_GB 时以它为准，并反推已用', () => {
  const traffic = api.parseUserInfo('upload=0; download=1073741824; total=10737418240; expire=0');
  const applied = api.applyPlanTotal({ planGB: 20 }, traffic);
  assert.equal(applied.total, 20 * 1024 ** 3);
  assert.equal(applied.used, 1073741824);
  assert.equal(applied.remaining, 20 * 1024 ** 3 - 1073741824);
  assert.equal(applied.unlimited, false);
});

test('Surge 格式节点行可直接作为策略描述符', () => {
  const text = [
    '[Proxy]',
    '香港 01 = ss, hk.example.com, 8388, encrypt-method=aes-128-gcm, password=pw1',
    '日本 02 = trojan, jp.example.com, 443, password=pw2, sni=jp.example.com',
    'Direct = direct',
  ].join('\n');
  const nodes = api.surgeNodesFromText(text);
  assert.equal(nodes.length, 2);
  assert.equal(nodes[0].name, '香港 01');
  assert.equal(nodes[0].descriptor, 'ss, hk.example.com, 8388, encrypt-method=aes-128-gcm, password=pw1');
  assert.equal(nodes[1].descriptor, 'trojan, jp.example.com, 443, password=pw2, sni=jp.example.com');
});

test('URI 列表转换：ss / trojan / hysteria2 / socks5 可转，vmess 跳过', () => {
  const b64 = Buffer.from('aes-128-gcm:pw1').toString('base64').replace(/=+$/, '');
  const uris = [
    `ss://${b64}@hk.example.com:8388#HK`,
    'trojan://pw2@jp.example.com:443?sni=jp.example.com#JP',
    'hysteria2://pw3@us.example.com:443?sni=us.example.com&insecure=1#US',
    'socks5://user:pass@sg.example.com:1080#SG',
    'vmess://eyJhZGQiOiJ4In0=',
  ];
  const nodes = api.nodesFromUris(uris);
  const descriptors = nodes.map(n => n.descriptor);

  assert.ok(descriptors.some(d => d.startsWith('ss, hk.example.com, 8388') && d.includes('encrypt-method=aes-128-gcm') && d.includes('password=pw1')));
  assert.ok(descriptors.some(d => d === 'trojan, jp.example.com, 443, password=pw2, sni=jp.example.com'));
  assert.ok(descriptors.some(d => d.startsWith('hysteria2, us.example.com, 443') && d.includes('skip-cert-verify=true')));
  assert.ok(descriptors.some(d => d === 'socks5, sg.example.com, 1080, username=user, password=pass'));
  assert.equal(descriptors.filter(d => d.indexOf('vmess') === 0).length, 0);
});

test('整段 base64 订阅正文可解码出 URI', () => {
  const inner = 'trojan://pw@jp.example.com:443#JP\nsocks5://u:p@sg.example.com:1080#SG';
  const encoded = Buffer.from(inner).toString('base64');
  const uris = api.urisFromText(encoded);
  assert.equal(uris.length, 2);
});

test('测速目标优先级：POLICY_NAME > 订阅节点 > 默认路由', () => {
  const withPolicy = api.buildTargets({ policyName: 'Proxy', sample: 3 }, { nodes: [{ name: 'a', descriptor: 'ss, h, 1, encrypt-method=x, password=y' }] });
  assert.equal(withPolicy.mode, 'policy');
  assert.equal(withPolicy.targets[0].policy, 'Proxy');

  const withNodes = api.buildTargets({ policyName: '', sample: 1 }, { nodes: [{ name: 'a', descriptor: 'ss, h, 1, encrypt-method=x, password=y' }, { name: 'b', descriptor: 'ss, h, 2, encrypt-method=x, password=y' }] });
  assert.equal(withNodes.mode, 'nodes');
  assert.equal(withNodes.targets.length, 1);
  assert.equal(withNodes.targets[0].descriptor, 'ss, h, 1, encrypt-method=x, password=y');

  const fallback = api.buildTargets({ policyName: '', sample: 6 }, { nodes: [] });
  assert.equal(fallback.mode, 'default');
  assert.equal(fallback.targets.length, 1);
  assert.equal(fallback.targets[0].descriptor, undefined);
});

test('测速：并发探测、失败目标标失败、结果按延迟升序', async () => {
  const cfg = { testUrl: TEST_URL };
  const ctx = makeCtx({ latencyMs: { A: 300, B: 80, C: 200 }, failUrls: ['C'] });
  const result = await api.measureTargets(ctx, cfg, [
    { name: 'A', policy: 'A' },
    { name: 'B', policy: 'B' },
    { name: 'C', policy: 'C' },
  ]);

  assert.equal(result.ok, true);
  assert.ok(result.best >= 80 && result.best < 100, `best=${result.best}`);
  assert.ok(result.worst >= 300 && result.worst < 330, `worst=${result.worst}`);
  assert.equal(result.successCount, 2);
  assert.equal(result.totalCount, 3);
  assert.equal(result.rows[0].name, 'B');
  assert.equal(result.rows[1].name, 'A');
  assert.equal(result.rows[2].ms, null);
  assert.equal(result.rows[2].name, 'C');

  // 每个目标都带测试 URL，且 policy 参数被透传
  assert.ok(ctx.calls.every(call => call.url.startsWith(TEST_URL)));
  assert.ok(ctx.calls.some(call => call.options.policy === 'B'));
});

test('测速：全部失败时 ok=false 并保留错误信息', async () => {
  const ctx = makeCtx({ failUrls: ['A'] });
  const result = await api.measureTargets(ctx, { testUrl: TEST_URL }, [{ name: 'A', policy: 'A' }]);
  assert.equal(result.ok, false);
  assert.equal(result.best, null);
  assert.match(result.error, /connect timeout/);
});

test('测速：descriptor 目标通过 policyDescriptor 传参', async () => {
  const ctx = makeCtx({ latencyMs: { desc: 90 } });
  await api.measureTargets(ctx, { testUrl: TEST_URL }, [{ name: 'n1', descriptor: 'ss, h, 1, encrypt-method=x, password=y' }]);
  assert.equal(ctx.calls[0].options.policyDescriptor, 'ss, h, 1, encrypt-method=x, password=y');
  assert.equal(ctx.calls[0].options.policy, undefined);
});

test('小号渲染包含流量与延迟数值', async () => {
  const ctx = makeCtx({
    env: { SUB_URL: 'http://sub.test/sub', SUB_NAME: '机场A', LATENCY_TEST_URL: TEST_URL },
    family: 'systemSmall',
    subResponse: response({
      headers: { 'subscription-userinfo': 'upload=1073741824; download=2147483648; total=107374182400; expire=1893456000' },
      body: '香港 01 = ss, hk.example.com, 8388, encrypt-method=aes-128-gcm, password=pw1',
    }),
    latencyMs: { 'hk.example.com': 128 },
  });

  const widget = await api.main(ctx);
  const text = flatten(widget);
  assert.match(text, /机场A/);
  assert.match(text, /1[23]\d ms/);
  assert.match(text, /剩余流量/);
  assert.equal(widget.type, 'widget');
});

test('中号渲染展示最佳 / 平均 / 成功数', async () => {
  const ctx = makeCtx({
    env: { SUB_URL: 'http://sub.test/sub', LATENCY_TEST_URL: TEST_URL, LATENCY_SAMPLE_COUNT: '2' },
    family: 'systemMedium',
    subResponse: response({
      headers: { 'subscription-userinfo': 'upload=0; download=0; total=1073741824; expire=1893456000' },
      body: 'A = ss, a.example.com, 1, encrypt-method=aes-128-gcm, password=p\nB = ss, b.example.com, 2, encrypt-method=aes-128-gcm, password=p',
    }),
    latencyMs: { 'a.example.com': 90, 'b.example.com': 260 },
  });

  const widget = await api.main(ctx);
  const text = flatten(widget);
  assert.match(text, /8\d ms|9\d ms/);
  assert.match(text, /平均 1[67]\d ms/);
  assert.match(text, /2\/2/);
});

test('POLICY_NAME 指定时只测该策略', async () => {
  const ctx = makeCtx({
    env: { SUB_URL: 'http://sub.test/sub', POLICY_NAME: 'Proxy', LATENCY_TEST_URL: TEST_URL },
    subResponse: response({
      headers: { 'subscription-userinfo': 'upload=0; download=0; total=1073741824; expire=1893456000' },
      body: 'A = ss, a.example.com, 1, encrypt-method=aes-128-gcm, password=p',
    }),
    latencyMs: { Proxy: 66 },
  });

  const widget = await api.main(ctx);
  assert.match(flatten(widget), /6\d ms|7\d ms/);
  const probes = ctx.calls.filter(call => call.url.startsWith(TEST_URL));
  assert.equal(probes.length, 1);
  assert.equal(probes[0].options.policy, 'Proxy');
});

test('未配置订阅链接时给出提示而不发请求', async () => {
  const ctx = makeCtx({ env: {}, family: 'systemSmall' });
  const widget = await api.main(ctx);
  assert.match(flatten(widget), /等待订阅地址/);
  assert.equal(ctx.calls.length, 0);
});

test('订阅请求失败且无缓存时如实报错', async () => {
  const ctx = makeCtx({
    env: { SUB_URL: 'http://sub.test/sub', LATENCY_TEST_URL: TEST_URL },
    subResponse: () => {
      throw new Error('network unreachable');
    },
  });
  const widget = await api.main(ctx);
  assert.match(flatten(widget), /无法读取订阅/);
});

test('订阅失败但有缓存时走缓存并标注', async () => {
  const storage = new Map();
  const okCtx = makeCtx({
    env: { SUB_URL: 'http://sub.test/sub', LATENCY_TEST_URL: TEST_URL },
    subResponse: response({
      headers: { 'subscription-userinfo': 'upload=0; download=0; total=1073741824; expire=1893456000' },
      body: 'A = ss, a.example.com, 1, encrypt-method=aes-128-gcm, password=p',
    }),
    storage,
  });
  await api.main(okCtx);

  const failCtx = makeCtx({
    env: { SUB_URL: 'http://sub.test/sub', LATENCY_TEST_URL: TEST_URL },
    subResponse: () => {
      throw new Error('boom');
    },
    storage,
  });
  const widget = await api.main(failCtx);
  const text = flatten(widget);
  assert.match(text, /1\.0 GB/);
  assert.match(text, /缓存/);
});

test('锁屏三种尺寸都能渲染', async () => {
  for (const family of ['accessoryInline', 'accessoryCircular', 'accessoryRectangular']) {
    const ctx = makeCtx({
      env: { SUB_URL: 'http://sub.test/sub', LATENCY_TEST_URL: TEST_URL },
      family,
      subResponse: response({
        headers: { 'subscription-userinfo': 'upload=0; download=536870912; total=1073741824; expire=1893456000' },
        body: 'A = ss, a.example.com, 1, encrypt-method=aes-128-gcm, password=p',
      }),
      latencyMs: { A: 150 },
    });
    const widget = await api.main(ctx);
    assert.equal(widget.type, 'widget');
    assert.ok(flatten(widget).length > 0);
  }
});

test('大号渲染节点明细', async () => {
  const ctx = makeCtx({
    env: { SUB_URL: 'http://sub.test/sub', LATENCY_TEST_URL: TEST_URL, LATENCY_SAMPLE_COUNT: '3' },
    family: 'systemLarge',
    subResponse: response({
      headers: { 'subscription-userinfo': 'upload=0; download=0; total=10737418240; expire=1893456000' },
      body: [
        'A = ss, a.example.com, 1, encrypt-method=aes-128-gcm, password=p',
        'B = ss, b.example.com, 2, encrypt-method=aes-128-gcm, password=p',
        'C = ss, c.example.com, 3, encrypt-method=aes-128-gcm, password=p',
      ].join('\n'),
    }),
    latencyMs: { 'a.example.com': 100, 'b.example.com': 220, 'c.example.com': 380 },
  });

  const widget = await api.main(ctx);
  const text = flatten(widget);
  assert.match(text, /9\d ms|10\d ms/);
  assert.match(text, /最差 3[78]\d ms/);
  assert.match(text, /C/);
});

test('重置日与到期倒计时计算', () => {
  const reset = api.nextReset('31');
  assert.ok(reset === null || typeof reset.days === 'number');
  assert.equal(api.nextReset(''), null);
  assert.equal(api.nextReset('永久'), null);
  assert.equal(api.nextReset('0'), null);
});

test('字节与延迟格式化', () => {
  assert.equal(api.fmtBytes(0), '0 B');
  assert.equal(api.fmtBytes(1073741824), '1.0 GB');
  assert.equal(api.fmtBytes(Infinity), '∞');
  assert.equal(api.fmtMs(150), '150 ms');
  assert.equal(api.fmtMs(1500), '1.50 s');
  assert.equal(api.fmtMs(null), '--');
});
