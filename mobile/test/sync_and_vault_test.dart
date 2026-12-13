import 'dart:convert';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/services/crypto_vault.dart';
import 'package:lyricstage_mobile/services/library_repo.dart';
import 'package:lyricstage_mobile/services/media_importer.dart';
import 'package:lyricstage_mobile/services/sync_manager.dart';
import 'package:lyricstage_mobile/services/updater_service.dart';

void main() {
  test('CryptoVault AES-256-GCM round-trip and wrong passphrase rejection',
      () async {
    final env = await CryptoVault.encryptEnvelope(
      {'apiKey': 'sample-key-xyz', 'model': 'gemini-3.5-flash-lite'},
      'pass-2026',
    );
    expect(env['format'], 'ls-vault-v1');
    final dec = await CryptoVault.decryptEnvelope(env, 'pass-2026');
    expect(dec['apiKey'], 'sample-key-xyz');
    expect(
      () => CryptoVault.decryptEnvelope(env, 'bad-pass'),
      throwsException,
    );
  });

  test('LibraryRepository merges bidirectionally & preserves treated cues',
      () async {
    final tmp = await Directory.systemTemp.createTemp('ls_mob_test_');
    try {
      final repo = LibraryRepository();
      await repo.init(customRootDir: tmp);
      final now = DateTime.now().millisecondsSinceEpoch;
      await repo.upsertSong(
        SongRecord(
          id: 'suno_a',
          source: 'suno',
          externalId: '22222222-2222-2222-2222-222222222222',
          title: 'Pink Static',
          timingSource: 'ai-word',
          cues: const [
            LyricCue(id: 0, text: 'Hello glow', startMs: 1000, endMs: 3000),
          ],
          playCount: 1,
          createdAt: now,
          updatedAt: now,
        ),
        triggerSync: false,
      );
      await repo.upsertSong(
        SongRecord(
          id: 'yt_del',
          source: 'youtube',
          externalId: 'bbbbbbbbbbb',
          youtubeId: 'bbbbbbbbbbb',
          title: 'Remove Me',
          createdAt: now,
          updatedAt: now,
        ),
        triggerSync: false,
      );

      final res = await repo.mergeRemoteSnapshot({
        'songs': [
          {
            'id': 'suno_dup_pc',
            'source': 'suno',
            'externalId': '22222222-2222-2222-2222-222222222222',
            'title': 'Pink Static',
            'favorite': true,
            'playCount': 4,
            'timingSource': 'bpm',
            'cues': [
              {'id': 0, 'text': 'Raw bpm', 'startMs': 0, 'endMs': 2000},
            ],
            'updatedAt': now + 50000,
          },
          {
            'id': 'yt_daarui',
            'source': 'youtube',
            'externalId': '6COk1VYyIlY',
            'youtubeId': '6COk1VYyIlY',
            'title': 'Daarui - Thorfinn',
            'timingSource': 'yt-cc',
            'cues': [
              {
                'id': 0,
                'text': 'Larguei minha Alma',
                'startMs': 86100,
                'endMs': 90800,
              },
            ],
            'updatedAt': now + 50000,
          },
        ],
        'deletedSongs': {'yt_del': now + 50000},
      });

      expect(res.added, 1);
      expect(res.deleted, 1);
      expect(repo.songs.length, 2);
      final pink = repo.getById('suno_a')!;
      expect(pink.favorite, true);
      expect(pink.playCount, 4);
      expect(pink.timingSource, 'ai-word');
      expect(pink.cues.first.text, 'Hello glow');
    } finally {
      await tmp.delete(recursive: true);
    }
  });

  test('YouTube ID extractor handles watch, youtu.be, and shorts', () {
    expect(
      extractYouTubeId('https://www.youtube.com/watch?v=6COk1VYyIlY'),
      '6COk1VYyIlY',
    );
    expect(extractYouTubeId('https://youtu.be/6COk1VYyIlY'), '6COk1VYyIlY');
    expect(
      extractYouTubeId('https://www.youtube.com/shorts/6COk1VYyIlY'),
      '6COk1VYyIlY',
    );
  });

  test('isTrackCached tolerates skipped symbol lines & mimeTypeForExt maps cleanly', () {
    const cues = [
      LyricCue(id: 0, text: '♪', startMs: 0, endMs: 1000),
      LyricCue(id: 1, text: 'Line one', startMs: 1000, endMs: 2000),
      LyricCue(id: 2, text: 'Line two', startMs: 2000, endMs: 3000),
      LyricCue(id: 3, text: 'Line three', startMs: 3000, endMs: 4000),
      LyricCue(id: 4, text: '...', startMs: 4000, endMs: 5000),
    ];
    final map = {'1': 'A', '2': 'B', '3': 'C'};
    expect(LibraryRepository.isTrackCached(cues, map), true);
    expect(LibraryRepository.isTrackCached(cues, {'1': 'Only one'}), false);
    final norm = LibraryRepository.normalizeTrackMapForCache(cues, map);
    expect(norm['0'], '♪');
    expect(norm['4'], '...');
    expect(LibraryRepository.mimeTypeForExt('.m4a'), 'audio/mp4');
    expect(LibraryRepository.mimeTypeForExt('.webm'), 'audio/webm');
    expect(LibraryRepository.mimeTypeForExt('.mp3'), 'audio/mpeg');
  });

  test('SyncManager parses multi-IP pair links & unpadded ls-setup-v1 codes', () async {
    final parsed = SyncManager.parsePairLink(
      'lyricstage://pair?url=http%3A%2F%2F10.0.0.40%3A4785&urls=http%3A%2F%2F10.0.0.40%3A4785%2Chttp%3A%2F%2F192.168.1.50%3A4785&code=847291',
    );
    expect(parsed, isNotNull);
    expect(parsed!.code, '847291');
    expect(parsed.url, 'http://10.0.0.40:4785');
    expect(parsed.urls.length, 2);
    expect(parsed.urls[1], 'http://192.168.1.50:4785');

    // Simulate Node unpadded base64url (Buffer.toString('base64url'))
    final env = await CryptoVault.encryptEnvelope(
      {
        'apiKey': 'test-gemini-key',
        'cloudSync': {'enabled': true, 'repo': 'example-user/lyricstage-sync', 'token': 'tok_123'},
      },
      '778899',
    );
    final unpadded = base64Url.encode(utf8.encode(jsonEncode(env))).replaceAll('=', '');
    final decoded = await SyncManager.decodeEncryptedSetupCode(
      'ls-setup-v1:$unpadded',
      '778899',
    );
    expect(decoded['apiKey'], 'test-gemini-key');
    expect((decoded['cloudSync'] as Map)['repo'], 'example-user/lyricstage-sync');
    expect(
      () => SyncManager.decodeEncryptedSetupCode('ls-setup-v1:$unpadded', '000000'),
      throwsException,
    );
  });

  test('UpdaterService semver & Music filenames + CryptoVault zero-knowledge account vault', () async {
    expect(UpdaterService.compareSemver('v2.3.1', '2.3.0'), greaterThan(0));
    expect(UpdaterService.compareSemver('v2.3.0', '2.3.0'), 0);
    expect(UpdaterService.compareSemver('v2.2.9', '2.3.0'), lessThan(0));

    final authSecret = await CryptoVault.deriveAuthSecret('Alice@Example.com', 'MySecret123!');
    final authSecretLower = await CryptoVault.deriveAuthSecret('alice@example.com', 'MySecret123!');
    expect(authSecret, authSecretLower);

    final saltB64 = CryptoVault.generateVaultSaltB64();
    final keyB64 = await CryptoVault.deriveVaultKeyB64('MySecret123!', saltB64);
    expect(keyB64, isNot(authSecret));

    final env = await CryptoVault.encryptAccountVault(
      {
        'apiKey': 'test-gemini-key',
        'driveBackupUrl': 'https://script.google.com/macros/s/demo/exec',
        'cloudSyncRepo': 'demo-user/lyricstage-sync',
      },
      keyB64,
      'alice@example.com',
    );
    expect(env['format'], 'lsu-vault-v1');
    final dec = await CryptoVault.decryptAccountVault(env, keyB64, 'Alice@Example.com');
    expect(dec['apiKey'], 'test-gemini-key');
    expect(dec['driveBackupUrl'], 'https://script.google.com/macros/s/demo/exec');
    expect(
      () => CryptoVault.decryptAccountVault(env, keyB64, 'other@example.com'),
      throwsException,
    );

    // Cross-platform compatibility vector generated by PC Node server/lib/account-crypto.js
    const nodeEmail = 'crossplatform@example.com';
    const nodePw = 'CrossPass!2026';
    const nodeSaltB64 = 'MDEyMzQ1Njc4OWFiY2RlZg==';
    final dartAuth = await CryptoVault.deriveAuthSecret(nodeEmail, nodePw);
    expect(dartAuth, 'teDXOFjidXc+ViNsfbkI0+L0a/csyZiBU4kOZ5B8t5o=');
    final dartKey = await CryptoVault.deriveVaultKeyB64(nodePw, nodeSaltB64);
    final nodeDecrypted = await CryptoVault.decryptAccountVault(
      const {
        'app': 'LyricStage',
        'format': 'lsu-vault-v1',
        'kdf': 'pbkdf2-sha256',
        'iterations': 210000,
        'cipher': 'aes-256-gcm',
        'ivB64': '15W2HGHBnJnTiefj',
        'tagB64': 'KV7mrmuJnK5rRP6t142aYA==',
        'dataB64':
            'lq0JMqJ/Xkyd5boSFFn75S/zI+EzMgj2fBS30M5cWD7fPtE8vqOvQXRxbkFelqaIzR7a0PIuuVRKvS1bpZhaqjYGd5EyYWq1IxfR5zt7comfUy0XJi8ugF6DFQ==',
      },
      dartKey,
      nodeEmail,
    );
    expect(nodeDecrypted['apiKey'], 'AIzaCrossTest');
    expect(nodeDecrypted['driveBackupUrl'], 'https://script.google.com/macros/s/cross/exec');

    final ytSong = SongRecord(
      id: 'yt_1',
      source: 'youtube',
      youtubeId: '6COk1VYyIlY',
      title: 'Thorfinn: Test?',
      createdAt: 1,
      updatedAt: 1,
    );
    expect(
      MediaImporter.safeMusicFilenameForSong(ytSong, '.mp3'),
      'Thorfinn Test [6COk1VYyIlY].mp3',
    );
  });
}
