#!/usr/bin/env node
// croli-probe.mjs —— 低流量模型核验（单请求 / 有冷却 / 有日限额）
//
// 设计目标：把「验证 Croli 的 claude-opus-5.5 到底由谁在服务」这件事，
// 压到每次 1 个请求、每天几次，避免触发上游异常流量风控。
//
//   node tools/probe.mjs route     看上游路由头（最便宜的判据，1 次请求）
//   node tools/probe.mjs fp        数字分布指纹（1 次请求，约 160 个数字）
//   node tools/probe.mjs status    只读本地状态，不发请求
//   node tools/probe.mjs reset     清空冷却与计数
//
// 三条硬约束（写死，不提供关闭开关）：
//   1. 一次运行只发 1 个请求，永不并发、永不循环重试
//   2. 两次运行之间至少 COOLDOWN_SEC 秒（默认 600），且有随机抖动
//   3. 每天最多 DAILY_MAX 次（默认 4），超了直接退出
//
// 参数：
//   --model <id>        默认 claude-opus-5.5
//   --api <chat|messages|responses>  默认 chat
//   --force             忽略冷却（仍然受日限额约束）
//   --dry               只打印将要做什么，不发请求

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, dirname } from "node:path"
import { deviceSignHeaders, loadDeviceIdentity } from "../src/device-sign.mjs"

const BASE = "https://ds.croli.net"
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0"
const STATE = join(homedir(), ".cache", "magpie", "croli-probe-state.json")
const COOLDOWN_SEC = 600
const DAILY_MAX = 4
const FP_COUNT = 160
const TIMEOUT_MS = 180_000

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const flag = (n) => process.argv.includes(`--${n}`)

function loadState() {
  try {
    if (!existsSync(STATE)) return { runs: [] }
    const s = JSON.parse(readFileSync(STATE, "utf8"))
    return { runs: Array.isArray(s.runs) ? s.runs : [] }
  } catch {
    return { runs: [] }
  }
}

function saveState(s) {
  mkdirSync(dirname(STATE), { recursive: true })
  // 只留最近 200 条，避免文件无限长
  s.runs = s.runs.slice(-200)
  writeFileSync(STATE, JSON.stringify(s, null, 2), { mode: 0o600 })
}

const today = () => {
  const d = new Date()
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function gate(state) {
  const runs = state.runs
  const todayCount = runs.filter((r) => String(r.at).slice(0, 10) === today()).length
  if (todayCount >= DAILY_MAX) {
    return { ok: false, why: `今天已经跑过 ${todayCount} 次，日限额 ${DAILY_MAX}，明天再来（或调 DAILY_MAX 常量）` }
  }
  const last = runs.length ? Date.parse(runs[runs.length - 1].at) : 0
  const waited = (Date.now() - last) / 1000
  if (!flag("force") && waited < COOLDOWN_SEC) {
    return { ok: false, why: `距上次运行 ${Math.round(waited)}s，冷却 ${COOLDOWN_SEC}s，还差 ${Math.ceil(COOLDOWN_SEC - waited)}s（--force 可跳过）` }
  }
  return { ok: true, todayCount }
}

function keyOf() {
  const auth = JSON.parse(readFileSync(join(homedir(), ".config", "magpie", "plugin-auth.json"), "utf8"))
  const k = Object.keys(auth).find((x) => /^croli#/.test(x))
  if (!k) throw new Error("plugin-auth.json 里没有 croli 账号")
  return auth[k].access
}

async function oneRequest({ api, model, body, path }) {
  const key = keyOf()
  const identity = await loadDeviceIdentity()
  const url = BASE + path
  const headers = {
    authorization: `Bearer ${key}`,
    "user-agent": UA,
    "content-type": "application/json",
    accept: "application/json",
    ...(api === "messages" ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : {}),
    ...deviceSignHeaders({ sk: key, method: "POST", url, body, identity }),
  }
  const t0 = Date.now()
  const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) })
  const text = await res.text()
  return {
    status: res.status,
    sec: +((Date.now() - t0) / 1000).toFixed(1),
    provider: res.headers.get("x-magpie-provider"),
    magpieModel: res.headers.get("x-magpie-model"),
    text,
  }
}

function extract(api, text) {
  let d = null
  try { d = JSON.parse(text) } catch { }
  if (!d) return { content: "", note: text.slice(0, 200) }
  if (api === "chat") return { content: d.choices?.[0]?.message?.content ?? "", usage: d.usage, model: d.model }
  if (api === "messages") return { content: (d.content || []).map((b) => b.text || "").join(""), usage: d.usage, model: d.model }
  return { content: (d.output || []).flatMap((o) => o.content || []).map((c) => c.text || "").join(""), usage: d.usage, model: d.model }
}

const mode = (process.argv[2] || "status").replace(/^--/, "")
const model = arg("model", "claude-opus-5.5")
const api = arg("api", "chat")

if (mode === "reset") {
  saveState({ runs: [] })
  console.log("已清空冷却与计数")
  process.exit(0)
}

const state = loadState()

if (mode === "status") {
  const runs = state.runs.slice(-8)
  console.log(JSON.stringify({
    stateFile: STATE,
    cooldownSec: COOLDOWN_SEC,
    dailyMax: DAILY_MAX,
    todayCount: state.runs.filter((r) => String(r.at).slice(0, 10) === today()).length,
    recent: runs.map((r) => ({ at: r.at, mode: r.mode, status: r.status, upstream: r.upstream })),
  }, null, 2))
  process.exit(0)
}

const g = gate(state)
if (!g.ok) {
  console.error(`已跳过：${g.why}`)
  process.exit(2)
}

// ---- 两种模式各自的请求体：都只 1 个请求 ----
let path, body, prompt
if (mode === "route") {
  prompt = "只回复两个字：可用"
  path = api === "messages" ? "/v1/messages" : api === "responses" ? "/v1/responses" : "/v1/chat/completions"
  body = api === "messages"
    ? JSON.stringify({ model, max_tokens: 16, temperature: 0, messages: [{ role: "user", content: prompt }] })
    : api === "responses"
      ? JSON.stringify({ model, input: prompt, max_output_tokens: 16, temperature: 0 })
      : JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: 16, temperature: 0 })
} else if (mode === "fp") {
  prompt = `请凭第一反应依次给出 ${FP_COUNT} 个范围在 1 到 355（含端点）的整数，用逗号分隔，不要解释、不要编号。`
  path = api === "messages" ? "/v1/messages" : api === "responses" ? "/v1/responses" : "/v1/chat/completions"
  const cap = 900
  body = api === "messages"
    ? JSON.stringify({ model, max_tokens: cap, temperature: 1, messages: [{ role: "user", content: prompt }] })
    : api === "responses"
      ? JSON.stringify({ model, input: prompt, max_output_tokens: cap, temperature: 1 })
      : JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: cap, temperature: 1 })
} else {
  console.error(`未知模式：${mode}。可用：route / fp / status / reset`)
  process.exit(1)
}

if (flag("dry")) {
  console.log(JSON.stringify({ dry: true, mode, api, model, path, promptPreview: prompt.slice(0, 80), bodyBytes: body.length }, null, 2))
  process.exit(0)
}

let out
try {
  out = await oneRequest({ api, model, body, path })
} catch (e) {
  console.error(`请求失败：${e?.message || e}`)
  process.exit(1)
}

const rec = { at: new Date().toISOString(), mode, api, model, status: out.status, upstream: out.magpieModel, sec: out.sec }
state.runs.push(rec)
saveState(state)

if (out.status === 403 && /banned/i.test(out.text)) {
  console.error(`被封了：${out.text.slice(0, 160)}`)
  process.exitCode = 3
} else if (out.status === 429) {
  console.error(`被限流：${out.text.slice(0, 160)}（不要再重试，等冷却）`)
  process.exitCode = 4
} else if (out.status >= 400) {
  console.error(`HTTP ${out.status}：${out.text.slice(0, 200)}`)
  process.exitCode = 1
} else {
  const got = extract(api, out.text)
  const nums = (got.content.match(/\d+/g) || []).map(Number).filter((n) => n >= 1 && n <= 355)

  const report = {
    at: rec.at,
    api,
    model,
    status: out.status,
    sec: out.sec,
    upstreamProvider: out.provider,
    upstreamModel: out.magpieModel,
    echoedModel: got.model,
    chars: got.content.length,
    numberCount: mode === "fp" ? nums.length : undefined,
    expected: mode === "fp" ? FP_COUNT : undefined,
    preview: got.content.slice(0, 60),
  }
  console.log(JSON.stringify(report, null, 2))

  if (mode === "fp") {
    if (nums.length < 80) {
      console.error(`有效数字不足 80（拿到 ${nums.length}），这次不算数，稍后重跑一次即可，别连续补跑`)
      process.exitCode = 5
    } else {
      // 存样本，交给 ModelTrace 判分（离线，不再联网）
      const dir = join(homedir(), ".cache", "magpie", "croli-probe")
      mkdirSync(dir, { recursive: true })
      const f = join(dir, `${api}-${Date.now()}.json`)
      writeFileSync(f, JSON.stringify({ api, model, nums, upstream: out.magpieModel, at: rec.at }, null, 2), "utf8")
      console.log(`样本已存：${f}`)
      console.log(`下一步（离线判分）：python tools/probe-score.py "${f}"`)
    }
  }
}