/**
 * 用量聚合（host 侧）：解码耐久会话日志 → 按本地日分桶 → 指标计算。
 *
 * 数据源与折叠规则（2026-09 实测验证）：
 *  1. 耐久会话日志 `~/.dsh/sessions/<cwd>/<sessionId>/session.v4.jsonl.zstd`：
 *     多帧 zstd（每批 append 一帧），`zlib.zstdDecompressSync` 单次只能解出首帧，
 *     故本模块自带帧头解析器逐帧解码（含撕裂尾部 resync 容错）。
 *     每条事件带顶层 `time`（本地毫秒），`assistant/message.data.usage` /
 *     `assistant/attempt` 流尾 usage 携带 token 计数 → 按 time 归入本地日。
 *  2. 折叠语义逐行镜像 dsh-token-meter 的 tokenUsage 投影
 *     （同 turn/step 的替换语义，retry-started 或带 finish 的 attempt 结束替换）：
 *     与 session_projcache 的 `rows.tokenUsage.val.totals` 逐会话精确一致
 *     （实测16/16 双有会话零差异），因此天级分桶和累计口径同源一致。
 *  3. 仅有投影缓存、日志已被清理的会话（孤儿）按 identity.createdAt 归日，
 *     避免累计口径塌缩。
 *
 * 增量缓存：`~/.dsh/storages/usage-heatmap/cache.json`，按 (mtime,size) 判变更，
 * 只重扫变更文件；未变更文件复用缓存分桶。变更文件默认**增量续扫**：日志仅追加，
 * 条目持久化「已消费帧边界 + 折叠状态快照」，只解码折叠尾部新帧（append 不变性
 * 自证失败时回退全量折叠，自愈）。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

/** 一个会话某天的分桶：[uncachedInput, output, cacheRead, cacheWrite] */
export type DayBuckets = Record<string, [number, number, number, number]>

/** 模型分桶："provider/model" → [uncachedInput, output, cacheRead, cacheWrite] */
export type ModelBuckets = Record<string, [number, number, number, number]>

/** 日×模型分桶：本地日 → 模型 → [uncachedInput, output, cacheRead, cacheWrite]（日期堆叠柱状图数据源） */
export type DayModelBuckets = Record<string, ModelBuckets>

export interface LogSessionEntry {
  /** sessions 根目录下的相对路径（稳定键） */
  path: string
  mtime: number
  size: number
  /** 日志 header 的 id（session-<uuid>） */
  id: string
  cwd: string
  title: string
  /** 首/末事件时间（ms） */
  first: number
  last: number
  days: DayBuckets
  /** 模型分桶（同 ModelBuckets）。缺 / mv 不符 = 不可信，下次扫描对该文件全量重折补齐 */
  models?: ModelBuckets
  /** 日×模型分桶（同 DayModelBuckets）。缺 = 旧条目，随 mv 门一起全量重折补齐 */
  dayModels?: DayModelBuckets
  /** 模型口径版本（MODELS_V） */
  mv?: number
  turns: number
  steps: number
  /**
   * 增量续扫（会话日志仅追加，dsh-session-persistence-jsonl README：committed events are
   * never rewritten）：r = 已消费的完整帧字节边界（下次只解折叠 r 之后的新帧；撕裂/未闭合
   * 尾帧不计入消费，其起点即下次续扫的安全边界）。条目缺 r 或 r<0 = 不可续扫（旧缓存条目，
   * 下次变更时全量折叠并补齐本组字段，自动升级）。
   */
  r?: number
  /** 前缀 [0,r) 的头尾采样 sha256（append-only 守卫，非任意改写检测，见 digestPrefix） */
  h?: string
  /** 折叠状态机 st.last 快照（跨扫描边界的同 turn+step usage 替换去重依赖它），null = 无 */
  u?: { turn?: number; step?: number; day: string; b: [number, number, number, number]; m?: string } | null
  /** turnSet 快照（轮数计数；缺 = 旧条目，不可续扫） */
  t?: number[]
}

export interface OrphanProjEntry {
  /** projcache 文件名（裸 uuid） */
  id: string
  created: number
  /** projcache 文件 mtime（判变更） */
  mtime: number
  day: string
  b: [number, number, number, number]
  turns: number
  steps: number
  title: string
  cwd: string
}

interface CacheDoc {
  version: number
  sessions: Record<string, LogSessionEntry>
  orphans: Record<string, OrphanProjEntry>
  /** 日志被删除后仍保留已折叠分桶（删除会话不丢历史用量） */
  archived: Record<string, LogSessionEntry>
  lastRun: number
}

export interface UsageMetrics {
  totalTokens: number
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  activeDays: number
  firstDay: string | null
  lastDay: string | null
  currentStreak: number
  longestStreak: number
  peakDay: { day: string; tokens: number } | null
  avgPerActiveDay: number
  sessions: number
  /** 会话拆分：主会话 / 子代理会话（含已归档） */
  mainSessions: number
  subagentSessions: number
  subagentTokens: number
  /** 已删除但已归档保留的会话 */
  deletedSessions: number
  deletedTokens: number
  turns: number
  steps: number
  longestSession: { ms: number; title: string; cwd: string } | null
  cacheReadShare: number
  todayTokens: number
  yesterdayTokens: number
  weekTokens: number
  prevWeekTokens: number
  monthTokens: number
}

export interface ScanResult {
  /** 本地日 → 当日总 token（client 热力图直接消费；payloadFrom 透传为 payload.days） */
  dayTotals: Record<string, number>
  metrics: UsageMetrics
  /** 模型 → [uncachedInput, output, cacheRead, cacheWrite]。仅含带模型字段的用量；已删会话/孤儿投影无模型明细，不计入 */
  models: ModelBuckets
  /** 日 → 模型 → 四元桶（日期堆叠柱状图数据源；口径同 models） */
  dayModels: DayModelBuckets
  source: {
    logs: number
    orphans: number
    archived: number
    decoded: number
    droppedFrames: number
    cacheHits: number
    scanMs: number
    updatedAt: number
  }
}

const CACHE_VERSION = 1
/** v4 重新折叠现存日志，避免沿用旧版未结算的 attempt。已删归档保留原始统计。 */
const MODELS_V = 4
const HOME = os.homedir()
export const SESSIONS_ROOT = path.join(HOME, '.dsh', 'sessions')
export const PROJ_DIR = path.join(HOME, '.dsh', 'storages', 'session_projcache', 'sessions')
const CACHE_DIR = path.join(HOME, '.dsh', 'storages', 'usage-heatmap')
const CACHE_FILE = path.join(CACHE_DIR, 'cache.json')
const LOG_RE = /^session\.v\d+\.jsonl\.zstd$/

// ---------------------------------------------------------------------------
// 时间工具（全部本地时区）
// ---------------------------------------------------------------------------

export function dayKey(ms: number): string {
  return dayKeyOfDate(new Date(ms))
}

function dayKeyOfDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 键 → 当地 0 点 ms */
function dayStart(key: string): number {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d).getTime()
}

export function todayKey(): string {
  return dayKeyOfDate(new Date())
}

function addDaysKey(key: string, delta: number): string {
  const d = new Date(dayStart(key))
  d.setDate(d.getDate() + delta)
  return dayKeyOfDate(d)
}

/** 该日所在周的周一键（周一为一周之始） */
export function mondayOfWeekKey(key: string): string {
  const d = new Date(dayStart(key))
  const shift = (d.getDay() + 6) % 7 // Mon=0 … Sun=6
  d.setDate(d.getDate() - shift)
  return dayKeyOfDate(d)
}

/** 周一键 → 周日键 */
export function weekEndKey(monday: string): string {
  return addDaysKey(monday, 6)
}

// ---------------------------------------------------------------------------
// 多帧 zstd 解码（帧头解析 + 撕裂尾部 resync）
// ---------------------------------------------------------------------------

const ZSTD_MAGIC = 0xfd2fb528

function isSkippableMagic(m: number): boolean {
  return m >= 0x184d2a50 && m <= 0x184d2a5f
}

function findMagic(buf: Buffer, from: number): number {
  for (let i = from; i + 4 <= buf.length; i++) {
    if (buf.readUInt32LE(i) === ZSTD_MAGIC) return i
  }
  return -1
}

/** 解析一帧的物理结束偏移（不含本帧之前内容）。 */
function parseFrameEnd(buf: Buffer, off: number): number {
  let p = off + 4
  const fhd = buf[p]; p += 1
  const fcsFlag = fhd >> 6
  const single = (fhd >> 5) & 1
  const checksum = (fhd >> 2) & 1
  const dictId = fhd & 3
  p += [0, 1, 2, 4][dictId]
  if (!single) p += 1 // window descriptor
  p += fcsFlag === 0 ? (single ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
  let last = false
  let guard = 0
  while (!last) {
    if (p + 3 > buf.length) throw new Error('torn block header')
    const bh = buf.readUIntLE(p, 3); p += 3
    last = (bh & 1) === 1
    const type = (bh >>> 1) & 3
    const size = bh >>> 3
    if (type === 3) throw new Error('reserved block type')
    const payload = type === 1 ? 1 : size
    if (p + payload > buf.length) throw new Error('torn block payload')
    p += payload
    if (++guard > 1e7) throw new Error('runaway blocks')
  }
  if (checksum) {
    if (p + 4 > buf.length) throw new Error('torn checksum')
    p += 4
  }
  return p
}

/** zstdDecompressSync 在当前 @types/node 的可用性由运行时决定，这里收窄类型。 */
const zstdDecompressSync: (b: Uint8Array) => Buffer =
  (zlib as unknown as { zstdDecompressSync: (b: Uint8Array) => Buffer }).zstdDecompressSync

/**
 * 逐帧解码迭代器：帧头解析 → 撕裂尾部 resync → 单帧解码的唯一实现，
 * 由 decodeZstdJsonl（整段文本）与 foldZstdSession（流式折叠）共用。
 * yield 每个成功解出的帧；return {dropped, off}（损坏/撕裂帧跳过，下次扫描再收敛；
 * off = 已消费的完整帧字节边界——撕裂尾部不计入，其起点即下次续扫的安全边界）。
 * startOff 供增量续扫：从持久化的帧边界起只解尾部新帧（日志仅追加，前缀字节不变）。
 */
function* iterDecodedFrames(buf: Buffer, startOff = 0): Generator<Buffer, { dropped: number; off: number }, void> {
  let off = startOff
  let dropped = 0
  while (off + 4 <= buf.length) {
    const magic = buf.readUInt32LE(off)
    if (isSkippableMagic(magic)) {
      if (off + 8 > buf.length) break
      const size = buf.readUInt32LE(off + 4)
      if (off + 8 + size > buf.length) break
      off += 8 + size
      continue
    }
    if (magic !== ZSTD_MAGIC) {
      const nx = findMagic(buf, off + 1)
      if (nx < 0) break
      dropped += 1
      off = nx
      continue
    }
    let end: number
    try {
      end = parseFrameEnd(buf, off)
    } catch {
      const nx = findMagic(buf, off + 4)
      dropped += 1
      if (nx < 0) break
      off = nx
      continue
    }
    // 解码放在 try 内、yield 放在 try 外：消费方抛错不得被误计为「丢弃帧」而静默吞掉
    let decoded: Buffer | null = null
    try {
      decoded = zstdDecompressSync(buf.subarray(off, end))
    } catch {
      dropped += 1
    }
    if (decoded !== null) yield decoded
    off = end
  }
  return { dropped, off }
}

/**
 * 逐帧解出完整 JSONL 文本；损坏/撕裂帧跳过并计数（下次扫描再收敛）。
 * 文本模式下保留「逐帧 toString 再拼接」的解码语义（与历史实现逐字节一致）。
 *
 * **不在扫描主路径上**（主路径走 foldZstdSession，不构造整段文本），但**不是死代码**：
 * 它是等价性验收的对外锚点——tools/byte-equiv.mjs（decodeZstdJsonl 文本 hash 对比）
 * 与 tools/perf-probe.mjs（legacy 基线计时）都依赖此导出，verifier 亦用它做独立复现。
 * 故保留导出与语义，勿删；删除前须先确认 tools/ 侧不再消费。
 */
export function decodeZstdJsonl(buf: Buffer): { text: string; dropped: number } {
  const chunks: string[] = []
  const it = iterDecodedFrames(buf)
  let r = it.next()
  while (!r.done) {
    chunks.push(r.value.toString('utf8'))
    r = it.next()
  }
  return { text: chunks.join(''), dropped: r.done ? r.value.dropped : 0 }
}

// ---------------------------------------------------------------------------
// 事件折叠（镜像 dsh-token-meter tokenUsage 投影）
// ---------------------------------------------------------------------------

type Buckets = [number, number, number, number]

interface UsageSample {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/**
 * 镜像 dsh-llm lastAssistantStreamChunk(stream, 'usage')?.usage
 *
 * ★ 判空用 `!= null` 而非 `!== undefined`：上游在"本次调用未上报 usage"时可能给出
 *   **null**（而非省略字段），二者语义同为"无数据"。若只判 undefined，null 会穿过本函数
 *   → 穿过 foldAssistantSample 的 `=== undefined` 守卫 → 在 bucketsFrom 里
 *   `Number(u.inputTokens)` 抛 TypeError → 被 runScan 的 per-file try/catch 吞掉
 *   → **整个会话文件被跳过**（该文件此前所有行的记账一并丢失）。
 *   改为 `!= null` 后，null 与 undefined 走同一条"继续向前找"的路径，口径不变。
 */
function lastStreamUsage(stream: unknown): UsageSample | undefined {
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i--) {
    const r = stream[i] as { type?: string; chunk?: { type?: string; usage?: UsageSample } } | undefined
    if (r && r.type === 'chunk' && r.chunk && r.chunk.type === 'usage' && r.chunk.usage != null) {
      return r.chunk.usage
    }
  }
  return undefined
}

/**
 * 镜像 token-meter usageOf()
 *
 * ★ 同上：`ev.data.usage != null` —— null 视同"未上报"，落到下方流尾兜底，
 *   与 undefined 的行为完全一致（保持既有口径，不改变任何非 null 值的处理）。
 */
function usageOf(ev: any): UsageSample | undefined {
  if (ev.type === 'assistant/message' && ev.data && ev.data.usage != null) return ev.data.usage as UsageSample
  if (ev.type !== 'assistant/message' && ev.type !== 'assistant/attempt') return undefined
  return lastStreamUsage(ev.data?.stream)
}

function bucketsFrom(u: UsageSample): Buckets {
  return [
    Number(u.inputTokens) || 0,
    Number(u.outputTokens) || 0,
    Number(u.cacheReadTokens ?? 0) || 0,
    Number(u.cacheWriteTokens ?? 0) || 0,
  ]
}

function bucketsEqual(a: Buckets, b: Buckets): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3]
}

/** 从已解析事件取模型键（"provider/model"，实测自 data.message.source）；无 → ''（不计入模型统计）。 */
function modelOfEvent(ev: any): string {
  const s = ev?.data?.message?.source
  if (!s || typeof s !== 'object') return ''
  const prov = typeof s.provider === 'string' ? s.provider : ''
  const mod = typeof s.model === 'string' ? s.model : ''
  return prov && mod ? prov + '/' + mod : mod || prov
}

/**
 * assistant/* 的记账尾段（投影差量 → 归属日分桶）——**唯一实现**。
 * 快路径（readAssistantData）与回退路径（整行 JSON.parse）都汇入此处，
 * 保证两条路径不会各自演化出口径差异。
 */
function foldAssistantSample(st: FoldState, t: number, sample: UsageSample | undefined, turn: any, step: any, model: string): void {
  // `== null` 同时覆盖 undefined 与 null：上游把"未上报 usage"表达为 null 时，
  // 与字段缺失同义处理（跳过本次记账），避免在 bucketsFrom 抛错导致整文件被丢弃。
  if (sample == null || t <= 0) return
  const out = st.out
  const day = dayKey(t)
  const b = bucketsFrom(sample)
  const last = st.last
  const prev = last !== null && last.turn === turn && last.step === step ? last : null
  if (prev !== null && bucketsEqual(prev.b, b)) return // 投影：无变化，归属日/模型也不动
  if (prev !== null) {
    const d = out.days[prev.day]
    if (d) {
      d[0] -= prev.b[0]; d[1] -= prev.b[1]; d[2] -= prev.b[2]; d[3] -= prev.b[3]
    }
    if (prev.m) {
      const mb = out.models[prev.m]
      if (mb) {
        mb[0] -= prev.b[0]; mb[1] -= prev.b[1]; mb[2] -= prev.b[2]; mb[3] -= prev.b[3]
      }
      const pdm = out.dayModels[prev.day]
      const pmb = pdm && pdm[prev.m]
      if (pmb) {
        pmb[0] -= prev.b[0]; pmb[1] -= prev.b[1]; pmb[2] -= prev.b[2]; pmb[3] -= prev.b[3]
      }
    }
  }
  const d = (out.days[day] ??= [0, 0, 0, 0])
  d[0] += b[0]; d[1] += b[1]; d[2] += b[2]; d[3] += b[3]
  if (model) {
    const mb = (out.models[model] ??= [0, 0, 0, 0])
    mb[0] += b[0]; mb[1] += b[1]; mb[2] += b[2]; mb[3] += b[3]
    const dmb = ((out.dayModels[day] ??= {})[model] ??= [0, 0, 0, 0])
    dmb[0] += b[0]; dmb[1] += b[1]; dmb[2] += b[2]; dmb[3] += b[3]
  }
  st.last = { turn, step, day, b, m: model }
}

interface FoldedSession {
  id: string
  cwd: string
  title: string
  first: number
  last: number
  days: DayBuckets
  /** 模型分桶（同 LogSessionEntry.models） */
  models: ModelBuckets
  /** 日×模型分桶（同 LogSessionEntry.dayModels） */
  dayModels: DayModelBuckets
  turns: number
  steps: number
}

function extractTitle(ev: any): string {
  const d = ev?.data
  let t: unknown
  if (typeof d === 'string') t = d
  else if (d && typeof d === 'object') t = (d as any).title ?? (d as any).name
  if (typeof t !== 'string' || !t.trim()) return ''
  return t.trim().slice(0, 120)
}

/**
 * 整段文本折叠（先 split 再逐行进状态机）。**不在扫描主路径上**，但**不是死代码**：
 * tools/byte-equiv.mjs 用它做「整段折叠 == 流式折叠」的交叉验证锚点。保留导出与语义。
 */
export function foldSessionLines(text: string): FoldedSession {
  const st = newFoldState()
  for (const line of text.split('\n')) foldLine(st, line)
  return finishFold(st)
}

// --- 折叠状态机（逐行推进；整段折叠与逐帧流式折叠共用同一实现，保证口径唯一） ---

/** st.last（同 turn+step usage 替换去重指针）。turn/step 可缺（事件 data 不带时原样存 undefined）。m = 模型键，'' = 无模型字段。 */
type LastRef = { turn?: number; step?: number; day: string; b: Buckets; m: string } | null

interface FoldState {
  out: FoldedSession
  turnSet: Set<number>
  last: LastRef
}

/** 续扫快照（runScan 写入缓存条目、下次续扫恢复）：append-only 日志只折叠尾部新帧。 */
interface FoldResume {
  /** 已消费的完整帧字节边界（撕裂尾帧不计入；下次续解起点）。-1 = 本次未闭合尾部不可续（下次全量） */
  r: number
  /** 前缀 [0,r) 的头尾采样 sha256（采样窗口或长度不符时回全量） */
  h: string
  /** st.last 快照（原始值；JSON 侧 undefined 键会消失，恢复时按缺省 undefined 处理） */
  u: LastRef
  /** turnSet 快照（轮数计数） */
  t: number[]
}

/** 前缀 [0,end) 的守卫摘要：头/尾采样窗 + 长度的 sha256（'v2:' 前缀标记格式代际）。
 *  旧实现是全前缀 sha256（实测 ~7.5ms/MB）：稳态下每次轮询对脏文件算两遍（L1440 守卫 +
 *  L926 存新 h），成本随活跃日志线性涨——「扫描越来越慢」的主因。
 *  采样依据：日志仅追加，守卫只需识别「前缀被改写/截断」——头窗抓头部改写、尾窗抓续扫
 *  边界区改写、长度抓截断；长前缀中部改写是盲区，正确性依赖日志 append-only 契约。
 *  mtime/size 变更只触发守卫检查，不保证发现采样窗外改写；v1（64-hex）与 v2 摘要必不符，
 *  变更文件会全折一次自愈升级。 */
const GUARD_WIN = 512 * 1024
function digestPrefix(buf: Buffer, end: number, skipped = 0): string {
  if (end <= 0) return ''
  if (end > buf.length) end = buf.length
  const h = crypto.createHash('sha256')
  h.update(buf.subarray(0, Math.min(end, GUARD_WIN)))
  if (end > GUARD_WIN) h.update(buf.subarray(end - GUARD_WIN, end))
  h.update(String(end + skipped)) // end 是缓冲区偏移，v2 摘要使用文件绝对偏移
  return 'v2:' + h.digest('hex')
}

/** 大日志增量读取：[头窗][旧边界前的尾窗][新增内容]。新边界的尾窗也在这段数据内。 */
function readLogWindows(file: string, size: number, skipped: number): Buffer {
  const buf = Buffer.allocUnsafe(size - skipped)
  const fd = fs.openSync(file, 'r')
  try {
    const rest = buf.length - GUARD_WIN
    if (fs.readSync(fd, buf, 0, GUARD_WIN, 0) !== GUARD_WIN ||
        fs.readSync(fd, buf, GUARD_WIN, rest, GUARD_WIN + skipped) !== rest) {
      throw new Error('日志读取期间被截断')
    }
    return buf
  } finally {
    fs.closeSync(fd)
  }
}

/** 深拷贝日分桶（续扫状态机在 days 上原地加减，不得共享引用污染缓存条目）。 */
function cloneDays(d: DayBuckets): DayBuckets {
  const o: DayBuckets = {}
  for (const k of Object.keys(d)) o[k] = [d[k][0], d[k][1], d[k][2], d[k][3]]
  return o
}

/** 深拷贝模型分桶（同 cloneDays 的理由）。 */
function cloneModels(m?: ModelBuckets): ModelBuckets {
  const o: ModelBuckets = {}
  if (!m) return o
  for (const k of Object.keys(m)) o[k] = [m[k][0], m[k][1], m[k][2], m[k][3]]
  return o
}

/** 深拷贝日×模型分桶。 */
function cloneDayModels(d?: DayModelBuckets): DayModelBuckets {
  const o: DayModelBuckets = {}
  if (!d) return o
  for (const k of Object.keys(d)) o[k] = cloneModels(d[k])
  return o
}

function newFoldState(): FoldState {
  return {
    out: { id: '', cwd: '', title: '', first: 0, last: 0, days: {}, models: {}, dayModels: {}, turns: 0, steps: 0 },
    turnSet: new Set<number>(),
    last: null,
  }
}

/**
 * 解析行内顶层 `"time":<整数>`。返回 NaN = 未按预期形态出现，调用方须回退 JSON.parse。
 * 两种已实测锚定的形态（本机 170,789 行 / 81 文件全部命中，0 例外）：
 *   消费类型：`{"type":"<ty>","time":T,`
 *   其余类型：`{"type":"<ty>","seq":N,"time":T,`
 * 命中时跳过整行 JSON.parse——这是扫描的最大单项开销（CPU 剖面 51%）。
 */
function parseLineTime(line: string, from: number): number {
  let i = line.charCodeAt(from) === 0x2c ? from + 1 : -1 // ','
  if (i < 0 || line.charCodeAt(i) !== 0x22) return NaN // '"'
  if (line.startsWith('"time":', i)) {
    i += 7
  } else if (line.startsWith('"seq":', i)) {
    i += 6
    const d0 = i
    while (i < line.length) {
      const c = line.charCodeAt(i)
      if (c < 0x30 || c > 0x39) break
      i++
    }
    if (i === d0 || !line.startsWith(',"time":', i)) return NaN
    i += 8
  } else {
    return NaN
  }
  const n0 = i
  if (line.charCodeAt(i) === 0x2d) i++ // '-'
  while (i < line.length) {
    const c = line.charCodeAt(i)
    if (c < 0x30 || c > 0x39) break
    i++
  }
  if (i === n0) return NaN
  return Number(line.slice(n0, i))
}

// ---------------------------------------------------------------------------
// assistant/message 免全量解析快路径
// ---------------------------------------------------------------------------

/** 跳过 `line[j]` 处的一个 JSON 值，返回其结束偏移；-1 = 语法异常（未闭合）。 */
function skipJsonValue(line: string, j: number): number {
  const c = line.charCodeAt(j)
  if (c === 0x22) {
    // 字符串：处理转义，注意 \\ 与 \" 的先后
    let k = j + 1
    let esc = false
    while (k < line.length) {
      const ch = line.charCodeAt(k)
      if (esc) esc = false
      else if (ch === 0x5c) esc = true
      else if (ch === 0x22) return k + 1
      k++
    }
    return -1
  }
  if (c === 0x7b || c === 0x5b) {
    // 容器：配对计数，内部字符串整体跳过
    let d = 0
    let k = j
    let inStr = false
    let esc = false
    while (k < line.length) {
      const ch = line.charCodeAt(k)
      if (inStr) {
        if (esc) esc = false
        else if (ch === 0x5c) esc = true
        else if (ch === 0x22) inStr = false
        k++
        continue
      }
      if (ch === 0x22) { inStr = true; k++; continue }
      if (ch === 0x7b || ch === 0x5b) d++
      else if (ch === 0x7d || ch === 0x5d) { d--; if (d === 0) return k + 1 }
      k++
    }
    return -1
  }
  // 数字 / true / false / null：扫到分隔符
  let k = j
  while (k < line.length) {
    const ch = line.charCodeAt(k)
    if (ch === 0x2c || ch === 0x7d || ch === 0x5d || ch <= 0x20) break
    k++
  }
  return k
}

/**
 * 只读出 `data.{turn,step,usage}` —— assistant/message 的免全量解析路径。
 *
 * 动机（本机夹具实测）：该类型 26,466 行 / 447.1MB，平均 17,714 字节、最大 2,427,812 字节；
 * 而 `data` 对象起始于行内偏移 58，`data.usage` 的值中位偏移仅 1,836 字节（p90 9,399 /
 * p99 36,487 / 最大 592,875，占行长比例最大 44.1%）。即 ~99.7% 的字节是 message 正文与
 * stream，折叠逻辑**从不消费**，却要为 4 个数字付整行 JSON.parse 的代价（CPU 剖面里
 * `foldLine` 自耗时 40.5%，其中几乎全是它）。
 *
 * 做法：按 JSON 语法正向扫到 `data` 内的目标键，只对 `usage` 的**值文本片段**做 JSON.parse
 * （小对象，解析权威，不手写数字解析）；turn/step 是纯整数字面量，用 Number() 取。
 *
 * 安全边界：任一前提不成立即返回 null，调用方**回退整行 JSON.parse**——快路径只负责省时间，
 * 口径唯一性由回退路径兜底。扫描器严格跳过字符串内容（含转义），故 message 正文里出现的
 * `"usage":` 不会被误命中（实测 26,466 行 0 误判）。
 */
function readAssistantData(line: string): { turn: number; step: number; usage: UsageSample; model: string } | null {
  let i = 0
  let depth = 0
  let inStr = false
  let esc = false
  let strStart = -1
  let curKey: string | null = null // 刚读完的键名，等待其值
  let curKeyDepth = -1
  let awaitingValue = false
  let dataDepth = -1
  let turn: number | null = null
  let step: number | null = null
  let usageStart = -1
  let usageEnd = -1
  let srcStart = -1
  let srcEnd = -1

  while (i < line.length) {
    const c = line.charCodeAt(i)

    if (awaitingValue) {
      if (c === 0x20 || c === 0x09) { i++; continue }
      const wanted = dataDepth > 0 && curKeyDepth === dataDepth
      // data.message.source（模型来源；实测 message 先于 usage 出现）：捕获值文本后一次性
      // JSON.parse 取 {provider, model}。缺 source/解析异常 → model=''（不计入模型统计）。
      if (dataDepth > 0 && curKeyDepth === dataDepth + 1 && curKey === 'source' && c === 0x7b && srcStart < 0) {
        const e = skipJsonValue(line, i)
        if (e < 0) return null
        srcStart = i
        srcEnd = e
        awaitingValue = false
        curKey = null
        i = e
        continue
      }
      if (wanted && curKey === 'usage' && c === 0x7b) {
        const e = skipJsonValue(line, i)
        if (e < 0) return null
        usageStart = i
        usageEnd = e
        awaitingValue = false
        curKey = null
        if (turn !== null && step !== null) break // 三个目标齐了：不再扫行尾的 surfaceOp
        i = e
        continue
      }
      if (wanted && (curKey === 'turn' || curKey === 'step')) {
        const e = skipJsonValue(line, i)
        if (e < 0) return null
        const n = Number(line.slice(i, e))
        if (!Number.isInteger(n)) return null
        if (curKey === 'turn') turn = n
        else step = n
        awaitingValue = false
        curKey = null
        i = e
        continue
      }
      awaitingValue = false // 非目标值：交给下面的常规分派（容器进入 / 字符串跳过 / 标量略过）
    }

    if (inStr) {
      if (esc) esc = false
      else if (c === 0x5c) esc = true
      else if (c === 0x22) {
        inStr = false
        if (line.charCodeAt(i + 1) === 0x3a) { // 键名后紧跟 ':' 才算键
          curKey = line.slice(strStart + 1, i)
          curKeyDepth = depth
        }
      }
      i++
      continue
    }
    if (c === 0x22) { inStr = true; strStart = i; i++; continue }
    if (c === 0x7b || c === 0x5b) {
      depth++
      if (curKey === 'data' && curKeyDepth === depth - 1) dataDepth = depth
      curKey = null
      i++
      continue
    }
    if (c === 0x7d || c === 0x5d) {
      if (depth === dataDepth) dataDepth = -1 // data 对象已闭合
      depth--
      curKey = null
      i++
      continue
    }
    if (c === 0x3a) { awaitingValue = true; i++; continue }
    if (c === 0x2c) { curKey = null; i++; continue }
    i++
  }

  if (usageStart < 0 || turn === null || step === null) return null
  let usage: unknown
  try {
    usage = JSON.parse(line.slice(usageStart, usageEnd))
  } catch {
    return null
  }
  if (!usage || typeof usage !== 'object') return null
  let model = ''
  if (srcStart >= 0) {
    try {
      const s = JSON.parse(line.slice(srcStart, srcEnd)) as { provider?: unknown; model?: unknown }
      const prov = typeof s.provider === 'string' ? s.provider : ''
      const mod = typeof s.model === 'string' ? s.model : ''
      model = prov && mod ? prov + '/' + mod : mod || prov
    } catch {
      model = ''
    }
  }
  return { turn, step, usage: usage as UsageSample, model }
}

function foldLine(st: FoldState, line: string): void {
  if (!line) return
  const out = st.out
  // 每条事件行都以 `{"type":"` 开头（实测 170,789/170,789 行成立）；否则回退全量解析
  let ty = ''
  let body = 0 // 行内游标：type 值结束引号的下一位
  if (line.length > 9 && line.charCodeAt(0) === 0x7b && line.startsWith('"type":"', 1)) {
    const q = line.indexOf('"', 9)
    if (q > 9) {
      ty = line.slice(9, q)
      body = q + 1
    }
  }
  if (ty === '') {
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      return
    }
    if (!ev || typeof ev.type !== 'string') return
    ty = ev.type
    body = -1 // 无游标 → 一律走全量解析分支
  }

  const needsEvent = ty === 'session' || ty === 'session/title' || ty === 'turn/start' ||
    ty === 'llm/retry-started' || ty === 'assistant/attempt'

  // assistant/message 走免全量解析快路径（该类型 26,466 行 / 447.1MB，平均 17.7KB；
  // 只消费 data.{turn,step,usage} 三项）。任一前提不成立即回退下面的整行 JSON.parse。
  if (ty === 'assistant/message') {
    let t = 0
    if (body >= 0) {
      const ft = parseLineTime(line, body)
      if (ft === ft) t = ft
    }
    const d = readAssistantData(line)
    if (d !== null && t > 0) {
      if (out.first === 0 || t < out.first) out.first = t
      if (t > out.last) out.last = t
      foldAssistantSample(st, t, d.usage, d.turn, d.step, d.model)
      return
    }
    // 回退：整行解析（口径权威路径）
  }

  let ev: any = null
  if (needsEvent || ty === 'assistant/message') {
    try {
      ev = JSON.parse(line)
    } catch {
      return
    }
    if (!ev || typeof ev.type !== 'string') return
    ty = ev.type
  }

  if (ty === 'session') {
    if (typeof ev.id === 'string') out.id = ev.id
    if (typeof ev.cwd === 'string') out.cwd = ev.cwd
    return
  }

  // 顶层 time：消费类型全量解析后取字段；其余类型走免解析快路径（失败回退 JSON.parse）
  let t = 0
  if (ev !== null) {
    t = typeof ev.time === 'number' ? ev.time : 0
  } else if (body >= 0) {
    const ft = parseLineTime(line, body)
    if (ft === ft) t = ft // NaN 自比较为 false
  }
  if (t === 0 || t !== t) {
    // 快路径未命中或 time 非数字：回退全量解析取权威值
    try {
      const ev2: any = JSON.parse(line)
      t = typeof ev2?.time === 'number' ? ev2.time : 0
    } catch {
      t = 0
    }
  }
  if (t > 0) {
    if (out.first === 0 || t < out.first) out.first = t
    if (t > out.last) out.last = t
  }

  if (ty === 'session/title') {
    const title = extractTitle(ev)
    if (title) out.title = title
    return
  }
  if (ty === 'turn/start') {
    if (typeof ev?.data?.turn === 'number') st.turnSet.add(ev.data.turn)
    return
  }
  if (ty === 'step/end') {
    out.steps += 1
    return
  }
  if (ty === 'llm/retry-started') {
    const last = st.last
    if (last && last.turn === ev?.data?.turn && last.step === ev?.data?.step) st.last = null
    return
  }
  if (ty !== 'assistant/message' && ty !== 'assistant/attempt') return
  const sample = usageOf(ev)
  foldAssistantSample(st, t, sample, ev?.data?.turn, ev?.data?.step, modelOfEvent(ev))
  // 上下文压缩等恢复路径直接重发，没有 llm/retry-started。已结算的用量不能被下一次请求替换。
  if (ty === 'assistant/attempt' && sample &&
      ev.data.stream.some((r: any) => r?.type === 'chunk' && r.chunk?.type === 'finish')) st.last = null
}

function finishFold(st: FoldState): FoldedSession {
  st.out.turns = st.turnSet.size
  return st.out
}

/** 续扫种子：off = 上次已消费完整帧边界；st = 上次落盘的折叠状态（runScan 侧深拷贝构造）。 */
export interface FoldSeed {
  off: number
  /** 头尾采样窗之间省略的字节数。off 和返回的 resume.r 始终为文件绝对偏移。 */
  skipped?: number
  st: FoldState
}

/**
 * 逐帧折叠驱动：解码/折叠是同步 CPU 工作，按 sliceMs 时间片在帧之间**与行之间**主动让出
 * （yield 一次），调用方 await 一次 setImmediate 即可把控制权还给宿主事件循环。
 * 单帧 zstd 解码不可分割，故阻塞上限 ≈ 最大单帧解码耗时（本机实测 388ms / 11.7MB）；
 * 帧内按行让出，使 19MB / 8952 帧这类大文件不会一次同步跑满数秒（历史实测单次阻塞 3.2s）。
 * 时间片判定放在生成器内：只有真正到期才 yield，避免每行都产生一次 Promise。
 *
 * ★ 性能画像（10-08 实测，175 文件 / 123,446 帧 / 解码 1.22GB 全量重折）：
 *   zstd 原生解码 ≈ 63% 耗时，折叠（切行+扫描+状态机）≈ 37%。
 *   曾尝试「帧 Buffer 字节级切行 + 免 toString 扫描」快路径，实测 0.86~0.99x **更慢**且
 *   分派重构引入等价性偏差（byte-equiv2 175/175 mismatch）→ 已回退。原因：字符串路径的
 *   `chunk.split('\n')` 产出 V8 SlicedString（零拷贝视图），逐行 toString 并非瓶颈；
 *   字节路径反而对非 assistant 行做了整行真解码。**结论：折叠阶段保持字符串路径，
 *   优化空间在增量续扫（已具备）而非单行扫描。**
 *
 * seed=null 全量折叠；seed 提供时从 seed.off 起只解折叠**尾部新帧**，状态从 seed.st 续跑
 * （日志仅追加 ⇒ 字节级恒等；调用方须先用 digestPrefix 守卫前缀，改写即不符回全量）。
 * 撕裂尾帧不计入消费边界 ⇒ resume.r 指向撕裂帧起点，其完整化由下次扫描续解收敛。
 * 跨扫描边界的同 turn+step 替换去重靠 st.last（u 快照）续接；轮数计数靠 turnSet（t 快照）。
 */
export function* foldZstdSessionSteps(
  buf: Buffer,
  sliceMs = 8,
  seed: FoldSeed | null = null,
): Generator<void, { folded: FoldedSession; dropped: number; resume: FoldResume }, void> {
  const st = seed ? seed.st : newFoldState()
  let sliceAt = Date.now() + sliceMs
  const due = (): boolean => {
    if (Date.now() < sliceAt) return false
    sliceAt = Date.now() + sliceMs
    return true
  }
  const skipped = seed?.skipped ?? 0
  const it = iterDecodedFrames(buf, seed ? seed.off - skipped : 0)
  let carry = ''
  let r = it.next()
  while (!r.done) {
    const chunk = r.value.toString('utf8')
    if (chunk.length > 0) {
      const seg = chunk.split('\n')
      if (carry !== '') {
        seg[0] = carry + seg[0]
        carry = ''
      }
      carry = seg.pop() ?? ''
      for (let i = 0; i < seg.length; i++) {
        foldLine(st, seg[i])
        if (due()) yield
      }
    }
    if (due()) yield
    r = it.next()
  }
  if (carry !== '') foldLine(st, carry)
  const ret = r.value
  // 撕裂尾行不参与续扫（writer 契约保证 append 批次以 \n 结尾 ⇒ 常态为空；若出现，
  // 其半行不折入结果也不计入边界 ⇒ 下次续解补全，不重计）
  const clean = carry === ''
  return {
    folded: finishFold(st),
    dropped: ret.dropped,
    resume: clean
      ? { r: ret.off + skipped, h: digestPrefix(buf, ret.off, skipped), u: st.last, t: Array.from(st.turnSet) }
      : { r: -1, h: '', u: null, t: [] },
  }
}

/**
 * 流式折叠：逐帧解码 → 按 '\n' 切行（跨帧 carry）→ 逐行折叠。
 * 与 decodeZstdJsonl + foldSessionLines 的结果逐字节等价（81 文件实测零差异），
 * 但不构造整段 JSONL 文本、不 concat 大 Buffer，峰值内存与 GC 压力显著下降。
 */
export function foldZstdSession(buf: Buffer) {
  const it = foldZstdSessionSteps(buf)
  let r = it.next()
  while (!r.done) r = it.next()
  return r.value
}

// ---------------------------------------------------------------------------
// 文件枚举
// ---------------------------------------------------------------------------

/** 目录成员 memo：每轮仍 stat 全部目录；成员变化时重读并算出相对路径，命中时直接复用
 *  （全命中轮零 path.join / path.relative，实测省 ~4ms/轮）。新增、删除或替换目录仍会失效。 */
const logDirMemo = new Map<string, {
  mtime: number; ctime: number; ino: number
  relFiles: string[]                      // 直属日志文件，相对 root
  subDirs: Array<[string, string]>        // [绝对路径, 相对 root 的前缀]
}>()

function listLogFiles(root: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const walk = (dir: string, relDir: string): void => {
    let memo: ReturnType<typeof logDirMemo.get>
    try {
      const st = fs.statSync(dir)
      const hit = logDirMemo.get(dir)
      if (hit && hit.mtime === st.mtimeMs && hit.ctime === st.ctimeMs && hit.ino === st.ino) {
        memo = hit
      } else {
        const ents = fs.readdirSync(dir, { withFileTypes: true })
        const relFiles: string[] = []
        const subDirs: Array<[string, string]> = []
        for (const e of ents) {
          const rel = path.join(relDir, e.name)
          if (e.isDirectory()) subDirs.push([path.join(dir, e.name), rel])
          else if (e.isFile() && LOG_RE.test(e.name)) relFiles.push(rel)
        }
        memo = { mtime: st.mtimeMs, ctime: st.ctimeMs, ino: st.ino, relFiles, subDirs }
        logDirMemo.set(dir, memo)
      }
      seen.add(dir)
    } catch {
      return
    }
    for (const f of memo!.relFiles) out.push(f)
    for (const [d, rel] of memo!.subDirs) walk(d, rel)
  }
  walk(root, '')
  for (const dir of logDirMemo.keys()) if (!seen.has(dir)) logDirMemo.delete(dir)
  return out
}

interface ProjMeta {
  mtime: number
  created: number
  totals: Buckets | null
  turns: number
  steps: number
  title: string
  cwd: string
  /** 非空 = 本会话是子代理（rows.subagent.identity.label，如 agent-teams:team:role） */
  subagentLabel: string
  /** 本会话（父）目录里登记的子代理 childId（裸 uuid） */
  children: string[]
}

/** 投影读取 memo：按 mtime 复用已解析 meta——未变更文件只 stat 不再读盘+JSON.parse（扫描耗时大头）。 */
const projMemo = new Map<string, { mtime: number; meta: ProjMeta }>()

async function readProjcache(): Promise<Map<string, ProjMeta>> {
  const map = new Map<string, ProjMeta>()
  let files: string[]
  try {
    files = fs.readdirSync(PROJ_DIR)
  } catch {
    projMemo.clear()
    return map
  }
  const seen = new Set<string>()
  let sliceAt = Date.now() + 8
  for (const f of files) {
    // 命中 memo 的 stat 路径很短；按耗时而非文件数让出，避免每 4 个命中也排一次宏任务。
    if (Date.now() >= sliceAt) {
      await new Promise<void>((r) => setImmediate(r))
      sliceAt = Date.now() + 8
    }
    if (!f.endsWith('.json')) continue
    const key = f.replace(/\.json$/, '')
    seen.add(key)
    const file = path.join(PROJ_DIR, f)
    try {
      const st = fs.statSync(file)
      const memo = projMemo.get(key)
      if (memo && memo.mtime === st.mtimeMs) {
        map.set(key, memo.meta)
        continue
      }
      const j = JSON.parse(fs.readFileSync(file, 'utf8'))
      const rec = j.record ?? j
      const totalsRaw = rec.rows?.tokenUsage?.val?.totals
      const stats = rec.rows?.sessionStats?.val
      const title = typeof rec.rows?.title?.val === 'string' ? String(rec.rows.title.val).slice(0, 120) : ''
      const labelRaw = (rec.rows?.subagent?.val as any)?.identity?.label
      const subagentLabel = typeof labelRaw === 'string' ? labelRaw : ''
      const headVals = (rec.rows?.subagentCatalog?.val as any)?.head?.values
      const children: string[] = Array.isArray(headVals)
        ? headVals.map((v: any) => String(v?.childId ?? '')).filter(Boolean)
        : []
      const meta: ProjMeta = {
        mtime: st.mtimeMs,
        created: typeof rec.identity?.createdAt === 'number' ? rec.identity.createdAt : 0,
        totals: totalsRaw
          ? [
              Number(totalsRaw.uncachedInputTokens) || 0,
              Number(totalsRaw.outputTokens) || 0,
              Number(totalsRaw.cacheReadTokens) || 0,
              Number(totalsRaw.cacheWriteTokens) || 0,
            ]
          : null,
        turns: Number(stats?.turns) || 0,
        steps: Number(stats?.steps) || 0,
        title,
        cwd: typeof rec.identity?.cwd === 'string' ? rec.identity.cwd : '',
        subagentLabel,
        children,
      }
      projMemo.set(key, { mtime: st.mtimeMs, meta })
      map.set(key, meta)
    } catch {
      /* 单个缓存文件损坏跳过（不入 memo，下次扫描重试） */
    }
  }
  for (const k of projMemo.keys()) if (!seen.has(k)) projMemo.delete(k)
  return map
}

// ---------------------------------------------------------------------------
// 缓存读写
// ---------------------------------------------------------------------------

/** 进程内缓存 memo：runScan 是 cache.json 的唯一写者（inflight 串行化），每轮 15s 轮询
 *  无需重读重 parse（~1MB JSON 每次数十 ms）；saveCache 同步刷新 memo。模块重导入（热重载）
 *  自然失效。 */
let cacheMemo: CacheDoc | null = null
let cacheWritePending = false

function loadCache(): CacheDoc {
  if (cacheMemo) return cacheMemo
  const fresh: CacheDoc = { version: CACHE_VERSION, sessions: {}, orphans: {}, archived: {}, lastRun: 0 }
  try {
    const doc = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) as CacheDoc
    if (doc && doc.version === CACHE_VERSION && doc.sessions && doc.orphans) {
      if (!doc.archived) doc.archived = {} // 旧版缓存升级兼容
      cacheMemo = doc
      return doc
    }
  } catch {
    /* 不存在/损坏 → 重建 */
  }
  cacheMemo = fresh
  return fresh
}

function saveCache(doc: CacheDoc): void {
  cacheMemo = doc
  const tmp = CACHE_FILE + '.' + Math.random().toString(36).slice(2, 8) + '.tmp'
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(doc))
    fs.renameSync(tmp, CACHE_FILE)
    cacheWritePending = false
  } catch {
    cacheWritePending = true
    try { fs.unlinkSync(tmp) } catch { /* 临时文件尚未创建或仍被占用 */ }
  }
}

// ---------------------------------------------------------------------------
// 指标计算
// ---------------------------------------------------------------------------

/** 剥 "session-" 前缀：日志 header / 部分 projcache 文件名 / childId 三侧 id 形态不一 */
function bareId(id: string): string {
  return id.replace(/^session-/, '')
}

/**
 * 分桶 → 指标。dayTotals 与四元合计在同一次遍历中产出，并作为返回值交给 runScan 直接
 * 作为 payload.days——避免 runScan 再遍历一遍 days 重算同一份合计（原实现重复两遍）。
 */
function computeMetrics(
  days: DayBuckets,
  sessions: Record<string, LogSessionEntry>,
  orphans: Record<string, OrphanProjEntry>,
  archived: Record<string, LogSessionEntry>,
  subagentBare: Set<string>,
): { metrics: UsageMetrics; dayTotals: Record<string, number> } {
  const total: Buckets = [0, 0, 0, 0]
  const dayTotals: Record<string, number> = {}
  for (const [day, b] of Object.entries(days)) {
    const t = b[0] + b[1] + b[2] + b[3]
    dayTotals[day] = t
    total[0] += b[0]; total[1] += b[1]; total[2] += b[2]; total[3] += b[3]
  }
  const totalTokens = total[0] + total[1] + total[2] + total[3]
  const dayKeys = Object.keys(dayTotals).filter((d) => dayTotals[d] > 0).sort()
  const activeDays = dayKeys.length

  let peakDay: { day: string; tokens: number } | null = null
  for (const d of dayKeys) {
    if (peakDay === null || dayTotals[d] > peakDay.tokens) peakDay = { day: d, tokens: dayTotals[d] }
  }

  let longestStreak = 0
  {
    let run = 0
    let prev: string | null = null
    for (const d of dayKeys) {
      run = prev !== null && addDaysKey(prev, 1) === d ? run + 1 : 1
      if (run > longestStreak) longestStreak = run
      prev = d
    }
  }
  let currentStreak = 0
  {
    const today = todayKey()
    let cursor = dayTotals[today] > 0 ? today : addDaysKey(today, -1)
    let guard = 0
    while (dayTotals[cursor] !== undefined && dayTotals[cursor] > 0 && guard++ < 3650) {
      currentStreak += 1
      cursor = addDaysKey(cursor, -1)
    }
  }

  const today = todayKey()
  const monday = mondayOfWeekKey(today)
  let weekTokens = 0
  for (let i = 0; i < 7; i++) weekTokens += dayTotals[addDaysKey(monday, i)] ?? 0
  let prevWeekTokens = 0
  const prevMonday = addDaysKey(monday, -7)
  for (let i = 0; i < 7; i++) prevWeekTokens += dayTotals[addDaysKey(prevMonday, i)] ?? 0
  const monthPrefix = today.slice(0, 7)
  let monthTokens = 0
  for (const d of Object.keys(dayTotals)) if (d.startsWith(monthPrefix)) monthTokens += dayTotals[d]

  // 会话集合：日志会话 ∪ 已删归档（两侧同为 LogSessionEntry）——只在此处展开一次，
  // 下面最长会话 / 轮步计数 / 主-子代理拆分 / 归档 token 各自复用，不再重复 spread 建中间数组。
  const logEntries = [...Object.values(sessions), ...Object.values(archived)]

  // 最长会话：日志事件区间 优先，孤儿投影 createdAt→mtime 兜底
  let longest: { ms: number; title: string; cwd: string } | null = null
  for (const s of logEntries) {
    const ms = s.first > 0 && s.last > s.first ? s.last - s.first : 0
    if (ms > 0 && (longest === null || ms > longest.ms)) {
      longest = { ms, title: s.title, cwd: s.cwd }
    }
  }
  for (const o of Object.values(orphans)) {
    const ms = o.created > 0 && o.mtime > o.created ? o.mtime - o.created : 0
    if (ms > 0 && (longest === null || ms > longest.ms)) {
      longest = { ms, title: o.title, cwd: o.cwd }
    }
  }

  let turns = 0
  let steps = 0
  for (const s of logEntries) { turns += s.turns; steps += s.steps }
  for (const o of Object.values(orphans)) { turns += o.turns; steps += o.steps }

  // 会话拆分：主 / 子代理（子代理由 projcache rows.subagent.label 或父会话 subagentCatalog 判定）
  // 归档会话的 token 直接来自其分桶，顺带算出 deletedTokens——两者同源，故一次遍历。
  let mainSessions = 0
  let subagentSessions = 0
  let subagentTokens = 0
  let deletedTokens = 0
  const countEntry = (id: string, days: DayBuckets, isArchived: boolean): void => {
    if (subagentBare.has(bareId(id))) {
      subagentSessions++
      for (const b of Object.values(days)) {
        const t = b[0] + b[1] + b[2] + b[3]
        subagentTokens += t
        if (isArchived) deletedTokens += t
      }
    } else {
      mainSessions++
      if (isArchived) for (const b of Object.values(days)) deletedTokens += b[0] + b[1] + b[2] + b[3]
    }
  }
  for (const s of Object.values(sessions)) countEntry(s.id, s.days, false)
  for (const s of Object.values(archived)) countEntry(s.id, s.days, true)
  for (const o of Object.values(orphans)) countEntry(o.id, { [o.day]: o.b }, false)
  const deletedSessions = Object.keys(archived).length

  const metrics: UsageMetrics = {
    totalTokens,
    uncachedInputTokens: total[0],
    outputTokens: total[1],
    cacheReadTokens: total[2],
    cacheWriteTokens: total[3],
    activeDays,
    firstDay: dayKeys.length ? dayKeys[0] : null,
    lastDay: dayKeys.length ? dayKeys[dayKeys.length - 1] : null,
    currentStreak,
    longestStreak,
    peakDay,
    avgPerActiveDay: activeDays > 0 ? Math.round(totalTokens / activeDays) : 0,
    sessions: Object.keys(sessions).length + Object.keys(orphans).length,
    mainSessions,
    subagentSessions,
    subagentTokens,
    deletedSessions,
    deletedTokens,
    turns,
    steps,
    longestSession: longest,
    cacheReadShare: totalTokens > 0 ? total[2] / totalTokens : 0,
    todayTokens: dayTotals[today] ?? 0,
    yesterdayTokens: dayTotals[addDaysKey(today, -1)] ?? 0,
    weekTokens,
    prevWeekTokens,
    monthTokens,
  }
  return { metrics, dayTotals }
}

function mergeDays(sessions: Record<string, LogSessionEntry>, orphans: Record<string, OrphanProjEntry>, archived: Record<string, LogSessionEntry>): DayBuckets {
  const days: DayBuckets = {}
  const add = (day: string, b: Buckets): void => {
    const d = (days[day] ??= [0, 0, 0, 0])
    d[0] += b[0]; d[1] += b[1]; d[2] += b[2]; d[3] += b[3]
  }
  for (const s of Object.values(sessions)) {
    for (const [day, b] of Object.entries(s.days)) add(day, b)
  }
  for (const s of Object.values(archived)) {
    for (const [day, b] of Object.entries(s.days)) add(day, b)
  }
  for (const o of Object.values(orphans)) add(o.day, o.b)
  return days
}

// ---------------------------------------------------------------------------
// 扫描（增量、串行化）
// ---------------------------------------------------------------------------

let inflight: Promise<ScanResult> | null = null

/** 同一会话换目录后可能留下两份记录。只合并时间范围、步骤及每日四桶都一致的副本。 */
function deduplicateArchives(cache: CacheDoc): boolean {
  const seen = new Map<string, LogSessionEntry>()
  for (const s of Object.values(cache.sessions)) seen.set(bareId(s.id), s)
  let changed = false
  for (const a of Object.values(cache.archived)) {
    const id = bareId(a.id)
    const prior = seen.get(id)
    if (!prior) {
      seen.set(id, a)
      continue
    }
    if (prior.first !== a.first || prior.last !== a.last || prior.steps !== a.steps ||
        !isDeepStrictEqual(prior.days, a.days)) continue
    // 优先保留活日志。旧归档可能只有总量，保留带模型明细的版本。
    const richer = Object.keys(a.models ?? {}).length > Object.keys(prior.models ?? {}).length ||
      Object.keys(a.dayModels ?? {}).length > Object.keys(prior.dayModels ?? {}).length
    if (cache.archived[prior.path] && richer) {
      delete cache.archived[prior.path]
      seen.set(id, a)
    } else {
      delete cache.archived[a.path]
    }
    changed = true
  }
  return changed
}

/** 已删除日志 → 归档保留已折叠分桶（删除会话不丢历史用量）；复活且重解码成功 → 移回活会话。 */
function archiveDeletedLogs(cache: CacheDoc, alive: Set<string>): boolean {
  let changed = false
  for (const rel of Object.keys(cache.sessions)) {
    if (!alive.has(rel)) {
      cache.archived[rel] = cache.sessions[rel]
      delete cache.sessions[rel]
      changed = true
    }
  }
  for (const rel of Object.keys(cache.archived)) {
    // 解码失败则保留归档，避免数据丢失
    if (alive.has(rel) && cache.sessions[rel]) {
      delete cache.archived[rel]
      changed = true
    }
  }
  return changed
}

/**
 * 空 days 归档兜底：会话在首次折叠出用量前就被删/删除竞争 → 用同 id 投影 totals 回填
 *（与 orphan 同源同口径）。★ 勿写 `pm.totals > 0`：totals 是四元数组，`数组 > 0` 会强转
 * 恒为 false 使回填永不触发（本轮审计修掉的静默丢数 bug）。回填者已含在 archived 的
 * bareId 孤儿排除里，不会双计。
 */
function backfillEmptyArchived(archived: Record<string, LogSessionEntry>, proj: Map<string, ProjMeta>): boolean {
  let changed = false
  let byBareId: Map<string, ProjMeta> | null = null
  for (const rel of Object.keys(archived)) {
    const a = archived[rel]
    if (a.days && Object.keys(a.days).length > 0) continue
    if (!byBareId) {
      // 首次遇到空归档才建索引：O(投影) 一次，替代每个空归档线性扫全投影（原 O(归档×投影)）。
      // 保持原 first-wins 语义：同 bareId 的多个投影 key（带/不带 session- 前缀）只认第一个。
      byBareId = new Map<string, ProjMeta>()
      for (const [pid, m] of proj) {
        const b = bareId(pid)
        if (!byBareId.has(b)) byBareId.set(b, m)
      }
    }
    const ab = bareId(a.id)
    const pm = byBareId.get(ab)
    if (!pm || !pm.totals) continue
    const day = a.first > 0 ? dayKey(a.first) : pm.created > 0 ? dayKey(pm.created) : null
    const t = pm.totals[0] + pm.totals[1] + pm.totals[2] + pm.totals[3]
    if (t > 0 && day) {
      a.days = { [day]: [pm.totals[0], pm.totals[1], pm.totals[2], pm.totals[3]] }
      changed = true
    }
  }
  return changed
}

/**
 * 旧版归档 dayModels 修复：MODELS_V 2→3（a8d3a4a 引入 dayModels 维度）之前归档的条目
 * 带 models 但无 dayModels，且源日志已删、永不重折，「按日期」版式永久少计这部分
 * （实测 77 条 / 8.37 亿）。days 仅单日的条目日归属唯一 ⇒ 可**精确**重建
 * dayModels = { 该日: models }（非估算，实测 76 条 / 1.70 亿）；多日条目不动
 * （任何分摊都是失真，缺口留给客户端披露，实测 1 条 / 6.67 亿）。
 * 幂等：修复后 dayModels 与 models 同和，不再进入。
 */
function repairArchivedDayModels(archived: Record<string, LogSessionEntry>): boolean {
  let changed = false
  for (const a of Object.values(archived)) {
    if (!a.models || Object.keys(a.models).length === 0) continue
    if (a.dayModels && Object.keys(a.dayModels).length > 0) continue
    const dayKeys = Object.keys(a.days || {})
    if (dayKeys.length !== 1) continue
    const per: Record<string, Buckets> = {}
    for (const k of Object.keys(a.models)) {
      const v = a.models[k]
      per[k] = [v[0], v[1], v[2], v[3]]
    }
    a.dayModels = { [dayKeys[0]]: per }
    changed = true
  }
  return changed
}

/** 孤儿投影：projcache 有、对应日志/归档不存在 → 按创建日归桶（未变更复用旧条目）。返回是否有变动。 */
function collectOrphans(cache: CacheDoc, proj: Map<string, ProjMeta>): boolean {
  // 两侧 id 形态不一（日志 header 与部分 projcache 文件名带 "session-" 前缀）→ 统一剥前缀再比，
  // 否则全部误判孤儿、与日志双计；归档（含已回填空归档）bareId 同样在排除集合内。
  const logBareIds = new Set<string>()
  for (const s of Object.values(cache.sessions)) logBareIds.add(bareId(s.id))
  for (const s of Object.values(cache.archived)) logBareIds.add(bareId(s.id))
  const live: Record<string, OrphanProjEntry> = {}
  let changed = false
  for (const [id, meta] of proj) {
    if (logBareIds.has(bareId(id))) continue // 有日志/归档则不重复计孤儿（避免双计）
    if (meta.totals === null) continue
    const prev = cache.orphans[id]
    if (prev && prev.mtime === meta.mtime) {
      live[id] = prev
      continue
    }
    if (meta.created <= 0) continue
    live[id] = {
      id,
      created: meta.created,
      mtime: meta.mtime,
      day: dayKey(meta.created),
      b: meta.totals,
      turns: meta.turns,
      steps: meta.steps,
      title: meta.title,
      cwd: meta.cwd,
    }
    changed = true
  }
  if (Object.keys(live).length !== Object.keys(cache.orphans).length) changed = true
  cache.orphans = live
  return changed
}

/** 模型分桶合计：活页日志会话 + 已删归档条目（后者仅本版本上线后归档的才带 models）。 */
function mergeModels(sessions: Record<string, LogSessionEntry>, archived: Record<string, LogSessionEntry>): ModelBuckets {
  const out: ModelBuckets = {}
  const add = (m?: ModelBuckets): void => {
    if (!m) return
    for (const k of Object.keys(m)) {
      const v = m[k]
      const o = (out[k] ??= [0, 0, 0, 0])
      o[0] += v[0]; o[1] += v[1]; o[2] += v[2]; o[3] += v[3]
    }
  }
  for (const s of Object.values(sessions)) add(s.models)
  for (const a of Object.values(archived)) add(a.models)
  return out
}

/** 日×模型分桶合计（同 mergeModels 的口径）。 */
function mergeDayModels(sessions: Record<string, LogSessionEntry>, archived: Record<string, LogSessionEntry>): DayModelBuckets {
  const out: DayModelBuckets = {}
  const add = (dm?: DayModelBuckets): void => {
    if (!dm) return
    for (const day of Object.keys(dm)) {
      const per = dm[day]
      const od = (out[day] ??= {})
      for (const k of Object.keys(per)) {
        const v = per[k]
        const o = (od[k] ??= [0, 0, 0, 0])
        o[0] += v[0]; o[1] += v[1]; o[2] += v[2]; o[3] += v[3]
      }
    }
  }
  for (const s of Object.values(sessions)) add(s.dayModels)
  for (const a of Object.values(archived)) add(a.dayModels)
  return out
}

/** 上游派生结果复用：全命中且未跨日、分类集合未变时，mergeDays/computeMetrics/
 *  mergeModels/mergeDayModels 的输入完全相同，重算纯属浪费（实测 ~7ms/轮）。
 *  指纹 = 输入对象引用（cache 是唯一写者）+ 本地日 + 三桶键数 + 子代理集合大小；
 *  source 遥测（scanMs/updatedAt）每轮新造，不进入复用范围。 */
let derivedMemo: {
  key: string
  dayTotals: Record<string, number>
  metrics: UsageMetrics
  models: ModelBuckets
  dayModels: DayModelBuckets
} | null = null

async function runScan(): Promise<ScanResult> {
  if (typeof zstdDecompressSync !== 'function') {
    // 早失败：否则缺 zstd 支持的运行时会把每帧解码吞成 dropped，静默产出 0 数据
    throw new Error('zlib.zstdDecompressSync 不可用（运行时缺少 zstd 支持）')
  }
  const t0 = Date.now()
  const cache = loadCache()
  const proj = await readProjcache()
  const rels = listLogFiles(SESSIONS_ROOT)
  const alive = new Set(rels)
  let decoded = 0
  let cacheHits = 0
  let droppedFrames = 0
  let dirty = false
  let checkDuplicates = !derivedMemo

  // 让出事件循环：解码+折叠是同步 CPU 工作，按 8ms 时间片让出。
  // 时间片检查同时落在「文件之间」与「帧之间」——单文件 19MB/8952 帧时若只在文件边界检查，
  // 一次同步执行会长达数秒（实测 3.2s），宿主 UI 被卡死。帧内不可分割，故阻塞上限 ≈ 单帧解码耗时。
  let sliceAt = Date.now() + 8
  const yieldIfDue = async (): Promise<void> => {
    if (Date.now() >= sliceAt) {
      await new Promise<void>((r) => setImmediate(r))
      sliceAt = Date.now() + 8
    }
  }
  for (const rel of rels) {
    await yieldIfDue()
    const abs = path.join(SESSIONS_ROOT, rel)
    let st: fs.Stats
    try {
      st = fs.statSync(abs)
    } catch {
      continue
    }
    const prev = cache.sessions[rel]
    // 旧口径日志全量重折一次，之后恢复增量续扫。
    if (prev && prev.mtime === st.mtimeMs && prev.size === st.size && prev.models !== undefined && prev.mv === MODELS_V) {
      cacheHits += 1
      continue
    }
    try {
      const off = prev?.r ?? 0
      const resumable = prev?.mv === MODELS_V && off > 0 && off <= st.size &&
        prev.h?.startsWith('v2:') && Array.isArray(prev.t)
      const skipped = resumable ? Math.max(0, off - 2 * GUARD_WIN) : 0
      let buf = skipped ? readLogWindows(abs, st.size, skipped) : fs.readFileSync(abs)
      let seed: FoldSeed | null = null
      if (resumable && digestPrefix(buf, off - skipped, skipped) === prev.h) {
        seed = {
          off,
          skipped,
          st: {
            out: {
              id: prev.id, cwd: prev.cwd, title: prev.title,
              first: prev.first, last: prev.last,
              days: cloneDays(prev.days),
              models: cloneModels(prev.models),
              dayModels: cloneDayModels(prev.dayModels),
              turns: 0, steps: prev.steps,
            },
            turnSet: new Set<number>(prev.t as number[]),
            last: prev.u ? { turn: prev.u.turn, step: prev.u.step, day: prev.u.day, b: prev.u.b.slice() as Buckets, m: prev.u.m ?? '' } : null,
          },
        }
      } else if (skipped) {
        // 旧前缀已改写，必须补回省略区域并从头折叠。
        buf = fs.readFileSync(abs)
      }
      const steps = foldZstdSessionSteps(buf, 8, seed)
      let r = steps.next()
      while (!r.done) {
        await yieldIfDue()
        r = steps.next()
      }
      const { folded, dropped, resume } = r.value
      droppedFrames += dropped
      cache.sessions[rel] = {
        path: rel,
        mtime: st.mtimeMs,
        size: st.size,
        id: folded.id || path.basename(path.dirname(abs)),
        cwd: folded.cwd,
        title: folded.title,
        first: folded.first,
        last: folded.last,
        days: folded.days,
        models: folded.models,
        dayModels: folded.dayModels,
        mv: MODELS_V,
        turns: folded.turns,
        steps: folded.steps,
        r: resume.r,
        h: resume.h,
        u: resume.u ? { turn: resume.u.turn, step: resume.u.step, day: resume.u.day, b: [resume.u.b[0], resume.u.b[1], resume.u.b[2], resume.u.b[3]], m: resume.u.m } : null,
        t: resume.t,
      }
      decoded += 1
      if (!prev || prev.id !== cache.sessions[rel].id) checkDuplicates = true
      dirty = true
    } catch {
      /* 整文件不可解 → 保留旧缓存（若有） */
    }
  }
  // 归档 → 空归档兜底 → 孤儿投影（拆为独立纯函数，runScan 只做编排）
  const archived = cache.archived
  if (archiveDeletedLogs(cache, alive)) dirty = checkDuplicates = true
  if (backfillEmptyArchived(archived, proj)) dirty = true
  if (repairArchivedDayModels(archived)) dirty = true
  if (checkDuplicates && deduplicateArchives(cache)) dirty = true
  if (collectOrphans(cache, proj)) dirty = true
  if (dirty) cache.lastRun = Date.now()
  if (dirty || cacheWritePending) saveCache(cache)

  // 子代理识别：rows.subagent.identity.label（子会话自身） ∪ 父会话 subagentCatalog.childId
  const subagentBare = new Set<string>()
  for (const [id, meta] of proj) {
    if (meta.subagentLabel) subagentBare.add(bareId(id))
    for (const c of meta.children) subagentBare.add(bareId(c))
  }

  /* 输入指纹：dirty 只是「本轮是否写盘」，不影响输入内容（首轮全折后结果即对）。
     subagentBare 用**内容排序串**而非 size：proj 里一个子代理标签换成另一个（size 不变、
     dirty 仍 false）会改变主/子代理分类，必须让指纹失效。本地日兜住今日/本周/连续活跃跨日。 */
  const subKey = [...subagentBare].sort().join(',')
  const fp = [
    todayKey(),
    Object.keys(cache.sessions).length,
    Object.keys(cache.orphans).length,
    Object.keys(archived).length,
    subKey,
  ].join('|')
  if (derivedMemo && derivedMemo.key === fp && !dirty) {
    return {
      dayTotals: derivedMemo.dayTotals,
      metrics: derivedMemo.metrics,
      models: derivedMemo.models,
      dayModels: derivedMemo.dayModels,
      source: {
        logs: rels.length,
        orphans: Object.keys(cache.orphans).length,
        archived: Object.keys(archived).length,
        decoded,
        droppedFrames,
        cacheHits,
        scanMs: Date.now() - t0,
        updatedAt: Date.now(),
      },
    }
  }

  const days = mergeDays(cache.sessions, cache.orphans, archived)
  // dayTotals 由 computeMetrics 顺带产出（同一次遍历），不再二次遍历 days
  const { metrics, dayTotals } = computeMetrics(days, cache.sessions, cache.orphans, archived, subagentBare)
  const models = mergeModels(cache.sessions, archived)
  const dayModels = mergeDayModels(cache.sessions, archived)
  derivedMemo = { key: fp, dayTotals, metrics, models, dayModels }

  return {
    dayTotals,
    metrics,
    models,
    dayModels,
    source: {
      logs: rels.length,
      orphans: Object.keys(cache.orphans).length,
      archived: Object.keys(archived).length,
      decoded,
      droppedFrames,
      cacheHits,
      scanMs: Date.now() - t0,
      updatedAt: Date.now(),
    },
  }
}

/** 串行化：并发调用共享同一次扫描。 */
export function scan(): Promise<ScanResult> {
  if (inflight) return inflight
  inflight = runScan().finally(() => {
    inflight = null
  })
  return inflight
}
