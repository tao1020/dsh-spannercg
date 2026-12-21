import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from './index.js'
import { createService, createOmniDriver } from './omni.js'

function fixture(rows = [{ repo_id: 'demo', graph_database: 'cg-demo', active_job_id: null, latest_job_state: 'DONE' }], cache) {
  const calls = []
  const driver = {
    async checkOmniHealth(endpoint, timeout) { calls.push([endpoint, timeout]); return { ok: true } },
    createSpannerClient(profile) {
      calls.push(profile)
      return {
        instance(id) {
          assert.equal(id, 'default')
          return { database(name) { return {
            async run(opts) {
              calls.push({ name, ...opts })
              if (opts.sql.includes('FROM repos')) {
                if ('after' in (opts.params || {}) && rows.every(row => typeof row.repo_id === 'string')) {
                  return [rows.filter(row => row.repo_id > opts.params.after).slice(0, 20)]
                }
                return [rows]
              }
              if (opts.sql.includes('FROM nodes')) return [[{ id: 'n', qualified_name: 'app.main', file_path: 'a.ts', start_line: 2, kind: 'function' }]]
              return [[{ src: 'app.main', kind: 'calls', dst: 'run', file_path: 'a.ts', start_line: 2 }]]
            },
            async close() { calls.push('db closed') },
          } } }
        },
        close() { calls.push('closed') },
      }
    },
  }
  return { calls, driver, service: createService({ endpoint: 'localhost:15001' }, driver, undefined, cache) }
}

test('invalid or cloud coordinates never touch the driver', async () => {
  const { driver, calls } = fixture()
  for (const endpoint of ['example.com:15000', '0.0.0.0:1', 'localhost:65536', '127.0.0.1:0', 'http://localhost:1', '127.0.0.1:1/evil', '[::2]:1']) {
    const state = await createService({ endpoint }, driver).status()
    assert.equal(state.connected, false)
    assert.equal(state.endpoint, 'invalid')
  }
  await assert.rejects(createService({ backend: 'cloud' }, driver).explore('main'), /Omni/)
  assert.deepEqual(calls, [])
})
test('real pinned driver handles offline loopback without cloud fallback', async () => {
  const state = await createService({ endpoint: '127.0.0.1:1' }).status()
  assert.equal(state.version, '0.1.19')
  assert.equal(state.connected, false)
  assert.match(state.error, /隧道/)
})

test('real Omni driver pins universeDomain on the Spanner client', async () => {
  const { driver: fixtureDriver, calls } = fixture()
  const options = []
  const clients = []
  let loads = 0
  class FakeSpanner {
    constructor(clientOptions) {
      options.push(clientOptions)
      const client = fixtureDriver.createSpannerClient(clientOptions)
      this.instance = client.instance
      this.close = client.close
      clients.push(this)
    }
  }
  const driver = createOmniDriver(() => { loads += 1; return FakeSpanner })
  assert.equal(loads, 0)
  driver.checkOmniHealth = async () => ({ ok: true })
  const envKeys = ['GOOGLE_CLOUD_UNIVERSE_DOMAIN', 'GOOGLE_CLOUD_SPANNER_MULTIPLEXED_SESSIONS']
  const envBefore = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  try {
    const state = await createService({ endpoint: 'localhost:15001' }, driver).status()
    assert.equal(loads, 1)
    assert.equal(state.connected, true)
    assert.equal(state.repos, 'demo')
    assert.deepEqual(clients[0].profile, { backend: 'omni', endpoint: '127.0.0.1:15001', project: 'default', instance: 'default' })
    assert.equal(options[0].apiEndpoint, '127.0.0.1')
    assert.equal(options[0].port, 15001)
    assert.equal(options[0].projectId, 'default')
    assert.equal(options[0].sslCreds._isSecure(), false)
    assert.equal(options[0]['grpc.enable_http_proxy'], 0)
    assert.equal(options[0].disableBuiltInMetrics, true)
    assert.equal(calls.at(-1), 'closed')
    assert.equal(options[0].universeDomain, 'googleapis.com', 'driver pins universeDomain')
    for (const key of envKeys) assert.equal(process.env[key], envBefore[key], `${key} unchanged`)
    assert.throws(() => driver.createSpannerClient({ backend: 'cloud', instance: 'default' }), /Omni/)
    assert.equal(loads, 1)
  } finally {
    for (const key of envKeys) {
      if (envBefore[key] === undefined) delete process.env[key]
      else process.env[key] = envBefore[key]
    }
  }
})
test('catalog and graph are bounded SELECTs with parameters and closed handles', async () => {
  const { service, calls } = fixture()
  assert.equal((await service.status()).repos, 'demo')
  assert.deepEqual(calls[1], { backend: 'omni', endpoint: '127.0.0.1:15001' })
  const result = await service.explore("repo:demo a'B")
  assert.match(result, /a.ts:2/)
  assert.match(result, /calls→ run/)
  const q = calls.filter(c => c.sql)
  assert.equal(q.length, 3, 'a cached ready repository skips the registry lookup')
  assert.ok(q.every(c => /^SELECT /.test(c.sql) && !c.sql.includes("a'B") && c.gaxOptions.timeout > 0))
  assert.match(q[0].sql, /active_job_id IS NULL/)
  assert.match(q[0].sql, /ORDER BY j\.epoch DESC LIMIT 1/)
  assert.match(q[0].sql, /FROM index_jobs j WHERE j\.repo_id = r\.repo_id/)
  assert.match(q[0].sql, /'DONE'/)
  assert.equal(q[0].gaxOptions.timeout, 19750, 'status catalog read uses the 20-second budget')
  assert.equal(q[1].gaxOptions.timeout, 19750, 'explore uses the same bounded 20-second budget')
  assert.match(q[1].sql, /WHERE name_lower = @symbol/)
  assert.doesNotMatch(q[1].sql, /LOWER\(@symbol\)/)
  assert.equal(q[1].name, 'cg-demo')
  assert.deepEqual(q[1].params, { symbol: "a'b" })
  assert.deepEqual(q[2].params, { ids: ['n'] })
  assert.equal(calls.filter(c => c === 'db closed').length, 3)
  assert.equal(calls.at(-1), 'closed')
})
test('catalog reads bounded keyset pages instead of one large RPC', async () => {
  const rows = Array.from({ length: 45 }, (_, i) => ({
    repo_id: `repo-${String(i).padStart(2, '0')}`, graph_database: `cg-${i}`,
    active_job_id: null, latest_job_state: 'DONE',
  }))
  const { service, calls } = fixture(rows)
  const repos = (await service.status()).repos.split('\n')
  assert.deepEqual(repos, rows.map(row => row.repo_id))
  const pages = calls.filter(call => call.sql?.includes('r.repo_id > @after'))
  assert.equal(pages.length, 3)
  assert.deepEqual(pages.map(page => page.params.after), ['', 'repo-19', 'repo-39'])
  assert.ok(pages.every(page => page.sql.includes('LIMIT 20')))
})
test('empty, ambiguous, malformed and cancelled queries fail safely', async () => {
  const { service, calls } = fixture([])
  for (const query of ['', null, 'repo:demo', 'a b', 'a'.repeat(513)]) await assert.rejects(service.explore(query))
  await assert.rejects(service.explore('foo', AbortSignal.abort()), /abort/i)
  assert.deepEqual(calls, [])
  await assert.rejects(service.explore('foo'), /没有匹配/)
  await assert.rejects(fixture([{}, {}]).service.explore('foo'), /指定仓库/)
  await assert.rejects(fixture([{ graph_database: '../escape', active_job_id: null, latest_job_state: 'DONE' }]).service.explore('foo'), /无效/)
  for (const row of [
    { active_job_id: 'job-1', latest_job_state: 'DONE' },
    { active_job_id: null, latest_job_state: 'PENDING' },
    { active_job_id: null, latest_job_state: 'FAILED' },
    { active_job_id: null, latest_job_state: 'ABANDONED' },
    { active_job_id: null, latest_job_state: null },
  ]) {
    const { service, calls } = fixture([{ repo_id: 'demo', graph_database: 'cg-demo', ...row }])
    await assert.rejects(service.explore('repo:demo main'), /尚未就绪/)
    const queries = calls.filter(c => c.sql)
    assert.equal(queries.length, 1, 'unfinished repository must not query graph nodes')
  }
})
test('RPC and tools share the service; teardown aborts new work', async () => {
  let service, rpc, dispose
  const tools = {}
  apply({ effect: fn => { dispose = fn() }, reflect: { provide: (key, obj) => { service = obj } },
    typert: { register: obj => { rpc = obj } }, tools: { register: t => { tools[t.name] = t } } }, {})
  assert.equal(service.typertRemote.service, service)
  assert.deepEqual(rpc.invocations.map(i => i.method), ['status', 'explore'])
  assert.throws(() => rpc.invocations[1].parameters[0].codec.create().parse(1))
  const validStatus = { version: '0.1.19', endpoint: '127.0.0.1:15001', transport: 'loopback', connected: true, repos: 'demo', checkedAt: 1, lastSuccessAt: 1 }
  const statusSchema = rpc.invocations[0].result.schema
  assert.equal(statusSchema.parse(validStatus), validStatus)
  for (const invalid of [{}, { ...validStatus, transport: 'lan' }, { ...validStatus, catalogCached: 'yes' }, { ...validStatus, checkedAt: null }, { ...validStatus, lastSuccessAt: NaN }, { ...validStatus, lastSuccessAt: undefined }]) {
    assert.throws(() => statusSchema.parse(invalid))
  }
  for (const name of ['spannercg_list_repos', 'spannercg_explore']) {
    assert.equal(tools[name].guidance.section, 'spannercg')
    assert.equal(tools[name].guidance.order, 'TOOL_LSP')
    assert.match(tools[name].guidance.text, /prefer SpannerCG graph lookup before broad text search/i)
    assert.match(tools[name].guidance.text, /fall back|continue with normal file reads and grep/i)
  }
  dispose()
  await assert.rejects(tools.spannercg_list_repos.execute({}, {}), /abort/i)
  await assert.rejects(tools.spannercg_explore.execute({ query: 'main' }, {}), /abort/i)
})

test('emulator override cannot redirect the Spanner client', async () => {
  const { calls, service } = fixture()
  const previous = process.env.SPANNER_EMULATOR_HOST
  try {
    process.env.SPANNER_EMULATOR_HOST = 'not-loopback.invalid:9010'
    assert.match((await service.status()).error, /SPANNER_EMULATOR_HOST/)
    assert.equal(calls.length, 1)
  } finally {
    if (previous === undefined) delete process.env.SPANNER_EMULATOR_HOST
    else process.env.SPANNER_EMULATOR_HOST = previous
  }
})

test('driver failure does not expose raw diagnostics', async () => {
  const { driver, service } = fixture()
  driver.checkOmniHealth = async () => { throw new Error('private payload') }
  const result = await service.status()
  assert.equal(result.connected, false)
  assert.doesNotMatch(result.error, /private payload/)
  assert.match(result.error, /注册表/)
})

test('offline tools share cooldown without hiding cancellation or blocking refresh', async () => {
  let service
  const tools = {}
  apply({ effect: () => {}, reflect: { provide: (_, obj) => { service = obj } },
    typert: { register() {} }, tools: { register: t => { tools[t.name] = t } } }, { endpoint: '127.0.0.1:1' })
  assert.match(await tools.spannercg_list_repos.execute({}, {}), /grep/)
  service.explore = () => assert.fail('cooldown bypassed')
  assert.match(await tools.spannercg_explore.execute({ query: 'main' }, {}), /grep/)
  assert.equal((await service.status()).connected, false)
  await assert.rejects(tools.spannercg_list_repos.execute({}, { signal: AbortSignal.abort() }), /abort/i)
})

for (const action of ['timeout', 'cancel']) {
  test(`pending health check: ${action} returns before driver completion`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { service, driver, calls } = fixture()
    let resume
    driver.checkOmniHealth = () => new Promise(resolve => { resume = resolve })
    const controller = new AbortController()
    const pending = service.explore('main', controller.signal)
    if (action === 'timeout') t.mock.timers.tick(20000)
    else controller.abort()
    await assert.rejects(pending, action === 'timeout' ? /超时/ : /abort/i)
    resume({ ok: true })
    await Promise.resolve()
    assert.deepEqual(calls, [])
  })
}

function deferredRegistry() {
  const { calls, driver, service } = fixture()
  const create = driver.createSpannerClient
  let hang = true
  let markStarted
  const started = new Promise(resolve => { markStarted = resolve })
  const deferred = {}
  driver.createSpannerClient = profile => {
    const client = create(profile)
    const instance = client.instance
    client.instance = id => {
      const db = instance(id)
      const database = db.database
      db.database = name => {
        const handle = database(name)
        if (hang && name === 'codegraph-registry') {
          hang = false
          handle.run = opts => {
            calls.push({ name, ...opts })
            return new Promise((resolve, reject) => {
              deferred.resolve = resolve
              deferred.reject = reject
              markStarted()
            })
          }
        }
        return handle
      }
      return db
    }
    return client
  }
  return { calls, service, started, deferred }
}

for (const outcome of ['resolve', 'reject']) {
  test(`healthy gRPC then registry SELECT timeout ignores late ${outcome}, closes once and recovers`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { calls, service, started, deferred } = deferredRegistry()
    const pending = service.status()
    await started
    assert.equal(calls[0][0], '127.0.0.1:15001')
    assert.equal(calls[0][1], 2500)
    assert.equal(calls.filter(c => c === 'db closed').length, 0)
    assert.equal(calls.filter(c => c === 'closed').length, 0)
    t.mock.timers.tick(20000)
    const offline = await pending
    assert.equal(offline.connected, false)
    assert.equal(offline.error, 'Omni 查询超时。')
    assert.equal(offline.transport, 'loopback')
    assert.equal(offline.lastSuccessAt, null)
    assert.ok(Number.isFinite(offline.checkedAt))
    const expired = { ...offline }
    assert.doesNotMatch(offline.error, /private|late|timeout/i)
    assert.equal(calls.filter(c => c === 'db closed').length, 0)
    assert.equal(calls.filter(c => c === 'closed').length, 0)
    if (outcome === 'resolve') deferred.resolve([[{ repo_id: 'late', graph_database: 'cg-late' }]])
    else deferred.reject(new Error('private late failure'))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(offline, expired)
    assert.equal(calls.filter(c => c === 'db closed').length, 1)
    assert.equal(calls.filter(c => c === 'closed').length, 1)
    const recovered = await service.status()
    assert.equal(recovered.version, '0.1.19')
    assert.equal(recovered.endpoint, '127.0.0.1:15001')
    assert.equal(recovered.transport, 'loopback')
    assert.equal(recovered.connected, true)
    assert.equal(recovered.repos, 'demo')
    assert.equal(recovered.lastSuccessAt, recovered.checkedAt)
    assert.ok(recovered.checkedAt >= offline.checkedAt)
    assert.equal(calls.filter(c => c === 'db closed').length, 2)
    assert.equal(calls.filter(c => c === 'closed').length, 2)
    assert.equal(calls.at(-1), 'closed')
  })
}

test('status keeps the last successful timestamp across an offline probe', async () => {
  const { service, driver } = fixture()
  const first = await service.status()
  assert.equal(first.connected, true)
  assert.equal(first.transport, 'loopback')
  assert.ok(Number.isFinite(first.checkedAt))
  assert.equal(first.lastSuccessAt, first.checkedAt)
  driver.checkOmniHealth = async () => ({ ok: false })
  const offline = await service.status()
  assert.equal(offline.connected, false)
  assert.equal(offline.repos, 'demo')
  assert.equal(offline.catalogCached, true)
  assert.equal(offline.lastSuccessAt, first.lastSuccessAt)
  assert.ok(offline.checkedAt >= first.checkedAt)
  driver.checkOmniHealth = async () => ({ ok: true })
  const recovered = await service.status()
  assert.equal(recovered.connected, true)
  assert.equal(recovered.repos, 'demo')
  assert.equal(recovered.catalogCached, true)
  assert.ok(recovered.lastSuccessAt >= first.lastSuccessAt)
  assert.ok(recovered.checkedAt >= recovered.lastSuccessAt)
  await new Promise(resolve => setImmediate(resolve))
})

test('cached catalog returns from a health probe and refreshes in the background', async () => {
  const old = { repos: 'cached-one\ncached-two', at: 1700000000000 }
  const writes = []
  const store = { read: () => old, write: snapshot => writes.push(snapshot) }
  const { service, driver, calls } = fixture(undefined, store)
  driver.checkOmniHealth = async () => ({ ok: true })
  const state = await service.status()
  assert.equal(state.connected, true)
  assert.equal(state.repos, old.repos)
  assert.equal(state.catalogCached, true)
  assert.equal(state.lastSuccessAt, old.at)
  assert.ok(state.checkedAt >= old.at)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(writes.length, 1)
  assert.equal(writes[0].repos, 'demo')
  assert.deepEqual(writes[0].graphs, { demo: 'cg-demo' })
  assert.ok(writes[0].at > old.at)
  assert.ok(calls.filter(call => call.sql).length > 0, 'background refresh uses the live catalog')
})

test('cached catalog stays visible but marked cached when the health probe fails', async () => {
  const old = { repos: 'cached-repo', at: 1700000000000 }
  const writes = []
  const { service, driver, calls } = fixture(undefined, { read: () => old, write: snapshot => writes.push(snapshot) })
  let checks = 0
  driver.checkOmniHealth = async () => { checks++; return { ok: false } }
  const state = await service.status()
  assert.equal(state.connected, false)
  assert.equal(state.repos, old.repos)
  assert.equal(state.catalogCached, true)
  assert.equal(state.lastSuccessAt, old.at)
  assert.match(state.error, /Omni|隧道/)
  assert.equal(calls.filter(call => call.sql).length, 0)
  assert.equal(writes.length, 0)
  assert.equal(checks, 2, 'a failed health probe is retried once before reporting offline')
})

test('cached status recovers when the first health probe fails transiently', async () => {
  const old = { repos: 'cached-repo', at: 1700000000000 }
  const { service, driver } = fixture(undefined, { read: () => old, write() {} })
  let checks = 0
  driver.checkOmniHealth = async () => ({ ok: ++checks !== 1 })
  const state = await service.status()
  assert.equal(state.connected, true)
  assert.equal(state.repos, old.repos)
  assert.equal(state.catalogCached, true)
  assert.ok(checks >= 2)
  await new Promise(resolve => setImmediate(resolve))
})

test('cached repository list answers from the host cache after a fast health probe', async () => {
  const old = { repos: 'cached-one\ncached-two', at: 1700000000000 }
  const { service, driver, calls } = fixture(undefined, { read: () => old, write() {} })
  let checks = 0
  driver.checkOmniHealth = async () => ++checks === 1 ? { ok: true } : { ok: false }
  const listed = await service.list()
  assert.equal(listed, old.repos)
  assert.ok(checks >= 1)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(checks, 2, 'the cache hit schedules a background refresh')
  assert.equal(calls.filter(call => call.sql).length, 0, 'the cache hit does not block on a catalog query')
})
