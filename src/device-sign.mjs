// src/device-sign.mjs —— Croli 免费模型的设备签名（0.0.18+ 起网关强制）
//
// 网关 ds.croli.net 在 `Authorization: Bearer csk_...` 之外还要求四个头：
//   x-croli-device-id / x-croli-timestamp / x-croli-nonce / x-croli-signature
// 缺一个回 403 `x-croli-device-auth: missing_signature`，签名串不对回 `bad_signature`。
//
// 设备身份来自 Croli 官方客户端在本机注册的 ECDSA P-256 私钥，存放在系统钥匙串：
//   · Windows：凭据管理器 `secret:free-device-key.croli`（UTF-16LE 的 PKCS#8 base64）
//   · Linux/macOS：Secret Service（D-Bus），rust-keyring 写的那一条，
//     attributes 是 service=croli / username=free-device-key / application=rust-keyring
//     （macOS 上同一个库落到 login keychain，secret-tool 读不到，走 `security`）。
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

/**
 * 从 Secret Service（D-Bus）读 PKCS#8 base64 —— Linux 上没有 `secret-tool` 就返回 null。
 *
 * 官方客户端用 rust-keyring，它在 Secret Service 里写的 attributes 是
 * `service` / `username` / `application`，值分别是 `croli` / `free-device-key` / `rust-keyring`。
 * 有些版本只用 service + username，所以两组都试。
 */
export function readCredentialFromSecretService({ exec = execFileSync, env = process.env } = {}) {
  if (process.platform !== "linux") return null
  // 实测（gnome-keyring 50 / rust-keyring 3.6.3，Croli 0.0.19）attributes 是：
  //   service=croli, username=secret:free-device-key, target=default, application=rust-keyring
  // 注意 username 带着 `secret:` 前缀——那是 rust-keyring 的命名约定，不是我们编的。
  // 其余几组是不同版本可能用的形状，按特异性从高到低试。
  const attempts = [
    ["service", "croli", "username", "secret:free-device-key", "target", "default"],
    ["service", "croli", "username", "secret:free-device-key"],
    ["service", "croli", "username", "free-device-key"],
    ["application", "rust-keyring", "service", "croli", "username", "secret:free-device-key"],
    ["service", "croli", "account", "free-device-key"],
  ]
  for (const attrs of attempts) {
    try {
      const out = exec("secret-tool", ["lookup", ...attrs], {
        encoding: "utf8",
        timeout: 10_000,
        env,
        stdio: ["ignore", "pipe", "ignore"],
      })
      const value = String(out || "").trim()
      if (value.startsWith("M")) return value
    } catch {
      // 没有 secret-tool、没有 D-Bus、或这一组 attributes 不存在：试下一组。
    }
  }
  return null
}

/** 从 macOS 登录钥匙串读 PKCS#8 base64（`security find-generic-password`）。 */
export function readCredentialFromKeychain({ exec = execFileSync, env = process.env } = {}) {
  if (process.platform !== "darwin") return null
  try {
    const out = exec("security", ["find-generic-password", "-s", "croli", "-a", "free-device-key", "-w"], {
      encoding: "utf8",
      timeout: 10_000,
      env,
      stdio: ["ignore", "pipe", "ignore"],
    })
    const value = String(out || "").trim()
    return value.startsWith("M") ? value : null
  } catch {
    return null
  }
}

/** 按当前平台读本机设备私钥（PKCS#8 base64）；读不到返回 null。 */
export function readCredential({ exec, env, platform = process.platform } = {}) {
  if (platform === "win32") return readCredentialFromWindows({ exec, env })
  if (platform === "darwin") return readCredentialFromKeychain({ exec, env }) ?? readCredentialFromSecretService({ exec, env })
  return readCredentialFromSecretService({ exec, env })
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
  const b64 = readCredential({ exec, env })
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
    const error = new Error(
      process.platform === "win32"
        ? "未找到 Croli 设备凭据：请先安装并登录 Croli 官方客户端（secret:free-device-key.croli）"
        : "未找到 Croli 设备凭据：请先在本机安装并登录 Croli 官方客户端，并确保系统钥匙串（Linux 的 gnome-keyring / KWallet）已解锁",
    )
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
