import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import zlib from 'node:zlib'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const code = ts.transpileModule(fs.readFileSync(new URL('../src/aggregate.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText

// 用 zstd 可跳过帧撑开文件，独立验证物理读量、完整帧边界与全量折叠结果。
const MiB = 1024 * 1024
function padding(size) {
  const buf = Buffer.alloc(size)
  buf.writeUInt32LE(0x184d2a50)
  buf.writeUInt32LE(size - 8, 4)
  return buf
}

function frame(turn, inputTokens) {
  const message = { source: { provider: 'test', model: 'm' } }
  const data = { turn, step: 1, message, usage: { inputTokens, outputTokens: 0 } }
  return zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'assistant/message', time: 1700000000000, data }) + '\n'))
}

function fixture() {
  const name = 'session.v4.jsonl.zstd'
  let file, stamp = 0, bytes = 0, open = 0, saved
  const io = {
    readdirSync: (_, opts) => opts ? [{ name, isFile: () => true, isDirectory: () => false }] : [],
    statSync: () => ({ size: file.length, mtimeMs: stamp }),
    readFileSync(p) {
      if (!p.endsWith(name)) throw new Error('ENOENT')
      bytes += file.length
      return file
    },
    openSync() { open++; return 1 },
    closeSync() { open-- },
    readSync(fd, buf, offset, length, pos) {
      const n = file.copy(buf, offset, pos, pos + length)
      bytes += n
      return n
    },
    mkdirSync() {}, renameSync() {},
    writeFileSync(_, json) { saved = JSON.parse(json).sessions[name] },
  }
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', code)(id => id === 'node:fs' ? io : require(id), mod, mod.exports)
  return async (buf, expectedBytes) => {
    file = buf
    stamp++
    bytes = 0
    const result = await mod.exports.scan()
    assert.equal(open, 0)
    const { folded, resume } = mod.exports.foldZstdSession(buf)
    assert.equal(result.source.decoded, 1)
    assert.equal(saved.r, resume.r)
    assert.equal(saved.h, resume.h)
    assert.deepEqual(saved.days, folded.days)
    assert.deepEqual(result.models, folded.models)
    if (expectedBytes !== undefined) assert.equal(bytes, expectedBytes)
  }
}

test('大日志仅读头尾窗口和新增帧，跨帧替换、撕裂补全与全量折叠一致', async () => {
  const scan = fixture()
  const first = Buffer.concat([padding(2 * MiB), frame(1, 10)])
  await scan(first, first.length)
  const next = frame(1, 20), last = frame(2, 30)
  const half = last.subarray(0, 15)
  await scan(Buffer.concat([first, next, half]), MiB + next.length + half.length)
  await scan(Buffer.concat([first, next, last]), MiB + last.length)
  const more = Buffer.concat([padding(MiB), frame(3, 40)])
  await scan(Buffer.concat([first, next, last, more]), MiB + more.length)
})

test('小文件跨入大文件区间、边界前用量改写和日志截断均能重算', async () => {
  const scan = fixture()
  const small = Buffer.concat([padding(MiB / 2), frame(1, 10)])
  await scan(small, small.length)
  const big = Buffer.concat([small, padding(MiB), frame(2, 20)])
  await scan(big, big.length)
  await scan(Buffer.concat([small, padding(MiB), frame(2, 40), frame(3, 50)]))
  await scan(small, small.length)
})
