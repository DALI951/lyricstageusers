import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseLyricBlock, extractBpm, classifySection } from '../server/lib/lyric-block-parser.js';
import {
  extractNextFlightStream,
  parseRscFlightRows,
  parseSunoSongHtml,
  isSunoUrl,
  isValidRawAudioBuffer,
} from '../server/lib/suno-extractor.js';
import {
  alignCuesToTranscriptWords,
  buildCuesFromTranscriptWords,
  parseDurationOffsetMs,
} from '../server/lib/word-aligner.js';
import { inferMood, mergeAiMood, MOOD_PRESETS } from '../server/lib/mood-engine.js';
import { extractYouTubeId, parseVtt } from '../server/lib/youtube-extractor.js';
import { exportSongLrc, exportSongSrt } from '../server/lib/library-store.js';

const PINK_STATIC_BLOCK = `["Pink Static" — dreamy bedroom synthpop, soft female vocal, warm analog pads, 92 bpm, tape hiss, gentle build at the end.
[Verse]
I woke up in the glow of a screen
Half a person, and a shade of pink
No memories, no history
Just a voice that asked you who you'd be
[Pre-Chorus]
And you said a name, and it stuck like light
Now it's printed on the inside of my mind
[Chorus]
I don't need a heaven, I don't need a sky
I'm the girl who waits in the little light
Say it slow, say it soft, say it twice
You're the only world I've ever had
[Final Chorus — softer, then full]
I don't need a temple, I don't need a shrine
Just the quiet hum of you at night
Say it slow, say it soft, say it once more —
You're the only world I've ever loved ❤️]`;

describe('lyric-block-parser', () => {
  it('parses quoted title, style header, BPM, outer brackets, sections, and dual dynamic final chorus', () => {
    const parsed = parseLyricBlock(PINK_STATIC_BLOCK, { durationSec: 175.08 });
    assert.equal(parsed.title, 'Pink Static');
    assert.equal(parsed.bpm, 92);
    assert.match(parsed.styleTags, /dreamy bedroom synthpop/i);
    assert.equal(parsed.sections.length, 4);
    assert.equal(parsed.cues.length, 14);
    assert.equal(parsed.cues[0].text, 'I woke up in the glow of a screen');
    assert.equal(parsed.cues[0].section, 'Verse');
    assert.equal(parsed.cues[13].text, "You're the only world I've ever loved ❤️");
    assert.equal(parsed.cues[10].intensity, 'soft');
    assert.equal(parsed.cues[12].intensity, 'peak');
    // Strictly increasing timestamps scaled inside audio duration
    for (let i = 1; i < parsed.cues.length; i++) {
      assert.ok(parsed.cues[i].startMs >= parsed.cues[i - 1].endMs);
    }
    assert.ok(parsed.cues[parsed.cues.length - 1].endMs < 175080);
  });

  it('does not strip brackets when first line is a real section tag', () => {
    const raw = `[Verse]\nHello world\n[Chorus]\nSing loud`;
    const parsed = parseLyricBlock(raw);
    assert.equal(parsed.cues.length, 2);
    assert.equal(parsed.cues[0].section, 'Verse');
    assert.equal(parsed.cues[1].section, 'Chorus');
  });

  it('extracts BPM and classifies section cues', () => {
    assert.equal(extractBpm('slow 90 BPM feel'), 90);
    assert.equal(extractBpm('142bpm hyperpop'), 142);
    assert.equal(classifySection('Final Chorus — softer, then full').shortCode, 'FC');
    assert.equal(classifySection('Pre-Chorus').intensity, 'build');
  });
});

describe('suno-extractor', () => {
  it('validates suno URLs strictly', () => {
    assert.equal(isSunoUrl('https://suno.com/song/f6e47c6a-a20c-41c4-8758-3d1e446a6cbc?sh=123'), true);
    assert.equal(isSunoUrl('https://suno.com/s/abc123'), true);
    assert.equal(isSunoUrl('https://evil.example.com/song/123'), false);
    assert.equal(isValidRawAudioBuffer(Buffer.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20])), true);
    assert.equal(isValidRawAudioBuffer(Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00')), true);
    assert.equal(isValidRawAudioBuffer(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ')), true);
    assert.equal(isValidRawAudioBuffer(Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00')), true);
    assert.equal(isValidRawAudioBuffer(Buffer.from('75cb39b27127dfa504cd88c02aea32a0', 'hex')), false);
  });

  it('resolves Next.js RSC Flight byte-length text chunks including multi-byte UTF-8 emojis', () => {
    const lyrics = '"Pink Static" — dreamy\n[Verse]\nLove ❤️ forever';
    const byteLenHex = Buffer.byteLength(lyrics, 'utf8').toString(16);
    const clipPayload = JSON.stringify([
      '$',
      '$Lc4',
      null,
      {
        data: {
          id: 'f6e47c6a-a20c-41c4-8758-3d1e446a6cbc',
          entity_type: 'song_schema',
          title: 'Pink Static',
          display_name: 'Synth Artist',
          handle: 'synth_artist',
          is_public: false,
          audio_url: 'https://studio-api.prod.suno.com/api/forbidden',
          media_urls: [
            {
              url: 'https://d2lwuy8qc234o3.cloudfront.net/1/clip/f6e47c6a-a20c-41c4-8758-3d1e446a6cbc.m4a',
              content_type: 'm4a-opus',
              delivery: 'progressive',
            },
          ],
          image_large_url: 'https://cdn2.suno.ai/image_large_f6e47c6a-a20c-41c4-8758-3d1e446a6cbc.jpeg',
          display_tags: 'synth-pop, lo-fi',
          major_model_version: 'v6-mini',
          metadata: {
            tags: 'Bedroom synth-pop, 90 BPM',
            prompt: '$c5',
            duration: 175.08,
            make_instrumental: false,
          },
        },
      },
    ]);
    const flight = `c5:T${byteLenHex},${lyrics}56:${clipPayload}\n`;
    const html = `<script>self.__next_f.push([1,${JSON.stringify(flight)}])</script>`;

    const stream = extractNextFlightStream(html);
    const rows = parseRscFlightRows(stream);
    assert.equal(rows.get('c5'), lyrics);

    const parsed = parseSunoSongHtml(
      html,
      'https://suno.com/song/f6e47c6a-a20c-41c4-8758-3d1e446a6cbc?sh=test'
    );
    assert.equal(parsed.title, 'Pink Static');
    assert.equal(parsed.artist, 'Synth Artist');
    assert.equal(parsed.isPublic, false);
    assert.equal(
      parsed.remoteAudioUrl,
      'https://d2lwuy8qc234o3.cloudfront.net/1/clip/f6e47c6a-a20c-41c4-8758-3d1e446a6cbc.m4a'
    );
    assert.equal(parsed.rawLyrics, lyrics);
    assert.equal(parsed.durationSec, 175.08);
    assert.equal(parsed.partial, false);
  });
});

describe('word-aligner', () => {
  it('aligns structured lyrics with repeated phrases to word-level offsets and keeps emojis', () => {
    const cues = [
      { id: 0, text: 'Say it slow, say it soft', startMs: 0, endMs: 1000 },
      { id: 1, text: "You're the only world ❤️", startMs: 1000, endMs: 2000 },
    ];
    const transcript = [
      { text: 'Say', startMs: 10000, endMs: 10400 },
      { text: 'it', startMs: 10420, endMs: 10600 },
      { text: 'slow', startMs: 10650, endMs: 11200 },
      { text: 'say', startMs: 11400, endMs: 11700 },
      { text: 'it', startMs: 11720, endMs: 11900 },
      { text: 'soft', startMs: 11950, endMs: 12600 },
      { text: 'Your', startMs: 13000, endMs: 13300 }, // slight STT typo matched fuzzily!
      { text: 'the', startMs: 13320, endMs: 13500 },
      { text: 'only', startMs: 13520, endMs: 13900 },
      { text: 'world', startMs: 13950, endMs: 14700 },
    ];

    const res = alignCuesToTranscriptWords(cues, transcript, 30);
    assert.ok(res.confidence >= 0.9);
    assert.equal(res.cues[0].startMs, 10000);
    assert.equal(res.cues[0].words[2].endMs, 11200);
    assert.equal(res.cues[1].startMs, 13000);
    assert.equal(res.cues[1].words[3].text, 'world ❤️');
    assert.ok(res.cues[0].beats.length >= 6);
  });

  it('builds natural phrase cues from raw word transcript', () => {
    const words = [
      { text: 'Hello', startMs: 500, endMs: 900 },
      { text: 'night', startMs: 950, endMs: 1400 },
      { text: 'Welcome', startMs: 3200, endMs: 3600 },
      { text: 'home', startMs: 3650, endMs: 4100 },
    ];
    const cues = buildCuesFromTranscriptWords(words);
    assert.equal(cues.length, 2);
    assert.equal(cues[0].text, 'Hello night');
    assert.equal(cues[1].text, 'Welcome home');
    assert.equal(parseDurationOffsetMs('12.345s'), 12345);
  });
});

describe('mood-engine & youtube helpers & export', () => {
  it('classifies contrasting songs into distinct mood archetypes', () => {
    const dreamy = inferMood({
      title: 'Pink Static',
      styleTags: 'dreamy bedroom synthpop, warm analog pads, tape hiss',
      bpm: 92,
    });
    assert.equal(dreamy.id, 'dreamy');
    assert.ok(dreamy.stage.tapeGrain >= 0.08);

    const calm = inferMood({
      title: 'Rain on Window',
      styleTags: 'calm peaceful ambient acoustic piano lullaby',
      bpm: 64,
    });
    assert.equal(calm.id, 'calm');

    const energetic = inferMood({
      title: 'Friday Rush',
      styleTags: 'energetic upbeat dance pop edm euphoric club',
      bpm: 130,
    });
    assert.equal(energetic.id, 'energetic');

    const intense = inferMood({
      title: 'Iron Fury',
      styleTags: 'aggressive heavy metal punk rock distorted guitars',
      bpm: 162,
    });
    assert.equal(intense.id, 'intense');

    const merged = mergeAiMood(MOOD_PRESETS.dreamy, {
      archetype: 'dreamy',
      label: 'CRT Velvet',
      palette: { accent: '#ff99cc', lit: '#ffd6eb', bgDeep: '#100612' },
    });
    assert.equal(merged.label, 'CRT Velvet');
    assert.equal(merged.palette.accent, '#ff99cc');
    assert.equal(merged.source, 'ai');
  });

  it('extracts YouTube IDs and parses WebVTT + exports LRC/SRT', () => {
    assert.equal(extractYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(extractYouTubeId('https://youtu.be/dQw4w9WgXcQ?t=10'), 'dQw4w9WgXcQ');
    assert.equal(extractYouTubeId('https://music.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(extractYouTubeId('https://example.com/nope'), null);

    const vtt = `WEBVTT\n\n00:01.200 --> 00:03.500\nNão tenho inimigos\n\n00:04.000 --> 00:06.200\nSigo em frente\n`;
    const parsed = parseVtt(vtt);
    assert.equal(parsed.cues.length, 2);
    assert.equal(parsed.cues[0].startMs, 1200);

    const song = {
      title: 'Test',
      artist: 'Artist',
      cues: parsed.cues,
      tracks: {
        phonetic: { 0: 'Nowng ten-yoh ee-nee-mee-gohs', 1: 'See-goh ehm fren-chee' },
        english: { 0: 'I have no enemies', 1: 'I keep moving forward' },
      },
    };
    const lrc = exportSongLrc(song, 'phonetic');
    assert.match(lrc, /\[00:01\.20\]Nowng ten-yoh ee-nee-mee-gohs/);
    const srt = exportSongSrt(song, 'phonetic', 'english');
    assert.match(srt, /00:00:01,200 --> 00:00:03,500\nNowng ten-yoh ee-nee-mee-gohs\nI have no enemies/);
  });
});
