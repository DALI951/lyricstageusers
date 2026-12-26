import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';
import 'package:http/http.dart' as http;
import '../models/song.dart';
import 'media_importer.dart';

/// Result of looking up embedded (ID3v2 / FLAC) or LRCLIB lyrics for a track.
class LocalLyricsResult {
  final bool found;
  final bool synced;
  final String source; // 'id3-sylt' | 'id3-lrc' | 'id3-uslt' | 'lrclib' | 'lrclib-plain' | 'id3-meta'
  final String timingSource; // 'id3-synced' | 'lrclib' | 'bpm' | 'none'
  final String title;
  final String artist;
  final String album;
  final String rawLyrics;
  final List<LyricCue> cues;
  final double durationSec;

  const LocalLyricsResult({
    required this.found,
    required this.synced,
    required this.source,
    required this.timingSource,
    this.title = '',
    this.artist = '',
    this.album = '',
    this.rawLyrics = '',
    this.cues = const [],
    this.durationSec = 0,
  });
}

class LyricsFetcher {
  static const String _lrclibBase = 'https://lrclib.net/api';
  static const String _userAgent =
      'LyricStage-Android/2.4 (https://github.com/DALI951/lyricstage)';

  static const Set<String> _genericArtists = {
    '',
    'unknown',
    'unknown artist',
    'local track',
    'custom track',
    'various artists',
    'youtube',
    'suno',
    'suno ai',
  };

  // ---- LRC parser -----------------------------------------------------------

  static int? _parseClockToMs(String raw) {
    final s = raw.trim().replaceAll(',', '.');
    final parts = s.split(':');
    if (parts.length == 2) {
      final m = int.tryParse(parts[0]);
      final sec = double.tryParse(parts[1]);
      if (m != null && sec != null && sec.isFinite) {
        return max(0, (m * 60000 + sec * 1000).round());
      }
    } else if (parts.length == 3) {
      final h = int.tryParse(parts[0]);
      final m = int.tryParse(parts[1]);
      final sec = double.tryParse(parts[2]);
      if (h != null && m != null && sec != null && sec.isFinite) {
        return max(0, (h * 3600000 + m * 60000 + sec * 1000).round());
      }
    }
    return null;
  }

  static bool looksLikeLrc(String text) =>
      RegExp(r'\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]').hasMatch(text);

  /// Parses standard & enhanced word-level `.lrc` content into `LyricCue`s.
  static ({
    List<LyricCue> cues,
    String rawLyrics,
    String title,
    String artist,
    String album,
    double durationSec,
  }) parseLrcContent(String content) {
    final lines = content.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
    var title = '';
    var artist = '';
    var album = '';
    var offsetMs = 0;

    final metaRe = RegExp(r'^\[(ti|ar|al|offset):([^\]]*)\]$', caseSensitive: false);
    final timeTagRe = RegExp(r'\[(\d{1,3}:\d{2}(?:[.:]\d{1,3})?)\]');
    final wordTagRe = RegExp(r'<(\d{1,3}:\d{2}(?:[.:]\d{1,3})?)>\s*([^<]*)');

    final rawEntries = <({int startMs, String text, List<({String text, int startMs})>? words})>[];

    for (final rawLine in lines) {
      final trimmed = rawLine.trim();
      if (trimmed.isEmpty) continue;

      final mm = metaRe.firstMatch(trimmed);
      if (mm != null) {
        final k = mm.group(1)!.toLowerCase();
        final v = mm.group(2)!.trim();
        if (k == 'ti') {
          title = v;
        } else if (k == 'ar') {
          artist = v;
        } else if (k == 'al') {
          album = v;
        } else if (k == 'offset') {
          offsetMs = int.tryParse(v) ?? 0;
        }
        continue;
      }

      final timestamps = <int>[];
      for (final m in timeTagRe.allMatches(trimmed)) {
        final ms = _parseClockToMs(m.group(1)!);
        if (ms != null) timestamps.add(ms);
      }
      if (timestamps.isEmpty) continue;

      final body = trimmed.replaceAll(timeTagRe, '').trim();
      if (body.isEmpty) continue;

      final parsedWords = <({String text, int startMs})>[];
      for (final wm in wordTagRe.allMatches(body)) {
        final wMs = _parseClockToMs(wm.group(1)!);
        final wTxt = wm.group(2)!.trim();
        if (wMs != null && wTxt.isNotEmpty) {
          parsedWords.add((text: wTxt, startMs: max(0, wMs + offsetMs)));
        }
      }

      final plainText = parsedWords.isNotEmpty
          ? parsedWords.map((w) => w.text).join(' ')
          : body.replaceAll(RegExp(r'<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>'), '').trim();
      if (plainText.isEmpty) continue;

      for (final ts in timestamps) {
        rawEntries.add((
          startMs: max(0, ts + offsetMs),
          text: plainText,
          words: parsedWords.isNotEmpty && timestamps.length == 1 ? parsedWords : null,
        ));
      }
    }

    rawEntries.sort((a, b) => a.startMs.compareTo(b.startMs));

    final cues = <LyricCue>[];
    for (var i = 0; i < rawEntries.length; i++) {
      final entry = rawEntries[i];
      final nextStart = i < rawEntries.length - 1
          ? rawEntries[i + 1].startMs
          : entry.startMs + 4200;
      final endMs = max<int>(
        entry.startMs + 450,
        min<int>(entry.startMs + 12000, nextStart - 60),
      );
      List<WordSpan>? words;
      if (entry.words != null && entry.words!.isNotEmpty) {
        words = [
          for (var wi = 0; wi < entry.words!.length; wi++)
            WordSpan(
              text: entry.words![wi].text,
              startMs: entry.words![wi].startMs,
              endMs: wi < entry.words!.length - 1
                  ? max<int>(entry.words![wi].startMs + 60, entry.words![wi + 1].startMs)
                  : max<int>(entry.words![wi].startMs + 120, endMs),
            ),
        ];
      }
      cues.add(
        LyricCue(
          id: i,
          text: entry.text,
          startMs: entry.startMs,
          endMs: endMs,
          vocalStartMs: entry.startMs,
          vocalEndMs: endMs,
          words: words,
        ),
      );
    }

    final durationSec = cues.isNotEmpty ? (cues.last.endMs / 1000.0 + 2.0) : 0.0;
    return (
      cues: cues,
      rawLyrics: cues.map((c) => c.text).join('\n'),
      title: title,
      artist: artist,
      album: album,
      durationSec: durationSec,
    );
  }

  // ---- Embedded ID3v2 & FLAC parser -----------------------------------------

  static int _readSynchsafe32(Uint8List buf, int offset) =>
      ((buf[offset] & 0x7f) << 21) |
      ((buf[offset + 1] & 0x7f) << 14) |
      ((buf[offset + 2] & 0x7f) << 7) |
      (buf[offset + 3] & 0x7f);

  static int _readUint32BE(Uint8List buf, int offset) =>
      ((buf[offset] & 0xff) << 24) |
      ((buf[offset + 1] & 0xff) << 16) |
      ((buf[offset + 2] & 0xff) << 8) |
      (buf[offset + 3] & 0xff);

  static int _readUint32LE(Uint8List buf, int offset) =>
      (buf[offset] & 0xff) |
      ((buf[offset + 1] & 0xff) << 8) |
      ((buf[offset + 2] & 0xff) << 16) |
      ((buf[offset + 3] & 0xff) << 24);

  static String _decodeUtf16(Uint8List bytes, {bool forceBigEndian = false}) {
    if (bytes.isEmpty) return '';
    var start = 0;
    var bigEndian = forceBigEndian;
    if (!forceBigEndian && bytes.length >= 2) {
      if (bytes[0] == 0xff && bytes[1] == 0xfe) {
        bigEndian = false;
        start = 2;
      } else if (bytes[0] == 0xfe && bytes[1] == 0xff) {
        bigEndian = true;
        start = 2;
      }
    }
    final pairCount = (bytes.length - start) ~/ 2;
    if (pairCount <= 0) return '';
    final codeUnits = Uint16List(pairCount);
    for (var i = 0; i < pairCount; i++) {
      final b0 = bytes[start + i * 2];
      final b1 = bytes[start + i * 2 + 1];
      codeUnits[i] = bigEndian ? ((b0 << 8) | b1) : ((b1 << 8) | b0);
    }
    return String.fromCharCodes(codeUnits);
  }

  static String _decodeId3Text(int encoding, Uint8List bytes) {
    if (bytes.isEmpty) return '';
    String out;
    if (encoding == 0) {
      out = latin1.decode(bytes, allowInvalid: true);
    } else if (encoding == 1) {
      out = _decodeUtf16(bytes);
    } else if (encoding == 2) {
      out = _decodeUtf16(bytes, forceBigEndian: true);
    } else {
      out = utf8.decode(bytes, allowMalformed: true);
    }
    return out.replaceAll(RegExp(r'\x00+$'), '');
  }

  static int _findNullTerminator(Uint8List buf, int start, int encoding) {
    if (encoding == 1 || encoding == 2) {
      for (var i = start; i + 1 < buf.length; i += 2) {
        if (buf[i] == 0 && buf[i + 1] == 0) return i;
      }
      return -1;
    }
    for (var i = start; i < buf.length; i++) {
      if (buf[i] == 0) return i;
    }
    return -1;
  }

  static int _nullTermWidth(int encoding) => (encoding == 1 || encoding == 2) ? 2 : 1;

  /// Extracts embedded lyrics & tags from MP3 (ID3v2.3/2.4) or FLAC bytes.
  static LocalLyricsResult? extractEmbeddedAudioLyrics(Uint8List buf) {
    if (buf.length < 10) return null;

    var title = '';
    var artist = '';
    var album = '';
    var unsyncedLyrics = '';
    final syltEntries = <({int startMs, String text})>[];

    if (buf[0] == 0x49 && buf[1] == 0x44 && buf[2] == 0x33) {
      // ID3v2
      final versionMajor = buf[3];
      if (versionMajor != 3 && versionMajor != 4) return null;
      final flags = buf[5];
      final tagSize = _readSynchsafe32(buf, 6);
      final tagEnd = min(buf.length, 10 + tagSize);
      var pos = 10;

      if ((flags & 0x40) != 0 && pos + 4 <= tagEnd) {
        final extSize = versionMajor == 4
            ? _readSynchsafe32(buf, pos)
            : _readUint32BE(buf, pos);
        pos += versionMajor == 4 ? extSize : 4 + extSize;
      }

      final frameIdRe = RegExp(r'^[A-Z0-9]{4}$');
      while (pos + 10 <= tagEnd) {
        if (buf[pos] == 0) break;
        final frameId = latin1.decode(buf.sublist(pos, pos + 4), allowInvalid: true);
        if (!frameIdRe.hasMatch(frameId)) break;

        final frameSize = versionMajor == 4
            ? _readSynchsafe32(buf, pos + 4)
            : _readUint32BE(buf, pos + 4);
        if (frameSize <= 0 || pos + 10 + frameSize > tagEnd) break;

        final dataStart = pos + 10;
        final frameData = Uint8List.sublistView(buf, dataStart, dataStart + frameSize);
        pos = dataStart + frameSize;

        if (frameId == 'TIT2' || frameId == 'TPE1' || frameId == 'TALB') {
          final enc = frameData[0];
          final val = _decodeId3Text(enc, Uint8List.sublistView(frameData, 1)).trim();
          if (frameId == 'TIT2' && val.isNotEmpty && title.isEmpty) title = val;
          if (frameId == 'TPE1' && val.isNotEmpty && artist.isEmpty) artist = val;
          if (frameId == 'TALB' && val.isNotEmpty && album.isEmpty) album = val;
        } else if (frameId == 'USLT' && frameData.length > 5) {
          final enc = frameData[0];
          final descEnd = _findNullTerminator(frameData, 4, enc);
          final textStart = descEnd >= 0 ? descEnd + _nullTermWidth(enc) : 4;
          if (textStart < frameData.length) {
            final lyrics = _decodeId3Text(
              enc,
              Uint8List.sublistView(frameData, textStart),
            ).trim();
            if (lyrics.length > unsyncedLyrics.length) {
              unsyncedLyrics = lyrics;
            }
          }
        } else if (frameId == 'SYLT' && frameData.length > 7) {
          final enc = frameData[0];
          final tsFormat = frameData[4]; // 2 = milliseconds
          if (tsFormat != 2) continue;
          final descEnd = _findNullTerminator(frameData, 6, enc);
          if (descEnd < 0) continue;
          final termW = _nullTermWidth(enc);
          var p = descEnd + termW;
          while (p < frameData.length) {
            final textEnd = _findNullTerminator(frameData, p, enc);
            if (textEnd < 0 || textEnd + termW + 4 > frameData.length) break;
            final text = _decodeId3Text(
              enc,
              Uint8List.sublistView(frameData, p, textEnd),
            ).replaceAll(RegExp(r'\r?\n'), ' ').trim();
            final tsMs = _readUint32BE(frameData, textEnd + termW);
            p = textEnd + termW + 4;
            if (text.isNotEmpty) {
              syltEntries.add((startMs: tsMs, text: text));
            }
          }
        }
      }
    } else if (buf[0] == 0x66 && buf[1] == 0x4c && buf[2] == 0x61 && buf[3] == 0x43) {
      // FLAC Vorbis comments
      var pos = 4;
      while (pos + 4 <= buf.length) {
        final header = buf[pos];
        final isLast = (header & 0x80) != 0;
        final blockType = header & 0x7f;
        final blockLen = (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3];
        pos += 4;
        if (pos + blockLen > buf.length) break;

        if (blockType == 4 && blockLen >= 8) {
          var p = pos;
          final vendorLen = _readUint32LE(buf, p);
          p += 4 + vendorLen;
          if (p + 4 <= pos + blockLen) {
            final count = _readUint32LE(buf, p);
            p += 4;
            for (var i = 0; i < count && p + 4 <= pos + blockLen; i++) {
              final cLen = _readUint32LE(buf, p);
              p += 4;
              if (p + cLen > pos + blockLen) break;
              final entry = utf8.decode(
                Uint8List.sublistView(buf, p, p + cLen),
                allowMalformed: true,
              );
              p += cLen;
              final eq = entry.indexOf('=');
              if (eq <= 0) continue;
              final key = entry.substring(0, eq).toUpperCase();
              final val = entry.substring(eq + 1).trim();
              if (key == 'TITLE' && val.isNotEmpty && title.isEmpty) {
                title = val;
              } else if (key == 'ARTIST' && val.isNotEmpty && artist.isEmpty) {
                artist = val;
              } else if (key == 'ALBUM' && val.isNotEmpty && album.isEmpty) {
                album = val;
              } else if ((key == 'LYRICS' || key == 'UNSYNCEDLYRICS') &&
                  val.length > unsyncedLyrics.length) {
                unsyncedLyrics = val;
              }
            }
          }
        }
        pos += blockLen;
        if (isLast) break;
      }
    } else {
      return null;
    }

    if (syltEntries.isNotEmpty) {
      syltEntries.sort((a, b) => a.startMs.compareTo(b.startMs));
      final cues = <LyricCue>[];
      for (var i = 0; i < syltEntries.length; i++) {
        final entry = syltEntries[i];
        final nextStart = i < syltEntries.length - 1
            ? syltEntries[i + 1].startMs
            : entry.startMs + 4200;
        final endMs = max<int>(
          entry.startMs + 400,
          min<int>(entry.startMs + 12000, nextStart - 60),
        );
        cues.add(
          LyricCue(
            id: i,
            text: entry.text,
            startMs: entry.startMs,
            endMs: endMs,
            vocalStartMs: entry.startMs,
            vocalEndMs: endMs,
          ),
        );
      }
      return LocalLyricsResult(
        found: true,
        synced: true,
        source: 'id3-sylt',
        timingSource: 'id3-synced',
        title: title,
        artist: artist,
        album: album,
        rawLyrics: cues.map((c) => c.text).join('\n'),
        cues: cues,
        durationSec: cues.isNotEmpty ? (cues.last.endMs / 1000.0 + 2.0) : 0,
      );
    }

    if (unsyncedLyrics.isNotEmpty && looksLikeLrc(unsyncedLyrics)) {
      final lrc = parseLrcContent(unsyncedLyrics);
      if (lrc.cues.isNotEmpty) {
        return LocalLyricsResult(
          found: true,
          synced: true,
          source: 'id3-lrc',
          timingSource: 'id3-synced',
          title: title.isNotEmpty ? title : lrc.title,
          artist: artist.isNotEmpty ? artist : lrc.artist,
          album: album.isNotEmpty ? album : lrc.album,
          rawLyrics: lrc.rawLyrics,
          cues: lrc.cues,
          durationSec: lrc.durationSec,
        );
      }
    }

    if (unsyncedLyrics.isNotEmpty) {
      return LocalLyricsResult(
        found: true,
        synced: false,
        source: 'id3-uslt',
        timingSource: 'bpm',
        title: title,
        artist: artist,
        album: album,
        rawLyrics: unsyncedLyrics,
      );
    }

    if (title.isNotEmpty || artist.isNotEmpty || album.isNotEmpty) {
      return LocalLyricsResult(
        found: false,
        synced: false,
        source: 'id3-meta',
        timingSource: 'none',
        title: title,
        artist: artist,
        album: album,
      );
    }

    return null;
  }

  /// Reads up to the first 4 MB of [file] and extracts embedded audio tags/lyrics.
  static Future<LocalLyricsResult?> extractEmbeddedAudioLyricsFromFile(File file) async {
    try {
      if (!file.existsSync()) return null;
      final raf = await file.open();
      try {
        final len = await raf.length();
        final toRead = min(len, 4 * 1024 * 1024);
        final bytes = await raf.read(toRead);
        return extractEmbeddedAudioLyrics(bytes);
      } finally {
        await raf.close();
      }
    } catch (_) {
      return null;
    }
  }

  // ---- Metadata cleaning & LRCLIB API ---------------------------------------

  static String _normalizeCompare(String s) => s
      .toLowerCase()
      .replaceAll(RegExp(r'[^a-z0-9\u00C0-\u024F\u0400-\u04FF\u0600-\u06FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]+'), ' ')
      .replaceAll(RegExp(r'\s+'), ' ')
      .trim();

  static String _cleanChannelArtist(String raw) {
    var a = raw.trim();
    if (a.isEmpty) return '';
    if (_genericArtists.contains(a.toLowerCase())) return '';
    a = a.replaceFirst(RegExp(r'\s*-\s*Topic$', caseSensitive: false), '').trim();
    if (RegExp(r'vevo$', caseSensitive: false).hasMatch(a) && a.length > 5) {
      a = a.replaceFirst(RegExp(r'vevo$', caseSensitive: false), '').trim();
      if (!a.contains(' ')) {
        a = a.replaceAllMapped(RegExp(r'([a-z])([A-Z])'), (m) => '${m[1]} ${m[2]}');
      }
    }
    final stripped = a
        .replaceFirst(
          RegExp(
            r'\s+(?:official(?:\s+music)?(?:\s+channel)?|music\s+channel|tv|lyrics?)$',
            caseSensitive: false,
          ),
          '',
        )
        .trim();
    if (stripped.length >= 2) a = stripped;
    if (_genericArtists.contains(a.toLowerCase())) return '';
    return a;
  }

  static bool _isLikelyUploaderOrLabel(String rawArtist) {
    final s = rawArtist.trim();
    if (s.isEmpty) return true;
    if (_genericArtists.contains(s.toLowerCase())) return true;
    return RegExp(
      r'\b(records?|recordings?|entertainment|music\s*group|nation|lyrics?|tv|vevo|topic|channel|visualizer|promoter|network|radio|vibes|beats)\b',
      caseSensitive: false,
    ).hasMatch(s);
  }

  static ({String title, String artist}) cleanTrackMetadataForLookup(
    String rawTitle,
    String rawArtist,
  ) {
    final res = cleanTrackMetadataCandidates(rawTitle, rawArtist);
    return (title: res.title, artist: res.artist);
  }

  static ({String title, String artist, List<({String artist, String title})> candidates})
      cleanTrackMetadataCandidates(
    String rawTitle,
    String rawArtist,
  ) {
    var title = rawTitle.trim();
    var artist = _cleanChannelArtist(rawArtist);

    title = title
        .replaceAll(RegExp(r'\.(mp3|m4a|wav|flac|ogg|opus|webm|aac)$', caseSensitive: false), '')
        .trim();
    title = title.replaceFirst(RegExp(r'^\d{1,3}\s*[.\-_]\s+'), '').trim();
    title = title.replaceAll(RegExp(r'\s*\[[A-Za-z0-9_-]{8,16}\]\s*$'), '').trim();
    title = title.replaceFirst(RegExp(r'\s*\|\s*[^|]{2,60}$'), '').trim();
    title = title
        .replaceAll(
          RegExp(
            r'\s*[\(\[](?:official\s*(?:music\s*|lyric\s*|hd\s*|4k\s*)?(?:video|audio|lyric\s*video|visualizer|mv)?|(?:color\s*coded\s*)?lyrics?(?:\s*video)?|audio|hd|4k|hq|mv|m/v|remastered(?:\s*\d{4})?|320\s*kbps|explicit|clean|full\s*song|prod\.?\s*(?:by\s+)?[^\)\]]+|(?:eng(?:lish)?|ar(?:abic)?|es|fr)\s*sub(?:s|titles?)?|sub\s*español)[\)\]]',
            caseSensitive: false,
          ),
          '',
        )
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();

    if (_genericArtists.contains(artist.toLowerCase())) {
      artist = '';
    }

    final rawCleanedTitle = title;
    final candidates = <({String artist, String title})>[];
    void pushCand(String a, String t) {
      final cleanT = t
          .replaceAll(RegExp(r'\s*[\(\[]?(?:feat\.?|ft\.?)\s+[^\)\]]+[\)\]]?', caseSensitive: false), '')
          .replaceAll(RegExp(r'\s+'), ' ')
          .trim();
      final finalT = cleanT.isNotEmpty ? cleanT : t.trim();
      final finalA = a.trim();
      if (finalT.isEmpty) return;
      final key = '${_normalizeCompare(finalA)}::${_normalizeCompare(finalT)}';
      if (!candidates.any((c) => '${_normalizeCompare(c.artist)}::${_normalizeCompare(c.title)}' == key)) {
        candidates.add((artist: finalA, title: finalT));
      }
    }

    final m = RegExp(r'^(.{2,60}?)\s+[-\u2013\u2014]\s+(.{2,})$').firstMatch(title);
    if (m != null) {
      final dashLeft = m.group(1)!.trim();
      final dashRight = m.group(2)!.trim();
      final normArtist = _normalizeCompare(artist);
      final normLeft = _normalizeCompare(dashLeft);
      final normRight = _normalizeCompare(dashRight);
      final isLabel = _isLikelyUploaderOrLabel(rawArtist);
      if (artist.isEmpty ||
          isLabel ||
          normArtist.isEmpty ||
          normArtist.contains(normLeft) ||
          normLeft.contains(normArtist)) {
        artist = dashLeft;
        title = dashRight;
        pushCand(dashLeft, dashRight);
        final rawCleanA = _cleanChannelArtist(rawArtist);
        if (rawCleanA.isNotEmpty && _normalizeCompare(rawCleanA) != normLeft) {
          pushCand(rawCleanA, dashRight);
        }
      } else if (normArtist.contains(normRight) || normRight.contains(normArtist)) {
        title = dashLeft;
        pushCand(artist, dashLeft);
      } else {
        pushCand(dashLeft, dashRight);
        pushCand(artist, dashRight);
        pushCand(artist, rawCleanedTitle);
        artist = dashLeft;
        title = dashRight;
      }
    } else {
      pushCand(artist, title);
    }

    final noFeat = title
        .replaceAll(RegExp(r'\s*[\(\[]?(?:feat\.?|ft\.?)\s+[^\)\]]+[\)\]]?', caseSensitive: false), '')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
    final finalTitle = noFeat.isNotEmpty ? noFeat : title;
    if (candidates.isEmpty && finalTitle.isNotEmpty) {
      pushCand(artist, finalTitle);
    }

    return (title: finalTitle, artist: artist, candidates: candidates);
  }

  static int _scoreCandidate(
    Map<String, dynamic> item,
    String targetTitle,
    String targetArtist,
    double durationSec,
  ) {
    if (item['instrumental'] == true) return -1000;
    final synced = (item['syncedLyrics'] ?? '').toString().trim();
    final plain = (item['plainLyrics'] ?? '').toString().trim();
    if (synced.isEmpty && plain.isEmpty) return -1000;

    var score = synced.isNotEmpty ? 100 : 25;

    final nTargetT = _normalizeCompare(targetTitle);
    final nItemT = _normalizeCompare((item['trackName'] ?? item['name'] ?? '').toString());
    if (nTargetT.isNotEmpty && nItemT.isNotEmpty) {
      if (nItemT == nTargetT) {
        score += 60;
      } else if (nItemT.contains(nTargetT) || nTargetT.contains(nItemT)) {
        score += 30;
      } else {
        score -= 35;
      }
    }

    final nTargetA = _normalizeCompare(targetArtist);
    final nItemA = _normalizeCompare((item['artistName'] ?? '').toString());
    if (nTargetA.isNotEmpty && nItemA.isNotEmpty) {
      if (nItemA == nTargetA) {
        score += 45;
      } else if (nItemA.contains(nTargetA) || nTargetA.contains(nItemA)) {
        score += 22;
      } else {
        score -= 18;
      }
    }

    final itemDur = (item['duration'] is num) ? (item['duration'] as num).toDouble() : 0.0;
    if (durationSec > 10 && itemDur > 10) {
      final diff = (itemDur - durationSec).abs();
      if (diff <= 3) {
        score += 30;
      } else if (diff <= 8) {
        score += 15;
      } else if (diff > 45) {
        score -= 45;
      } else if (diff > 20) {
        score -= 22;
      }
    }

    return score;
  }

  static LocalLyricsResult? _formatLrclibMatch(
    Map<String, dynamic> item, {
    double fallbackDurationSec = 0,
  }) {
    final syncedRaw = (item['syncedLyrics'] ?? '').toString().trim();
    final plainRaw = (item['plainLyrics'] ?? '').toString().trim();
    final itemDur = (item['duration'] is num) ? (item['duration'] as num).toDouble() : 0.0;
    final dur = itemDur > 0 ? itemDur : fallbackDurationSec;
    final trackName = (item['trackName'] ?? '').toString().trim();
    final artistName = (item['artistName'] ?? '').toString().trim();
    final albumName = (item['albumName'] ?? '').toString().trim();

    if (syncedRaw.isNotEmpty) {
      final lrc = parseLrcContent(syncedRaw);
      if (lrc.cues.isNotEmpty) {
        return LocalLyricsResult(
          found: true,
          synced: true,
          source: 'lrclib',
          timingSource: 'lrclib',
          title: trackName,
          artist: artistName,
          album: albumName,
          rawLyrics: lrc.rawLyrics,
          cues: lrc.cues,
          durationSec: dur > 0 ? dur : lrc.durationSec,
        );
      }
    }

    if (plainRaw.isNotEmpty) {
      final cues = buildSimpleBpmCues(plainRaw, durationSec: dur > 0 ? dur : 180);
      return LocalLyricsResult(
        found: true,
        synced: false,
        source: 'lrclib-plain',
        timingSource: cues.isNotEmpty ? 'bpm' : 'none',
        title: trackName,
        artist: artistName,
        album: albumName,
        rawLyrics: plainRaw,
        cues: cues,
        durationSec: dur > 0 ? dur : 180,
      );
    }

    return null;
  }

  /// Fetches synced (or plain) lyrics from the free LRCLIB API across ranked lookup candidates.
  static Future<LocalLyricsResult?> fetchLyricsFromLrclib({
    required String title,
    String artist = '',
    String album = '',
    double durationSec = 0,
    http.Client? client,
  }) async {
    final cleaned = cleanTrackMetadataCandidates(title, artist);
    final candidates = cleaned.candidates;
    if (candidates.isEmpty) return null;

    final httpClient = client ?? http.Client();
    final ownsClient = client == null;
    const headers = {
      'User-Agent': _userAgent,
      'Accept': 'application/json',
    };

    try {
      LocalLyricsResult? plainFallback;

      for (final cand in candidates.take(2)) {
        // 1. Exact /api/get when both title & artist are known
        if (cand.artist.isNotEmpty) {
          try {
            final qp = <String, String>{
              'track_name': cand.title,
              'artist_name': cand.artist,
              if (album.trim().isNotEmpty) 'album_name': album.trim(),
              if (durationSec > 10) 'duration': durationSec.round().toString(),
            };
            final uri = Uri.parse('$_lrclibBase/get').replace(queryParameters: qp);
            final res = await httpClient
                .get(uri, headers: headers)
                .timeout(const Duration(seconds: 7));
            if (res.statusCode == 200) {
              final decoded = jsonDecode(res.body);
              if (decoded is Map<String, dynamic>) {
                final match = _formatLrclibMatch(decoded, fallbackDurationSec: durationSec);
                if (match != null && match.synced) return match;
                plainFallback ??= match;
              }
            }
          } catch (_) {}
        }

        // 2. Fuzzy /api/search fallback
        final query = cand.artist.isNotEmpty ? '${cand.artist} ${cand.title}' : cand.title;
        final searchUri =
            Uri.parse('$_lrclibBase/search').replace(queryParameters: {'q': query});
        final searchRes = await httpClient
            .get(searchUri, headers: headers)
            .timeout(const Duration(seconds: 7));
        if (searchRes.statusCode == 200) {
          final decoded = jsonDecode(searchRes.body);
          if (decoded is List && decoded.isNotEmpty) {
            Map<String, dynamic>? best;
            var bestScore = -999;
            for (final raw in decoded) {
              if (raw is! Map) continue;
              final map = raw.cast<String, dynamic>();
              final sc = _scoreCandidate(map, cand.title, cand.artist, durationSec);
              if (sc > bestScore) {
                bestScore = sc;
                best = map;
              }
            }
            if (best != null && bestScore >= 15) {
              final match = _formatLrclibMatch(best, fallbackDurationSec: durationSec);
              if (match != null) {
                if (match.synced) return match;
                plainFallback ??= match;
              }
            }
          }
        }
      }

      return plainFallback;
    } catch (_) {
      return null;
    } finally {
      if (ownsClient) httpClient.close();
    }
  }

  static final RegExp _neteaseCreditRe = RegExp(
    r'^(?:作词|作曲|编曲|制作人?|演唱|歌手|词|曲|混音|母带|录音|监制|和声|lyricist|composer|arranger|producer|written\s*by|produced\s*by|mixed\s*by)\s*[:：]',
    caseSensitive: false,
  );

  /// Secondary synced-LRC database (NetEase Cloud Music public search + lyric API).
  static Future<LocalLyricsResult?> fetchLyricsFromNetEase({
    required String title,
    String artist = '',
    double durationSec = 0,
    http.Client? client,
  }) async {
    final cleaned = cleanTrackMetadataForLookup(title, artist);
    if (cleaned.title.isEmpty) return null;

    final httpClient = client ?? http.Client();
    final ownsClient = client == null;
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Referer': 'https://music.163.com/',
      'Accept': 'application/json',
    };

    try {
      final query = cleaned.artist.isNotEmpty
          ? '${cleaned.artist} ${cleaned.title}'
          : cleaned.title;
      final searchUri = Uri.parse('https://music.163.com/api/search/get').replace(
        queryParameters: {'s': query, 'type': '1', 'limit': '8'},
      );
      final sr = await httpClient
          .get(searchUri, headers: headers)
          .timeout(const Duration(seconds: 7));
      if (sr.statusCode != 200) return null;
      final sj = jsonDecode(utf8.decode(sr.bodyBytes, allowMalformed: true));
      final songs = (sj is Map && sj['result'] is Map && sj['result']['songs'] is List)
          ? sj['result']['songs'] as List
          : const [];
      if (songs.isEmpty) return null;

      final nTargetT = _normalizeCompare(cleaned.title);
      final nTargetA = _normalizeCompare(cleaned.artist);

      final scored = <({Map<String, dynamic> song, String t, String a, double dur, int score})>[];
      for (final raw in songs) {
        if (raw is! Map) continue;
        final s = raw.cast<String, dynamic>();
        final sTitle = (s['name'] ?? '').toString().trim();
        final sArtist = (s['artists'] is List)
            ? (s['artists'] as List)
                .whereType<Map>()
                .map((e) => (e['name'] ?? '').toString().trim())
                .where((e) => e.isNotEmpty)
                .join(', ')
            : '';
        final sDur = (s['duration'] is num) ? (s['duration'] as num).toDouble() / 1000.0 : 0.0;
        final nT = _normalizeCompare(sTitle);
        final nA = _normalizeCompare(sArtist);

        var score = 0;
        if (nTargetT.isNotEmpty && nT.isNotEmpty) {
          if (nT == nTargetT) {
            score += 60;
          } else if (nT.contains(nTargetT) || nTargetT.contains(nT)) {
            score += 32;
          } else {
            continue;
          }
        } else {
          continue;
        }
        if (nTargetA.isNotEmpty && nA.isNotEmpty) {
          if (nA == nTargetA) {
            score += 45;
          } else if (nA.contains(nTargetA) || nTargetA.contains(nA)) {
            score += 24;
          } else {
            score -= 22;
          }
        }
        if (durationSec > 10 && sDur > 10) {
          final diff = (sDur - durationSec).abs();
          if (diff <= 4) {
            score += 25;
          } else if (diff <= 10) {
            score += 12;
          } else if (diff > 35) {
            score -= 45;
          }
        }
        if (score >= 40) {
          scored.add((song: s, t: sTitle, a: sArtist, dur: sDur, score: score));
        }
      }
      scored.sort((a, b) => b.score.compareTo(a.score));

      for (final cand in scored.take(2)) {
        final id = cand.song['id'];
        if (id == null) continue;
        final lUri = Uri.parse('https://music.163.com/api/song/lyric').replace(
          queryParameters: {'os': 'pc', 'id': id.toString(), 'lv': '-1'},
        );
        final lr = await httpClient
            .get(lUri, headers: headers)
            .timeout(const Duration(seconds: 7));
        if (lr.statusCode != 200) continue;
        final lj = jsonDecode(utf8.decode(lr.bodyBytes, allowMalformed: true));
        final rawLrc = (lj is Map && lj['lrc'] is Map)
            ? (lj['lrc']['lyric'] ?? '').toString().trim()
            : '';
        if (rawLrc.isEmpty) continue;
        final parsed = parseLrcContent(rawLrc);
        final filtered = parsed.cues
            .where((c) => !(c.startMs <= 12000 && _neteaseCreditRe.hasMatch(c.text)))
            .toList();
        if (filtered.length < 3) continue;
        final reindexed = [
          for (var i = 0; i < filtered.length; i++)
            LyricCue(
              id: i,
              text: filtered[i].text,
              startMs: filtered[i].startMs,
              endMs: filtered[i].endMs,
              vocalStartMs: filtered[i].vocalStartMs,
              vocalEndMs: filtered[i].vocalEndMs,
            ),
        ];
        return LocalLyricsResult(
          found: true,
          synced: true,
          source: 'netease',
          timingSource: 'netease',
          title: cand.t,
          artist: cand.a,
          rawLyrics: reindexed.map((c) => c.text).join('\n'),
          cues: reindexed,
          durationSec: cand.dur > 0 ? cand.dur : (durationSec > 0 ? durationSec : parsed.durationSec),
        );
      }
      return null;
    } catch (_) {
      return null;
    } finally {
      if (ownsClient) httpClient.close();
    }
  }

  /// Plain-lyrics database fallback (Lyrics.ovh) when no synced LRC is available.
  static Future<LocalLyricsResult?> fetchLyricsFromLyricsOvh({
    required String title,
    String artist = '',
    double durationSec = 0,
    http.Client? client,
  }) async {
    final cleaned = cleanTrackMetadataForLookup(title, artist);
    if (cleaned.title.isEmpty || cleaned.artist.isEmpty) return null;

    final httpClient = client ?? http.Client();
    final ownsClient = client == null;
    try {
      final uri = Uri.parse(
        'https://api.lyrics.ovh/v1/${Uri.encodeComponent(cleaned.artist)}/${Uri.encodeComponent(cleaned.title)}',
      );
      final res = await httpClient
          .get(uri, headers: const {'Accept': 'application/json', 'User-Agent': _userAgent})
          .timeout(const Duration(seconds: 6));
      if (res.statusCode != 200) return null;
      final j = jsonDecode(utf8.decode(res.bodyBytes, allowMalformed: true));
      var raw = (j is Map ? (j['lyrics'] ?? '').toString() : '')
          .replaceAll('\r\n', '\n')
          .trim();
      if (raw.length < 40) return null;
      raw = raw.replaceFirst(RegExp(r'^Paroles de la chanson[^\n]*\n+', caseSensitive: false), '').trim();
      final cues = buildSimpleBpmCues(raw, durationSec: durationSec > 0 ? durationSec : 180);
      if (cues.length < 3) return null;
      return LocalLyricsResult(
        found: true,
        synced: false,
        source: 'lyrics-ovh',
        timingSource: 'bpm',
        title: cleaned.title,
        artist: cleaned.artist,
        rawLyrics: raw,
        cues: cues,
        durationSec: durationSec > 0 ? durationSec : 180,
      );
    } catch (_) {
      return null;
    } finally {
      if (ownsClient) httpClient.close();
    }
  }

  /// Full multi-DB lookup pipeline: ID3/FLAC embedded -> LRCLIB synced -> NetEase synced
  /// -> embedded plain -> LRCLIB plain -> Lyrics.ovh plain.
  static Future<LocalLyricsResult?> resolveLocalTrackLyrics({
    File? audioFile,
    required String title,
    String artist = '',
    String album = '',
    double durationSec = 0,
    bool allowNetwork = true,
    http.Client? client,
  }) async {
    final embedded = audioFile != null
        ? await extractEmbeddedAudioLyricsFromFile(audioFile)
        : null;

    final bestTitle = title.trim().isNotEmpty ? title.trim() : (embedded?.title ?? '');
    final bestArtist = !_genericArtists.contains(artist.trim().toLowerCase())
        ? artist.trim()
        : (embedded?.artist ?? '');
    final bestAlbum = album.trim().isNotEmpty ? album.trim() : (embedded?.album ?? '');

    if (embedded != null && embedded.found && embedded.synced) {
      return LocalLyricsResult(
        found: true,
        synced: true,
        source: embedded.source,
        timingSource: embedded.timingSource,
        title: bestTitle.isNotEmpty ? bestTitle : embedded.title,
        artist: bestArtist.isNotEmpty ? bestArtist : embedded.artist,
        album: bestAlbum,
        rawLyrics: embedded.rawLyrics,
        cues: embedded.cues,
        durationSec: durationSec > 0 ? durationSec : embedded.durationSec,
      );
    }

    LocalLyricsResult? lrcResult;
    if (allowNetwork && bestTitle.isNotEmpty) {
      lrcResult = await fetchLyricsFromLrclib(
        title: bestTitle,
        artist: bestArtist,
        album: bestAlbum,
        durationSec: durationSec,
        client: client,
      );
    }

    if (lrcResult != null && lrcResult.found && lrcResult.synced) {
      return LocalLyricsResult(
        found: true,
        synced: true,
        source: lrcResult.source,
        timingSource: lrcResult.timingSource,
        title: bestTitle.isNotEmpty ? bestTitle : lrcResult.title,
        artist: bestArtist.isNotEmpty ? bestArtist : lrcResult.artist,
        album: bestAlbum.isNotEmpty ? bestAlbum : lrcResult.album,
        rawLyrics: lrcResult.rawLyrics,
        cues: lrcResult.cues,
        durationSec: durationSec > 0 ? durationSec : lrcResult.durationSec,
      );
    }

    if (allowNetwork && bestTitle.isNotEmpty) {
      final netease = await fetchLyricsFromNetEase(
        title: bestTitle,
        artist: bestArtist,
        durationSec: durationSec,
        client: client,
      );
      if (netease != null && netease.found && netease.synced) {
        return LocalLyricsResult(
          found: true,
          synced: true,
          source: netease.source,
          timingSource: netease.timingSource,
          title: bestTitle.isNotEmpty ? bestTitle : netease.title,
          artist: bestArtist.isNotEmpty ? bestArtist : netease.artist,
          album: bestAlbum,
          rawLyrics: netease.rawLyrics,
          cues: netease.cues,
          durationSec: durationSec > 0 ? durationSec : netease.durationSec,
        );
      }
    }

    if (embedded != null && embedded.found && embedded.rawLyrics.isNotEmpty) {
      final cues = buildSimpleBpmCues(
        embedded.rawLyrics,
        durationSec: durationSec > 0 ? durationSec : 180,
      );
      return LocalLyricsResult(
        found: true,
        synced: false,
        source: embedded.source,
        timingSource: cues.isNotEmpty ? 'bpm' : 'none',
        title: bestTitle.isNotEmpty ? bestTitle : embedded.title,
        artist: bestArtist.isNotEmpty ? bestArtist : embedded.artist,
        album: bestAlbum,
        rawLyrics: embedded.rawLyrics,
        cues: cues,
        durationSec: durationSec > 0 ? durationSec : 180,
      );
    }

    if (lrcResult != null && lrcResult.found) {
      return lrcResult;
    }

    if (allowNetwork && bestTitle.isNotEmpty) {
      final ovh = await fetchLyricsFromLyricsOvh(
        title: bestTitle,
        artist: bestArtist,
        durationSec: durationSec,
        client: client,
      );
      if (ovh != null && ovh.found) {
        return ovh;
      }
    }

    return embedded;
  }
}
