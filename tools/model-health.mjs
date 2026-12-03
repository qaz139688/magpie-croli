#!/usr/bin/env node
// Croli 模型可用性巡检
//
// 顺序固定为两步：
//   1. 直接问 Croli 上游 GET /v1/models，拿到「当前在线目录」；
//   2. 对目录里支持对话的模型逐个发极短请求，测连通性。
//
// 不拿 Magpie 的模型列表当探测源 —— 那只是插件过滤后的结果，会漏掉插件
// 静态表里没有的新模型。Magpie 的列表只用来标注「这个模型在 Magpie 里能不能选」。
//
// 用法：
//   node tools/model-health.mjs
//   node tools/model-health.mjs --timeout 30
//   node tools/model-health.mjs --models croli/gpt-6.1-sol,claude-opus-5.5
//   node tools/model-health.mjs --json
//   node tools/model-health.mjs --save
//
// 退出码：默认 0（有失败也算巡检完成）；--strict 时有失败返回 1。

import { readFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const OUT_DIR = process.env.CROLI_HEALTH_DIR || join(homedir(), ".cache", "magpie", "model-health")
const PROVIDER = "croli"
const UPSTREAM_BASE = "https://ds.croli.net/v1"
const OFFICIAL_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0"
const DEFAULT_GATEWAY = process.env.MAGPIE_GATEWAY || "http://127.0.0.1:3425"
const DEFAULT_TIMEOUT_SEC = 30
const PROMPT = "只回复两个字：可用"
const CHAT_ENDPOINTS = new Set(["openai", "anthropic"])

function usage() {
  console.log(`Croli 模型可用性巡检

流程:
  1. 直接读 Croli 上游 /v1/models，得到当前在线目录；
  2. 对其中支持对话的模型逐个测首字与连通性；
  3. 附注每个模型在 Magpie 里是否可选（不参与可用性判定）。

选项:
  --models <a,b>      只测指定模型（croli/xxx 或裸模型名，均限定在 Croli 内）
  --timeout <秒>      每个模型等首字的上限，默认 ${DEFAULT_TIMEOUT_SEC}
  --concurrency <n>   并发数，默认 6
  --gateway <url>     Magpie 网关地址，只用来查「是否可选」，默认 ${DEFAULT_GATEWAY}
  --json              只输出 JSON
  --save              把结果写到 ~/.cache/magpie/model-health/
  --strict            有失败时退出码 1
  --help              显示这段帮助

判定:
  首字 <= 15 秒且正常结束  -> 可用
  首字 > 15 秒或收尾偏慢    -> 偏慢
  报错 / 无首字 / 空回复    -> 失败
`)
}

function parseArgs(argv) {
  const out = { timeout: DEFAULT_TIMEOUT_SEC, concurrency: 6, gateway: DEFAULT_GATEWAY }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`${arg} 缺少参数`)
      return value
    }
    switch (arg) {
      case "--models": out.models = next().split(",").map((s) => s.trim()).filter(Boolean); break
      case "--timeout": out.timeout = Number(next()); break
      case "--concurrency": out.concurrency = Number(next()); break
      case "--gateway": out.gateway = next(); break
      case "--json": out.json = true; break
      case "--save": out.save = true; break
      case "--strict": out.strict = true; break
      case "--help": case "-h": out.help = true; break
      default: throw new Error(`未知参数：${arg}`)
    }
  }
  if (!Number.isFinite(out.timeout) || out.timeout <= 0) throw new Error("--timeout 必须是正数")
  if (!Number.isInteger(out.concurrency) || out.concurrency <= 0) throw new Error("--concurrency 必须是正整数")
  out.gateway = out.gateway.replace(/\/+$/, "")
  return out
}

function snippet(value, max = 180) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max)
}

function readCroliKey() {
  if (process.env.CROLI_API_KEY) return String(process.env.CROLI_API_KEY).trim()
  const file = process.env.CROLI_AUTH_FILE || join(homedir(), ".config", "magpie", "plugin-auth.json")
  let document
  try {
    document = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new Error(`读不到 Croli 登录态：${file}（${error?.message ?? error}）`)
  }
  const name = Object.keys(document).find((key) => /^croli#/.test(key))
  const key = document[name]?.access
  if (!key) throw new Error("Magpie 里没有 Croli 网关 Key；先在 Magpie 登录 Croli")
  return String(key).trim()
}

async function loadDeviceTools() {
  const modulePath = process.env.CROLI_DEVICE_SIGN || join(ROOT, "src", "device-sign.mjs")
  let mod
  try {
    mod = await import(pathToFileURL(modulePath).href)
  } catch (error) {
    throw new Error(`加载 Croli 设备签名模块失败：${modulePath}（${error?.message ?? error}）`)
  }
  const identity = await mod.loadDeviceIdentity()
  if (!identity) throw new Error("本机没有 Croli 设备私钥；先用 Croli 官方客户端登录一次，或检查凭据管理器")
  return { identity, sign: mod.deviceSignHeaders }
}

async function fetchUpstreamCatalog(key, identity, sign) {
  const url = `${UPSTREAM_BASE}/models`
  let response
  try {
    response = await fetch(url, {
      headers: {
        authorization: `Bearer ${key}`,
        "user-agent": OFFICIAL_UA,
        accept: "application/json",
        ...sign({ sk: key, method: "GET", url, body: null, identity }),
      },
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    throw new Error(`连不上 Croli 模型目录：${error?.message ?? error}`)
  }
  const text = await response.text()
  if (!response.ok) throw new Error(`Croli 模型目录 HTTP ${response.status}：${snippet(text)}`)
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error(`Croli 模型目录不是 JSON：${snippet(text)}`)
  }
  if (!Array.isArray(data?.data)) throw new Error("Croli 模型目录缺少 data 数组")
  return data.data.map((row) => {
    const endpointsKnown = Array.isArray(row?.supported_endpoint_types)
    return {
      id: String(row?.id ?? ""),
      endpoints: endpointsKnown ? row.supported_endpoint_types.map(String) : [],
      endpointsKnown,
    }
  }).filter((row) => row.id)
}

async function fetchMagpieExposed(gateway) {
  try {
    const response = await fetch(`${gateway}/v1/models`, {
      headers: { authorization: `Bearer ${process.env.MAGPIE_API_KEY || "x"}` },
      signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) return { ids: null, error: `HTTP ${response.status}` }
    const data = await response.json()
    const ids = Array.isArray(data?.data) ? data.data.map((row) => String(row?.id ?? "")).filter(Boolean) : []
    return { ids: new Set(ids), error: "" }
  } catch (error) {
    return { ids: null, error: snippet(error?.message ?? error) }
  }
}

function isChatModel(row) {
  if (!row.endpointsKnown) return true
  return row.endpoints.some((endpoint) => CHAT_ENDPOINTS.has(endpoint))
}

async function probe(model, { key, identity, sign, timeout }) {
  const url = `${UPSTREAM_BASE}/chat/completions`
  const body = JSON.stringify({
    model,
    messages: [{ role: "user", content: PROMPT }],
    max_tokens: 32,
    stream: true,
  })
  const started = performance.now()
  const firstLimit = timeout * 1000
  const finishLimit = Math.max(15_000, firstLimit)
  const controller = new AbortController()
  let timer = setTimeout(() => controller.abort(), firstLimit)
  let firstMs = null
  let status = 0
  let text = ""
  let reasoning = ""
  let finish = null
  let failure = ""

  const elapsed = () => Math.round(performance.now() - started)
  const arm = (ms) => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(), ms)
  }

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "user-agent": OFFICIAL_UA,
        "content-type": "application/json",
        accept: "text/event-stream",
        ...sign({ sk: key, method: "POST", url, body, identity }),
      },
      body,
      signal: controller.signal,
    })
    status = response.status

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "")
      throw new Error(`HTTP ${response.status}：${snippet(errorBody)}`)
    }

    const type = response.headers.get("content-type") || ""
    if (!type.includes("text/event-stream")) {
      const errorBody = await response.text()
      throw new Error(`不是 SSE 响应：${snippet(errorBody)}`)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let done = false

    while (!done) {
      const { value, done: streamDone } = await reader.read()
      if (streamDone) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "")
        buffer = buffer.slice(index + 1)
        if (!line.startsWith("data:")) continue
        const payload = line.slice(5).trim()
        if (!payload) continue
        if (payload === "[DONE]") { done = true; break }
        let event
        try { event = JSON.parse(payload) } catch { continue }
        const choice = event?.choices?.[0]
        const delta = choice?.delta || {}
        if (delta.content) text += delta.content
        if (delta.reasoning_content) reasoning += delta.reasoning_content
        if (choice?.finish_reason) finish = choice.finish_reason
        if (firstMs === null && (text || reasoning)) {
          firstMs = elapsed()
          arm(finishLimit)
        }
      }
      if (done) break
    }

    await reader.cancel().catch(() => {})
    if (firstMs === null) throw new Error("没有收到任何正文")
  } catch (error) {
    const aborted = error?.name === "AbortError" || /aborted/i.test(String(error?.message))
    failure = aborted
      ? (firstMs === null ? `首字超时（${timeout} 秒）` : `收尾超时（首字 ${firstMs}ms）`)
      : snippet(error?.message ?? error)
  } finally {
    clearTimeout(timer)
  }

  const totalMs = elapsed()
  const content = text || reasoning
  let verdict
  if (failure || !content) verdict = "fail"
  else if (firstMs > 15_000 || totalMs > 40_000) verdict = "slow"
  else verdict = "ok"

  return {
    model: `${PROVIDER}/${model}`,
    upstreamId: model,
    verdict,
    http: status,
    firstMs,
    totalMs,
    chars: content.length,
    finish,
    error: failure || (content ? "" : "空回复"),
    preview: snippet(content, 40),
    magpieExposed: null,
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

function icon(verdict) {
  return verdict === "ok" ? "✅" : verdict === "slow" ? "⚠️ " : "❌"
}

function label(verdict) {
  return verdict === "ok" ? "可用" : verdict === "slow" ? "偏慢" : "失败"
}

function magpieMark(exposed, catalogKnown) {
  if (!catalogKnown) return "Magpie ?"
  return exposed ? "Magpie ✅" : "Magpie —"
}

function printReport({ results, skipped, total, catalogTotal, magpie, totalMs, timeout }) {
  const scope = total === catalogTotal
    ? `${total} 个（对话 ${results.length} · 跳过 ${skipped.length}）`
    : `共 ${catalogTotal} 个，本次 ${total} 个（对话 ${results.length} · 跳过 ${skipped.length}）`
  console.log(`Croli 在线目录 · ${scope}`)
  if (skipped.length) {
    console.log(`跳过：${skipped.map((row) => `${row.id}（非对话）`).join("、")}`)
  }
  console.log(`Magpie 可选：${magpie.ids ? `${results.filter((row) => row.magpieExposed).length} / ${results.length}` : `未知（${magpie.error}）`}`)
  console.log("")

  const nameWidth = Math.max(20, ...results.map((row) => row.model.length))
  for (const row of results) {
    const first = row.firstMs === null
      ? (row.error.includes("超时") ? `${timeout}s 超时` : "—")
      : `${(row.firstMs / 1000).toFixed(1)}s`
    const totalTime = `${(row.totalMs / 1000).toFixed(1)}s`
    const note = row.verdict === "fail" ? row.error : row.preview ? `“${row.preview}”` : ""
    console.log(`${icon(row.verdict)} ${label(row.verdict)}  ${row.model.padEnd(nameWidth)}  首字 ${first.padEnd(9)} 总 ${totalTime.padEnd(7)} ${magpieMark(row.magpieExposed, Boolean(magpie.ids))}  ${note}`)
  }

  const count = (verdict) => results.filter((row) => row.verdict === verdict).length
  console.log("")
  console.log(`${count("ok")} 可用 · ${count("slow")} 偏慢 · ${count("fail")} 失败 · 整轮 ${(totalMs / 1000).toFixed(1)}s`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) return usage()

  const started = Date.now()
  const key = readCroliKey()
  const { identity, sign } = await loadDeviceTools()

  const catalog = await fetchUpstreamCatalog(key, identity, sign)
  const selected = args.models?.length
    ? catalog.filter((row) => {
        const full = `${PROVIDER}/${row.id}`
        return args.models.includes(full) || args.models.includes(row.id)
      })
    : catalog

  if (!selected.length) {
    throw new Error(`没有匹配的 Croli 模型。当前在线：${catalog.map((row) => row.id).join("、") || "无"}`)
  }

  const chat = selected.filter(isChatModel)
  const skipped = selected.filter((row) => !isChatModel(row))
  if (!chat.length) {
    throw new Error(`选中的模型都不是对话模型：${skipped.map((row) => row.id).join("、")}`)
  }

  const magpie = await fetchMagpieExposed(args.gateway)
  const results = await mapLimit(chat, args.concurrency, (row) => probe(row.id, {
    key,
    identity,
    sign,
    timeout: args.timeout,
  }))
  for (const row of results) {
    row.magpieExposed = magpie.ids ? magpie.ids.has(row.model) : null
  }
  results.sort((a, b) => {
    const rank = { ok: 0, slow: 1, fail: 2 }
    return rank[a.verdict] - rank[b.verdict] || a.model.localeCompare(b.model)
  })

  const totalMs = Date.now() - started
  const payload = {
    provider: PROVIDER,
    upstream: `${UPSTREAM_BASE}/models`,
    gateway: args.gateway,
    startedAt: new Date(started).toISOString(),
    totalMs,
    timeoutSec: args.timeout,
    catalog: {
      total: selected.length,
      chat: chat.length,
      skipped: skipped.map((row) => ({ id: row.id, endpoints: row.endpoints })),
      magpieExposed: magpie.ids ? results.filter((row) => row.magpieExposed).length : null,
      magpieError: magpie.error || undefined,
    },
    results,
  }

  if (args.json) {
    console.log(JSON.stringify(payload, null, 2))
  } else {
    printReport({ results, skipped, total: selected.length, catalogTotal: catalog.length, magpie, totalMs, timeout: args.timeout })
  }

  if (args.save) {
    const dir = OUT_DIR
    await mkdir(dir, { recursive: true })
    const stamp = new Date(started).toISOString().replace(/[:.]/g, "-")
    const body = JSON.stringify(payload, null, 2)
    await writeFile(join(dir, `model-health-${stamp}.json`), body + "\n", "utf8")
    await writeFile(join(dir, "latest.json"), body + "\n", "utf8")
    if (!args.json) console.log(`已保存：${join(dir, "latest.json")}`)
  }

  if (args.strict && results.some((row) => row.verdict === "fail")) process.exitCode = 1
}

main().catch((error) => {
  console.error(`巡检失败：${error?.message ?? error}`)
  process.exitCode = 1
})