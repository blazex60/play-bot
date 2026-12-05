import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  sessionVoiceChannelId,
  sessionVoiceGuildId,
  sessionConnectionStatus,
  sessionPlanToken,
  isSessionStale,
} from './sessionAccessors.js'

function makeSession({ channelId = 'vc-1', guildId = 'g1', status = 'ready', planToken = 0 } = {}) {
  return {
    connection: { joinConfig: { channelId, guildId }, state: { status } },
    planToken,
  }
}

test('sessionVoiceChannelId returns the joinConfig channelId', () => {
  assert.equal(sessionVoiceChannelId(makeSession({ channelId: 'vc-9' })), 'vc-9')
  assert.equal(sessionVoiceChannelId(null), null)
  assert.equal(sessionVoiceChannelId({ connection: {} }), null)
  // Local CLI sessions (LocalVoiceConnection) have no joinConfig.
  assert.equal(sessionVoiceChannelId({ connection: { state: { status: 'ready' } } }), null)
})

test('sessionVoiceGuildId returns the joinConfig guildId', () => {
  assert.equal(sessionVoiceGuildId(makeSession({ guildId: 'g7' })), 'g7')
  assert.equal(sessionVoiceGuildId(null), null)
})

test('sessionConnectionStatus returns the connection state status', () => {
  assert.equal(sessionConnectionStatus(makeSession({ status: 'destroyed' })), 'destroyed')
  assert.equal(sessionConnectionStatus({ connection: { state: { status: 'ready' } } }), 'ready')
  assert.equal(sessionConnectionStatus(null), null)
})

test('sessionPlanToken returns the plan generation token', () => {
  assert.equal(sessionPlanToken(makeSession({ planToken: 3 })), 3)
  assert.equal(sessionPlanToken(null), null)
})

test('isSessionStale is false while the session entry and token are unchanged', () => {
  const session = makeSession({ planToken: 2 })
  const sessions = new Map([['g1', session]])
  assert.equal(isSessionStale(sessions, 'g1', session, 2), false)
})

test('isSessionStale is true once the session is replaced or the token bumps', () => {
  const session = makeSession({ planToken: 0 })
  const sessions = new Map([['g1', session]])

  // /stop bumps the plan token on the same session object.
  session.planToken += 1
  assert.equal(isSessionStale(sessions, 'g1', session, 0), true)

  // A disconnect + rejoin swaps the map entry for a new object.
  const fresh = makeSession({ planToken: 0 })
  sessions.set('g1', fresh)
  assert.equal(isSessionStale(sessions, 'g1', session, 0), true)
  assert.equal(isSessionStale(sessions, 'g1', fresh, 0), false)

  // The session was removed entirely (/leave).
  sessions.delete('g1')
  assert.equal(isSessionStale(sessions, 'g1', fresh, 0), true)
})

// --- Multi-bot session keys ---------------------------------------------

import { MAIN_BOT_ID, makeSessionKey, guildSessionEntries, resolveGuildSessionEntry } from './sessionAccessors.js'

function makeBotSession(botId, guildId, channelId) {
  return { key: makeSessionKey(botId, guildId), botId, guildId, connection: { joinConfig: { channelId, guildId }, state: { status: 'ready' } }, planToken: 0 }
}

test('makeSessionKey joins the bot id and the guild id', () => {
  assert.equal(makeSessionKey(MAIN_BOT_ID, 'g1'), 'main:g1')
  assert.equal(makeSessionKey('sub1', 'g1'), 'sub1:g1')
})

test('guildSessionEntries lists only the sessions of the given guild, in join order', () => {
  const sessions = new Map()
  for (const s of [makeBotSession('main', 'g1', 'vc-a'), makeBotSession('main', 'g2', 'vc-x'), makeBotSession('sub1', 'g1', 'vc-b')]) sessions.set(s.key, s)
  assert.deepEqual(guildSessionEntries(sessions, 'g1').map((e) => e.key), ['main:g1', 'sub1:g1'])
  assert.deepEqual(guildSessionEntries(sessions, 'g3'), [])
})

test('resolveGuildSessionEntry picks the bot in the caller VC, else the guild first session', () => {
  const sessions = new Map()
  for (const s of [makeBotSession('main', 'g1', 'vc-a'), makeBotSession('sub1', 'g1', 'vc-b')]) sessions.set(s.key, s)
  assert.equal(resolveGuildSessionEntry(sessions, 'g1', 'vc-b').key, 'sub1:g1')
  assert.equal(resolveGuildSessionEntry(sessions, 'g1', 'vc-a').key, 'main:g1')
  assert.equal(resolveGuildSessionEntry(sessions, 'g1', 'vc-elsewhere').key, 'main:g1')
  assert.equal(resolveGuildSessionEntry(sessions, 'g1', null).key, 'main:g1')
  assert.equal(resolveGuildSessionEntry(sessions, 'g2', 'vc-a'), null)
})
