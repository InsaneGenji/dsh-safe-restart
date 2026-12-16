/**
 * dsh-safe-restart — 绕过 Electron 的 asar 路径补丁
 *
 * Electron 会把 node:fs 打上补丁：文件名以 `.asar` 结尾时被当成「归档目录」解析，
 * 于是插件拿着 app.asar 的绝对路径去 open/stat 时只会得到
 *   ENOENT, not found in D:\...\resources\app.asar
 * 0.3.0 的 asar 读写因此从未真正工作过——打包态机器上永远打不上补丁。
 *
 * Electron 内置的 `original-fs` 是没被补丁的原始 fs，直接读写归档本体即可。
 * 纯 Node（本地测试、独立运行时的兜底路径）没有这个模块，退回 node:fs。
 */
import nodeFs from 'node:fs'
import { createRequire } from 'node:module'

function loadOriginalFs() {
  try {
    const require = createRequire(import.meta.url)
    const mod = require('original-fs')
    const fs = mod && mod.default ? mod.default : mod
    if (fs && typeof fs.openSync === 'function' && typeof fs.renameSync === 'function') {
      return fs
    }
  } catch {
    // 不是 Electron 环境（或该版本没有 original-fs）——用普通 fs
  }
  return null
}

const original = loadOriginalFs()

/** 当前进程是否拿到了未被 asar 拦截的 fs（Electron 下应为 true） */
export const usingOriginalFs = original !== null

export default original || nodeFs
