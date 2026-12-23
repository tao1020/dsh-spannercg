import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const require = createRequire(import.meta.url)
const sdkPath = require.resolve('@google-cloud/spannercg/dist/db/spanner-client.js')
const sdk = require(sdkPath)
const requireFromSdk = createRequire(sdkPath)
const spannerConfig = requireFromSdk('@google-cloud/spannercg/dist/db/spanner-config.js')
const version = sdk.PACKAGE_VERSION
const REQUEST_TIMEOUT_MS = 20000
const STATUS_TIMEOUT_MS = 20000
const CATALOG_PAGE_SIZE = 20
const CATALOG_MAX_ROWS = 201
const CACHE_DIR = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'dsh-spannercg')
const CACHE_FILE = path.join(CACHE_DIR, 'catalog.json')
const HEALTH_TIMEOUT_MS = 3500
const HEALTH_PROBE_MS = 2500
const REFRESH_TIMEOUT_MS = 30000
const REFRESH_INTERVAL_MS = 10000
const registry = 'codegraph-registry'
const latestJobState = `(SELECT j.state FROM index_jobs j WHERE j.repo_id = r.repo_id
  ORDER BY j.epoch DESC LIMIT 1)`
const readyRepo = `r.active_job_id IS NULL AND ${latestJobState} = 'DONE'`
const catalog = `SELECT r.repo_id, r.graph_database FROM repos r WHERE r.repo_id > @after AND ${readyRepo}
  ORDER BY r.repo_id LIMIT ${CATALOG_PAGE_SIZE}`
const lookup = `SELECT r.repo_id, r.graph_database, r.active_job_id,
  ${latestJobState} AS latest_job_state FROM repos r WHERE r.repo_id = @repo`
const definitions = `SELECT id, kind, qualified_name, file_path, start_line FROM nodes
  WHERE name_lower = @symbol ORDER BY file_path, start_line LIMIT 11`
const relations = `SELECT a.qualified_name AS src, e.kind, b.qualified_name AS dst,
  a.file_path, a.start_line FROM edges e JOIN nodes a ON e.id = a.id
  JOIN nodes b ON e.target = b.id
  WHERE e.id IN UNNEST(@ids) OR e.target IN UNNEST(@ids) LIMIT 41`

class QueryError extends Error {}
export class OfflineError extends QueryError {}

function normalizeSnapshot(value) {
  if (!value || typeof value.repos !== 'string' || value.repos.length > 65536 ||
      typeof value.at !== 'number' || !Number.isFinite(value.at) || value.at <= 0 ||
      value.repos.split('\n').length > CATALOG_MAX_ROWS) return null
  const graphs = {}
  if (value.graphs && typeof value.graphs === 'object' && !Array.isArray(value.graphs)) {
    for (const [repo, database] of Object.entries(value.graphs).slice(0, CATALOG_MAX_ROWS)) {
      if (typeof database === 'string' && /^[a-z0-9][a-z0-9_-]{0,62}$/i.test(database)) graphs[repo] = database
    }
  }
  return { repos: value.repos, at: Math.floor(value.at), graphs }
}

const catalogCache = {
  read() {
    try {
      return normalizeSnapshot(JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')))
    } catch {
      return null
    }
  },
  write(snapshot) {
    let temporary
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 })
      temporary = `${CACHE_FILE}.${process.pid}.${Date.now()}.tmp`
      fs.writeFileSync(temporary, JSON.stringify({ repos: snapshot.repos, at: snapshot.at, graphs: snapshot.graphs }), { mode: 0o600 })
      fs.renameSync(temporary, CACHE_FILE)
    } catch {
      if (temporary) {
        try { fs.unlinkSync(temporary) } catch { /* Best-effort cache cleanup. */ }
      }
    }
  },
}

// Scope the SDK's Omni transport to this plugin without mutating globals.
export function createOmniDriver(loadSpanner = () => requireFromSdk('@google-cloud/spanner').Spanner) {
  return {
    checkOmniHealth: sdk.checkOmniHealth,
    createSpannerClient(profile) {
      if (profile?.backend !== 'omni') throw new QueryError('只支持本机 Spanner Omni。')
      const Base = loadSpanner()
      return sdk.createSpannerClient(profile, {
        mod: {
          Spanner: class extends Base {
            constructor(options) {
              // Explicit default universe prevents auth metadata discovery on loopback gRPC; endpoints stay unchanged.
              super({ ...options, universeDomain: 'googleapis.com' })
            }
          },
        },
      })
    },
  }
}
const defaultDriver = createOmniDriver()

function parse(query) {
  if (typeof query !== 'string' || query.length > 512 || /[\x00-\x1f]/.test(query)) {
    throw new QueryError('请输入单行符号名，最多 512 个字符。')
  }
  const match = /^(?:repo:(\S+)\s+)?(\S+)$/.exec(query.trim())
  if (!match || match[2].startsWith('repo:')) throw new QueryError('查询格式：repo:仓库ID 符号名')
  return { repo: match[1], symbol: match[2] }
}

async function read(client, database, sql, params = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const db = client.instance('default').database(database)
  try {
    const [rows] = await db.run({ sql, params, json: true, gaxOptions: { timeout: Math.max(1, timeoutMs - 250) } })
    return rows
  } finally {
    await db.close()
  }
}

async function graph(client, database, symbol, signal, timeoutMs) {
  if (!/^[a-z][a-z0-9_-]{0,28}[a-z0-9]$/.test(database)) throw new QueryError('仓库的图数据库名称无效。')
  const rows = await read(client, database, definitions, { symbol: symbol.toLowerCase() }, timeoutMs)
  if (!rows.length) return '未找到匹配符号。请检查名称和索引版本。'
  const nodes = rows.slice(0, 10)
  signal?.throwIfAborted()
  const edges = await read(client, database, relations, { ids: nodes.map(n => n.id) }, timeoutMs)
  const lines = nodes.map(n => `${n.kind} ${n.qualified_name}  ${n.file_path}:${n.start_line}`)
  if (rows.length > 10) lines.push('… 仅显示前 10 个定义及其关系')
  for (const e of edges.slice(0, 40)) lines.push(`${e.src} —${e.kind}→ ${e.dst}  ${e.file_path}:${e.start_line}`)
  if (edges.length > 40) lines.push('… 仅显示前 40 条关系')
  const result = lines.join('\n')
  return result.length > 24000 ? result.slice(0, 24000) + '\n… 输出已截断' : result
}

async function readCatalog(client, signal, timeoutMs) {
  const rows = []
  let after = ''
  const db = client.instance('default').database(registry)
  try {
    while (rows.length < CATALOG_MAX_ROWS) {
      const [page] = await db.run({
        sql: catalog, params: { after }, json: true,
        gaxOptions: { timeout: Math.max(1, timeoutMs - 250) },
      })
      signal.throwIfAborted()
      rows.push(...page)
      if (page.length < CATALOG_PAGE_SIZE || rows.length >= CATALOG_MAX_ROWS) break
      after = page.at(-1).repo_id
    }
    return rows.slice(0, CATALOG_MAX_ROWS)
  } finally {
    await db.close()
  }
}

export function createService(config = {}, driver = defaultDriver, lifetime, cache) {
  const raw = config.endpoint ?? '127.0.0.1:15000'
  const valid = typeof raw === 'string' && /^(localhost|127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}$/.test(raw)
    && Number(raw.split(':').at(-1)) <= 65535
  const endpoint = valid ? raw.replace(/^localhost:/, '127.0.0.1:') : 'invalid'
  let lastSuccessAt = null
  const store = cache !== undefined ? cache :
    driver === defaultDriver && valid && endpoint === '127.0.0.1:15000' &&
    (config.backend === undefined || config.backend === 'omni') ? catalogCache : null
  let snapshot = null
  try { snapshot = normalizeSnapshot(store?.read?.()) } catch { /* Treat an unreadable cache as empty. */ }
  if (snapshot) lastSuccessAt = snapshot.at
  let lastCatalogRows = null
  let refreshing = null
  let lastRefreshAttempt = 0
  function cachedGraphFor(repo) {
    if (!repo || !snapshot || !snapshot.repos.split('\n').includes(repo)) return null
    if (Object.hasOwn(snapshot.graphs, repo)) return snapshot.graphs[repo]
    const fallback = spannerConfig.defaultSpannerDatabaseId(repo)
    return /^[a-z0-9][a-z0-9_-]{0,62}$/i.test(fallback) ? fallback : null
  }
  function remember(repos) {
    const at = Date.now()
    const graphs = { ...(snapshot?.graphs || {}) }
    for (const row of lastCatalogRows || []) {
      if (typeof row?.repo_id === 'string' && typeof row?.graph_database === 'string' &&
          /^[a-z0-9][a-z0-9_-]{0,62}$/i.test(row.graph_database)) graphs[row.repo_id] = row.graph_database
    }
    snapshot = { repos, at, graphs }
    lastSuccessAt = at
    try { store?.write?.(snapshot) } catch { /* The live result remains usable without a cache write. */ }
  }
  function refreshInBackground() {
    if (!store) return Promise.resolve(null)
    if (refreshing) return refreshing
    const now = Date.now()
    if (now - lastRefreshAttempt < REFRESH_INTERVAL_MS) return Promise.resolve(null)
    lastRefreshAttempt = now
    refreshing = (async () => {
      try {
        const repos = await run(null, undefined, REFRESH_TIMEOUT_MS)
        remember(repos)
        return repos
      } catch {
        return null
      } finally {
        refreshing = null
      }
    })()
    return refreshing
  }
  async function run(request, abort, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (!valid || (config.backend !== undefined && config.backend !== 'omni')) {
      throw new QueryError('只支持本机 Spanner Omni，例如 127.0.0.1:15000。')
    }
    const deadline = new AbortController()
    const signal = AbortSignal.any([lifetime, abort, deadline.signal].filter(Boolean))
    signal.throwIfAborted()
    const timer = setTimeout(() => deadline.abort(new OfflineError('Omni 查询超时。')), timeoutMs)
    let onAbort
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([execute(request, signal, timeoutMs), cancelled])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
  }
  // The SDK can finish its current RPC after cancellation. Keep ownership of cleanup here.
  async function execute(request, signal, timeoutMs) {
    let client
    try {
      const health = await driver.checkOmniHealth(endpoint, HEALTH_PROBE_MS)
      if (!health.ok) throw new OfflineError(`无法连接 ${endpoint}。请检查 Spanner Omni 或 SSH 隧道后重试。`)
      signal.throwIfAborted()
      if (process.env.SPANNER_EMULATOR_HOST) throw new QueryError('请取消 SPANNER_EMULATOR_HOST 覆盖后再使用 Omni。')
      if (request?.healthOnly) return ''
      client = driver.createSpannerClient({ backend: 'omni', endpoint })
      if (!request) {
        const rows = await readCatalog(client, signal, timeoutMs)
        lastCatalogRows = rows
        signal.throwIfAborted()
        return rows.slice(0, 200).map(r => r.repo_id).join('\n') + (rows.length > 200 ? '\n… 仅显示前 200 个仓库' : '')
      }
      let database = cachedGraphFor(request.repo)
      if (!database) {
        const rows = await read(client, registry, lookup, { repo: request.repo }, timeoutMs)
        signal.throwIfAborted()
        if (!rows.length) throw new QueryError('没有匹配的仓库，请先查看已索引仓库列表。')
        if (rows.length !== 1) throw new QueryError('请指定仓库：repo:仓库ID 符号名')
        if (rows[0].active_job_id != null || rows[0].latest_job_state !== 'DONE') {
          throw new QueryError('仓库索引尚未就绪，请等待当前索引完成后刷新。')
        }
        database = rows[0].graph_database
      }
      return await graph(client, database, request.symbol, signal, timeoutMs)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof QueryError) throw error
      throw new OfflineError(`Omni 查询失败（${endpoint}）。请检查隧道、注册表和仓库索引。`)
    } finally {
      await client?.close()
    }
  }
  async function probeHealth(signal) {
    let lastError
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await run({ healthOnly: true }, signal, HEALTH_TIMEOUT_MS)
        return
      } catch (error) {
        if (!(error instanceof OfflineError) || signal?.aborted) throw error
        lastError = error
      }
    }
    throw lastError
  }
  return {
    async list(signal) {
      if (snapshot) {
        await probeHealth(signal)
        void refreshInBackground()
        return snapshot.repos
      }
      const repos = await run(null, signal, STATUS_TIMEOUT_MS)
      remember(repos)
      return repos
    },
    async status(signal) {
      if (snapshot) {
        try {
          await probeHealth(signal)
          void refreshInBackground()
          return {
            version, endpoint, transport: 'loopback', connected: true, repos: snapshot.repos,
            checkedAt: Date.now(), lastSuccessAt: snapshot.at, catalogCached: true,
          }
        } catch (error) {
          if (!(error instanceof QueryError)) throw error
          return {
            version, endpoint, transport: 'loopback', connected: false, repos: snapshot.repos,
            error: error.message, checkedAt: Date.now(), lastSuccessAt: snapshot.at, catalogCached: true,
          }
        }
      }
      try {
        const repos = await run(null, signal, STATUS_TIMEOUT_MS)
        remember(repos)
        return {
          version, endpoint, transport: 'loopback', connected: true, repos,
          checkedAt: Date.now(), lastSuccessAt, catalogCached: false,
        }
      } catch (error) {
        if (!(error instanceof QueryError)) throw error
        return {
          version, endpoint, transport: 'loopback', connected: false, repos: '',
          error: error.message, checkedAt: Date.now(), lastSuccessAt, catalogCached: false,
        }
      }
    },
    async explore(query, signal) { return run(parse(query), signal) },
  }
}
