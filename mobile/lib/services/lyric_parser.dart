import '../models/song.dart';

/// Dart port of the PC lyric-block parser (`server/lib/lyric-block-parser.js`)
/// so pasted lyrics are parsed and timed EXACTLY like on the PC app:
/// header detection, section labels, BPM-aware line timing, intensity.
final RegExp _sectionLineRe = RegExp(r'^\[([^\[\]]{1,80})\]\s*$');
final RegExp _bpmRe =
    RegExp(r'\b(\d{2,3})\s*(?:bpm|beats?\s*(?:per|\/)\s*min(?:ute)?)\b',
        caseSensitive: false);
final RegExp _quotedHeaderRe =
    RegExp(r'''^["“«'‘]([^"”»'’\n]{1,120})["”»'’]\s*(?:[—–\-:|•]\s*(.+))?$''');
final RegExp _unquotedHeaderRe = RegExp(r'^([^:\[\]\n]{1,90}?)\s+[—–]\s+(.+)$');
final RegExp _styleHintRe = RegExp(
  r'\b(bpm|synth|pop|rock|jazz|soul|r&b|hip[\s-]?hop|rap|lo[\s-]?fi|lofi|ambient|acoustic|piano|guitar|vocal|drums|bass|pads|edm|house|techno|trap|ballad|indie|folk|metal|punk|funk|disco|shoegaze|orchestral|cinematic|dreamy|calm|energetic|tape hiss|analog|soft|dark|warm|sad|chill|retro|electronic|phonk|reggae|bossa|blues|country|classical|choir|whisper|female|male|build|tempo|melancholic|ethereal|cyberpunk|synthwave)\b',
  caseSensitive: false,
);

class ParsedLyricBlock {
  final String title;
  final String artist;
  final String styleTags;
  final int? bpm;
  final List<LyricCue> cues;
  final String rawLyrics;
  final double durationSec;

  const ParsedLyricBlock({
    required this.title,
    required this.artist,
    required this.styleTags,
    required this.bpm,
    required this.cues,
    required this.rawLyrics,
    required this.durationSec,
  });

  List<String> get displayTags => extractDisplayTags(styleTags);
}

String _unwrapOuterBrackets(String raw) {
  var text = raw.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim();
  if (text.startsWith('[') && text.endsWith(']')) {
    final firstNewline = text.indexOf('\n');
    final firstLine =
        firstNewline >= 0 ? text.substring(0, firstNewline).trim() : text;
    if (!_sectionLineRe.hasMatch(firstLine) && firstNewline > 0) {
      text = text.substring(1, text.length - 1).trim();
    }
  }
  return text;
}

int? extractBpm(List<String?> texts) {
  for (final t in texts) {
    if (t == null || t.isEmpty) continue;
    final m = _bpmRe.firstMatch(t);
    if (m != null) {
      final val = int.tryParse(m.group(1) ?? '');
      if (val != null && val >= 40 && val <= 240) return val;
    }
  }
  return null;
}

List<String> extractDisplayTags(String styleTags) {
  if (styleTags.isEmpty) return const [];
  final raw = styleTags
      .replaceAll(RegExp(r'\.$'), '')
      .split(RegExp(r'[,;•|]+'))
      .map((s) => s.trim())
      .where((s) => s.length >= 2 && s.length <= 42);
  final seen = <String>{};
  final out = <String>[];
  for (final tag in raw) {
    if (!seen.add(tag.toLowerCase())) continue;
    out.add(tag);
    if (out.length >= 8) break;
  }
  return out;
}

String _classifyIntensity(String lower) {
  if (RegExp(r'^(solo|instrumental|interlude|break|guitar solo|synth solo|beat drop|music)$')
      .hasMatch(lower)) {
    return 'instrumental';
  }
  if (RegExp(r'whisper|hush|spoken|a\s*capella').hasMatch(lower)) return 'whisper';
  if (RegExp(r'pre[\s-]*chorus|build|rising|lift|crescendo|swell')
      .hasMatch(lower)) {
    return 'build';
  }
  if (RegExp(r'final\s*chorus|full|climax|explod|shout|anthem|drop|heavy|scream')
      .hasMatch(lower)) {
    return 'peak';
  }
  if (RegExp(r'chorus|hook|refrain').hasMatch(lower)) return 'peak';
  if (RegExp(r'soft|gentle|quiet|intro|outro|fade|acoustic|stripped|delicate')
      .hasMatch(lower)) {
    return 'soft';
  }
  if (RegExp(r'bridge').hasMatch(lower)) return 'build';
  return 'normal';
}

double _estimateLineWeight(String text) {
  final stripped = text.replaceAll(RegExp(r'[\p{P}\p{S}]', unicode: true), ' ').trim();
  final words = stripped.split(RegExp(r'\s+')).where((w) => w.isNotEmpty).length;
  final chars = stripped.replaceAll(RegExp(r'\s+'), '').length;
  final w = words * 1.15 + chars * 0.16;
  return w < 3.5 ? 3.5 : w;
}

List<LyricCue> buildBpmTimedCues(
  List<({String text, String section, String intensity})> lines, {
  int? bpm,
  double? durationSec,
}) {
  if (lines.isEmpty) return const [];
  final safeBpm = (bpm != null && bpm >= 40 && bpm <= 240) ? bpm : 96;
  final durationMs =
      (durationSec != null && durationSec > 5) ? (durationSec * 1000).round() : null;

  final beatMs = 60000 / safeBpm;
  final barMs = beatMs * 4;

  final rawDur = <int>[];
  final rawGap = <int>[];
  String? prevSection;
  for (var i = 0; i < lines.length; i++) {
    final line = lines[i];
    final sectionChanged = prevSection != null && line.section != prevSection;
    prevSection = line.section;
    final weight = _estimateLineWeight(line.text);
    var bars = weight / 6.2;
    if (bars < 1.0) bars = 1.0;
    if (bars > 3.2) bars = 3.2;
    rawDur.add((bars * barMs * 0.92).round());
    rawGap.add(i == 0
        ? 0
        : sectionChanged
            ? (barMs * (line.intensity == 'peak' ? 0.55 : 0.9)).round()
            : (beatMs * 0.35).round());
  }

  var introMs = (barMs * 2).round();
  var scale = 1.0;
  if (durationMs != null) {
    final totalRaw = <int>[
      for (var i = 0; i < lines.length; i++) rawGap[i] + rawDur[i]
    ].fold<int>(0, (a, b) => a + b);
    introMs = (durationMs * 0.065).round().clamp(2500, 18000);
    final outroMs = (durationMs * 0.065).round().clamp(2000, 18000);
    final usableMs = durationMs - introMs - outroMs;
    scale = totalRaw > 0 ? (usableMs < 4000 ? 4000 : usableMs) / totalRaw : 1.0;
  }

  final cues = <LyricCue>[];
  var cursor = introMs;
  for (var i = 0; i < lines.length; i++) {
    cursor += (rawGap[i] * scale).round();
    var dur = (rawDur[i] * scale).round();
    if (dur < 700) dur = 700;
    final startMs = cursor;
    final endMs = durationMs != null
        ? (startMs + dur < durationMs - 200 ? startMs + dur : durationMs - 200)
        : startMs + dur;
    cursor = endMs;
    cues.add(LyricCue(
      id: i,
      text: lines[i].text,
      section: lines[i].section,
      intensity: lines[i].intensity,
      startMs: startMs,
      endMs: endMs < startMs + 500 ? startMs + 500 : endMs,
      vocalStartMs: startMs,
      vocalEndMs: endMs - 120 > startMs + 450 ? endMs - 120 : startMs + 450,
    ));
  }
  return cues;
}

/// Parses `"Title" — style, 92 bpm` + `[Verse]` lyric blocks (Suno prompts too).
ParsedLyricBlock parseLyricBlock(
  String rawInput, {
  String title = '',
  String artist = '',
  String styleTags = '',
  int? bpm,
  double? durationSec,
}) {
  final cleaned = _unwrapOuterBrackets(rawInput);
  final allLines = cleaned.split('\n').map((l) => l.trim()).toList();

  var detectedTitle = '';
  var detectedStyle = '';
  var detectedArtist = '';
  var idx = 0;
  while (idx < allLines.length && allLines[idx].isEmpty) {
    idx++;
  }

  if (idx < allLines.length) {
    final first = allLines[idx];
    if (!_sectionLineRe.hasMatch(first)) {
      final qm = _quotedHeaderRe.firstMatch(first);
      if (qm != null) {
        detectedTitle = (qm.group(1) ?? '').trim();
        detectedStyle = (qm.group(2) ?? '').trim();
        idx++;
      } else {
        final um = _unquotedHeaderRe.firstMatch(first);
        final restIsSection = allLines
            .skip(idx + 1)
            .take(3)
            .any((l) => _sectionLineRe.hasMatch(l));
        if (um != null &&
            (_styleHintRe.hasMatch(um.group(2) ?? '') || restIsSection)) {
          detectedTitle = (um.group(1) ?? '').trim();
          detectedStyle = (um.group(2) ?? '').trim();
          idx++;
        } else if (RegExp(r'^title\s*:', caseSensitive: false).hasMatch(first)) {
          detectedTitle = first
              .replaceFirst(RegExp(r'^title\s*:\s*', caseSensitive: false), '')
              .replaceAll(RegExp(r'^["“]|["”]$'), '')
              .trim();
          idx++;
        }
      }
    }
  }

  for (var probe = 0; probe < 2 && idx < allLines.length; probe++) {
    final line = allLines[idx];
    if (line.isEmpty) {
      idx++;
      continue;
    }
    if (RegExp(r'^(?:style|tags|mood|genre|vibe)\s*:', caseSensitive: false)
        .hasMatch(line)) {
      final extra = line
          .replaceFirst(
              RegExp(r'^(?:style|tags|mood|genre|vibe)\s*:\s*',
                  caseSensitive: false),
              '')
          .trim();
      detectedStyle = detectedStyle.isEmpty ? extra : '$detectedStyle, $extra';
      idx++;
    } else if (RegExp(r'^(?:artist|by|singer)\s*:', caseSensitive: false)
        .hasMatch(line)) {
      detectedArtist = line
          .replaceFirst(RegExp(r'^(?:artist|by|singer)\s*:\s*', caseSensitive: false), '')
          .trim();
      idx++;
    } else {
      break;
    }
  }

  // Collect sections
  final flat = <({String text, String section, String intensity})>[];
  var curSection = '';
  var curIntensity = 'normal';
  for (var i = idx; i < allLines.length; i++) {
    final line = allLines[i];
    if (line.isEmpty) continue;
    final secMatch = _sectionLineRe.firstMatch(line);
    if (secMatch != null) {
      final label = (secMatch.group(1) ?? '').trim();
      final intensity = _classifyIntensity(label.toLowerCase());
      if (intensity == 'instrumental') continue;
      curSection = label;
      curIntensity = intensity;
      continue;
    }
    final inlineMatch = RegExp(r'^\[([^\[\]]{1,40})\]\s+(.+)$').firstMatch(line);
    if (inlineMatch != null) {
      final dirIntensity =
          _classifyIntensity((inlineMatch.group(1) ?? '').toLowerCase());
      final lyric = (inlineMatch.group(2) ?? '').trim();
      if (lyric.isNotEmpty) {
        flat.add((
          text: lyric,
          section: curSection,
          intensity: dirIntensity != 'normal' ? dirIntensity : curIntensity,
        ));
      }
      continue;
    }
    flat.add((text: line, section: curSection, intensity: curIntensity));
  }

  final mergedStyle = [styleTags, detectedStyle]
      .where((s) => s.trim().isNotEmpty)
      .fold<String>('', (acc, cur) {
    final clean = cur.trim();
    if (acc.isEmpty) return clean;
    if (acc.toLowerCase().contains(clean.toLowerCase())) return acc;
    if (clean.toLowerCase().contains(acc.toLowerCase())) return clean;
    return '$acc · $clean';
  });

  final usedBpm = bpm ?? extractBpm([detectedStyle, styleTags, cleaned]);
  final cues =
      buildBpmTimedCues(flat, bpm: usedBpm, durationSec: durationSec);
  final estimatedDuration = (durationSec != null && durationSec > 0)
      ? durationSec
      : cues.isNotEmpty
          ? (cues.last.endMs + 4000) / 1000.0
          : 0.0;

  return ParsedLyricBlock(
    title: title.trim().isNotEmpty
        ? title.trim()
        : (detectedTitle.isNotEmpty ? detectedTitle : 'Untitled Track'),
    artist: artist.trim().isNotEmpty ? artist.trim() : detectedArtist,
    styleTags: mergedStyle,
    bpm: usedBpm,
    cues: cues,
    rawLyrics: cleaned,
    durationSec: estimatedDuration,
  );
}

/// Detects a Suno / YouTube link inside any pasted or Android-shared text
/// (even when preceded by a video title or message) so the Add Song sheet
/// can jump to the right tab automatically (PC `handleSmartChange` parity).
({String kind, String url})? detectSongLink(String value) {
  final trimmed = value.trim();
  if (trimmed.isEmpty) return null;
  final suno = RegExp(
      r'https?://(?:www\.|app\.)?suno\.(?:com|ai)/\S+',
      caseSensitive: false);
  final youtube = RegExp(
      r'https?://(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)/\S+',
      caseSensitive: false);
  String cleanUrl(String raw) =>
      raw.replaceFirst(RegExp(r'''[)\]>.,;:"']+$'''), '');

  final sunoMatch = suno.firstMatch(trimmed);
  if (sunoMatch != null) {
    return (kind: 'suno', url: cleanUrl(sunoMatch.group(0)!));
  }
  final ytMatch = youtube.firstMatch(trimmed);
  if (ytMatch != null) {
    return (kind: 'youtube', url: cleanUrl(ytMatch.group(0)!));
  }
  return null;
}
