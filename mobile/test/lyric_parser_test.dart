import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/services/lyric_parser.dart';

/// The phone now accepts pasted lyric blocks exactly like the PC app, so the
/// parser has to detect the header, sections, BPM and produce ordered cues.
void main() {
  const block = '''
"Pink Static" — dreamy bedroom synthpop, soft female vocal, 92 bpm
[Verse]
I woke up in the glow of a screen
Static in my lungs, a pastel dream
[Chorus]
Sing it back, sing it back to me
''';

  test('detects title, style and bpm from the header line', () {
    final p = parseLyricBlock(block);
    expect(p.title, 'Pink Static');
    expect(p.styleTags.toLowerCase(), contains('dreamy bedroom synthpop'));
    expect(p.bpm, 92);
  });

  test('keeps every lyric line and its section label', () {
    final p = parseLyricBlock(block);
    expect(p.cues.length, 3);
    expect(p.cues.first.text, 'I woke up in the glow of a screen');
    expect(p.cues.first.section, 'Verse');
    expect(p.cues.last.section, 'Chorus');
  });

  test('cues are ordered, non-empty and inside the song duration', () {
    final p = parseLyricBlock(block, durationSec: 120);
    for (var i = 0; i < p.cues.length; i++) {
      final c = p.cues[i];
      expect(c.endMs, greaterThan(c.startMs));
      if (i > 0) {
        expect(c.startMs, greaterThanOrEqualTo(p.cues[i - 1].endMs - 1));
      }
      expect(c.endMs, lessThanOrEqualTo(120000));
    }
  });

  test('title/artist overrides win over detection', () {
    final p = parseLyricBlock(block, title: 'My Take', artist: 'Demo Artist');
    expect(p.title, 'My Take');
    expect(p.artist, 'Demo Artist');
  });

  test('plain lyrics without a header still become cues', () {
    final p = parseLyricBlock('first line\nsecond line\nthird line');
    expect(p.cues.length, 3);
    expect(p.title, isNotEmpty);
    expect(p.rawLyrics, contains('second line'));
  });

  test('Title: / Artist: prefixed blocks are understood', () {
    final p = parseLyricBlock('Title: Neon Rain\nArtist: Demo Artist\n[Verse]\nso cold');
    expect(p.title, 'Neon Rain');
    expect(p.artist, 'Demo Artist');
  });

  test('an empty block produces no cues but never throws', () {
    final p = parseLyricBlock('');
    expect(p.cues, isEmpty);
    expect(p.durationSec, 0);
  });

  group('detectSongLink', () {
    test('routes suno.com links', () {
      final l = detectSongLink('https://suno.com/song/abc-123');
      expect(l?.kind, 'suno');
    });

    test('routes youtu.be short links', () {
      final l = detectSongLink('https://youtu.be/dQw4w9WgXcQ');
      expect(l?.kind, 'youtube');
    });

    test('ignores plain lyrics text', () {
      expect(detectSongLink('[Verse]\nI woke up in the glow'), isNull);
    });
  });
}
