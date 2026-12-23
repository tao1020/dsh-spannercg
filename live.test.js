import test from 'node:test'
import assert from 'node:assert/strict'
import { createService } from './omni.js'

const repo = process.env.SCG_DEMO_REPO
test('live Omni sample: both incoming and outgoing calls', { skip: !repo, timeout: 20000 }, async () => {
  const api = createService()
  const state = await api.status()
  assert.ok(state.connected, state.error)
  assert.ok(state.repos.split("\n").includes(repo), "Sample repository missing")
  const result = await api.explore(`repo:${repo} invoice_total`)
  assert.match(result, /checkout.*—calls?→.*invoice_total/i)
  assert.match(result, /invoice_total.*—calls?→.*double_value/i)
})
