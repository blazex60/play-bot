import { PermissionFlagsBits } from 'discord.js'
import { MAIN_BOT_ID, makeSessionKey, guildSessionEntries, sessionVoiceChannelId } from '../playback/sessionAccessors.js'

// The bot accounts this process is logged in as, in allocation order. The
// main bot answers commands and posts text; sub bots only join VCs and play.
// main.js builds the pool at startup and registers it with setBotPool();
// adapters read it through getBotPool(). With no pool registered (tests,
// the local CLI) allocation falls back to the single main bot.

const VOICE_PERMISSIONS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak]

export function createBotPool(bots) {
  const byId = new Map(bots.map((bot) => [bot.id, bot]))
  return {
    list: () => [...bots],
    get: (botId) => byId.get(botId) ?? null,
    label: (botId) => byId.get(botId)?.label ?? botId,
    get size() { return bots.length },
  }
}

let currentPool = null

export function setBotPool(pool) {
  currentPool = pool
}

export function getBotPool() {
  return currentPool
}

export function botLabel(botId) {
  return currentPool?.label(botId) ?? botId
}

// The session whose bot already sits in `channelId`, as { key, session }.
// Unlike resolveGuildSessionEntry this never falls back to another VC.
export function findSessionInChannel(sessions, guildId, channelId) {
  if (!channelId) return null
  return guildSessionEntries(sessions, guildId).find(({ session }) => sessionVoiceChannelId(session) === channelId) ?? null
}

function canUseVoiceChannel(guild, channelId) {
  const channel = guild.channels?.cache?.get(channelId)
  if (!channel) return false
  const me = guild.members?.me
  if (!me) return false
  const perms = channel.permissionsFor?.(me)
  if (!perms || !VOICE_PERMISSIONS.every((flag) => perms.has(flag))) return false
  // A full VC rejects the join even with Connect (unless Move Members).
  return channel.joinable !== false
}

/**
 * Picks the bot that should join `channelId` for a new session: the first
 * bot in pool order that is logged in, is a member of the guild, has no
 * session in it yet, and may view, connect to and speak in the channel.
 * @returns {{ botId: string, guild: object } | null} guild is that bot's own
 *   view of the guild (its voiceAdapterCreator routes the voice traffic);
 *   null when every bot is busy or unusable here.
 */
export function pickFreeBot({ sessions, guildId, channelId, fallbackGuild = null, pool = currentPool }) {
  const busy = (botId) => sessions.has(makeSessionKey(botId, guildId)) || isBotJoining(botId, guildId)
  if (!pool) {
    // Single-bot mode: the main bot, on the caller's own guild object.
    return busy(MAIN_BOT_ID) ? null : { botId: MAIN_BOT_ID, guild: fallbackGuild }
  }
  for (const bot of pool.list()) {
    if (busy(bot.id)) continue
    const client = bot.client
    if (!client?.isReady?.()) continue
    const guild = client.guilds.cache.get(guildId)
    if (!guild) continue
    if (!canUseVoiceChannel(guild, channelId)) continue
    return { botId: bot.id, guild }
  }
  return null
}

// A session only appears in `sessions` once its voice handshake finishes
// (up to 30 s), so joins in flight are tracked here: a bot being joined is
// reserved, and a second caller for the same VC waits on the same join
// instead of starting another. Keyed by guildId:channelId.
const pendingJoins = new Map()

function isBotJoining(botId, guildId) {
  for (const entry of pendingJoins.values()) {
    if (entry.guildId === guildId && entry.botId === botId) return true
  }
  return false
}

export function hasPendingJoin(guildId, channelId) {
  return pendingJoins.has(`${guildId}:${channelId}`)
}

/**
 * Starts a new session in `channelId` with a free bot, reserving that bot
 * until `join` settles. A join already in flight for the same VC is shared.
 * @param {(picked: { botId: string, guild: object }) => Promise<object>} join
 * @returns {Promise<object | null>} the session, or null when no bot is free
 */
export async function joinFreeBot({ sessions, guildId, channelId, fallbackGuild = null, pool = currentPool, join }) {
  const channelKey = `${guildId}:${channelId}`
  const inflight = pendingJoins.get(channelKey)
  if (inflight) return inflight.promise
  const picked = pickFreeBot({ sessions, guildId, channelId, fallbackGuild, pool })
  if (!picked) return null
  const entry = { guildId, botId: picked.botId, promise: null }
  pendingJoins.set(channelKey, entry)
  entry.promise = Promise.resolve().then(() => join(picked))
  try {
    return await entry.promise
  } finally {
    if (pendingJoins.get(channelKey) === entry) pendingJoins.delete(channelKey)
  }
}

export const NO_FREE_BOT_MESSAGE = '❌ 空いているBotがありません。どれかのBotが退出してから、もう一度お試しください'
