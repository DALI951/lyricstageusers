import '../models/song.dart';

/// Mood/BPM Auto-DJ Radio & Smart Silence-Trimmed Outro Detection for Android.
class AutoDj {
  static final RegExp _nonVocalOutroRe = RegExp(
    r'^[\s>♪♫🎵🎶\-–—]*(\[[^\]]+\]|\([^)]*(?:music|instrumental|applause|outro|silence)[^)]*\))[\s>♪♫🎵🎶]*$',
    caseSensitive: false,
  );

  static Set<String> _tagSet(SongRecord? song) {
    if (song == null) return const {};
    final out = <String>{};
    for (final t in song.displayTags) {
      final clean = t.trim().toLowerCase();
      if (clean.length >= 2) out.add(clean);
    }
    for (final part in song.styleTags.split(RegExp(r'[,;/|]+'))) {
      final clean = part.trim().toLowerCase();
      if (clean.length >= 2) out.add(clean);
    }
    return out;
  }

  /// Picks the next wave of curated tracks matching [currentSong]'s mood, BPM,
  /// language, and style tags while avoiding [recentIds] and back-to-back artists.
  static List<String> pickNextTracks({
    required SongRecord? currentSong,
    required List<SongRecord> library,
    Iterable<String> recentIds = const [],
    Iterable<String> excludeIds = const [],
    int count = 5,
  }) {
    if (library.isEmpty || count <= 0) return const [];
    final exclude = <String>{
      if (currentSong != null) currentSong.id,
      ...excludeIds,
    };
    final recent = recentIds.toSet();

    final curMoodId = (currentSong?.mood?['id'] ?? '').toString().toLowerCase();
    final curEnergy = currentSong?.mood?['energy'] is num
        ? (currentSong!.mood!['energy'] as num).toDouble()
        : null;
    final curBpm = (currentSong?.bpm ?? 0) > 30 ? currentSong!.bpm! : 0;
    final curLang = (currentSong?.sourceLanguage ?? '')
        .toLowerCase()
        .split(RegExp(r'[-_]'))
        .first;
    final curArtist = (currentSong?.artist ?? '').toLowerCase().trim();
    final curTags = _tagSet(currentSong);

    final candidates = library.where((s) => !exclude.contains(s.id)).toList();
    if (candidates.isEmpty) return const [];

    final scored = <({SongRecord song, double score})>[];
    for (var i = 0; i < candidates.length; i++) {
      final s = candidates[i];
      var score = 0.0;

      // 1) Mood & Energy match
      final sMoodId = (s.mood?['id'] ?? '').toString().toLowerCase();
      if (curMoodId.isNotEmpty && sMoodId == curMoodId) {
        score += 38;
      }
      final sEnergy = s.mood?['energy'] is num ? (s.mood!['energy'] as num).toDouble() : null;
      if (curEnergy != null && sEnergy != null) {
        final eDiff = (curEnergy - sEnergy).abs();
        if (eDiff <= 0.15) {
          score += 20;
        } else if (eDiff <= 0.30) {
          score += 10;
        } else {
          score -= 8;
        }
      }

      // 2) BPM proximity (direct, half-time, double-time)
      final sBpm = (s.bpm ?? 0) > 30 ? s.bpm! : 0;
      if (curBpm > 0 && sBpm > 0) {
        final d1 = (curBpm - sBpm).abs();
        final d2 = (curBpm - sBpm * 2).abs();
        final d3 = (curBpm * 2 - sBpm).abs();
        final best = d1 < d2 ? (d1 < d3 ? d1 : d3) : (d2 < d3 ? d2 : d3);
        if (best <= 10) {
          score += 24;
        } else if (best <= 20) {
          score += 14;
        } else if (best <= 32) {
          score += 5;
        } else {
          score -= 6;
        }
      }

      // 3) Language affinity
      final sLang = s.sourceLanguage.toLowerCase().split(RegExp(r'[-_]')).first;
      if (curLang.isNotEmpty &&
          curLang != 'auto' &&
          sLang.isNotEmpty &&
          sLang != 'auto' &&
          sLang == curLang) {
        score += 16;
      }

      // 4) Style tags overlap
      if (curTags.isNotEmpty) {
        final sTags = _tagSet(s);
        var shared = 0;
        for (final t in sTags) {
          if (curTags.contains(t)) shared++;
        }
        score += (shared * 8).clamp(0, 20);
      }

      // 5) Offline audio & favorite bonuses
      if (s.localAudioFile.isNotEmpty) score += 12;
      if (s.favorite) score += 6;

      // 6) Variety guards
      if (recent.contains(s.id)) score -= 48;
      final sArtist = s.artist.toLowerCase().trim();
      if (curArtist.isNotEmpty && sArtist == curArtist && candidates.length > 3) {
        score -= 18;
      }

      // Deterministic lightweight tie-breaker
      score += ((i * 2654435761) & 0x7) * 0.1;
      scored.add((song: s, score: score));
    }

    scored.sort((a, b) => b.score.compareTo(a.score));

    final picked = <String>[];
    final artistCounts = <String, int>{};
    for (final entry in scored) {
      if (picked.length >= count) break;
      final aKey = entry.song.artist.toLowerCase().trim();
      final seen = aKey.isNotEmpty ? (artistCounts[aKey] ?? 0) : 0;
      if (aKey.isNotEmpty && seen >= 2 && scored.length > count + 2) continue;
      picked.add(entry.song.id);
      if (aKey.isNotEmpty) artistCounts[aKey] = seen + 1;
    }
    if (picked.length < count) {
      final pickedSet = picked.toSet();
      for (final entry in scored) {
        if (picked.length >= count) break;
        if (!pickedSet.contains(entry.song.id)) {
          picked.add(entry.song.id);
          pickedSet.add(entry.song.id);
        }
      }
    }
    return picked;
  }

  /// Returns the timestamp (in seconds) where dead trailing outro silence begins
  /// past the final sung lyric cue, or `null` if vocals run near the track end.
  static double? computeSmartOutroStartSec(SongRecord? song, double durationSec) {
    if (song == null) return null;
    final dur = durationSec > 0 ? durationSec : song.durationSec;
    if (dur < 25 || song.cues.length < 3) return null;

    var lastVocalEndMs = 0;
    for (var i = song.cues.length - 1; i >= 0; i--) {
      final c = song.cues[i];
      final txt = c.text.trim();
      if (txt.isEmpty || _nonVocalOutroRe.hasMatch(txt)) continue;
      final endMs = c.vocalEndMs > 0 ? c.vocalEndMs : c.endMs;
      if (endMs > 0) {
        lastVocalEndMs = endMs;
        break;
      }
    }
    if (lastVocalEndMs <= 10000) return null;

    final lastVocalEndSec = (lastVocalEndMs + song.syncOffsetMs) / 1000.0;
    final trailingSec = dur - lastVocalEndSec;
    if (trailingSec < 6.5) return null;
    final triggerSec = lastVocalEndSec + 2.6;
    if (triggerSec >= dur - 2.0) return null;
    return double.parse(triggerSec.toStringAsFixed(2));
  }
}
