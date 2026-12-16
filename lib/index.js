/**
 * dsh-safe-restart — Host 半部
 *
 * 干的事：给桌面端托盘菜单加一项「重启 DeepSeek Harness」。
 * 点它有任务在跑时先弹 Electron 原生确认框（标题与按钮都是「重启」），
 * 判断条件与官方托盘「退出 DeepSeek Harness」完全同源。
 *
 * 为什么非要改 main.js：DSH 插件跑在独立 Node 子进程里，拿不到 electron 的
 * Tray / dialog，托盘和原生框都只能由主进程提供入口。
 *
 * 关键陷阱（0.1.3 及以前版本的 bug）：
 *   Electron 里 `resources/app.asar` 优先于 `resources/app/` 目录。
 *   插件以前只往 `resources/app/lib/main.js` 里打补丁，并且只读那个文件来判断
 *   「已生效」——宿主实际从 asar 启动时，托盘项根本不存在，面板却一直打绿勾。
 *   现在两条路都走：
 *     1) 目录在且是解包布局 -> 改目录里的 main.js（原来的路）
 *     2) asar 在 -> 读 asar 里的 lib/main.js、打补丁、写回 asar（必要时借道 app.new）
 *   asar 被运行中的宿主独占锁住时无法原地替换，此时先把 `resources/app.new`
 *   整套准备好，等宿主退出后由一次性的交接进程完成改名替换。
 */
// 注意：这里必须用 raw-fs（Electron 下是 original-fs）。宿主插件跑在 Electron 的
// ELECTRON_RUN_AS_NODE 子进程里，node:fs 会把 app.asar 当目录解析，open/stat 全是
// ENOENT（或 size 0），于是 0.3.0 在打包态机器上永远读不到 asar、补丁打不上。
import fs from './raw-fs.js'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { MARK, apply as applyPatch, revert as revertPatch, status as patchStatus } from './patch.js'
import { isAsar, listAsar, readAsarFile, patchAsarFile, verifyAsar } from './asar.js'

const name = 'dsh-safe-restart'
const inject = ['webServer']

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version || '0.0.0' }
  catch { return '0.0.0' }
})()

const LOCAL = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
const DATA_DIR = process.env.DSH_SAFE_RESTART_DIR || path.join(LOCAL, 'dsh-safe-restart')
const LOG_FILE = path.join(DATA_DIR, 'safe-restart.log')
const STATE_FILE = path.join(DATA_DIR, 'state.json')
const STAGED_DIR = process.env.DSH_SAFE_RESTART_STAGED || path.join(DATA_DIR, 'staged')
const ROUTE = '/safe-restart'
const BACKUP_SUFFIX = '.bak-dsh-safe-restart'
const ASAR_MAIN = 'lib/main.js'

/** 本进程里改过落盘文件就需要重启一次才生效（主进程代码已在内存里）。 */
const runtime = { changed: false, lastError: '', lastAction: '' }

function log(msg) {
  const line = new Date().toISOString() + ' ' + msg + '\n'
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.appendFileSync(LOG_FILE, line) } catch {}
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch { return null }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8')
  } catch {}
}

function logTail(lines) {
  try { return fs.readFileSync(LOG_FILE, 'utf8').trim().split(/\r?\n/).slice(-(lines || 25)) } catch { return [] }
}

/** 目录里有没有 dsh-desktop 的 package.json */
function looksLikeApp(dir) {
  const pkg = path.join(dir, 'package.json')
  if (!fs.existsSync(pkg) || !fs.existsSync(path.join(dir, 'lib', 'main.js'))) return false
  const json = readJson(pkg)
  if (json === null) return false
  return typeof json.name === 'string' && json.name.indexOf('dsh-desktop') !== -1
}

function looksLikeResources(dir) {
  if (!dir) return false
  return fs.existsSync(path.join(dir, 'app.asar')) ||
    fs.existsSync(path.join(dir, 'app', 'lib', 'main.js')) ||
    fs.existsSync(path.join(dir, 'app.new', 'lib', 'main.js'))
}

/**
 * 找 <install>/resources/app（解包目录）：
 *  1. 环境变量 DSH_DESKTOP_APP_DIR（作者/高级用户可手动指定）
 *  2. 从 process.execPath 往上逐层找
 *  3. 常见安装位置兜底
 */
export function findAppDir() {
  const fromEnv = process.env.DSH_DESKTOP_APP_DIR
  if (fromEnv && looksLikeApp(fromEnv)) return fromEnv

  let dir = path.dirname(process.execPath)
  for (let i = 0; i < 8; i += 1) {
    if (looksLikeApp(dir)) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  const candidates = []
  const roots = [process.env['ProgramFiles'], process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
  for (const root of roots) {
    if (!root) continue
    candidates.push(path.join(root, 'DeepSeek Harness', 'resources', 'app'))
  }
  candidates.push('D:\\Software\\DeepSeek Harness\\resources\\app')
  for (const dir2 of candidates) {
    if (looksLikeApp(dir2)) return dir2
  }
  return ''
}

/** 找 <install>/resources（asar 打包态下没有 app 目录，仍然要报得出 asar 位置） */
export function findResourcesDir(appDir) {
  const fromEnv = process.env.DSH_DESKTOP_RESOURCES
  if (fromEnv && looksLikeResources(fromEnv)) return fromEnv
  if (appDir) return path.dirname(appDir)

  let dir = path.dirname(process.execPath)
  for (let i = 0; i < 8; i += 1) {
    if (looksLikeResources(dir)) return dir
    const nested = path.join(dir, 'resources')
    if (looksLikeResources(nested)) return nested
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  const guesses = [
    'D:\\Software\\DeepSeek Harness\\resources',
    process.env['ProgramFiles'] && path.join(process.env['ProgramFiles'], 'DeepSeek Harness', 'resources'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources')
  ]
  for (const guess of guesses) {
    if (guess && looksLikeResources(guess)) return guess
  }
  return ''
}

function mainPathOf(appDir) {
  return appDir ? path.join(appDir, 'lib', 'main.js') : ''
}

function asarPathOf(resources) {
  return resources ? path.join(resources, 'app.asar') : ''
}

function readSource(mainPath) {
  return fs.readFileSync(mainPath, 'utf8')
}

/**
 * 语法预检要跑 node，但宿主进程的 execPath 往往指向 Electron 的 exe（传 --check 直接报错），
 * 所以单独找一个真正的 node。
 */
function findNodeBin(appDir) {
  const fromEnv = process.env.DSH_SAFE_RESTART_NODE || process.env.DSH_NODE_BIN
  if (typeof fromEnv === 'string' && fromEnv !== '' && fs.existsSync(fromEnv)) return fromEnv
  const self = process.execPath
  if (/^node(\.exe)?$/i.test(path.basename(self))) return self
  const guesses = []
  if (appDir) {
    guesses.push(path.join(appDir, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'))
    guesses.push(path.join(path.resolve(appDir, '..', '..'), 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'))
    guesses.push(path.join(path.resolve(appDir, '..', '..'), 'runtime', 'bin', 'node.exe'))
  }
  for (const guess of guesses) {
    if (fs.existsSync(guess)) return guess
  }
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['node'], { encoding: 'utf8', timeout: 5000 })
    const first = String(out).split(/\r?\n/)[0].trim()
    if (first !== '' && fs.existsSync(first)) return first
  } catch {}
  return ''
}

/** 写完立刻用 node --check 验一遍语法，坏掉就不写，绝不留下坏文件。 */
function checkSyntax(source, appDir, label) {
  const nodeBin = findNodeBin(appDir)
  if (nodeBin === '') {
    log('warn: 没找到 node，跳过语法预检（' + label + '）')
    return
  }
  // 语法预检必须用 .mjs 后缀：node --check 对未知扩展名直接报 ERR_UNKNOWN_FILE_EXTENSION
  const checkFile = path.join(os.tmpdir(), 'dsh-safe-restart-check-' + process.pid + '-' + Date.now() + '.mjs')
  fs.writeFileSync(checkFile, source, 'utf8')
  try {
    execFileSync(nodeBin, ['--check', checkFile], { stdio: 'ignore', timeout: 60000 })
  } catch (err) {
    throw new Error(label + ' 语法检查失败，已放弃写入：' + String((err && err.message) || err))
  } finally {
    try { fs.rmSync(checkFile, { force: true }) } catch {}
  }
}

function writeSource(mainPath, source, appDir) {
  checkSyntax(source, appDir, '生成的 main.js')
  const tmp = mainPath + '.dsh-safe-restart.tmp'
  fs.writeFileSync(tmp, source, 'utf8')
  fs.renameSync(tmp, mainPath)
}

function backupPathOf(mainPath) {
  return mainPath + BACKUP_SUFFIX
}

function ensureBackup(mainPath, source) {
  const bak = backupPathOf(mainPath)
  if (!fs.existsSync(bak)) {
    fs.writeFileSync(bak, source, 'utf8')
    log('backup: ' + bak)
  }
  return bak
}

/**
 * asar 能不能就地替换。
 * 注意：Electron 是以**共享**模式占住 asar 的，所以 `open(r+)` 往往能成功，
 * 真正会失败的是写入与改名。这里直接测「改名」这个最终要做的操作，
 * 别用 open 判断——否则插件会误以为能原地替换，然后卡在最后一步。
 */
function probeWritable(file) {
  if (!fs.existsSync(file)) return false
  const now = Date.now()
  if (probeCache.file === file && now - probeCache.at < 2000) return probeCache.ok
  const probe = file + '.dsh-safe-restart-probe-' + process.pid
  try {
    fs.renameSync(file, probe)
  } catch {
    probeCache.file = file; probeCache.at = now; probeCache.ok = false
    return false
  }
  try {
    fs.renameSync(probe, file)
    probeCache.file = file; probeCache.at = now; probeCache.ok = true
    return true
  } catch {
    log('warn: probe renamed asar back failed: ' + probe)
    probeCache.file = file; probeCache.at = now; probeCache.ok = false
    return false
  }
}

const probeCache = { file: '', at: 0, ok: false }

/** 读 asar 里的 main.js 文本 */
function readAsarMain(asar) {
  let buf
  try {
    buf = readAsarFile(asar, ASAR_MAIN)
  } catch (err) {
    // 宿主可能在 asar 被替换的瞬间读到半成品；带上路径和原始错误，别再只报个光秃秃的 ENOENT
    throw new Error('读 asar 失败（' + asar + '）：' + String((err && err.message) || err))
  }
  if (!buf) throw new Error('asar 里没有 ' + ASAR_MAIN + '：' + asar)
  return buf.toString('utf8')
}

/**
 * 真正让托盘项出现在下一次启动里：
 *   - asar 可写（宿主没跑）-> 原地换成打好补丁的副本
 *   - asar 被锁（宿主在跑）-> 准备 resources/app.new，等一次交接
 */
function installIntoAsar(resources, asar, source) {
  checkSyntax(source, '', 'asar 里的 main.js')
  const staged = STAGED_DIR
  fs.mkdirSync(staged, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const built = path.join(staged, 'app-' + stamp + '.asar')
  const result = patchAsarFile(asar, ASAR_MAIN, Buffer.from(source, 'utf8'), built)
  if (!result.changed) {
    log('asar: already identical, skip')
    return { mode: 'noop', built: '' }
  }
  const verified = verifyAsar(built)
  if (!verified.ok) throw new Error('生成的 asar 校验失败：' + verified.bad.slice(0, 3).join(', '))

  if (probeWritable(asar)) {
    const bak = asar + BACKUP_SUFFIX
    if (!fs.existsSync(bak)) { fs.copyFileSync(asar, bak); log('backup: ' + bak) }
    const swap = asar + '.dsh-safe-restart.tmp'
    fs.copyFileSync(built, swap)
    fs.renameSync(swap, asar)
    try { fs.rmSync(built, { force: true }) } catch {}
    log('asar: replaced in place -> ' + asar)
    return { mode: 'asar', built: '' }
  }

  // asar 锁着：把整份打好补丁的归档暂存，交给退出后的交接进程
  const stagedAsar = path.join(staged, 'app.asar')
  // 目标可能还被上一个等待进程占着；rename 到已存在的同名文件在 Windows 上容易 EPERM，
  // 统一改成「先删目标、再复制、最后删源」。
  try { fs.rmSync(stagedAsar, { force: true }) } catch {}
  fs.copyFileSync(built, stagedAsar)
  try { fs.rmSync(built, { force: true }) } catch {}
  log('asar: locked by running host -> staged ' + stagedAsar)
  return { mode: 'staged', built: stagedAsar }
}

/** 解包目录若也在，顺手保持它是最新的（切回目录布局时不至于又失效）。 */
function stageUnpackedDir(resources, asar) {
  const appNew = path.join(resources, 'app.new')
  if (fs.existsSync(appNew) && looksLikeApp(appNew)) {
    log('staged: app.new already present and valid')
  }
  return { dir: appNew }
}

function snapshot() {
  const appDir = findAppDir()
  const mainPath = mainPathOf(appDir)
  const resources = findResourcesDir(appDir)
  const asar = asarPathOf(resources)
  const asarExists = !!asar && fs.existsSync(asar)
  const asarWritable = asarExists ? probeWritable(asar) : false

  let dirState = 'missing'
  let dirPatched = false
  let dirSize = 0
  if (mainPath && fs.existsSync(mainPath)) {
    try {
      const src = readSource(mainPath)
      dirSize = Buffer.byteLength(src, 'utf8')
      dirState = patchStatus(src)
      dirPatched = dirState === 'patched'
    } catch (err) {
      log('read dir main.js failed: ' + String((err && err.message) || err))
      dirState = 'unknown'
    }
  }

  let asarState = 'missing'
  let asarPatched = false
  let asarError = ''
  if (asarExists) {
    try {
      asarState = patchStatus(readAsarMain(asar))
      asarPatched = asarState === 'patched'
    } catch (err) {
      asarState = 'unknown'
      asarError = String((err && err.message) || err)
    }
  }

  // Electron：asar 存在就以 asar 为准，目录补丁等于没打
  const effective = asarExists ? (asarPatched ? 'patched' : 'unpatched') : (dirPatched ? 'patched' : 'unpatched')
  const layout = asarExists ? 'asar' : (appDir ? 'unpacked' : (resources ? 'missing' : 'unknown'))

  const stagedAsar = path.join(STAGED_DIR, 'app.asar')
  return {
    ok: true,
    version: VERSION,
    platform: process.platform,
    appDir,
    resources,
    layout,
    effective,
    patched: effective === 'patched',
    active: asarExists ? 'asar' : 'dir',
    asar,
    asarExists,
    asarWritable,
    asarState,
    asarPatched,
    asarError,
    mainPath: mainPath || '',
    dirState,
    dirPatched,
    dirSize,
    stagedAsar: fs.existsSync(stagedAsar) ? stagedAsar : '',
    install: readInstallState(),
    needsRestart: runtime.changed,
    restartWhy: runtime.changed ? '主进程代码已经在内存里，改的是磁盘文件，重启一次才会出现托盘项' : '',
    lastAction: runtime.lastAction,
    lastError: runtime.lastError,
    backup: mainPath ? backupPathOf(mainPath) : '',
    backupExists: mainPath ? fs.existsSync(backupPathOf(mainPath)) : false,
    asarBackup: asarExists ? asar + BACKUP_SUFFIX : '',
    asarBackupExists: asarExists ? fs.existsSync(asar + BACKUP_SUFFIX) : false,
    dataDir: DATA_DIR,
    mark: MARK,
    log: logTail(25)
  }
}

/** 某个 main.js 文本要不要打补丁 -> 需要就返回新文本 */
function patchText(source, where) {
  const state = patchStatus(source)
  if (state === 'patched') return { source, changed: false, state }
  if (state === 'unknown') {
    throw new Error(where + ' 的结构与预期不符（可能是别的 DSH 版本或已被其它补丁改过），未做任何修改')
  }
  return applyPatch(source)
}

function doApply() {
  const appDir = findAppDir()
  const resources = findResourcesDir(appDir)
  if (!resources) {
    throw new Error('找不到 DeepSeek Harness 的 resources 目录；可设置 DSH_DESKTOP_APP_DIR / DSH_DESKTOP_RESOURCES 指定')
  }
  if (process.platform !== 'win32') throw new Error('目前只支持 Windows 桌面端（托盘菜单）')

  const asar = asarPathOf(resources)
  const messages = []

  // 1) asar 是实际生效的那一份，先处理它
  if (fs.existsSync(asar)) {
    const source = readAsarMain(asar)
    const result = patchText(source, 'asar 里的 lib/main.js')
    if (!result.changed) {
      messages.push('asar 已经是补丁状态')
      log('apply(asar): already patched')
    } else {
      const installed = installIntoAsar(resources, asar, result.source)
      if (installed.mode === 'asar') {
        messages.push('已写回 app.asar（下次启动生效）')
        runtime.changed = true
        log('apply(asar): patched in place')
      } else if (installed.mode === 'staged') {
        // 归档锁着：自动排一个等待进程，DSH 一退出就换好并重新打开。
        // 绝不能要求用户「退出前先点按钮」——退出后网页就没了。
        try {
          writeIntent('patch')
          const queued = launchQueuedInstaller(resources, asar, 'patch')
          messages.push('替换件已备好，并已排队（pid ' + (queued ? queued.pid : '?') + '）')
          messages.push('现在正常退出 DSH 即可：它退出后会自动换上补丁并重新打开 DSH，托盘里就有「重启 DeepSeek Harness」')
          runtime.lastAction = 'queued'
        } catch (err) {
          messages.push('替换件已备好：' + installed.built)
          messages.push('自动排队失败（' + String((err && err.message) || err) + '），请退出 DSH 后双击安装目录的「应用-安装托盘补丁.cmd」')
          runtime.lastAction = 'staged'
          runtime.lastError = String((err && err.message) || err)
        }
        runtime.lastError = runtime.lastAction === 'queued' ? '' : runtime.lastError
        const snap = snapshot()
        snap.notes = messages
        return snap
      }
      stageUnpackedDir(resources, asar)
    }
  }

  // 2) 解包目录里有 main.js 也一并保持补丁，免得以后切回目录布局又失效
  if (appDir) {
    const mainPath = mainPathOf(appDir)
    if (fs.existsSync(mainPath)) {
      try {
        const src = readSource(mainPath)
        const result = patchText(src, 'resources/app/lib/main.js')
        if (result.changed) {
          ensureBackup(mainPath, src)
          writeSource(mainPath, result.source, appDir)
          messages.push('解包目录也已同步')
          runtime.changed = true
          log('apply(dir): patched ' + mainPath)
        }
      } catch (err) {
        log('apply(dir) skipped: ' + String((err && err.message) || err))
        messages.push('目录那份没动：' + String((err && err.message) || err))
      }
    }
  }

  runtime.lastAction = 'applied'
  runtime.lastError = ''
  const snap = snapshot()
  snap.notes = messages
  return snap
}

function doRevert() {
  const appDir = findAppDir()
  const resources = findResourcesDir(appDir)
  const asar = asarPathOf(resources)
  const messages = []

  if (asar && fs.existsSync(asar)) {
    const source = readAsarMain(asar)
    const state = patchStatus(source)
    if (state === 'patched') {
      const result = revertPatch(source)
      checkSyntax(result.source, '', '还原后的 main.js')

      // 先把「无补丁版」整个归档造好；能不能立刻换上取决于 asar 是否被占用。
      const staged = path.join(STAGED_DIR, 'app.asar')
      const built = path.join(STAGED_DIR, 'revert-' + Date.now() + '.asar')
      fs.mkdirSync(STAGED_DIR, { recursive: true })
      const p = patchAsarFile(asar, ASAR_MAIN, Buffer.from(result.source, 'utf8'), built)
      if (!p.changed) {
        messages.push('asar 里本来就没有补丁，无需还原')
        runtime.lastAction = 'revert-noop'
        const snap = snapshot()
        snap.notes = messages
        return snap
      }
      const verified = verifyAsar(built)
      if (!verified.ok) throw new Error('生成的 asar 校验失败：' + verified.bad.slice(0, 3).join(', '))

      if (probeWritable(asar)) {
        const bak = asar + BACKUP_SUFFIX
        if (!fs.existsSync(bak)) { fs.copyFileSync(asar, bak); log('backup: ' + bak) }
        const swap = asar + '.dsh-safe-restart.tmp'
        fs.copyFileSync(built, swap)
        fs.renameSync(swap, asar)
        try { fs.rmSync(built, { force: true }) } catch {}
        messages.push('app.asar 已还原（重启 DSH 后托盘项消失）')
        runtime.changed = true
        log('revert(asar): clean')
      } else {
        // 运行中的宿主锁着 asar：和「打补丁」一样排队，等它退出后自动换上无补丁版。
        try { fs.rmSync(staged, { force: true }) } catch {}
        fs.copyFileSync(built, staged)
        try { fs.rmSync(built, { force: true }) } catch {}
        try {
          writeIntent('revert')
          const queued = launchQueuedInstaller(resources, asar, 'revert')
          messages.push('已排队（pid ' + (queued ? queued.pid : '?') + '）：现在退出 DSH，它会自动还原并重新打开，托盘项就没了')
          runtime.lastAction = 'revert-queued'
          runtime.lastError = ''
        } catch (err) {
          messages.push('还原件已备好：' + staged)
          messages.push('自动排队失败（' + String((err && err.message) || err) + '），退出 DSH 后双击「应用-安装托盘补丁.cmd」')
          runtime.lastAction = 'revert-staged'
          runtime.lastError = String((err && err.message) || err)
        }
      }
    } else {
      messages.push('asar 里没有补丁')
    }
  }

  const mainPath = mainPathOf(appDir)
  if (mainPath && fs.existsSync(mainPath)) {
    const src = readSource(mainPath)
    if (patchStatus(src) === 'patched') {
      const result = revertPatch(src)
      writeSource(mainPath, result.source, appDir)
      messages.push('解包目录已还原')
      runtime.changed = true
    }
  }

  if (runtime.lastAction !== 'revert-queued' && runtime.lastAction !== 'revert-staged') {
    runtime.lastAction = 'reverted'
    runtime.lastError = ''
  }
  const snap = snapshot()
  snap.notes = messages
  return snap
}

function handoffScriptPath() {
  const candidates = [
    process.env.DSH_SAFE_RESTART_INSTALL_SCRIPT,
    path.join(PACKAGE_ROOT, 'scripts', 'install-asar.ps1')
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '' && fs.existsSync(candidate)) return candidate
  }
  return ''
}

function readInstallState() {
  const file = path.join(STAGED_DIR, 'install-state.json')
  const state = readJson(file)
  if (!state) return null
  let alive = false
  if (typeof state.pid === 'number' && state.pid > 0) {
    try { process.kill(state.pid, 0); alive = true } catch { alive = false }
  }
  return {
    phase: String(state.phase || ''),
    detail: String(state.detail || ''),
    updatedAt: String(state.updated_at || ''),
    pid: typeof state.pid === 'number' ? state.pid : 0,
    alive,
    file
  }
}

/**
 * 某个 pid 是不是我们拉起的那个等待进程。
 * 只看 `process.kill(pid, 0)` 不够——Windows 的 pid 会被复用，
 * 旧状态文件里的号可能已经属于别的进程（比如 explorer），
 * 那样就会误判「已在排队」而不真正启动，撤销/打补丁都会假成功。
 */
function isOurInstaller(pid) {
  if (!pid || pid <= 0) return false
  try { process.kill(pid, 0) } catch { return false }
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '$p=Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '" -ErrorAction SilentlyContinue;' +
      'if($p){ Write-Output ($p.Name + "|" + ($p.CommandLine -replace "`r|`n"," ")) }'
    ], { encoding: 'utf8', timeout: 20000, windowsHide: true })
    const line = String(out || '').trim()
    if (line === '') return false
    const name = line.split('|')[0] || ''
    if (!/powershell/i.test(name)) return false
    return /install-asar\.ps1|-EncodedCommand/i.test(line)
  } catch {
    return false
  }
}

/**
 * 等待进程的「意图」：这次排队是要换上补丁，还是要换回无补丁版。
 * 复用旧进程前必须比对意图——否则「撤销」会复用一个打补丁的旧进程，
 * 它退出后把补丁版换上去，撤销就等于没做。
 */
function intentFile() {
  return path.join(STAGED_DIR, 'intent.json')
}

function readIntent() {
  const j = readJson(intentFile())
  return j && typeof j.action === 'string' ? j.action : ''
}

function writeIntent(action) {
  try {
    fs.mkdirSync(STAGED_DIR, { recursive: true })
    fs.writeFileSync(intentFile(), JSON.stringify({ action, at: new Date().toISOString() }, null, 2), 'utf8')
  } catch {}
}

/**
 * 拉起等待进程。必须脱离 DSH 的进程树：普通 spawn 出来的子进程会跟着 DSH 一起被杀，
 * 那就回到「没人接管」的老问题。Windows 上让系统 (WMI) 去创建进程，
 * 父进程是 wmiprvse 而不是 DSH，DSH 退出不会连带它。
 */
function launchQueuedInstaller(resources, asar, action) {
  const script = handoffScriptPath()
  if (script === '') throw new Error('找不到排队脚本 scripts\\install-asar.ps1')
  const staged = path.join(STAGED_DIR, 'app.asar')
  if (!fs.existsSync(staged)) throw new Error('没有待替换的归档：' + staged)
  const want = action === 'revert' ? 'revert' : 'patch'

  const exe = process.env.DSH_SAFE_RESTART_EXE ||
    path.join(path.dirname(path.dirname(resources)), 'DeepSeek Harness.exe')
  const statePath = path.join(STAGED_DIR, 'install-state.json')
  const quote = (v) => "'" + String(v).replace(/'/g, "''") + "'"
  const encoded = (v) => Buffer.from(v, 'utf16le').toString('base64')

  const current = readInstallState()
  if (current && current.alive && isOurInstaller(current.pid) && readIntent() === want &&
      (current.phase === 'starting' || current.phase === 'waiting_for_quit' || current.phase === 'waiting_for_unlock' || current.phase === 'swapping')) {
    log('queue: installer already waiting (pid ' + current.pid + ', intent ' + want + ')')
    return current
  }
  // 意图不一致（或来源不明）：先把旧进程请走，让它别拿错的暂存件去换
  if (current && current.alive && isOurInstaller(current.pid) && readIntent() !== want) {
    try { process.kill(current.pid) } catch {}
    log('queue: dropped stale installer pid ' + current.pid + ' (intent changed to ' + want + ')')
    for (let i = 0; i < 10; i += 1) {
      if (!isOurInstaller(current.pid)) break
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Milliseconds 150'], { timeout: 5000, windowsHide: true })
    }
  }

  const invoke = [
    '$ProgressPreference="SilentlyContinue";',
    '&', quote(script),
    '-Resources', quote(resources),
    '-Staged', quote(staged),
    '-StatePath', quote(statePath),
    '-Exe', quote(exe),
    '-WaitSeconds', '1800'
  ].join(' ')

  const helper = "'-NoProfile -ExecutionPolicy Bypass -EncodedCommand " + encoded(invoke) + "'"
  const broker = [
    '$ErrorActionPreference="Stop"',
    '$ProgressPreference="SilentlyContinue"',
    "$exe=Join-Path $PSHOME 'powershell.exe'",
    '$a=' + helper,
    "$startup=([wmiclass]'Win32_ProcessStartup').CreateInstance()",
    '$startup.ShowWindow=0',
    "$r=([wmiclass]'Win32_Process').Create($exe + ' ' + $a, $env:TEMP, $startup)",
    'if ($r.ReturnValue -ne 0) { throw ("WMI create failed: " + $r.ReturnValue) }',
    'Write-Output ("pid=" + $r.ProcessId)'
  ].join('\n')

  let out = ''
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(broker)], {
      encoding: 'utf8', timeout: 60000, windowsHide: true
    })
  } catch (err) {
    throw new Error('排队进程启动失败：' + String((err && err.message) || err))
  }
  log('queue: launched ' + String(out || '').trim().replace(/\s+/g, ' '))

  // 子进程要过一小会儿才写出 install-state.json；这里把 broker 拿到的 pid 先回填，
  // 免得面板显示「pid ?」，也免得紧接着的判断以为没排上队。
  const known = /pid=(\d+)/.exec(String(out || ''))
  const pid = known ? Number(known[1]) : 0
  for (let i = 0; i < 10; i += 1) {
    const state = readInstallState()
    if (state && state.pid > 0 && state.alive) return state
    if (i === 0 && pid > 0) writeJson(path.join(STAGED_DIR, 'install-state.json'), {
      updated_at: new Date().toISOString(),
      pid,
      token: '',
      phase: 'starting',
      detail: '',
      resources,
      staged
    })
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Milliseconds 120'], { timeout: 5000, windowsHide: true })
  }
  return readInstallState() || (pid > 0 ? { pid, phase: 'starting', alive: true, file: path.join(STAGED_DIR, 'install-state.json') } : null)
}

/**
 * 「打补丁」的统一入口。
 * asar 能当场改就当场改；被运行中的宿主锁住时，先把替换件备好，
 * 再自动排队——DSH 一退出就由独立的进程换上并重新拉起 DSH。
 * 不需要用户退出前点任何按钮（退出后网页就没了，也点不到）。
 */
function doInstallStaged() {
  const appDir = findAppDir()
  const resources = findResourcesDir(appDir)
  if (!resources) throw new Error('找不到 resources 目录')
  const asar = asarPathOf(resources)
  const staged = path.join(STAGED_DIR, 'app.asar')
  const notes = []

  // 1) 宿主没在跑 / 归档可写 -> 立刻换
  if (probeWritable(asar)) {
    if (!fs.existsSync(staged)) throw new Error('没有待替换的归档：' + staged)
    const bak = asar + BACKUP_SUFFIX
    if (!fs.existsSync(bak)) { fs.copyFileSync(asar, bak); log('backup: ' + bak) }
    const swap = asar + '.dsh-safe-restart.tmp'
    fs.copyFileSync(staged, swap)
    fs.renameSync(swap, asar)
    try { fs.rmSync(staged, { force: true }) } catch {}
    try { fs.rmSync(path.join(STAGED_DIR, 'install-state.json'), { force: true }) } catch {}
    runtime.lastAction = 'installed'
    runtime.changed = true
    log('install: staged asar -> ' + asar)
    const snap = snapshot()
    snap.notes = ['已换上打好补丁的 app.asar；重启 DSH 后托盘就有重启按钮']
    return snap
  }

  // 2) 归档锁着 -> 排队，等 DSH 退出后自动执行
  if (!fs.existsSync(staged)) {
    const source = readAsarMain(asar)
    const result = patchText(source, 'asar 里的 lib/main.js')
    if (!result.changed) {
      notes.push('asar 里已经是补丁状态')
      runtime.lastAction = 'apply-noop'
      const snap = snapshot()
      snap.notes = notes
      return snap
    }
    installIntoAsar(resources, asar, result.source)
    notes.push('替换件已生成')
  }
  writeIntent('patch')
  const queued = launchQueuedInstaller(resources, asar, 'patch')
  runtime.lastAction = 'queued'
  runtime.lastError = ''
  notes.push('已排队：现在正常退出 DSH（托盘「退出」），它一退出就会自动换上并重新打开，托盘里就有重启按钮了')
  const snap = snapshot()
  snap.queued = queued
  snap.notes = notes
  return snap
}

function sendJson(res, code, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(body.length)
  })
  res.end(body)
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { req.destroy(); resolve(''); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(''))
  })
}

/**
 * 启动时全自动维护补丁。
 *
 * 设计目标：用户不需要点任何按钮。
 *   - asar 已是补丁态      -> 什么都不做
 *   - asar 可写（宿主没跑）  -> 当场打上
 *   - asar 被运行中的宿主锁住 -> 备好补丁件并排队，用户下次退出 DSH 时自动换上
 * 失败只记日志，绝不影响 DSH 启动。
 */
function ensurePatchedOnBoot() {
  try {
    const appDir = findAppDir()
    const resources = findResourcesDir(appDir)
    const asar = asarPathOf(resources)
    if (asar && fs.existsSync(asar)) {
      const state = patchStatus(readAsarMain(asar))
      if (state === 'patched') { log('boot: asar already patched'); return }
      if (state === 'unknown') { log('boot: asar main.js layout unknown, skip'); return }
      if (probeWritable(asar)) {
        doApply()
        log('boot: applied into app.asar — 下次启动 DSH 托盘项生效')
        return
      }
      // 锁着：自动备件 + 排队，等宿主退出后自己换上
      if (readIntent() === 'revert') {
        log('boot: asar unpatched and a revert is queued — leaving it alone')
        return
      }
      log('boot: asar locked & unpatched -> preparing and queueing the patched archive')
      doApply()
      return
    }
    const mainPath = mainPathOf(appDir)
    if (!mainPath || !fs.existsSync(mainPath)) {
      log('boot: 既没有 app.asar 也没有 resources/app/lib/main.js')
      return
    }
    const state = patchStatus(readSource(mainPath))
    if (state === 'patched') { log('boot: dir already patched'); return }
    if (state !== 'clean') { log('boot: unknown main.js layout, skip'); return }
    doApply()
    log('boot: re-applied after client update — 重启一次 DSH 生效')
  } catch (err) {
    runtime.lastError = String((err && err.message) || err)
    log('boot failed: ' + runtime.lastError)
  }
}

/**
 * 插件入口。
 *
 * 从 0.3.0 起完全无感：没有设置页、没有按钮。
 * 启动时自动维护托盘补丁；归档被运行中的宿主锁住就自动排队，
 * 用户下次正常退出 DSH 时由独立进程完成替换并重新拉起。
 */
function apply(ctx) {
  ensurePatchedOnBoot()
  writeJson(STATE_FILE, {
    version: VERSION,
    lastBoot: new Date().toISOString(),
    appDir: findAppDir(),
    resources: findResourcesDir(findAppDir())
  })

  // 只保留两个只读接口，供排查问题时手工查（不对外提供按钮）：
  //   GET /safe-restart/state   -> 当前状态快照
  const webServer = (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined) || ctx.webServer
  if (!webServer || typeof webServer.register !== 'function') return

  const disposers = []
  try {
    disposers.push(webServer.register({
      kind: 'exact',
      path: ROUTE + '/state',
      handler: (req, res) => {
        if ((req.method || 'GET').toUpperCase() !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
        try { sendJson(res, 200, snapshot()) } catch (err) { sendJson(res, 500, { ok: false, error: String((err && err.message) || err) }) }
      }
    }))
  } catch (err) { log('route failed: ' + err.message) }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const d of disposers.splice(0)) { try { if (typeof d === 'function') d() } catch {} }
    })
  }
}

export { name, inject, apply }
