import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PermissionFlagsBits } from 'discord.js'
import { createBotPool, pickFreeBot, findSessionInChannel, joinFreeBot, hasPendingJoin } from './botPool.js'

const ALL_VOICE = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak]

function makeGuild({ id = 'g1', channelId = 'vc-1', perms = ALL_VOICE, joinable = true, hasChannel = true } = {}) {
  const channel = { id: channelId, joinable, permissionsFor: () => ({ has: (flag) => perms.includes(flag) }) }
  return { id, members: { me: { id: 'me' } }, channels: { cache: new Map(hasChannel ? [[channelId, channel]] : []) } }
}

function makeBot(id, { ready = true, guild = makeGuild() } = {}) {
  return { id, role: id === 'main' ? 'main' : 'sub', label: id, client: { isReady: () => ready, guilds: { cache: new Map(guild ? [[guild.id, guild]] : []) } } }
}

function session(botId, channelId, guildId = 'g1') {
  return [`${botId}:${guildId}`, { key: `${botId}:${guildId}`, botId, guildId, connection: { joinConfig: { channelId, guildId } } }]
}

test('pickFreeBot picks the first bot in pool order that has no session in the guild', () => {
  const pool = createBotPool([makeBot('main'), makeBot('sub1'), makeBot('sub2')])
  assert.equal(pickFreeBot({ sessions: new Map(), guildId: 'g1', channelId: 'vc-1', pool }).botId, 'main')
  assert.equal(pickFreeBot({ sessions: new Map([session('main', 'vc-9')]), guildId: 'g1', channelId: 'vc-1', pool }).botId, 'sub1')
  assert.equal(pickFreeBot({ sessions: new Map([session('main', 'vc-8'), session('sub1', 'vc-9')]), guildId: 'g1', channelId: 'vc-1', pool }).botId, 'sub2')
})

test('pickFreeBot returns that bot own guild object, for its voice adapter', () => {
  const subGuild = makeGuild()
  const pool = createBotPool([makeBot('main'), makeBot('sub1', { guild: subGuild })])
  const picked = pickFreeBot({ sessions: new Map([session('main', 'vc-9')]), guildId: 'g1', channelId: 'vc-1', pool })
  assert.equal(picked.guild, subGuild)
})

test('pickFreeBot returns null when every bot is busy in the guild', () => {
  const pool = createBotPool([makeBot('main'), makeBot('sub1')])
  assert.equal(pickFreeBot({ sessions: new Map([session('main', 'vc-8'), session('sub1', 'vc-9')]), guildId: 'g1', channelId: 'vc-1', pool }), null)
})

test('a bot busy in another guild is still free here', () => {
  const pool = createBotPool([makeBot('main')])
  assert.equal(pickFreeBot({ sessions: new Map([session('main', 'vc-x', 'g2')]), guildId: 'g1', channelId: 'vc-1', pool }).botId, 'main')
})

test('pickFreeBot skips bots that are not logged in, not in the guild, or may not use the channel', () => {
  const sessions = new Map()
  const cases = [
    makeBot('sub1', { ready: false }),
    makeBot('sub1', { guild: null }),
    makeBot('sub1', { guild: makeGuild({ hasChannel: false }) }),
    makeBot('sub1', { guild: makeGuild({ perms: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] }) }),
    makeBot('sub1', { guild: makeGuild({ joinable: false }) }),
  ]
  for (const bot of cases) {
    const pool = createBotPool([bot, makeBot('sub2')])
    assert.equal(pickFreeBot({ sessions, guildId: 'g1', channelId: 'vc-1', pool }).botId, 'sub2')
  }
})

test('without a pool, only the main bot is available', () => {
  const guild = { id: 'g1' }
  assert.deepEqual(pickFreeBot({ sessions: new Map(), guildId: 'g1', channelId: 'vc-1', fallbackGuild: guild, pool: null }), { botId: 'main', guild })
  assert.equal(pickFreeBot({ sessions: new Map([session('main', 'vc-9')]), guildId: 'g1', channelId: 'vc-1', pool: null }), null)
})

test('findSessionInChannel matches only the bot in that exact VC', () => {
  const sessions = new Map([session('main', 'vc-1'), session('sub1', 'vc-2')])
  assert.equal(findSessionInChannel(sessions, 'g1', 'vc-2').key, 'sub1:g1')
  assert.equal(findSessionInChannel(sessions, 'g1', 'vc-3'), null)
  assert.equal(findSessionInChannel(sessions, 'g1', null), null)
})

function makeMultiChannelGuild(channelIds) {
  const channels = channelIds.map((id) => [id, { id, joinable: true, permissionsFor: () => ({ has: (flag) => ALL_VOICE.includes(flag) }) }])
  return { id: 'g1', members: { me: { id: 'me' } }, channels: { cache: new Map(channels) } }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('joinFreeBot reserves a bot while its join is in flight, so concurrent joins to other VCs pick different bots', async () => {
  const guild = makeMultiChannelGuild(['vc-1', 'vc-2', 'vc-3'])
  const pool = createBotPool([makeBot('main', { guild }), makeBot('sub1', { guild }), makeBot('sub2', { guild })])
  const sessions = new Map([session('main', 'vc-1')])
  const gates = { sub1: deferred(), sub2: deferred() }
  const joined = []
  const join = ({ botId }) => { joined.push(botId); return gates[botId].promise.then(() => ({ botId })) }

  const b = joinFreeBot({ sessions, guildId: 'g1', channelId: 'vc-2', pool, join })
  const c = joinFreeBot({ sessions, guildId: 'g1', channelId: 'vc-3', pool, join })
  await Promise.resolve()
  gates.sub1.resolve(); gates.sub2.resolve()
  assert.deepEqual([(await b).botId, (await c).botId], ['sub1', 'sub2'])
  assert.deepEqual(joined, ['sub1', 'sub2'])
  assert.equal(hasPendingJoin('g1', 'vc-2'), false, 'the reservation is released once the join settles')
})

test('joinFreeBot shares an in-flight join for the same VC instead of starting a second one', async () => {
  const guild = makeMultiChannelGuild(['vc-1'])
  const pool = createBotPool([makeBot('main', { guild }), makeBot('sub1', { guild })])
  const gate = deferred()
  let calls = 0
  const join = ({ botId }) => { calls += 1; return gate.promise.then(() => ({ botId })) }

  const first = joinFreeBot({ sessions: new Map(), guildId: 'g1', channelId: 'vc-1', pool, join })
  assert.equal(hasPendingJoin('g1', 'vc-1'), true)
  const second = joinFreeBot({ sessions: new Map(), guildId: 'g1', channelId: 'vc-1', pool, join })
  gate.resolve()
  assert.equal(await first, await second)
  assert.equal(calls, 1)
})

test('joinFreeBot releases the reservation when the join fails', async () => {
  const guild = makeMultiChannelGuild(['vc-1'])
  const pool = createBotPool([makeBot('main', { guild })])
  await assert.rejects(joinFreeBot({ sessions: new Map(), guildId: 'g1', channelId: 'vc-1', pool, join: async () => { throw new Error('timeout') } }), /timeout/)
  assert.equal(hasPendingJoin('g1', 'vc-1'), false)
  assert.equal(pickFreeBot({ sessions: new Map(), guildId: 'g1', channelId: 'vc-1', pool }).botId, 'main')
})

test('joinFreeBot answers null without calling join when no bot is free', async () => {
  const pool = createBotPool([makeBot('main')])
  let called = false
  const result = await joinFreeBot({ sessions: new Map([session('main', 'vc-9')]), guildId: 'g1', channelId: 'vc-1', pool, join: async () => { called = true } })
  assert.equal(result, null)
  assert.equal(called, false)
})
