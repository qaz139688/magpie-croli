// tests/remote-login.test.mjs —— 远程授权：授权页 URL、回调收码、换令牌
// 跑法：node --test tests/remote-login.test.mjs
import test from "node:test"
import assert from "node:assert/strict"

import { beginRemoteLogin, exchangeAuthorizationCode, jwtPayload, CALLBACK_PATH } from "../src/remote-login.mjs"

/** magpie 的 loopbackPorts()：从授权页 URL 的 query 里读出回环端口。 */
function loopbackPorts(page) {
  const out = []
  let u
  try {
    u = new URL(page)
  } catch {
    return out
  }
  // Go 的 u.Query() 是 map[string][]string；同名参数可能重复，按 key 归组
  const grouped = new Map()
  for (const [k, v] of u.searchParams.entries()) {
    if (!grouped.has(k)) grouped.set(k, [])
    grouped.get(k).push(v)
  }
  for (const [, vs] of grouped) {
    for (const v of vs) {
      let r
      try {
        r = new URL(v)
      } catch {
        continue
      }
      if (r.protocol === "http:" && (r.hostname === "127.0.0.1" || r.hostname === "::1")) {
        out.push(r.port || "80")
      }
    }
  }
  return out
}

test("beginRemoteLogin：授权页是 Clerk 的 authorize，带 PKCE 与回环 redirect_uri", async () => {
  const flow = await beginRemoteLogin({ timeoutMs: 5_000 })
  try {
    const u = new URL(flow.url)
    assert.equal(u.origin, "https://clerk.croli.net")
    assert.equal(u.pathname, "/oauth/authorize")
    assert.equal(u.searchParams.get("response_type"), "code")
    assert.equal(u.searchParams.get("client_id"), "znV4SkcUsY1AektQ")
    assert.equal(u.searchParams.get("code_challenge_method"), "S256")
    assert.ok((u.searchParams.get("code_challenge") ?? "").length >= 43)
    assert.equal(u.searchParams.get("scope"), "profile email offline_access")
    // Clerk 只认 127.0.0.1；localhost 实测 400
    assert.match(u.searchParams.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    assert.equal(flow.redirectUri, u.searchParams.get("redirect_uri"))
    assert.equal(flow.port, Number(new URL(flow.redirectUri).port))
    assert.equal(new URL(flow.redirectUri).pathname, CALLBACK_PATH)
  } finally {
    flow.close()
  }
})

test("beginRemoteLogin：magpie 能从授权页读出本机端口（远程粘贴回调的前提）", async () => {
  const flow = await beginRemoteLogin({ timeoutMs: 5_000 })
  try {
    const ports = loopbackPorts(flow.url)
    assert.deepEqual(ports, [String(flow.port)], "授权页里必须能读到这次监听的端口")
  } finally {
    flow.close()
  }
})

test("beginRemoteLogin：每次的 state / verifier 都不同", async () => {
  const a = await beginRemoteLogin({ timeoutMs: 5_000 })
  const b = await beginRemoteLogin({ timeoutMs: 5_000 })
  try {
    assert.notEqual(a.state, b.state)
    assert.notEqual(a.verifier, b.verifier)
    assert.notEqual(a.port, b.port)
  } finally {
    a.close()
    b.close()
  }
})

test("回调：把浏览器最后停住的地址打回本机，wait() 收到 code", async () => {
  const flow = await beginRemoteLogin({ timeoutMs: 5_000 })
  try {
    const ended = `${flow.redirectUri}?code=THE_CODE&state=${encodeURIComponent(flow.state)}`
    const target = `http://127.0.0.1:${flow.port}${new URL(ended).pathname}${new URL(ended).search}`
    const response = await fetch(target)
    assert.equal(response.status, 200)
    const got = await flow.wait()
    assert.equal(got.code, "THE_CODE")
    assert.equal(got.state, flow.state)
  } finally {
    flow.close()
  }
})

test("回调：state 不对不收码，但也不结束等待（别的页面撞了端口）", async () => {
  const flow = await beginRemoteLogin({ timeoutMs: 5_000 })
  try {
    const wrong = await fetch(`http://127.0.0.1:${flow.port}/callback?code=X&state=not-it`)
    assert.equal(wrong.status, 400)
    // 正确的那条随后到达，仍然成功
    const right = await fetch(`http://127.0.0.1:${flow.port}/callback?code=OK&state=${encodeURIComponent(flow.state)}`)
    assert.equal(right.status, 200)
    const got = await flow.wait()
    assert.equal(got.code, "OK")
  } finally {
    flow.close()
  }
})

test("换令牌：authorization_code + PKCE 走表单，解析 access_token / refresh_token", async () => {
  const seen = {}
  const fakeFetch = async (url, init) => {
    seen.url = String(url)
    seen.method = init.method
    seen.contentType = init.headers["content-type"]
    seen.form = new URLSearchParams(init.body)
    return new Response(
      JSON.stringify({ access_token: "eyJhbGciOi.x.y", refresh_token: "rt_1", expires_in: 86400, token_type: "Bearer" }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  const tokens = await exchangeAuthorizationCode({
    code: "CODE1",
    verifier: "VERIFIER1",
    redirectUri: "http://127.0.0.1:1234/callback",
    fetchImpl: fakeFetch,
  })
  assert.equal(seen.url, "https://clerk.croli.net/oauth/token")
  assert.equal(seen.method, "POST")
  assert.equal(seen.contentType, "application/x-www-form-urlencoded")
  assert.equal(seen.form.get("grant_type"), "authorization_code")
  assert.equal(seen.form.get("client_id"), "znV4SkcUsY1AektQ")
  assert.equal(seen.form.get("code"), "CODE1")
  assert.equal(seen.form.get("code_verifier"), "VERIFIER1")
  assert.equal(seen.form.get("redirect_uri"), "http://127.0.0.1:1234/callback")
  assert.equal(tokens.accessToken, "eyJhbGciOi.x.y")
  assert.equal(tokens.refreshToken, "rt_1")
  assert.equal(tokens.expiresIn, 86400)
})

test("换令牌：Clerk 的 invalid_grant 变成可读错误，不吞掉", async () => {
  const fakeFetch = async () =>
    new Response(JSON.stringify({ error: "invalid_grant", error_description: "code is bad" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    })
  await assert.rejects(
    () => exchangeAuthorizationCode({ code: "C", verifier: "V", redirectUri: "http://127.0.0.1:1/callback", fetchImpl: fakeFetch }),
    /invalid_grant|code is bad/,
  )
})

test("换令牌：空 code 直接拒绝，不发请求", async () => {
  let called = false
  const fakeFetch = async () => {
    called = true
    return new Response("{}")
  }
  await assert.rejects(
    () => exchangeAuthorizationCode({ code: "  ", verifier: "V", redirectUri: "http://127.0.0.1:1/callback", fetchImpl: fakeFetch }),
    /没有 code/,
  )
  assert.equal(called, false)
})

test("jwtPayload：取 sub / exp，坏 token 返回空对象", () => {
  const payload = { sub: "user_abc", exp: 123 }
  const token = `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`
  assert.deepEqual(jwtPayload(token), payload)
  assert.deepEqual(jwtPayload("not-a-jwt"), {})
})
