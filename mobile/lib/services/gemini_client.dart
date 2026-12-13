import 'dart:convert';
import 'dart:io';
import 'package:http/http.dart' as http;
import '../models/song.dart';

/// Lightweight on-device Gemini REST client using the API key synced from PC.
/// Supports syncing local/Suno MP3 audio, translating lyrics (English/Phonetic/custom),
/// and transcribing YouTube audio when a video has zero native subtitles.
class GeminiClient {
  static const String _base =
      'https://generativelanguage.googleapis.com/v1beta';

  static Future<String> _uploadFile(
    String apiKey,
    File file,
    String mimeType,
  ) async {
    final bytes = await file.readAsBytes();
    final initRes = await http.post(
      Uri.parse(
        'https://generativelanguage.googleapis.com/upload/v1beta/files?key=${Uri.encodeQueryComponent(apiKey)}',
      ),
      headers: {
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': '${bytes.length}',
        'X-Goog-Upload-Header-Content-Type': mimeType,
        'Content-Type': 'application/json',
      },
      body: jsonEncode({
        'file': {'display_name': 'lyricstage_audio'},
      }),
    );
    final uploadUrl = initRes.headers['x-goog-upload-url'];
    if (uploadUrl == null || uploadUrl.isEmpty) {
      throw Exception('Gemini upload init failed (HTTP ${initRes.statusCode})');
    }
    final upRes = await http.post(
      Uri.parse(uploadUrl),
      headers: {
        'Content-Length': '${bytes.length}',
        'X-Goog-Upload-Offset': '0',
        'X-Goog-Upload-Command': 'upload, finalize',
      },
      body: bytes,
    );
    if (upRes.statusCode < 200 || upRes.statusCode >= 300) {
      throw Exception('Gemini audio upload failed (HTTP ${upRes.statusCode})');
    }
    final j = jsonDecode(upRes.body) as Map<String, dynamic>;
    final uri = (j['file'] as Map?)?['uri']?.toString();
    if (uri == null || uri.isEmpty) {
      throw Exception('Gemini did not return a file URI.');
    }
    return uri;
  }

  static String _extractJson(String raw) {
    final clean = raw
        .replaceAll(RegExp(r'^```(?:json)?\s*', multiLine: true), '')
        .replaceAll(RegExp(r'```\s*$', multiLine: true), '')
        .trim();
    return clean;
  }

  static Future<List<LyricCue>> syncAudioLyrics({
    required String apiKey,
    required String model,
    required File audioFile,
    required String mimeType,
    required String title,
    String rawLyrics = '',
  }) async {
    final size = await audioFile.length();
    Map<String, dynamic> mediaPart;
    if (size < 14 * 1024 * 1024) {
      final b64 = base64Encode(await audioFile.readAsBytes());
      mediaPart = {
        'inlineData': {'mimeType': mimeType, 'data': b64},
      };
    } else {
      final uri = await _uploadFile(apiKey, audioFile, mimeType);
      mediaPart = {
        'fileData': {'mimeType': mimeType, 'fileUri': uri},
      };
    }

    final hasLines = rawLyrics.trim().isNotEmpty;
    final prompt = hasLines
        ? '''Listen carefully to the song "$title" and align EVERY sung lyric line below to its exact timestamp in milliseconds from the audio.
Include "midMs" (the exact millisecond where the singer is halfway through the line) whenever the line has a speed change, held note, or breath pause.
Return ONLY valid JSON: {"lines":[{"startMs":1200,"midMs":2700,"endMs":4500,"text":"exact line"}]}
Lyrics:
$rawLyrics'''
        : '''Listen carefully to the song "$title" and transcribe ALL sung vocals with exact timestamps in milliseconds. Do not skip verses, and keep each line concise (one sung phrase, <= 10 seconds).
Include "midMs" (when the singer is halfway through the line) when a line speeds up, slows down, or pauses mid-phrase.
Return ONLY valid JSON: {"lines":[{"startMs":1200,"midMs":2700,"endMs":4500,"text":"sung line"}]}''';

    final res = await http
        .post(
          Uri.parse(
            '$_base/models/${Uri.encodeComponent(model)}:generateContent?key=${Uri.encodeQueryComponent(apiKey)}',
          ),
          headers: {'Content-Type': 'application/json'},
          body: jsonEncode({
            'contents': [
              {
                'parts': [mediaPart, {'text': prompt}],
              },
            ],
            'generationConfig': {
              'temperature': 0.1,
              'responseMimeType': 'application/json',
            },
          }),
        )
        .timeout(const Duration(seconds: 95));

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw Exception('Gemini sync failed (HTTP ${res.statusCode})');
    }
    final body = jsonDecode(res.body) as Map<String, dynamic>;
    final txt = (((body['candidates'] as List?)?.firstOrNull as Map?)?['content']
            as Map?)?['parts']
        ?.firstOrNull?['text']
        ?.toString();
    if (txt == null || txt.isEmpty) {
      throw Exception('Gemini returned empty response.');
    }
    final parsed = jsonDecode(_extractJson(txt)) as Map<String, dynamic>;
    final lines = (parsed['lines'] as List?) ?? const [];
    final rawEntries = <({int startMs, int endMs, int? midMs, String text})>[];
    for (var i = 0; i < lines.length; i++) {
      final item = lines[i];
      if (item is! Map) continue;
      final t = (item['text'] ?? '').toString().trim();
      if (t.isEmpty) continue;
      final s = ((item['startMs'] as num?) ?? 0).round().clamp(0, 3600000);
      final eRaw = ((item['endMs'] as num?) ?? (s + 2800)).round();
      final e = eRaw > s + 300 ? eRaw : s + 2400;
      final mRaw = item['midMs'] is num ? (item['midMs'] as num).round() : null;
      final m = (mRaw != null && mRaw > s + 120 && mRaw < e - 120) ? mRaw : null;
      rawEntries.add((startMs: s, endMs: e, midMs: m, text: t));
    }
    rawEntries.sort((a, b) => a.startMs.compareTo(b.startMs));
    final cues = <LyricCue>[];
    for (var i = 0; i < rawEntries.length; i++) {
      final cur = rawEntries[i];
      final nextStart = i + 1 < rawEntries.length ? rawEntries[i + 1].startMs : null;
      final clampedEnd = (nextStart != null && nextStart > cur.startMs + 160 && cur.endMs > nextStart)
          ? nextStart
          : cur.endMs;
      List<BeatPoint>? beats;
      if (cur.midMs != null && cur.midMs! > cur.startMs + 120 && cur.midMs! < clampedEnd - 120) {
        beats = [
          BeatPoint(timeMs: cur.startMs, progress: 0.0),
          BeatPoint(timeMs: cur.midMs!, progress: 0.5),
          BeatPoint(timeMs: clampedEnd, progress: 1.0),
        ];
      }
      cues.add(LyricCue(
        id: i,
        text: cur.text,
        startMs: cur.startMs,
        endMs: clampedEnd,
        beats: beats,
        beatsOrigin: beats != null ? 'syllable' : '',
      ));
    }
    return cues;
  }

  static Future<Map<String, String>> transformTrack({
    required String apiKey,
    required String model,
    required List<LyricCue> cues,
    required String mode, // 'english' | 'phonetic' | 'translate'
    String targetLang = 'en',
  }) async {
    final compact = [
      for (final c in cues) {'id': c.id, 't': c.text},
    ];
    final instruction = mode == 'phonetic'
        ? 'Write plain-English "Sounds Like" phonetic pronunciation for each line so an English reader sings the exact foreign vocal sounds.'
        : mode == 'english'
            ? 'Translate each lyric line into natural, poetic English.'
            : 'Translate each lyric line into natural $targetLang.';

    final res = await http
        .post(
          Uri.parse(
            '$_base/models/${Uri.encodeComponent(model)}:generateContent?key=${Uri.encodeQueryComponent(apiKey)}',
          ),
          headers: {'Content-Type': 'application/json'},
          body: jsonEncode({
            'contents': [
              {
                'parts': [
                  {
                    'text':
                        '$instruction\nReturn ONLY JSON object mapping each numeric id string to its transformed line: {"0":"...", "1":"..."}\nInput:\n${jsonEncode(compact)}',
                  },
                ],
              },
            ],
            'generationConfig': {
              'temperature': 0.2,
              'responseMimeType': 'application/json',
            },
          }),
        )
        .timeout(const Duration(seconds: 60));

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw Exception('Gemini transform failed (HTTP ${res.statusCode})');
    }
    final body = jsonDecode(res.body) as Map<String, dynamic>;
    final txt = (((body['candidates'] as List?)?.firstOrNull as Map?)?['content']
            as Map?)?['parts']
        ?.firstOrNull?['text']
        ?.toString();
    if (txt == null || txt.isEmpty) return {};
    final parsed = jsonDecode(_extractJson(txt));
    if (parsed is! Map) return {};
    final out = <String, String>{};
    parsed.forEach((k, v) {
      if (v != null && v.toString().trim().isNotEmpty) {
        out[k.toString()] = v.toString().trim();
      }
    });
    return out;
  }
}
