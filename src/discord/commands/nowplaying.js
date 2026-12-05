import { SlashCommandBuilder, EmbedBuilder, MessageFlags } from 'discord.js'
import { requireSessionInSameVoice, replyFlags } from '../permissions.js'
import { playbackFor, guildSessionEntries, sessionVoiceChannelId } from '../../playback/sessions.js'
import { findSessionInChannel, botLabel } from '../botPool.js'
import { fmtDuration, LOOP_LABELS } from '../../shared/format.js'

export default {
  data: new SlashCommandBuilder().setName('nowplaying').setDescription('現在再生中の曲を表示します'),

  async execute(interaction, sessions) {
    // /nowplaying works from anywhere. Outside every bot's VC, with two or
    // more bots playing, list what each one plays instead of picking one.
    const callerChannelId = interaction.member?.voice?.channelId ?? interaction.channelId ?? null
    const entries = guildSessionEntries(sessions, interaction.guildId)
    if (entries.length > 1 && !findSessionInChannel(sessions, interaction.guildId, callerChannelId)) {
      const playback = playbackFor(sessions)
      const lines = entries.map(({ key, session }) => {
        const current = playback.getState(key).current
        const vc = sessionVoiceChannelId(session)
        return `**${botLabel(session.botId)}**${vc ? ` (<#${vc}>)` : ''}: ${current ? `${current.title} (${fmtDuration(current.duration)})` : '再生していません'}`
      })
      const embed = new EmbedBuilder().setTitle('🎵 Now Playing').setColor(0x5865f2).setDescription(lines.join('\n'))
      await interaction.reply({ embeds: [embed], ...replyFlags(interaction.guildId, 'nowplaying') })
      return
    }
    const session = await requireSessionInSameVoice(interaction, sessions, {
      emptyMessage: '❌ 再生中の曲がありません',
      skipVoiceCheck: true,
    })
    if (!session) return false
    const state = playbackFor(sessions).getState(session.key)
    const track = state.current
    if (!track) {
      await interaction.reply({ content: '📭 現在再生中の曲はありません', flags: MessageFlags.Ephemeral })
      return false
    }

    const embed = new EmbedBuilder()
      .setTitle('🎵 Now Playing')
      .setColor(0x5865f2)
      .addFields(
        { name: 'タイトル', value: track.title, inline: false },
        { name: '長さ', value: fmtDuration(track.duration), inline: true },
        { name: 'リクエスト', value: track.requestedBy, inline: true },
        { name: 'ループ', value: LOOP_LABELS[state.loopMode], inline: true },
      )
    if (track.thumbnail) embed.setThumbnail(track.thumbnail)
    await interaction.reply({ embeds: [embed], ...replyFlags(interaction.guildId, 'nowplaying') })
  },
}
