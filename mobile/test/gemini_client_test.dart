import 'dart:convert';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/services/gemini_client.dart';

void main() {
  test('transformTrack uses Interactions API with x-goog-api-key and deduplicates lines',
      () async {
    final seenUrls = <String>[];
    final seenKeys = <String?>[];
    final seenModels = <String>[];

    final mock = MockClient((req) async {
      seenUrls.add(req.url.toString());
      seenKeys.add(req.headers['x-goog-api-key']);
      final body = jsonDecode(req.body) as Map<String, dynamic>;
      seenModels.add(body['model'].toString());
      return http.Response(
        jsonEncode({
          'output_text': jsonEncode({
            'items': [
              {'i': 0, 't': 'مرحبا بالعالم'},
              {'i': 1, 't': 'أضواء الليل'},
            ],
          }),
        }),
        200,
        headers: {'content-type': 'application/json; charset=utf-8'},
      );
    });

    final cues = [
      const LyricCue(id: 0, text: 'Hello world', startMs: 0, endMs: 2000),
      const LyricCue(id: 1, text: 'Night lights', startMs: 2000, endMs: 4000),
      // Duplicate chorus line should map to cue id 2 as well
      const LyricCue(id: 2, text: 'Hello world', startMs: 4000, endMs: 6000),
    ];

    final out = await GeminiClient.transformTrack(
      apiKey: 'AQ.test_key_123',
      model: 'gemini-3.5-flash-lite',
      cues: cues,
      mode: 'translate',
      targetLang: 'Arabic',
      client: mock,
    );

    expect(seenUrls, [GeminiClient.v1Interactions]);
    expect(seenKeys, ['AQ.test_key_123']);
    expect(seenModels, ['gemini-3.5-flash-lite']);
    expect(out['0'], 'مرحبا بالعالم');
    expect(out['1'], 'أضواء الليل');
    expect(out['2'], 'مرحبا بالعالم');
  });

  test('transformTrack automatically falls back to backup model on HTTP 429',
      () async {
    final seenModels = <String>[];

    final mock = MockClient((req) async {
      final body = jsonDecode(req.body) as Map<String, dynamic>;
      final m = body['model'].toString();
      seenModels.add(m);
      if (seenModels.length == 1) {
        return http.Response(
          jsonEncode({
            'error': {'message': 'Rate limit exceeded'}
          }),
          429,
        );
      }
      return http.Response(
        jsonEncode({
          'steps': [
            {
              'type': 'model_output',
              'content': [
                {
                  'type': 'text',
                  'text': jsonEncode({
                    'items': [
                      {'i': 0, 't': 'Translated line'},
                    ],
                  }),
                },
              ],
            },
          ],
        }),
        200,
      );
    });

    final out = await GeminiClient.transformTrack(
      apiKey: 'AQ.test_key_123',
      model: 'gemini-3.5-flash-lite',
      cues: const [
        LyricCue(id: 0, text: 'Original line', startMs: 0, endMs: 2000),
      ],
      mode: 'english',
      client: mock,
    );

    expect(seenModels, ['gemini-3.5-flash-lite', 'gemini-4-hydrogen']);
    expect(out['0'], 'Translated line');
  });

  test('syncAudioLyrics uses v1beta/interactions and parses lines + midMs beats',
      () async {
    final tmp = await Directory.systemTemp.createTemp('ls_gem_sync_');
    addTearDown(() => tmp.delete(recursive: true));
    final audio = File('${tmp.path}/song.mp3');
    await audio.writeAsBytes(List<int>.filled(64, 1));

    String? interactionEndpoint;
    String? apiKeyHeader;
    final mock = MockClient((req) async {
      // Simulate Files API failing so inline audio fallback runs cleanly.
      if (req.url.toString().contains('/upload/v1beta/files')) {
        return http.Response('upload unavailable', 503);
      }
      interactionEndpoint = req.url.toString();
      apiKeyHeader = req.headers['x-goog-api-key'];
      return http.Response(
        jsonEncode({
          'outputs': [
            {
              'type': 'text',
              'text': jsonEncode({
                'lines': [
                  {
                    'startMs': 1000,
                    'midMs': 2400,
                    'endMs': 4000,
                    'text': 'First sung line',
                  },
                  {
                    'startMs': 4200,
                    'endMs': 7000,
                    'text': 'Second sung line',
                  },
                ],
              }),
            },
          ],
        }),
        200,
      );
    });

    final cues = await GeminiClient.syncAudioLyrics(
      apiKey: 'AQ.test_key_123',
      model: 'gemini-3.5-flash-lite',
      audioFile: audio,
      mimeType: 'audio/mpeg',
      title: 'Test Song',
      client: mock,
    );

    expect(interactionEndpoint, GeminiClient.v1BetaInteractions);
    expect(apiKeyHeader, 'AQ.test_key_123');
    expect(cues.length, 2);
    expect(cues[0].text, 'First sung line');
    expect(cues[0].beats?.length, 3);
    expect(cues[0].beats?[1].timeMs, 2400);
    expect(cues[1].text, 'Second sung line');
  });
}
