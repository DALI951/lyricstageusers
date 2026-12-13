import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  exportSongAss,
  exportSongEnhancedLrc,
  exportSongVtt,
  parseLrcContent,
  parseSrtOrVttContent,
  parseSubtitleAuto,
} from '../server/lib/subtitle-io.js';
import { parseCaptionPayload } from '../server/lib/youtube-extractor.js';

describe('LyricStage v2.0 subtitle-io', () => {
  it('parses standard and enhanced word-level LRC with metadata & repeated tags', () => {
    const sample = `[ti:Midnight Glow]
[ar:Demo Artist]
[offset:0]
[00:05.00]<00:05.00>Hello <00:05.40>midnight <00:05.90>sky
[00:10.00][00:25.00]Echoing chorus line
`;
    const parsed = parseLrcContent(sample);
    assert.equal(parsed.meta.title, 'Midnight Glow');
    assert.equal(parsed.meta.artist, 'Demo Artist');
    assert.equal(parsed.cues.length, 3);
    assert.equal(parsed.hasWordTiming, true);
    assert.equal(parsed.cues[0].words.length, 3);
    assert.equal(parsed.cues[0].words[1].text, 'midnight');
    assert.equal(parsed.cues[0].words[1].startMs, 5400);
    assert.equal(parsed.cues[2].startMs, 25000);
  });

  it('parses SRT and WebVTT automatically and strips markup tags', () => {
    const srt = `1
00:00:01,250 --> 00:00:04,500
<i>First line</i>
Second line

2
00:00:05,000 --> 00:00:08,100
Final glow
`;
    const parsed = parseSubtitleAuto(srt, 'track.srt');
    assert.equal(parsed.cues.length, 2);
    assert.equal(parsed.cues[0].startMs, 1250);
    assert.equal(parsed.cues[0].text, 'First line\nSecond line');

    const vtt = `WEBVTT

00:02.000 --> 00:05.000
Hello VTT
`;
    const vp = parseSrtOrVttContent(vtt);
    assert.equal(vp.cues.length, 1);
    assert.equal(vp.cues[0].startMs, 2000);
  });

  it('exports Enhanced LRC, WebVTT, and SubStation Alpha ASS with \\kf karaoke wipes', () => {
    const song = {
      title: 'Neon Drift',
      artist: 'Luna',
      syncOffsetMs: 0,
      mood: { palette: { lit: '#ffb3db', bgDeep: '#120814' } },
      cues: [
        {
          id: 0,
          text: 'Run through stars',
          startMs: 1000,
          endMs: 3200,
          vocalStartMs: 1000,
          vocalEndMs: 3200,
          words: [
            { text: 'Run', startMs: 1000, endMs: 1500 },
            { text: 'through', startMs: 1500, endMs: 2200 },
            { text: 'stars', startMs: 2200, endMs: 3200 },
          ],
        },
      ],
      tracks: {
        english: { 0: 'Fly across the night' },
      },
    };

    const elrc = exportSongEnhancedLrc(song, 'original');
    assert.match(elrc, /<00:01\.00>Run <00:01\.50>through <00:02\.20>stars/);

    const vtt = exportSongVtt(song, 'original', 'english');
    assert.match(vtt, /^WEBVTT/);
    assert.match(vtt, /Fly across the night/);

    const ass = exportSongAss(song, 'original', 'english');
    assert.match(ass, /\[V4\+ Styles\]/);
    assert.match(ass, /\\kf50\}Run/);
    assert.match(ass, /Dialogue: 0,0:00:01\.00,0:00:03\.20,Secondary/);
  });
});

describe('LyricStage v2.0 playlists, search & backup (isolated temp dir)', () => {
  it('supports playlist CRUD, full-library lyric search, and backup/restore', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-v2-test-'));
    process.env.LYRICSTAGE_DATA_DIR = tmpDir;
    const store = await import(`../server/lib/library-store.js?t=${Date.now()}`);
    try {
      const s = store.upsertSong({
        id: 'song_test_1',
        source: 'paste',
        title: 'Starlight Test',
        artist: 'Demo Artist',
        cues: [{ id: 0, text: 'Dancing under neon rain', startMs: 4200, endMs: 7000 }],
        tracks: { phonetic: { 0: 'dan-sing un-der nee-on rayn' } },
      });
      assert.equal(s.id, 'song_test_1');

      const pl = store.createPlaylist('Late Night');
      const toggled = store.toggleSongInPlaylist(pl.id, s.id);
      assert.equal(toggled.added, true);
      assert.equal(store.listPlaylists()[0].songIds.length, 1);

      const hits = store.searchLibraryLyrics('neon rain');
      assert.equal(hits.lyrics.length, 1);
      assert.equal(hits.lyrics[0].startMs, 4200);

      const backup = store.exportLibraryBackup();
      assert.equal(backup.songCount, 1);
      assert.equal(backup.playlistCount, 1);

      store.deleteSong(s.id);
      assert.equal(store.listSongs().length, 0);

      const restored = store.importLibraryBackup(backup);
      assert.equal(restored.added, 1);
      assert.equal(store.listSongs().length, 1);
    } finally {
      delete process.env.LYRICSTAGE_DATA_DIR;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('LyricStage v2.0.1 YouTube caption parser', () => {
  it('parses YouTube json3 timedtext payloads without dropping mid-song cues', () => {
    const json3 = JSON.stringify({
      events: [
        { tStartMs: 78500, dDurationMs: 7600, segs: [{ utf8: 'Eu juro, que eu vou matar você' }] },
        { tStartMs: 86100, dDurationMs: 4700, segs: [{ utf8: 'Larguei ' }, { utf8: 'minha Alma' }] },
        { tStartMs: 91200, dDurationMs: 8500, segs: [{ utf8: 'Tudo pra um dia te matar' }] },
      ],
    });
    const parsed = parseCaptionPayload(json3, 'json3', false);
    assert.ok(Array.isArray(parsed.cues));
    assert.equal(parsed.cues.length, 3);
    assert.equal(parsed.cues[1].startMs, 86100);
    assert.match(parsed.cues[1].text, /Larguei minha Alma/);
  });

  it('parses YouTube XML srv3 (<timedtext format="3">) and VTT fallback payloads', () => {
    const srv3 = `<?xml version="1.0" encoding="utf-8" ?>
<timedtext format="3">
<body>
  <p t="86100" d="4700"><s>Larguei </s><s t="1200">minha Alma</s></p>
  <p t="91200" d="8500">Tudo pra um dia te matar</p>
</body>
</timedtext>`;
    const parsedXml = parseCaptionPayload(srv3, 'srv3', false);
    assert.ok(parsedXml.cues.length >= 2);
    assert.equal(parsedXml.cues[0].startMs, 86100);
    assert.match(parsedXml.cues[0].text, /Larguei/);

    const vtt = `WEBVTT

00:01:26.100 --> 00:01:30.800
Larguei minha Alma
`;
    const parsedVtt = parseCaptionPayload(vtt, 'vtt', false);
    assert.equal(parsedVtt.cues.length, 1);
    assert.equal(parsedVtt.cues[0].startMs, 86100);
    assert.equal(parsedVtt.cues[0].text, 'Larguei minha Alma');
  });
});

describe('LyricStage v2.1.0 dual sync, tombstones & encrypted vault', () => {
  it('merges songs bidirectionally, preserves treated cues & local audio, deduplicates externalId, and honors tombstones', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-sync-test-'));
    process.env.LYRICSTAGE_DATA_DIR = tmpDir;
    const t = Date.now() + 1;
    const store = await import(`../server/lib/library-store.js?t=${t}`);
    const syncSvc = await import(`../server/lib/sync-service.js?t=${t}`);
    try {
      // Seed treated local song with real audio file on disk
      const dir = store.ensureSongMediaDir('suno_local1');
      fs.writeFileSync(path.join(dir, 'audio.mp3'), Buffer.from('ID3testmp3payload'));
      store.upsertSong({
        id: 'suno_local1',
        source: 'suno',
        externalId: '11111111-1111-1111-1111-111111111111',
        title: 'Pink Static',
        audioFile: 'audio.mp3',
        audioUrl: '/api/media/suno_local1/audio.mp3',
        timingSource: 'ai-word',
        cues: [{ id: 0, text: 'Glow of a screen', startMs: 1000, endMs: 3000 }],
        tracks: { english: { 0: 'Glow of a screen' } },
        playCount: 2,
      });

      store.upsertSong({
        id: 'yt_old_del',
        source: 'youtube',
        externalId: 'aaaaaaaaaaa',
        youtubeId: 'aaaaaaaaaaa',
        title: 'Deleted On Phone',
        cues: [],
      });

      const future = Date.now() + 60000;
      const merged = store.mergeSyncState({
        songs: [
          // Same Suno externalId with different ID, newer updatedAt (favorited on phone) but untreated bpm cues
          {
            id: 'suno_phone_dup',
            source: 'suno',
            externalId: '11111111-1111-1111-1111-111111111111',
            title: 'Pink Static',
            favorite: true,
            playCount: 5,
            timingSource: 'bpm',
            cues: [{ id: 0, text: 'Untreated bpm line', startMs: 0, endMs: 2000 }],
            tracks: { phonetic: { 0: 'gloh ov ah skreen' } },
            updatedAt: future,
          },
          // Brand new song added on phone
          {
            id: 'yt_phone_new',
            source: 'youtube',
            externalId: '6COk1VYyIlY',
            youtubeId: '6COk1VYyIlY',
            title: 'Daarui - Thorfinn',
            timingSource: 'yt-cc',
            cues: [{ id: 0, text: 'Larguei minha Alma', startMs: 86100, endMs: 90800 }],
            updatedAt: future,
          },
        ],
        deletedSongs: { yt_old_del: future },
      });

      assert.equal(merged.added, 1);
      assert.equal(merged.deleted, 1);
      assert.equal(merged.totalSongs, 2);

      const pink = store.getSong('suno_local1');
      assert.ok(pink);
      assert.equal(pink.favorite, true);
      assert.equal(pink.playCount, 5);
      assert.equal(pink.timingSource, 'ai-word'); // preserved treated cues!
      assert.equal(pink.audioFile, 'audio.mp3'); // preserved local MP3!
      assert.equal(pink.tracks.phonetic[0], 'gloh ov ah skreen'); // merged track!
      assert.equal(pink.tracks.english[0], 'Glow of a screen');

      // Portable snapshot must NOT expose local disk audioFile or audioUrl
      const snap = syncSvc.buildCloudSnapshot();
      const snapPink = snap.songs.find((s) => s.id === 'suno_local1');
      assert.equal(snapPink.audioFile, undefined);
      assert.equal(snapPink.audioUrl, undefined);
      assert.match(snapPink.remoteAudioUrl, /cdn1\.suno\.ai\/11111111/);

      // AES-256-GCM vault round-trip & wrong-passphrase rejection
      const env = syncSvc.encryptSecretEnvelope({ apiKey: 'test-key-1234', model: 'gemini-3.5-flash-lite' }, 'my-pass-99');
      assert.equal(env.format, 'ls-vault-v1');
      assert.equal(JSON.stringify(env).includes('test-key-1234'), false);
      const dec = syncSvc.decryptSecretEnvelope(env, 'my-pass-99');
      assert.equal(dec.apiKey, 'test-key-1234');
      assert.throws(() => syncSvc.decryptSecretEnvelope(env, 'wrong-pass'), /Wrong passphrase/);

      // One-time 6-digit pairing session + device token auth
      const pair = syncSvc.createPairingSession('http://192.168.1.50:4785');
      assert.match(pair.code, /^\d{6}$/);
      const redeemed = syncSvc.redeemPairingCode(pair.code, { deviceName: 'Pixel Test' });
      assert.ok(redeemed.syncToken.startsWith('lsync_'));
      assert.ok(syncSvc.verifyDeviceToken(redeemed.syncToken));
      assert.throws(() => syncSvc.redeemPairingCode(pair.code), /expired/i); // one-time use!

      // Hard-refuse syncing to a PUBLIC GitHub repo
      await assert.rejects(
        () =>
          syncSvc.ensurePrivateGitHubRepo('fake-tok', 'user/public-repo', {
            fetchImpl: async () => new Response(JSON.stringify({ full_name: 'user/public-repo', private: false }), { status: 200 }),
          }),
        /PUBLIC repository/i
      );

      // Multi-IP pairing link carries primary url + comma-separated candidate urls
      const multiPair = syncSvc.createPairingSession({
        lanUrl: 'http://10.0.0.40:4785',
        lanUrls: ['http://10.0.0.40:4785', 'http://192.168.1.50:4785'],
      });
      assert.equal(multiPair.lanUrl, 'http://10.0.0.40:4785');
      assert.equal(multiPair.lanUrls.length, 2);
      const parsedPair = new URL(multiPair.deepLink);
      assert.equal(parsedPair.searchParams.get('url'), 'http://10.0.0.40:4785');
      assert.equal(parsedPair.searchParams.get('urls'), 'http://10.0.0.40:4785,http://192.168.1.50:4785');
      assert.equal(parsedPair.searchParams.get('code'), multiPair.code);

      // Permanent translation caching tolerates skipped symbol-only lines ("♪", "...")
      const sampleCues = [
        { id: 0, text: '♪' },
        { id: 1, text: 'Eu juro que vou vencer' },
        { id: 2, text: 'Larguei minha alma' },
        { id: 3, text: 'Tudo pela vitória' },
        { id: 4, text: '...' },
      ];
      const partialValid = { 1: 'I swear I will win', 2: 'I left my soul behind', 3: 'All for victory' };
      assert.equal(store.isTrackCached(sampleCues, partialValid), true);
      assert.equal(store.isTrackCached(sampleCues, { 1: 'Only one line' }), false);
      const normalized = store.normalizeTrackMapForCache(sampleCues, partialValid);
      assert.equal(normalized['0'], '♪');
      assert.equal(normalized['4'], '...');
      assert.equal(normalized['1'], 'I swear I will win');

      // Per-line track map merge keeps translated cues from both PC & phone
      store.upsertSong({
        id: 'yt_merge_tracks',
        source: 'youtube',
        externalId: 'merge123456',
        youtubeId: 'merge123456',
        title: 'Merge Tracks',
        cues: sampleCues,
        tracks: { english: { 1: 'PC line 1', 2: 'PC line 2' } },
      });
      store.mergeSyncState({
        songs: [
          {
            id: 'yt_merge_tracks',
            source: 'youtube',
            externalId: 'merge123456',
            youtubeId: 'merge123456',
            title: 'Merge Tracks',
            cues: sampleCues,
            tracks: { english: { 2: 'Phone line 2', 3: 'Phone line 3' } },
            updatedAt: Date.now() + 90000,
          },
        ],
      });
      const mt = store.getSong('yt_merge_tracks');
      assert.equal(mt.tracks.english['1'], 'PC line 1');
      assert.equal(mt.tracks.english['2'], 'Phone line 2');
      assert.equal(mt.tracks.english['3'], 'Phone line 3');

      // Encrypted firewall-proof setup code round-trip (ls-setup-v1:...)
      // Import shared config singleton matching sync-service.js's static './config.js' import
      const cfgMod = await import('../server/lib/config.js');
      cfgMod.writeSettings({
        apiKey: 'fake-gemini-key-000000000000',
        cloudSyncEnabled: true,
        cloudSyncRepo: 'example-user/lyricstage-sync',
        cloudSyncToken: 'fake-cloud-token-000000',
      });
      const sc = syncSvc.createEncryptedSetupCode({
        pin: '654321',
        lanUrls: ['http://10.0.0.40:4785'],
      });
      assert.ok(sc.setupCode.startsWith('ls-setup-v1:'));
      assert.equal(sc.setupCode.includes('fake-gemini-key'), false);
      assert.equal(sc.setupCode.includes('fake-cloud-token'), false);
      const decSc = syncSvc.decodeEncryptedSetupCode(sc.setupCode, '654321');
      assert.equal(decSc.apiKey, 'fake-gemini-key-000000000000');
      assert.equal(decSc.cloudSync.repo, 'example-user/lyricstage-sync');
      assert.throws(() => syncSvc.decodeEncryptedSetupCode(sc.setupCode, '000000'), /Wrong passphrase/);

      // LAN interface ranking prefers active Wi-Fi over Ethernet and ignores virtual/APIPA
      const srvMod = await import(`../server/index.js?t=${t}`);
      const ranked = srvMod.rankLanInterfaces(
        {
          'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.24.0.1' }],
          Ethernet: [{ family: 'IPv4', internal: false, address: '192.168.1.50' }],
          'Wi-Fi': [{ family: 'IPv4', internal: false, address: '10.0.0.40' }],
          APIPA: [{ family: 'IPv4', internal: false, address: '169.254.12.34' }],
          Loopback: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
        },
        4785
      );
      assert.equal(ranked.length, 2);
      assert.equal(ranked[0].name, 'Wi-Fi');
      assert.equal(ranked[0].url, 'http://10.0.0.40:4785');
      assert.equal(ranked[1].name, 'Ethernet');

      // Windows release updater picks best Windows asset (Setup exe > Portable exe > portable zip), never extension/apk.
      const picked = srvMod.pickWindowsReleaseAsset([
        { name: 'lyricstage-android-v2.3.0.apk', browser_download_url: 'https://x/a.apk' },
        { name: 'lyricstage-extension.zip', browser_download_url: 'https://x/ext.zip' },
        { name: 'lyricstage-windows-portable.zip', browser_download_url: 'https://x/win.zip' },
        { name: 'lyricstage-windows-v2.3.0.zip', browser_download_url: 'https://x/winv.zip' },
      ]);
      assert.equal(picked?.asset?.name, 'lyricstage-windows-portable.zip');
      assert.equal(picked?.kind, 'zip');

      // Prefers Setup installer when present (in-place upgrade, keeps user data)
      const pickedSetup = srvMod.pickWindowsReleaseAsset([
        { name: 'LyricStage-Portable-2.5.0.exe', browser_download_url: 'https://x/portable.exe' },
        { name: 'LyricStage-Setup-2.5.0.exe', browser_download_url: 'https://x/setup.exe' },
        { name: 'lyricstage-extension.zip', browser_download_url: 'https://x/ext.zip' },
      ]);
      assert.equal(pickedSetup?.asset?.name, 'LyricStage-Setup-2.5.0.exe');
      assert.equal(pickedSetup?.kind, 'setup-exe');

      // The asset must match HOW this copy runs, or the update installs a
      // different app next to it (source layout -> Setup exe = empty library).
      const allWin = [
        { name: 'LyricStage-Portable-2.5.0.exe', browser_download_url: 'https://x/portable.exe' },
        { name: 'LyricStage-Setup-2.5.0.exe', browser_download_url: 'https://x/setup.exe' },
        { name: 'lyricstage-windows-portable.zip', browser_download_url: 'https://x/win.zip' },
      ];
      assert.equal(srvMod.pickWindowsReleaseAsset(allWin, 'installed').kind, 'setup-exe');
      assert.equal(srvMod.pickWindowsReleaseAsset(allWin, 'portable').kind, 'portable-exe');
      assert.equal(srvMod.pickWindowsReleaseAsset(allWin, 'source').kind, 'zip');
      assert.equal(srvMod.pickWindowsReleaseAsset(allWin.slice(0, 2), 'source').kind, 'none');
      assert.equal(srvMod.detectWindowsRuntime({ PORTABLE_EXECUTABLE_FILE: 'C:\\x.exe' }, { electron: '30' }), 'portable');
      assert.equal(srvMod.detectWindowsRuntime({}, { electron: '30' }), 'installed');
      assert.equal(srvMod.detectWindowsRuntime({}, { node: '22' }), 'source');

      // Music folder mirror + MP3 upgrade cleanup + auto-matching
      const musicMod = await import('../server/lib/music-folder.js');
      const mDir = path.join(tmpDir, 'MusicLS');
      const m4aSrc = path.join(tmpDir, 'src.m4a');
      const mp3Src = path.join(tmpDir, 'src.mp3');
      fs.writeFileSync(m4aSrc, Buffer.concat([Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]), Buffer.alloc(4096)]));
      fs.writeFileSync(mp3Src, Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(4096)]));
      const fakeSong = { id: 'yt_abc', source: 'youtube', youtubeId: '6COk1VYyIlY', title: 'Thorfinn: Não Tenho Inimigos?' };
      const r1 = musicMod.mirrorAudioToMusicFolder(fakeSong, m4aSrc, mDir);
      assert.ok(r1.fileName.endsWith('[6COk1VYyIlY].m4a'));
      const r2 = musicMod.mirrorAudioToMusicFolder(fakeSong, mp3Src, mDir);
      assert.ok(r2.fileName.endsWith('[6COk1VYyIlY].mp3'));
      // Stale .m4a removed automatically when upgraded to .mp3
      assert.equal(fs.existsSync(r1.filePath), false);
      assert.equal(fs.existsSync(r2.filePath), true);
      const matched = musicMod.findMatchingAudioInMusicFolder(fakeSong, mDir);
      assert.equal(matched?.ext, '.mp3');

      // Setup code v2 carries Drive Backup & GitHub Sync credentials safely encrypted
      cfgMod.writeSettings({
        driveBackupEnabled: true,
        driveBackupUrl: 'https://script.google.com/macros/s/test/exec',
        driveBackupToken: 'drv_secret_token_test_123456',
      });
      const sc2 = syncSvc.createEncryptedSetupCode({ pin: '112233' });
      assert.equal(sc2.includesDriveBackup, true);
      assert.equal(sc2.setupCode.includes('drv_secret_token'), false);
      const dec2 = syncSvc.decodeEncryptedSetupCode(sc2.setupCode, '112233');
      assert.equal(dec2.driveBackup.token, 'drv_secret_token_test_123456');

      // Local Google Drive folder sync & restore
      const cms = await import('../server/lib/cloud-media-sync.js');
      const drvDir = path.join(tmpDir, 'GDriveBackup');
      cfgMod.writeSettings({
        driveBackupEnabled: true,
        driveBackupDir: drvDir,
        driveBackupUrl: '',
        driveBackupToken: '',
        musicFolderDir: mDir,
      });
      const bkRes = await cms.syncWithDriveBackup({ mirrorToMusic: false });
      assert.equal(bkRes.ok, true);
      assert.equal(fs.existsSync(path.join(drvDir, 'lyricstage-sync.json')), true);

      // Default display language & optional auto-translate settings persist cleanly
      assert.equal(cfgMod.DEFAULT_SETTINGS.defaultLyricTrack, 'original');
      assert.equal(cfgMod.DEFAULT_SETTINGS.autoTranslateOnImport, false);
      assert.equal(cfgMod.DEFAULT_SETTINGS.autoTranslateLang, 'en');
      const savedLang = cfgMod.writeSettings({
        defaultLyricTrack: 'lang:fr',
        autoTranslateOnImport: true,
        autoTranslateLang: 'fr',
      });
      assert.equal(savedLang.defaultLyricTrack, 'lang:fr');
      assert.equal(savedLang.autoTranslateOnImport, true);
      assert.equal(savedLang.autoTranslateLang, 'fr');
    } finally {
      delete process.env.LYRICSTAGE_DATA_DIR;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
