/**
 * 模型计费价格表与成本计算（纯函数层）。
 *
 * 价格口径：USD / 1,000,000 tokens，四桶 [uncachedInput, output, cacheRead, cacheWrite]，
 * 与 pi-ai `calculateCost` 一致（本期不做 1h cache write 双倍——本机日志无该字段）。
 * 日志 usage 只有四桶、无金额；未定价模型显示「未定价」且不计入金额，绝不按 0 计。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type Buckets = [number, number, number, number]
export interface Rates { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface PriceEntry { rates: Rates; source: 'override' | 'pi-ai' | 'openrouter' }
type PriceIndex = Record<string, PriceEntry | null>
export interface PricingTable {
  usdCny: number
  byProviderId: PriceIndex
  byModelId: PriceIndex
  entries: PriceIndex
  sources: { piAi: number; openrouter: number; overrides: number }
}
export interface ModelCost {
  usd: number
  cny: number
  priced: boolean
  source: string
  /** 命中的四桶单价（USD/百万 token），供明细行悬停核对算式；未定价为 undefined */
  rates?: Rates
  /** 该模型四桶 token 原始值，配合 rates 可复算金额 */
  buckets?: Buckets
}
export interface ProviderCost { tokens: number; usd: number; cny: number; models: number }
export interface ModelPricing {
  usdCny: number
  totalUsd: number
  totalCny: number
  pricedTokens: number
  unpricedTokens: number
  tableSources: { piAi: number; openrouter: number; overrides: number }
  models: Record<string, ModelCost>
  byProvider: Record<string, ProviderCost>
}

const overrideFile = (): string => path.join(os.homedir(), '.dsh', 'storages', 'usage-heatmap', 'pricing-overrides.json')
const piAiDataDir = (): string => process.env.DSH_APP_ROOT
  ? path.join(process.env.DSH_APP_ROOT, '@earendil-works', 'pi-ai', 'dist', 'providers', 'data')
  : path.join(os.homedir(), 'AppData', 'Local', 'DSH Desktop Rust', 'resources', 'app', 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data')

const isRates = (v: any): v is Rates => v && typeof v === 'object' &&
  [v.input, v.output, v.cacheRead, v.cacheWrite].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)

/** 归一化匹配键：小写 + 只保留字母数字（去 provider 前缀歧义、连字符、点号） */
export function normalizeModelKey(s: string): string {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

// 同一键有多套单价时保留冲突标记，避免结果取决于文件顺序。
function putUnique(index: PriceIndex, key: string, entry: PriceEntry): void {
  if (!key) return
  const old = index[key]
  if (old === undefined) index[key] = entry
  else if (old) {
    const a = old.rates, b = entry.rates
    if (a.input !== b.input || a.output !== b.output || a.cacheRead !== b.cacheRead || a.cacheWrite !== b.cacheWrite) index[key] = null
  }
}

/** 同步加载：pi-ai 内置表 + 用户覆盖表。任何源缺失/损坏都退化为「其余源照常」。 */
export function loadLocalPricing(): PricingTable {
  const table: PricingTable = {
    usdCny: 7.2,
    byProviderId: Object.create(null),
    byModelId: Object.create(null),
    entries: Object.create(null),
    sources: { piAi: 0, openrouter: 0, overrides: 0 },
  }

  const dir = piAiDataDir()
  const names: PriceIndex = Object.create(null)
  try {
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue
      const j = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
      for (const api of Object.values(j) as any[]) {
        if (!api || typeof api !== 'object') continue
        for (const m of Object.values(api) as any[]) {
          if (!m || !isRates(m.cost)) continue
          const entry: PriceEntry = { rates: m.cost, source: 'pi-ai' }
          // 完整 ID 保留路径和标点。全零只用于阻止该服务商误用别家的同名价格。
          if (m.provider && m.id) putUnique(table.byProviderId, (m.provider + '/' + m.id).toLowerCase(), entry)
          if (!(m.cost.input || m.cost.output || m.cost.cacheRead || m.cost.cacheWrite)) continue
          if (m.id) {
            putUnique(table.byModelId, m.id.toLowerCase(), entry)
            putUnique(table.entries, normalizeModelKey(m.id), entry)
          }
          if (m.name && m.name !== m.id) putUnique(names, normalizeModelKey(m.name), entry)
          table.sources.piAi++
        }
      }
    }
  } catch { /* 目录不存在：跳过 */ }
  // 显示名仅在没有对应模型 ID 时用作别名。
  for (const k of Object.keys(names)) if (!(k in table.entries)) table.entries[k] = names[k]

  try {
    const j = JSON.parse(fs.readFileSync(overrideFile(), 'utf8'))
    if (Number.isFinite(j.usdCny) && j.usdCny > 0) table.usdCny = j.usdCny
    if (j.models && typeof j.models === 'object') {
      const aliases: PriceIndex = Object.create(null)
      for (const [name, rates] of Object.entries(j.models)) {
        if (!isRates(rates)) continue
        const entry: PriceEntry = { rates, source: 'override' }
        const index = name.includes('/') ? table.byProviderId : table.byModelId
        index[name.toLowerCase()] = entry
        putUnique(aliases, normalizeModelKey(name), entry)
        table.sources.overrides++
      }
      Object.assign(table.entries, aliases)
    }
  } catch { /* 无覆盖表：用默认值 */ }

  return table
}

/** OpenRouter /api/v1/models 响应合并：USD/token 字符串 ×1e6；只填空缺，不覆盖已有价。 */
export function mergeOpenRouter(table: PricingTable, json: unknown): PricingTable {
  const data = (json as any)?.data
  if (!Array.isArray(data)) return table
  const aliases: PriceIndex = Object.create(null)
  for (const m of data) {
    const p = m?.pricing
    if (!p || typeof p !== 'object') continue
    const num = (v: any): number => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n * 1e6 : 0 }
    const rates: Rates = {
      input: num(p.prompt), output: num(p.completion),
      cacheRead: num(p.input_cache_read), cacheWrite: num(p.input_cache_write),
    }
    const k = normalizeModelKey(m.id || '')
    if (!k) continue
    if (!(rates.input || rates.output || rates.cacheRead || rates.cacheWrite)) {
      table.byProviderId[String(m.id).toLowerCase()] ??= null
      continue
    }
    // 完整 ID 已有本地价时，短名仍可能缺价。收齐各路由后只补无歧义的短名。
    const bare = String(m.id || '').split('/').pop() || ''
    const kb = bare && bare !== m.id ? normalizeModelKey(bare) : ''
    if (kb ? table.entries[kb] : table.entries[k]) continue
    const entry: PriceEntry = { rates, source: 'openrouter' }
    table.entries[k] ??= entry
    if (kb) putUnique(aliases, kb, entry)
    table.sources.openrouter++
  }
  for (const k of Object.keys(aliases)) if (!table.entries[k]) table.entries[k] = aliases[k]
  return table
}

/** 后台刷新：失败（离线/超时）静默保留本地表，绝不阻塞面板；失败重试一次，避免启动瞬时抖动导致本轮无 OpenRouter 价。 */
export async function refreshPricing(table = loadLocalPricing()): Promise<PricingTable> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(8000) })
      if (r.ok) {
        mergeOpenRouter(table, await r.json())
        break
      }
    } catch { /* 落到下一轮重试；两轮都失败则只用本地两源 */ }
    if (attempt === 0) await new Promise(r => setTimeout(r, 3000))
  }
  return table
}

export function costOf(rates: Rates, b: Buckets): number {
  return (rates.input * b[0] + rates.output * b[1] + rates.cacheRead * b[2] + rates.cacheWrite * b[3]) / 1e6
}

function lookup(table: PricingTable, fullName: string): PriceEntry | undefined {
  const id = fullName.toLowerCase()
  const provider = table.byProviderId[id]
  if (provider?.source === 'override') return provider
  const full = table.entries[normalizeModelKey(fullName)]
  if (full?.source === 'override') return full
  const bare = id.slice(id.indexOf('/') + 1)
  const bareId = table.byModelId[bare]
  if (bareId?.source === 'override') return bareId
  const model = table.entries[normalizeModelKey(bare)]
  if (model?.source === 'override') return model
  if (provider !== undefined) return provider ?? undefined
  // 代理路由的模型 ID 可自带斜杠。先用完整 ID，避免与其他模型的归一化键相撞。
  const direct = table.byModelId[id] ?? bareId
  if (direct) return direct
  if (full?.source === 'pi-ai') return full
  if (model?.source === 'pi-ai') return model
  return full ?? model ?? undefined
}

/** 由逐模型四桶生成成本视图；不改缓存口径、不重扫日志。 */
export function buildModelPricing(models: Record<string, Buckets>, table: PricingTable): ModelPricing {
  const out: ModelPricing = {
    usdCny: table.usdCny,
    totalUsd: 0, totalCny: 0,
    pricedTokens: 0, unpricedTokens: 0,
    tableSources: { ...table.sources },
    models: {}, byProvider: {},
  }
  for (const name of Object.keys(models)) {
    const b = models[name]
    const tokens = b[0] + b[1] + b[2] + b[3]
    const entry = lookup(table, name)
    const priced = !!entry && (entry.rates.input || entry.rates.output || entry.rates.cacheRead || entry.rates.cacheWrite) > 0
    const usd = priced ? costOf(entry!.rates, b) : 0
    const cny = usd * table.usdCny
    out.models[name] = priced
      ? { usd, cny, priced, source: entry!.source, rates: entry!.rates, buckets: b }
      : { usd, cny, priced, source: 'unpriced' }
    out.totalUsd += usd
    if (priced) out.pricedTokens += tokens
    else out.unpricedTokens += tokens

    const provider = name.includes('/') ? name.slice(0, name.indexOf('/')) : '其他'
    const g = (out.byProvider[provider] ??= { tokens: 0, usd: 0, cny: 0, models: 0 })
    g.tokens += tokens
    g.usd += usd
    g.cny += cny
    g.models++
  }
  out.totalCny = out.totalUsd * table.usdCny
  return out
}
