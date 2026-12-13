import 'dart:convert';
import 'dart:io';
import 'package:cryptography/cryptography.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';
import 'phone_media_bridge.dart';

class AppUpdateInfo {
  final String currentVersion;
  final String latestTag;
  final bool hasUpdate;
  final String apkUrl;
  final String apkName;
  final int apkSizeBytes;
  final String checksumUrl;
  final String releaseUrl;
  final String notes;

  const AppUpdateInfo({
    required this.currentVersion,
    required this.latestTag,
    required this.hasUpdate,
    required this.apkUrl,
    required this.releaseUrl,
    this.apkName = '',
    this.apkSizeBytes = 0,
    this.checksumUrl = '',
    this.notes = '',
  });
}

class UpdateDownloadState {
  final String status; // idle | downloading | waiting_network | verifying | ready | error
  final String tag;
  final double progress;
  final int bytesDownloaded;
  final int totalBytes;
  final String label;
  final String apkPath;
  final bool verifiedSha256;
  final String error;

  const UpdateDownloadState({
    this.status = 'idle',
    this.tag = '',
    this.progress = 0,
    this.bytesDownloaded = 0,
    this.totalBytes = 0,
    this.label = '',
    this.apkPath = '',
    this.verifiedSha256 = false,
    this.error = '',
  });

  bool get isReady => status == 'ready' && apkPath.isNotEmpty;
  bool get isActive =>
      status == 'downloading' ||
      status == 'waiting_network' ||
      status == 'verifying';
  bool get isWaitingNetwork => status == 'waiting_network';

  factory UpdateDownloadState.fromMap(Map<String, dynamic> m) =>
      UpdateDownloadState(
        status: (m['status'] ?? 'idle').toString(),
        tag: (m['tag'] ?? '').toString(),
        progress: (m['progress'] is num)
            ? (m['progress'] as num).toDouble().clamp(0.0, 1.0)
            : 0.0,
        bytesDownloaded: (m['bytesDownloaded'] is num)
            ? (m['bytesDownloaded'] as num).toInt()
            : 0,
        totalBytes:
            (m['totalBytes'] is num) ? (m['totalBytes'] as num).toInt() : 0,
        label: (m['label'] ?? '').toString(),
        apkPath: (m['apkPath'] ?? '').toString(),
        verifiedSha256: m['verifiedSha256'] == true,
        error: (m['error'] ?? '').toString(),
      );
}

class UpdaterService {
  /// Real installed version. The CI release build passes `--dart-define=APP_VERSION=x.y.z`
  /// (read from pubspec.yaml); the literal here is only the local/dev fallback.
  static const String currentVersion = String.fromEnvironment(
    'APP_VERSION', defaultValue: '1.1.3',
  );
  static const String githubRepo = 'DALI951/lyricstageusers';

  static int compareSemver(String a, String b) {
    List<int> parse(String s) => s
        .replaceFirst(RegExp(r'^v', caseSensitive: false), '')
        .split(RegExp(r'[-+]'))
        .first
        .split('.')
        .map((n) => int.tryParse(n) ?? 0)
        .toList();
    final pa = parse(a);
    final pb = parse(b);
    final len = pa.length > pb.length ? pa.length : pb.length;
    for (var i = 0; i < len; i++) {
      final d = (i < pa.length ? pa[i] : 0) - (i < pb.length ? pb[i] : 0);
      if (d != 0) return d;
    }
    return 0;
  }

  static Map<String, String> get _headers => const {
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'LyricStage-Android/$currentVersion',
      };

  static Future<AppUpdateInfo> checkLatest() async {
    http.Response res = await http
        .get(
          Uri.parse('https://api.github.com/repos/$githubRepo/releases/latest'),
          headers: _headers,
        )
        .timeout(const Duration(seconds: 12));

    Map<String, dynamic>? releaseJson;
    if (res.statusCode == 200) {
      releaseJson = jsonDecode(res.body) as Map<String, dynamic>;
    } else if (res.statusCode == 404) {
      final listRes = await http
          .get(
            Uri.parse('https://api.github.com/repos/$githubRepo/releases?per_page=5'),
            headers: _headers,
          )
          .timeout(const Duration(seconds: 12));
      if (listRes.statusCode == 200) {
        final raw = jsonDecode(listRes.body);
        if (raw is List) {
          for (final item in raw) {
            if (item is Map && item['draft'] != true && item['prerelease'] != true) {
              releaseJson = Map<String, dynamic>.from(item);
              break;
            }
          }
        }
      }
      if (releaseJson == null) {
        return const AppUpdateInfo(
          currentVersion: currentVersion,
          latestTag: 'v$currentVersion',
          hasUpdate: false,
          apkUrl: '',
          releaseUrl: 'https://github.com/$githubRepo/releases',
        );
      }
    } else {
      throw Exception('GitHub returned HTTP ${res.statusCode}');
    }

    final tag = (releaseJson['tag_name'] ?? 'v$currentVersion').toString();
    final assets = (releaseJson['assets'] as List?) ?? const [];

    Map? apkAsset;
    Map? sumAsset;
    for (final a in assets) {
      if (a is! Map) continue;
      final name = (a['name'] ?? '').toString();
      final low = name.toLowerCase();
      if (low == 'lyricstage-android.apk') {
        apkAsset = a;
      } else if (apkAsset == null && low.endsWith('.apk')) {
        apkAsset = a;
      } else if (low == 'sha256sums.txt') {
        sumAsset = a;
      }
    }

    return AppUpdateInfo(
      currentVersion: currentVersion,
      latestTag: tag,
      hasUpdate: compareSemver(tag, currentVersion) > 0,
      apkUrl: (apkAsset?['browser_download_url'] ?? '').toString(),
      apkName: (apkAsset?['name'] ?? '').toString(),
      apkSizeBytes: (apkAsset?['size'] is num) ? (apkAsset!['size'] as num).toInt() : 0,
      checksumUrl: (sumAsset?['browser_download_url'] ?? '').toString(),
      releaseUrl:
          (releaseJson['html_url'] ?? 'https://github.com/$githubRepo/releases').toString(),
      notes: (releaseJson['body'] ?? '').toString(),
    );
  }

  /// Checks whether an update is currently downloading or ALREADY downloaded & ready on disk.
  /// Automatically cleans up stale ready APKs whose version is <= the currently installed version.
  static Future<UpdateDownloadState> getCurrentDownloadState() async {
    final raw = await PhoneMediaBridge.getUpdateDownloadState();
    final st = UpdateDownloadState.fromMap(raw);
    if (st.isReady && st.tag.isNotEmpty) {
      if (compareSemver(st.tag, currentVersion) <= 0) {
        // User already installed this version (or newer) — clean up old APK & notification.
        await PhoneMediaBridge.clearReadyUpdate();
        return const UpdateDownloadState();
      }
      if (!await File(st.apkPath).exists()) {
        await PhoneMediaBridge.clearReadyUpdate();
        return const UpdateDownloadState();
      }
    }
    return st;
  }

  /// Kicks off the native Android resumable foreground download service.
  /// Survives Wi-Fi switches (HTTP Range resume) and works while out of the app.
  static Future<UpdateDownloadState> startBackgroundDownload(
    AppUpdateInfo info,
  ) async {
    if (info.apkUrl.isEmpty) {
      return const UpdateDownloadState(
        status: 'error',
        error: 'Release does not contain an APK asset.',
      );
    }
    final raw = await PhoneMediaBridge.startBackgroundUpdateDownload(
      tag: info.latestTag,
      apkUrl: info.apkUrl,
      apkName: info.apkName,
      apkSizeBytes: info.apkSizeBytes,
      checksumUrl: info.checksumUrl,
      releaseUrl: info.releaseUrl,
    );
    return UpdateDownloadState.fromMap(raw);
  }

  /// Full automatic update check:
  /// 1) Immediately detects any already-downloaded APK waiting on disk (even offline)
  ///    and refreshes the "Install Update" notification.
  /// 2) Checks GitHub Releases; if a newer version exists and isn't already ready,
  ///    starts downloading it directly in the resumable background service!
  static Future<({AppUpdateInfo? info, UpdateDownloadState state})>
      checkAndAutoDownload() async {
    var curState = await getCurrentDownloadState();
    if (curState.isReady) {
      await PhoneMediaBridge.showUpdateReadyNotification(
        tag: curState.tag,
        apkPath: curState.apkPath,
        verifiedSha256: curState.verifiedSha256,
      );
    }

    try {
      final info = await checkLatest();
      if (!info.hasUpdate) {
        return (info: info, state: curState);
      }

      // Already downloaded this exact latest tag (or newer)? Ready to install immediately!
      if (curState.isReady && compareSemver(curState.tag, info.latestTag) >= 0) {
        return (info: info, state: curState);
      }

      // Auto-start resumable background download immediately on Android!
      if (Platform.isAndroid && info.apkUrl.isNotEmpty) {
        curState = await startBackgroundDownload(info);
      }
      return (info: info, state: curState);
    } catch (_) {
      // Offline or GitHub unreachable: still surface any already-downloaded ready APK!
      return (info: null, state: curState);
    }
  }

  /// Pure helper for parsing `Content-Range: bytes start-end/total` response headers.
  static int? parseContentRangeTotal(String? header) {
    if (header == null || header.isEmpty) return null;
    final idx = header.lastIndexOf('/');
    if (idx < 0) return null;
    final parsed = int.tryParse(header.substring(idx + 1).trim());
    return (parsed != null && parsed > 0) ? parsed : null;
  }

  /// Downloads the release APK with HTTP Range resume (fallback when called directly
  /// or on non-Android), verifies SHA-256, and triggers Android's native installer.
  static Future<({String status, String apkPath, bool verifiedSha256})>
      downloadAndInstall(
    AppUpdateInfo info, {
    void Function(double progress, String label)? onProgress,
  }) async {
    // Check if native background downloader already finished this exact tag!
    final nativeState = await getCurrentDownloadState();
    if (nativeState.isReady &&
        compareSemver(nativeState.tag, info.latestTag) >= 0 &&
        await File(nativeState.apkPath).exists()) {
      onProgress?.call(1.0, 'Opening Android installer…');
      final st = await PhoneMediaBridge.installApk(nativeState.apkPath);
      return (
        status: st,
        apkPath: nativeState.apkPath,
        verifiedSha256: nativeState.verifiedSha256,
      );
    }

    if (info.apkUrl.isEmpty) {
      throw Exception('Release ${info.latestTag} does not contain an APK asset.');
    }
    final appDir = await getApplicationSupportDirectory();
    final updDir = Directory('${appDir.path}/updates');
    await updDir.create(recursive: true);

    final safeTag = info.latestTag.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_');
    final apkFile = File('${updDir.path}/lyricstage-$safeTag.apk');
    final tmpFile = File('${apkFile.path}.part');

    // Clean stale older update APKs (keep our own .part so Wi-Fi interruptions resume!)
    try {
      await for (final ent in updDir.list()) {
        if (ent is File &&
            ent.path != apkFile.path &&
            ent.path != tmpFile.path &&
            (ent.path.endsWith('.apk') || ent.path.endsWith('.apk.part'))) {
          await ent.delete().catchError((_) => ent);
        }
      }
    } catch (_) {}

    bool reuseCached = await apkFile.exists() &&
        info.apkSizeBytes > 0 &&
        await apkFile.length() == info.apkSizeBytes;

    if (!reuseCached) {
      var total = info.apkSizeBytes;
      var attempt = 0;
      while (attempt < 6) {
        attempt++;
        final existing = await tmpFile.exists() ? await tmpFile.length() : 0;
        if (existing > 0 && total > 0 && existing == total) break;

        onProgress?.call(
          total > 0 ? (existing / total).clamp(0.02, 0.96) : 0.02,
          existing > 0
              ? 'Resuming ${info.latestTag} from ${(existing / (1024 * 1024)).toStringAsFixed(1)} MB…'
              : 'Connecting to GitHub Releases…',
        );

        final client = http.Client();
        try {
          final req = http.Request('GET', Uri.parse(info.apkUrl))
            ..headers['User-Agent'] = 'LyricStage-Android/$currentVersion'
            ..followRedirects = true;
          if (existing > 0) {
            req.headers['Range'] = 'bytes=$existing-';
          }
          final res = await client.send(req).timeout(const Duration(seconds: 30));
          if (res.statusCode == 416 && total > 0 && existing >= total) {
            break;
          }
          if (res.statusCode != 200 && res.statusCode != 206) {
            throw Exception('APK download returned HTTP ${res.statusCode}');
          }
          final resumed = res.statusCode == 206 && existing > 0;
          final rangeTot = parseContentRangeTotal(res.headers['content-range']);
          if (resumed && rangeTot != null) {
            total = rangeTot;
          } else if (resumed && (res.contentLength ?? 0) > 0) {
            total = existing + res.contentLength!;
          } else if (!resumed && (res.contentLength ?? 0) > 0) {
            total = res.contentLength!;
          }

          final sink = tmpFile.openWrite(
            mode: resumed ? FileMode.append : FileMode.write,
          );
          var got = resumed ? existing : 0;
          try {
            await for (final chunk
                in res.stream.timeout(const Duration(seconds: 40))) {
              sink.add(chunk);
              got += chunk.length;
              if (total > 0) {
                final frac = (got / total).clamp(0.0, 0.96);
                final mbGot = (got / (1024 * 1024)).toStringAsFixed(1);
                final mbTot = (total / (1024 * 1024)).toStringAsFixed(1);
                onProgress?.call(
                    frac, 'Downloading ${info.latestTag}… $mbGot / $mbTot MB');
              } else {
                onProgress?.call(
                  0.3,
                  'Downloading ${info.latestTag}… ${(got / (1024 * 1024)).toStringAsFixed(1)} MB',
                );
              }
            }
            await sink.flush();
          } finally {
            await sink.close();
          }

          final len = await tmpFile.length();
          if (total > 0 && len < total) {
            // Interrupted mid-stream — retry & resume from saved bytes!
            await Future<void>.delayed(Duration(seconds: attempt * 2));
            continue;
          }
          break;
        } catch (e) {
          // NEVER delete tmpFile on network error so the next attempt resumes!
          if (attempt >= 6) rethrow;
          await Future<void>.delayed(Duration(seconds: attempt * 2));
        } finally {
          client.close();
        }
      }

      if (!await tmpFile.exists() || await tmpFile.length() < 500000) {
        throw Exception('Downloaded APK file appears incomplete.');
      }
      if (await apkFile.exists()) await apkFile.delete();
      await tmpFile.rename(apkFile.path);
    }

    // Verify SHA-256 against SHA256SUMS.txt if published with release
    var verified = false;
    if (info.checksumUrl.isNotEmpty && info.apkName.isNotEmpty) {
      onProgress?.call(0.97, 'Verifying SHA-256 checksum…');
      try {
        final sr = await http
            .get(Uri.parse(info.checksumUrl), headers: _headers)
            .timeout(const Duration(seconds: 15));
        if (sr.statusCode == 200) {
          String? expected;
          for (final rawLine in sr.body.split(RegExp(r'\r?\n'))) {
            final line = rawLine.trim();
            if (line.endsWith(' ${info.apkName}') ||
                line.endsWith('*${info.apkName}')) {
              final tok = line.split(RegExp(r'\s+')).first.toLowerCase();
              if (RegExp(r'^[0-9a-f]{64}$').hasMatch(tok)) {
                expected = tok;
                break;
              }
            }
          }
          if (expected != null) {
            final bytes = await apkFile.readAsBytes();
            final digest = await Sha256().hash(bytes);
            final actual = digest.bytes
                .map((b) => b.toRadixString(16).padLeft(2, '0'))
                .join();
            if (actual != expected) {
              await apkFile.delete().catchError((_) => apkFile);
              throw Exception(
                  'APK SHA-256 checksum mismatch — download aborted safely.');
            }
            verified = true;
          }
        }
      } catch (e) {
        if (e.toString().contains('checksum mismatch')) rethrow;
      }
    }

    onProgress?.call(1.0, 'Opening Android installer…');
    final status = await PhoneMediaBridge.installApk(apkFile.path);
    return (status: status, apkPath: apkFile.path, verifiedSha256: verified);
  }
}
