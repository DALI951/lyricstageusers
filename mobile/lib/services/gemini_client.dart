import 'dart:convert';
import 'dart:io';
import 'package:http/http.dart' as http;
import '../models/song.dart';

/// On-device Gemini Interactions API client (full parity with PC `gemini-service.js`).
/// Uses `x-goog-api-key` + `/v1/interactions` (text/translation) and
/// `/v1beta/interactions` (multimodal audio sync) with automatic model fallback.
class GeminiClient {
  static const String v1Interactions =
      'https://generativelanguage.googleapis.com/v1/interactions';
  static const String v1BetaInteractions =
      'https://generativelanguage.googleapis.com/v1beta/interactions';
  static const String filesUploadUrl =
      'https://generativelanguage.googleapis.com/upload/v1beta/files';
  static const String filesBaseUrl =
      'https://generativelanguage.googleapis.com/v1beta/';

  static const Map<String, String?> modelThinkingLevels = {
    'gemini-3.5-flash-lite': 'minimal',
    'gemini-3.1-flash-lite': 'minimal',
    'gemini-4-hydrogen': 'low',
    'gemma-4-31b-it': null,
  };

  static const List<String> textFallbackOrder = [
    'gemini-3.5-flash-lite',
    'gemini-4-hydrogen',
    'gemini-3.1-flash-lite',
    'gemma-4-31b-it',
  ];

  static const List<String> multimodalFallbackOrder = [
    'gemini-4-hydrogen',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
  ];

  static List<String> getFallbackChain(
    String? primary, {
    bool multimodal = false,
  }) {
    final order = multimodal ? multimodalFallbackOrder : textFallbackOrder;
    final clean = (primary ?? '').trim();
    final pick = clean.isNotEmpty && order.contains(clean) ? clean : order.first;
    return [pick, ...order.where((m) => m != pick)];
  }

  static String normalizeAudioMime(String filePath, String rawMime) {
    final lowerPath = filePath.toLowerCase();
    final m = rawMime.toLowerCase().split(';').first.trim();
    if (lowerPath.endsWith('.mp3') || m == 'audio/mpeg' || m == 'audio/mp3') {
      return 'audio/mpeg';
    }
    if (lowerPath.endsWith('.m4a') ||
        lowerPath.endsWith('.mp4') ||
        m == 'audio/mp4' ||
        m == 'audio/x-m4a' ||
        m == 'audio/m4a') {
      return 'audio/mp4';
    }
    if (lowerPath.endsWith('.wav') || m == 'audio/wav' || m == 'audio/x-wav') {
      return 'audio/wav';
    }
    if (lowerPath.endsWith('.ogg') ||
        lowerPath.endsWith('.opus') ||
        m == 'audio/ogg') {
      return 'audio/ogg';
    }
    if (lowerPath.endsWith('.webm') || m == 'audio/webm') return 'audio/webm';
    if (lowerPath.endsWith('.flac') || m == 'audio/flac') return 'audio/flac';
    if (lowerPath.endsWith('.aac') || m == 'audio/aac') return 'audio/aac';
    return 'audio/mp4';
  }

  static ({bool retryable, String message}) classifyApiError(
    int status,
    String bodyText,
  ) {
    String msg = '';
    try {
      final parsed = jsonDecode(bodyText);
      if (parsed is Map) {
        final err = parsed['error'];
        if (err is Map && err['message'] != null) {
          msg = err['message'].toString().trim();
        } else if (parsed['message'] != null) {
          msg = parsed['message'].toString().trim();
        }
      }
    } catch (_) {
      msg = bodyText.trim();
      if (msg.length > 220) msg = msg.substring(0, 220);
    }

    if (status == 401 ||
        status == 403 ||
        RegExp(r'api key', caseSensitive: false).hasMatch(msg)) {
      return (
        retryable: false,
        message: msg.isNotEmpty
            ? msg
            : 'Invalid or unauthorized Gemini API key (HTTP $status).',
      );
    }
    if (status == 429 ||
        RegExp(r'quota|rate limit|resource exhausted', caseSensitive: false)
            .hasMatch(msg)) {
      return (
        retryable: true,
        message: msg.isNotEmpty
            ? msg
            : 'Gemini rate limit reached (HTTP 429).',
      );
    }
    if (status == 500 || status == 502 || status == 503 || status == 504) {
      return (
        retryable: true,
        message: msg.isNotEmpty
            ? msg
            : 'Gemini temporarily busy (HTTP $status).',
      );
    }
    return (
      retryable: status == 404,
      message: msg.isNotEmpty ? msg : 'Gemini API error (HTTP $status).',
    );
  }

  static String extractOutputText(Map<String, dynamic> interaction) {
    final direct = interaction['output_text'];
    if (direct is String && direct.isNotEmpty) return direct;

    final parts = <String>[];
    final steps = interaction['steps'];
    if (steps is List) {
      for (var i = steps.length - 1; i >= 0; i--) {
        final step = steps[i];
        if (step is! Map) continue;
        final stepType = step['type']?.toString();
        if (stepType != null && stepType.isNotEmpty && stepType != 'model_output') {
          continue;
        }
        final content = step['content'];
        if (content is List) {
          for (final c in content) {
            if (c is Map && c['type'] == 'text' && c['text'] is String) {
              parts.insert(0, c['text'] as String);
            }
          }
        }
        if (parts.isNotEmpty) break;
      }
    }
    if (parts.isEmpty) {
      final outputs = interaction['outputs'];
      if (outputs is List) {
        for (final o in outputs) {
          if (o is Map && o['type'] == 'text' && o['text'] is String) {
            parts.add(o['text'] as String);
          }
        }
      }
    }
    return parts.join('');
  }

  static String extractJson(String raw) {
    var clean = raw
        .replaceAll(RegExp(r'^```(?:json)?\s*', multiLine: true), '')
        .replaceAll(RegExp(r'```\s*$', multiLine: true), '')
        .trim();
    if (!clean.startsWith('{') && !clean.startsWith('[')) {
      final start = clean.indexOf('{');
      final end = clean.lastIndexOf('}');
      if (start >= 0 && end > start) {
        clean = clean.substring(start, end + 1);
      }
    }
    return clean;
  }

  static Future<({String text, String modelUsed})> _callInteractionWithFallback({
    required String apiKey,
    required String endpoint,
    required List<String> models,
    required Map<String, dynamic> Function(String activeModel) buildBody,
    Duration timeout = const Duration(seconds: 90),
    http.Client? client,
  }) async {
    final cleanKey = apiKey.trim();
    if (cleanKey.isEmpty) {
      throw Exception('Missing Gemini API key. Open Sync tab to add your key.');
    }

    final httpClient = client ?? http.Client();
    final ownsClient = client == null;
    Exception? lastErr;
    try {
      for (var i = 0; i < models.length; i++) {
        final activeModel = models[i];
        final payload = buildBody(activeModel);
        try {
          final res = await httpClient
              .post(
                Uri.parse(endpoint),
                headers: {
                  'Content-Type': 'application/json',
                  'x-goog-api-key': cleanKey,
                },
                body: jsonEncode(payload),
              )
              .timeout(timeout);

          final rawBody = utf8.decode(res.bodyBytes, allowMalformed: true);
          if (res.statusCode < 200 || res.statusCode >= 300) {
            final classified = classifyApiError(res.statusCode, rawBody);
            final err = Exception(classified.message);
            lastErr = err;
            if (!classified.retryable || i == models.length - 1) {
              throw err;
            }
            continue;
          }

          final data = jsonDecode(rawBody);
          if (data is! Map<String, dynamic>) {
            throw Exception('Gemini returned unexpected response format.');
          }
          final text = extractOutputText(data);
          if (text.trim().isEmpty) {
            lastErr = Exception('Gemini returned an empty response.');
            if (i == models.length - 1) throw lastErr;
            continue;
          }
          return (text: text, modelUsed: activeModel);
        } catch (e) {
          if (e is Exception) {
            lastErr = e;
          } else {
            lastErr = Exception(e.toString());
          }
          if (i == models.length - 1) rethrow;
        }
      }
      throw lastErr ?? Exception('Gemini request failed.');
    } finally {
      if (ownsClient) httpClient.close();
    }
  }

  static Future<({String uri, String name, String mimeType})> _uploadFile(
    String apiKey,
    File file,
    String mimeType, {
    http.Client? client,
  }) async {
    final httpClient = client ?? http.Client();
    final ownsClient = client == null;
    try {
      final bytes = await file.readAsBytes();
      final initRes = await httpClient
          .post(
            Uri.parse(filesUploadUrl),
            headers: {
              'x-goog-api-key': apiKey,
              'X-Goog-Upload-Protocol': 'resumable',
              'X-Goog-Upload-Command': 'start',
              'X-Goog-Upload-Header-Content-Length': '${bytes.length}',
              'X-Goog-Upload-Header-Content-Type': mimeType,
              'Content-Type': 'application/json',
            },
            body: jsonEncode({
              'file': {'display_name': 'lyricstage_audio'},
            }),
          )
          .timeout(const Duration(seconds: 30));

      final uploadUrl = initRes.headers['x-goog-upload-url'];
      if (initRes.statusCode < 200 ||
          initRes.statusCode >= 300 ||
          uploadUrl == null ||
          uploadUrl.isEmpty) {
        throw Exception(
          'Gemini upload init failed (HTTP ${initRes.statusCode})',
        );
      }

      final upRes = await httpClient
          .post(
            Uri.parse(uploadUrl),
            headers: {
              'Content-Length': '${bytes.length}',
              'X-Goog-Upload-Offset': '0',
              'X-Goog-Upload-Command': 'upload, finalize',
            },
            body: bytes,
          )
          .timeout(const Duration(seconds: 90));

      if (upRes.statusCode < 200 || upRes.statusCode >= 300) {
        throw Exception('Gemini audio upload failed (HTTP ${upRes.statusCode})');
      }

      final j = jsonDecode(upRes.body) as Map<String, dynamic>;
      final fileObj = (j['file'] is Map) ? j['file'] as Map : j;
      var uri = fileObj['uri']?.toString() ?? '';
      final name = fileObj['name']?.toString() ?? '';
      var state = fileObj['state']?.toString() ?? '';
      final resolvedMime = fileObj['mimeType']?.toString() ?? mimeType;

      var attempts = 0;
      while (state == 'PROCESSING' && name.isNotEmpty && attempts < 12) {
        await Future<void>.delayed(const Duration(milliseconds: 1200));
        attempts++;
        final check = await httpClient
            .get(
              Uri.parse('$filesBaseUrl$name'),
              headers: {'x-goog-api-key': apiKey},
            )
            .timeout(const Duration(seconds: 15));
        if (check.statusCode >= 200 && check.statusCode < 300) {
          final cj = jsonDecode(check.body) as Map<String, dynamic>;
          state = cj['state']?.toString() ?? '';
          if (cj['uri'] != null) uri = cj['uri'].toString();
          if (state == 'ACTIVE') break;
          if (state == 'FAILED') {
            throw Exception('Gemini audio processing failed.');
          }
        }
      }

      if (uri.isEmpty) {
        throw Exception('Gemini did not return a file URI.');
      }
      return (uri: uri, name: name, mimeType: resolvedMime);
    } finally {
      if (ownsClient) httpClient.close();
    }
  }

  static Future<void> _deleteUploadedFile(
    String apiKey,
    String fileName, {
    http.Client? client,
  }) async {
    if (fileName.isEmpty) return;
    final httpClient = client ?? http.Client();
    final ownsClient = client == null;
    try {
      await httpClient
          .delete(
            Uri.parse('$filesBaseUrl$fileName'),
            headers: {'x-goog-api-key': apiKey},
          )
          .timeout(const Duration(seconds: 10));
    } catch (_) {
      // best effort cleanup
    } finally {
      if (ownsClient) httpClient.close();
    }
  }

  static Future<List<LyricCue>> syncAudioLyrics({
    required String apiKey,
    required String model,
    required File audioFile,
    required String mimeType,
    required String title,
    String rawLyrics = '',
    http.Client? client,
  }) async {
    final cleanKey = apiKey.trim();
    final audioMime = normalizeAudioMime(audioFile.path, mimeType);
    final size = await audioFile.length();

    String uploadedName = '';
    Map<String, dynamic> audioInputPart;
    try {
      final uploaded = await _uploadFile(
        cleanKey,
        audioFile,
        audioMime,
        client: client,
      );
      uploadedName = uploaded.name;
      audioInputPart = {
        'type': 'audio',
        'uri': uploaded.uri,
        'mime_type': uploaded.mimeType,
      };
    } catch (_) {
      if (size > 16 * 1024 * 1024) {
        throw Exception('Audio file exceeds 16 MB and Gemini upload failed.');
      }
      final b64 = base64Encode(await audioFile.readAsBytes());
      audioInputPart = {
        'type': 'audio',
        'data': b64,
        'mime_type': audioMime,
      };
    }

    try {
      final hasLines = rawLyrics.trim().isNotEmpty;
      final prompt = hasLines
          ? 'Listen carefully to the song "$title" and align EVERY sung lyric line below to its exact timestamp in milliseconds from the audio.\n'
              'Include "midMs" (the exact millisecond where the singer is halfway through the line) whenever the line has a speed change, held note, or breath pause.\n'
              'Lyrics:\n$rawLyrics'
          : 'Listen carefully to the song "$title" and transcribe ALL sung vocals in their original language with exact timestamps in milliseconds. '
              'Do not skip verses, and keep each line concise (one sung phrase, <= 10 seconds). '
              'Include "midMs" when a line speeds up, slows down, or pauses mid-phrase.';

      final schema = {
        'type': 'object',
        'properties': {
          'lines': {
            'type': 'array',
            'items': {
              'type': 'object',
              'properties': {
                'startMs': {'type': 'integer'},
                'midMs': {'type': 'integer'},
                'endMs': {'type': 'integer'},
                'text': {'type': 'string'},
              },
              'required': ['startMs', 'endMs', 'text'],
            },
          },
        },
        'required': ['lines'],
      };

      final models = getFallbackChain(model, multimodal: true);
      final res = await _callInteractionWithFallback(
        apiKey: cleanKey,
        endpoint: v1BetaInteractions,
        models: models,
        timeout: const Duration(seconds: 120),
        client: client,
        buildBody: (activeModel) {
          final body = <String, dynamic>{
            'model': activeModel,
            'system_instruction':
                'You are a precision karaoke lyric aligner. Return exact vocal start/end timestamps in milliseconds and never invent lyrics that are not sung.',
            'input': [
              {'type': 'text', 'text': prompt},
              audioInputPart,
            ],
            'response_format': {
              'type': 'text',
              'mime_type': 'application/json',
              'schema': schema,
            },
            'store': false,
          };
          final tl = modelThinkingLevels[activeModel];
          if (tl != null) {
            body['generation_config'] = {'thinking_level': tl};
          }
          return body;
        },
      );

      final parsed = jsonDecode(extractJson(res.text)) as Map<String, dynamic>;
      final lines = (parsed['lines'] as List?) ?? const [];
      final rawEntries =
          <({int startMs, int endMs, int? midMs, String text})>[];
      for (var i = 0; i < lines.length; i++) {
        final item = lines[i];
        if (item is! Map) continue;
        final t = (item['text'] ?? '').toString().trim();
        if (t.isEmpty) continue;
        final s = ((item['startMs'] as num?) ?? 0).round().clamp(0, 3600000);
        final eRaw = ((item['endMs'] as num?) ?? (s + 2800)).round();
        final e = eRaw > s + 300 ? eRaw : s + 2400;
        final mRaw =
            item['midMs'] is num ? (item['midMs'] as num).round() : null;
        final m =
            (mRaw != null && mRaw > s + 120 && mRaw < e - 120) ? mRaw : null;
        rawEntries.add((startMs: s, endMs: e, midMs: m, text: t));
      }
      rawEntries.sort((a, b) => a.startMs.compareTo(b.startMs));
      final cues = <LyricCue>[];
      for (var i = 0; i < rawEntries.length; i++) {
        final cur = rawEntries[i];
        final nextStart =
            i + 1 < rawEntries.length ? rawEntries[i + 1].startMs : null;
        final clampedEnd = (nextStart != null &&
                nextStart > cur.startMs + 160 &&
                cur.endMs > nextStart)
            ? nextStart
            : cur.endMs;
        List<BeatPoint>? beats;
        if (cur.midMs != null &&
            cur.midMs! > cur.startMs + 120 &&
            cur.midMs! < clampedEnd - 120) {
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
    } finally {
      if (uploadedName.isNotEmpty) {
        await _deleteUploadedFile(cleanKey, uploadedName, client: client);
      }
    }
  }

  static Future<Map<String, String>> transformTrack({
    required String apiKey,
    required String model,
    required List<LyricCue> cues,
    required String mode, // 'english' | 'phonetic' | 'translate'
    String targetLang = 'en',
    http.Client? client,
  }) async {
    if (cues.isEmpty) return {};

    // Deduplicate repeated chorus lines so long songs stay fast & consistent.
    final uniqueByText = <String, List<String>>{};
    final uniqueTexts = <String>[];
    for (final c in cues) {
      final t = c.text.trim();
      if (t.isEmpty) continue;
      final existing = uniqueByText[t];
      if (existing != null) {
        existing.add(c.id.toString());
      } else {
        uniqueByText[t] = [c.id.toString()];
        uniqueTexts.add(t);
      }
    }
    if (uniqueTexts.isEmpty) return {};

    final systemInstruction = mode == 'phonetic'
        ? 'You are a vocal coach. Write plain-English "Sounds Like" phonetic pronunciation for each lyric line so an English reader can sing the exact vocal sounds effortlessly. Never use IPA symbols.'
        : mode == 'english'
            ? 'You are a poetic lyric translator. Translate every lyric line into natural, singable, emotionally faithful English. Keep each line concise.'
            : 'You are a poetic lyric translator. Translate every lyric line into natural, expressive $targetLang. Always write in the native script of $targetLang and keep each line concise.';

    final schema = {
      'type': 'object',
      'properties': {
        'items': {
          'type': 'array',
          'items': {
            'type': 'object',
            'properties': {
              'i': {
                'type': 'integer',
                'description': 'Exact 0-based index from the input list.',
              },
              't': {
                'type': 'string',
                'description': 'Transformed output line.',
              },
            },
            'required': ['i', 't'],
          },
        },
      },
      'required': ['items'],
    };

    final models = getFallbackChain(model, multimodal: false);
    const batchSize = 28;
    final out = <String, String>{};

    for (var start = 0; start < uniqueTexts.length; start += batchSize) {
      final end = (start + batchSize < uniqueTexts.length)
          ? start + batchSize
          : uniqueTexts.length;
      final batch = uniqueTexts.sublist(start, end);
      final promptLines = [
        for (var i = 0; i < batch.length; i++)
          '$i|${batch[i].replaceAll('\n', r' \n ')}',
      ].join('\n');

      final res = await _callInteractionWithFallback(
        apiKey: apiKey,
        endpoint: v1Interactions,
        models: models,
        timeout: const Duration(seconds: 60),
        client: client,
        buildBody: (activeModel) {
          final body = <String, dynamic>{
            'model': activeModel,
            'system_instruction': systemInstruction,
            'input':
                'Transform all ${batch.length} lines (return indices 0..${batch.length - 1}):\n$promptLines',
            'response_format': {
              'type': 'text',
              'mime_type': 'application/json',
              'schema': schema,
            },
            'store': false,
          };
          final tl = modelThinkingLevels[activeModel];
          if (tl != null) {
            body['generation_config'] = {'thinking_level': tl};
          }
          return body;
        },
      );

      final parsed = jsonDecode(extractJson(res.text));
      if (parsed is Map && parsed['items'] is List) {
        for (final row in parsed['items'] as List) {
          if (row is! Map) continue;
          final idx = row['i'] is num ? (row['i'] as num).toInt() : -1;
          final val = (row['t'] ?? '')
              .toString()
              .replaceAll(RegExp(r'\s*\\n\s*'), '\n')
              .trim();
          if (idx >= 0 && idx < batch.length && val.isNotEmpty) {
            final ids = uniqueByText[batch[idx]] ?? const <String>[];
            for (final id in ids) {
              out[id] = val;
            }
          }
        }
      } else if (parsed is Map) {
        // Fallback if a model returned {"0": "...", "1": "..."}
        parsed.forEach((k, v) {
          final idx = int.tryParse(k.toString()) ?? -1;
          final val = (v ?? '').toString().trim();
          if (idx >= 0 && idx < batch.length && val.isNotEmpty) {
            final ids = uniqueByText[batch[idx]] ?? const <String>[];
            for (final id in ids) {
              out[id] = val;
            }
          }
        });
      }
    }

    return out;
  }
}
