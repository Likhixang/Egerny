const trigger = /^http:\/\/api\.ipinfo\.io\/lite\/([^/?#]+)\?egern=ip-panel$/;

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

export default async function (ctx) {
  const match = trigger.exec(ctx.request.url);
  if (ctx.request.method !== 'GET' || !match) return;

  const token = (ctx.env?.IPINFO_TOKEN ?? '').trim();
  if (!token) return panel(ctx, { '提示': '请在模块设置中填写你自己的 IPinfo Token。' });

  let ip;
  try {
    ip = decodeURIComponent(match[1]).replace(/^\[([\da-f:.]+)\]$/i, '$1');
  } catch {
    return panel(ctx, { '提示': '未取得有效的节点 IP，请检查「IP 信息 URL」。' });
  }
  if (!/^(?:\d{1,3}(?:\.\d{1,3}){3}|(?=[\da-f.]*:)[\da-f:.]{2,45})$/i.test(ip)) {
    return panel(ctx, { '提示': '未取得有效的节点 IP，请检查「IP 信息 URL」。' });
  }

  try {
    const response = await ctx.http.get(`https://api.ipinfo.io/lite/${ip}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      timeout: 6000,
      redirect: 'error',
    });
    if (response.status === 401 || response.status === 403) {
      return panel(ctx, { '提示': '认证失败，请检查模块设置中的 IPinfo Token。' });
    }
    if (response.status !== 200) {
      return panel(ctx, { '提示': `IPinfo Lite 查询失败（HTTP ${response.status}）。` });
    }

    const data = await response.json();
    if (typeof data?.ip !== 'string' || !data.ip) {
      return panel(ctx, { '提示': 'IPinfo Lite 未返回 IP 信息。' });
    }
    const body = { 'IP 地址': data.ip };
    for (const [label, key] of [
      ['国家/地区', 'country'],
      ['国家/地区代码', 'country_code'],
      ['大洲', 'continent'],
      ['ASN', 'asn'],
      ['AS 组织', 'as_name'],
      ['AS 域名', 'as_domain'],
    ]) {
      if (typeof data[key] === 'string' && data[key]) body[label] = data[key];
    }
    return panel(ctx, body);
  } catch {
    return panel(ctx, { '提示': '无法获取 IPinfo Lite 数据，请稍后重试。' });
  }
}
