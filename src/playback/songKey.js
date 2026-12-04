// Heuristic "same song, different upload" detection for autoplay.
//
// YouTube carries the same song as several videos: the official MV, a lyric
// video, the "Artist - Topic" audio upload, re-uploads by the label, and so
// on. Their videoIds differ, so excluding recent plays by videoId alone lets
// the same song come back a few tracks later. songKeys() reduces a title to
// the keys that identify the song itself, so two uploads of one song share at
// least one key.
//
// It deliberately strips only labels that describe the *upload* (MV, lyric
// video, official audio, HD, ...). Labels that describe a different
// *recording* (live, cover, remix, acoustic, instrumental, ...) are kept, so
// those still count as different songs.

const UPLOAD_LABEL_WORDS = [
  'official music video', 'official video', 'official audio', 'official mv', 'official lyric video',
  'music video', 'lyric video', 'lyrics video', 'lyrics', 'lyric', 'audio', 'video', 'visualizer',
  'official', 'mv', 'pv', 'hd', '4k', 'hq', 'full', 'full ver', 'full version', 'short ver',
  '歌詞付き', '歌詞', 'フル', '公式', 'ミュージックビデオ', 'オフィシャル',
]

// Bracket pairs whose content is dropped when it is only an upload label.
const BRACKETS = [['(', ')'], ['[', ']'], ['【', '】'], ['〔', '〕'], ['{', '}'], ['<', '>'], ['《', '》'], ['〈', '〉']]
// Quote pairs whose content is usually the song title itself.
const QUOTES = [['『', '』'], ['「', '」'], ['"', '"'], ['“', '”']]

// Words that mark a different *recording* of a song. When a title carries
// one, every key taken from it keeps it, so "YOASOBI「アイドル」 (Live)" never
// reduces to the plain "アイドル" of the studio upload.
const RECORDING_QUALIFIERS = /\b(live|cover|remix|acoustic|instrumental|karaoke|remaster(?:ed)?|piano ver|orchestra ver)\b|(ライブ|カバー|歌ってみた|弾いてみた|リミックス|アコースティック|インスト|カラオケ|ピアノ ?ver)/g

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const LABEL_SET = new Set(UPLOAD_LABEL_WORDS)
const LABEL_TRAILER = new RegExp(
  `(?:\\s|^)(?:${[...UPLOAD_LABEL_WORDS].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})\\s*$`,
)

function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[​-‍﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// A bracket segment is an upload label when every word in it is one.
function isUploadLabel(inner) {
  const text = normalizeText(inner).replace(/[-_/|:・,.]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return true
  if (LABEL_SET.has(text)) return true
  let rest = text
  for (let guard = 0; guard < 8 && rest; guard++) {
    const next = rest.replace(LABEL_TRAILER, '').trim()
    if (next === rest) break
    rest = next
  }
  return rest === ''
}

function stripUploadLabels(title) {
  let text = normalizeText(title)
  for (const [open, close] of BRACKETS) {
    const pattern = new RegExp(`${escapeRegExp(open)}([^${escapeRegExp(open)}${escapeRegExp(close)}]*)${escapeRegExp(close)}`, 'g')
    text = text.replace(pattern, (whole, inner) => (isUploadLabel(inner) ? ' ' : whole))
  }
  // Trailing bare labels: "Song MV", "Song - Official Video"
  for (let guard = 0; guard < 4; guard++) {
    const next = text.replace(/[\s\-–—|/:]+$/, '').replace(LABEL_TRAILER, '').replace(/[\s\-–—|/:]+$/, '').trim()
    if (next === text) break
    text = next
  }
  return text.replace(/\s+/g, ' ').trim()
}

// Collapses punctuation and spacing so cosmetic differences don't matter.
function compact(text) {
  return normalizeText(text).replace(/[\s\p{P}\p{S}]+/gu, '')
}

/**
 * Normalized artist name from a channel/uploader name ("YOASOBI - Topic",
 * "Ado Official Channel" -> "yoasobi", "ado"). Used to tell the artist part
 * of "Artist - Song" titles apart from the song part.
 */
export function artistKeyFromChannel(channel) {
  const text = normalizeText(channel)
    .replace(/\s*-\s*topic$/, '')
    .replace(/\b(official|channel|music|records|vevo)\b/g, ' ')
    .replace(/(公式|チャンネル|オフィシャル)/g, ' ')
  return compact(text)
}

/**
 * @param {string} title video title
 * @param {{ channel?: string|null, artistKeys?: Iterable<string> }} [options]
 *   artistKeys: normalized artist names (see artistKeyFromChannel) whose
 *   title parts must not become song keys on their own — otherwise every
 *   "Artist - X" upload would collide on "artist".
 * @returns {Set<string>} keys; two uploads of the same song share one
 */
export function songKeys(title, { channel = null, artistKeys = [] } = {}) {
  const keys = new Set()
  const artists = new Set([...artistKeys].filter(Boolean))
  const ownArtist = artistKeyFromChannel(channel)
  if (ownArtist) artists.add(ownArtist)
  const core = stripUploadLabels(title)
  const qualifiers = [...new Set([...core.matchAll(RECORDING_QUALIFIERS)].map((match) => compact(match[0])))]
  const add = (part) => {
    let key = compact(part)
    // Very short keys ("a", "1") collide too easily to be useful. Check the
    // artist before appending qualifiers, or "Ado" + "live" would become a
    // key shared by every live upload of the artist.
    if (key.length < 2 || artists.has(key)) return
    for (const qualifier of qualifiers) if (!key.includes(qualifier)) key += qualifier
    keys.add(key)
  }

  add(core)

  for (const [open, close] of QUOTES) {
    const pattern = new RegExp(`${escapeRegExp(open)}([^${escapeRegExp(close)}]+)${escapeRegExp(close)}`, 'g')
    for (const match of core.matchAll(pattern)) add(stripUploadLabels(match[1]))
  }

  // "Artist - Song", "Song / Artist", "Artist「Song」" style splits.
  const parts = splitParts(core)
  if (parts.length > 1) {
    for (const part of parts) {
      // Drop "feat. X" tails before keying a part.
      add(part.replace(/\s*\(?\b(?:feat|ft)\.?\s.*$/, ''))
    }
  }
  return keys
}

function splitParts(core) {
  const withoutQuotes = QUOTES.reduce((text, [open, close]) => text.split(open).join(' ').split(close).join(' '), core)
  return withoutQuotes.split(/\s[-–—|]\s|\s?[/／]\s?|\s×\s/).map((part) => stripUploadLabels(part)).filter(Boolean)
}

/**
 * Artist names known from a pool of tracks: every track's channel, plus any
 * "Artist - Song" title part that appears next to at least two different
 * other parts (an artist name sits beside several song titles).
 * @param {Iterable<{ title?: string|null, channel?: string|null }>} tracks
 */
export function collectArtistKeys(tracks) {
  const keys = new Set()
  const partTitles = new Map()
  for (const track of tracks) {
    const channelKey = artistKeyFromChannel(track?.channel)
    if (channelKey) keys.add(channelKey)
    const core = stripUploadLabels(track?.title)
    const partKeys = splitParts(core).map(compact).filter((key) => key.length >= 2)
    if (partKeys.length < 2) continue
    // Record which *other* parts each part appears alongside. An artist name
    // sits next to several different song titles; a song title re-uploaded
    // as "Song / Artist" instead of "Artist - Song" only ever sits next to
    // the same artist, so reformatting alone never promotes it.
    for (const key of partKeys) {
      if (!partTitles.has(key)) partTitles.set(key, new Set())
      for (const other of partKeys) if (other !== key) partTitles.get(key).add(other)
    }
  }
  for (const [key, companions] of partTitles) if (companions.size >= 2) keys.add(key)
  return keys
}

export function sharesSongKey(a, b) {
  for (const key of a) if (b.has(key)) return true
  return false
}
