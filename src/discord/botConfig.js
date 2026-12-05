import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAIN_BOT_ID } from '../playback/sessionAccessors.js'

// Which Discord bot accounts this process logs in as. The list lives in
// data/bots.json (git-ignored, mounted into the container); each entry names
// the environment variable that holds its token, so the tokens themselves
// stay in .env. Without the file the process runs a single main bot from
// DISCORD_TOKEN, exactly as before multi-bot support.
//
// {
//   "bots": [
//     { "id": "main", "role": "main", "label": "メイン", "tokenEnv": "DISCORD_TOKEN" },
//     { "id": "sub1", "role": "sub",  "label": "サブ1",  "tokenEnv": "DISCORD_TOKEN_SUB1" },
//     { "id": "sub2", "role": "sub",  "label": "サブ2",  "tokenEnv": "DISCORD_TOKEN_SUB2", "enabled": false }
//   ]
// }
//
// - role "main": exactly one, id "main". Registers and answers the slash
//   commands and posts every bot-initiated message.
// - role "sub": only joins VCs and plays.
// - Order = allocation priority: /play picks the first free bot.
// - enabled: false keeps an entry without logging it in.

const __dirname = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_BOTS_FILE = join(__dirname, '..', '..', 'data', 'bots.json')

// Session keys are `${botId}:${guildId}`, so an id must not contain ':'.
const BOT_ID_RE = /^[a-z0-9_-]{1,32}$/
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const ROLES = new Set(['main', 'sub'])

export class BotConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'BotConfigError'
  }
}

function fail(path, message) {
  throw new BotConfigError(`${path}: ${message}`)
}

/**
 * @returns {{ bots: Array<{ id: string, role: 'main'|'sub', label: string, tokenEnv: string, token: string }>,
 *            skipped: Array<{ id: string, reason: string }>, source: 'file'|'default' }}
 *   bots in allocation order, main first among equals only if listed first.
 *   skipped lists sub bots left out because their token variable is empty
 *   (a missing main token throws instead: nothing can run without it).
 */
export function loadBotConfig({
  path = process.env.MUSIC_BOT_BOTS_FILE ?? DEFAULT_BOTS_FILE,
  env = process.env,
  exists = existsSync,
  readFile = (p) => readFileSync(p, 'utf8'),
} = {}) {
  if (!exists(path)) {
    const token = env.DISCORD_TOKEN
    if (!token) throw new BotConfigError('DISCORD_TOKEN が設定されていません')
    return {
      bots: [{ id: MAIN_BOT_ID, role: 'main', label: 'メイン', tokenEnv: 'DISCORD_TOKEN', token }],
      skipped: [],
      source: 'default',
    }
  }

  let parsed
  try {
    parsed = JSON.parse(readFile(path))
  } catch (err) {
    fail(path, `JSON として読めません (${err.message})`)
  }
  if (!parsed || !Array.isArray(parsed.bots) || parsed.bots.length === 0) {
    fail(path, '"bots" に1件以上の Bot を配列で書いてください')
  }

  const seenIds = new Set()
  const seenTokens = new Map()
  const bots = []
  const skipped = []
  let mainCount = 0

  parsed.bots.forEach((entry, index) => {
    const where = `bots[${index}]`
    if (!entry || typeof entry !== 'object') fail(path, `${where} はオブジェクトで書いてください`)
    const { id, role, label, tokenEnv, enabled } = entry
    if (typeof id !== 'string' || !BOT_ID_RE.test(id)) {
      fail(path, `${where}.id は英小文字・数字・_・- の32文字以内で書いてください`)
    }
    if (seenIds.has(id)) fail(path, `${where}.id "${id}" が重複しています`)
    seenIds.add(id)
    if (!ROLES.has(role)) fail(path, `${where}.role は "main" か "sub" にしてください`)
    if (role === 'main' && id !== MAIN_BOT_ID) fail(path, `${where}: role "main" の Bot の id は "${MAIN_BOT_ID}" にしてください`)
    if (role === 'sub' && id === MAIN_BOT_ID) fail(path, `${where}: id "${MAIN_BOT_ID}" は role "main" 専用です`)
    if (typeof tokenEnv !== 'string' || !ENV_NAME_RE.test(tokenEnv)) {
      fail(path, `${where}.tokenEnv にはトークンを入れた環境変数の名前を書いてください`)
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') fail(path, `${where}.enabled は true か false にしてください`)
    if (label !== undefined && (typeof label !== 'string' || label.length === 0 || label.length > 32)) {
      fail(path, `${where}.label は1〜32文字の文字列にしてください`)
    }
    if (enabled === false) {
      if (role === 'main') fail(path, `${where}: メイン Bot は無効にできません`)
      return
    }
    if (role === 'main') mainCount += 1

    const token = env[tokenEnv]
    if (!token) {
      if (role === 'main') fail(path, `${where}: 環境変数 ${tokenEnv} にトークンが設定されていません`)
      skipped.push({ id, reason: `環境変数 ${tokenEnv} が未設定` })
      return
    }
    if (seenTokens.has(token)) {
      fail(path, `${where}: トークンが ${seenTokens.get(token)} と同じです（Bot ごとに別のアカウントが必要です）`)
    }
    seenTokens.set(token, id)
    bots.push({ id, role, label: label ?? id, tokenEnv, token })
  })

  if (mainCount !== 1) fail(path, `role "main" の Bot をちょうど1つ書いてください（今は ${mainCount} 個）`)
  return { bots, skipped, source: 'file' }
}
