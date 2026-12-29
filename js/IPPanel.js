const trigger = /^http:\/\/api\.ipinfo\.io\/lite\/([^/?#]+)\?egern=ip-panel$/;
const api = 'https://api.ipinfo.io/lite/';
const stateKey = 'ippanel-policy-state';
const snapshotMs = 30 * 60 * 1000;
const repeatMs = 30 * 1000;

function panel(ctx, body) {
  return ctx.respond({
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
    body,
  });
}

function ipv4(ip) {
  const octets = ip.split('.');
  return octets.length === 4 && octets.every((n) => /^(0|[1-9]\d{0,2})$/.test(n) && +n <= 255)
    ? octets.map(Number) : null;
}

// Compare IPv6 addresses independently of compression, case and IPv4 suffix notation.
function ipKey(ip) {
  if (typeof ip !== 'string') return '';
  if (ipv4(ip)) return ip;
  if (!ip.includes(':') || !/^[\da-f:.]+$/i.test(ip)) return '';
  if (ip.includes('.')) {
    const end = ip.lastIndexOf(':');
    const octets = ipv4(ip.slice(end + 1));
    if (!octets) return '';
    const [a, b, c, d] = octets;
    ip = `${ip.slice(0, end + 1)}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
  }
  const halves = ip.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length > 2 || (halves.length === 1 ? missing !== 0 : missing < 1) ||
      ![...left, ...right].every((part) => /^[\da-f]{1,4}$/i.test(part))) return '';
  return [...left, ...Array(missing).fill('0'), ...right].map((part) => parseInt(part, 16).toString(16)).join(':');
}

async function lookup(ctx, token, target, policy) {
  const started = Date.now();
  const result = (fields) => ({ policy, elapsed: Date.now() - started, ...fields });
  try {
    const response = await ctx.http.get(api + target, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Cache-Control': 'no-cache' },
      timeout: 6000,
      redirect: 'error',
      credentials: 'omit',
      ...(policy ? { policy } : {}),
    });
    if (response.status === 401 || response.status === 403) return result({ error: '认证失败' });
    if (response.status !== 200) return result({ error: `HTTP ${response.status}` });
    const data = await response.json();
    const key = ipKey(data?.ip);
    if (!key) return result({ error: '未返回有效 IP' });
    if (target !== 'me' && key !== ipKey(target)) return result({ error: '返回 IP 与查询不符' });
    return result({ key, data });
  } catch (error) {
    const message = String(error?.message ?? '');
    if (/timeout|timed out|deadline/i.test(message)) return result({ error: '连接超时' });
    if (/dns|resolve|lookup/i.test(message)) return result({ error: '域名解析失败' });
    return result({ error: '请求或解析失败' });
  }
}

function loadState(ctx) {
  try { return ctx.storage?.getJSON(stateKey) ?? {}; } catch { return {}; }
}

function chooseGroups(entryKey, probes, state, now) {
  const working = probes.filter((probe) => probe.key);
  const exact = working.filter((probe) => probe.key === entryKey);
  if (exact.length) return { mode: '入口 IP 匹配', groups: exact };

  const previous = new Map(state.snapshot ?? []);
  const changed = !state.at || now - state.at > snapshotMs ? [] : working.filter((probe) => {
    const old = previous.get(probe.policy);
    return old && old !== probe.key;
  });
  const distinct = new Set(changed.map((probe) => probe.key));
  if (distinct.size > 1) return { mode: '多个出口同时变化', conflicts: changed };
  if (changed.length) return { mode: '按出口变化匹配', groups: changed };

  const last = state.last;
  if (last?.entry === entryKey && now - last.at <= repeatMs) {
    const repeated = working.filter((probe) => last.policies.includes(probe.policy) && probe.key === last.exit);
    if (repeated.length) return { mode: '沿用最近匹配', groups: repeated };
  }
  return { mode: working.length ? '未匹配' : '未测得出口' };
}

function saveState(ctx, entry, probes, selected, state, now) {
  let last;
  if (selected.mode === '沿用最近匹配') {
    last = state.last;
  } else if (selected.groups) {
    last = { entry, exit: selected.groups[0].key, policies: selected.groups.map((probe) => probe.policy), at: now };
  }
  const snapshot = probes.filter((probe) => probe.key).map((probe) => [probe.policy, probe.key]);
  try { ctx.storage?.setJSON(stateKey, { at: now, snapshot, last }); } catch {}
}

function addAddress(body, label, address, data) {
  body[`${label} IP`] = address;
  if (!data) return;
  const country = [data.country, data.country_code].filter(Boolean).join(' · ');
  if (country) body[`${label}归属`] = country;
  for (const [field, key] of [['大洲', 'continent'], [' ASN', 'asn'], [' AS 组织', 'as_name'], [' AS 域名', 'as_domain']]) {
    if (typeof data[key] === 'string' && data[key]) body[label + field] = data[key];
  }
}

export default async function (ctx) {
  const match = trigger.exec(ctx.request.url);
  if (ctx.request.method !== 'GET' || !match) return;
  const started = Date.now();
  const token = (ctx.env?.IPINFO_TOKEN ?? '').trim();
  if (!token) return panel(ctx, { '提示': '请在模块设置中填写你自己的 IPinfo Token。' });

  let ip = '';
  try { ip = decodeURIComponent(match[1]).replace(/^\[([\da-f:.]+)\]$/i, '$1'); } catch {}
  const entryKey = ipKey(ip);
  if (!entryKey) return panel(ctx, { '提示': '未取得有效的节点 IP，请检查「IP 信息 URL」。' });

  const policies = [...new Set((ctx.env?.GROUPS ?? '').split(/[,，\n]+/).map((name) => name.trim()).filter(Boolean))].slice(0, 8);
  const [entry, ...probes] = await Promise.all([
    lookup(ctx, token, ip),
    ...policies.map((policy) => lookup(ctx, token, 'me', policy)),
  ]);
  const state = policies.length ? loadState(ctx) : {};
  const now = Date.now();
  const selected = policies.length ? chooseGroups(entryKey, probes, state, now) : { mode: '未配置策略组' };
  if (policies.length && probes.some((probe) => probe.key)) saveState(ctx, entryKey, probes, selected, state, now);

  const body = {};
  const exit = selected.groups?.[0];
  if (exit) body['策略组'] = selected.groups.map((probe) => probe.policy).join(' / ');
  addAddress(body, '入口', ip, entry.key === entryKey ? entry.data : null);
  if (exit) {
    addAddress(body, '出口', exit.data.ip, exit.data);
    if (selected.mode !== '入口 IP 匹配') body['匹配方式'] = selected.mode;
  }
  if (entry.error === '认证失败' && !probes.some((probe) => probe.key)) {
    body['提示'] = '认证失败，请检查模块设置中的 IPinfo Token。';
  } else {
    if (!entry.data) body['入口查询'] = entry.error;
    if (!policies.length) body['提示'] = '请在模块设置中填写要查询的手动选择策略组。';
    else if (selected.conflicts) {
      body['冲突策略组'] = selected.conflicts.map((probe) => probe.policy).join(' / ');
      body['提示'] = '多个策略组的出口同时变化，请只切换一个策略组后重试。';
    } else if (!exit) {
      body['提示'] = selected.mode === '未测得出口'
        ? '未测得策略组出口，请检查组名和节点连通性。'
        : '未匹配到出口。首次查看会记录当前出口；请切到目标节点后再打开 IP 信息。';
    }
  }
  if (/^(true|开启|1)$/i.test(ctx.env?.DEBUG ?? '')) {
    const detail = probes.map((probe) => `${probe.policy}：${probe.data?.ip ?? probe.error}（${probe.elapsed} ms）`);
    body['调试'] = [`${selected.mode} · ${Date.now() - started} ms`, `入口查询：${entry.error ?? '成功'}（${entry.elapsed} ms）`, ...detail].join('\n');
  }
  return panel(ctx, body);
}
