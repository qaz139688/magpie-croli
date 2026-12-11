# 更新记录

## 0.1.13 — 2026-12-11

**写明公平使用风险：Croli 官方已把第三方客户端认定为违规**

- **README 顶部新增风险警告，并新增「风险与合规」章节**：收录 Croli 支持团队 2026-12-11 申诉回复的原文摘译，
  说明第三方客户端 / 反向代理操作违反其公平使用政策、是 403 的直接原因；给出后果分级（首次封禁 → 申诉解封需停用 → 再犯永久封禁）、
  被封时的报文形态（封的是账号不是 Key，积分仍在但接口全不通），以及三档建议用法。
- **安装卡片与列表页补上风险提示**：`registry-entry.json` 的中英摘要和 `package.json` 的 `description`
  都写明「官方不认可、可能导致封号」，让使用者在装之前就能看到，而不是装完才在文档里发现。
- **`tools/README.md` 同步官方立场**：明确探针工具同样算第三方调用，单请求 + 冷却 + 日限额只降低概率、不等于安全。
- **登录流程带出风险提示**：`index.mjs` 新增 `RISK_NOTICE`，三种登录方式（一次性导入 / 网页授权 / 邀请注册）
  的 `instructions` 都会在绑定账号那一刻显示「官方认定为违规、可能被封、再犯永久封禁」。
- **`README` 的「免责」改写**：写明使用即视为知悉账号封禁与积分损失风险，后果由使用者自行承担。
- 模型调用、签名、续期等行为无变更。

## 0.1.12 — 2026-12-03

**补齐 macOS / Linux 登录态与设备私钥读取，新增网页授权登录并修复邀请注册导入**

- **跨平台登录态目录（#2）**：`defaultCroliAuthFiles()` 补齐 macOS `~/Library/Application Support/Croli`、
  Linux `$XDG_CONFIG_HOME/Croli`（默认 `~/.config/Croli`）与 Windows `%APPDATA%\Croli`；
  目录名统一大写 `Croli` 优先、小写 `croli` 回退，导入与续期只读共用同一候选列表，
  读不到登录态时错误会列出查找过的路径，并对报错里的本机主目录路径统一脱敏为 `~`（Windows 下兼容大小写变体与斜杠变体）。
- **跨平台设备私钥读取（#1）**：`src/device-sign.mjs` 新增 macOS 登录钥匙串
  （`security find-generic-password`，`service=croli`，优先 `account=secret:free-device-key` 回退 `free-device-key`）
  与 Linux Secret Service（`secret-tool lookup`）读取，按平台分派并给出对应系统的缺失指引；
  损坏 PKCS#8 内容不抛未捕获异常。
- **新增网页授权登录（#7）**：新增 `src/web-login.mjs` 与登录方式 `methods[1]`
  「网页授权登录（浏览器可在其他设备）」，走 Clerk OAuth 2.0 + PKCE（S256，`127.0.0.1:<端口>/callback`），
  桌面端自动打开浏览器授权页，无桌面/远程环境支持把回调地址粘回 magpie 完成导入；
  `callback()` 支持独立取消信号并立即释放监听端口。
- **修复邀请注册导入（#7）**：`methods[2]`「使用邀请链接注册并导入」移除 `opened: true`，
  不再在 `callback()` 里立即读入启动前已存在的旧桌面端 `auth.json`；改为自动打开邀请页面，
  并在 `callback()` 中并发竞态网页 OAuth 授权与桌面端新账号检测，检测到新号后直接用该次检测快照换 Key
  （防止在途切回旧账号或无关账号造成串号；支持独立取消信号立即释放端口与轮询）。
- **续期恢复隔离（`src/croli-account.mjs`）**：`refreshAccount()` 轮换后的新会话改为原子落盘到按 `uid` 隔离的插件恢复文件
  （`~/.cache/magpie/croli-session__<账号指纹>.json`），对官方客户端 `Croli/auth.json` 全程只读不再写回，
  彻底消除在途切号覆写桌面新账号的风险；同时保留宿主未落盘时的断续恢复与官方同账号先续期的只读跟进。
- `src/oauth-pkce.mjs`：`startLoopback` 新增可选 `unrefUntilWait`，避免仅调 `authorize()` 时悬挂事件循环。
- 测试：`tests/web-login.test.mjs`、`tests/device-sign.test.mjs`、`tests/croli.test.mjs`、
  `tests/croli-account.test.mjs`、`tests/croli-invite-source.test.mjs`、`tests/mount.test.mjs`
  扩充跨平台分支与 Issue #1 / #2 / #7、恢复隔离、竞态及取消信号回归用例（`npm run test:ci` 共 458 项全过）。

## 0.1.11 — 2026-12-03

**新增自检工具：确认「这个名字背后现在到底是谁在服务」**

- 新增 `tools/probe.mjs`：单请求核验。`route` 只读响应头里的上游模型名，
  `fp` 取一份数字指纹样本，`--api` 可选 chat / messages / responses。
- 新增 `tools/probe-score.py`：离线指纹判分，不联网。
- 新增 `tools/model-health.mjs`：巡检在线目录里每个模型是否真的能回话
  （原先在仓库外，现随插件分发）。
- 三条约束写死、不提供关闭开关：一次运行只发 1 个请求、两次至少隔 600 秒、每天最多 4 次。
  起因是实测短时间约 30 次请求即触发上游风控（403 `User has been banned`）。
- 指纹挑战的数字量从 319~337 降到 160，`max_tokens` 从 4096 降到 900。
- 结果改存 `~/.cache/magpie/model-health`，不再写入项目目录。
- `check.mjs` / `check-ua.mjs` 的扫描面排除本地自用目录（`.vendored/`、`tools/research/`）。
- 发布包只含四个正式工具文件；研究探针、原始样本与指纹库均不进仓库也不进包。

## 0.1.10 — 2026-11-29

**恢复免费模型调用：插件直接做设备签名**

- 新增 `src/device-sign.mjs`：读取本机 Croli 客户端注册的设备私钥
  （Windows 凭据管理器，PKCS#8 ECDSA P-256），按网关要求生成每次请求的设备签名，
  补齐 `x-croli-device-id` / `x-croli-timestamp` / `x-croli-nonce` / `x-croli-signature` 四个头。
- `forwardRequest` 在转发前统一重签，并丢弃外部透传的旧 `x-croli-device-*` 头，
  避免 `missing_signature` / `bad_signature`。
- `OFFICIAL_UA` 换成官方客户端的 Firefox 140 串。
- 设备凭据缺失时返回明确的 400 文案（不是登录失效）；上游设备门槛的 404 兜底保留。
- 本机维护笔记：签名规范、凭据位置、Croli 升级后的自检流程、
  其他 OpenAI 兼容客户端接入 magpie 的配置（只留本地，不入库）。
- 新增本机自检脚本（只留本地，不入库）：读凭据 → 签 `/v1/models` → 发一条对话 → 打印结论；
  网络自动识别（直连 → `HTTPS_PROXY`/`HTTP_PROXY` → Windows 系统代理 → 常见本地代理端口），
  内网经 WSL 转发的场景已实测（自动选中 `127.0.0.1:19080`）。
- `docs/internals.md` 补上 `forwardRequest` 的设备签名说明；`MAINTENANCE.md` 模块数更新为 34。
- `/v1/models` 也补上同一套设备签名：之前目录请求不带签名，被上游按旧客户端返回 403，
  插件一直回退静态表，导致已下架的 `gpt-6-luna` / `grok-4.6` 仍出现在模型列表里。
- 登录续期自动持久化：Clerk 刷新成功后先把新 access/refresh token 原子写回本机 Croli `auth.json`，
  再换网关 Key；relay 临时失败保留旧 `csk_` Key。`refreshLead` 从 5 分钟提到 6 小时，避免休眠错过续期窗口。
- 测试：设备身份支持注入固定密钥，`forwardRequest` 的用例在没有本机凭据的环境（CI / Linux）也能跑；
  新增 `tests/device-sign.test.mjs` 覆盖 `device_id` 算法、六行 canonical 与验签；
  新增登录持久化、relay 失败保留 Key、官方客户端先续期三条用例。
- 新增 `npm run test:ci`：用 `CROLI_DEVICE_KEY_DISABLE=1` 关掉本机设备凭据跑全套测试，
  模拟 GitHub 的 Linux runner；`pre-push` 全档改用它，避免再出现「本地全绿、CI 语义测试红」。
- 实测：`/v1/models` 200；`DeepSeek-V4.1-Flash`、`claude-opus-5.5` 非流式与流式均正常出字；
  全套 437 个测试通过，`node scripts/check.mjs` 45/45，`node scripts/check-ua.mjs` 0 失败。
- 版本 0.1.9 → 0.1.10。

## 0.1.9 — 2026-11-28

**把「免费模型只能用官方客户端」这条限制说清楚，且不再误伤账号**

- 新增客户端门槛识别：上游 2026-11-26 给免费池加了服务端设备校验，
  用网关 Key 直连一律 `403 access_denied`（文案是「请将 Croli 升级到 0.0.18 及以上」）。
  `src/status.mjs` 现在把这类 403 翻译成 `404 model_not_found`（`type: croli_device_gate`、
  `vendorCode: access_denied`），保留上游原文并写清「不是 Key 失效、不用重新登录」。
  之前它原样透传 403，在 magpie 里容易被当成登录失效，渠道组也不会往下落。
- 真登录失效的 403（含「未登录 / not_logged_in」等文案）仍原样透传，不受影响。
- README 顶部加了这条限制的说明与常见问题；删除「四模型直通」可能造成的误解。
- 测试：`tests/status.test.mjs` 补了客户端门槛与真登录 403 两个方向，全套 429 个测试通过；
  `node scripts/check.mjs` 45/45。版本 0.1.8 → 0.1.9。

## 0.1.8 — 2026-11-26

**二改维护版：修复登录核心判据、签到后自动结算每日首次对话；仓库迁到 qaz139688/magpie-croli**

- `CORE_MODEL_IDS` 去掉上游已下架的 `gpt-6-luna`，改为 `DeepSeek-V4.1-Flash` + `claude-opus-5.5`。
  上游 2026-11-26 的免费资源列表已不含 `gpt-6-luna`，旧判据会让所有正常账号登录时报
  「免费资源中没有可用的 Croli 网关 Key（缺核心模型）」。
- `auth.checkin` 签到成功后顺带结算当日「每日首次对话」任务：服务端只需账户凭证上报一次
  `agent_turn_completed` 事件即可自动发放；上报失败不影响签到结果。真实对话完成后的上报逻辑保留，
  eventId 按周期幂等，不会重复领取。
- `README` 的安装命令、`package.json` 的仓库地址改为 `qaz139688/magpie-croli`；版本 0.1.7 → 0.1.8。

## 0.1.7 — 2026-11-21

**核心判据去掉不可服务的 `grok-4.6`；模型数量文案改为不写死**

- `CORE_MODEL_IDS` 从 4 条降到 3 条（`DeepSeek-V4.1-Flash` / `gpt-6-luna` / `claude-opus-5.5`）。
  实测 `grok-4.6` 既不在 `GET /v1/models` 返回里，直连也只会回
  `503 No available channel for model grok-4.6 under group default` ——
  把当前完全不可服务的模型放进登录判据，等于让登录成败依赖一个随时会被上游删掉的名字。
  它仍留在 `MODEL_SPECS` 里参与排序，活目录会按 `/v1/models` 自动过滤掉。
- `package.json` 的 `description` 与 `docs/internals.md` 里「四个模型」的旧说法改为不写死数量，
  并补上新增四项只实测了文本、窗口字段是文档值。
- 版本 0.1.6 → 0.1.7。

## 0.1.6 — 2026-11-21

**按账号实际资源补齐模型；登录判据改用核心模型**

- 模型表从 4 个扩到 8 个：新增 `gpt-6.1-sol`、`gpt-5.6-sol`、`gpt-5.6-luna`、`claude-sonnet-5`，全部在本机实测可达（5.1s / 3.3s / 3.9s / 6.1s 回 PONG）。
- 登录判据从「资源必须覆盖全部规格」改为「覆盖 `CORE_MODEL_IDS`」：原先只要上游增减一个模型，正常账号就会被判成没有可用网关 Key 而登录失败；现在其余规格只参与排序。
- 未纳入的模型，附实测结论：`gpt-6-astra` 上游回答「价格尚未配置」，`gemini-4-argon` 超时，`deepseek-v4.1-flash` 与 `claude-fable-5-2` 返回区域/套餐限制，`DeepSeek-V4.1-Flash` 在免费额度下返回 402。
- 新增几项的 `context` / `output` 为文档字段（代码只读 id 与 name），上游未公布窗口，按同族口径填写并在注释标明待实测订正。

## 0.1.5 — 2026-11-20

**对照百智云实现邀请来源选择**

- 「首选账号作为邀请源」改为 `invite_preferred`，默认开启，保留完整说明；三个选项暂都放在模型下方，避免 Magpie 置顶 46px 冲突。
- 登录第一问改为 `inviteSource` 下拉：最新账号、指定账号或手动邀请码；默认把 Magpie 首选账号排在第一项并记住用户选择。
- `ask()` 只获取所选账号自己的邀请码，`authorize()` 复用同一快照、零出站；关闭开关后自动使用最新账号。
- 手动分支才显示自由输入，预留码与账号选择分别保存；外部 URL、token 和网关 Key 仍被拦截。
- 新增选择器/账号隔离/记忆/关闭回退测试，30 项相关测试通过；真实本机默认下拉、首选账号、原邀请链接和选择记忆均验证通过。

## 0.1.4 — 2026-11-20

**GitHub 公开发布与发布门禁**

- 源码公开到 `MYCF711/magpie-croli`；真实邀请码、账户 ID、token 和本机验证目录均未进入仓库。
- Release workflow 的 npm 步骤改为只有仓库变量 `PUBLISH_NPM=true` 时才执行，默认只发 GitHub 源码与 Release，避免意外发布 npm。
- 更新 `ossf/scorecard-action` 到 `v2.6.0`；Action 主版本检查通过。
- 424 项测试、45 项脚手架检查、文档、脱敏、116 文件打包与独立邀请审查全部通过。

## 0.1.3 — 2026-11-20

**首选邀请源与公开发布准备**

- 新增「首选账号作为邀请源」开关，默认开启；保留现有邀请码，始终 `rotate:false`。
- 新增「使用邀请链接注册并导入」登录方式，按宿主真实 `ask → authorize(undefined)` 流程使用默认邀请链接。
- 邀请源顺序：magpie 首选账号 → 最近首次见到的账号 → 用户手动预留码；首选缺失时不静默换到其他账号。
- 手动输入支持官方邀请链接或邀请码，拒绝外部 URL、JWT、refresh token 和网关 Key；预留码不被自动覆盖。
- 账号索引只保存稳定 uid 的散列文件名与首次/最近见到时间；真实邀请码仅存本机缓存，不进入 Git 仓库。
- 新增 4 项邀请源测试，27 项相关测试通过；真实本机默认链接与注册授权链接一致。

## 0.1.2 — 2026-11-20

**供应商卡片布局修复**

- 修复三个 `placement:"top"` 选项压入模型区的问题。
- 根因是 Magpie 的 `.plugin-options.top` 与页头 `.top { height:46px }` 类名冲突。
- 「自动邀请链接」保留为唯一的紧凑置顶项，不显示第二行描述；「自动签到与每日任务」「回传 Token 用量」移到模型下方，三个独立开关全部保留。
- 使用当前 Magpie 二进制内嵌资源做浏览器几何验收：修复前重叠 114.9px，修复后间距 30px；减少动画与正常动画两种模式均通过。

## 0.1.1 — 2026-11-20

**账户任务与邀请**

- 新增 `placement: "top"` 的「自动签到与每日任务」「自动邀请链接」开关。
- 接入每日签到（100 积分）、每日首次真实对话（200 积分）和任务状态读取。
- 只有非流式响应确认 choices、SSE 完整 flush 后才上报 `agent_turn_completed`，不伪造任务进度。
- 接入官方稳定邀请码与 `https://www.croli.net/invite/?code=...` 链接展示；固定 `rotate:false`，不自动换码。
- 邀请缓存仅包含公开 code、URL 和奖励统计，不含 JWT、refresh token 或网关 Key。
- 一次性导入现在保存 Clerk refresh token 与到期时间，支持 single-flight 续期、token 轮换和桌面端新 token 冲突恢复。
- 额度、签到或邀请失败均不影响模型调用；纯 API Key 仍保持原生直通。
- 新增 14 项账户专项测试，38 项相关测试通过；覆盖无 refresh 的 A/B 隔离、Clerk sub 校验、污染缓存、降级显示与 null 截断分片。

## 0.1.0 — 2026-11-20

**初始版本**

- 基于 `MYCF711/magpie-plugin-scaffold` v0.3.14 / commit `d4c7a5014f64f3582b92a9a3e543949b57c6e96c` 创建。
- 暴露 `DeepSeek-V4.1-Flash`、`gpt-6-luna`、`claude-opus-5.5`、`grok-4.6` 四个实测可用模型。
- 支持原生 `csk_...` API Key 和一次性本机登录态导入；运行时不依赖 Croli 客户端或 OAuth 刷新。
- 请求只处理鉴权、模型前缀和流式 usage，不添加或删除官方客户端/调用方提示词。
- 四模型流式响应、`[DONE]`、usage 和图片输入均完成真实验证；安装后也全部通过真实 Magpie 宿主调用。
- 支持可选真实积分/试用额度显示、模型级错误分类和 SSE 原样返回。
- 保留九项 Magpie 钩子与脚手架通用模块，405 项离线测试通过。
