// src/remote-login.mjs —— 远程授权登录（浏览器可以在另一台设备上）
//
// 为什么需要这条：本机没有浏览器（服务器 / Docker / 无桌面 chroot）时，
// 「从本机 Croli 登录态导入」要求本机装过官方客户端，「邀请链接注册」同样落到那份
// auth.json，「网关 API Key」要求用户先有 csk_。三条都过不去时，用户手里只有
// 一台手机或另一台电脑的浏览器 —— 这条把授权页交出去，把回调收回来。
//
// 协议：Clerk 的 authorization_code + PKCE（S256）。
//   · Clerk 只接受 `http://127.0.0.1:<任意端口>/...` 作 redirect_uri，
//     `localhost` 与其他 origin 一律 400（2026-11-29 实测）。
//   · 设备码授权（RFC 8628）没有开：`/oauth/device_authorization` 明确回
//     "does not have the '...device_code' grant"，所以不能走更省事的设备码。
//
// 远程怎么完成：授权页 URL 的 query 里带着 `redirect_uri=http://127.0.0.1:<port>/callback`，
// magpie 的 `loopbackPorts()` 能从中读出端口，于是它在等待时会给用户一个
// 「把浏览器最后停住的那条完整地址粘回来」的入口；`openPastedCallback` 再把那条地址
// 原样打到本机 127.0.0.1:<port>，本模块的 loopback 就收到了 code。
// 浏览器和 magpie 在同一台机器上时，浏览器自己就把回调送达了，粘贴入口用不上。

import { generatePkce, randomState, startLoopback } from "./oauth-pkce.mjs"
import { CODES, OFFICIAL_UA, errorText, readBody } from "./http.mjs"

export const CLERK_AUTHORIZE_URL = "https://clerk.croli.net/oauth/authorize"
export const CLERK_TOKEN_URL = "https://clerk.croli.net/oauth/token"
export const CLERK_CLIENT_ID = "znV4SkcUsY1AektQ"
export const CLERK_SCOPE = "profile email offline_access"

/** 回调路径。与官方桌面端一致，便于用户对照。 */
export const CALLBACK_PATH = "/callback"

/** 授权页有效期。给用户换设备、登录 Google/GitHub 留足时间。 */
export const DEFAULT_TIMEOUT_MS = 10 * 60_000

function fail(message, status, code) {
  return Object.assign(new Error(String(message)), { status, code })
}

function secret(value) {
  const text = String(value ?? "").trim()
  return text && text.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(text) ? text : ""
}

/** 解析 JWT 的 payload（不验签 —— 只用来取 sub / exp）。 */
export function jwtPayload(token) {
  try {
    const part = String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/")
    return JSON.parse(Buffer.from(part, "base64").toString("utf8"))
  } catch {
    return {}
  }
}

/**
 * 开始一次远程授权：起本机 loopback，拼出授权页 URL。
 *
 * 返回的 `url` 就是交给用户在任何设备上打开的那条链接；它带着本机端口，
 * 所以 magpie 会同时提供「粘贴回调地址」的入口。
 */
export async function beginRemoteLogin({ timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const { verifier, challenge, method } = generatePkce()
  const state = randomState()
  const loop = await startLoopback({ state, path: CALLBACK_PATH, timeoutMs, signal })

  const url = new URL(CLERK_AUTHORIZE_URL)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("client_id", CLERK_CLIENT_ID)
  url.searchParams.set("redirect_uri", loop.redirectUri)
  url.searchParams.set("scope", CLERK_SCOPE)
  url.searchParams.set("code_challenge", challenge)
  url.searchParams.set("code_challenge_method", method)
  url.searchParams.set("state", state)

  return {
    url: url.toString(),
    redirectUri: loop.redirectUri,
    port: loop.port,
    state,
    verifier,
    wait: loop.wait,
    close: loop.close,
  }
}

/**
 * 用授权码换 Clerk 令牌。
 *
 * @returns {Promise<{accessToken: string, refreshToken: string, expiresIn: number, tokenType: string}>}
 */
export async function exchangeAuthorizationCode({ code, verifier, redirectUri, fetchImpl = fetch }) {
  const clean = secret(code)
  if (!clean) throw fail("授权回调里没有 code", 400, CODES.invalidRequest)

  let response
  try {
    response = await fetchImpl(CLERK_TOKEN_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
        "user-agent": OFFICIAL_UA,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: CLERK_CLIENT_ID,
        code: clean,
        code_verifier: String(verifier ?? ""),
        redirect_uri: String(redirectUri ?? ""),
      }).toString(),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    })
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError"
    throw fail(
      `Clerk 换令牌${timeout ? "超时" : "网络错误"}：${error?.message ?? error}`,
      timeout ? 504 : 503,
      timeout ? CODES.upstreamTimeout : CODES.upstreamUnavailable,
    )
  }

  const data = await readBody(response)
  if (!response.ok) {
    throw fail(
      errorText(data) || `Clerk 换令牌返回 HTTP ${response.status}`,
      response.status,
      response.status === 400 || response.status === 401 ? CODES.sessionExpired : CODES.upstreamError,
    )
  }

  const accessToken = secret(data?.access_token)
  const expiresIn = Number(data?.expires_in)
  if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw fail("Clerk 换令牌响应缺少 access_token 或有效 expires_in", 502, CODES.upstreamError)
  }
  return {
    accessToken,
    refreshToken: secret(data?.refresh_token),
    expiresIn,
    tokenType: String(data?.token_type ?? "Bearer"),
  }
}
