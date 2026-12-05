import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PermissionFlagsBits } from 'discord.js'
import { createBotPool, pickFreeBot, findSessionInChannel } from './botPool.js'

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
