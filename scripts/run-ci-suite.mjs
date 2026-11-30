#!/usr/bin/env node
// scripts/run-ci-suite.mjs —— 模拟 CI 的「没有本机设备凭据」环境跑全套测试。
//
// 为什么需要：本地 Windows 有 Croli 设备私钥，`npm test` 会悄悄依赖它；
// 推到 GitHub 的 Linux runner 没有这份凭据，同一套测试才会红。
// 这个脚本把 CROLI_DEVICE_KEY_DISABLE=1 传给子进程，本地先跑一遍 CI 环境。
//
// 用法：npm run test:ci
import { spawn } from "node:child_process"

const child = spawn(process.execPath, ["--test"], {
  stdio: "inherit",
  env: { ...process.env, CROLI_DEVICE_KEY_DISABLE: "1" },
})

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  process.exit(code ?? 1)
})
