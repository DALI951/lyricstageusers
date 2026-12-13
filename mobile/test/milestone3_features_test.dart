import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:lyricstage_mobile/services/lyrics_fetcher.dart';
import 'package:lyricstage_mobile/services/player_controller.dart';

Uint8List _synchsafe32(int n) => Uint8List.fromList([
      (n >> 21) & 0x7f,
      (n >> 14) & 0x7f,
      (n >> 7) & 0x7f,
      n & 0x7f,
    ]);

Uint8List _u32be(int n) => Uint8List.fromList([
      (n >> 24) & 0xff,
      (n >> 16) & 0xff,
      (n >> 8) & 0xff,
      n & 0xff,
    ]);

Uint8List _u32le(int n) => Uint8List.fromList([
      n & 0xff,
      (n >> 8) & 0xff,
      (n >> 16) & 0xff,
      (n >> 24) & 0xff,
    ]);

Uint8List _concat(List<List<int>> parts) {
  final out = BytesBuilder();
  for (final p in parts) {
    out.add(p);
  }
  return out.toBytes();
}

Uint8List _id3v23Frame(String id, List<int> payload) => _concat([
      latin1.encode(id),
      _u32be(payload.length),
      [0, 0],
      payload,
    ]);

Uint8List _id3v24Frame(String id, List<int> payload) => _concat([
      latin1.encode(id),
      _synchsafe32(payload.length),
      [0, 0],
      payload,
    ]);

Uint8List _wrapId3(int major, List<Uint8List> frames) {
  final body = _concat(frames);
  return _concat([
    latin1.encode('ID3'),
    [major, 0, 0],
    _synchsafe32(body.length),
    body,
  ]);
}

void main() {
  group('LyricsFetcher — LRC & embedded audio tags', () {
    test('parseLrcContent handles metadata, offset, multi-timestamps, and word tags', () {
      const lrc = '''
[ti:Neon Echo]
[ar:Synth Artist]
[offset:500]
[00:02.00][00:12.00] Echo in the night
[00:06.00] <00:06.00>Glow <00:07.00>forever
''';
      final parsed = LyricsFetcher.parseLrcContent(lrc);
      expect(parsed.title, 'Neon Echo');
      expect(parsed.artist, 'Synth Artist');
      expect(parsed.cues.length, 3);
      expect(parsed.cues[0].startMs, 2500);
      expect(parsed.cues[0].text, 'Echo in the night');
      expect(parsed.cues[1].startMs, 6500);
      expect(parsed.cues[1].words?.length, 2);
      expect(parsed.cues[1].words![0].text, 'Glow');
      expect(parsed.cues[2].startMs, 12500);
    });

    test('extractEmbeddedAudioLyrics reads ID3v2.3 USLT with embedded LRC & tags', () {
      final tit2 = _id3v23Frame('TIT2', [3, ...utf8.encode('Nightcall')]);
      final tpe1 = _id3v23Frame('TPE1', [3, ...utf8.encode('Kavinsky')]);
      final uslt = _id3v23Frame('USLT', [
        3,
        ...latin1.encode('eng'),
        0,
        ...utf8.encode('[00:05.00] Giving you a nightcall\n[00:09.50] To tell you how I feel'),
      ]);
      final bytes = _wrapId3(3, [tit2, tpe1, uslt]);

      final res = LyricsFetcher.extractEmbeddedAudioLyrics(bytes);
      expect(res, isNotNull);
      expect(res!.found, isTrue);
      expect(res.synced, isTrue);
      expect(res.timingSource, 'id3-synced');
      expect(res.title, 'Nightcall');
      expect(res.artist, 'Kavinsky');
      expect(res.cues.length, 2);
      expect(res.cues[0].startMs, 5000);
    });

    test('extractEmbeddedAudioLyrics reads ID3v2.4 SYLT cues', () {
      final sylt = _id3v24Frame('SYLT', [
        3,
        ...latin1.encode('eng'),
        2,
        1,
        0,
        ...utf8.encode('Line one'),
        0,
        ..._u32be(1500),
        ...utf8.encode('Line two'),
        0,
        ..._u32be(4800),
      ]);
      final res = LyricsFetcher.extractEmbeddedAudioLyrics(_wrapId3(4, [sylt]));
      expect(res, isNotNull);
      expect(res!.synced, isTrue);
      expect(res.source, 'id3-sylt');
      expect(res.cues.length, 2);
      expect(res.cues[0].text, 'Line one');
      expect(res.cues[0].startMs, 1500);
      expect(res.cues[1].startMs, 4800);
    });

    test('extractEmbeddedAudioLyrics reads FLAC Vorbis comments', () {
      final comments = [
        'TITLE=Digital Love',
        'ARTIST=Daft Punk',
        'LYRICS=[00:03.00] Last night I had a dream about you',
      ];
      final vendor = utf8.encode('test');
      final bodyParts = <List<int>>[
        _u32le(vendor.length),
        vendor,
        _u32le(comments.length),
      ];
      for (final c in comments) {
        final b = utf8.encode(c);
        bodyParts.add(_u32le(b.length));
        bodyParts.add(b);
      }
      final body = _concat(bodyParts);
      final flac = _concat([
        latin1.encode('fLaC'),
        [
          0x80 | 4,
          (body.length >> 16) & 0xff,
          (body.length >> 8) & 0xff,
          body.length & 0xff,
        ],
        body,
      ]);

      final res = LyricsFetcher.extractEmbeddedAudioLyrics(flac);
      expect(res, isNotNull);
      expect(res!.found, isTrue);
      expect(res.synced, isTrue);
      expect(res.title, 'Digital Love');
      expect(res.artist, 'Daft Punk');
      expect(res.cues.length, 1);
    });

    test('cleanTrackMetadataForLookup strips video tags and splits Artist - Title', () {
      final c = LyricsFetcher.cleanTrackMetadataForLookup(
        '01. Coldplay - Viva La Vida (Official Video) [dvgZkm1xWPE].mp3',
        'Local Track',
      );
      expect(c.artist, 'Coldplay');
      expect(c.title, 'Viva La Vida');
    });

    test('fetchLyricsFromLrclib falls back to search and prefers synced result', () async {
      final mockClient = MockClient((req) async {
        if (req.url.path.endsWith('/get')) {
          return http.Response('Not Found', 404);
        }
        return http.Response(
          jsonEncode([
            {
              'trackName': 'Viva La Vida',
              'artistName': 'Coldplay',
              'duration': 242,
              'plainLyrics': 'I used to rule the world',
              'syncedLyrics': '',
            },
            {
              'trackName': 'Viva La Vida',
              'artistName': 'Coldplay',
              'duration': 242,
              'syncedLyrics': '[00:14.00] I used to rule the world\n[00:18.00] Seas would rise',
            },
          ]),
          200,
        );
      });

      final res = await LyricsFetcher.fetchLyricsFromLrclib(
        title: 'Viva La Vida (Official Video)',
        artist: 'Coldplay',
        durationSec: 242,
        client: mockClient,
      );
      expect(res, isNotNull);
      expect(res!.found, isTrue);
      expect(res.synced, isTrue);
      expect(res.timingSource, 'lrclib');
      expect(res.cues.length, 2);
      expect(res.cues.first.startMs, 14000);
    });
  });

  group('PlayerController — Practice Tools math', () {
    test('pitchFactorForSemitones computes equal-temperament ratio & clamps -6..+6', () {
      expect(PlayerController.pitchFactorForSemitones(0), closeTo(1.0, 1e-9));
      expect(PlayerController.pitchFactorForSemitones(6), closeTo(sqrt(2), 1e-6));
      expect(PlayerController.pitchFactorForSemitones(12), closeTo(sqrt(2), 1e-6));
      expect(PlayerController.pitchFactorForSemitones(-6), closeTo(1 / sqrt(2), 1e-6));
      expect(PlayerController.pitchFactorForSemitones(-12), closeTo(1 / sqrt(2), 1e-6));
    });
  });
}
