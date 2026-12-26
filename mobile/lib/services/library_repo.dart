import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'package:flutter/foundation.dart';
import 'package:path_provider/path_provider.dart';
import '../models/song.dart';

import 'lyrics_engine.dart';

const Map<String, int> _timingRank = {
  'ai-word': 6,
  'manual': 5,
  'yt-karaoke': 5,
  'id3-synced': 5,
  'lrclib': 4,
  'netease': 4,
  'yt-cc': 4,
  'ai-hybrid': 4,
  'ai-line': 3,
  'yt-asr': 3,
  'ai-youtube': 2,
  'bpm': 1,
  'none': 0,
};

class MergeResult {
  final bool changed;
  final int added;
  final int updated;
  final int deleted;
  const MergeResult({
    required this.changed,
    required this.added,
    required this.updated,
    required this.deleted,
  });
}

/// Local JSON library + cached audio/cover file repository with the exact same
/// LWW + tombstone + treated-cue preservation merge rules as PC `library-store.js`.
class LibraryRepository extends ChangeNotifier {
  late Directory _rootDir;
  late Directory _mediaDir;
  late File _dbFile;
  bool _initialized = false;

  List<SongRecord> _songs = [];
  List<PlaylistRecord> _playlists = [];
  Map<String, int> _deletedSongs = {};
  Map<String, int> _deletedPlaylists = {};

  void Function({bool urgent})? onLocalMutation;

  static final RegExp _meaningfulCueRe = RegExp(r'[\p{L}\p{N}]', unicode: true);

  /// Maps audio file extensions to accurate MIME types for `just_audio` & MediaStore.
  static String mimeTypeForExt(String ext) {
    final clean = ext.trim().toLowerCase().replaceFirst(RegExp(r'^\.+'), '');
    switch (clean) {
      case 'm4a':
      case 'mp4':
        return 'audio/mp4';
      case 'webm':
        return 'audio/webm';
      case 'wav':
        return 'audio/wav';
      case 'ogg':
      case 'opus':
        return 'audio/ogg';
      case 'flac':
        return 'audio/flac';
      case 'aac':
        return 'audio/aac';
      default:
        return 'audio/mpeg';
    }
  }

  /// Mirrors PC `isTrackCached`: tolerates skipped symbol/instrumental cues (e.g. "♪")
  /// so generated translations/phonetics stay permanently cached without regenerating.
  static bool isTrackCached(List<LyricCue> cues, Map<String, String>? trackMap) {
    if (cues.isEmpty || trackMap == null || trackMap.isEmpty) return false;
    final meaningful =
        cues.where((c) => _meaningfulCueRe.hasMatch(c.text.trim())).toList();
    if (meaningful.isEmpty) {
      return trackMap.values.any((v) => v.trim().isNotEmpty);
    }
    var filled = 0;
    for (final c in meaningful) {
      final v = trackMap['${c.id}'];
      if (v != null && v.trim().isNotEmpty) filled++;
    }
    final threshold = max(1, (meaningful.length * 0.7).ceil());
    return filled >= threshold;
  }

  static Map<String, String> normalizeTrackMapForCache(
    List<LyricCue> cues,
    Map<String, String> trackMap,
  ) {
    final out = <String, String>{};
    trackMap.forEach((k, v) {
      final t = v.trim();
      if (t.isNotEmpty) out[k] = t;
    });
    for (final c in cues) {
      final k = '${c.id}';
      final raw = c.text.trim();
      if (!out.containsKey(k) && raw.isNotEmpty && !_meaningfulCueRe.hasMatch(raw)) {
        out[k] = raw;
      }
    }
    return out;
  }

  List<SongRecord> get songs => List.unmodifiable(_songs);
  List<PlaylistRecord> get playlists => List.unmodifiable(_playlists);
  Map<String, int> get deletedSongs => Map.unmodifiable(_deletedSongs);
  Map<String, int> get deletedPlaylists => Map.unmodifiable(_deletedPlaylists);
  bool get initialized => _initialized;

  Future<void> init({Directory? customRootDir}) async {
    if (_initialized) return;
    _rootDir = customRootDir ?? await getApplicationDocumentsDirectory();
    final dataDir = Directory('${_rootDir.path}/lyricstage_data');
    _mediaDir = Directory('${dataDir.path}/media');
    await _mediaDir.create(recursive: true);
    _dbFile = File('${dataDir.path}/library.json');
    await _load();
    _initialized = true;
    notifyListeners();
  }

  static String createId(String prefix) {
    final rng = Random.secure();
    final hex = List.generate(
      12,
      (_) => rng.nextInt(16).toRadixString(16),
    ).join();
    return '${prefix}_$hex';
  }

  static String sanitizeId(String id) =>
      id.replaceAll(RegExp(r'[^a-zA-Z0-9_-]'), '');

  Future<Directory> ensureSongMediaDir(String songId) async {
    final safe = sanitizeId(songId);
    final dir = Directory('${_mediaDir.path}/$safe');
    await dir.create(recursive: true);
    return dir;
  }

  File? getAudioFile(SongRecord song) {
    if (song.localAudioFile.isEmpty) return null;
    final f = File('${_mediaDir.path}/${sanitizeId(song.id)}/${song.localAudioFile}');
    return f.existsSync() && f.lengthSync() > 0 ? f : null;
  }

  File? getCoverFile(SongRecord song) {
    if (song.localCoverFile.isEmpty) return null;
    final f = File('${_mediaDir.path}/${sanitizeId(song.id)}/${song.localCoverFile}');
    return f.existsSync() && f.lengthSync() > 0 ? f : null;
  }

  bool hasLocalAudio(SongRecord song) => getAudioFile(song) != null;

  SongRecord? getById(String id) {
    for (final s in _songs) {
      if (s.id == id) return s;
    }
    return null;
  }

  SongRecord? findByExternalId(String source, String externalId) {
    if (externalId.isEmpty) return null;
    final low = externalId.toLowerCase();
    for (final s in _songs) {
      if (s.source == source &&
          (s.externalId.toLowerCase() == low ||
              s.youtubeId.toLowerCase() == low)) {
        return s;
      }
    }
    return null;
  }

  Future<void> _load() async {
    if (!await _dbFile.exists()) return;
    try {
      final raw = jsonDecode(await _dbFile.readAsString());
      if (raw is Map) {
        final rawSongs = raw['songs'];
        if (rawSongs is List) {
          _songs = rawSongs
              .whereType<Map>()
              .map((m) => SongRecord.fromJson(Map<String, dynamic>.from(m)))
              .toList();
          _sortSongs();
        }
        final rawPls = raw['playlists'];
        if (rawPls is List) {
          _playlists = rawPls
              .whereType<Map>()
              .map((m) => PlaylistRecord.fromJson(Map<String, dynamic>.from(m)))
              .toList();
        }
        if (raw['deletedSongs'] is Map) {
          _deletedSongs = {
            for (final e in (raw['deletedSongs'] as Map).entries)
              e.key.toString(): toEpochMs(e.value),
          };
        }
        if (raw['deletedPlaylists'] is Map) {
          _deletedPlaylists = {
            for (final e in (raw['deletedPlaylists'] as Map).entries)
              e.key.toString(): toEpochMs(e.value),
          };
        }
      }
    } catch (_) {
      // ignore corrupted file, keep empty state
    }
  }

  void _sortSongs() {
    _songs.sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
  }

  Future<void> _saveChain = Future<void>.value();

  Future<void> _save() {
    final cutoff =
        DateTime.now().millisecondsSinceEpoch - (180 * 24 * 60 * 60 * 1000);
    _deletedSongs.removeWhere((_, ts) => ts < cutoff);
    _deletedPlaylists.removeWhere((_, ts) => ts < cutoff);
    final encoded = jsonEncode({
      'version': 2,
      'songs': _songs.map((s) => s.toLocalJson()).toList(),
      'playlists': _playlists.map((p) => p.toJson()).toList(),
      'deletedSongs': _deletedSongs,
      'deletedPlaylists': _deletedPlaylists,
    });
    // Serialize atomic tmp -> rename writes so rapid track skips + recordPlay
    // + sync can never collide on `library.json.tmp`.
    final next = _saveChain.catchError((_) {}).then((_) async {
      if (!await _dbFile.parent.exists()) return;
      final tmp = File('${_dbFile.path}.tmp');
      await tmp.writeAsString(encoded);
      await tmp.rename(_dbFile.path);
    });
    _saveChain = next;
    return next;
  }

  Future<SongRecord> upsertSong(
    SongRecord song, {
    bool triggerSync = true,
    bool urgentSync = false,
  }) async {
    final now = DateTime.now().millisecondsSinceEpoch;
    final idx = _songs.indexWhere((s) => s.id == song.id);
    final next = song.copyWith(updatedAt: now);
    if (idx >= 0) {
      _songs[idx] = next;
    } else {
      _songs.insert(0, next);
    }
    _deletedSongs.remove(next.id);
    _sortSongs();
    await _save();
    notifyListeners();
    if (triggerSync) onLocalMutation?.call(urgent: urgentSync);
    return next;
  }

  Future<SongRecord?> saveLocalAudioBytes(
    String songId,
    List<int> bytes, {
    String ext = '.mp3',
    String mime = 'audio/mpeg',
    String? audioSource,
    bool bumpUpdatedAt = false,
  }) async {
    final cur = getById(songId);
    if (cur == null) return null;
    final dir = await ensureSongMediaDir(songId);
    final cleanExt = ext.startsWith('.') ? ext.toLowerCase() : '.$ext';
    final fileName = 'audio$cleanExt';
    final file = File('${dir.path}/$fileName');
    await file.writeAsBytes(bytes, flush: true);
    // Remove stale audio.* with a different extension (e.g. upgrading .m4a -> .mp3)
    try {
      await for (final ent in dir.list()) {
        if (ent is File) {
          final base = ent.uri.pathSegments.last;
          if (base != fileName &&
              RegExp(r'^audio\.[a-z0-9]+$', caseSensitive: false).hasMatch(base)) {
            await ent.delete().catchError((_) => ent);
          }
        }
      }
    } catch (_) {}
    final idx = _songs.indexWhere((s) => s.id == songId);
    if (idx < 0) return null;
    final updated = _songs[idx].copyWith(
      localAudioFile: fileName,
      audioMime: mime,
      audioSource: audioSource ?? _songs[idx].audioSource,
      updatedAt: bumpUpdatedAt
          ? DateTime.now().millisecondsSinceEpoch
          : _songs[idx].updatedAt,
    );
    _songs[idx] = updated;
    await _save();
    notifyListeners();
    return updated;
  }

  Future<void> saveLocalCoverBytes(
    String songId,
    List<int> bytes, {
    String ext = '.jpg',
  }) async {
    final idx = _songs.indexWhere((s) => s.id == songId);
    if (idx < 0) return;
    final dir = await ensureSongMediaDir(songId);
    final cleanExt = ext.startsWith('.') ? ext.toLowerCase() : '.$ext';
    final fileName = 'cover$cleanExt';
    await File('${dir.path}/$fileName').writeAsBytes(bytes, flush: true);
    _songs[idx] = _songs[idx].copyWith(localCoverFile: fileName);
    await _save();
    notifyListeners();
  }

  Future<void> deleteSong(String songId) async {
    final before = _songs.length;
    _songs.removeWhere((s) => s.id == songId);
    if (_songs.length == before) return;
    _deletedSongs[songId] = DateTime.now().millisecondsSinceEpoch;
    _playlists = _playlists
        .map((p) => PlaylistRecord(
              id: p.id,
              name: p.name,
              color: p.color,
              songIds: p.songIds.where((id) => id != songId).toList(),
              createdAt: p.createdAt,
              updatedAt: p.updatedAt,
            ))
        .toList();
    final dir = Directory('${_mediaDir.path}/${sanitizeId(songId)}');
    if (await dir.exists()) {
      try {
        await dir.delete(recursive: true);
      } catch (_) {}
    }
    await _save();
    notifyListeners();
    onLocalMutation?.call(urgent: true);
  }

  Future<void> toggleFavorite(String songId) async {
    final cur = getById(songId);
    if (cur == null) return;
    await upsertSong(cur.copyWith(favorite: !cur.favorite));
  }

  /// Increments play statistics ONLY.
  ///
  /// Play counts must never bump `updatedAt` or re-sort the library: doing that
  /// moved the currently playing song to index 0 on every play, which made
  /// `playNext()` ping-pong between the same two tracks (fixed 2026-12-08).
  Future<void> recordPlay(String songId) async {
    final idx = _songs.indexWhere((s) => s.id == songId);
    if (idx < 0) return;
    _songs[idx] = _songs[idx].copyWith(
      playCount: _songs[idx].playCount + 1,
      lastPlayedAt: DateTime.now().millisecondsSinceEpoch,
    );
    await _save();
    notifyListeners();
  }

  Future<void> adjustSyncOffset(String songId, int nextOffsetMs) async {
    final cur = getById(songId);
    if (cur == null) return;
    await upsertSong(cur.copyWith(syncOffsetMs: nextOffsetMs.clamp(-15000, 15000)));
  }

  Future<PlaylistRecord> createPlaylist(String name) async {
    final now = DateTime.now().millisecondsSinceEpoch;
    final pl = PlaylistRecord(
      id: createId('pl'),
      name: name.trim(),
      songIds: const [],
      createdAt: now,
      updatedAt: now,
    );
    _playlists.add(pl);
    await _save();
    notifyListeners();
    onLocalMutation?.call();
    return pl;
  }

  Future<void> toggleSongInPlaylist(String playlistId, String songId) async {
    final idx = _playlists.indexWhere((p) => p.id == playlistId);
    if (idx < 0) return;
    final cur = _playlists[idx];
    final nextIds = cur.songIds.contains(songId)
        ? cur.songIds.where((id) => id != songId).toList()
        : [...cur.songIds, songId];
    _playlists[idx] = PlaylistRecord(
      id: cur.id,
      name: cur.name,
      color: cur.color,
      songIds: nextIds,
      createdAt: cur.createdAt,
      updatedAt: DateTime.now().millisecondsSinceEpoch,
    );
    await _save();
    notifyListeners();
    onLocalMutation?.call(urgent: true);
  }

  /// Adds multiple songs to a playlist in a single write + sync.
  Future<void> addSongsToPlaylist(String playlistId, Iterable<String> songIds) async {
    final idx = _playlists.indexWhere((p) => p.id == playlistId);
    if (idx < 0) return;
    final cur = _playlists[idx];
    final nextIds = List<String>.from(cur.songIds);
    var changed = false;
    for (final id in songIds) {
      if (!nextIds.contains(id) && getById(id) != null) {
        nextIds.add(id);
        changed = true;
      }
    }
    if (!changed) return;
    _playlists[idx] = PlaylistRecord(
      id: cur.id,
      name: cur.name,
      color: cur.color,
      songIds: nextIds,
      createdAt: cur.createdAt,
      updatedAt: DateTime.now().millisecondsSinceEpoch,
    );
    await _save();
    notifyListeners();
    onLocalMutation?.call(urgent: true);
  }

  /// Reorders songs inside a playlist to final index [newIndex] (`onReorderItem` semantics).
  Future<void> reorderPlaylistSongs(
    String playlistId,
    int oldIndex,
    int newIndex,
  ) async {
    final idx = _playlists.indexWhere((p) => p.id == playlistId);
    if (idx < 0) return;
    final cur = _playlists[idx];
    final nextIds = List<String>.from(cur.songIds);
    if (oldIndex < 0 || oldIndex >= nextIds.length) return;
    if (newIndex < 0 || newIndex >= nextIds.length || newIndex == oldIndex) return;
    final moved = nextIds.removeAt(oldIndex);
    nextIds.insert(newIndex, moved);
    _playlists[idx] = PlaylistRecord(
      id: cur.id,
      name: cur.name,
      color: cur.color,
      songIds: nextIds,
      createdAt: cur.createdAt,
      updatedAt: DateTime.now().millisecondsSinceEpoch,
    );
    await _save();
    notifyListeners();
    onLocalMutation?.call(urgent: true);
  }

  /// Deletes multiple songs in one atomic save + sync.
  Future<void> deleteSongsBatch(Iterable<String> songIds) async {
    final idSet = songIds.toSet();
    if (idSet.isEmpty) return;
    final before = _songs.length;
    _songs.removeWhere((s) => idSet.contains(s.id));
    if (_songs.length == before) return;
    final now = DateTime.now().millisecondsSinceEpoch;
    for (final id in idSet) {
      _deletedSongs[id] = now;
      final dir = Directory('${_mediaDir.path}/${sanitizeId(id)}');
      if (await dir.exists()) {
        try {
          await dir.delete(recursive: true);
        } catch (_) {}
      }
    }
    _playlists = _playlists
        .map((p) => PlaylistRecord(
              id: p.id,
              name: p.name,
              color: p.color,
              songIds: p.songIds.where((id) => !idSet.contains(id)).toList(),
              createdAt: p.createdAt,
              updatedAt: p.songIds.any(idSet.contains) ? now : p.updatedAt,
            ))
        .toList();
    await _save();
    notifyListeners();
    onLocalMutation?.call(urgent: true);
  }

  Future<void> deletePlaylist(String playlistId) async {
    _playlists.removeWhere((p) => p.id == playlistId);
    _deletedPlaylists[playlistId] = DateTime.now().millisecondsSinceEpoch;
    await _save();
    notifyListeners();
    onLocalMutation?.call(urgent: true);
  }

  Map<String, Map<String, dynamic>> buildAudioInventory() {
    final inv = <String, Map<String, dynamic>>{};
    for (final s in _songs) {
      final af = getAudioFile(s);
      final cf = getCoverFile(s);
      String audioExt = '';
      if (af != null) {
        final dot = s.localAudioFile.lastIndexOf('.');
        audioExt = dot >= 0 ? s.localAudioFile.substring(dot).toLowerCase() : '.mp3';
      }
      inv[s.id] = {
        'hasAudio': af != null,
        'audioExt': audioExt,
        'audioSizeBytes': af != null ? af.lengthSync() : 0,
        'hasCover': cf != null,
      };
    }
    return inv;
  }

  Map<String, dynamic> buildPortableSnapshot({
    required String deviceId,
    required String deviceName,
  }) =>
      {
        'app': 'LyricStage',
        'schemaVersion': 3,
        'deviceId': deviceId,
        'deviceName': deviceName,
        'updatedAt': DateTime.now().millisecondsSinceEpoch,
        'note':
            'JSON metadata, treated karaoke cues & playlists only. Raw MP3 files are never committed here.',
        'songs': _songs.map((s) => s.toPortableJson()).toList(),
        'playlists': _playlists.map((p) => p.toJson()).toList(),
        'deletedSongs': _deletedSongs,
        'deletedPlaylists': _deletedPlaylists,
      };

  static Map<String, Map<String, String>> _mergeTrackMaps(
    Map<String, Map<String, String>> primary,
    Map<String, Map<String, String>> secondary,
  ) {
    final keys = {...secondary.keys, ...primary.keys};
    final out = <String, Map<String, String>>{};
    for (final k in keys) {
      final a = primary[k];
      final b = secondary[k];
      final hasA = a != null && a.isNotEmpty;
      final hasB = b != null && b.isNotEmpty;
      if (hasA && hasB) {
        final combined = <String, String>{};
        b.forEach((cid, txt) {
          if (txt.trim().isNotEmpty) combined[cid] = txt;
        });
        a.forEach((cid, txt) {
          if (txt.trim().isNotEmpty) combined[cid] = txt;
        });
        out[k] = combined;
      } else if (hasA) {
        out[k] = Map<String, String>.from(a);
      } else if (hasB) {
        out[k] = Map<String, String>.from(b);
      }
    }
    return out;
  }

  SongRecord _mergeTwo(SongRecord local, SongRecord incoming) {
    final remoteWins = incoming.updatedAt > local.updatedAt;
    final winner = remoteWins ? incoming : local;
    final loser = remoteWins ? local : incoming;

    final wRank = _timingRank[winner.timingSource] ?? 0;
    final lRank = _timingRank[loser.timingSource] ?? 0;
    final loserHasNewerEngine =
        LyricsEngine.compareVersions(
                loser.lyricsEngineVersion, winner.lyricsEngineVersion) >
            0 &&
        loser.cues.isNotEmpty &&
        lRank >= wRank &&
        (loser.lyricsUpdatedAt ?? 0) >= (winner.lyricsUpdatedAt ?? 0);
    final keepLoserCues = loserHasNewerEngine ||
        (lRank > wRank &&
            loser.cues.isNotEmpty &&
            (wRank <= 1 || winner.cues.isEmpty));

    final hasAudio = hasLocalAudio(local);
    final hasCover = getCoverFile(local) != null;

    final winnerNotesTs = winner.notesUpdatedAt ?? 0;
    final loserNotesTs = loser.notesUpdatedAt ?? 0;
    final keepLoserNotes = loser.noteCues.isNotEmpty &&
        (winner.noteCues.isEmpty || loserNotesTs > winnerNotesTs);
    final mergedNoteCues = keepLoserNotes
        ? loser.noteCues
        : (winner.noteCues.isNotEmpty ? winner.noteCues : loser.noteCues);
    final mergedCues = keepLoserCues
        ? loser.cues
        : (winner.cues.isNotEmpty ? winner.cues : loser.cues);
    final mergedNotesTs =
        winnerNotesTs > loserNotesTs ? winnerNotesTs : loserNotesTs;

    return SongRecord(
      id: local.id,
      source: winner.source,
      sourceUrl:
          winner.sourceUrl.isNotEmpty ? winner.sourceUrl : loser.sourceUrl,
      externalId:
          winner.externalId.isNotEmpty ? winner.externalId : loser.externalId,
      youtubeId:
          winner.youtubeId.isNotEmpty ? winner.youtubeId : loser.youtubeId,
      remoteAudioUrl: winner.bestSunoAudioUrl.isNotEmpty
          ? winner.bestSunoAudioUrl
          : loser.bestSunoAudioUrl,
      remoteCoverUrl: winner.bestRemoteCover.isNotEmpty
          ? winner.bestRemoteCover
          : loser.bestRemoteCover,
      localAudioFile: hasAudio ? local.localAudioFile : '',
      localCoverFile: hasCover ? local.localCoverFile : '',
      audioMime: hasAudio ? local.audioMime : winner.audioMime,
      audioSource: winner.audioSource.isNotEmpty
          ? winner.audioSource
          : loser.audioSource,
      needsLanAudioTransfer:
          winner.needsLanAudioTransfer || loser.needsLanAudioTransfer,
      title: winner.title,
      artist: winner.artist.isNotEmpty ? winner.artist : loser.artist,
      styleTags:
          winner.styleTags.isNotEmpty ? winner.styleTags : loser.styleTags,
      displayTags: winner.displayTags.isNotEmpty
          ? winner.displayTags
          : loser.displayTags,
      durationSec: winner.durationSec > 0 ? winner.durationSec : loser.durationSec,
      bpm: winner.bpm ?? loser.bpm,
      rawLyrics: keepLoserCues
          ? (loser.rawLyrics.isNotEmpty ? loser.rawLyrics : winner.rawLyrics)
          : (winner.rawLyrics.isNotEmpty ? winner.rawLyrics : loser.rawLyrics),
      cues: mergedCues,
      noteCues: mergedNoteCues,
      musicalKey: (keepLoserNotes ? loser.musicalKey : winner.musicalKey)
              .isNotEmpty
          ? (keepLoserNotes ? loser.musicalKey : winner.musicalKey)
          : (loser.musicalKey.isNotEmpty
              ? loser.musicalKey
              : winner.musicalKey),
      isInstrumental:
          mergedCues.isEmpty && (winner.isInstrumental || loser.isInstrumental),
      notesModel: (keepLoserNotes ? loser.notesModel : winner.notesModel)
              .isNotEmpty
          ? (keepLoserNotes ? loser.notesModel : winner.notesModel)
          : (loser.notesModel.isNotEmpty
              ? loser.notesModel
              : winner.notesModel),
      notesUpdatedAt: mergedNotesTs > 0 ? mergedNotesTs : null,
      tracks: _mergeTrackMaps(
        keepLoserCues ? loser.tracks : winner.tracks,
        keepLoserCues ? winner.tracks : loser.tracks,
      ),
      sourceLanguage: winner.sourceLanguage != 'auto'
          ? winner.sourceLanguage
          : loser.sourceLanguage,
      timingSource: keepLoserCues ? loser.timingSource : winner.timingSource,
      lyricsEngineVersion: keepLoserCues
          ? loser.lyricsEngineVersion
          : (winner.lyricsEngineVersion.isNotEmpty
              ? winner.lyricsEngineVersion
              : loser.lyricsEngineVersion),
      lyricsOrigin: keepLoserCues
          ? loser.lyricsOrigin
          : (winner.lyricsOrigin.isNotEmpty
              ? winner.lyricsOrigin
              : loser.lyricsOrigin),
      lyricsUpdatedAt: keepLoserCues
          ? loser.lyricsUpdatedAt
          : (winner.lyricsUpdatedAt ?? loser.lyricsUpdatedAt),
      syncConfidence:
          keepLoserCues ? loser.syncConfidence : winner.syncConfidence,
      syncModel: keepLoserCues ? loser.syncModel : winner.syncModel,
      syncOffsetMs: winner.syncOffsetMs,
      mood: winner.mood ?? loser.mood,
      insights: winner.insights ?? loser.insights,
      favorite: winner.favorite,
      playCount: max(local.playCount, incoming.playCount),
      lastPlayedAt: max(local.lastPlayedAt ?? 0, incoming.lastPlayedAt ?? 0) > 0
          ? max(local.lastPlayedAt ?? 0, incoming.lastPlayedAt ?? 0)
          : null,
      createdAt: min(local.createdAt, incoming.createdAt),
      updatedAt: max(local.updatedAt, incoming.updatedAt),
    );
  }

  Future<MergeResult> mergeRemoteSnapshot(Map<String, dynamic> remote) async {
    final remDeletedSongs = <String, int>{};
    if (remote['deletedSongs'] is Map) {
      (remote['deletedSongs'] as Map).forEach((k, v) {
        remDeletedSongs[k.toString()] = toEpochMs(v);
      });
    }
    final remDeletedPls = <String, int>{};
    if (remote['deletedPlaylists'] is Map) {
      (remote['deletedPlaylists'] as Map).forEach((k, v) {
        remDeletedPls[k.toString()] = toEpochMs(v);
      });
    }

    for (final e in remDeletedSongs.entries) {
      if (e.value > (_deletedSongs[e.key] ?? 0)) _deletedSongs[e.key] = e.value;
    }
    for (final e in remDeletedPls.entries) {
      if (e.value > (_deletedPlaylists[e.key] ?? 0)) {
        _deletedPlaylists[e.key] = e.value;
      }
    }

    String extKey(SongRecord s) {
      final k = s.externalId.isNotEmpty ? s.externalId : s.youtubeId;
      if ((s.source == 'youtube' || s.source == 'suno') && k.isNotEmpty) {
        return '${s.source}:${k.toLowerCase()}';
      }
      return '';
    }

    final map = <String, SongRecord>{};
    final extToId = <String, String>{};
    var added = 0;
    var updated = 0;
    var deleted = 0;
    var changed = false;

    for (final s in _songs) {
      final delTs = _deletedSongs[s.id] ?? 0;
      if (delTs > s.updatedAt) {
        deleted++;
        changed = true;
        final dir = Directory('${_mediaDir.path}/${sanitizeId(s.id)}');
        if (await dir.exists()) {
          try {
            await dir.delete(recursive: true);
          } catch (_) {}
        }
        continue;
      }
      map[s.id] = s;
      final ek = extKey(s);
      if (ek.isNotEmpty) extToId[ek] = s.id;
    }

    final idRemap = <String, String>{};
    final rawSongs = remote['songs'];
    if (rawSongs is List) {
      for (final item in rawSongs) {
        if (item is! Map) continue;
        final inc = SongRecord.fromJson(Map<String, dynamic>.from(item));
        if (inc.id.isEmpty) continue;
        if ((_deletedSongs[inc.id] ?? 0) > inc.updatedAt) continue;

        final ek = extKey(inc);
        final existingId = map.containsKey(inc.id)
            ? inc.id
            : (ek.isNotEmpty ? extToId[ek] : null);
        if (existingId != null) {
          if (existingId != inc.id) idRemap[inc.id] = existingId;
          final prev = map[existingId]!;
          final merged = _mergeTwo(prev, inc);
          if (jsonEncode(prev.toPortableJson()) !=
              jsonEncode(merged.toPortableJson())) {
            map[existingId] = merged;
            updated++;
            changed = true;
          }
        } else {
          final clean = inc.copyWith(localAudioFile: '', localCoverFile: '');
          map[clean.id] = clean;
          if (ek.isNotEmpty) extToId[ek] = clean.id;
          added++;
          changed = true;
        }
      }
    }

    final validIds = map.keys.toSet();
    final plMap = <String, PlaylistRecord>{};
    for (final p in _playlists) {
      if ((_deletedPlaylists[p.id] ?? 0) > p.updatedAt) {
        changed = true;
        continue;
      }
      plMap[p.id] = p;
    }
    if (remote['playlists'] is List) {
      for (final item in (remote['playlists'] as List)) {
        if (item is! Map) continue;
        final inc = PlaylistRecord.fromJson(Map<String, dynamic>.from(item));
        if (inc.id.isEmpty) continue;
        if ((_deletedPlaylists[inc.id] ?? 0) > inc.updatedAt) continue;
        final remapped = inc.songIds
            .map((id) => idRemap[id] ?? id)
            .where(validIds.contains)
            .toSet()
            .toList();
        final prev = plMap[inc.id];
        if (prev == null || inc.updatedAt > prev.updatedAt) {
          plMap[inc.id] = PlaylistRecord(
            id: inc.id,
            name: inc.name,
            color: inc.color,
            songIds: remapped,
            createdAt: inc.createdAt,
            updatedAt: inc.updatedAt,
          );
          changed = true;
        }
      }
    }

    _songs = map.values.toList();
    _sortSongs();
    _playlists = plMap.values.toList();
    if (changed) {
      await _save();
      notifyListeners();
    }
    return MergeResult(
      changed: changed,
      added: added,
      updated: updated,
      deleted: deleted,
    );
  }
}
