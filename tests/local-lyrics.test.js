import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanTrackMetadataForLookup,
  extractEmbeddedAudioLyrics,
  fetchLyricsFromLrclib,
  resolveLocalTrackLyrics,
} from '../server/lib/local-lyrics.js';

function encodeSynchsafe32(n) {
  return Buffer.from([
    (n >> 21) & 0x7f,
    (n >> 14) & 0x7f,
    (n >> 7) & 0x7f,
    n & 0x7f,
  ]);
}

function makeId3v23Frame(id, payload) {
  const header = Buffer.alloc(10);
  header.write(id, 0, 4, 'latin1');
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function makeId3v24Frame(id, payload) {
  const header = Buffer.alloc(10);
  header.write(id, 0, 4, 'latin1');
  encodeSynchsafe32(payload.length).copy(header, 4);
  return Buffer.concat([header, payload]);
}

function wrapId3(versionMajor, frames) {
  const body = Buffer.concat(frames);
  const header = Buffer.concat([
    Buffer.from('ID3', 'latin1'),
    Buffer.from([versionMajor, 0, 0]),
    encodeSynchsafe32(body.length),
  ]);
  return Buffer.concat([header, body]);
}

function makeFlacWithVorbisComments(comments) {
  const vendor = Buffer.from('LyricStageTest', 'utf8');
  const vendorLen = Buffer.alloc(4);
  vendorLen.writeUInt32LE(vendor.length, 0);
  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(comments.length, 0);
  const parts = [vendorLen, vendor, countBuf];
  for (const c of comments) {
    const b = Buffer.from(c, 'utf8');
    const l = Buffer.alloc(4);
    l.writeUInt32LE(b.length, 0);
    parts.push(l, b);
  }
  const blockBody = Buffer.concat(parts);
  const blockHeader = Buffer.from([
    0x80 | 4, // isLast + VORBIS_COMMENT
    (blockBody.length >> 16) & 0xff,
    (blockBody.length >> 8) & 0xff,
    blockBody.length & 0xff,
  ]);
  return Buffer.concat([Buffer.from('fLaC', 'latin1'), blockHeader, blockBody]);
}

test('extractEmbeddedAudioLyrics parses ID3v2.3 TIT2, TPE1, and plain USLT', () => {
  const tit2 = makeId3v23Frame('TIT2', Buffer.concat([Buffer.from([3]), Buffer.from('Midnight City', 'utf8')]));
  const tpe1 = makeId3v23Frame('TPE1', Buffer.concat([Buffer.from([3]), Buffer.from('M83', 'utf8')]));
  const uslt = makeId3v23Frame(
    'USLT',
    Buffer.concat([
      Buffer.from([3]), // UTF-8
      Buffer.from('eng', 'latin1'),
      Buffer.from([0]), // empty descriptor
      Buffer.from('Waiting in a car\nWaiting for a ride in the dark', 'utf8'),
    ])
  );
  const buf = wrapId3(3, [tit2, tpe1, uslt]);

  const res = extractEmbeddedAudioLyrics(buf);
  assert.ok(res);
  assert.equal(res.found, true);
  assert.equal(res.synced, false);
  assert.equal(res.source, 'id3-uslt');
  assert.equal(res.title, 'Midnight City');
  assert.equal(res.artist, 'M83');
  assert.match(res.rawLyrics, /Waiting in a car/);
});

test('extractEmbeddedAudioLyrics parses embedded LRC timestamps inside USLT', () => {
  const uslt = makeId3v23Frame(
    'USLT',
    Buffer.concat([
      Buffer.from([3]),
      Buffer.from('eng', 'latin1'),
      Buffer.from([0]),
      Buffer.from('[00:05.00] First line\n[00:10.50] Second line', 'utf8'),
    ])
  );
  const res = extractEmbeddedAudioLyrics(wrapId3(3, [uslt]));
  assert.ok(res);
  assert.equal(res.found, true);
  assert.equal(res.synced, true);
  assert.equal(res.timingSource, 'id3-synced');
  assert.equal(res.cues.length, 2);
  assert.equal(res.cues[0].startMs, 5000);
  assert.equal(res.cues[1].startMs, 10500);
});

test('extractEmbeddedAudioLyrics parses ID3v2.4 SYLT millisecond cues', () => {
  const ts1 = Buffer.alloc(4);
  ts1.writeUInt32BE(1200, 0);
  const ts2 = Buffer.alloc(4);
  ts2.writeUInt32BE(5400, 0);
  const sylt = makeId3v24Frame(
    'SYLT',
    Buffer.concat([
      Buffer.from([3]), // UTF-8
      Buffer.from('eng', 'latin1'),
      Buffer.from([2, 1]), // ms format, lyrics content type
      Buffer.from([0]), // empty descriptor
      Buffer.from('Hello neon world', 'utf8'),
      Buffer.from([0]),
      ts1,
      Buffer.from('Dancing under lights', 'utf8'),
      Buffer.from([0]),
      ts2,
    ])
  );
  const res = extractEmbeddedAudioLyrics(wrapId3(4, [sylt]));
  assert.ok(res);
  assert.equal(res.found, true);
  assert.equal(res.synced, true);
  assert.equal(res.source, 'id3-sylt');
  assert.equal(res.cues.length, 2);
  assert.equal(res.cues[0].text, 'Hello neon world');
  assert.equal(res.cues[0].startMs, 1200);
  assert.equal(res.cues[1].startMs, 5400);
});

test('extractEmbeddedAudioLyrics parses FLAC Vorbis comments', () => {
  const flac = makeFlacWithVorbisComments([
    'TITLE=Starlight',
    'ARTIST=Muse',
    'LYRICS=[00:08.00] Far away\n[00:12.00] This ship is taking me far away',
  ]);
  const res = extractEmbeddedAudioLyrics(flac);
  assert.ok(res);
  assert.equal(res.found, true);
  assert.equal(res.synced, true);
  assert.equal(res.title, 'Starlight');
  assert.equal(res.artist, 'Muse');
  assert.equal(res.cues.length, 2);
});

test('cleanTrackMetadataForLookup strips video noise and splits Artist - Title', () => {
  const a = cleanTrackMetadataForLookup(
    '02 - Daft Punk - Instant Crush (Official Video) [a5uQMwRMHcs].mp3',
    'Local Track'
  );
  assert.equal(a.artist, 'Daft Punk');
  assert.equal(a.title, 'Instant Crush');

  const b = cleanTrackMetadataForLookup('Blinding Lights (Official Audio)', 'The Weeknd');
  assert.equal(b.artist, 'The Weeknd');
  assert.equal(b.title, 'Blinding Lights');
});

test('fetchLyricsFromLrclib prefers synced lyrics and falls back to /api/search', async () => {
  const calls = [];
  const mockFetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/api/get?')) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => [
        {
          trackName: 'Blinding Lights',
          artistName: 'The Weeknd',
          duration: 200,
          plainLyrics: 'Plain only line',
          syncedLyrics: '',
        },
        {
          trackName: 'Blinding Lights',
          artistName: 'The Weeknd',
          duration: 201,
          syncedLyrics: '[00:13.00] I been tryna call\n[00:16.50] I been on my own for long enough',
        },
      ],
    };
  };

  const res = await fetchLyricsFromLrclib(
    { title: 'Blinding Lights (Official Video)', artist: 'The Weeknd', durationSec: 200 },
    mockFetch
  );
  assert.ok(res);
  assert.equal(res.found, true);
  assert.equal(res.synced, true);
  assert.equal(res.timingSource, 'lrclib');
  assert.equal(res.cues.length, 2);
  assert.equal(res.cues[0].startMs, 13000);
  assert.equal(calls.length, 2);
});

test('resolveLocalTrackLyrics uses LRCLIB when no local file is provided', async () => {
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      trackName: 'Numb',
      artistName: 'Linkin Park',
      duration: 185,
      syncedLyrics: '[00:10.00] I am tired of being what you want me to be',
    }),
  });
  const res = await resolveLocalTrackLyrics(
    { title: 'Numb', artist: 'Linkin Park', durationSec: 185 },
    mockFetch
  );
  assert.ok(res);
  assert.equal(res.found, true);
  assert.equal(res.synced, true);
  assert.equal(res.cues.length, 1);
  assert.equal(res.cues[0].startMs, 10000);
});
