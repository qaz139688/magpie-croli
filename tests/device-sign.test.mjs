// 设备签名的语义测试：不依赖本机凭据，CI（Linux）也能跑。
import test from "node:test"
import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, verify } from "node:crypto"

import { deviceIdOf, deviceSignHeaders, readCredentialFromMacOS, MACOS_KEYCHAIN_ACCOUNT } from "../src/device-sign.mjs"

const sha256hex = (data) => createHash("sha256").update(data).digest("hex")

function makeIdentity() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  return { key: privateKey, publicKey, deviceId: deviceIdOf(publicKey) }
}

test("device_id 是未压缩公钥（0x04‖X‖Y）的 sha256 hex", () => {
  const identity = makeIdentity()
  const jwk = identity.publicKey.export({ format: "jwk" })
  const raw = Buffer.concat([
    Buffer.from("04", "hex"),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ])
  assert.equal(identity.deviceId, sha256hex(raw))
  assert.match(identity.deviceId, /^[0-9a-f]{64}$/)
})

test("签名串是六行 canonical：方法/path/时间戳/nonce/body 摘要/csk 摘要", () => {
  const identity = makeIdentity()
  const fixedNow = 1_700_000_000_000
  const fixedNonce = "0123456789abcdef0123456789abcdef"
  const body = JSON.stringify({ model: "m", messages: [] })
  const headers = deviceSignHeaders({
    sk: "csk_test",
    method: "post",
    url: "https://ds.croli.net/v1/chat/completions?ignored=1",
    body,
    identity,
    now: () => fixedNow,
    nonce: () => fixedNonce,
  })

  const canonical = [
    "POST",
    "/v1/chat/completions",
    "1700000000",
    fixedNonce,
    sha256hex(Buffer.from(body, "utf8")),
    sha256hex(Buffer.from("csk_test", "utf8")),
  ].join("\n")

  assert.equal(headers["x-croli-device-id"], identity.deviceId)
  assert.equal(headers["x-croli-timestamp"], "1700000000")
  assert.equal(headers["x-croli-nonce"], fixedNonce)
  assert.equal(
    verify("sha256", Buffer.from(canonical, "utf8"), identity.publicKey, Buffer.from(headers["x-croli-signature"], "base64url")),
    true,
    "签名必须能被对应公钥验证通过",
  )
})

test("GET 请求把 body 当空字节签", () => {
  const identity = makeIdentity()
  const headers = deviceSignHeaders({
    sk: "csk_test",
    method: "get",
    url: "https://ds.croli.net/v1/models",
    identity,
    now: () => 1_700_000_000_000,
    nonce: () => "0123456789abcdef0123456789abcdef",
  })
  const canonical = [
    "GET",
    "/v1/models",
    "1700000000",
    "0123456789abcdef0123456789abcdef",
    sha256hex(Buffer.alloc(0)),
    sha256hex(Buffer.from("csk_test", "utf8")),
  ].join("\n")
  assert.equal(
    verify("sha256", Buffer.from(canonical, "utf8"), identity.publicKey, Buffer.from(headers["x-croli-signature"], "base64url")),
    true,
  )
})

test("没有凭据时抛出可读错误，不伪造签名", () => {
  assert.throws(
    () => deviceSignHeaders({ sk: "csk_test", method: "GET", url: "https://ds.croli.net/v1/models", identity: null }),
    /设备凭据/,
  )
})

test("缺少网关 Key 时抛错", () => {
  const identity = makeIdentity()
  assert.throws(
    () => deviceSignHeaders({ sk: "", method: "GET", url: "https://ds.croli.net/v1/models", identity }),
    /网关 Key/,
  )
})

test("macOS：按 service+account 从钥匙串读 PKCS#8 base64", () => {
  const calls = []
  const b64 = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg"
  const value = readCredentialFromMacOS({
    exec: (cmd, args) => {
      calls.push([cmd, ...args])
      return b64 + "\n"
    },
  })
  if (process.platform === "darwin") {
    assert.equal(value, b64)
    assert.deepEqual(calls[0], ["security", "find-generic-password", "-s", "croli", "-a", MACOS_KEYCHAIN_ACCOUNT, "-w"])
  }
})

test("macOS：钥匙串没有条目或用户拒绝授权时返回 null", () => {
  const value = readCredentialFromMacOS({
    exec: () => {
      throw new Error("SecKeychainSearchCopyNext: item could not be found")
    },
  })
  if (process.platform === "darwin") assert.equal(value, null)
})
