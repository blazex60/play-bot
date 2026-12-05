// Read-only accessors for the VC session objects owned by sessions.js.
// Adapter layers (discord/, local/) receive the session object as an opaque
// handle and read fields through these helpers instead of reaching into
// session.connection / session.planToken directly, so the session's
// internal shape stays encapsulated in the playback domain.
//
// These live in their own leaf module rather than in sessions.js itself:
// sessions.js imports discord/ modules (recommendFlow -> permissions) that
// need these helpers, and the circular-import rule bars them from
// importing sessions.js back.

export function sessionVoiceChannelId(session) {
  return session?.connection?.joinConfig?.channelId ?? null
}

export function sessionVoiceGuildId(session) {
  return session?.connection?.joinConfig?.guildId ?? null
}

export function sessionConnectionStatus(session) {
  return session?.connection?.state?.status ?? null
}

export function sessionPlanToken(session) {
  return session?.planToken ?? null
}

// A (session, planToken) pair captured before an await goes stale when the
// session was replaced (disconnect + rejoin created a new object) or its
// plan generation was bumped (/stop, autoplayMode flip — see
// bumpPlanToken in sessions.js). Async adapter flows re-check this after
// each await so a stale pick can't act on top of a newer session state.
export function isSessionStale(sessionsMap, sessionKey, session, planToken) {
  return sessionsMap.get(sessionKey) !== session || sessionPlanToken(session) !== planToken
}

// --- Multi-bot session keys ---------------------------------------------
// One process can log in as several bot accounts, and each account can hold
// its own VC session in the same guild, so the sessions Map is keyed by
// `${botId}:${guildId}` rather than by guildId alone. Guild-level state
// (settings, permissions, play history) stays keyed by guildId.

export const MAIN_BOT_ID = 'main'

export function makeSessionKey(botId, guildId) {
  return `${botId}:${guildId}`
}

function sessionGuildId(key, session) {
  // Real sessions carry guildId; the joinConfig and the legacy guildId-only
  // map key are fallbacks for lightweight test doubles.
  return session?.guildId ?? sessionVoiceGuildId(session) ?? (String(key).includes(':') ? String(key).split(':').pop() : key)
}

// Every live session in the guild, as { key, session } pairs in insertion
// order (the order the bots joined).
export function guildSessionEntries(sessionsMap, guildId) {
  const out = []
  for (const [key, session] of sessionsMap) {
    if (session && sessionGuildId(key, session) === guildId) out.push({ key, session })
  }
  return out
}

// The session a member of `guildId` is talking to: the one whose bot sits in
// `voiceChannelId`, else the guild's first session (so the caller's usual
// same-VC check can still reject with its own message), else null.
export function resolveGuildSessionEntry(sessionsMap, guildId, voiceChannelId) {
  const entries = guildSessionEntries(sessionsMap, guildId)
  if (voiceChannelId) {
    const match = entries.find(({ session }) => sessionVoiceChannelId(session) === voiceChannelId)
    if (match) return match
  }
  return entries[0] ?? null
}
