import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadBotConfig, BotConfigError } from './botConfig.js'

function load(json, env = {}) {
  return loadBotConfig({
    path: '/data/bots.json',
    env,
    exists: () => json !== null,
    readFile: () => (typeof json === 'string' ? json : JSON.stringify(json)),
  })
}

const MAIN = { id: 'main', role: 'main', label: 'メイン', tokenEnv: 'DISCORD_TOKEN' }

test('without bots.json, runs the single main bot from DISCORD_TOKEN', () => {
  const config = load(null, { DISCORD_TOKEN: 'tok-main' })
  assert.equal(config.source, 'default')
  assert.deepEqual(config.bots.map(b => [b.id, b.role, b.token]), [['main', 'main', 'tok-main']])
})

test('without bots.json and without DISCORD_TOKEN, refuses to start', () => {
  assert.throws(() => load(null, {}), BotConfigError)
})

test('reads bots in file order, resolving each token from its env var', () => {
  const config = load({ bots: [MAIN, { id: 'sub1', role: 'sub', label: 'サブ1', tokenEnv: 'TOK_SUB1' }, { id: 'sub2', role: 'sub', tokenEnv: 'TOK_SUB2' }] },
    { DISCORD_TOKEN: 'a', TOK_SUB1: 'b', TOK_SUB2: 'c' })
  assert.equal(config.source, 'file')
  assert.deepEqual(config.bots.map(b => [b.id, b.label, b.token]), [['main', 'メイン', 'a'], ['sub1', 'サブ1', 'b'], ['sub2', 'sub2', 'c']])
  assert.deepEqual(config.skipped, [])
})

test('has no hard limit on the number of bots', () => {
  const subs = Array.from({ length: 5 }, (_, i) => ({ id: `sub${i}`, role: 'sub', tokenEnv: `T${i}` }))
  const env = Object.fromEntries([['DISCORD_TOKEN', 'm'], ...subs.map((s, i) => [`T${i}`, `t${i}`])])
  assert.equal(load({ bots: [MAIN, ...subs] }, env).bots.length, 6)
})

test('enabled: false leaves a sub bot out without an error', () => {
  const config = load({ bots: [MAIN, { id: 'sub1', role: 'sub', tokenEnv: 'TOK_SUB1', enabled: false }] }, { DISCORD_TOKEN: 'a' })
  assert.deepEqual(config.bots.map(b => b.id), ['main'])
})

test('a sub bot whose token variable is empty is skipped and reported', () => {
  const config = load({ bots: [MAIN, { id: 'sub1', role: 'sub', tokenEnv: 'TOK_SUB1' }] }, { DISCORD_TOKEN: 'a' })
  assert.deepEqual(config.bots.map(b => b.id), ['main'])
  assert.equal(config.skipped[0].id, 'sub1')
})

test('rejects invalid files with a message naming the problem', () => {
  const env = { DISCORD_TOKEN: 'a', T1: 'b', T2: 'b' }
  const cases = [
    ['{not json', /JSON/],
    [{}, /"bots"/],
    [{ bots: [] }, /"bots"/],
    [{ bots: [{ ...MAIN, tokenEnv: 'MISSING' }] }, /MISSING/],
    [{ bots: [{ id: 'sub1', role: 'sub', tokenEnv: 'T1' }] }, /ちょうど1つ/],
    [{ bots: [MAIN, { ...MAIN }] }, /重複/],
    [{ bots: [{ ...MAIN, id: 'primary' }] }, /"main" にしてください/],
    [{ bots: [MAIN, { id: 'main2', role: 'main', tokenEnv: 'T1' }] }, /"main" にしてください/],
    [{ bots: [MAIN, { id: 'Sub:1', role: 'sub', tokenEnv: 'T1' }] }, /id/],
    [{ bots: [MAIN, { id: 'sub1', role: 'dj', tokenEnv: 'T1' }] }, /role/],
    [{ bots: [MAIN, { id: 'sub1', role: 'sub', tokenEnv: 'T1' }, { id: 'sub2', role: 'sub', tokenEnv: 'T2' }] }, /同じ/],
    [{ bots: [{ ...MAIN, enabled: false }] }, /無効にできません/],
  ]
  for (const [json, pattern] of cases) {
    assert.throws(() => load(json, env), (err) => err instanceof BotConfigError && pattern.test(err.message), JSON.stringify(json))
  }
})
