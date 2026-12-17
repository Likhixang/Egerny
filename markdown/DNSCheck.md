# DNSCheck 小组件

模块：<https://raw.githubusercontent.com/Likhixang/Egerny/main/sgmodule/DNSCheck.yaml>

在 Egern「工具 → 模块」添加模块 URL，进入模块 Env 设置各站用户名 / 邮箱和密码，再到小组件画廊选择 `DNSCheck`。DNSForge 当前协议版本为 1.0；阅读协议后，若你同意，将 `DNSFORGE_AGREE_TERMS` 设为 `true`。默认 `false`，组件不会替用户作出同意。未填写账号的服务会显示「未配置账号」，不会请求匿名全站统计或生成示例数字。支持主屏与锁屏小组件；每 5 分钟请求刷新一次，实际更新频率由 iOS 调度。

## 统计口径

- **DNSForge**：登录 `adguardhome.lv10.ren` 后请求账号级 `/api/v1/stats/summary?range=today`，显示解析和拦截次数。
- **XLXBK**：登录 `www.xlxbk.cn` 后读取 `/api/dns/stats` 的 `total_queries` 和 `blocked_queries`，页面口径为最近 24 小时，不标作自然日。
- **yqiya DNS**：登录 `dns.yqiya.com` 后读取 `/api/users/usage`，按 UTC 日期从 `daily` 中匹配当天的 `queries` 与 `blocked`。
- 三站的统计周期不同，分别标注，不合并成一个总数。接口缺字段或请求失败时显示 `—` / 错误，不推断为 0。

## 凭据与隐私

- 凭据只从模块 Env 读取，默认留空；登录和统计请求只发往对应站点的 HTTPS 地址。
- DNSForge access token 仅在本次小组件运行中使用。登录 CAPTCHA 当前未启用；若服务之后启用交互验证码，小组件不会尝试绕过。
- XLXBK 与 yqiya 登录返回的 session cookie 会保存在 Egern 本地存储，以供后续刷新复用；密码不会写入脚本存储。退出账号或不再使用时，可清除 DNSCheck 的 Egern 脚本数据以移除本地 session cookie。
- XLXBK 当前前端使用 PoW 登录校验。小组件按前端公开的 PoW 协议计算；若服务改为滑块等其他验证模式，会明确显示不支持，不会尝试绕过。
- 建议仅在自己的设备上填写凭据。请不要将填好凭据的配置文件提交到仓库。

## 安装

1. 在 Egern 中添加上方模块 URL。
2. 在模块 Env 对应字段填写你自己的账号密码；各站可单独留空。
3. 添加 `DNSCheck` 小组件并等待首次刷新。

组件不会触发 DNS 统计重置、清除日志或其他写操作。
