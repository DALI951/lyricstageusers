import 'package:flutter/material.dart';

int toEpochMs(dynamic value) {
  if (value is int) return value;
  if (value is num) return value.toInt();
  if (value is String && value.trim().isNotEmpty) {
    final parsedNum = int.tryParse(value.trim());
    if (parsedNum != null) return parsedNum;
    final dt = DateTime.tryParse(value.trim());
    if (dt != null) return dt.millisecondsSinceEpoch;
  }
  return 0;
}

Color parseHexColor(String? raw, Color fallback) {
  if (raw == null || raw.isEmpty) return fallback;
  final s = raw.trim();
  if (s.startsWith('#')) {
    final hex = s.substring(1);
    if (hex.length == 6) {
      final v = int.tryParse('FF$hex', radix: 16);
      if (v != null) return Color(v);
    } else if (hex.length == 8) {
      final v = int.tryParse(hex, radix: 16);
      if (v != null) return Color(v);
    }
  }
  return fallback;
}

class WordSpan {
  final String text;
  final int startMs;
  final int endMs;

  const WordSpan({
    required this.text,
    required this.startMs,
    required this.endMs,
  });

  factory WordSpan.fromJson(Map<String, dynamic> j) => WordSpan(
        text: (j['text'] ?? '').toString(),
        startMs: ((j['startMs'] as num?) ?? 0).round(),
        endMs: ((j['endMs'] as num?) ?? 0).round(),
      );

  Map<String, dynamic> toJson() => {
        'text': text,
        'startMs': startMs,
        'endMs': endMs,
      };
}

/// One vocal beat point (`{timeMs, progress}`) shipped by the PC aligner.
/// The karaoke sweeper interpolates word times along this curve so ad-libs and
/// held notes stay locked to the real vocals instead of a straight ramp.
class BeatPoint {
  final int timeMs;
  final double progress;

  const BeatPoint({required this.timeMs, required this.progress});

  factory BeatPoint.fromJson(Map<String, dynamic> j) => BeatPoint(
        timeMs: ((j['timeMs'] as num?) ?? 0).round(),
        progress: ((j['progress'] as num?) ?? 0).toDouble(),
      );

  Map<String, dynamic> toJson() => {'timeMs': timeMs, 'progress': progress};
}

class LyricCue {
  final int id;
  final String text;
  final String section;
  final String intensity;
  final int startMs;
  final int endMs;
  final List<WordSpan>? words;

  /// Real vocal window inside the cue (PC `vocalStartMs` / `vocalEndMs`).
  /// Without these the phone spreads words across the whole cue including the
  /// trailing silence, which is why karaoke always felt late on Android.
  final int vocalStartMs;
  final int vocalEndMs;
  final List<BeatPoint>? beats;
  final String beatsOrigin;

  const LyricCue({
    required this.id,
    required this.text,
    this.section = '',
    this.intensity = 'normal',
    required this.startMs,
    required this.endMs,
    this.words,
    this.vocalStartMs = -1,
    this.vocalEndMs = -1,
    this.beats,
    this.beatsOrigin = '',
  });

  factory LyricCue.fromJson(Map<String, dynamic> j, [int fallbackId = 0]) {
    final rawWords = j['words'];
    List<WordSpan>? parsedWords;
    if (rawWords is List && rawWords.isNotEmpty) {
      parsedWords = rawWords
          .whereType<Map>()
          .map((w) => WordSpan.fromJson(Map<String, dynamic>.from(w)))
          .toList();
    }
    final rawBeats = j['beats'];
    List<BeatPoint>? parsedBeats;
    if (rawBeats is List && rawBeats.isNotEmpty) {
      parsedBeats = rawBeats
          .whereType<Map>()
          .map((b) => BeatPoint.fromJson(Map<String, dynamic>.from(b)))
          .toList();
    }
    return LyricCue(
      id: (j['id'] is num) ? (j['id'] as num).toInt() : fallbackId,
      text: (j['text'] ?? '').toString(),
      section: (j['section'] ?? '').toString(),
      intensity: (j['intensity'] ?? 'normal').toString(),
      startMs: ((j['startMs'] as num?) ?? 0).round(),
      endMs: ((j['endMs'] as num?) ?? 0).round(),
      words: parsedWords,
      vocalStartMs: ((j['vocalStartMs'] as num?) ?? -1).round(),
      vocalEndMs: ((j['vocalEndMs'] as num?) ?? -1).round(),
      beats: parsedBeats,
      beatsOrigin: (j['beatsOrigin'] ?? '').toString(),
    );
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'text': text,
        'section': section,
        'intensity': intensity,
        'startMs': startMs,
        'endMs': endMs,
        'vocalStartMs': vocalStartMs >= startMs ? vocalStartMs : startMs,
        'vocalEndMs': vocalEndMs > startMs ? vocalEndMs : endMs,
        if (beats != null && beats!.isNotEmpty)
          'beats': beats!.map((b) => b.toJson()).toList(),
        if (beatsOrigin.isNotEmpty) 'beatsOrigin': beatsOrigin,
        if (words != null && words!.isNotEmpty)
          'words': words!.map((w) => w.toJson()).toList(),
      };
}

/// One timed musical note / chord phrase extracted directly from audio by Gemini AI.
class NoteCue {
  final int id;
  final int startMs;
  final int endMs;
  final List<String> notes;
  final String chord;
  final String instrument;
  final String section;
  final String intensity;
  final String motif;

  const NoteCue({
    required this.id,
    required this.startMs,
    required this.endMs,
    this.notes = const [],
    this.chord = '',
    this.instrument = 'Melody',
    this.section = '',
    this.intensity = 'normal',
    this.motif = '',
  });

  factory NoteCue.fromJson(Map<String, dynamic> j, [int fallbackId = 0]) {
    final rawNotes = j['notes'];
    final notes = <String>[];
    if (rawNotes is List) {
      for (final n in rawNotes) {
        final s = (n is Map ? (n['pitch'] ?? n['note'] ?? '') : (n ?? ''))
            .toString()
            .trim();
        if (s.isNotEmpty) notes.add(s);
      }
    } else if (rawNotes is String && rawNotes.trim().isNotEmpty) {
      for (final p in rawNotes.split(RegExp(r'[\s,→>-]+'))) {
        if (p.trim().isNotEmpty) notes.add(p.trim());
      }
    }
    final s = ((j['startMs'] as num?) ??
            (((j['start'] as num?) ?? 0) * 1000))
        .round()
        .clamp(0, 3600000);
    final eRaw = ((j['endMs'] as num?) ??
            (((j['end'] as num?) ?? ((s / 1000.0) + 2.8)) * 1000))
        .round();
    final e = eRaw > s + 300 ? eRaw : s + 2400;
    return NoteCue(
      id: (j['id'] is num) ? (j['id'] as num).toInt() : fallbackId,
      startMs: s,
      endMs: e,
      notes: notes,
      chord: (j['chord'] ?? '').toString().trim(),
      instrument: (j['instrument'] ?? 'Melody').toString().trim().isNotEmpty
          ? (j['instrument'] ?? 'Melody').toString().trim()
          : 'Melody',
      section: (j['section'] ?? '').toString().trim(),
      intensity: (j['intensity'] ?? 'normal').toString().trim(),
      motif: (j['motif'] ?? '').toString().trim(),
    );
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'startMs': startMs,
        'endMs': endMs,
        'notes': notes,
        'chord': chord,
        'instrument': instrument,
        'section': section,
        'intensity': intensity,
        'motif': motif,
      };
}

class SongPalette {
  final Color bgDeep;
  final Color bgMid;
  final Color orb1;
  final Color orb2;
  final Color accent;
  final Color lit;
  final String label;

  const SongPalette({
    this.bgDeep = const Color(0xFF120814),
    this.bgMid = const Color(0xFF241029),
    this.orb1 = const Color(0xFFFF6EB4),
    this.orb2 = const Color(0xFF8B5CF6),
    this.accent = const Color(0xFFFF8CC6),
    this.lit = const Color(0xFFFFB3DB),
    this.label = 'Dreamy Synth',
  });

  factory SongPalette.fromMood(Map<String, dynamic>? mood) {
    if (mood == null) return const SongPalette();
    final p = mood['palette'] is Map
        ? Map<String, dynamic>.from(mood['palette'] as Map)
        : const <String, dynamic>{};
    return SongPalette(
      bgDeep: parseHexColor(p['bgDeep']?.toString(), const Color(0xFF120814)),
      bgMid: parseHexColor(p['bgMid']?.toString(), const Color(0xFF241029)),
      orb1: parseHexColor(p['bgOrb1']?.toString(), const Color(0xFFFF6EB4)),
      orb2: parseHexColor(p['bgOrb2']?.toString(), const Color(0xFF8B5CF6)),
      accent: parseHexColor(p['accent']?.toString(), const Color(0xFFFF8CC6)),
      lit: parseHexColor(p['lit']?.toString(), const Color(0xFFFFB3DB)),
      label: (mood['label'] ?? 'Dreamy Synth').toString(),
    );
  }
}

class SongRecord {
  final String id;
  final String source; // 'suno' | 'youtube' | 'local' | 'paste'
  final String sourceUrl;
  final String externalId;
  final String youtubeId;
  final String remoteAudioUrl;
  final String remoteCoverUrl;
  final String localAudioFile; // filename inside app media/<id>/
  final String localCoverFile; // filename inside app media/<id>/
  final String audioMime;
  final String audioSource;
  final bool needsLanAudioTransfer;
  final String title;
  final String artist;
  final String styleTags;
  final List<String> displayTags;
  final double durationSec;
  final int? bpm;
  final String rawLyrics;
  final List<LyricCue> cues;
  final List<NoteCue> noteCues;
  final String musicalKey;
  final bool isInstrumental;
  final String notesModel;
  final int? notesUpdatedAt;
  final Map<String, Map<String, String>> tracks; // english, phonetic, lang:xx
  final String sourceLanguage;
  final String timingSource;
  final String lyricsEngineVersion;
  final String lyricsOrigin;
  final int? lyricsUpdatedAt;
  final double? syncConfidence;
  final String syncModel;
  final int syncOffsetMs;
  final Map<String, dynamic>? mood;
  final Map<String, dynamic>? insights;
  final bool favorite;
  final int playCount;
  final int? lastPlayedAt;
  final int createdAt;
  final int updatedAt;

  const SongRecord({
    required this.id,
    required this.source,
    this.sourceUrl = '',
    this.externalId = '',
    this.youtubeId = '',
    this.remoteAudioUrl = '',
    this.remoteCoverUrl = '',
    this.localAudioFile = '',
    this.localCoverFile = '',
    this.audioMime = 'audio/mpeg',
    this.audioSource = '',
    this.needsLanAudioTransfer = false,
    required this.title,
    this.artist = '',
    this.styleTags = '',
    this.displayTags = const [],
    this.durationSec = 0,
    this.bpm,
    this.rawLyrics = '',
    this.cues = const [],
    this.noteCues = const [],
    this.musicalKey = '',
    this.isInstrumental = false,
    this.notesModel = '',
    this.notesUpdatedAt,
    this.tracks = const {},
    this.sourceLanguage = 'auto',
    this.timingSource = 'none',
    this.lyricsEngineVersion = '',
    this.lyricsOrigin = '',
    this.lyricsUpdatedAt,
    this.syncConfidence,
    this.syncModel = '',
    this.syncOffsetMs = 0,
    this.mood,
    this.insights,
    this.favorite = false,
    this.playCount = 0,
    this.lastPlayedAt,
    required this.createdAt,
    required this.updatedAt,
  });

  bool get isYouTube => source == 'youtube' && youtubeId.isNotEmpty;
  bool get isSuno => source == 'suno';
  SongPalette get palette => SongPalette.fromMood(mood);

  String get bestRemoteCover => remoteCoverUrl.isNotEmpty
      ? remoteCoverUrl
      : (youtubeId.isNotEmpty
          ? 'https://i.ytimg.com/vi/$youtubeId/hqdefault.jpg'
          : '');

  String get bestSunoAudioUrl {
    if (remoteAudioUrl.startsWith('https://')) return remoteAudioUrl;
    if (source == 'suno' && externalId.isNotEmpty) {
      return 'https://cdn1.suno.ai/${externalId.toLowerCase()}.mp3';
    }
    return '';
  }

  String resolveTrackText(LyricCue cue, String trackKey) {
    if (trackKey == 'original' || trackKey == 'none') return cue.text;
    final map = tracks[trackKey];
    if (map == null) return cue.text;
    final val = map[cue.id.toString()];
    return (val != null && val.trim().isNotEmpty) ? val.trim() : cue.text;
  }

  SongRecord copyWith({
    String? title,
    String? artist,
    String? styleTags,
    List<String>? displayTags,
    String? localAudioFile,
    String? localCoverFile,
    String? remoteAudioUrl,
    String? remoteCoverUrl,
    String? audioMime,
    String? audioSource,
    bool? needsLanAudioTransfer,
    double? durationSec,
    int? bpm,
    String? rawLyrics,
    List<LyricCue>? cues,
    List<NoteCue>? noteCues,
    String? musicalKey,
    bool? isInstrumental,
    String? notesModel,
    int? notesUpdatedAt,
    Map<String, Map<String, String>>? tracks,
    String? sourceLanguage,
    String? timingSource,
    String? lyricsEngineVersion,
    String? lyricsOrigin,
    int? lyricsUpdatedAt,
    double? syncConfidence,
    String? syncModel,
    int? syncOffsetMs,
    Map<String, dynamic>? mood,
    Map<String, dynamic>? insights,
    bool? favorite,
    int? playCount,
    int? lastPlayedAt,
    int? updatedAt,
  }) {
    return SongRecord(
      id: id,
      source: source,
      sourceUrl: sourceUrl,
      externalId: externalId,
      youtubeId: youtubeId,
      remoteAudioUrl: remoteAudioUrl ?? this.remoteAudioUrl,
      remoteCoverUrl: remoteCoverUrl ?? this.remoteCoverUrl,
      localAudioFile: localAudioFile ?? this.localAudioFile,
      localCoverFile: localCoverFile ?? this.localCoverFile,
      audioMime: audioMime ?? this.audioMime,
      audioSource: audioSource ?? this.audioSource,
      needsLanAudioTransfer:
          needsLanAudioTransfer ?? this.needsLanAudioTransfer,
      title: title ?? this.title,
      artist: artist ?? this.artist,
      styleTags: styleTags ?? this.styleTags,
      displayTags: displayTags ?? this.displayTags,
      durationSec: durationSec ?? this.durationSec,
      bpm: bpm ?? this.bpm,
      rawLyrics: rawLyrics ?? this.rawLyrics,
      cues: cues ?? this.cues,
      noteCues: noteCues ?? this.noteCues,
      musicalKey: musicalKey ?? this.musicalKey,
      isInstrumental: isInstrumental ?? this.isInstrumental,
      notesModel: notesModel ?? this.notesModel,
      notesUpdatedAt: notesUpdatedAt ?? this.notesUpdatedAt,
      tracks: tracks ?? this.tracks,
      sourceLanguage: sourceLanguage ?? this.sourceLanguage,
      timingSource: timingSource ?? this.timingSource,
      lyricsEngineVersion: lyricsEngineVersion ?? this.lyricsEngineVersion,
      lyricsOrigin: lyricsOrigin ?? this.lyricsOrigin,
      lyricsUpdatedAt: lyricsUpdatedAt ?? this.lyricsUpdatedAt,
      syncConfidence: syncConfidence ?? this.syncConfidence,
      syncModel: syncModel ?? this.syncModel,
      syncOffsetMs: syncOffsetMs ?? this.syncOffsetMs,
      mood: mood ?? this.mood,
      insights: insights ?? this.insights,
      favorite: favorite ?? this.favorite,
      playCount: playCount ?? this.playCount,
      lastPlayedAt: lastPlayedAt ?? this.lastPlayedAt,
      createdAt: createdAt,
      updatedAt: updatedAt ?? this.updatedAt,
    );
  }

  factory SongRecord.fromJson(Map<String, dynamic> j) {
    final rawCues = j['cues'];
    final cues = <LyricCue>[];
    if (rawCues is List) {
      for (var i = 0; i < rawCues.length; i++) {
        final item = rawCues[i];
        if (item is Map) {
          cues.add(LyricCue.fromJson(Map<String, dynamic>.from(item), i));
        }
      }
    }
    final rawNoteCues = j['noteCues'];
    final noteCues = <NoteCue>[];
    if (rawNoteCues is List) {
      for (var i = 0; i < rawNoteCues.length; i++) {
        final item = rawNoteCues[i];
        if (item is Map) {
          noteCues.add(NoteCue.fromJson(Map<String, dynamic>.from(item), i));
        }
      }
    }
    final tracks = <String, Map<String, String>>{};
    if (j['tracks'] is Map) {
      (j['tracks'] as Map).forEach((k, v) {
        if (v is Map) {
          final inner = <String, String>{};
          v.forEach((ik, iv) {
            if (iv != null) inner[ik.toString()] = iv.toString();
          });
          tracks[k.toString()] = inner;
        }
      });
    }
    final displayTags = <String>[];
    if (j['displayTags'] is List) {
      for (final t in (j['displayTags'] as List)) {
        if (t != null && t.toString().trim().isNotEmpty) {
          displayTags.add(t.toString().trim());
        }
      }
    }
    final now = DateTime.now().millisecondsSinceEpoch;
    final src = (j['source'] ?? 'paste').toString();
    final extId = (j['externalId'] ?? '').toString();
    final ytId = (j['youtubeId'] ?? (src == 'youtube' ? extId : '')).toString();
    final rawCoverUrl = (j['coverUrl'] ?? '').toString();
    final remoteCover = (j['remoteCoverUrl'] ?? '').toString().isNotEmpty
        ? j['remoteCoverUrl'].toString()
        : (rawCoverUrl.startsWith('https://')
            ? rawCoverUrl
            : (ytId.isNotEmpty
                ? 'https://i.ytimg.com/vi/$ytId/hqdefault.jpg'
                : ''));

    return SongRecord(
      id: (j['id'] ?? '').toString(),
      source: src,
      sourceUrl: (j['sourceUrl'] ?? '').toString(),
      externalId: extId,
      youtubeId: ytId,
      remoteAudioUrl: (j['remoteAudioUrl'] ?? '').toString(),
      remoteCoverUrl: remoteCover,
      localAudioFile: (j['localAudioFile'] ?? '').toString(),
      localCoverFile: (j['localCoverFile'] ?? '').toString(),
      audioMime: (j['audioMime'] ?? 'audio/mpeg').toString(),
      audioSource: (j['audioSource'] ?? '').toString(),
      needsLanAudioTransfer: j['needsLanAudioTransfer'] == true,
      title: (j['title'] ?? 'Untitled').toString(),
      artist: (j['artist'] ?? '').toString(),
      styleTags: (j['styleTags'] ?? '').toString(),
      displayTags: displayTags,
      durationSec: ((j['durationSec'] as num?) ?? 0).toDouble(),
      bpm: j['bpm'] is num ? (j['bpm'] as num).round() : null,
      rawLyrics: (j['rawLyrics'] ?? '').toString(),
      cues: cues,
      noteCues: noteCues,
      musicalKey: (j['musicalKey'] ?? '').toString(),
      isInstrumental: j['isInstrumental'] == true,
      notesModel: (j['notesModel'] ?? '').toString(),
      notesUpdatedAt: j['notesUpdatedAt'] != null &&
              toEpochMs(j['notesUpdatedAt']) > 0
          ? toEpochMs(j['notesUpdatedAt'])
          : null,
      tracks: tracks,
      sourceLanguage: (j['sourceLanguage'] ?? 'auto').toString(),
      timingSource: (j['timingSource'] ?? 'none').toString(),
      lyricsEngineVersion: (j['lyricsEngineVersion'] ?? '').toString(),
      lyricsOrigin: (j['lyricsOrigin'] ?? '').toString(),
      lyricsUpdatedAt: j['lyricsUpdatedAt'] != null &&
              toEpochMs(j['lyricsUpdatedAt']) > 0
          ? toEpochMs(j['lyricsUpdatedAt'])
          : null,
      syncConfidence: j['syncConfidence'] is num
          ? (j['syncConfidence'] as num).toDouble()
          : null,
      syncModel: (j['syncModel'] ?? '').toString(),
      syncOffsetMs: ((j['syncOffsetMs'] as num?) ?? 0).round(),
      mood: j['mood'] is Map
          ? Map<String, dynamic>.from(j['mood'] as Map)
          : null,
      insights: j['insights'] is Map
          ? Map<String, dynamic>.from(j['insights'] as Map)
          : null,
      favorite: j['favorite'] == true,
      playCount: ((j['playCount'] as num?) ?? 0).round(),
      lastPlayedAt:
          j['lastPlayedAt'] != null ? toEpochMs(j['lastPlayedAt']) : null,
      createdAt: toEpochMs(j['createdAt']) > 0 ? toEpochMs(j['createdAt']) : now,
      updatedAt: toEpochMs(j['updatedAt']) > 0 ? toEpochMs(j['updatedAt']) : now,
    );
  }

  /// Portable JSON matching PC server's `stripSongForPortableSync` (NO local disk audio!)
  Map<String, dynamic> toPortableJson() => {
        'id': id,
        'source': source,
        'sourceUrl': sourceUrl,
        'externalId': externalId,
        'youtubeId': youtubeId,
        'remoteAudioUrl': bestSunoAudioUrl,
        'remoteCoverUrl': bestRemoteCover,
        'audioMime': audioMime,
        'audioSource': audioSource,
        'needsLanAudioTransfer': needsLanAudioTransfer ||
            ((source == 'local' || source == 'paste') &&
                localAudioFile.isNotEmpty),
        'title': title,
        'artist': artist,
        'styleTags': styleTags,
        'displayTags': displayTags,
        'durationSec': durationSec,
        if (bpm != null) 'bpm': bpm,
        'rawLyrics': rawLyrics,
        'cues': cues.map((c) => c.toJson()).toList(),
        if (noteCues.isNotEmpty)
          'noteCues': noteCues.map((n) => n.toJson()).toList(),
        if (musicalKey.isNotEmpty) 'musicalKey': musicalKey,
        'isInstrumental': isInstrumental,
        if (notesModel.isNotEmpty) 'notesModel': notesModel,
        if (notesUpdatedAt != null) 'notesUpdatedAt': notesUpdatedAt,
        'tracks': tracks,
        'sourceLanguage': sourceLanguage,
        'timingSource': timingSource,
        'lyricsEngineVersion': lyricsEngineVersion,
        'lyricsOrigin': lyricsOrigin,
        if (lyricsUpdatedAt != null) 'lyricsUpdatedAt': lyricsUpdatedAt,
        'syncConfidence': syncConfidence,
        'syncModel': syncModel,
        'syncOffsetMs': syncOffsetMs,
        if (mood != null) 'mood': mood,
        if (insights != null) 'insights': insights,
        'favorite': favorite,
        'playCount': playCount,
        'lastPlayedAt': lastPlayedAt,
        'createdAt': createdAt,
        'updatedAt': updatedAt,
      };

  Map<String, dynamic> toLocalJson() => {
        ...toPortableJson(),
        'localAudioFile': localAudioFile,
        'localCoverFile': localCoverFile,
      };
}

class PlaylistRecord {
  final String id;
  final String name;
  final String color;
  final List<String> songIds;
  final int createdAt;
  final int updatedAt;

  const PlaylistRecord({
    required this.id,
    required this.name,
    this.color = '#ff8cc6',
    this.songIds = const [],
    required this.createdAt,
    required this.updatedAt,
  });

  factory PlaylistRecord.fromJson(Map<String, dynamic> j) {
    final now = DateTime.now().millisecondsSinceEpoch;
    return PlaylistRecord(
      id: (j['id'] ?? '').toString(),
      name: (j['name'] ?? 'Playlist').toString(),
      color: (j['color'] ?? '#ff8cc6').toString(),
      songIds: (j['songIds'] is List)
          ? (j['songIds'] as List).map((e) => e.toString()).toList()
          : const [],
      createdAt: toEpochMs(j['createdAt']) > 0 ? toEpochMs(j['createdAt']) : now,
      updatedAt: toEpochMs(j['updatedAt']) > 0 ? toEpochMs(j['updatedAt']) : now,
    );
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'name': name,
        'color': color,
        'songIds': songIds,
        'createdAt': createdAt,
        'updatedAt': updatedAt,
      };
}

String formatDuration(double sec) {
  final total = sec.isFinite && sec > 0 ? sec.floor() : 0;
  final m = total ~/ 60;
  final s = total % 60;
  return '${m.toString().padLeft(2, '0')}:${s.toString().padLeft(2, '0')}';
}

({int activeIdx, int nextIdx}) findActiveCueIndex(
    List<LyricCue> cues, int nowMs) {
  if (cues.isEmpty) return (activeIdx: -1, nextIdx: -1);

  var lo = 0;
  var hi = cues.length - 1;
  var candidate = -1;
  while (lo <= hi) {
    final mid = (lo + hi) >> 1;
    if (cues[mid].startMs <= nowMs) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (candidate >= 0 && nowMs <= cues[candidate].endMs) {
    return (
      activeIdx: candidate,
      nextIdx: candidate + 1 < cues.length ? candidate + 1 : -1,
    );
  }

  // Smooth handoff & micro-breath bridge (matches PC karaoke.js):
  // - 65ms lookahead right before next line starts so the first word lights up on beat
  // - Hold previous line across tiny <= 420ms breath gaps so stage doesn't flicker dim
  final nextIdx = candidate + 1 < cues.length ? candidate + 1 : -1;
  if (nextIdx >= 0) {
    final nextStart = cues[nextIdx].startMs;
    if (nextStart - nowMs <= 65 && nextStart - nowMs >= 0) {
      return (
        activeIdx: nextIdx,
        nextIdx: nextIdx + 1 < cues.length ? nextIdx + 1 : -1,
      );
    }
    if (candidate >= 0) {
      final gapMs = nextStart - cues[candidate].endMs;
      if (gapMs > 0 && gapMs <= 420) {
        return (activeIdx: candidate, nextIdx: nextIdx);
      }
    }
  }

  return (activeIdx: -1, nextIdx: nextIdx);
}

({int activeIdx, int nextIdx}) findActiveNoteIndex(
    List<NoteCue> noteCues, int nowMs) {
  if (noteCues.isEmpty) return (activeIdx: -1, nextIdx: -1);

  var lo = 0;
  var hi = noteCues.length - 1;
  var candidate = -1;
  while (lo <= hi) {
    final mid = (lo + hi) >> 1;
    if (noteCues[mid].startMs <= nowMs) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (candidate >= 0 && nowMs <= noteCues[candidate].endMs) {
    return (
      activeIdx: candidate,
      nextIdx: candidate + 1 < noteCues.length ? candidate + 1 : -1,
    );
  }

  final nextIdx = candidate + 1 < noteCues.length ? candidate + 1 : -1;
  if (nextIdx >= 0) {
    final nextStart = noteCues[nextIdx].startMs;
    if (nextStart - nowMs <= 55 && nextStart - nowMs >= 0) {
      return (
        activeIdx: nextIdx,
        nextIdx: nextIdx + 1 < noteCues.length ? nextIdx + 1 : -1,
      );
    }
  }
  return (activeIdx: -1, nextIdx: nextIdx);
}
