import { getGuildSettings } from '../shared/settings.js'
import { planAutoTrack, planRecommendations, formatAutoAddNotification } from './autoplay.js'
import { getLogger } from '../logging/appLogger.js'

const log = getLogger('queueExhaustion')

// This is a re-entrancy lock for a single in-flight queue-exhaustion round,
// not a "used up" marker: it's claimed at the start of handleQueueExhausted
// and always released once that round's planning/posting settles (success
// or failure), so the next queue-exhaustion event can claim it again. Autoplay
// and recommend mode both keep continuing for as long as the session (i.e.
// the bot's current VC connection) lives — only /leave or the VC emptying
// out ends it.
export function hasAutoplayContinuationBeenUsed(session) {
  return session?.autoplayContinuationUsed === true
}

export function claimAutoplayContinuation(session) {
  if (!session || session.autoplayContinuationUsed === true) return false
  session.autoplayContinuationUsed = true
  return true
}

export function releaseAutoplayContinuation(session) {
  if (session) session.autoplayContinuationUsed = false
}

// Builds a guild's queue-exhaustion continuation (autoplay/recommend-mode)
// handler. Pulled out of sessions.js so that file can stay a simple shared
// VC-session-state hub instead of hosting this policy inline — getSession is
// a thunk (rather than importing sessions.js's own `sessions` Map directly)
// so this module never depends on sessions.js, keeping the import graph
// one-directional. See sessions.js's getOrCreateSession for how guildId,
// guild, connection, queue, onDisconnect, webClient, recommendPendingStore,
// recommendRounds, and recommendHooks are wired in. recommendHooks carries
// the Discord-side prompt functions (cancelRecommendations /
// hasPendingForSession / postRecommendationPrompt), injected by the adapter
// that created the session — see discord/recommendHooks.js.
// sessionKey identifies the session (bot + guild) for playback and the
// recommend round; guildId stays for guild-level reads (settings, history).
// textGuild is the guild as seen by the bot that posts text (the main bot);
// it defaults to `guild`, the playing bot's own view.
export function createQueueExhaustionHandler({
  guildId,
  sessionKey = guildId,
  guild,
  textGuild = guild,
  connection,
  queue,
  playback,
  getSession,
  onDisconnect,
  webClient,
  recommendPendingStore,
  recommendRounds,
  recommendHooks,
}) {
  // Callers that don't inject hooks (tests, adapters without recommend
  // support) get no-ops: planning still runs, prompts just never post.
  const {
    cancelRecommendations = () => {},
    hasPendingForSession = () => false,
    postRecommendationPrompt = async () => 0,
  } = recommendHooks ?? {}

  const handleQueueExhausted = async (lastTrack) => {
    const session = getSession()
    if (!session) return false
    // null (not false) means "someone else is already running a round for
    // this guild" — distinct from a round that ran and genuinely found
    // nothing to do. Two DM prompts from the same round expire within
    // microtasks of each other in the common case (nobody answers), so both
    // per-message timeouts can call onTimeout at nearly the same time; the
    // caller must not treat "the other one already grabbed this" as failure
    // and disconnect out from under the round that's actually in progress.
    if (!claimAutoplayContinuation(session)) return null
    // planAutoTrack/planRecommendations do multi-second async work (history
    // fetch, yt-dlp). /stop can clear the queue in that window without
    // deleting the session, which would otherwise make queue.isEmpty look
    // "still idle" again and let this continuation undo the stop. planToken
    // is bumped on /stop so a stale continuation can tell it happened.
    const planToken = session.planToken
    const isStale = () => getSession() !== session || session.planToken !== planToken

    try {
      const voiceChannel = guild.channels.cache.get(connection.joinConfig.channelId)
      if (!voiceChannel) return false

      const autoTrack = await planAutoTrack({ guildId, guild, channel: voiceChannel, queue, lastTrack, webClient, recentVideoIds: session.recentPlayedVideoIds })
      if (isStale()) return false
      if (autoTrack) {
        // A manual /play may have already re-filled and started the queue
        // while we were waiting, so only auto-start playback if still idle.
        // awaitStart: false because GuildPlayer bounds this handler with a
        // 30s timeout, and mixer startup (download + loudnorm) can exceed
        // that. Returning handled as soon as the track is queued lets
        // playback continue outside the planning timeout.
        // expectedSession pins the enqueue to the session this round planned
        // against: a /leave + rejoin between the isStale() check above and
        // this call swaps the map entry, and without the pin a stale
        // continuation would add its track to the replacement session.
        await playback.enqueue(sessionKey, [autoTrack], { awaitStart: false, expectedSession: session })
        if (getGuildSettings(guildId).autoNotify === true) {
          const textChannelId = session.textChannelId
          const textChannel = textChannelId ? textGuild.channels.cache.get(textChannelId) : null
          if (textChannel) {
            // Notification delivery is optional and must not keep the bounded
            // queue-exhaustion continuation open after playback has started.
            void textChannel.send(formatAutoAddNotification(autoTrack)).catch((err) => {
              log.error({ event: 'playback.failed_to_post_autoplay_notification', err }, 'オートプレイ通知の投稿に失敗')
            })
          }
        }
        return true
      }

      const plans = await planRecommendations({ guildId, guild, channel: voiceChannel, queue, lastTrack, webClient, recentVideoIds: session.recentPlayedVideoIds })
      if (isStale()) return false
      if (plans && plans.length > 0) {
        const textChannel = session.textChannelId ? textGuild.channels.cache.get(session.textChannelId) : null
        const postedCount = textChannel
          ? await postRecommendationPrompt({
              channel: textChannel,
              sessionKey,
              guildId,
              guildName: guild.name,
              plans,
              recommendRounds,
              pendingStore: recommendPendingStore,
              onTimeout: async () => {
                // A manual /play may have started a track while this prompt sat
                // unanswered — only end the session if nothing is actually
                // playing/queued and this round is still the live one.
                if (!playback.queueIsEmpty(sessionKey) || isStale()) return
                // Nobody picked anything: keep the bot in the VC and show a
                // fresh round (current VC membership, current preferences)
                // instead of disconnecting. Only /leave or the VC emptying out
                // should end the session now — see handleQueueExhausted's own
                // lock release below, which is what makes this re-entry legal.
                const continued = await handleQueueExhausted(lastTrack)
                // continued === null means another overlapping timeout already
                // claimed the lock and is handling this round itself; only a
                // genuine `false` (a round that ran and found nothing to do)
                // should tear the session down here.
                if (continued === false) await onDisconnect()
              },
            })
          : 0
        if (isStale()) {
          // /stop (or similar) can land while the send was still in flight
          // above: the message already got posted with a live button before
          // we knew to cancel it. Undo that now rather than leaving a
          // pickable prompt that could revive playback post-stop.
          cancelRecommendations(sessionKey, recommendPendingStore, recommendRounds)
          return false
        }
        if (postedCount > 0) return true
      }

      // This round may have posted nothing new — e.g. planning found no
      // candidates this time, or posting a replacement failed — while an
      // earlier round's shared button (or someone's personal pick prompt
      // from it) is still live and answerable. Treat that as a handled
      // exhaustion instead of falling through to onDisconnect and cancelling
      // a prompt someone can still pick.
      if (hasPendingForSession(recommendPendingStore, sessionKey) || recommendRounds.has(sessionKey)) return true

      return false
    } finally {
      releaseAutoplayContinuation(session)
    }
  }

  return handleQueueExhausted
}
