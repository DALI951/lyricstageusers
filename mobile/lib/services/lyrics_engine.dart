import '../models/song.dart';

/// Lyric Engine Version & Provenance Tracking + Rescan Selection for Android.
/// Mirrors `server/lib/lyrics-engine.js` 1:1 so PC, Cloud, and Android agree on
/// engine versions, provenance labels, outdated detection, and rescan scopes.
class LyricsEngine {
  static const String currentVersion = '2.8.0';

  static const String policyNewOnly = 'new_only';
  static const String policyAutoUpgrade = 'auto_upgrade_outdated';

  static const String scopeOutdated = 'outdated';
  static const String scopeAll = 'all';
  static const String scopeAiAndAsr = 'ai_and_asr';
  static const String scopeMissing = 'missing';
  static const String scopeSelected = 'selected';

  static const String modeAiFull = 'ai_full';
  static const String modeAiNotesOnly = 'ai_notes_only';
  static const String modeFreeUpgrade = 'free_upgrade';
  static const String modeFullAiUpgrade = 'full_ai_upgrade';
  static const String modePcAutoAlign = 'realign_only';

  static int compareVersions(String a, String b) {
    List<int> parse(String v) {
      final clean = v.trim().replaceFirst(RegExp(r'^v', caseSensitive: false), '');
      if (clean.isEmpty) return const [0, 0, 0];
      final parts = clean.split('.');
      int p(int i) => i < parts.length ? (int.tryParse(parts[i]) ?? 0) : 0;
      return [p(0), p(1), p(2)];
    }

    final pa = parse(a);
    final pb = parse(b);
    for (var i = 0; i < 3; i++) {
      if (pa[i] != pb[i]) return pa[i] < pb[i] ? -1 : 1;
    }
    return 0;
  }

  static String originFromDbSource(
    String dbSource, {
    bool alignedWithAi = false,
    bool autoAligned = false,
  }) {
    final raw = dbSource.trim().toLowerCase();
    var base = 'db:lrclib';
    if (raw == 'netease') {
      base = 'db:netease';
    } else if (raw == 'lrclib-plain') {
      base = 'db:lrclib-plain';
    } else if (raw == 'lyrics-ovh' || raw == 'lyricsovh') {
      base = 'db:lyrics-ovh';
    } else if (raw == 'id3-sylt') {
      base = 'id3:sylt';
    } else if (raw == 'id3-lrc' || raw == 'id3-synced') {
      base = 'id3:lrc';
    } else if (raw == 'id3-uslt') {
      base = 'id3:uslt';
    } else if (raw.isNotEmpty && raw != 'lrclib') {
      base = raw.contains(':') ? raw : 'db:$raw';
    }
    if (alignedWithAi && !base.contains('+ai')) base += '+ai';
    if (autoAligned && !base.contains('+auto-align')) base += '+auto-align';
    return base;
  }

  static String inferOrigin(SongRecord song) {
    final explicit = song.lyricsOrigin.trim();
    if (explicit.isNotEmpty) return explicit;
    final ts = song.timingSource.trim().toLowerCase();
    if (song.cues.isEmpty && (ts.isEmpty || ts == 'none' || ts == 'bpm')) {
      return 'none';
    }
    switch (ts) {
      case 'lrclib':
        return 'db:lrclib';
      case 'netease':
        return 'db:netease';
      case 'id3-synced':
        return 'id3:lrc';
      case 'yt-karaoke':
        return 'yt:karaoke';
      case 'yt-cc':
        return 'yt:cc';
      case 'yt-asr':
        return 'yt:asr';
      case 'ai-word':
        return 'ai:word';
      case 'ai-line':
        return 'ai:line';
      case 'ai-instrumental':
        return 'ai:instrumental';
      case 'ai-hybrid':
        return 'yt:asr+ai-gap';
      case 'ai-youtube':
        return 'ai:youtube';
      case 'manual':
        return 'manual:tap-sync';
      case 'bpm':
        return song.source == 'suno' ? 'suno:prompt' : 'manual:paste';
      default:
        return song.cues.isNotEmpty ? 'legacy:$ts' : 'none';
    }
  }

  static bool isManualLyrics(SongRecord song) {
    final origin = inferOrigin(song);
    if (origin.startsWith('manual:tap-sync') ||
        origin.startsWith('manual:edit') ||
        origin.startsWith('manual:subtitle-import')) {
      return true;
    }
    return song.timingSource.toLowerCase() == 'manual';
  }

  static bool isOutdated(SongRecord song, {String targetVersion = currentVersion}) {
    return compareVersions(song.lyricsEngineVersion, targetVersion) < 0;
  }

  static bool isAiOrAsr(SongRecord song) {
    final ts = song.timingSource.toLowerCase();
    final origin = inferOrigin(song).toLowerCase();
    if (ts == 'yt-asr' ||
        ts == 'ai-word' ||
        ts == 'ai-line' ||
        ts == 'ai-youtube' ||
        ts == 'ai-hybrid') {
      return true;
    }
    return origin.startsWith('ai:') ||
        origin.startsWith('yt:asr') ||
        origin.contains('+ai');
  }

  static bool isMissingOrUnsynced(SongRecord song) {
    final ts = song.timingSource.toLowerCase();
    return song.cues.isEmpty || ts.isEmpty || ts == 'none' || ts == 'bpm';
  }

  static List<SongRecord> selectSongsForRescan(
    List<SongRecord> songs, {
    String scope = scopeOutdated,
    bool protectManual = true,
    Set<String>? songIds,
    String targetVersion = currentVersion,
  }) {
    if (scope == scopeSelected && songIds != null && songIds.isNotEmpty) {
      return songs.where((s) => songIds.contains(s.id)).toList();
    }
    return songs.where((s) {
      if (protectManual && scope != scopeMissing && isManualLyrics(s)) {
        return false;
      }
      switch (scope) {
        case scopeAll:
          return true;
        case scopeAiAndAsr:
          return isAiOrAsr(s);
        case scopeMissing:
          return isMissingOrUnsynced(s);
        case scopeOutdated:
        default:
          return isOutdated(s, targetVersion: targetVersion);
      }
    }).toList();
  }

  static EngineBreakdown computeBreakdown(
    List<SongRecord> songs, {
    String targetVersion = currentVersion,
  }) {
    var currentCount = 0;
    var outdatedCount = 0;
    var missingCount = 0;
    var manualCount = 0;
    var aiAsrCount = 0;
    var dbCount = 0;
    final byVersion = <String, int>{};
    final byOrigin = <String, int>{};

    for (final s in songs) {
      final ver = s.lyricsEngineVersion.trim();
      final verKey = ver.isEmpty ? 'legacy' : ver;
      byVersion[verKey] = (byVersion[verKey] ?? 0) + 1;

      final origin = inferOrigin(s);
      final base = origin.replaceFirst(RegExp(r'\+auto-align$'), '');
      byOrigin[base] = (byOrigin[base] ?? 0) + 1;

      if (isOutdated(s, targetVersion: targetVersion)) {
        outdatedCount++;
      } else {
        currentCount++;
      }
      if (isMissingOrUnsynced(s)) missingCount++;
      if (isManualLyrics(s)) manualCount++;
      if (isAiOrAsr(s)) aiAsrCount++;
      if (base.startsWith('db:') || base.startsWith('id3:')) dbCount++;
    }

    return EngineBreakdown(
      currentVersion: targetVersion,
      total: songs.length,
      currentCount: currentCount,
      outdatedCount: outdatedCount,
      missingCount: missingCount,
      manualCount: manualCount,
      aiAsrCount: aiAsrCount,
      dbCount: dbCount,
      byVersion: byVersion,
      byOrigin: byOrigin,
    );
  }

  static String formatOriginLabel(SongRecord song) {
    return formatOriginString(inferOrigin(song));
  }

  static String formatOriginString(String raw) {
    final clean = raw.trim();
    if (clean.isEmpty || clean == 'none') return 'No Lyrics';
    final autoAligned = clean.contains('+auto-align');
    final base = clean.replaceFirst(RegExp(r'\+auto-align$'), '');
    const labels = {
      'db:lrclib': 'LRCLIB',
      'db:netease': 'NetEase',
      'db:lrclib-plain': 'LRCLIB Plain',
      'db:lrclib-plain+ai': 'LRCLIB + AI',
      'db:lyrics-ovh': 'Lyrics.ovh',
      'db:lyrics-ovh+ai': 'Lyrics.ovh + AI',
      'id3:sylt': 'Embedded ID3',
      'id3:lrc': 'Embedded LRC',
      'id3:uslt': 'Embedded Text',
      'yt:karaoke': 'YT Karaoke',
      'yt:cc': 'YT Captions',
      'yt:asr': 'YT Auto-ASR',
      'yt:asr+ai-gap': 'YT ASR + AI Gaps',
      'ai:word': 'Gemini AI Word',
      'ai:line': 'Gemini AI Audio',
      'ai:audio': 'Gemini AI Audio',
      'ai:instrumental': 'AI Instrumental Notes',
      'ai:youtube': 'Gemini AI YT',
      'manual:tap-sync': 'Tap-Synced',
      'manual:edit': 'Manual Edit',
      'manual:subtitle-import': 'Subtitle File',
      'manual:paste': 'Pasted Text',
      'suno:prompt': 'Suno Prompt',
    };
    final label = labels[base] ??
        base.replaceFirst('db:', '').replaceFirst('yt:', 'YT ').toUpperCase();
    return autoAligned ? '$label · Aligned' : label;
  }

  static String formatVersionBadge(String version) {
    final v = version.trim();
    return v.isEmpty ? 'Legacy' : 'v$v';
  }

  static String formatSongBadge(SongRecord song) {
    return '${formatOriginLabel(song)} · ${formatVersionBadge(song.lyricsEngineVersion)}';
  }
}

class EngineBreakdown {
  final String currentVersion;
  final int total;
  final int currentCount;
  final int outdatedCount;
  final int missingCount;
  final int manualCount;
  final int aiAsrCount;
  final int dbCount;
  final Map<String, int> byVersion;
  final Map<String, int> byOrigin;

  const EngineBreakdown({
    required this.currentVersion,
    required this.total,
    required this.currentCount,
    required this.outdatedCount,
    required this.missingCount,
    required this.manualCount,
    required this.aiAsrCount,
    required this.dbCount,
    required this.byVersion,
    required this.byOrigin,
  });
}
