# DNSForge 签到（ForgeCheck）

提供 Egern 原生 YAML 与 Surge `.sgmodule` 两种版本，均支持定时签到和手动签到。

## 安装

在 Egern 的模块页面添加以下 URL：

```text
https://raw.githubusercontent.com/Likhixang/Egerny/main/sgmodule/ForgeCheck.yaml
```

启用模块后，在本机的模块设置中填写凭据。不需要开启 MITM，也不需要安装证书。
Surge 用户请用 <https://raw.githubusercontent.com/Likhixang/Egerny/main/sgmodule/ForgeCheck.sgmodule>，不要和 Egern 版同时对同一个账号定时签到。

## 参数

| 参数 | 用途 | 默认值 |
| --- | --- | --- |
| `CRON` | 定时任务候选计划 | `* 8-22 * * *` |
| `REFRESH_TOKEN` | 初始刷新令牌，可不填 | 空 |
| `USERNAME` | 登录用户名，可作为令牌失效后的备用 | 空 |
| `PASSWORD` | 登录密码，与用户名一起填写 | 空 |

提供有效刷新令牌，或同时提供用户名与密码，二者至少满足一项。
推荐同时配置用户名与密码，便于刷新令牌失效时重新登录。

`CRON` 在模块参数中配置；`REFRESH_TOKEN`、`USERNAME` 和 `PASSWORD` 在 Egern 环境变量设置中填原值。Surge 版通过模块参数填写，凭据含 `&`、`%`、逗号或引号时，先在本机用 `encodeURIComponent` 编码。

凭据只在本机填写，不应提交到仓库或分享已填入凭据的模块配置。
脚本不把凭据、请求正文或完整服务器错误响应写入日志。

## 运行逻辑

- 默认每天 08:00–22:59 每分钟检查一次；只有到达当天随机抽中的时、分、秒，才会发起请求。
- 每天独立抽取一个时间，保存在本机，同一天重新启动不会重抽；计划时间会记录在脚本日志中。
- 错过随机时间时，可在当天后续候选点补签；完成后当天不再发送请求。
- 默认计划下，两次定时尝试至少相隔 15 分钟，失败不写入当天完成标记。自定义 Cron 仍按其候选点重试。
- 若当天目标及其后的所有触发点都错过，不保证补签；依赖 Egern 实际调度与网络可用性。
- `ForgeCheck-manual` 不等待随机时间，也不以本地完成标记作为签到结果；它查询服务器，只在未签到时提交，仍尊重正在运行标记。
- 五字段和带秒的六字段 Cron 均支持数字、`*`、范围、逗号和步长；不支持月份或星期英文名。
- 六字段计划仍按分钟选随机目标，以该分钟内最早的候选秒为门槛。
- 服务器响应为已签到或未开启签到时，也会记为当天已处理。

定时脚本超时 180 秒，手动脚本超时 120 秒，单次请求超时 20 秒。异常中断后的运行标记最多保留 3 分钟。
运行标记是尽力避免重入的保护，不是跨运行原子锁。
同一个账号不要同时启用旧签到定时任务和此模块，避免重复请求。

## 本地存储与原脚本

Egern 使用 `ctx.storage`，Surge 使用 `$persistentStore`。两版使用相同的键名：

- `dnsforge.refresh_token`：最新刷新令牌。
- `dnsforge.checkin.done_date`：当天已处理标记。
- `dnsforge.checkin.claim_until`：正在运行标记的到期时间。
- `dnsforge.checkin.plan`：当日随机签到时间。
- `dnsforge.checkin.retry_after`：默认计划下下次允许尝试的时间。

不再使用原脚本会锁住全天的 `dnsforge.checkin.claim_date`。
虽然刷新令牌和完成标记沿用原来的键名，但不能假定 Egern 原生 `ctx.storage`
与 Surge 的 `$persistentStore` 共享存储；初次安装仍请填写凭据。
脚本目前按单账号设计。更换账号时，需要在本机重置旧账号的令牌及当天完成标记。

## 排错与验证边界

- 401/403 刷新失败：本地缓存的令牌被拒绝时，先尝试模块参数里不同的 `REFRESH_TOKEN`；没有可用令牌时再用用户名和密码登录。
- 登录需要验证码时，本脚本不能代替验证码验证；可先正常登录取得有效刷新令牌。
- HTTP 错误只显示状态码与接口路径；详细原因请在 DNSForge 网站核对。
- 看不到通知时，检查系统的 Egern 通知权限及脚本日志。
- 源码已做静态语法和模块引用检查；未在 Egern 或 Surge 真机验证导入、签到或通知。

脚本只请求原脚本中的 `https://adguardhome.lv10.ren/api/v1` 接口，
不抓取 Cookie、不修改代理策略，也不请求第三方签到服务。
