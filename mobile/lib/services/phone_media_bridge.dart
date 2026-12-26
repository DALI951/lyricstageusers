import 'dart:convert';
import 'dart:io';
import 'package:flutter/services.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:shared_preferences/shared_preferences.dart';

class ScannedAudioItem {
  final String mediaId;
  final String stableKey;
  final String displayName;
  final String title;
  final String artist;
  final String folder;
  final int durationMs;
  final int sizeBytes;
  final String mimeType;
  final String contentUri;

  const ScannedAudioItem({
    required this.mediaId,
    required this.stableKey,
    required this.displayName,
    required this.title,
    required this.artist,
    required this.folder,
    required this.durationMs,
    required this.sizeBytes,
    required this.mimeType,
    required this.contentUri,
  });

  factory ScannedAudioItem.fromMap(Map<dynamic, dynamic> m) => ScannedAudioItem(
        mediaId: (m['mediaId'] ?? '').toString(),
        stableKey: (m['stableKey'] ?? '').toString(),
        displayName: (m['displayName'] ?? '').toString(),
        title: (m['title'] ?? m['displayName'] ?? 'Untitled').toString(),
        artist: (m['artist'] ?? '').toString(),
        folder: (m['folder'] ?? 'Storage').toString(),
        durationMs: (m['durationMs'] is num) ? (m['durationMs'] as num).toInt() : 0,
        sizeBytes: (m['sizeBytes'] is num) ? (m['sizeBytes'] as num).toInt() : 0,
        mimeType: (m['mimeType'] ?? 'audio/mpeg').toString(),
        contentUri: (m['contentUri'] ?? '').toString(),
      );

  Map<String, dynamic> toSavedMeta() => {
        'stableKey': stableKey,
        'displayName': displayName,
        'title': title,
        'folder': folder,
      };
}

/// Native Android MediaStore bridge for:
/// 1) Saving downloaded YouTube audio into public `Music/LyricStage/` folder.
/// 2) Opt-in phone audio scanning (NEVER auto-imports random MP3s!).
/// 3) Persistent "Do Not Scan Again" ignore list & imported-key memory.
class PhoneMediaBridge {
  static const MethodChannel _ch =
      MethodChannel('app.lyricstage.users/media_store');
  static const String _ignoredPrefKey = 'ls_scan_ignored_v1';
  static const String _importedPrefKey = 'ls_scan_imported_v1';
  static void Function(String text)? _sharedTextHandler;
  static String? _bufferedSharedText;
  static final Set<void Function(Map<String, dynamic> state)> _updateStateListeners = {};
  static final Set<void Function(int progress, String message)> _clipProgressListeners = {};
  static bool _channelHandlerBound = false;

  static void _ensureChannelHandler() {
    if (_channelHandlerBound) return;
    _channelHandlerBound = true;
    _ch.setMethodCallHandler((call) async {
      if (call.method == 'onSharedText') {
        final text = (call.arguments ?? '').toString().trim();
        if (text.isEmpty) return false;
        final handler = _sharedTextHandler;
        if (handler != null) {
          handler(text);
          return true;
        }
        // Buffer until HomeScreen mounts and registers its listener.
        _bufferedSharedText = text;
        return true;
      } else if (call.method == 'onUpdateDownloadState') {
        if (call.arguments is Map) {
          final map = Map<String, dynamic>.from(call.arguments as Map);
          for (final cb in List<void Function(Map<String, dynamic>)>.from(_updateStateListeners)) {
            cb(map);
          }
        }
      } else if (call.method == 'onClipRenderProgress') {
        if (call.arguments is Map) {
          final map = Map<String, dynamic>.from(call.arguments as Map);
          final pct = (map['progress'] is num) ? (map['progress'] as num).toInt() : 0;
          final msg = (map['message'] ?? '').toString();
          for (final cb in List<void Function(int, String)>.from(_clipProgressListeners)) {
            cb(pct, msg);
          }
        }
      }
      return null;
    });
  }

  static void addClipRenderProgressListener(void Function(int progress, String message) listener) {
    _clipProgressListeners.add(listener);
    _ensureChannelHandler();
  }

  static void removeClipRenderProgressListener(void Function(int progress, String message) listener) {
    _clipProgressListeners.remove(listener);
  }

  /// Registers a listener for live Android Share-Sheet (`ACTION_SEND`) payloads
  /// while the app is already running.
  static void setSharedTextListener(void Function(String text)? onSharedText) {
    _sharedTextHandler = onSharedText;
    _ensureChannelHandler();
    if (onSharedText != null && _bufferedSharedText != null) {
      final pending = _bufferedSharedText!;
      _bufferedSharedText = null;
      onSharedText(pending);
    }
  }

  /// Registers a listener for live background APK update download progress / ready events.
  static void addUpdateDownloadListener(
    void Function(Map<String, dynamic> state) onState,
  ) {
    _updateStateListeners.add(onState);
    _ensureChannelHandler();
  }

  static void removeUpdateDownloadListener(
    void Function(Map<String, dynamic> state) onState,
  ) {
    _updateStateListeners.remove(onState);
  }

  /// Returns and clears any Android Share-Sheet text that launched or resumed the app.
  static Future<String?> consumeInitialSharedText() async {
    final buffered = _bufferedSharedText?.trim() ?? '';
    if (buffered.isNotEmpty) {
      _bufferedSharedText = null;
      return buffered;
    }
    if (!Platform.isAndroid) return null;
    try {
      final text = await _ch.invokeMethod<String>('consumeInitialSharedText');
      final clean = text?.trim() ?? '';
      return clean.isEmpty ? null : clean;
    } catch (_) {
      return null;
    }
  }

  /// Toggles Android `FLAG_KEEP_SCREEN_ON` (used while singing on the Stage tab).
  static Future<void> setKeepScreenOn(bool enabled) async {
    if (!Platform.isAndroid) return;
    try {
      await _ch.invokeMethod<bool>('setKeepScreenOn', {'enabled': enabled});
    } catch (_) {}
  }

  static Future<bool> requestAudioScanPermission() async {
    if (!Platform.isAndroid) return true;
    // Android 13+ uses READ_MEDIA_AUDIO (Permission.audio); older Android uses storage.
    final audioStatus = await Permission.audio.request();
    if (audioStatus.isGranted) return true;
    final storageStatus = await Permission.storage.request();
    return storageStatus.isGranted;
  }

  static Future<void> requestNotificationPermissionIfNeeded() async {
    if (!Platform.isAndroid) return;
    try {
      final st = await Permission.notification.status;
      if (st.isDenied) {
        await Permission.notification.request();
      }
    } catch (_) {}
  }

  /// Posts a system completion/failure notification (used for long-running background
  /// tasks like library lyric engine rescans so the user is alerted even if app is backgrounded).
  static Future<void> showTaskNotification({
    required String title,
    required String body,
    bool isError = false,
  }) async {
    if (!Platform.isAndroid) return;
    try {
      await _ch.invokeMethod<bool>('showTaskNotification', {
        'title': title,
        'body': body,
        'isError': isError,
      });
    } catch (_) {}
  }

  static Future<List<ScannedAudioItem>> scanDeviceAudio() async {
    if (!Platform.isAndroid) return const [];
    final raw = await _ch.invokeMethod<List<dynamic>>('scanAudioFiles');
    if (raw == null) return const [];
    return raw
        .whereType<Map>()
        .map(ScannedAudioItem.fromMap)
        .toList();
  }

  /// Copies a downloaded track into the phone's public `Music/LyricStage/` folder
  /// using Android MediaStore (Android 10–15 scoped-storage safe!).
  static Future<({String displayPath, String contentUri, String fileName})?>
      saveToPublicMusicFolder({
    required String sourcePath,
    required String fileName,
    required String mimeType,
    String title = '',
    String artist = '',
    String subFolder = 'LyricStage',
  }) async {
    if (!Platform.isAndroid) return null;
    try {
      final res = await _ch.invokeMethod<Map<dynamic, dynamic>>(
        'saveToMusicFolder',
        {
          'sourcePath': sourcePath,
          'fileName': fileName,
          'mimeType': mimeType,
          'title': title,
          'artist': artist,
          'subFolder': subFolder,
        },
      );
      if (res == null) return null;
      return (
        displayPath: (res['displayPath'] ?? 'Music/$subFolder/$fileName').toString(),
        contentUri: (res['contentUri'] ?? '').toString(),
        fileName: (res['fileName'] ?? fileName).toString(),
      );
    } catch (_) {
      return null;
    }
  }

  static Future<int> copyContentUriToFile(String contentUri, String destPath) async {
    final len = await _ch.invokeMethod<num>('copyContentUriToFile', {
      'contentUri': contentUri,
      'destPath': destPath,
    });
    return (len ?? 0).toInt();
  }

  static Future<({File file, String name})?> pickSingleAudioFile() async {
    if (!Platform.isAndroid) return null;
    final res = await _ch.invokeMethod<Map<dynamic, dynamic>>('pickAudioFile');
    if (res == null) return null;
    final p = (res['path'] ?? '').toString();
    if (p.isEmpty) return null;
    return (file: File(p), name: (res['name'] ?? 'track.mp3').toString());
  }

  static Future<({File file, String name})?> pickSingleImageFile() async {
    if (!Platform.isAndroid) return null;
    final res = await _ch.invokeMethod<Map<dynamic, dynamic>>('pickImageFile');
    if (res == null) return null;
    final p = (res['path'] ?? '').toString();
    if (p.isEmpty) return null;
    return (file: File(p), name: (res['name'] ?? 'cover.jpg').toString());
  }

  /// Extracts pure compressed audio (.m4a) from a muxed MP4 using Android's native
  /// MediaExtractor + MediaMuxer (fast, zero re-encoding).
  static Future<int> extractAudioFromMp4({
    required String sourcePath,
    required String destPath,
  }) async {
    if (!Platform.isAndroid) return 0;
    final len = await _ch.invokeMethod<num>('extractAudioFromMp4', {
      'sourcePath': sourcePath,
      'destPath': destPath,
    });
    return (len ?? 0).toInt();
  }

  /// Downloads audio on-device via bundled `yt-dlp` (youtubedl-android).
  /// Works standalone on Android for YouTube, Suno, and hundreds of sites even
  /// when `youtube_explode_dart` is rejected with HTTP 403 / bot checks.
  static Future<({File file, String ext, int sizeBytes})?> ytDlpDownloadAudio({
    required String url,
    required String outputDir,
    String filePrefix = 'ytdlp_audio',
    bool autoUpdateOnRetry = true,
  }) async {
    if (!Platform.isAndroid) return null;
    final res = await _ch.invokeMethod<Map<dynamic, dynamic>>(
      'ytDlpDownloadAudio',
      {
        'url': url,
        'outputDir': outputDir,
        'filePrefix': filePrefix,
        'autoUpdateOnRetry': autoUpdateOnRetry,
      },
    );
    if (res == null) return null;
    final p = (res['path'] ?? '').toString();
    if (p.isEmpty) return null;
    final extRaw = (res['ext'] ?? '.m4a').toString().toLowerCase();
    final ext = extRaw.startsWith('.') ? extRaw : '.$extRaw';
    final sz = (res['sizeBytes'] is num) ? (res['sizeBytes'] as num).toInt() : 0;
    return (file: File(p), ext: ext, sizeBytes: sz);
  }

  /// Updates the on-device `yt-dlp` binary directly from GitHub releases.
  static Future<({String status, String version})> ytDlpUpdate({
    bool nightly = false,
  }) async {
    if (!Platform.isAndroid) {
      return (status: 'UNSUPPORTED', version: '');
    }
    final res = await _ch.invokeMethod<Map<dynamic, dynamic>>(
      'ytDlpUpdate',
      {'nightly': nightly},
    );
    return (
      status: (res?['status'] ?? 'DONE').toString(),
      version: (res?['version'] ?? '').toString(),
    );
  }

  static Future<String> ytDlpVersion() async {
    if (!Platform.isAndroid) return '';
    try {
      final v = await _ch.invokeMethod<String>('ytDlpVersion');
      return (v ?? '').trim();
    } catch (_) {
      return '';
    }
  }

  static Future<bool> canInstallPackages() async {
    if (!Platform.isAndroid) return false;
    final ok = await _ch.invokeMethod<bool>('canInstallPackages');
    return ok == true;
  }

  /// Launches Android's package installer for a downloaded APK via FileProvider.
  /// Returns `'launched'` or `'needs_permission'` (after opening unknown-apps settings).
  static Future<String> installApk(String apkPath) async {
    if (!Platform.isAndroid) {
      throw Exception('APK install is only supported on Android.');
    }
    final status = await _ch.invokeMethod<String>('installApk', {
      'apkPath': apkPath,
    });
    return status ?? 'launched';
  }

  /// Starts the native resumable background foreground service to download an update APK.
  /// Survives Wi-Fi switches and app removal from Recents.
  static Future<Map<String, dynamic>> startBackgroundUpdateDownload({
    required String tag,
    required String apkUrl,
    String apkName = '',
    int apkSizeBytes = 0,
    String checksumUrl = '',
    String releaseUrl = '',
  }) async {
    if (!Platform.isAndroid) return const {'status': 'unsupported'};
    final raw = await _ch.invokeMethod<Map<dynamic, dynamic>>(
      'startBackgroundUpdateDownload',
      {
        'tag': tag,
        'apkUrl': apkUrl,
        'apkName': apkName,
        'apkSizeBytes': apkSizeBytes,
        'checksumUrl': checksumUrl,
        'releaseUrl': releaseUrl,
      },
    );
    return raw != null ? Map<String, dynamic>.from(raw) : const {'status': 'idle'};
  }

  /// Reads the live background download state or any already-downloaded ready APK on disk.
  static Future<Map<String, dynamic>> getUpdateDownloadState() async {
    if (!Platform.isAndroid) return const {'status': 'idle'};
    try {
      final raw = await _ch.invokeMethod<Map<dynamic, dynamic>>('getUpdateDownloadState');
      return raw != null ? Map<String, dynamic>.from(raw) : const {'status': 'idle'};
    } catch (_) {
      return const {'status': 'idle'};
    }
  }

  static Future<void> showUpdateReadyNotification({
    required String tag,
    required String apkPath,
    bool verifiedSha256 = false,
  }) async {
    if (!Platform.isAndroid) return;
    try {
      await _ch.invokeMethod<bool>('showUpdateReadyNotification', {
        'tag': tag,
        'apkPath': apkPath,
        'verifiedSha256': verifiedSha256,
      });
    } catch (_) {}
  }

  static Future<void> clearReadyUpdate() async {
    if (!Platform.isAndroid) return;
    try {
      await _ch.invokeMethod<bool>('clearReadyUpdate');
    } catch (_) {}
  }

  /// Opens Android's native Share Sheet for a PNG quote card or MP4 karaoke reel via FileProvider.
  static Future<bool> shareFile({
    required String path,
    required String mimeType,
    String title = 'Share via LyricStage',
  }) async {
    if (!Platform.isAndroid) return false;
    final ok = await _ch.invokeMethod<bool>('shareFile', {
      'path': path,
      'mimeType': mimeType,
      'title': title,
    });
    return ok == true;
  }

  /// Saves a rendered PNG quote card to `Pictures/LyricStage/` or MP4 video reel to `Movies/LyricStage/`.
  static Future<({String displayPath, String contentUri, String fileName})?>
      saveMediaToGallery({
    required String sourcePath,
    required String fileName,
    required String mimeType,
    required String kind, // 'image' | 'video'
    String subFolder = 'LyricStage',
  }) async {
    if (!Platform.isAndroid) return null;
    final res = await _ch.invokeMethod<Map<dynamic, dynamic>>('saveMediaToGallery', {
      'sourcePath': sourcePath,
      'fileName': fileName,
      'mimeType': mimeType,
      'kind': kind,
      'subFolder': subFolder,
    });
    if (res == null) return null;
    return (
      displayPath: (res['displayPath'] ?? '').toString(),
      contentUri: (res['contentUri'] ?? '').toString(),
      fileName: (res['fileName'] ?? fileName).toString(),
    );
  }

  /// Renders a hardware-accelerated karaoke MP4 video clip directly on Android (100% offline!).
  static Future<Map<String, dynamic>> renderKaraokeVideoClip({
    required String outputPath,
    required String audioPath,
    String? coverPath,
    required String title,
    required String artist,
    required String aspect,
    required String theme,
    required int bgDeepColor,
    required int accentColor,
    required int litColor,
    required int startMs,
    required int endMs,
    required List<Map<String, dynamic>> cues,
  }) async {
    if (!Platform.isAndroid) {
      throw Exception('On-device video rendering is only supported on Android.');
    }
    final raw = await _ch.invokeMethod<Map<dynamic, dynamic>>('renderKaraokeVideoClip', {
      'outputPath': outputPath,
      'audioPath': audioPath,
      'coverPath': coverPath,
      'title': title,
      'artist': artist,
      'aspect': aspect,
      'theme': theme,
      'bgDeepColor': bgDeepColor,
      'accentColor': accentColor,
      'litColor': litColor,
      'startMs': startMs,
      'endMs': endMs,
      'cues': cues,
    });
    return raw != null ? Map<String, dynamic>.from(raw) : const {};
  }

  /// Immediately cancels any active on-device Android karaoke video render and cleans temp files.
  static Future<void> cancelKaraokeVideoClip() async {
    if (!Platform.isAndroid) return;
    try {
      await _ch.invokeMethod<bool>('cancelKaraokeVideoClip');
    } catch (_) {}
  }

  // ---- Persistent "Never Scan Again" ignore list ----

  static Future<Map<String, Map<String, dynamic>>> loadIgnoredMap() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_ignoredPrefKey);
    if (raw == null || raw.isEmpty) return {};
    try {
      final parsed = jsonDecode(raw) as Map;
      return {
        for (final e in parsed.entries)
          if (e.value is Map)
            e.key.toString(): Map<String, dynamic>.from(e.value as Map),
      };
    } catch (_) {
      return {};
    }
  }

  static Future<void> addIgnoredItems(Iterable<ScannedAudioItem> items) async {
    final map = await loadIgnoredMap();
    for (final it in items) {
      map[it.stableKey] = it.toSavedMeta();
    }
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_ignoredPrefKey, jsonEncode(map));
  }

  static Future<void> removeIgnoredKey(String stableKey) async {
    final map = await loadIgnoredMap();
    map.remove(stableKey);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_ignoredPrefKey, jsonEncode(map));
  }

  static Future<void> clearAllIgnored() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_ignoredPrefKey);
  }

  // ---- Persistent already-imported keys (prevents showing tracks already added) ----

  static Future<Set<String>> loadImportedKeys() async {
    final prefs = await SharedPreferences.getInstance();
    return (prefs.getStringList(_importedPrefKey) ?? const []).toSet();
  }

  static Future<void> markImportedKeys(Iterable<String> keys) async {
    final set = await loadImportedKeys();
    set.addAll(keys);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setStringList(_importedPrefKey, set.toList());
  }
}
