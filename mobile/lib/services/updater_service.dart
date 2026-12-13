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

class UpdaterService {
  /// Real installed version. The CI release build passes `--dart-define=APP_VERSION=x.y.z`
  /// (read from pubspec.yaml); the literal here is only the local/dev fallback.
  /// It used to be hardcoded '2.3.0', which made the app nag "update to 2.4.1"
  /// while already running 2.4.1 (fixed 2026-12-08).
  static const String currentVersion = String.fromEnvironment(
    'APP_VERSION',
    defaultValue: '1.0.0',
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

  /// Downloads the release APK into cache/updates/, verifies its SHA-256 digest
  /// against SHA256SUMS.txt (when present), and triggers Android's native installer.
  /// Returns `'launched'` or `'needs_permission'` (and cached APK path for instant retry).
  static Future<({String status, String apkPath, bool verifiedSha256})>
      downloadAndInstall(
    AppUpdateInfo info, {
    void Function(double progress, String label)? onProgress,
  }) async {
    if (info.apkUrl.isEmpty) {
      throw Exception('Release ${info.latestTag} does not contain an APK asset.');
    }
    final cacheDir = await getTemporaryDirectory();
    final updDir = Directory('${cacheDir.path}/updates');
    await updDir.create(recursive: true);

    final safeTag = info.latestTag.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_');
    final apkFile = File('${updDir.path}/lyricstage-$safeTag.apk');
    final tmpFile = File('${apkFile.path}.part');

    // Clean stale older update APKs
    try {
      await for (final ent in updDir.list()) {
        if (ent is File && ent.path != apkFile.path && ent.path.endsWith('.apk')) {
          await ent.delete().catchError((_) => ent);
        }
      }
    } catch (_) {}

    bool reuseCached = await apkFile.exists() &&
        info.apkSizeBytes > 0 &&
        await apkFile.length() == info.apkSizeBytes;

    if (!reuseCached) {
      onProgress?.call(0.02, 'Connecting to GitHub Releases…');
      final client = http.Client();
      try {
        final req = http.Request('GET', Uri.parse(info.apkUrl))
          ..headers['User-Agent'] = 'LyricStage-Android/$currentVersion'
          ..followRedirects = true;
        final res = await client.send(req).timeout(const Duration(seconds: 30));
        if (res.statusCode != 200) {
          throw Exception('APK download returned HTTP ${res.statusCode}');
        }
        final total = res.contentLength ?? info.apkSizeBytes;
        final sink = tmpFile.openWrite();
        var got = 0;
        try {
          await for (final chunk in res.stream.timeout(const Duration(seconds: 40))) {
            sink.add(chunk);
            got += chunk.length;
            if (total > 0) {
              final frac = (got / total).clamp(0.0, 0.96);
              final mbGot = (got / (1024 * 1024)).toStringAsFixed(1);
              final mbTot = (total / (1024 * 1024)).toStringAsFixed(1);
              onProgress?.call(frac, 'Downloading ${info.latestTag}… $mbGot / $mbTot MB');
            } else {
              onProgress?.call(0.3, 'Downloading ${info.latestTag}… ${(got / (1024 * 1024)).toStringAsFixed(1)} MB');
            }
          }
          await sink.flush();
        } finally {
          await sink.close();
        }
        if (await tmpFile.length() < 500000) {
          await tmpFile.delete().catchError((_) => tmpFile);
          throw Exception('Downloaded APK file appears incomplete.');
        }
        if (await apkFile.exists()) await apkFile.delete();
        await tmpFile.rename(apkFile.path);
      } catch (e) {
        if (await tmpFile.exists()) {
          await tmpFile.delete().catchError((_) => tmpFile);
        }
        rethrow;
      } finally {
        client.close();
      }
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
            if (line.endsWith(' ${info.apkName}') || line.endsWith('*${info.apkName}')) {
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
              throw Exception('APK SHA-256 checksum mismatch — download aborted safely.');
            }
            verified = true;
          }
        }
      } catch (e) {
        if (e.toString().contains('checksum mismatch')) rethrow;
        // Network error fetching checksum file alone shouldn't block install if APK downloaded cleanly
      }
    }

    onProgress?.call(1.0, 'Opening Android installer…');
    final status = await PhoneMediaBridge.installApk(apkFile.path);
    return (status: status, apkPath: apkFile.path, verifiedSha256: verified);
  }
}
