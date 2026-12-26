import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/screens/driving_mode_screen.dart';
import 'package:lyricstage_mobile/services/auto_dj.dart';
import 'package:lyricstage_mobile/services/library_repo.dart';
import 'package:lyricstage_mobile/services/lyrics_fetcher.dart';
import 'package:lyricstage_mobile/services/player_controller.dart';

void main() {
  group('v2.7.0 multi-DB lyric lookup (YouTube metadata, NetEase & Lyrics.ovh)', () {
    test('cleanTrackMetadataForLookup strips VEVO, Topic & record labels and splits Artist - Title', () {
      final vevo = LyricsFetcher.cleanTrackMetadataForLookup(
        "Drake - God's Plan (Official Video)",
        'DrakeVEVO',
      );
      expect(vevo.artist, 'Drake');
      expect(vevo.title, "God's Plan");

      final label = LyricsFetcher.cleanTrackMetadataForLookup(
        'Coldplay - Yellow (Official Music Video) | 4K',
        'Atlantic Records',
      );
      expect(label.artist, 'Coldplay');
      expect(label.title, 'Yellow');

      final topic = LyricsFetcher.cleanTrackMetadataForLookup(
        'Blinding Lights',
        'The Weeknd - Topic',
      );
      expect(topic.artist, 'The Weeknd');
      expect(topic.title, 'Blinding Lights');
    });

    test('resolveLocalTrackLyrics falls back to NetEase synced LRC when LRCLIB misses', () async {
      final mock = MockClient((req) async {
        final u = req.url.toString();
        if (u.contains('lrclib.net')) {
          return http.Response('{}', 404);
        }
        if (u.contains('music.163.com/api/search/get')) {
          return http.Response(
            jsonEncode({
              'result': {
                'songs': [
                  {
                    'id': 554433,
                    'name': 'Skyfall',
                    'duration': 286000,
                    'artists': [
                      {'name': 'Adele'},
                    ],
                  },
                ],
              },
            }),
            200,
          );
        }
        if (u.contains('music.163.com/api/song/lyric')) {
          return http.Response(
            jsonEncode({
              'lrc': {
                'lyric':
                    '[00:01.00] 作词 : Adele\n[00:12.00] This is the end\n[00:17.50] Hold your breath and count to ten\n[00:23.00] Feel the Earth move and then',
              },
            }),
            200,
            headers: const {'content-type': 'application/json; charset=utf-8'},
          );
        }
        return http.Response('', 404);
      });

      final res = await LyricsFetcher.resolveLocalTrackLyrics(
        title: 'Adele - Skyfall (Official Video)',
        artist: 'AdeleVEVO',
        durationSec: 286,
        client: mock,
      );
      expect(res, isNotNull);
      expect(res!.found, isTrue);
      expect(res.synced, isTrue);
      expect(res.source, 'netease');
      expect(res.cues.length, 3);
      expect(res.cues.first.text, 'This is the end');
    });

    test('fetchLyricsFromLyricsOvh strips boilerplate and returns plain verified lyrics', () async {
      final mock = MockClient((req) async {
        if (req.url.toString().contains('api.lyrics.ovh/v1/')) {
          return http.Response(
            jsonEncode({
              'lyrics':
                  'Paroles de la chanson Halo\nRemember those walls I built\nWell baby they are tumbling down\nAnd they did not even put up a fight\nThey did not even make a sound',
            }),
            200,
          );
        }
        return http.Response('', 404);
      });
      final res = await LyricsFetcher.fetchLyricsFromLyricsOvh(
        title: 'Halo',
        artist: 'Beyonce',
        durationSec: 220,
        client: mock,
      );
      expect(res, isNotNull);
      expect(res!.found, isTrue);
      expect(res.synced, isFalse);
      expect(res.source, 'lyrics-ovh');
      expect(res.rawLyrics.contains('Paroles'), isFalse);
      expect(res.cues.length, 4);
    });
  });

  group('v2.7.0 Auto-DJ Radio & Smart Outro Silence Trim', () {
    test('pickNextTracks ranks mood + BPM + unplayed matches first', () {
      const cur = SongRecord(
        id: 'cur',
        source: 'local',
        title: 'Current Track',
        artist: 'Artist A',
        bpm: 120,
        sourceLanguage: 'en',
        styleTags: 'synthwave, night',
        mood: {'id': 'neon', 'energy': 0.8},
        createdAt: 1000,
        updatedAt: 1000,
      );
      const best = SongRecord(
        id: 'best',
        source: 'local',
        title: 'Best Match',
        artist: 'Artist B',
        bpm: 123,
        sourceLanguage: 'en',
        styleTags: 'synthwave',
        localAudioFile: 'audio.mp3',
        mood: {'id': 'neon', 'energy': 0.82},
        createdAt: 1000,
        updatedAt: 1000,
      );
      const recent = SongRecord(
        id: 'recent',
        source: 'local',
        title: 'Played Just Now',
        artist: 'Artist C',
        bpm: 120,
        sourceLanguage: 'en',
        localAudioFile: 'audio.mp3',
        mood: {'id': 'neon', 'energy': 0.8},
        createdAt: 1000,
        updatedAt: 1000,
      );
      const mismatch = SongRecord(
        id: 'slow',
        source: 'local',
        title: 'Slow Acoustic',
        artist: 'Artist D',
        bpm: 65,
        sourceLanguage: 'ja',
        mood: {'id': 'acoustic', 'energy': 0.2},
        createdAt: 1000,
        updatedAt: 1000,
      );

      final picks = AutoDj.pickNextTracks(
        currentSong: cur,
        library: const [cur, mismatch, recent, best],
        recentIds: const ['recent'],
        count: 2,
      );
      expect(picks.first, 'best');
      expect(picks.contains('cur'), isFalse);
    });

    test('computeSmartOutroStartSec trims dead outro silence while protecting vocals', () {
      const deadOutro = SongRecord(
        id: 's1',
        source: 'local',
        title: 'Long Outro',
        durationSec: 185,
        createdAt: 1000,
        updatedAt: 1000,
        cues: [
          LyricCue(id: 0, text: 'Line 1', startMs: 10000, endMs: 14000),
          LyricCue(id: 1, text: 'Line 2', startMs: 80000, endMs: 88000),
          LyricCue(id: 2, text: 'Final line', startMs: 150000, endMs: 160000),
        ],
      );
      expect(AutoDj.computeSmartOutroStartSec(deadOutro, 185), 162.6);

      const vocalEnd = SongRecord(
        id: 's2',
        source: 'local',
        title: 'Full Vocal Ending',
        durationSec: 185,
        createdAt: 1000,
        updatedAt: 1000,
        cues: [
          LyricCue(id: 0, text: 'Line 1', startMs: 10000, endMs: 14000),
          LyricCue(id: 1, text: 'Line 2', startMs: 80000, endMs: 88000),
          LyricCue(id: 2, text: 'Final note', startMs: 174000, endMs: 181000),
        ],
      );
      expect(AutoDj.computeSmartOutroStartSec(vocalEnd, 185), isNull);
    });
  });

  group('v2.7.0 Driving Mode widget', () {
    testWidgets('renders Driving Mode HUD and giant centered lyrics without crashing', (tester) async {
      final repo = LibraryRepository();
      final player = PlayerController(repo);

      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.dark(),
          home: DrivingModeScreen(player: player),
        ),
      );
      expect(find.text('DRIVING MODE'), findsOneWidget);
      expect(find.text('Auto-DJ'), findsOneWidget);
      await tester.pumpWidget(const SizedBox.shrink());
      player.dispose();
    });
  });
}
