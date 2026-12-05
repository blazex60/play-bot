import { SlashCommandBuilder, MessageFlags } from 'discord.js'
import { createTrack } from '../../playback/queue.js'
import { searchYoutube, resolveMetadata, isPlaylistUrl, resolveFlatPlaylist, PLAYLIST_LIMIT } from '../../media/search.js'
import { createSearchResultComponents } from '../views.js'
import { recommendHooks } from '../recommendHooks.js'
import { getOrCreateSession, pendingStore, playbackFor, webClient } from '../../playback/sessions.js'
import { checkSameVoiceChannel, checkCommandAllowed, replyFlags, sendVisibleFollowUp } from '../permissions.js'
import { findSessionInChannel, pickFreeBot, joinFreeBot, hasPendingJoin, NO_FREE_BOT_MESSAGE } from '../botPool.js'
import { fmtDuration } from '../../shared/format.js'
import { resolveAdminRoleId } from '../../shared/settings.js'


class NoFreeBotError extends Error {
  constructor() {
    super(NO_FREE_BOT_MESSAGE)
    this.code = 'NO_FREE_BOT'
  }
}

// The bot already in `channel` keeps playing there; otherwise the first free
// bot (pool order) joins. Text the session posts on its own (idle-leave,
// autoplay notices, recommend prompts) always goes through the main bot's
// guild, the one this interaction arrived on.
async function joinOrReuseSession(interaction, sessions, channel) {
  const base = { guildId: interaction.guildId, textGuild: interaction.guild, channel, textChannelId: interaction.channelId, recommendHooks }
  const existing = findSessionInChannel(sessions, interaction.guildId, channel.id)
  if (existing) return getOrCreateSession({ ...base, botId: existing.session.botId, guild: interaction.guild })
  const session = await joinFreeBot({
    sessions,
    guildId: interaction.guildId,
    channelId: channel.id,
    fallbackGuild: interaction.guild,
    join: (picked) => getOrCreateSession({ ...base, botId: picked.botId, guild: picked.guild ?? interaction.guild }),
  })
  if (!session) throw new NoFreeBotError()
  return session
}

function joinFailureMessage(err) {
  return err?.code === 'NO_FREE_BOT' ? NO_FREE_BOT_MESSAGE : `❌ VCへの接続に失敗しました: ${err.message}`
}

export default {
  data: new SlashCommandBuilder()
    .setName('play')
    .setDescription('曲を再生します（URL or キーワード検索）')
    .addStringOption(opt =>
      opt.setName('query').setDescription('YouTube URL またはキーワード').setRequired(true)
    ),

  async execute(interaction, sessions) {
    const query = interaction.options.getString('query')
    const isUrl = query.startsWith('http://') || query.startsWith('https://')

    // VC所属チェックは同期的で即終了するため、後続の非同期処理に必要な
    // deferReplyより前に行う(他のVC操作コマンドと同じ「先頭でガード」の順序)。
    // まだdeferしていないので checkSameVoiceChannel は interaction.reply を使う。
    const member = interaction.member
    if (!member.voice?.channel) {
      await interaction.reply({ content: '❌ まずVCに参加してください', flags: MessageFlags.Ephemeral })
      return false
    }
    const channel = member.voice.channel
    const existing = findSessionInChannel(sessions, interaction.guildId, channel.id)
    if (!checkSameVoiceChannel(interaction, existing?.session ?? null)) return false
    // Fail fast when no bot can join; the join below re-checks, since another
    // /play may take the last free bot while this one resolves metadata.
    if (!existing && !hasPendingJoin(interaction.guildId, channel.id) && !pickFreeBot({ sessions, guildId: interaction.guildId, channelId: channel.id, fallbackGuild: interaction.guild })) {
      await interaction.reply({ content: NO_FREE_BOT_MESSAGE, flags: MessageFlags.Ephemeral })
      return false
    }

    // URL直接再生は play の表示設定に従ってdefer(ephemeralは defer 時点で
    // 固定され、後から followUp で覆せないため)。キーワード検索は常に
    // ephemeral（検索パネルを本人のみ表示・操作させるためで、表示設定とは無関係）
    const playVisibility = replyFlags(interaction.guildId, 'play')
    await interaction.deferReply(isUrl ? playVisibility : { ephemeral: true })

    if (isUrl) {
      if (isPlaylistUrl(query)) {
        let tracks, truncated
        try {
          ({ tracks, truncated } = await resolveFlatPlaylist(query, {
            requestedBy: interaction.member.displayName,
            requestedById: interaction.member.id,
          }))
        } catch (err) {
          await interaction.deleteReply().catch(() => {})
          await sendVisibleFollowUp(interaction, `❌ プレイリストの取得に失敗しました: ${err.message}`, { flags: MessageFlags.Ephemeral })
          return false
        }

        if (!tracks.length) {
          await interaction.deleteReply().catch(() => {})
          await sendVisibleFollowUp(interaction, '❌ プレイリストに動画が見つかりませんでした', { flags: MessageFlags.Ephemeral })
          return false
        }

        let session
        try {
          session = await joinOrReuseSession(interaction, sessions, channel)
        } catch (err) {
          await interaction.deleteReply().catch(() => {})
          await sendVisibleFollowUp(interaction, joinFailureMessage(err), { flags: MessageFlags.Ephemeral })
          return false
        }

        await playbackFor(sessions).enqueue(session.key, tracks, {
          onEnqueued: async () => {
            const truncNote = truncated ? `\n⚠️ プレイリストが大きいため先頭 ${PLAYLIST_LIMIT} 件のみ追加しました` : ''
            // Drop the deferred "thinking" placeholder before the real result —
            // otherwise it's left dangling forever since nothing ever edits it.
            await interaction.deleteReply().catch(() => {})
            await interaction.followUp({ content: `✅ ${interaction.member.displayName} がプレイリストから **${tracks.length}曲** をキューに追加しました${truncNote}`, ...playVisibility })
          },
        })
        return
      }

      let info
      try {
        info = await resolveMetadata(query, { requestedBy: interaction.member.displayName, requestedById: interaction.member.id })
      } catch (err) {
        await interaction.deleteReply().catch(() => {})
        await sendVisibleFollowUp(interaction, `❌ 取得に失敗しました: ${err.message}`, { flags: MessageFlags.Ephemeral })
        return false
      }

      let session
      try {
        session = await joinOrReuseSession(interaction, sessions, channel)
      } catch (err) {
        await interaction.deleteReply().catch(() => {})
        await sendVisibleFollowUp(interaction, joinFailureMessage(err), { flags: MessageFlags.Ephemeral })
        return false
      }

      await playbackFor(sessions).enqueue(session.key, [createTrack(info)], {
        onEnqueued: async () => {
          await interaction.deleteReply().catch(() => {})
          await interaction.followUp({ content: `✅ ${interaction.member.displayName} がキューに追加しました: **${info.title}** (${fmtDuration(info.duration)})`, ...playVisibility })
        },
      })
      return
    }

    // Keyword search
    let results
    try {
      results = await searchYoutube(query)
    } catch (err) {
      await interaction.editReply({ content: `❌ 検索に失敗しました: ${err.message}` })
      return false
    }
    if (!results.length) {
      await interaction.editReply({ content: '❌ 検索結果が見つかりませんでした' })
      return false
    }

    const components = createSearchResultComponents(results)
    const msg = await interaction.editReply({ content: '🔍 検索結果:', components })

    // buttonInteraction is the later button click that picks a search
    // result — a distinct interaction from the /play command interaction
    // captured above, and its member/roles reflect state at click time
    // rather than a potentially stale snapshot from when /play was invoked.
    const onSelect = async (entry, buttonInteraction) => {
      // The initial /play execute() returns null for the keyword-search
      // path (see below) precisely so index.js skips logging a "success" —
      // the real outcome of this command only exists once a result is
      // picked, so this callback is the one place that can log it.
      const logSelect = (success, detail) => webClient.logOperation({
        guildId: interaction.guildId,
        discordUserId: interaction.user.id,
        username: interaction.user.username,
        source: 'command',
        action: 'play',
        success,
        detail,
      })

      // The keyword-search panel is ephemeral and can sit around for a while
      // before the user clicks a result, so re-check 'play' permission here
      // too — the initial checkCommandAllowed in index.js only guarded the
      // slash command dispatch, not this later button click.
      if (!checkCommandAllowed(buttonInteraction, resolveAdminRoleId(buttonInteraction.guildId), 'play')) {
        logSelect(false, 'blocked')
        return
      }
      const clickChannelId = buttonInteraction.member?.voice?.channelId ?? null
      if (!checkSameVoiceChannel(buttonInteraction, findSessionInChannel(sessions, interaction.guildId, clickChannelId)?.session ?? null)) {
        logSelect(false, 'not_in_voice')
        return
      }
      // checkSameVoiceChannel only rejects a *mismatch* against an existing
      // session; when there's no session yet it degenerately allows anything
      // (it compares the clicker's own channel against itself), so the VC to
      // actually join has to be read live from buttonInteraction — the outer
      // `channel` captured back when /play was invoked can be stale (or the
      // user may have left voice entirely) by the time a search result is picked.
      const liveChannel = buttonInteraction.member.voice?.channel
      if (!liveChannel) {
        await interaction.followUp({ content: '❌ まずVCに参加してください', flags: MessageFlags.Ephemeral })
        logSelect(false, 'not_in_voice')
        return
      }
      const url = entry.url || entry.webpage_url
      if (!url) {
        await interaction.followUp({ content: '❌ URLを取得できませんでした', flags: MessageFlags.Ephemeral })
        logSelect(false, 'no_url')
        return
      }
      let info
      try {
        info = await resolveMetadata(url, { requestedBy: interaction.member.displayName, requestedById: interaction.member.id })
      } catch (err) {
        await interaction.followUp({ content: `❌ 取得に失敗しました: ${err.message}`, flags: MessageFlags.Ephemeral })
        logSelect(false, err.message)
        return
      }
      let session
      try {
        session = await joinOrReuseSession(interaction, sessions, liveChannel)
      } catch (err) {
        await interaction.followUp({ content: joinFailureMessage(err), flags: MessageFlags.Ephemeral })
        logSelect(false, err.message)
        return
      }
      await playbackFor(sessions).enqueue(session.key, [createTrack(info)], {
        onEnqueued: async () => {
          await interaction.deleteReply().catch(() => {})
          // A plain followUp here would silently stay ephemeral regardless of
          // the 'play' visibility setting — this is the *first* followUp sent
          // on this interaction, and Discord ignores its flags in that case
          // (see sendVisibleFollowUp's doc comment).
          await sendVisibleFollowUp(interaction, `✅ ${interaction.member.displayName} がキューに追加しました: **${info.title}** (${fmtDuration(info.duration)})`, replyFlags(interaction.guildId, 'play'))
        },
      })
      logSelect(true)
    }

    pendingStore.set(msg.id, { results, onSelect })
    // The real outcome isn't known yet (nothing has been enqueued) — signal
    // index.js to skip logging entirely rather than record a false "success"
    // for a search panel the user might never act on.
    return null
  },
}
