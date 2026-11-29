// src/device-sign.mjs —— Croli 免费模型的设备签名（0.0.18+ 起网关强制）
//
// 网关 ds.croli.net 在 `Authorization: Bearer csk_...` 之外还要求四个头：
//   x-croli-device-id / x-croli-timestamp / x-croli-nonce / x-croli-signature
// 缺一个回 403 `x-croli-device-auth: missing_signature`，签名串不对回 `bad_signature`。
//
// 设备身份来自 Croli 官方客户端在本机注册的 ECDSA P-256 私钥，存放在
// Windows 凭据管理器 / macOS 登录钥匙串的 `secret:free-device-key.croli`（PKCS#8 base64）。
// device_id = sha256(未压缩公钥点 0x04||X||Y) 的 hex，官方客户端本地接口
// `free_device_local_id` 返回的就是这个值。
//
// 签名串是六行、`\n` 连接、末尾不加换行：
//   <METHOD 大写>
//   <pathname，不含 query>
//   <timestamp，Unix 秒>
//   <nonce，16 字节随机数的 hex（32 字符）>
//   <sha256(请求体原始字节) 的 hex>
//   <sha256(csk_ 字符串) 的 hex>
// 签名 = base64url(DER 编码的 ECDSA P-256/SHA-256)。

import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const CREDENTIAL_TARGET = "secret:free-device-key.croli"

/** @returns {string} 用户级缓存文件路径（只存本机设备私钥与 device_id） */
export function defaultCacheFile(env = process.env) {
  const home = env.USERPROFILE || env.HOME || homedir()
  return join(home, ".cache", "magpie", "croli-device-key.json")
}

const POWERSHELL_READ = String.raw`
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class MagpieCredRead {
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public IntPtr TargetName; public IntPtr Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public IntPtr TargetAlias; public IntPtr UserName;
  }
  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      return Encoding.Unicode.GetString(b);
    } finally { CredFree(p); }
  }
}
"@
$value = [MagpieCredRead]::Read("${CREDENTIAL_TARGET}")
if ([string]::IsNullOrWhiteSpace($value)) { exit 3 }
[Console]::Out.Write($value)
`

/** macOS：service=croli，account=free-device-key.croli，值为 PKCS#8 base64。 */
const MACOS_KEYCHAIN_SERVICE = "croli"
export const MACOS_KEYCHAIN_ACCOUNT = "secret:free-device-key"

/** 从 macOS 钥匙串读出 PKCS#8 base64（失败返回 null）。 */
export function readCredentialFromMacOS({ exec = execFileSync, env = process.env } = {}) {
  if (process.platform !== "darwin") return null
  try {
    const out = exec("security", ["find-generic-password", "-s", MACOS_KEYCHAIN_SERVICE, "-a", MACOS_KEYCHAIN_ACCOUNT, "-w"], {
      encoding: "utf8",
      timeout: 20_000,
      env,
    })
    const value = String(out || "").trim()
    // 钥匙串锁定 / 用户拒绝授权时 security 会非零退出，这里统一返回 null。
    return value.startsWith("M") ? value : null
  } catch {
    return null
  }
}

/** 从 Windows 凭据管理器读出 PKCS#8 base64（失败返回 null）。 */
export function readCredentialFromWindows({ exec = execFileSync, env = process.env } = {}) {
  if (process.platform !== "win32") return null
  const script = POWERSHELL_READ.replace("${CREDENTIAL_TARGET}", CREDENTIAL_TARGET)
  try {
    const out = exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
      env,
    })
    const value = String(out || "").trim()
    return value.startsWith("M") ? value : null
  } catch {
    return null
  }
}

function sha256hex(data) {
  return createHash("sha256").update(data).digest("hex")
}

/** 未压缩公钥点（0x04||X||Y）的 SHA-256 hex。 */
export function deviceIdOf(publicKey) {
  const jwk = publicKey.export({ format: "jwk" })
  const raw = Buffer.concat([
    Buffer.from("04", "hex"),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ])
  return sha256hex(raw)
}

function identityFromPkcs8(b64) {
  const key = createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" })
  const publicKey = createPublicKey(key)
  return { key, publicKey, pkcs8: b64, deviceId: deviceIdOf(publicKey) }
}

let memo = null

/**
 * 读取本机设备身份。优先内存缓存，其次磁盘缓存，最后读凭据管理器。
 *
 * @param {{ cacheFile?: string, exec?: Function, env?: object, refresh?: boolean }} [options]
 * @returns {{ key: import("node:crypto").KeyObject, publicKey: import("node:crypto").KeyObject, deviceId: string, pkcs8: string } | null}
 */
export function loadDeviceIdentity({ cacheFile = defaultCacheFile(), exec, env, refresh = false } = {}) {
  if (!refresh && memo) return memo
  if (!refresh && cacheFile && existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, "utf8"))
      if (typeof cached?.pkcs8 === "string" && cached.pkcs8) {
        const identity = identityFromPkcs8(cached.pkcs8)
        memo = identity
        return identity
      }
    } catch {
      // 缓存坏了就重读凭据管理器。
    }
  }
  const b64 = readCredentialFromMacOS({ exec, env }) ?? readCredentialFromWindows({ exec, env })
  if (!b64) return null
  const identity = identityFromPkcs8(b64)
  memo = identity
  if (cacheFile) {
    try {
      mkdirSync(dirname(cacheFile), { recursive: true })
      writeFileSync(cacheFile, JSON.stringify({ pkcs8: identity.pkcs8, deviceId: identity.deviceId }, null, 2), { mode: 0o600 })
    } catch {
      // 缓存写不进去不影响签名。
    }
  }
  return identity
}

/** 测试用：清掉进程内缓存。 */
export function resetDeviceIdentityCache() {
  memo = null
}

/**
 * 生成一次请求的四个设备头。
 *
 * @param {{ sk: string, method: string, url: string, body?: string | Uint8Array | null, identity?: object, now?: () => number, nonce?: () => string }} input
 * @returns {Record<string, string>}
 */
export function deviceSignHeaders({ sk, method, url, body, identity, now = Date.now, nonce = () => randomBytes(16).toString("hex") }) {
  // identity 显式传 null 表示「没有凭据」，不要回退到本机凭据（测试与无凭据场景用）。
  const device = identity === undefined ? loadDeviceIdentity() : identity
  if (!device) {
    const error = new Error("未找到 Croli 设备凭据：请先安装并登录 Croli 官方客户端（secret:free-device-key.croli）")
    error.code = "croli_device_credential_missing"
    throw error
  }
  if (!sk) {
    const error = new Error("缺少 Croli 网关 Key")
    error.code = "croli_gateway_key_missing"
    throw error
  }
  const pathname = new URL(url).pathname
  const timestamp = String(Math.floor(now() / 1000))
  const nonceHex = nonce()
  const bodyBytes = body == null ? Buffer.alloc(0) : typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body)
  const canonical = [
    String(method || "POST").toUpperCase(),
    pathname,
    timestamp,
    nonceHex,
    sha256hex(bodyBytes),
    sha256hex(Buffer.from(sk, "utf8")),
  ].join("\n")
  const signature = sign("sha256", Buffer.from(canonical, "utf8"), {
    key: device.key,
    dsaEncoding: "der",
  }).toString("base64url")
  return {
    "x-croli-device-id": device.deviceId,
    "x-croli-timestamp": timestamp,
    "x-croli-nonce": nonceHex,
    "x-croli-signature": signature,
  }
}
