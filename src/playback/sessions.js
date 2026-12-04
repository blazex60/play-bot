import { joinVoiceChannel, VoiceConnectionStatus, entersState } from '@discordjs/voice'
import { GuildQueue } from './queue.js'
import { GuildPlayer } from './player.js'
import { getLogger } from '../logging/appLogger.js'

const log = getLogger('sessions')
import { PendingChoiceStore } from '../shared/pendingChoiceStore.js'
import { createWebClient } from '../shared/webClient.js'
import {
  createQueueExhaustionHandler,
  claimAutoplayContinuation,
  releaseAutoplayContinuation,
  hasAutoplayContinuationBeenUsed,
} from './queueExhaustion.js'
import { PlaybackService } from './playbackService.js'
import { cancelIdleLeave, postponeIdleLeave, resolveIdleLeaveDelayMs, scheduleIdleLeave } from './idleLeave.js'
import { MAIN_BOT_ID, makeSessionKey, guildSessionEntries } from './sessionAccessors.js'

// Map<sessionKey, { key, botId, guildId, connection, player, queue, textChannelId, planToken, autoplayContinuationUsed, recentPlayedVideoIds, recommendHooks, idleLeave }>
export const sessions = new Map()

// Builds the in-process playback facade bound to a given sessions Map.
// Commands/handlers receive a sessions Map as an argument (tests inject
// fakes), so they bind their service to that map rather than the global
// singleton below. onStopStart/onStop are what make playback.stop() the
// application-level "stop": in-flight autoplay planning is invalidated
// and pending recommendation prompts are cancelled so nothing can
// resurrect playback on top of the stop.
export function playbackFor(sessionsMap) {
  // Session-bound invalidation (deliberately NOT the map-bound
  // bumpPlanToken/cancelPendingRecommendations helpers): the point is
  // killing THIS session's in-flight plans and prompts, so the effect
  // must land on the session object captured by PlaybackService.stop —
  // immune to a leave+rejoin swapping the map entry mid-stop.
  const invalidateSession = (sessionKey, session) => {
    session.planToken += 1
    session.recommendHooks?.cancelRecommendations(sessionKey, recommendPendingStore, recommendRounds)
  }
  return new PlaybackService({
    getSession: (sessionKey) => sessionsMap.get(sessionKey),
    onStopStart: invalidateSession,
    onStop: invalidateSession,
  })
}

// Shared facade for callers that operate on the global sessions Map.
export const playback = playbackFor(sessions)

// Canonical session teardown (used by /leave and the VC-emptied auto
// disconnect): drop the registry entry first so GuildPlayer's deferred
// onDisconnect can't double-destroy, then stop playback and destroy the
// connection. Stop failures are swallowed — teardown must always finish.
export async function destroySession(sessionsMap, sessionKey) {
  const session = sessionsMap.get(sessionKey)
  if (!session) return
  sessionsMap.delete(sessionKey)
  cancelIdleLeave(session)
  log.info({ event: 'voice.session_destroyed', guildId: session.guildId, botId: session.botId, sessionKey }, 'ボイスセッション破棄')
  // Uses the session's own injected hooks rather than
  // cancelPendingRecommendations(sessionsMap, sessionKey): the map entry is
  // already gone by this point, so a map lookup could not find it anyway.
  session.recommendHooks?.cancelRecommendations(sessionKey, recommendPendingStore, recommendRounds)
  await session.player.stop().catch(() => {})
  session.connection.destroy()
}

// How many recently-played videoIds a live VC session remembers, so autoplay
// can avoid re-picking them. Resets to empty whenever a new session object is
// created (VC rejoin) rather than persisting across sessions — see
// getOrCreateSession below.
export const MAX_SESSION_HISTORY = 100

// Exported (rather than inlined in getOrCreateSession's onTrackStart closure)
// so it's unit-testable without going through the real joinVoiceChannel flow.
export function recordPlayedVideoId(session, videoId) {
  if (!session || !videoId) return
  session.recentPlayedVideoIds.push(videoId)
  if (session.recentPlayedVideoIds.length > MAX_SESSION_HISTORY) {
    session.recentPlayedVideoIds.shift()
  }
}

export const pendingStore = new PendingChoiceStore()
export const recommendPendingStore = new PendingChoiceStore()
// Map<sessionKey, { sessionKey, guildId, candidatesByUserId, message, timeoutHandle, expired }>
// One shared "おすすめを表示" round per session (bot + guild) — see recommendFlow.js.
export const recommendRounds = new Map()

export const webClient = createWebClient()

// Recommendation prompts are a Discord-adapter concern (recommendFlow.js),
// which playback can't import without creating a playback→discord edge, so
// the functions the teardown/exhaustion paths need are injected per session
// through getOrCreateSession's config (see discord/recommendHooks.js).
// Sessions created without them (tests, adapters with no recommend support)
// get no-ops: the exhaustion handler still plans, prompts just never post.
const NOOP_RECOMMEND_HOOKS = {
  cancelRecommendations: () => {},
  hasPendingForSession: () => false,
  postRecommendationPrompt: async () => 0,
}

// /stop clears playback without destroying the session/connection, and
// /leave deletes the session directly — neither goes through onDisconnect,
// so both must explicitly drop any still-open recommendation prompts for
// the guild (otherwise a stale button click can still enqueue and start a
// track after the user thought they stopped/left).
export function cancelPendingRecommendations(sessionsMap, sessionKey) {
  sessionsMap.get(sessionKey)?.recommendHooks?.cancelRecommendations(sessionKey, recommendPendingStore, recommendRounds)
}

// Invalidates any queue-exhaustion planning currently in flight for a guild.
// Call this whenever something changes state that in-flight planning already
// read before its first await — stopping playback, or flipping autoplayMode/
// personalize — so a stale continuation can't act on outdated assumptions.
export function bumpPlanToken(sessionsMap, sessionKey) {
  const session = sessionsMap.get(sessionKey)
  if (session) session.planToken += 1
}

// Guild-level settings (autoplayMode, personalize) are shared by every bot's
// session in the guild, so flipping one invalidates all of their plans.
export function bumpGuildPlanTokens(sessionsMap, guildId) {
  for (const { session } of guildSessionEntries(sessionsMap, guildId)) session.planToken += 1
}

// Re-exported for backward compatibility (sessions.test.js and any future
// caller import these from here) — the actual lock implementation now lives
// in queueExhaustion.js, next to the handler it guards.
export { claimAutoplayContinuation, releaseAutoplayContinuation, hasAutoplayContinuationBeenUsed }

// Read-only session field accessors for adapter layers. The implementations
// live in sessionAccessors.js (a leaf module) because adapters like
// recommendFlow/permissions can't import sessions.js without a circular
// import — sessions.js already imports them. Re-exported here so they remain
// part of this module's public surface.
export {
  sessionVoiceChannelId,
  sessionVoiceGuildId,
  sessionConnectionStatus,
  sessionPlanToken,
  isSessionStale,
  MAIN_BOT_ID,
  makeSessionKey,
  guildSessionEntries,
  resolveGuildSessionEntry,
} from './sessionAccessors.js'

const IDLE_LEAVE_COMMAND_GRACE_MS = 60_000

// botId names which logged-in bot account joins (MAIN_BOT_ID unless the
// caller picked another); `guild` must come from that same bot's client,
// since its voiceAdapterCreator is what routes the voice gateway traffic.
// textGuild is the main bot's view of the guild, used for every text post
// (idle-leave notice, autoplay notice, recommend prompts) so only the main
// bot needs send permissions; it defaults to `guild` for the main bot.
export async function getOrCreateSession({ botId = MAIN_BOT_ID, guildId, guild, textGuild = guild, channel, textChannelId = null, recommendHooks }) {
  const key = makeSessionKey(botId, guildId)
  const existing = sessions.get(key)
  if (existing && existing.connection.state.status !== VoiceConnectionStatus.Destroyed) {
    if (textChannelId) existing.textChannelId = textChannelId
    // Give the reusing command room to enqueue before a pending idle leave
    // fires; the leave still happens if it ends up adding nothing.
    postponeIdleLeave(existing, IDLE_LEAVE_COMMAND_GRACE_MS)
    return existing
  }

  const joinStartedAt = Date.now()
  log.info({ event: 'voice.join_started', guildId, botId, channelId: channel.id }, 'ボイスチャンネルに参加中')
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: true,
    // @discordjs/voice keeps one connection per (group, guildId); a group per
    // bot lets several bot accounts in this process sit in the same guild.
    group: botId,
  })
  // @discordjs/voice forwards networking errors (e.g. a voice WebSocket
  // handshake answered with Cloudflare 521 during a reconnect) via
  // connection.emit('error'). With no listener, EventEmitter throws, the
  // process-level uncaughtException handler exits, and every guild's playback
  // dies. Registered before entersState so a failure mid-join is covered
  // too. Log it and let the library's own reconnect state machine recover.
  connection.on('error', (err) => {
    log.warn({ event: 'voice.connection_error', guildId, err }, 'ボイス接続エラー')
  })

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 30_000)
  } catch (err) {
    log.error({ event: 'voice.join_failed', guildId, channelId: channel.id, durationMs: Date.now() - joinStartedAt, err }, 'ボイス参加に失敗')
    connection.destroy()
    throw new Error('VC への接続がタイムアウトしました')
  }
  log.info({ event: 'voice.joined', guildId, channelId: channel.id, durationMs: Date.now() - joinStartedAt }, 'ボイス接続準備完了')
  connection.on('stateChange', (oldState, newState) => {
    if (oldState.status !== newState.status) {
      log.info({ event: 'voice.state_change', guildId, from: oldState.status, to: newState.status }, 'ボイス接続の状態変化')
    }
  })

  const queue = new GuildQueue()

  // Adapter-supplied recommendation functions (see NOOP_RECOMMEND_HOOKS).
  // Stored on the session so onDisconnect/destroySession/playbackFor's
  // onStop can reach them through the sessions Map, and passed into the
  // queue-exhaustion handler config below.
  const hooks = { ...NOOP_RECOMMEND_HOOKS, ...recommendHooks }

  // Assigned once at the bottom of this function; onDisconnect closes over
  // this binding (not a snapshot) so it can tell whether it's still the
  // current session for the guild by the time it actually runs.
  let session

  const leaveNow = () => {
    const s = sessions.get(key)
    // handleQueueExhausted's async planning can still be in flight when
    // /leave deletes this session and a fresh /play immediately creates a
    // new one for the same guild. Without this identity check, this stale
    // closure would delete and destroy that brand new, unrelated session.
    if (s && s === session) {
      log.info({ event: 'voice.disconnected', guildId, botId }, 'ボイス切断、セッションを破棄')
      sessions.delete(key)
      cancelIdleLeave(s)
      hooks.cancelRecommendations(key, recommendPendingStore, recommendRounds)
      if (s.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        s.connection.destroy()
      }
    }
  }

  // Called by GuildPlayer / the exhaustion handler when nothing is left to
  // play. Issue #61: rather than leaving on the spot, announce it and leave
  // only if the session is still idle after IDLE_LEAVE_DELAY_MS (default 3
  // min; 0 = leave immediately as before). A track starting in the meantime
  // cancels it (onTrackStart below); /leave and the VC emptying out still
  // end the session at once via destroySession.
  const onDisconnect = async () => {
    const s = sessions.get(key)
    if (!s || s !== session) return
    const delayMs = resolveIdleLeaveDelayMs()
    const result = await scheduleIdleLeave(s, {
      delayMs,
      isStillIdle: () => sessions.get(key) === s && playback.queueIsEmpty(key),
      leave: async () => {
        log.info({ event: 'voice.idle_leave', guildId, delayMs }, 'キューが空のまま待機時間が過ぎたため退出')
        leaveNow()
      },
      notify: async (text) => {
        const textChannel = s.textChannelId ? textGuild.channels.cache.get(s.textChannelId) : null
        if (textChannel) await textChannel.send(text)
      },
      onNotifyError: (err) => log.warn({ event: 'voice.idle_leave_notify_failed', guildId, err }, '退出予告の投稿に失敗'),
    })
    if (result === 'scheduled') {
      log.info({ event: 'voice.idle_leave_scheduled', guildId, delayMs }, 'キュー枯渇のため退出を予約')
    }
  }

  const handleQueueExhausted = createQueueExhaustionHandler({
    guildId,
    sessionKey: key,
    guild,
    textGuild,
    connection,
    queue,
    playback,
    getSession: () => sessions.get(key),
    onDisconnect,
    webClient,
    recommendPendingStore,
    recommendRounds,
    recommendHooks: hooks,
  })

  // Like onDisconnect above, this closes over the `session` binding (not a
  // snapshot) so it can read session.recentPlayedVideoIds once playback
  // actually starts, even though GuildPlayer is constructed before `session`
  // is assigned below.
  const onTrackStart = (videoId) => {
    log.info({ event: 'playback.track.started', guildId, trackId: videoId }, '曲開始')
    if (cancelIdleLeave(session)) {
      log.info({ event: 'voice.idle_leave_cancelled', guildId }, '再生再開のため退出予約を取り消し')
    }
    return recordPlayedVideoId(session, videoId)
  }

  const player = new GuildPlayer({
    guildId,
    connection,
    queue,
    onDisconnect,
    handleQueueExhausted,
    recordPlayFn: webClient.recordPlay,
    onTrackStart,
    getTrackAnalysisFn: (videoId) => webClient.getTrackAnalysis(videoId),
    putTrackAnalysisFn: (videoId, analysis) => webClient.putTrackAnalysis(videoId, analysis),
  })
  // A voice channel's own built-in chat can receive messages too, so a
  // session created without an interaction text channel (e.g. an import
  // that starts playback with no /play command in the picture) still gets
  // somewhere to post recommend-mode choices instead of recommend mode
  // silently falling through to a disconnect at the next queue exhaustion.
  session = { key, botId, guildId, connection, player, queue, textChannelId: textChannelId ?? channel.id, planToken: 0, autoplayContinuationUsed: false, recentPlayedVideoIds: [], recommendHooks: hooks, idleLeave: null }
  sessions.set(key, session)
  return session
}
