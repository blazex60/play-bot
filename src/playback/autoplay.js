import { getGuildSettings } from '../shared/settings.js'
import { resolveRelated } from '../media/search.js'
import { createTrack } from './queue.js'
import { fmtDuration } from '../shared/format.js'
import { getLogger } from '../logging/appLogger.js'
import { isBeatmixTempoCompatible } from '../audio/beatmixTransition.js'
import { collectArtistKeys, songKeys } from './songKey.js'

const log = getLogger('autoplay')

export const HALF_LIFE_DAYS = 14
export const STABLE_MIN_WEIGHT = 3.0
export const TOP_K = 3
const SECONDS_PER_DAY = 86400
// Extra recently-played seeds planAutoTrack tries when the primary seed(s)
// yield no usable candidate. Each costs one yt-dlp call, so keep it small.
export const AUTOPLAY_FALLBACK_SEEDS = 2
// GuildPlayer gives the whole queue-exhaustion round 30s. planAutoTrack keeps
// its seed loop inside this smaller budget (leaving room for history fetch and
// enqueue), and caps each yt-dlp call so one slow lookup can't eat it all.
export const AUTOPLAY_PLAN_BUDGET_MS = 20_000
export const AUTOPLAY_RELATED_TIMEOUT_MS = 7_000
// Tempo preference: among the top few candidates (already ranked by the
// related list and channel affinity), take the first whose analyzed tempo is
// within beatmix's 6% of the outgoing track (same octave: the planner
// rejects half/double matches), so the transition can beat-sync.
// Only already-analyzed candidates can win; unknown tempos never displace
// the top pick, and nothing outside the top few is considered.
export const TEMPO_PREFERENCE_TOP_N = 5
export const TEMPO_LOOKUP_TIMEOUT_MS = 1_500
// The newest HARD_RECENT_BLOCK plays (and other uploads of the same songs)
// stay excluded even when autoplay has to relax the recent-play exclusion.
// Before this, the relaxed pass allowed everything back and kept taking the
// same top-ranked candidate, so two or three songs alternated (issue #62).
export const HARD_RECENT_BLOCK = 20
// A channel that already supplied this many consecutive plays is pushed to
// the back of the ranking for the next pick.
export const MAX_CHANNEL_RUN = 2
// Extra seeds taken from the VC members' own most-played videos (round
// robin across members), tried after the fallback seeds and before the
// recent-play exclusion is relaxed.
export const PERSONAL_SEEDS = 3
// A related list is reused within a session for this long, so seeds whose
// list is already used up cost no yt-dlp call (and no budget) the next round.
export const RELATED_CACHE_TTL_MS = 30 * 60 * 1000
export const RELATED_CACHE_MAX = 50
const AUTOPLAY_MIN_LOOKUP_MS = 1_000

// Recency-decayed per-user preference vectors, keyed by videoId and by
// channel/uploader. Older plays fade toward zero instead of counting the
// same as a play from five minutes ago.
export function buildDecayedVector(historyRows, { now = Date.now() / 1000, halfLifeDays = HALF_LIFE_DAYS } = {}) {
  const videoWeights = new Map()
  const channelWeights = new Map()
  for (const row of historyRows ?? []) {
    const ageDays = Math.max(0, (now - row.playedAt) / SECONDS_PER_DAY)
    const weight = 0.5 ** (ageDays / halfLifeDays)
    if (row.videoId) videoWeights.set(row.videoId, (videoWeights.get(row.videoId) ?? 0) + weight)
    if (row.channel) channelWeights.set(row.channel, (channelWeights.get(row.channel) ?? 0) + weight)
  }
  return { videoWeights, channelWeights }
}

export function totalWeight(vector) {
  let sum = 0
  for (const weight of vector.values()) sum += weight
  return sum
}

export function topEntries(vector, k) {
  return [...vector.entries()].sort((a, b) => b[1] - a[1]).slice(0, k)
}

/**
 * Averages per-user preference vectors so every member counts as one vote:
 * each user's weights are scaled to sum to 1 before they are combined.
 * A plain sum (the old behaviour) let one heavy listener's history decide
 * nearly the whole ranking. Users with no weight are left out.
 */
export function averageNormalizedWeights(vectors) {
  const combined = new Map()
  const voters = vectors.filter((vector) => vector && totalWeight(vector) > 0)
  for (const vector of voters) {
    const total = totalWeight(vector)
    for (const [key, weight] of vector) {
      combined.set(key, (combined.get(key) ?? 0) + weight / total / voters.length)
    }
  }
  return combined
}

function getHumanIds(channel) {
  if (!channel?.members) return []
  return [...channel.members.values()].filter((member) => !member.user.bot).map((member) => member.id)
}

async function chooseAutoTrack(candidates, { guildId, lastTrack, attempts, groupChannelWeights, runChannel, webClient, timeoutMs }) {
  if (attempts.length > 1) {
    log.info({ event: 'playback.autoplay.fallback_seed_used', guildId, lastVideoId: lastTrack.videoId, attempts }, '別の曲を起点に自動再生候補を取得')
  }
  const ranked = demoteChannelRun(rankByChannelAffinity(candidates, groupChannelWeights), runChannel)
  const chosen = await preferTempoCompatible(ranked, { guildId, lastTrack, webClient, timeoutMs })
  return toAutoplayTrack(chosen)
}

/**
 * @returns the first of the top TEMPO_PREFERENCE_TOP_N candidates whose
 * analyzed head tempo can beat-sync with lastTrack's tail, else ranked[0].
 * Lookups go through the internal API's analysis cache and are bounded by
 * `timeoutMs`; any failure just keeps the original top pick.
 */
export async function preferTempoCompatible(ranked, { guildId = null, lastTrack, webClient, timeoutMs = TEMPO_LOOKUP_TIMEOUT_MS } = {}) {
  const [first] = ranked
  if (!webClient?.getTrackAnalysis || !lastTrack?.videoId || ranked.length < 2 || !(timeoutMs > 0)) return first
  const top = ranked.slice(0, TEMPO_PREFERENCE_TOP_N)
  const lookup = (id) => (id ? Promise.resolve(webClient.getTrackAnalysis(id)).catch(() => null) : Promise.resolve(null))
  let timer
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs) })
  const analyses = await Promise.race([
    Promise.all([lookup(lastTrack.videoId), ...top.map((c) => lookup(c.videoId))]),
    timeout,
  ])
  clearTimeout(timer)
  if (!analyses) return first
  const [last, ...cands] = analyses
  const outgoingBpm = last?.tailBpm ?? last?.bpm
  if (!(outgoingBpm > 0)) return first
  const tempoOf = (a) => a?.headBpm ?? a?.bpm
  const index = cands.findIndex((a) => tempoOf(a) > 0 && isBeatmixTempoCompatible(tempoOf(a), outgoingBpm))
  if (index <= 0) return first
  log.info({
    event: 'playback.autoplay.tempo_preferred',
    guildId,
    lastVideoId: lastTrack.videoId,
    outgoingBpm,
    chosenVideoId: top[index].videoId,
    chosenBpm: tempoOf(cands[index]),
    skippedVideoId: first.videoId,
    skippedBpm: tempoOf(cands[0]) ?? null,
    rank: index,
  }, 'テンポの近い曲を自動再生に選んだ')
  return top[index]
}

async function tryResolveRelated(resolveRelatedFn, videoId, limit, timeoutMs) {
  if (!videoId) return null
  try {
    const candidates = await resolveRelatedFn(videoId, { limit, timeoutMs })
    return candidates.length > 0 ? candidates : null
  } catch (err) {
    log.error({ event: 'playback.resolverelated_failed', err }, 'resolveRelated 失敗')
    return null
  }
}

function rankByChannelAffinity(candidates, channelWeights) {
  if (!channelWeights || channelWeights.size === 0) return candidates
  return [...candidates].sort((a, b) => {
    const scoreA = a.channel ? (channelWeights.get(a.channel) ?? 0) : 0
    const scoreB = b.channel ? (channelWeights.get(b.channel) ?? 0) : 0
    return scoreB - scoreA
  })
}

// Moves candidates from `runChannel` behind everything else (stable), so one
// channel can't keep winning the top slot round after round.
function demoteChannelRun(ranked, runChannel) {
  if (!runChannel) return ranked
  const others = ranked.filter((candidate) => candidate.channel !== runChannel)
  if (others.length === 0) return ranked
  return [...others, ...ranked.filter((candidate) => candidate.channel === runChannel)]
}

// The channel that supplied the last MAX_CHANNEL_RUN plays in a row, if any.
function findChannelRun(recentEntries, lastTrack) {
  const channels = recentEntries.map((entry) => entry.channel ?? null)
  if (lastTrack?.videoId && recentEntries.at(-1)?.videoId !== lastTrack.videoId) channels.push(lastTrack.channel ?? null)
  const tail = channels.slice(-MAX_CHANNEL_RUN)
  if (tail.length < MAX_CHANNEL_RUN || !tail[0]) return null
  return tail.every((channel) => channel === tail[0]) ? tail[0] : null
}

/**
 * How many plays ago each candidate (or another upload of the same song)
 * was last played: 0 = the newest recent play, Infinity = not recently.
 */
function makeRecencyLookup(recentEntries, artistKeys) {
  const byVideoId = new Map()
  const bySongKey = new Map()
  const newest = recentEntries.length - 1
  recentEntries.forEach((entry, index) => {
    const age = newest - index
    if (entry.videoId) byVideoId.set(entry.videoId, age)
    if (entry.title) {
      for (const key of songKeys(entry.title, { channel: entry.channel, artistKeys })) bySongKey.set(key, age)
    }
  })
  return (candidate) => {
    let age = candidate.videoId && byVideoId.has(candidate.videoId) ? byVideoId.get(candidate.videoId) : Infinity
    if (candidate.title) {
      for (const key of songKeys(candidate.title, { channel: candidate.channel, artistKeys })) {
        if (bySongKey.has(key)) age = Math.min(age, bySongKey.get(key))
      }
    }
    return age
  }
}

async function fetchRelatedCached(resolveRelatedFn, seedVideoId, { limit, timeoutMs, relatedCache, nowMs }) {
  const cached = relatedCache?.get(seedVideoId)
  if (cached && nowMs() - cached.at < RELATED_CACHE_TTL_MS) return { candidates: cached.candidates, cached: true }
  const candidates = await tryResolveRelated(resolveRelatedFn, seedVideoId, limit, timeoutMs)
  if (candidates && relatedCache) {
    relatedCache.delete(seedVideoId)
    relatedCache.set(seedVideoId, { candidates, at: nowMs() })
    while (relatedCache.size > RELATED_CACHE_MAX) relatedCache.delete(relatedCache.keys().next().value)
  }
  return { candidates, cached: false }
}

function toAutoplayTrack(candidate) {
  return createTrack({
    title: candidate.title,
    webpageUrl: candidate.webpageUrl,
    duration: candidate.duration,
    requestedBy: '🔀 自動再生',
    requestedById: null,
    thumbnail: candidate.thumbnail,
    videoId: candidate.videoId,
    channel: candidate.channel,
  })
}

export function formatAutoAddNotification(track) {
  return `🔀 自動再生: **${track.title}** (${fmtDuration(track.duration)}) をキューに追加しました`
}

// Finds the videoId that appears in the most stable users' own top-K
// preferences ("majority shared taste"). Returns null when fewer than two
// users have a stable signal, or when the best-shared item isn't backed by a
// majority of those stable users.
function findMajorityConsensusVideoId(stableVectors) {
  if (stableVectors.length < 2) return null

  const overlapCount = new Map()
  for (const vector of stableVectors) {
    const seen = new Set(topEntries(vector.videoWeights, TOP_K).map(([videoId]) => videoId))
    for (const videoId of seen) {
      overlapCount.set(videoId, (overlapCount.get(videoId) ?? 0) + 1)
    }
  }

  let bestVideoId = null
  let bestCount = 0
  for (const [videoId, count] of overlapCount) {
    if (count > bestCount) {
      bestCount = count
      bestVideoId = videoId
    }
  }
  return bestCount > stableVectors.length / 2 ? bestVideoId : null
}

export async function planAutoTrack({ guildId, channel, lastTrack, webClient, now, resolveRelatedFn = resolveRelated, recentVideoIds = [], recentTracks = [], relatedCache = null, budgetMs = AUTOPLAY_PLAN_BUDGET_MS, nowMs = Date.now } = {}) {
  const deadline = nowMs() + budgetMs
  const settings = getGuildSettings(guildId)
  if (settings.autoplayMode !== 'auto') return null
  if (!lastTrack?.videoId) return null

  let consensusVideoId = null
  let groupChannelWeights = null
  const personalSeeds = []

  if (settings.personalize === true) {
    const humanIds = getHumanIds(channel)
    if (humanIds.length > 0) {
      const history = await webClient.getRecentHistory({ guildId, userIds: humanIds })
      const vectors = humanIds.map((userId) => buildDecayedVector(history[userId] ?? [], { now }))

      groupChannelWeights = averageNormalizedWeights(vectors.map((vector) => vector.channelWeights))

      const stableVectors = vectors.filter((vector) => totalWeight(vector.videoWeights) >= STABLE_MIN_WEIGHT)
      consensusVideoId = findMajorityConsensusVideoId(stableVectors)

      // Each member's own favourites, interleaved so no one member supplies
      // all of the extra seeds.
      const perUser = vectors.map((vector) => topEntries(vector.videoWeights, PERSONAL_SEEDS).map(([videoId]) => videoId))
      for (let rank = 0; rank < PERSONAL_SEEDS; rank++) {
        for (const ids of perUser) if (ids[rank]) personalSeeds.push(ids[rank])
      }
    }
  }

  // recentTracks (with title/channel) is preferred; plain videoIds still work.
  const recentEntries = recentTracks?.length > 0
    ? recentTracks.filter((entry) => entry?.videoId)
    : recentVideoIds.filter(Boolean).map((videoId) => ({ videoId, title: null, channel: null }))
  const runChannel = findChannelRun(recentEntries, lastTrack)

  // Seeds tried in order: the personalized consensus pick, the just-finished
  // track, up to AUTOPLAY_FALLBACK_SEEDS of the session's most recent other
  // plays, then up to PERSONAL_SEEDS of the members' own favourites. A single
  // seed can legitimately yield nothing usable (no RD mix for that video, or
  // the mix holds only already-excluded videos).
  const seeds = []
  if (consensusVideoId && consensusVideoId !== lastTrack.videoId) seeds.push(consensusVideoId)
  seeds.push(lastTrack.videoId)
  const fallbackSeeds = [...recentVideoIds]
    .reverse()
    .filter((id, index, all) => id && !seeds.includes(id) && all.indexOf(id) === index)
    .slice(0, AUTOPLAY_FALLBACK_SEEDS)
  seeds.push(...fallbackSeeds)
  const extraSeeds = personalSeeds.filter((id, index, all) => !seeds.includes(id) && all.indexOf(id) === index).slice(0, PERSONAL_SEEDS)
  seeds.push(...extraSeeds)

  // Pass 1 (strict) excludes everything the session played recently,
  // including other uploads of the same songs. Only if no seed yields a fresh
  // candidate do the later passes allow older recent plays back.
  const attempts = []
  const fetched = []
  for (const seedVideoId of seeds) {
    const remaining = deadline - nowMs()
    const isCached = relatedCache?.has(seedVideoId) && nowMs() - relatedCache.get(seedVideoId).at < RELATED_CACHE_TTL_MS
    if (!isCached && remaining < AUTOPLAY_MIN_LOOKUP_MS) {
      // Keep scanning: a later seed may still have a cached list.
      attempts.push({ seedVideoId, skipped: 'budget_exhausted' })
      continue
    }
    const { candidates, cached } = await fetchRelatedCached(resolveRelatedFn, seedVideoId, {
      limit: 20,
      timeoutMs: Math.min(AUTOPLAY_RELATED_TIMEOUT_MS, remaining),
      relatedCache,
      nowMs,
    })
    if (!candidates) {
      attempts.push({ seedVideoId, fetched: 0, usable: 0 })
      continue
    }
    // RD mix playlists conventionally include the seed video itself among the
    // results, so whichever seed actually produced these candidates must be
    // excluded too, not just the just-finished track.
    const baseExclude = new Set([lastTrack.videoId, seedVideoId])
    const artistKeys = collectArtistKeys([...recentEntries, lastTrack, ...candidates])
    const recencyOf = makeRecencyLookup(recentEntries, artistKeys)
    const scored = candidates
      .filter((candidate) => !candidate.videoId || !baseExclude.has(candidate.videoId))
      .map((candidate) => ({ candidate, age: recencyOf(candidate) }))
    const strict = scored.filter(({ age }) => age === Infinity).map(({ candidate }) => candidate)
    attempts.push({ seedVideoId, fetched: candidates.length, usable: strict.length, ...(cached ? { cached: true } : {}) })
    if (strict.length > 0) return chooseAutoTrack(strict, { guildId, lastTrack, attempts, groupChannelWeights, runChannel, webClient, timeoutMs: Math.min(TEMPO_LOOKUP_TIMEOUT_MS, deadline - nowMs()) })
    fetched.push(...scored)
  }

  // Exhausting candidates against the last-100 history would stall or
  // disconnect autoplay, so allow a recent play back — but never one of the
  // newest HARD_RECENT_BLOCK, and always the one played longest ago. Picking
  // the top-ranked one instead made the same few songs alternate (#62).
  const relaxed = pickLeastRecent(fetched.filter(({ age }) => age >= HARD_RECENT_BLOCK))
  if (relaxed) {
    log.info({ event: 'playback.autoplay.recent_relaxed', guildId, lastVideoId: lastTrack.videoId, chosenVideoId: relaxed.candidate.videoId, playsAgo: relaxed.age + 1, attempts }, '未再生の候補がないため、前に再生した曲を自動再生に選んだ')
    return toAutoplayTrack(relaxed.candidate)
  }

  // Last resort: only very recent plays are left. Take the oldest of them
  // rather than ending the session, and say so in the log.
  const lastResort = pickLeastRecent(fetched)
  if (lastResort) {
    log.warn({ event: 'playback.autoplay.recent_block_overridden', guildId, lastVideoId: lastTrack.videoId, chosenVideoId: lastResort.candidate.videoId, playsAgo: lastResort.age + 1, attempts }, `直近${HARD_RECENT_BLOCK}曲以内の曲しか候補がない`)
    return toAutoplayTrack(lastResort.candidate)
  }

  log.warn({ event: 'playback.autoplay.no_candidates', guildId, lastVideoId: lastTrack.videoId, attempts }, '自動再生の候補が見つからない')
  return null
}

function pickLeastRecent(scored) {
  let best = null
  for (const entry of scored) {
    if (!best || entry.age > best.age) best = entry
  }
  return best
}

export async function planRecommendations({ guildId, channel, lastTrack, webClient, now, resolveRelatedFn = resolveRelated, recentVideoIds = [] } = {}) {
  const settings = getGuildSettings(guildId)
  if (settings.autoplayMode !== 'recommend') return []

  const humanIds = getHumanIds(channel)
  if (humanIds.length === 0) return []

  const history = settings.personalize === true
    ? await webClient.getRecentHistory({ guildId, userIds: humanIds })
    : {}

  const excludeVideoIds = new Set([lastTrack?.videoId].filter(Boolean))
  const plans = []

  // Users who share the same seed (e.g. everyone falling back to lastTrack
  // when nobody has stable history) would otherwise each spawn their own
  // yt-dlp lookup for an identical result; resolve each distinct seed once.
  const candidatesBySeed = new Map()
  async function getCandidatesForSeed(seedVideoId) {
    if (!candidatesBySeed.has(seedVideoId)) {
      candidatesBySeed.set(seedVideoId, await tryResolveRelated(resolveRelatedFn, seedVideoId, 12))
    }
    return candidatesBySeed.get(seedVideoId)
  }

  for (const userId of humanIds) {
    const vector = buildDecayedVector(history[userId] ?? [], { now })
    const isStable = totalWeight(vector.videoWeights) >= STABLE_MIN_WEIGHT
    const [topEntry] = isStable ? topEntries(vector.videoWeights, 1) : []
    const seedVideoId = topEntry ? topEntry[0] : lastTrack?.videoId
    if (!seedVideoId) continue

    const candidates = await getCandidatesForSeed(seedVideoId)
    if (!candidates) continue

    const baseExcludeForUser = new Set([...excludeVideoIds, seedVideoId])
    const strictExcludeForUser = new Set([...baseExcludeForUser, ...recentVideoIds])
    let filtered = candidates.filter((candidate) => !candidate.videoId || !strictExcludeForUser.has(candidate.videoId))
    if (filtered.length === 0) {
      // Same fallback as planAutoTrack: don't let the recent-history
      // exclusion starve a user's recommendations down to zero candidates.
      filtered = candidates.filter((candidate) => !candidate.videoId || !baseExcludeForUser.has(candidate.videoId))
    }
    if (filtered.length === 0) continue

    const ranked = rankByChannelAffinity(filtered, vector.channelWeights)
    plans.push({ userId, candidates: ranked.slice(0, 3).map(toAutoplayTrack) })
  }

  return plans
}
