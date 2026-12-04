import { test } from 'node:test'
import assert from 'node:assert/strict'
import { artistKeyFromChannel, collectArtistKeys, sharesSongKey, songKeys } from './songKey.js'

function same(a, b, artistKeys = []) {
  return sharesSongKey(songKeys(a.title, { channel: a.channel, artistKeys }), songKeys(b.title, { channel: b.channel, artistKeys }))
}

test('songKeys: MV, lyric video and Topic audio of one song share a key', () => {
  const mv = { title: 'YOASOBI「アイドル」 Official Music Video', channel: 'Ayase / YOASOBI' }
  const topic = { title: 'アイドル', channel: 'YOASOBI - Topic' }
  const lyric = { title: 'YOASOBI - アイドル (Lyric Video)', channel: 'Some Label' }
  assert.ok(same(mv, topic))
  assert.ok(same(mv, lyric))
  assert.ok(same(topic, lyric))
})

test('songKeys: upload labels in brackets and at the end are ignored', () => {
  assert.ok(same({ title: '【MV】うっせぇわ / Ado', channel: 'Ado' }, { title: 'うっせぇわ', channel: 'Ado - Topic' }))
  assert.ok(same({ title: 'Lemon (Official Audio)', channel: 'Kenshi Yonezu - Topic' }, { title: '米津玄師 - Lemon MV', channel: '米津玄師' }))
  assert.ok(same({ title: 'Kenshi Yonezu - KICK BACK [HD]', channel: 'x' }, { title: 'KICK BACK', channel: 'y' }))
})

test('songKeys: live, cover and other recordings stay different songs', () => {
  assert.ok(!same({ title: 'Ado - うっせぇわ (Live)', channel: 'Ado' }, { title: 'うっせぇわ', channel: 'Ado - Topic' }))
  assert.ok(!same({ title: 'Lemon (Cover)', channel: 'someone' }, { title: 'Lemon', channel: 'Kenshi Yonezu - Topic' }))
  assert.ok(!same({ title: 'YOASOBI「アイドル」 (Live)', channel: 'YOASOBI' }, { title: 'アイドル', channel: 'YOASOBI - Topic' }))
  assert.ok(same({ title: 'YOASOBI「アイドル」 (Live)', channel: 'YOASOBI' }, { title: 'YOASOBI - アイドル (Live)', channel: 'x' }))
})

test('songKeys: different songs by one artist do not collide on the artist name', () => {
  const tracks = [
    { title: 'Artist X - First Song', channel: 'Label A' },
    { title: 'Artist X - Second Song', channel: 'Label A' },
  ]
  const artistKeys = collectArtistKeys(tracks)
  assert.ok(artistKeys.has('artistx'), 'an artist name repeated across titles is recognised')
  assert.ok(!same(tracks[0], tracks[1], artistKeys))
  assert.ok(!same({ title: 'Ado - 唱', channel: 'Ado' }, { title: 'Ado - 踊', channel: 'Ado' }))
  assert.ok(!same({ title: 'Ado - 唱 (Live)', channel: 'Ado' }, { title: 'Ado - 踊 (Live)', channel: 'Ado' }))
})

test('collectArtistKeys: reformatting one song does not turn its title into an artist name', () => {
  const tracks = [
    { title: 'Artist X - First Song', channel: 'Label A' },
    { title: 'First Song / Artist X', channel: 'Label B' },
  ]
  const artistKeys = collectArtistKeys(tracks)
  assert.ok(!artistKeys.has('firstsong'))
  assert.ok(same(tracks[0], tracks[1], artistKeys))
})

test('artistKeyFromChannel: strips Topic and official suffixes', () => {
  assert.equal(artistKeyFromChannel('YOASOBI - Topic'), 'yoasobi')
  assert.equal(artistKeyFromChannel('Ado Official Channel'), 'ado')
  assert.equal(artistKeyFromChannel(null), '')
})
