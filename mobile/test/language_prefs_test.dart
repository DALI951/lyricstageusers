import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/services/library_repo.dart';
import 'package:lyricstage_mobile/services/media_importer.dart';
import 'package:lyricstage_mobile/services/sync_manager.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  test('auto-translate defaults to OFF and resolves target languages', () async {
    SharedPreferences.setMockInitialValues({});
    final dir = await Directory.systemTemp.createTemp('ls_lang_test_');
    try {
      final repo = LibraryRepository();
      await repo.init(customRootDir: dir);
      final sync = SyncManager(repo);

      expect(sync.autoTranslateOnImport, isFalse);
      expect(sync.defaultDisplayTrack, 'original');
      expect(sync.autoTranslateLang, 'en');

      expect(SyncManager.resolveAutoTranslateSpec('en').trackKey, 'english');
      expect(SyncManager.resolveAutoTranslateSpec('phonetic').trackKey, 'phonetic');
      final fr = SyncManager.resolveAutoTranslateSpec('fr');
      expect(fr.trackKey, 'lang:fr');
      expect(fr.mode, 'translate');
      expect(fr.label, 'French');
    } finally {
      await dir.delete(recursive: true);
    }
  });

  test('resolvePreferredTrackForSong picks cached default track and falls back cleanly', () async {
    SharedPreferences.setMockInitialValues({});
    final dir = await Directory.systemTemp.createTemp('ls_pref_test_');
    try {
      final repo = LibraryRepository();
      await repo.init(customRootDir: dir);
      final sync = SyncManager(repo);

      final song = SongRecord(
        id: 's1',
        source: 'paste',
        title: 'Test Song',
        cues: const [
          LyricCue(id: 0, text: 'Bonjour', startMs: 0, endMs: 2000),
          LyricCue(id: 1, text: 'Le monde', startMs: 2000, endMs: 4000),
        ],
        tracks: const {
          'english': {'0': 'Hello', '1': 'The world'},
        },
        createdAt: 1,
        updatedAt: 1,
      );

      // Default is original
      expect(sync.resolvePreferredTrackForSong(song), 'original');

      // Switch default to English (cached -> returns english)
      await sync.saveLanguagePrefs(defaultTrack: 'english');
      expect(sync.resolvePreferredTrackForSong(song), 'english');

      // Switch default to French (uncached -> falls back cleanly to original)
      await sync.saveLanguagePrefs(defaultTrack: 'lang:fr');
      expect(sync.resolvePreferredTrackForSong(song), 'original');

      // Optional auto-translate does nothing when disabled
      final untouched = await MediaImporter.maybeAutoTranslateSong(
        song: song,
        repo: repo,
        enabled: false,
        targetLang: 'fr',
        apiKey: 'fake-key',
      );
      expect(untouched.tracks.containsKey('lang:fr'), isFalse);
    } finally {
      await dir.delete(recursive: true);
    }
  });
}
