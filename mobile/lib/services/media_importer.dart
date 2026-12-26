import 'dart:convert';
import 'dart:io';
import 'package:http/http.dart' as http;
import 'package:youtube_explode_dart/youtube_explode_dart.dart';
import '../models/song.dart';
import 'gemini_client.dart';
import 'library_repo.dart';
import 'lyric_parser.dart';
import 'lyrics_engine.dart';
import 'phone_media_bridge.dart';

final RegExp _uuidRe = RegExp(
  r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
  caseSensitive: false,
);

const Map<String, String> _browserHeaders = {
  'User-Agent':
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
};

const Map<String, String> _sunoHeaders = {
  'User-Agent':
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  'Referer': 'https://suno.com/',
  'Origin': 'https://suno.com',
};

const String _ytAndroidUserAgent =
    'com.google.android.youtube/19.29.37 (Linux; U; Android 14) gzip';

bool isValidAudioBytes(List<int> buf) {
  if (buf.length < 12) return false;
  // MP4 / M4A (....ftyp)
  if (buf[4] == 0x66 && buf[5] == 0x74 && buf[6] == 0x79 && buf[7] == 0x70) {
    return true;
  }
  // MP3 ID3
  if (buf[0] == 0x49 && buf[1] == 0x44 && buf[2] == 0x33) return true;
  // MPEG frame sync
  if (buf[0] == 0xff && (buf[1] & 0xe0) == 0xe0 && (buf[1] & 0x06) != 0) {
    return true;
  }
  // OggS
  if (buf[0] == 0x4f && buf[1] == 0x67 && buf[2] == 0x67 && buf[3] == 0x53) {
    return true;
  }
  // RIFF WAVE
  if (buf[0] == 0x52 &&
      buf[1] == 0x49 &&
      buf[2] == 0x46 &&
      buf[3] == 0x46 &&
      buf[8] == 0x57 &&
      buf[9] == 0x41) {
    return true;
  }
  // FLAC
  if (buf[0] == 0x66 && buf[1] == 0x4c && buf[2] == 0x61 && buf[3] == 0x43) {
    return true;
  }
  // WebM / Matroska EBML
  if (buf[0] == 0x1a && buf[1] == 0x45 && buf[2] == 0xdf && buf[3] == 0xa3) {
    return true;
  }
  // ADTS AAC frame
  if (buf[0] == 0xff && (buf[1] & 0xf6) == 0xf0) return true;
  return false;
}

String? extractYouTubeId(String input) {
  final s = input.trim();
  if (RegExp(r'^[a-zA-Z0-9_-]{11}$').hasMatch(s)) return s;
  final uri = Uri.tryParse(s);
  if (uri == null) return null;
  final host = uri.host.toLowerCase();
  if (host == 'youtu.be') {
    final seg = uri.pathSegments.isNotEmpty ? uri.pathSegments.first : '';
    return RegExp(r'^[a-zA-Z0-9_-]{11}$').hasMatch(seg) ? seg : null;
  }
  if (host.contains('youtube.com') || host.contains('youtube-nocookie.com')) {
    final v = uri.queryParameters['v'];
    if (v != null && RegExp(r'^[a-zA-Z0-9_-]{11}$').hasMatch(v)) return v;
    final m = RegExp(r'^/(?:embed|shorts|live|v)/([a-zA-Z0-9_-]{11})')
        .firstMatch(uri.path);
    if (m != null) return m.group(1);
  }
  return null;
}

bool isSunoUrl(String input) {
  final uri = Uri.tryParse(input.trim());
  if (uri == null) return false;
  final h = uri.host.toLowerCase();
  return (uri.scheme == 'https' || uri.scheme == 'http') &&
      (h == 'suno.com' ||
          h == 'www.suno.com' ||
          h == 'suno.ai' ||
          h == 'www.suno.ai' ||
          h == 'app.suno.ai');
}

List<LyricCue> buildSimpleBpmCues(String rawLyrics, {double durationSec = 180}) {
  final lines = rawLyrics
      .split(RegExp(r'\r?\n'))
      .map((l) => l.trim())
      .where((l) => l.isNotEmpty)
      .toList();
  final kept = <({String text, String section})>[];
  var curSection = '';
  for (final l in lines) {
    if (RegExp(r'^\[[^\[\]]{1,60}\]$').hasMatch(l)) {
      curSection = l.substring(1, l.length - 1).trim();
      continue;
    }
    kept.add((text: l, section: curSection));
  }
  if (kept.isEmpty) return const [];
  final totalMs = ((durationSec > 20 ? durationSec : kept.length * 3.5) * 1000)
      .round();
  final step = (totalMs * 0.92 / kept.length).round().clamp(1400, 6500);
  final startOffset = (totalMs * 0.04).round();
  return [
    for (var i = 0; i < kept.length; i++)
      LyricCue(
        id: i,
        text: kept[i].text,
        section: kept[i].section,
        startMs: startOffset + i * step,
        endMs: startOffset + (i + 1) * step - 80,
      ),
  ];
}

class MediaImporter {
  static String _decodeEntities(String s) => s
      .replaceAll('&amp;', '&')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', "'")
      .replaceAll('&#x27;', "'");

  static String? _metaContent(String html, String prop) {
    final re = RegExp(
      '<meta\\s+[^>]*(?:property|name)=["\']$prop["\'][^>]*content=["\']([^"\']*)["\']',
      caseSensitive: false,
    );
    final m = re.firstMatch(html);
    if (m != null) return _decodeEntities(m.group(1) ?? '').trim();
    final re2 = RegExp(
      '<meta\\s+[^>]*content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']$prop["\']',
      caseSensitive: false,
    );
    final m2 = re2.firstMatch(html);
    return m2 != null ? _decodeEntities(m2.group(1) ?? '').trim() : null;
  }

  /// Builds a clean filename for public `Music/LyricStage/` matching PC naming.
  static String safeMusicFilenameForSong(SongRecord song, String ext) {
    final suffix = song.isYouTube
        ? song.youtubeId
        : (song.isSuno && song.externalId.length >= 8
            ? song.externalId.substring(0, 8).toLowerCase()
            : '');
    return _safeMusicFilename(song.title, suffix, ext);
  }

  /// Exports any cached audio file (YouTube, Suno, Cloud DB, Drive, LAN, upload)
  /// into Android's public `Music/LyricStage/` folder via MediaStore (deduplicated!).
  static Future<String> exportSongAudioToMusicFolder(
    SongRecord song,
    File sourceFile, {
    String? extOverride,
    String? mimeOverride,
  }) async {
    if (!sourceFile.existsSync()) return '';
    final path = sourceFile.path;
    final dot = path.lastIndexOf('.');
    final rawExt = extOverride ?? (dot >= 0 ? path.substring(dot).toLowerCase() : '.mp3');
    final ext = rawExt.startsWith('.') ? rawExt : '.$rawExt';
    final mime = mimeOverride ?? LibraryRepository.mimeTypeForExt(ext);
    final pubName = safeMusicFilenameForSong(song, ext);
    try {
      final pubSaved = await PhoneMediaBridge.saveToPublicMusicFolder(
        sourcePath: sourceFile.path,
        fileName: pubName,
        mimeType: mime,
        title: song.title,
        artist: song.artist,
        subFolder: 'LyricStage',
      );
      if (pubSaved != null) {
        final fLen = await sourceFile.length();
        await PhoneMediaBridge.markImportedKeys([
          'music/lyricstage/${pubSaved.fileName.toLowerCase()}::$fLen',
        ]);
        return pubSaved.displayPath;
      }
    } catch (_) {
      // Keep internal offline cache even if MediaStore export is denied
    }
    return '';
  }

  static Future<Map<String, dynamic>?> _fetchSunoClipJson(String uuid) async {
    if (uuid.isEmpty) return null;
    try {
      final res = await http
          .get(
            Uri.parse('https://studio-api.prod.suno.com/api/clip/$uuid'),
            headers: _sunoHeaders,
          )
          .timeout(const Duration(seconds: 12));
      if (res.statusCode == 200) {
        final decoded = jsonDecode(res.body);
        if (decoded is Map) return Map<String, dynamic>.from(decoded);
      }
    } catch (_) {}
    return null;
  }

  /// Auto-downloads a Suno track's audio:
  ///  1) Cloud DB / Drive backup (if already stored)
  ///  2) Paired PC LAN proxy (uses PC cache / Suno extractor)
  ///  3) Suno clip JSON unencoded URLs + CDN/audiopipe mirrors
  ///  4) On-device `yt-dlp` on the Suno song page (Android)
  static Future<File?> ensureSunoAudioCached(
    SongRecord song,
    LibraryRepository repo, {
    Future<File?> Function(SongRecord song)? fetchFromCloud,
    Future<File?> Function(SongRecord song)? fetchFromPc,
    void Function(String msg)? onProgress,
  }) async {
    final existing = repo.getAudioFile(song);
    if (existing != null) return existing;
    if (song.source != 'suno') return null;

    // 1) Check user's own Cloud DB / Drive backup first (already-uploaded MP3s!)
    if (fetchFromCloud != null) {
      try {
        final cloudFile = await fetchFromCloud(song);
        if (cloudFile != null && await cloudFile.exists()) {
          return cloudFile;
        }
      } catch (_) {}
    }

    // 2) Check paired PC on LAN if reachable
    if (fetchFromPc != null) {
      try {
        onProgress?.call('Checking paired PC for Suno audio…');
        final pcFile = await fetchFromPc(song);
        if (pcFile != null && await pcFile.exists()) {
          return pcFile;
        }
      } catch (_) {}
    }

    final candidates = <String>[];
    final uuid = _uuidRe
        .firstMatch(song.externalId.isNotEmpty ? song.externalId : song.sourceUrl)
        ?.group(0)
        ?.toLowerCase();

    // 3) Check public Suno clip metadata for any UNENCODED progressive stream
    if (uuid != null) {
      final clip = await _fetchSunoClipJson(uuid);
      if (clip != null) {
        final mediaUrls = clip['media_urls'];
        if (mediaUrls is List) {
          for (final entry in mediaUrls) {
            if (entry is! Map) continue;
            final u = (entry['url'] ?? '').toString().trim();
            final enc = (entry['encoding'] ?? '').toString().trim();
            if (enc.isNotEmpty) continue; // skip protected/encoded stream
            if (u.startsWith('https://') &&
                !u.contains('/api/forbidden') &&
                !u.endsWith('.m3u8')) {
              candidates.add(u);
            }
          }
        }
        final au = (clip['audio_url'] ?? '').toString().trim();
        if (au.startsWith('https://') && !au.contains('/api/forbidden')) {
          candidates.add(au);
        }
      }
    }

    if (song.remoteAudioUrl.startsWith('https://') &&
        !song.remoteAudioUrl.contains('/api/forbidden') &&
        !song.remoteAudioUrl.endsWith('.m3u8')) {
      candidates.add(song.remoteAudioUrl);
    }
    if (uuid != null) {
      candidates.addAll([
        'https://cdn1.suno.ai/$uuid.mp3',
        'https://cdn2.suno.ai/$uuid.mp3',
        'https://audiopipe.suno.ai/?item_id=$uuid',
        'https://cdn1.suno.ai/$uuid.m4a',
      ]);
    }

    onProgress?.call('Downloading Suno audio…');
    for (final url in candidates.toSet()) {
      try {
        final res = await http
            .get(Uri.parse(url), headers: _sunoHeaders)
            .timeout(const Duration(seconds: 30));
        if (res.statusCode == 200 && isValidAudioBytes(res.bodyBytes)) {
          final isM4a = url.contains('.m4a') ||
              (res.headers['content-type'] ?? '').contains('mp4');
          final ext = isM4a ? '.m4a' : '.mp3';
          final mime = isM4a ? 'audio/mp4' : 'audio/mpeg';
          final upd = await repo.saveLocalAudioBytes(
            song.id,
            res.bodyBytes,
            ext: ext,
            mime: mime,
            audioSource: 'suno-cdn',
          );
          if (upd != null) {
            final savedFile = repo.getAudioFile(upd);
            if (savedFile != null) {
              await exportSongAudioToMusicFolder(upd, savedFile,
                  extOverride: ext, mimeOverride: mime);
              return savedFile;
            }
          }
        }
      } catch (_) {
        // try next CDN mirror
      }
    }

    // 4) On-device yt-dlp fallback for Suno pages
    if (Platform.isAndroid) {
      final pageUrl = song.sourceUrl.startsWith('http')
          ? song.sourceUrl
          : (uuid != null ? 'https://suno.com/song/$uuid' : '');
      if (pageUrl.isNotEmpty) {
        try {
          onProgress?.call('Trying on-device yt-dlp for Suno…');
          final dir = await repo.ensureSongMediaDir(song.id);
          final res = await PhoneMediaBridge.ytDlpDownloadAudio(
            url: pageUrl,
            outputDir: dir.path,
            filePrefix: 'suno_ytdlp_${DateTime.now().millisecondsSinceEpoch}',
          );
          if (res != null && await res.file.exists()) {
            final bytes = await res.file.readAsBytes();
            await res.file.delete().catchError((_) => res.file);
            if (bytes.length >= 4096 && isValidAudioBytes(bytes)) {
              final ext = res.ext;
              final mime = LibraryRepository.mimeTypeForExt(ext);
              final upd = await repo.saveLocalAudioBytes(
                song.id,
                bytes,
                ext: ext,
                mime: mime,
                audioSource: 'suno-ytdlp',
              );
              if (upd != null) {
                final savedFile = repo.getAudioFile(upd);
                if (savedFile != null) {
                  await exportSongAudioToMusicFolder(upd, savedFile,
                      extOverride: ext, mimeOverride: mime);
                  return savedFile;
                }
              }
            }
          }
        } catch (_) {}
      }
    }

    return null;
  }

  /// Ensures cover art / YouTube thumbnail photo is downloaded & cached locally,
  /// even when Suno CDN audio returns HTTP 403.
  static Future<File?> ensureCoverCached(
    SongRecord song,
    LibraryRepository repo,
  ) async {
    final existing = repo.getCoverFile(song);
    if (existing != null) return existing;

    final candidates = <String>[];
    if (song.bestRemoteCover.startsWith('https://')) {
      candidates.add(song.bestRemoteCover);
    }
    if (song.isYouTube && song.youtubeId.isNotEmpty) {
      candidates.addAll([
        'https://i.ytimg.com/vi/${song.youtubeId}/maxresdefault.jpg',
        'https://i.ytimg.com/vi/${song.youtubeId}/hqdefault.jpg',
      ]);
    } else if (song.isSuno) {
      final uuid = _uuidRe
          .firstMatch(song.externalId.isNotEmpty ? song.externalId : song.sourceUrl)
          ?.group(0)
          ?.toLowerCase();
      if (uuid != null) {
        candidates.addAll([
          'https://cdn2.suno.ai/image_large_$uuid.jpeg',
          'https://cdn2.suno.ai/image_$uuid.jpeg',
        ]);
      }
    }

    for (final url in candidates.toSet()) {
      try {
        final res = await http
            .get(Uri.parse(url), headers: _browserHeaders)
            .timeout(const Duration(seconds: 12));
        if (res.statusCode == 200 && res.bodyBytes.length > 1024) {
          final ct = (res.headers['content-type'] ?? '').toLowerCase();
          final ext = ct.contains('webp')
              ? '.webp'
              : ct.contains('png')
                  ? '.png'
                  : '.jpg';
          await repo.saveLocalCoverBytes(song.id, res.bodyBytes, ext: ext);
          final upd = repo.getById(song.id);
          if (upd != null) return repo.getCoverFile(upd);
        }
      } catch (_) {
        // try next mirror
      }
    }
    return null;
  }

  /// Attaches a user-selected MP3/M4A/WAV/OGG/FLAC audio file to an existing song
  /// (e.g. a Suno track whose direct CDN returns HTTP 403).
  static Future<SongRecord> attachAudioFileToSong({
    required SongRecord song,
    required File file,
    required String displayName,
    required LibraryRepository repo,
  }) async {
    final extMatch =
        RegExp(r'\.([a-z0-9]+)$', caseSensitive: false).firstMatch(displayName);
    final ext = extMatch != null ? '.${extMatch.group(1)!.toLowerCase()}' : '.mp3';
    final mime = LibraryRepository.mimeTypeForExt(ext);
    final bytes = await file.readAsBytes();
    if (bytes.length < 1024) {
      throw Exception('Selected audio file appears to be empty.');
    }
    final saved = await repo.saveLocalAudioBytes(
      song.id,
      bytes,
      ext: ext,
      mime: mime,
      audioSource: 'upload',
      bumpUpdatedAt: true,
    );
    if (saved != null) {
      final f = repo.getAudioFile(saved);
      if (f != null) {
        await exportSongAudioToMusicFolder(saved, f,
            extOverride: ext, mimeOverride: mime);
      }
      repo.onLocalMutation?.call(urgent: true);
    }
    return saved ?? song;
  }

  /// Import Suno link right on Android: fetches rich metadata via Suno's clip API
  /// (+ HTML fallback), pulls MP3 from Cloud DB / Drive / unencoded CDN, saves into
  /// Music/LyricStage/, and auto-treats lyrics with Gemini if an API key is configured!
  static Future<SongRecord> importSunoUrl({
    required String url,
    required LibraryRepository repo,
    String apiKey = '',
    String model = 'gemini-3.5-flash-lite',
    String overrideLyrics = '',
    bool autoSync = true,
    Future<File?> Function(SongRecord song)? fetchFromCloud,
    Future<File?> Function(SongRecord song)? fetchFromPc,
    void Function(String msg)? onProgress,
  }) async {
    if (!isSunoUrl(url)) {
      throw Exception('Please paste a valid suno.com song link.');
    }
    onProgress?.call('Fetching Suno song info…');
    String finalUrl = url.trim();
    String html = '';
    var uuid = _uuidRe.firstMatch(finalUrl)?.group(0)?.toLowerCase() ?? '';

    // Resolve short /s/... links or scrape HTML fallback
    if (uuid.isEmpty || finalUrl.contains('/s/')) {
      final client = http.Client();
      try {
        final req = http.Request('GET', Uri.parse(finalUrl))
          ..headers.addAll(_sunoHeaders)
          ..followRedirects = true;
        final streamed =
            await client.send(req).timeout(const Duration(seconds: 20));
        finalUrl = streamed.request?.url.toString() ?? finalUrl;
        html = await streamed.stream.bytesToString();
        if (streamed.statusCode >= 400 && uuid.isEmpty) {
          throw Exception('Suno returned HTTP ${streamed.statusCode}.');
        }
      } finally {
        client.close();
      }
      uuid = _uuidRe.firstMatch(finalUrl)?.group(0)?.toLowerCase() ??
          _uuidRe.firstMatch(html)?.group(0)?.toLowerCase() ??
          '';
    }

    final clip = uuid.isNotEmpty ? await _fetchSunoClipJson(uuid) : null;
    if (clip == null && html.isEmpty) {
      final res = await http
          .get(Uri.parse(finalUrl), headers: _sunoHeaders)
          .timeout(const Duration(seconds: 20));
      if (res.statusCode >= 400) {
        throw Exception('Suno returned HTTP ${res.statusCode}.');
      }
      html = res.body;
      uuid = uuid.isNotEmpty
          ? uuid
          : (_uuidRe.firstMatch(html)?.group(0)?.toLowerCase() ?? '');
    }

    final meta = (clip?['metadata'] is Map)
        ? Map<String, dynamic>.from(clip!['metadata'] as Map)
        : const <String, dynamic>{};

    final clipTitle = (clip?['title'] ?? '').toString().trim();
    final ogTitle = html.isNotEmpty ? _metaContent(html, 'og:title') : null;
    final title = clipTitle.isNotEmpty
        ? clipTitle
        : (ogTitle != null && ogTitle.isNotEmpty)
            ? ogTitle
                .replaceAll(
                    RegExp(r'\s*\|\s*Suno\s*$', caseSensitive: false), '')
                .trim()
            : 'Untitled Suno Track';

    final clipArtist = (clip?['display_name'] ?? '').toString().trim();
    final artist = clipArtist.isNotEmpty ? clipArtist : 'Suno Creator';
    final durationSec =
        (meta['duration'] is num) ? (meta['duration'] as num).toDouble() : 0.0;
    final styleTags = (meta['tags'] ?? '').toString().trim();

    final coverUrl = (clip?['image_large_url'] ?? '').toString().trim().isNotEmpty
        ? (clip!['image_large_url']).toString().trim()
        : (clip?['image_url'] ?? '').toString().trim().isNotEmpty
            ? (clip!['image_url']).toString().trim()
            : ((html.isNotEmpty ? _metaContent(html, 'og:image') : null) ??
                (uuid.isNotEmpty ? 'https://cdn2.suno.ai/image_large_$uuid.jpeg' : ''));

    // Find unencoded audio hint only (skip protected encoding streams!)
    String audioHint = '';
    if (clip?['media_urls'] is List) {
      for (final entry in (clip!['media_urls'] as List)) {
        if (entry is! Map) continue;
        final enc = (entry['encoding'] ?? '').toString().trim();
        final u = (entry['url'] ?? '').toString().trim();
        if (enc.isEmpty &&
            u.startsWith('https://') &&
            !u.contains('/api/forbidden') &&
            !u.endsWith('.m3u8')) {
          audioHint = u;
          break;
        }
      }
    }
    if (audioHint.isEmpty) {
      final au = (clip?['audio_url'] ?? '').toString().trim();
      if (au.startsWith('https://') && !au.contains('/api/forbidden')) {
        audioHint = au;
      } else if (html.isNotEmpty) {
        final oga = _metaContent(html, 'og:audio') ?? '';
        if (oga.startsWith('https://') && !oga.contains('/api/forbidden')) {
          audioHint = oga;
        }
      }
    }

    var lyrics = overrideLyrics.trim();
    if (lyrics.isEmpty) {
      final prompt = (meta['prompt'] ?? '').toString().trim();
      if (prompt.isNotEmpty) lyrics = prompt;
    }
    if (lyrics.isEmpty && html.isNotEmpty) {
      final m = RegExp(r'\\"prompt\\":\\"((?:[^"\\]|\\\\.)*)\\"')
          .firstMatch(html);
      if (m != null) {
        try {
          lyrics = jsonDecode('"${m.group(1)!.replaceAll(r'\\', r'\')}"')
              .toString()
              .trim();
        } catch (_) {}
      }
    }

    final existing =
        uuid.isNotEmpty ? repo.findByExternalId('suno', uuid) : null;
    final id = existing?.id ?? LibraryRepository.createId('suno');
    final now = DateTime.now().millisecondsSinceEpoch;
    final initialCues = lyrics.isNotEmpty
        ? buildSimpleBpmCues(lyrics, durationSec: durationSec > 0 ? durationSec : 180)
        : (existing?.cues ?? const <LyricCue>[]);

    var song = SongRecord(
      id: id,
      source: 'suno',
      sourceUrl: finalUrl,
      externalId: uuid,
      remoteAudioUrl: audioHint,
      remoteCoverUrl: coverUrl,
      title: title,
      artist: artist,
      styleTags: styleTags,
      durationSec: durationSec > 0 ? durationSec : (existing?.durationSec ?? 0),
      rawLyrics: lyrics,
      cues: initialCues,
      timingSource: initialCues.isNotEmpty ? 'bpm' : 'none',
      lyricsEngineVersion: LyricsEngine.currentVersion,
      lyricsOrigin: initialCues.isNotEmpty ? 'suno:prompt' : 'none',
      lyricsUpdatedAt: now,
      favorite: existing?.favorite ?? false,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    );
    song = await repo.upsertSong(song, triggerSync: false);

    onProgress?.call('Downloading Suno audio…');
    final audioFile = await ensureSunoAudioCached(
      song,
      repo,
      fetchFromCloud: fetchFromCloud,
      fetchFromPc: fetchFromPc,
      onProgress: onProgress,
    );
    if (coverUrl.startsWith('https://')) {
      try {
        final cr = await http
            .get(Uri.parse(coverUrl), headers: _sunoHeaders)
            .timeout(const Duration(seconds: 15));
        if (cr.statusCode == 200 && cr.bodyBytes.isNotEmpty) {
          await repo.saveLocalCoverBytes(song.id, cr.bodyBytes, ext: '.jpg');
        }
      } catch (_) {}
    }

    song = repo.getById(song.id) ?? song;
    if (autoSync && audioFile != null && apiKey.isNotEmpty) {
      onProgress?.call('AI analyzing vocals, timing & musical notes…');
      try {
        final ai = await GeminiClient.analyzeAudioWithAi(
          apiKey: apiKey,
          model: model,
          audioFile: audioFile,
          mimeType: song.audioMime,
          title: song.title,
          rawLyrics: song.rawLyrics,
          includeNotes: true,
        );
        final tsNow = DateTime.now().millisecondsSinceEpoch;
        song = await repo.upsertSong(
          song.copyWith(
            cues: ai.cues,
            noteCues: ai.noteCues.isNotEmpty ? ai.noteCues : song.noteCues,
            musicalKey:
                ai.musicalKey.isNotEmpty ? ai.musicalKey : song.musicalKey,
            bpm: ai.bpm ?? song.bpm,
            isInstrumental: ai.isInstrumental,
            notesModel: ai.noteCues.isNotEmpty ? ai.modelUsed : song.notesModel,
            notesUpdatedAt:
                ai.noteCues.isNotEmpty ? tsNow : song.notesUpdatedAt,
            rawLyrics: ai.cues.isNotEmpty
                ? (song.rawLyrics.isNotEmpty
                    ? song.rawLyrics
                    : ai.cues.map((c) => c.text).join('\n'))
                : '',
            sourceLanguage: ai.language,
            timingSource: ai.timingSource,
            lyricsEngineVersion: LyricsEngine.currentVersion,
            lyricsOrigin: ai.isInstrumental ? 'ai:instrumental' : 'ai:line',
            lyricsUpdatedAt: tsNow,
            syncConfidence: 0.9,
            syncModel: ai.modelUsed,
          ),
          urgentSync: true,
        );
        return song;
      } catch (_) {
        // Keep downloaded audio + BPM lyrics if Gemini call fails
      }
    }

    return repo.upsertSong(song, urgentSync: true);
  }

  /// Extract native YouTube subtitles FIRST (`json3`, manual -> ASR) directly on Android!
  static Future<({List<LyricCue> cues, String lang, String tier, Map<String, String>? enMap})>
      fetchYouTubeCaptions(String videoId, String watchHtml) async {
    final marker = '"captionTracks":';
    final idx = watchHtml.indexOf(marker);
    if (idx < 0) {
      return (cues: const <LyricCue>[], lang: 'auto', tier: 'none', enMap: null);
    }
    final start = watchHtml.indexOf('[', idx);
    if (start < 0) {
      return (cues: const <LyricCue>[], lang: 'auto', tier: 'none', enMap: null);
    }
    var depth = 0;
    var inStr = false;
    var esc = false;
    var end = -1;
    for (var i = start; i < watchHtml.length; i++) {
      final ch = watchHtml.codeUnitAt(i);
      if (esc) {
        esc = false;
        continue;
      }
      if (ch == 92 && inStr) {
        esc = true;
        continue;
      }
      if (ch == 34) {
        inStr = !inStr;
        continue;
      }
      if (!inStr) {
        if (ch == 91) depth++;
        if (ch == 93) {
          depth--;
          if (depth == 0) {
            end = i + 1;
            break;
          }
        }
      }
    }
    if (end < 0) {
      return (cues: const <LyricCue>[], lang: 'auto', tier: 'none', enMap: null);
    }
    List<Map<String, dynamic>> tracks = [];
    try {
      final raw = jsonDecode(watchHtml.substring(start, end)) as List;
      tracks = raw
          .whereType<Map>()
          .map((e) => Map<String, dynamic>.from(e))
          .toList();
    } catch (_) {
      return (cues: const <LyricCue>[], lang: 'auto', tier: 'none', enMap: null);
    }
    if (tracks.isEmpty) {
      return (cues: const <LyricCue>[], lang: 'auto', tier: 'none', enMap: null);
    }

    // Prefer manual human captions over auto-generated ASR
    final manual = tracks.where((t) => t['kind'] != 'asr').toList();
    final asr = tracks.where((t) => t['kind'] == 'asr').toList();
    final ordered = [...manual, ...asr];

    Future<List<LyricCue>> loadJson3(String baseUrl) async {
      final sep = baseUrl.contains('?') ? '&' : '?';
      final url = baseUrl.contains('fmt=') ? baseUrl : '$baseUrl${sep}fmt=json3';
      final res = await http
          .get(Uri.parse(url), headers: _browserHeaders)
          .timeout(const Duration(seconds: 15));
      if (res.statusCode != 200 || !res.body.trimLeft().startsWith('{')) {
        return const [];
      }
      final j = jsonDecode(res.body) as Map<String, dynamic>;
      final events = (j['events'] as List?) ?? const [];
      final out = <LyricCue>[];
      for (final ev in events) {
        if (ev is! Map) continue;
        final segs = ev['segs'];
        if (segs is! List) continue;
        final startMs = ((ev['tStartMs'] as num?) ?? 0).round();
        final durMs = ((ev['dDurationMs'] as num?) ?? 2400).round();
        final endMs = startMs + (durMs > 300 ? durMs : 2000);

        final buf = StringBuffer();
        final segOffsets = <({int charPos, int timeMs})>[];
        var nonSpaceChars = 0;
        var hasInlineOffsets = false;
        for (final s in segs) {
          if (s is! Map) continue;
          final raw = (s['utf8'] ?? '').toString();
          if (raw.isEmpty) continue;
          final offRaw = s['tOffsetMs'];
          final offMs = offRaw is num ? offRaw.round() : 0;
          if (offRaw is num && offMs > 0) hasInlineOffsets = true;
          final cleanPiece = raw.replaceAll(RegExp(r'\s+'), ' ');
          final pieceChars = cleanPiece.replaceAll(RegExp(r'\s+'), '').length;
          if (pieceChars > 0) {
            segOffsets.add((charPos: nonSpaceChars, timeMs: startMs + offMs));
            nonSpaceChars += pieceChars;
          }
          buf.write(raw);
        }
        final text = buf.toString().replaceAll(RegExp(r'\s+'), ' ').trim();
        if (text.isEmpty) continue;

        List<BeatPoint>? beats;
        if (hasInlineOffsets && segOffsets.length >= 2 && nonSpaceChars > 0) {
          final pts = <BeatPoint>[];
          for (final item in segOffsets) {
            final p = (item.charPos / nonSpaceChars).clamp(0.0, 1.0);
            final t = item.timeMs.clamp(startMs, endMs);
            if (pts.isEmpty || (t > pts.last.timeMs && p >= pts.last.progress)) {
              pts.add(BeatPoint(timeMs: t, progress: p));
            }
          }
          if (pts.isNotEmpty) {
            if (pts.first.progress > 0.001) {
              pts.insert(0, BeatPoint(timeMs: startMs, progress: 0.0));
            }
            if (pts.last.progress < 0.999) {
              pts.add(BeatPoint(timeMs: endMs, progress: 1.0));
            }
            if (pts.length >= 2) beats = pts;
          }
        }

        out.add(LyricCue(
          id: out.length,
          text: text,
          startMs: startMs,
          endMs: endMs,
          beats: beats,
        ));
      }
      return _clampOverlappingCues(out);
    }

    for (final t in ordered) {
      final baseUrl = (t['baseUrl'] ?? '').toString();
      if (baseUrl.isEmpty) continue;
      try {
        final cues = await loadJson3(baseUrl);
        if (cues.isNotEmpty) {
          final isAsr = t['kind'] == 'asr';
          final lang = (t['languageCode'] ?? 'auto').toString();
          return (
            cues: cues,
            lang: lang,
            tier: isAsr ? 'asr' : 'manual',
            enMap: null,
          );
        }
      } catch (_) {}
    }

    return (cues: const <LyricCue>[], lang: 'auto', tier: 'none', enMap: null);
  }

  static List<LyricCue> _clampOverlappingCues(List<LyricCue> input) {
    if (input.length < 2) return input;
    final out = <LyricCue>[];
    for (var i = 0; i < input.length; i++) {
      final cur = input[i];
      final nextStart = i + 1 < input.length ? input[i + 1].startMs : null;
      final endMs = (nextStart != null &&
              nextStart > cur.startMs + 160 &&
              cur.endMs > nextStart)
          ? nextStart
          : cur.endMs;
      List<BeatPoint>? beats = cur.beats;
      if (beats != null && beats.length >= 2 && endMs < cur.endMs) {
        beats = [
          for (final b in beats)
            BeatPoint(
              timeMs: b.timeMs > endMs ? endMs : b.timeMs,
              progress: b.progress,
            ),
        ];
      }
      out.add(LyricCue(
        id: i,
        text: cur.text,
        section: cur.section,
        intensity: cur.intensity,
        startMs: cur.startMs,
        endMs: endMs,
        words: cur.words,
        vocalStartMs: cur.vocalStartMs,
        vocalEndMs: cur.vocalEndMs > endMs ? endMs : cur.vocalEndMs,
        beats: beats,
        beatsOrigin: cur.beatsOrigin,
      ));
    }
    return out;
  }

  static String _safeMusicFilename(String title, String suffix, String ext) {
    final base = title
        .replaceAll(RegExp(r'[<>:"/\\|?*\x00-\x1F]'), '')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
    final trimmed = base.length > 64 ? base.substring(0, 64).trim() : base;
    final cleanBase = trimmed.isNotEmpty ? trimmed : 'LyricStage_Track';
    final cleanExt = ext.startsWith('.') ? ext : '.$ext';
    return suffix.isNotEmpty ? '$cleanBase [$suffix]$cleanExt' : '$cleanBase$cleanExt';
  }

  static String _userAgentForStreamUrl(Uri url) {
    final c = (url.queryParameters['c'] ?? '').toUpperCase();
    if (c == 'ANDROID' || c == 'ANDROID_VR') {
      return _ytAndroidUserAgent;
    }
    return _browserHeaders['User-Agent']!;
  }

  /// Streams a YouTube googlevideo URL via ranged HTTP chunks with retries and
  /// fast-fail on HTTP 403 (so blocked DASH audio streams immediately fall back
  /// to muxed MP4 + native MediaExtractor pure-audio remuxing!).
  static Future<void> _downloadStreamChunked({
    required Uri url,
    required int totalBytes,
    required File outFile,
    required List<int> headBytes,
    int chunkSize = 512 * 1024,
    String progressPrefix = 'Downloading audio',
    void Function(String msg)? onProgress,
  }) async {
    headBytes.clear();
    if (await outFile.exists()) await outFile.delete();
    final client = http.Client();
    final sink = outFile.openWrite();
    final ua = _userAgentForStreamUrl(url);
    var downloaded = 0;
    try {
      var offset = 0;
      final target = totalBytes > 0 ? totalBytes : (128 * 1024 * 1024);
      while (offset < target) {
        final end = (offset + chunkSize - 1).clamp(0, target - 1);
        List<int>? chunkData;
        int statusCode = 0;
        Object? lastErr;

        for (var attempt = 0; attempt < 2; attempt++) {
          try {
            final req = http.Request('GET', url)
              ..headers['User-Agent'] =
                  attempt == 0 ? ua : _browserHeaders['User-Agent']!
              ..headers['Accept-Language'] = 'en-US,en;q=0.9'
              ..headers['Range'] = 'bytes=$offset-$end';
            final res = await client
                .send(req)
                .timeout(const Duration(seconds: 16));
            statusCode = res.statusCode;
            if (statusCode == 403 || statusCode == 410) {
              // Drain & fail fast — client strategy rejected (e.g. 1MB DASH cap)
              await res.stream.drain<void>().catchError((_) {});
              throw Exception('YouTube HTTP $statusCode at offset $offset');
            }
            if (statusCode != 200 && statusCode != 206) {
              await res.stream.drain<void>().catchError((_) {});
              throw Exception('YouTube HTTP $statusCode');
            }
            chunkData = await res.stream
                .toBytes()
                .timeout(const Duration(seconds: 25));
            break;
          } catch (e) {
            lastErr = e;
            if (e.toString().contains('HTTP 403') && attempt == 0) {
              // Retry once with alternate UA, then exit fast
              continue;
            }
          }
        }

        if (chunkData == null) {
          throw lastErr ?? Exception('Failed downloading YouTube chunk.');
        }
        if (chunkData.isEmpty) break;
        sink.add(chunkData);
        if (headBytes.length < 16) {
          headBytes.addAll(chunkData.take(16 - headBytes.length));
        }
        downloaded += chunkData.length;
        offset += chunkData.length;
        if (totalBytes > 0) {
          final pct = ((downloaded / totalBytes) * 100).clamp(0, 100).round();
          onProgress?.call('$progressPrefix… $pct%');
        }
        if (statusCode == 200 || chunkData.length < chunkSize) break;
      }
      await sink.flush();
    } finally {
      await sink.close();
      client.close();
    }
  }

  /// Downloads audio from a YouTube video via `youtube_explode_dart`:
  ///  1) Tries direct audio-only streams first across working API clients (verifying
  ///     the stream actually completes past YouTube's 1 MB DASH gate!).
  ///  2) Automatically falls back to progressive muxed MP4 (`tag=18`, verified HTTP 206
  ///     end-to-end) and runs Android's native `MediaExtractor` + `MediaMuxer` in Kotlin
  ///     to strip video cleanly into a tiny pure-AAC `.m4a` file!
  ///  3) Saves cached audio AND mirrors into public `Music/LyricStage/` via MediaStore.
  static Future<({File file, String ext, String mime, String musicDisplayPath})>
      _downloadYouTubeAudioFiles({
    required String videoId,
    required String songId,
    required String title,
    required String artist,
    required LibraryRepository repo,
    void Function(String msg)? onProgress,
  }) async {
    final yt = YoutubeExplode();
    final clientStrategies = <List<YoutubeApiClient>?>[
      null, // default youtube_explode_dart 3.x strategy
      [YoutubeApiClient.android],
      [YoutubeApiClient.androidSdkless],
      [YoutubeApiClient.ios],
      [YoutubeApiClient.androidVr],
    ];
    final dir = await repo.ensureSongMediaDir(songId);
    final stamp = DateTime.now().millisecondsSinceEpoch;
    final tmpRaw = File('${dir.path}/audio_dl_$stamp.tmp');
    final tmpRemux = File('${dir.path}/audio_remux_$stamp.m4a');
    final headBytes = <int>[];
    final muxedCandidates = <MuxedStreamInfo>[];
    Object? lastErr;

    try {
      String finalExt = '';
      File? readyFile;

      // Phase A: try direct audio-only DASH streams across client strategies
      for (var i = 0; i < clientStrategies.length; i++) {
        final strategy = clientStrategies[i];
        try {
          onProgress?.call(
            i == 0
                ? 'Fetching YouTube audio stream…'
                : 'Trying alternate YouTube client (${i + 1}/${clientStrategies.length})…',
          );
          final manifest = strategy == null
              ? await yt.videos.streamsClient
                  .getManifest(videoId)
                  .timeout(const Duration(seconds: 18))
              : await yt.videos.streamsClient
                  .getManifest(videoId, ytClients: strategy)
                  .timeout(const Duration(seconds: 18));

          // Save muxed MP4 candidates (e.g. tag=18) for reliable Phase B fallback
          for (final mx in manifest.muxed) {
            if (mx.container.name.toLowerCase() == 'mp4' &&
                !muxedCandidates.any((x) => x.tag == mx.tag)) {
              muxedCandidates.add(mx);
            }
          }

          final audioStreams = manifest.audioOnly.toList();
          if (audioStreams.isEmpty) continue;
          final mp4Streams = audioStreams
              .where((s) => s.container.name.toLowerCase() == 'mp4')
              .toList()
            ..sort((a, b) =>
                b.bitrate.bitsPerSecond.compareTo(a.bitrate.bitsPerSecond));
          final chosen = mp4Streams.isNotEmpty
              ? mp4Streams.first
              : (audioStreams
                    ..sort((a, b) => b.bitrate.bitsPerSecond
                        .compareTo(a.bitrate.bitsPerSecond)))
                  .first;

          final totalBytes = chosen.size.totalBytes;
          // Quick probe past YouTube's 1 MB DASH gate so blocked clients fail in <200ms!
          if (totalBytes > 1200000) {
            final probeRes = await http.get(
              chosen.url,
              headers: {
                'User-Agent': _userAgentForStreamUrl(chosen.url),
                'Range': 'bytes=1048576-1052671',
              },
            ).timeout(const Duration(seconds: 8));
            if (probeRes.statusCode == 403 || probeRes.statusCode == 410) {
              lastErr = Exception('YouTube DASH audio returned HTTP ${probeRes.statusCode}');
              continue;
            }
          }

          await _downloadStreamChunked(
            url: chosen.url,
            totalBytes: totalBytes,
            outFile: tmpRaw,
            headBytes: headBytes,
            chunkSize: 512 * 1024,
            progressPrefix: 'Downloading audio',
            onProgress: onProgress,
          );

          if (await tmpRaw.exists() &&
              await tmpRaw.length() >= 4096 &&
              (headBytes.length < 12 || isValidAudioBytes(headBytes))) {
            final isMp4 = chosen.container.name.toLowerCase() == 'mp4';
            finalExt =
                isMp4 ? '.m4a' : '.${chosen.container.name.toLowerCase()}';
            readyFile = tmpRaw;
            break;
          }
        } catch (e) {
          lastErr = e;
        }
      }

      // Phase B: reliable progressive muxed MP4 fallback + native MediaExtractor audio remux!
      if (readyFile == null && muxedCandidates.isNotEmpty) {
        // Pick smallest MP4 muxed stream (tag=18 360p — same 96-128kbps AAC audio, smallest download!)
        muxedCandidates.sort(
            (a, b) => a.size.totalBytes.compareTo(b.size.totalBytes));
        for (final mx in muxedCandidates) {
          try {
            onProgress?.call('Downloading fallback YouTube stream…');
            await _downloadStreamChunked(
              url: mx.url,
              totalBytes: mx.size.totalBytes,
              outFile: tmpRaw,
              headBytes: headBytes,
              chunkSize: 1024 * 1024,
              progressPrefix: 'Downloading audio',
              onProgress: onProgress,
            );
            if (!await tmpRaw.exists() || await tmpRaw.length() < 8192) {
              continue;
            }
            if (headBytes.length >= 12 && !isValidAudioBytes(headBytes)) {
              continue;
            }
            if (Platform.isAndroid) {
              onProgress?.call('Extracting pure audio track…');
              try {
                final extractedLen = await PhoneMediaBridge.extractAudioFromMp4(
                  sourcePath: tmpRaw.path,
                  destPath: tmpRemux.path,
                );
                if (extractedLen >= 4096 && await tmpRemux.exists()) {
                  await tmpRaw.delete().catchError((_) => tmpRaw);
                  finalExt = '.m4a';
                  readyFile = tmpRemux;
                  break;
                }
              } catch (_) {
                // Keep playable container if remux unsupported on an exotic codec
              }
            }
            finalExt = '.m4a';
            readyFile = tmpRaw;
            break;
          } catch (e) {
            lastErr = e;
          }
        }
      }

      if (readyFile == null || finalExt.isEmpty) {
        throw Exception(
          'Could not download YouTube audio${lastErr != null ? ' (${lastErr.toString().replaceFirst('Exception: ', '')})' : ''}. '
          'Sync with your Cloud DB or PC to pull the MP3.',
        );
      }

      final mime = LibraryRepository.mimeTypeForExt(finalExt);
      final destFile = File('${dir.path}/audio$finalExt');

      // Remove older audio.* files with a different extension once validated
      await for (final ent in dir.list()) {
        if (ent is File) {
          final base = ent.uri.pathSegments.last;
          if (RegExp(r'^audio\.[a-z0-9]+$', caseSensitive: false).hasMatch(base) &&
              base != 'audio$finalExt') {
            try {
              await ent.delete();
            } catch (_) {}
          }
        }
      }
      if (await destFile.exists()) await destFile.delete();
      await readyFile.rename(destFile.path);

      onProgress?.call('Saving copy to Music/LyricStage/…');
      final pubName = _safeMusicFilename(title, videoId, finalExt);
      String displayPath = 'App Cache/audio$finalExt';
      try {
        final pubSaved = await PhoneMediaBridge.saveToPublicMusicFolder(
          sourcePath: destFile.path,
          fileName: pubName,
          mimeType: mime,
          title: title,
          artist: artist,
          subFolder: 'LyricStage',
        );
        if (pubSaved != null) {
          displayPath = pubSaved.displayPath;
          final fLen = await destFile.length();
          await PhoneMediaBridge.markImportedKeys([
            'music/lyricstage/${pubSaved.fileName.toLowerCase()}::$fLen',
          ]);
        }
      } catch (_) {
        // Keep internal offline cache even if MediaStore export is denied
      }

      return (
        file: destFile,
        ext: finalExt,
        mime: mime,
        musicDisplayPath: displayPath,
      );
    } finally {
      if (await tmpRaw.exists()) {
        try { await tmpRaw.delete(); } catch (_) {}
      }
      if (await tmpRemux.exists()) {
        try { await tmpRemux.delete(); } catch (_) {}
      }
      yt.close();
    }
  }

  /// Download audio to `Music/LyricStage/` for an already-saved YouTube track
  /// (enables offline + screen-off background playback, and AI-syncs if it had no captions).
  static Future<({SongRecord song, String musicPath})>
      downloadAudioForExistingYouTubeSong({
    required SongRecord song,
    required LibraryRepository repo,
    String apiKey = '',
    String model = 'gemini-3.5-flash-lite',
    bool autoTreatIfNoLyrics = true,
    Future<File?> Function(SongRecord song)? fetchFromCloud,
    Future<File?> Function(SongRecord song)? fetchFromPc,
    void Function(String msg)? onProgress,
  }) async {
    if (!song.isYouTube) {
      throw Exception('Not a YouTube track.');
    }
    await ensureCoverCached(song, repo);
    final freshSong = repo.getById(song.id) ?? song;

    // 1) Check user's Cloud DB / Google Drive backup first (instant real MP3 if already stored!)
    if (fetchFromCloud != null) {
      onProgress?.call('Checking Cloud DB for MP3…');
      try {
        final cf = await fetchFromCloud(freshSong);
        if (cf != null && await cf.exists()) {
          final latest = repo.getById(freshSong.id) ?? freshSong;
          final ext = latest.localAudioFile.contains('.')
              ? latest.localAudioFile
                  .substring(latest.localAudioFile.lastIndexOf('.'))
              : '.mp3';
          final pubPath = await exportSongAudioToMusicFolder(latest, cf,
              extOverride: ext);
          return (
            song: latest,
            musicPath: pubPath.isNotEmpty ? pubPath : 'Music/LyricStage/'
          );
        }
      } catch (_) {}
    }

    ({File file, String ext, String mime, String musicDisplayPath})? dl;
    Object? ytDlpErr;

    // 2) Primary on-device engine on Android: bundled yt-dlp (stays up to date with YouTube)
    if (Platform.isAndroid) {
      try {
        onProgress?.call('Downloading audio with on-device yt-dlp…');
        final dir = await repo.ensureSongMediaDir(freshSong.id);
        final res = await PhoneMediaBridge.ytDlpDownloadAudio(
          url: 'https://www.youtube.com/watch?v=${freshSong.youtubeId}',
          outputDir: dir.path,
          filePrefix: 'ytdlp_${DateTime.now().millisecondsSinceEpoch}',
        );
        if (res != null && await res.file.exists() && await res.file.length() >= 4096) {
          final head = await res.file.openRead(0, 16).fold<List<int>>([], (a, b) => a..addAll(b));
          if (head.length < 12 || isValidAudioBytes(head)) {
            final finalExt = res.ext;
            final mime = LibraryRepository.mimeTypeForExt(finalExt);
            final destFile = File('${dir.path}/audio$finalExt');
            await for (final ent in dir.list()) {
              if (ent is File) {
                final base = ent.uri.pathSegments.last;
                if (RegExp(r'^audio\.[a-z0-9]+$', caseSensitive: false).hasMatch(base) &&
                    base != 'audio$finalExt') {
                  try { await ent.delete(); } catch (_) {}
                }
              }
            }
            if (await destFile.exists()) await destFile.delete();
            await res.file.rename(destFile.path);
            onProgress?.call('Saving copy to Music/LyricStage/…');
            final pubPath = await exportSongAudioToMusicFolder(
              freshSong,
              destFile,
              extOverride: finalExt,
              mimeOverride: mime,
            );
            dl = (
              file: destFile,
              ext: finalExt,
              mime: mime,
              musicDisplayPath: pubPath.isNotEmpty ? pubPath : 'App Cache/audio$finalExt',
            );
          } else {
            await res.file.delete().catchError((_) => res.file);
          }
        }
      } catch (e) {
        ytDlpErr = e;
      }
    }

    // 3) Fallback: ask paired LyricStage PC on LAN to download & stream back
    if (dl == null && fetchFromPc != null) {
      try {
        onProgress?.call('Falling back to paired PC downloader…');
        final pcFile = await fetchFromPc(freshSong);
        if (pcFile != null && await pcFile.exists()) {
          final latest = repo.getById(freshSong.id) ?? freshSong;
          final ext = latest.localAudioFile.contains('.')
              ? latest.localAudioFile.substring(latest.localAudioFile.lastIndexOf('.'))
              : '.mp3';
          final pubPath = await exportSongAudioToMusicFolder(latest, pcFile, extOverride: ext);
          dl = (
            file: pcFile,
            ext: ext,
            mime: LibraryRepository.mimeTypeForExt(ext),
            musicDisplayPath: pubPath.isNotEmpty ? pubPath : 'Music/LyricStage/',
          );
        }
      } catch (_) {}
    }

    // 4) Final fallback: direct youtube_explode_dart multi-client extractor
    if (dl == null) {
      try {
        dl = await _downloadYouTubeAudioFiles(
          videoId: freshSong.youtubeId,
          songId: freshSong.id,
          title: freshSong.title,
          artist: freshSong.artist,
          repo: repo,
          onProgress: onProgress,
        );
      } catch (explodeErr) {
        final detail = ytDlpErr != null
            ? 'yt-dlp: ${ytDlpErr.toString().replaceFirst('Exception: ', '')}; direct: ${explodeErr.toString().replaceFirst('Exception: ', '')}'
            : explodeErr.toString().replaceFirst('Exception: ', '');
        throw Exception(
          'Could not download YouTube audio ($detail). Try updating yt-dlp in the Sync tab or pairing with your PC.',
        );
      }
    }

    var updated = (await repo.upsertSong(
      freshSong.copyWith(
        localAudioFile: 'audio${dl.ext}',
        audioMime: dl.mime,
        audioSource: 'yt-download',
      ),
      triggerSync: true,
      urgentSync: true,
    ));

    // Pure AI-first analysis directly on the downloaded audio (lyrics + timing + musical notes!)
    if (autoTreatIfNoLyrics &&
        apiKey.isNotEmpty &&
        (updated.cues.isEmpty ||
            updated.timingSource == 'bpm' ||
            updated.timingSource == 'none')) {
      onProgress?.call('AI listening to audio for lyrics, timing & musical notes…');
      try {
        final ai = await GeminiClient.analyzeAudioWithAi(
          apiKey: apiKey,
          model: model,
          audioFile: dl.file,
          mimeType: dl.mime,
          title: updated.title,
          rawLyrics: '',
          includeNotes: true,
        );
        final tsNow = DateTime.now().millisecondsSinceEpoch;
        updated = await repo.upsertSong(
          updated.copyWith(
            cues: ai.cues,
            noteCues: ai.noteCues.isNotEmpty ? ai.noteCues : updated.noteCues,
            musicalKey:
                ai.musicalKey.isNotEmpty ? ai.musicalKey : updated.musicalKey,
            bpm: ai.bpm ?? updated.bpm,
            isInstrumental: ai.isInstrumental,
            notesModel:
                ai.noteCues.isNotEmpty ? ai.modelUsed : updated.notesModel,
            notesUpdatedAt:
                ai.noteCues.isNotEmpty ? tsNow : updated.notesUpdatedAt,
            rawLyrics: ai.cues.map((c) => c.text).join('\n'),
            sourceLanguage: ai.language,
            timingSource: ai.timingSource,
            lyricsEngineVersion: LyricsEngine.currentVersion,
            lyricsOrigin: ai.isInstrumental ? 'ai:instrumental' : 'ai:line',
            lyricsUpdatedAt: tsNow,
            syncConfidence: 0.9,
            syncModel: ai.modelUsed,
          ),
          urgentSync: true,
        );
        return (song: updated, musicPath: dl.musicDisplayPath);
      } catch (_) {}
    }

    return (song: updated, musicPath: dl.musicDisplayPath);
  }

  static Future<SongRecord> importYouTubeUrl({
    required String url,
    required LibraryRepository repo,
    bool skipCaptions = false,
    bool downloadAudioToMusic = true,
    String apiKey = '',
    String model = 'gemini-3.5-flash-lite',
    bool autoSyncIfNoCaptions = true,
    Future<File?> Function(SongRecord song)? fetchFromCloud,
    Future<File?> Function(SongRecord song)? fetchFromPc,
    void Function(String msg)? onProgress,
  }) async {
    final videoId = extractYouTubeId(url);
    if (videoId == null) {
      throw Exception('Please paste a valid YouTube link.');
    }
    onProgress?.call('Fetching YouTube metadata & native subtitles…');
    var title = 'YouTube Video';
    var artist = 'YouTube';
    final thumbUrl = 'https://i.ytimg.com/vi/$videoId/hqdefault.jpg';

    try {
      final oe = await http
          .get(Uri.parse(
              'https://www.youtube.com/oembed?url=${Uri.encodeQueryComponent("https://www.youtube.com/watch?v=$videoId")}&format=json'))
          .timeout(const Duration(seconds: 10));
      if (oe.statusCode == 200) {
        final j = jsonDecode(oe.body) as Map<String, dynamic>;
        title = (j['title'] ?? title).toString().trim();
        artist = (j['author_name'] ?? artist).toString().trim();
      }
    } catch (_) {}

    List<LyricCue> cues = const [];
    var rawLyricsStr = '';
    var lang = 'auto';
    var timingSource = 'none';
    var lyricsOrigin = 'none';
    var durationSec = 0.0;

    final existing = repo.findByExternalId('youtube', videoId);
    final keepExistingAi = existing != null &&
        (existing.timingSource == 'ai-word' ||
            existing.timingSource == 'ai-line' ||
            existing.timingSource == 'ai-youtube' ||
            existing.timingSource == 'ai-instrumental' ||
            existing.timingSource == 'manual') &&
        (existing.cues.isNotEmpty || existing.noteCues.isNotEmpty);
    if (keepExistingAi) {
      cues = existing.cues;
      rawLyricsStr = existing.rawLyrics;
      lang = existing.sourceLanguage;
      timingSource = existing.timingSource;
      lyricsOrigin = existing.lyricsOrigin;
    }

    final id = existing?.id ?? LibraryRepository.createId('yt');
    final now = DateTime.now().millisecondsSinceEpoch;
    var song = SongRecord(
      id: id,
      source: 'youtube',
      sourceUrl: 'https://www.youtube.com/watch?v=$videoId',
      externalId: videoId,
      youtubeId: videoId,
      remoteCoverUrl: thumbUrl,
      title: title,
      artist: artist,
      durationSec: durationSec > 0 ? durationSec : (existing?.durationSec ?? 0),
      bpm: existing?.bpm,
      rawLyrics: rawLyricsStr.isNotEmpty ? rawLyricsStr : cues.map((c) => c.text).join('\n'),
      cues: cues,
      noteCues: keepExistingAi ? existing.noteCues : const [],
      musicalKey: keepExistingAi ? existing.musicalKey : '',
      isInstrumental: keepExistingAi ? existing.isInstrumental : false,
      tracks: keepExistingAi ? existing.tracks : const {},
      sourceLanguage: lang,
      timingSource: timingSource,
      lyricsEngineVersion: LyricsEngine.currentVersion,
      lyricsOrigin: lyricsOrigin,
      lyricsUpdatedAt: now,
      syncConfidence: keepExistingAi ? existing.syncConfidence : null,
      favorite: existing?.favorite ?? false,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    );
    song = await repo.upsertSong(
      song,
      triggerSync: !downloadAudioToMusic,
      urgentSync: true,
    );

    // Cache video cover photo locally (offline cover & lock-screen notification artwork)
    await ensureCoverCached(song, repo);
    song = repo.getById(song.id) ?? song;

    if (downloadAudioToMusic) {
      final res = await downloadAudioForExistingYouTubeSong(
        song: song,
        repo: repo,
        apiKey: apiKey,
        model: model,
        autoTreatIfNoLyrics: !skipCaptions && autoSyncIfNoCaptions,
        fetchFromCloud: fetchFromCloud,
        fetchFromPc: fetchFromPc,
        onProgress: onProgress,
      );
      return res.song;
    }

    return song;
  }

  static Future<SongRecord> importLocalAudioFile({
    required File file,
    required String displayName,
    required LibraryRepository repo,
    String title = '',
    String artist = '',
    String rawLyrics = '',
    double durationSecHint = 0,
    String apiKey = '',
    String model = 'gemini-3.5-flash-lite',
    bool autoSync = true,
    void Function(String msg)? onProgress,
  }) async {
    final extMatch = RegExp(r'\.([a-z0-9]+)$', caseSensitive: false)
        .firstMatch(displayName);
    final ext = extMatch != null ? '.${extMatch.group(1)!.toLowerCase()}' : '.mp3';
    final cleanTitle = title.trim().isNotEmpty
        ? title.trim()
        : displayName.replaceAll(RegExp(r'\.[^.]+$'), '');
    final mime = ext == '.m4a'
        ? 'audio/mp4'
        : ext == '.wav'
            ? 'audio/wav'
            : ext == '.ogg'
                ? 'audio/ogg'
                : ext == '.flac'
                    ? 'audio/flac'
                    : 'audio/mpeg';

    final now = DateTime.now().millisecondsSinceEpoch;
    final id = LibraryRepository.createId('local');
    final initialCues = rawLyrics.trim().isNotEmpty
        ? buildSimpleBpmCues(rawLyrics, durationSec: durationSecHint > 0 ? durationSecHint : 180)
        : const <LyricCue>[];
    var song = SongRecord(
      id: id,
      source: 'local',
      title: cleanTitle,
      artist: artist.trim().isNotEmpty ? artist.trim() : 'Local Track',
      audioMime: mime,
      audioSource: 'upload',
      needsLanAudioTransfer: true,
      durationSec: durationSecHint > 0 ? durationSecHint : 0,
      rawLyrics: rawLyrics.trim(),
      cues: initialCues,
      timingSource: initialCues.isNotEmpty ? 'bpm' : 'none',
      lyricsEngineVersion: LyricsEngine.currentVersion,
      lyricsOrigin: initialCues.isNotEmpty ? 'manual:paste' : 'none',
      lyricsUpdatedAt: now,
      createdAt: now,
      updatedAt: now,
    );
    await repo.upsertSong(song, triggerSync: false);
    onProgress?.call('Saving audio to local storage…');
    final bytes = await file.readAsBytes();
    final saved = await repo.saveLocalAudioBytes(
      id,
      bytes,
      ext: ext,
      mime: mime,
      audioSource: 'upload',
    );
    song = saved ?? song;

    // Pure AI-first analysis directly on the local audio file (lyrics + timing + musical notes!)
    if (autoSync && apiKey.isNotEmpty) {
      final cachedFile = repo.getAudioFile(song);
      if (cachedFile != null) {
        onProgress?.call('AI listening to audio for lyrics, timing & musical notes…');
        try {
          final ai = await GeminiClient.analyzeAudioWithAi(
            apiKey: apiKey,
            model: model,
            audioFile: cachedFile,
            mimeType: mime,
            title: song.title,
            rawLyrics: song.rawLyrics,
            includeNotes: true,
          );
          final tsNow = DateTime.now().millisecondsSinceEpoch;
          song = song.copyWith(
            cues: ai.cues,
            noteCues: ai.noteCues.isNotEmpty ? ai.noteCues : song.noteCues,
            musicalKey: ai.musicalKey.isNotEmpty ? ai.musicalKey : song.musicalKey,
            bpm: ai.bpm ?? song.bpm,
            isInstrumental: ai.isInstrumental,
            notesModel: ai.noteCues.isNotEmpty ? ai.modelUsed : song.notesModel,
            notesUpdatedAt: ai.noteCues.isNotEmpty ? tsNow : song.notesUpdatedAt,
            rawLyrics: ai.cues.isNotEmpty
                ? (song.rawLyrics.isNotEmpty
                    ? song.rawLyrics
                    : ai.cues.map((c) => c.text).join('\n'))
                : '',
            sourceLanguage: ai.language,
            timingSource: ai.timingSource,
            lyricsEngineVersion: LyricsEngine.currentVersion,
            lyricsOrigin: ai.isInstrumental ? 'ai:instrumental' : 'ai:line',
            lyricsUpdatedAt: tsNow,
            syncConfidence: 0.9,
            syncModel: ai.modelUsed,
          );
        } catch (_) {}
      }
    }
    return repo.upsertSong(song);
  }

  /// PC-parity "Paste lyrics" import: builds a full song from a pasted lyric
  /// block (`"Title" — dreamy synthpop, 92 bpm` + `[Verse]` …) with optional
  /// audio/cover attachment. Works with no API key and no PC connection.
  static Future<SongRecord> importPastedLyrics({
    required String rawLyrics,
    required LibraryRepository repo,
    String title = '',
    String artist = '',
    String styleTags = '',
    File? audioFile,
    String audioDisplayName = '',
    double durationSecHint = 0,
    String apiKey = '',
    String model = 'gemini-3.5-flash-lite',
    bool autoSync = true,
    void Function(String msg)? onProgress,
  }) async {
    if (rawLyrics.trim().isEmpty && audioFile == null) {
      throw Exception('Paste your lyrics block (or attach an audio file) first.');
    }

    final parsed = parseLyricBlock(
      rawLyrics,
      title: title,
      artist: artist,
      styleTags: styleTags,
      durationSec: durationSecHint > 0 ? durationSecHint : null,
    );

    final now = DateTime.now().millisecondsSinceEpoch;
    final id = LibraryRepository.createId('paste');
    final hasAudio = audioFile != null;

    var song = SongRecord(
      id: id,
      source: 'paste',
      title: parsed.title,
      artist: parsed.artist,
      styleTags: parsed.styleTags,
      displayTags: parsed.displayTags,
      bpm: parsed.bpm,
      durationSec: parsed.durationSec,
      rawLyrics: parsed.rawLyrics,
      cues: parsed.cues,
      timingSource: parsed.cues.isNotEmpty ? 'bpm' : 'none',
      lyricsEngineVersion: LyricsEngine.currentVersion,
      lyricsOrigin: parsed.cues.isNotEmpty ? 'manual:paste' : 'none',
      lyricsUpdatedAt: now,
      audioMime: 'audio/mpeg',
      audioSource: hasAudio ? 'upload' : '',
      needsLanAudioTransfer: hasAudio,
      createdAt: now,
      updatedAt: now,
    );
    await repo.upsertSong(song, triggerSync: false);

    if (hasAudio) {
      final name = audioDisplayName.trim().isNotEmpty
          ? audioDisplayName.trim()
          : audioFile.path.split(RegExp(r'[\\/]')).last;
      final extMatch =
          RegExp(r'\.([a-z0-9]+)$', caseSensitive: false).firstMatch(name);
      final ext =
          extMatch != null ? '.${extMatch.group(1)!.toLowerCase()}' : '.mp3';
      final mime = ext == '.m4a'
          ? 'audio/mp4'
          : ext == '.wav'
              ? 'audio/wav'
              : ext == '.ogg'
                  ? 'audio/ogg'
                  : ext == '.flac'
                      ? 'audio/flac'
                      : 'audio/mpeg';
      onProgress?.call('Saving audio to local storage…');
      try {
        final bytes = await audioFile.readAsBytes();
        final saved = await repo.saveLocalAudioBytes(
          id,
          bytes,
          ext: ext,
          mime: mime,
          audioSource: 'upload',
        );
        if (saved != null) song = saved;
      } catch (_) {}
    }

    if (hasAudio && autoSync && apiKey.isNotEmpty) {
      final cachedFile = repo.getAudioFile(song);
      if (cachedFile != null) {
        onProgress?.call('Syncing word timings with Gemini AI…');
        try {
          final synced = await GeminiClient.syncAudioLyrics(
            apiKey: apiKey,
            model: model,
            audioFile: cachedFile,
            mimeType: song.audioMime,
            title: song.title,
            rawLyrics: song.rawLyrics,
          );
          if (synced.isNotEmpty) {
            song = song.copyWith(
              cues: synced,
              timingSource: 'ai-line',
              lyricsEngineVersion: LyricsEngine.currentVersion,
              lyricsOrigin: 'ai:line',
              lyricsUpdatedAt: DateTime.now().millisecondsSinceEpoch,
              syncConfidence: 0.88,
              syncModel: model,
            );
          }
        } catch (_) {
          // Keep the BPM-timed cues when Gemini is unavailable.
        }
      }
    }

    onProgress?.call('Saving song…');
    return repo.upsertSong(song);
  }

  /// Optional auto-translate helper called after any import ONLY when enabled by
  /// the user and a Gemini API key is configured.
  static Future<SongRecord> maybeAutoTranslateSong({
    required SongRecord song,
    required LibraryRepository repo,
    required bool enabled,
    required String targetLang,
    required String apiKey,
    String model = 'gemini-3.5-flash-lite',
    void Function(String msg)? onProgress,
  }) async {
    if (!enabled || apiKey.trim().isEmpty || song.cues.isEmpty) {
      return song;
    }
    final clean = targetLang.trim();
    final lower = clean.toLowerCase();
    final String trackKey;
    final String mode;
    final String langArg;
    final String label;
    if (lower.isEmpty || lower == 'en' || lower == 'english') {
      trackKey = 'english';
      mode = 'english';
      langArg = 'en';
      label = 'English';
    } else if (lower == 'phonetic') {
      trackKey = 'phonetic';
      mode = 'phonetic';
      langArg = 'en';
      label = 'Sounds Like';
    } else {
      final code = clean.startsWith('lang:') ? clean.substring(5) : clean;
      trackKey = 'lang:$code';
      mode = 'translate';
      langArg = code;
      label = code.toUpperCase();
    }

    if (LibraryRepository.isTrackCached(song.cues, song.tracks[trackKey])) {
      return song;
    }
    onProgress?.call('Auto-translating lyrics to $label…');
    try {
      final map = await GeminiClient.transformTrack(
        apiKey: apiKey.trim(),
        model: model,
        cues: song.cues,
        mode: mode,
        targetLang: langArg,
      );
      if (map.isNotEmpty) {
        final normalized =
            LibraryRepository.normalizeTrackMapForCache(song.cues, map);
        final nextTracks = Map<String, Map<String, String>>.from(song.tracks);
        nextTracks[trackKey] = normalized;
        return await repo.upsertSong(
          song.copyWith(tracks: nextTracks),
          urgentSync: true,
        );
      }
    } catch (_) {
      // Never fail a song import if optional auto-translation hits a network/quota error
    }
    return song;
  }

  /// Pure AI-First Rescan for ANY song (even if it already has lyrics):
  ///   - Optional paired PC Turbo AI offload (`rescanViaPc`) over Wi-Fi (runs `gemini-transcribe-1` + `gemini-helium`!)
  ///   - On-device Gemini AI audio analysis (`ai_full`: verbatim lyrics + timing + synced musical notes;
  ///     `ai_notes_only`: synced musical notes, chords, instruments & key).
  ///   - Automatically detects pure instrumentals and sets Notes Only!
  static Future<({
    SongRecord song,
    String status,
    String beforeOrigin,
    String beforeVersion,
    String afterOrigin,
    String afterVersion,
    String detail,
  })> rescanSongLyrics({
    required SongRecord song,
    required LibraryRepository repo,
    String mode = LyricsEngine.modeAiFull,
    String apiKey = '',
    String model = 'gemini-helium',
    bool markAuditedAsCurrent = true,
    Future<SongRecord?> Function(SongRecord song, String mode)? rescanViaPc,
    void Function(String msg)? onProgress,
  }) async {
    final latest = repo.getById(song.id) ?? song;
    final beforeOrigin = LyricsEngine.inferOrigin(latest);
    final beforeVersion = latest.lyricsEngineVersion;
    final now = DateTime.now().millisecondsSinceEpoch;
    final normMode = mode == LyricsEngine.modeAiNotesOnly
        ? LyricsEngine.modeAiNotesOnly
        : LyricsEngine.modeAiFull;

    // 1) Optional paired PC Turbo AI Rescan (gets `gemini-transcribe-1` word-level lock + 60s chunked audio!)
    if (rescanViaPc != null) {
      try {
        onProgress?.call('Running PC Gemini AI engine on “${latest.title}”…');
        final pcSong = await rescanViaPc(latest, normMode);
        if (pcSong != null) {
          final merged = await repo.upsertSong(
            pcSong.copyWith(
              localAudioFile: latest.localAudioFile,
              localCoverFile: latest.localCoverFile,
            ),
            triggerSync: false,
          );
          final afterOrigin = LyricsEngine.inferOrigin(merged);
          final afterVersion = merged.lyricsEngineVersion.isNotEmpty
              ? merged.lyricsEngineVersion
              : LyricsEngine.currentVersion;
          return (
            song: merged,
            status: 'upgraded',
            beforeOrigin: beforeOrigin,
            beforeVersion: beforeVersion,
            afterOrigin: afterOrigin,
            afterVersion: afterVersion,
            detail: merged.isInstrumental
                ? 'PC AI: Instrumental Notes (${merged.noteCues.length} phrases)'
                : 'PC AI: ${merged.cues.length} lines · ${merged.noteCues.length} notes',
          );
        }
      } catch (_) {
        // Fall through cleanly to on-device Gemini AI
      }
    }

    if (apiKey.trim().isEmpty) {
      return (
        song: latest,
        status: 'failed',
        beforeOrigin: beforeOrigin,
        beforeVersion: beforeVersion,
        afterOrigin: beforeOrigin,
        afterVersion: beforeVersion,
        detail: 'Add your Gemini API key in Sync tab to analyze audio with AI.',
      );
    }

    final audioFile = repo.getAudioFile(latest);
    if (audioFile == null) {
      return (
        song: latest,
        status: 'skipped',
        beforeOrigin: beforeOrigin,
        beforeVersion: beforeVersion,
        afterOrigin: beforeOrigin,
        afterVersion: beforeVersion,
        detail: 'Download or attach audio first so Gemini AI can listen to it.',
      );
    }

    bool sameCueTexts(List<LyricCue> a, List<LyricCue> b) {
      if (a.length != b.length) return false;
      for (var i = 0; i < a.length; i++) {
        if (a[i].text.trim() != b[i].text.trim()) return false;
      }
      return true;
    }

    // Notes-Only AI mode
    if (normMode == LyricsEngine.modeAiNotesOnly) {
      onProgress?.call('AI extracting musical notes for “${latest.title}”…');
      try {
        final notesRes = await GeminiClient.generateAudioNotes(
          apiKey: apiKey.trim(),
          model: model,
          audioFile: audioFile,
          mimeType: latest.audioMime,
          title: latest.title,
        );
        final saved = await repo.upsertSong(
          latest.copyWith(
            noteCues: notesRes.noteCues,
            musicalKey: notesRes.musicalKey.isNotEmpty
                ? notesRes.musicalKey
                : latest.musicalKey,
            bpm: notesRes.bpm ?? latest.bpm,
            notesModel: notesRes.modelUsed,
            notesUpdatedAt: now,
            isInstrumental: latest.cues.isEmpty && notesRes.isInstrumental
                ? true
                : latest.isInstrumental,
            timingSource: latest.cues.isEmpty && notesRes.isInstrumental
                ? 'ai-instrumental'
                : latest.timingSource,
            lyricsOrigin: latest.cues.isEmpty && notesRes.isInstrumental
                ? 'ai:instrumental'
                : latest.lyricsOrigin,
            lyricsEngineVersion: LyricsEngine.currentVersion,
          ),
          triggerSync: false,
        );
        return (
          song: saved,
          status: 'upgraded',
          beforeOrigin: beforeOrigin,
          beforeVersion: beforeVersion,
          afterOrigin: LyricsEngine.inferOrigin(saved),
          afterVersion: LyricsEngine.currentVersion,
          detail:
              'AI Notes (${notesRes.noteCues.length} phrases${notesRes.musicalKey.isNotEmpty ? ' · ${notesRes.musicalKey}' : ''})',
        );
      } catch (e) {
        return (
          song: latest,
          status: 'failed',
          beforeOrigin: beforeOrigin,
          beforeVersion: beforeVersion,
          afterOrigin: beforeOrigin,
          afterVersion: beforeVersion,
          detail: 'AI notes error: ${e.toString().replaceFirst("Exception: ", "")}',
        );
      }
    }

    // Full Pure-AI Audio Analysis (verbatim lyrics + exact timing + synced musical notes!)
    final isUserAuthored = latest.source == 'paste' ||
        (latest.source == 'suno' &&
            latest.rawLyrics.trim().isNotEmpty &&
            latest.timingSource == 'bpm');
    final guideLyrics = isUserAuthored ? latest.rawLyrics.trim() : '';

    onProgress?.call('Gemini AI listening to “${latest.title}” for lyrics & notes…');
    try {
      final ai = await GeminiClient.analyzeAudioWithAi(
        apiKey: apiKey.trim(),
        model: model,
        audioFile: audioFile,
        mimeType: latest.audioMime,
        title: latest.title,
        rawLyrics: guideLyrics,
        includeNotes: true,
      );
      final afterOrigin = ai.isInstrumental ? 'ai:instrumental' : 'ai:line';
      final keepTracks = sameCueTexts(latest.cues, ai.cues);
      final saved = await repo.upsertSong(
        latest.copyWith(
          cues: ai.cues,
          noteCues: ai.noteCues.isNotEmpty ? ai.noteCues : latest.noteCues,
          musicalKey:
              ai.musicalKey.isNotEmpty ? ai.musicalKey : latest.musicalKey,
          bpm: ai.bpm ?? latest.bpm,
          isInstrumental: ai.isInstrumental,
          notesModel:
              ai.noteCues.isNotEmpty ? ai.modelUsed : latest.notesModel,
          notesUpdatedAt:
              ai.noteCues.isNotEmpty ? now : latest.notesUpdatedAt,
          rawLyrics: ai.cues.isNotEmpty
              ? (guideLyrics.isNotEmpty
                  ? guideLyrics
                  : ai.cues.map((c) => c.text).join('\n'))
              : '',
          sourceLanguage: ai.language,
          timingSource: ai.timingSource,
          lyricsEngineVersion: LyricsEngine.currentVersion,
          lyricsOrigin: afterOrigin,
          lyricsUpdatedAt: now,
          syncConfidence: 0.9,
          syncModel: ai.modelUsed,
          syncOffsetMs: 0,
          tracks: keepTracks ? latest.tracks : const {},
        ),
        triggerSync: false,
      );
      return (
        song: saved,
        status: 'upgraded',
        beforeOrigin: beforeOrigin,
        beforeVersion: beforeVersion,
        afterOrigin: afterOrigin,
        afterVersion: LyricsEngine.currentVersion,
        detail: ai.isInstrumental
            ? 'Instrumental · AI Notes (${ai.noteCues.length} phrases)'
            : 'Gemini AI (${ai.cues.length} lines · ${ai.noteCues.length} notes)',
      );
    } catch (e) {
      return (
        song: latest,
        status: 'failed',
        beforeOrigin: beforeOrigin,
        beforeVersion: beforeVersion,
        afterOrigin: beforeOrigin,
        afterVersion: beforeVersion,
        detail: 'AI sync error: ${e.toString().replaceFirst("Exception: ", "")}',
      );
    }
  }
}
