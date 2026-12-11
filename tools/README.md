# tools —— Croli 模型核验工具

三个正式工具，全部只读、不代持密钥、不写 Magpie 的目录。

| 文件 | 用途 | 联网 |
|---|---|---|
| `probe.mjs` | 单请求核验：看上游路由头，或取一份数字指纹样本 | 是，**每次只发 1 个请求** |
| `probe-score.py` | 离线给指纹样本判归因 | 否 |
| `model-health.mjs` | 巡检当前在线目录里每个模型是否真的能回话 | 是，模型数 × 1 |

## 为什么这么设计

Croli 免费池对短时间高密度请求会直接封账号（403 `User has been banned`）。
2026-12-03 实测：约 30 次请求、几条要求模型一次输出上千个数字，几分钟内就触发了。
所以 `probe.mjs` 把三条约束写死，不提供关闭开关：

1. 一次运行只发 **1** 个请求，不并发、不循环重试
2. 两次运行至少隔 **600 秒**，且带随机抖动
3. 每天最多 **4** 次

指纹挑战的数字量也从 319~337 降到 **160**，`max_tokens` 从 4096 降到 **900**。

## probe.mjs

```bash
node tools/probe.mjs status              # 只看本地状态，不联网
node tools/probe.mjs route               # 最便宜：只读响应头里的上游模型
node tools/probe.mjs fp                  # 取一份指纹样本（160 个数字）
node tools/probe.mjs fp --api messages   # 换协议：chat / messages / responses
node tools/probe.mjs route --dry         # 只打印将发什么，不真的发
node tools/probe.mjs reset               # 清空冷却与计数
```

`route` 是最有用的一个：一次十几 token 的请求，响应头 `x-magpie-model`
直接告诉你这个「claude-opus-5.5」当下到底是谁在服务。

2026-12-03 就是靠它看出三条协议全部落到 `opencode-go/deepseek-v4.1-flash`。

退出码：`0` 正常 / `1` 请求失败 / `2` 被冷却或日限额拦住 / `3` 账号被封 /
`4` 被限流 / `5` 指纹数字不足。

## probe-score.py

```bash
python tools/probe-score.py ~/.cache/magpie/croli-probe/chat-<ts>.json
python tools/probe-score.py <file> --show 8
```

判分需要 ModelTrace 指纹库。查找顺序：`--mt-dir` → 环境变量
`CROLI_MODELTRACE_DIR` → 插件目录下 `.vendored/ModelTrace`。
`.vendored/` 在 `.gitignore` 里，约 21MB，不进仓库也不进发布包。

## model-health.mjs

```bash
node tools/model-health.mjs              # 巡检全部在线模型
node tools/model-health.mjs --json
node tools/model-health.mjs --save       # 存到 ~/.cache/magpie/model-health/
```

它先直接读上游 `/v1/models` 拿在线目录，再逐个发极短请求测首字。
不用 Magpie 的模型列表当探测源——那只是插件过滤后的结果，会漏掉新模型。

## research/

历史探针、原始样本、指纹挑战集，全部**只留本地**（在 `.gitignore` 里）。

- `research/` 根目录：三协议指纹与路由探针、`mt-challenges.json`、原始样本 JSON
- `research/client/`：Croli 客户端逆向、设备签名与注册流程探针
- `research/web/`：官网接口发现脚本
- `research/tabbit/`：一次性的 Tabbit 表单填写脚本（申诉用）
- `research/cindy/`：Cindy 本地数据库查询脚本
- `research/probe-output/`：历史跑测输出

这些脚本按需修改，不要直接执行——多数会发真实请求。
`retest.mjs` 和 `protocol-matrix.mjs` 是批量版本，实测会触发风控，
已加护栏：必须显式加 `--i-know-the-risk` 才会跑。

## 相关文档

- [`../docs/internals.md`](../docs/internals.md) —— 上游接口与错误分类
- [`../README.md`](../README.md) —— 插件本体与安装说明

## 使用边界

这些工具只做一件事：**用自己的账号，看自己的请求被谁服务**。
它们不绕过网关校验、不代持他人凭据，也不改变网关的任何行为。
判分结果只说明「这批输出更像谁」，不能单独当定罪证据；
上游随时可能换池子，任何一次结论都只对当次有效。

请按自己的账号额度使用，不要把批量测试写成定时任务长期跑——那既会触发对方风控，
也不是这些工具想解决的问题。

**注意：用这些工具打网关，同样算第三方调用。** 2026-12-11 Croli 官方在申诉回复中写明，
`magpie-croli` 这类第三方客户端 / 反向代理操作违反其公平使用政策，是账号被封的直接原因，
解封后再次违规会永久封禁。本目录的单请求 + 冷却 + 日限额只是降低触发概率，不等于安全。
账号风险请按 [主 README 的「风险与合规」](../README.md#风险与合规) 自行判断。

## 免责

本项目与 Croli（STARRYY PRIVATE LIMITED）无隶属关系，不是官方工具，
也未获其授权或背书。所有接口地址、请求头与模型名都来自公开可见的客户端行为与
公开文档；上游随时可能变更，工具不保证任何时刻可用。

Croli 官方已将本插件及其工具归为违反公平使用政策，明确表示再次违规将永久封禁。
工具按「现状」提供，不带任何明示或暗示的担保。因使用本工具导致的账号封禁、
额度损耗或其他后果，由使用者自行承担。是否使用、用到什么程度，请自行判断。