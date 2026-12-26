import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/services/gemini_client.dart';
import 'package:lyricstage_mobile/services/lyrics_engine.dart';
import 'package:lyricstage_mobile/widgets/notes_stage.dart';

void main() {
  test('NoteCue & SongRecord round-trip musical notes, key & instrumental flags', () {
    final song = SongRecord(
      id: 'song_inst',
      source: 'local',
      title: 'Nocturne in E Minor',
      artist: 'Piano Studio',
      cues: const [],
      noteCues: const [
        NoteCue(
          id: 0,
          startMs: 1200,
          endMs: 5200,
          notes: ['E4', 'G4', 'B4', 'E5'],
          chord: 'Em',
          instrument: 'Piano',
          section: 'Intro',
          intensity: 'soft',
          motif: 'Gentle arpeggio',
        ),
      ],
      musicalKey: 'E minor',
      isInstrumental: true,
      notesModel: 'gemini-helium',
      notesUpdatedAt: 1735240000000,
      timingSource: 'ai-instrumental',
      lyricsEngineVersion: LyricsEngine.currentVersion,
      lyricsOrigin: 'ai:instrumental',
      createdAt: 1735240000000,
      updatedAt: 1735240000000,
    );

    final json = song.toPortableJson();
    final decoded = SongRecord.fromJson(json);

    expect(decoded.isInstrumental, isTrue);
    expect(decoded.musicalKey, 'E minor');
    expect(decoded.noteCues.length, 1);
    expect(decoded.noteCues.first.chord, 'Em');
    expect(decoded.noteCues.first.notes, ['E4', 'G4', 'B4', 'E5']);
    expect(decoded.notesModel, 'gemini-helium');
    expect(LyricsEngine.formatOriginLabel(decoded), 'AI Instrumental Notes');
  });

  test('GeminiClient.normalizeNoteCues cleans pitch notation and clamps overlaps', () {
    final normalized = GeminiClient.normalizeNoteCues([
      {
        'startMs': 6000,
        'endMs': 9500,
        'notes': ['a4', 'c#5', 'bad-note', 'e5'],
        'chord': 'Am7',
        'instrument': 'Guitar',
      },
      {
        'startMs': 1000,
        'endMs': 7000,
        'notes': ['e4', 'g4', 'b4'],
        'chord': 'Em',
        'instrument': 'Piano',
      },
      {
        'startMs': 2000,
        'endMs': 3000,
        'notes': [],
        'chord': '',
        'motif': '',
      },
    ]);

    expect(normalized.length, 2);
    expect(normalized[0].chord, 'Em');
    expect(normalized[0].endMs, 6000);
    expect(normalized[1].notes, ['A4', 'C#5', 'E5']);
  });

  test('findActiveNoteIndex & pitchToMidi track live melody playback accurately', () {
    expect(pitchToMidi('C4'), 60);
    expect(pitchToMidi('A4'), 69);
    expect(pitchToMidi('C#5'), 73);
    expect(pitchToMidi('Bb3'), 58);

    const notes = [
      NoteCue(id: 0, startMs: 1000, endMs: 4000, notes: ['C4', 'E4'], chord: 'C'),
      NoteCue(id: 1, startMs: 5000, endMs: 9000, notes: ['G4', 'B4'], chord: 'G'),
    ];
    expect(findActiveNoteIndex(notes, 400), (activeIdx: -1, nextIdx: 0));
    expect(findActiveNoteIndex(notes, 960), (activeIdx: 0, nextIdx: 1));
    expect(findActiveNoteIndex(notes, 2500), (activeIdx: 0, nextIdx: 1));
    expect(findActiveNoteIndex(notes, 4500), (activeIdx: -1, nextIdx: 1));
    expect(findActiveNoteIndex(notes, 6500), (activeIdx: 1, nextIdx: -1));
  });
}
