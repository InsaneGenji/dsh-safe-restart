/**
 * dsh-safe-restart — app.asar 读写（无外部依赖）
 *
 * 为什么需要它：Electron 里 app.asar 优先于同名 resources/app 目录。
 * 目录里的 lib/main.js 打得再漂亮，只要 asar 还在，宿主加载的就是 asar 里那份，
 * 托盘补丁等于没打——面板却还在说「补丁已生效」。这就是 0.1.3 及以前版本的 bug。
 *
 * asar 格式（Electron）：
 *   u32 0x00000004 | u32 headerPickleSize | u32 headerSize | u32 headerStringSize
 *   headerPickleSize 字节（含 4+4 的 pickle 头与 JSON），之后是全部文件内容
 *   JSON 里每个文件是 { size, offset }，offset 相对第一个数据字节
 *   可选 integrity: { algorithm, hash, blockSize, blocks[] }，按 blockSize 分块 SHA256
 *
 * 打补丁走「追加」：新 header 写前，原数据整体后移（偏移是相对的，不用改），
 * 补丁内容追加在末尾，只改它自己的 offset。省掉 240MB 的重排与校验。
 */
// Electron 给 node:fs 打了 asar 补丁（把 app.asar 当目录），二进制读写归档必须走
// original-fs；raw-fs.js 优先用它，纯 Node 环境自动回退 node:fs。
import fs from './raw-fs.js'
import crypto from 'node:crypto'

const HEAD = 16
const CHUNK = 8 * 1024 * 1024

function readHeader(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(HEAD)
    fs.readSync(fd, head, 0, HEAD, 0)
    const pickleSize = head.readUInt32LE(4)
    const jsonSize = head.readUInt32LE(12)
    if (head.readUInt32LE(0) !== 4 || pickleSize <= 0 || jsonSize <= 0 || jsonSize > 64 * 1024 * 1024) {
      throw new Error('不是合法的 asar（header 尺寸异常）')
    }
    const raw = Buffer.alloc(jsonSize)
    fs.readSync(fd, raw, 0, jsonSize, HEAD)
    const tree = JSON.parse(raw.toString('utf8'))
    // 数据区起点 = pickle 自身 8 字节头 + pickleSize（pickle 里已含 JSON 的 padding）
    const dataStart = 8 + pickleSize
    return { fd, tree, jsonSize, pickleSize, dataStart, fileSize: fs.statSync(file).size }
  } catch (err) {
    try { fs.closeSync(fd) } catch {}
    throw err
  }
}

function walk(node, rel, out) {
  const entries = node.files || {}
  for (const name of Object.keys(entries)) {
    const child = entries[name]
    const childRel = rel === '' ? name : rel + '/' + name
    if (child.files != null) { walk(child, childRel, out); continue }
    out.push({ rel: childRel, node: child })
  }
  return out
}

export function isAsar(file) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const head = Buffer.alloc(HEAD)
      fs.readSync(fd, head, 0, HEAD, 0)
      return head.readUInt32LE(0) === 4 && head.readUInt32LE(8) === head.readUInt32LE(4) - 4
    } finally { fs.closeSync(fd) }
  } catch {
    return false
  }
}

/** 列出 asar 里的全部文件 */
export function listAsar(file) {
  const { fd, tree, dataStart } = readHeader(file)
  try {
    return walk(tree, '', []).map((e) => ({
      rel: e.rel,
      size: typeof e.node.size === 'number' ? e.node.size : 0,
      offset: Number(e.node.offset || 0) + dataStart,
      unpacked: e.node.unpacked === true
    }))
  } finally { fs.closeSync(fd) }
}

/** 读 asar 内一个文件的内容（返回 Buffer，找不到返回 null） */
export function readAsarFile(file, rel, asarList) {
  const entry = (asarList || listAsar(file)).find((e) => e.rel === rel)
  if (!entry || entry.unpacked) return null
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(entry.size)
    if (entry.size > 0) fs.readSync(fd, buf, 0, entry.size, entry.offset)
    return buf
  } finally { fs.closeSync(fd) }
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function integrityOf(buf, template) {
  const algorithm = (template && template.algorithm) || 'SHA256'
  const blockSize = (template && template.blockSize) || 4194304
  const blocks = []
  if (buf.length === 0) blocks.push(sha256(buf))
  for (let at = 0; at < buf.length; at += blockSize) {
    blocks.push(sha256(buf.subarray(at, Math.min(at + blockSize, buf.length))))
  }
  return { algorithm, hash: sha256(buf), blockSize, blocks }
}

/**
 * 生成打了补丁的 asar 副本：原样保留其它文件，rel 的内容追加到末尾并改指 offset。
 * 返回 { out, changed, reason }
 */
export function patchAsarFile(srcFile, rel, nextBuf, outFile) {
  const { fd, tree, dataStart, fileSize } = readHeader(srcFile)
  let entries
  try {
    entries = walk(tree, '', [])
  } finally {
    fs.closeSync(fd)
  }
  const target = entries.find((e) => e.rel === rel)
  if (!target) throw new Error('asar 里没有 ' + rel)
  if (target.node.unpacked === true) throw new Error(rel + ' 是 unpacked 文件，不在归档里')
  if (typeof target.node.link === 'string') throw new Error(rel + ' 是符号链接')

  const oldBuf = readAsarFile(srcFile, rel)
  if (oldBuf && oldBuf.equals(nextBuf)) return { out: '', changed: false, reason: '内容相同' }

  // 追加位置：所有既有文件之后的相对偏移
  const appendAt = fileSize - dataStart
  target.node.offset = String(appendAt)
  target.node.size = nextBuf.length
  if (target.node.integrity) target.node.integrity = integrityOf(nextBuf, target.node.integrity)

  const json = Buffer.from(JSON.stringify(tree), 'utf8')
  const pad = (4 - (json.length % 4)) % 4
  const padded = Buffer.concat([json, Buffer.alloc(pad, 0)])
  const pickleBody = 4 + padded.length
  const nextPickleSize = pickleBody + 4
  const nextDataStart = 8 + nextPickleSize

  const head = Buffer.alloc(HEAD)
  head.writeUInt32LE(4, 0)
  head.writeUInt32LE(nextPickleSize, 4)
  head.writeUInt32LE(pickleBody, 8)
  head.writeUInt32LE(json.length, 12)
  const padBuf = Buffer.alloc(4)
  padBuf.writeUInt32LE(pad, 0)

  const tmp = outFile || (srcFile + '.dsh-safe-restart.new')
  const inFd = fs.openSync(srcFile, 'r')
  const outFd = fs.openSync(tmp, 'w')
  try {
    fs.writeSync(outFd, head, 0, HEAD, 0)
    fs.writeSync(outFd, padded, 0, padded.length, HEAD)
    fs.writeSync(outFd, padBuf, 0, 4, HEAD + padded.length)
    // 老文件的 offset 是相对旧 dataStart 的，dataStart 一改，整段数据要跟着挪 delta
    let outAt = nextDataStart
    let srcAt = dataStart
    const buf = Buffer.alloc(CHUNK)
    let left = fileSize - dataStart
    while (left > 0) {
      const want = Math.min(CHUNK, left)
      const got = fs.readSync(inFd, buf, 0, want, srcAt)
      if (got <= 0) throw new Error('读 asar 数据中断（剩余 ' + left + ' 字节）')
      fs.writeSync(outFd, buf, 0, got, outAt)
      srcAt += got
      outAt += got
      left -= got
    }
    fs.writeSync(outFd, nextBuf, 0, nextBuf.length, outAt)
  } finally {
    try { fs.closeSync(inFd) } catch {}
    fs.closeSync(outFd)
  }
  return { out: tmp, changed: true, reason: '', bytes: fs.statSync(tmp).size }
}

/** 校验：header 可解析、每个文件都落在文件范围内 */
export function verifyAsar(file) {
  const { fd, tree, dataStart, fileSize } = readHeader(file)
  try {
    const entries = walk(tree, '', [])
    const bad = []
    for (const e of entries) {
      const node = e.node
      if (node.unpacked === true || typeof node.link === 'string') continue
      const off = dataStart + Number(node.offset || 0)
      const size = typeof node.size === 'number' ? node.size : 0
      if (off + size > fileSize) bad.push(e.rel)
    }
    return { ok: bad.length === 0, files: entries.length, bad }
  } finally { fs.closeSync(fd) }
}

export { readHeader as _readHeader }
