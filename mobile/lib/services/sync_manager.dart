import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';
import '../models/song.dart';
import 'account_directory_service.dart';
import 'crypto_vault.dart';
import 'library_repo.dart';
import 'lyrics_engine.dart';
import 'media_importer.dart';

class DiscoveredPc {
  final String deviceName;
  final String primaryUrl;
  final List<String> lanUrls;
  final bool pairingActive;
  final String version;

  const DiscoveredPc({
    required this.deviceName,
    required this.primaryUrl,
    required this.lanUrls,
    required this.pairingActive,
    this.version = '',
  });
}

/// Dual-Channel Bidirectional Sync Manager:
/// 1) Direct PC LAN Sync (first-run 6-digit pairing -> syncs Gemini API key,
///    cloud config, library JSON, AND missing local/Suno/YouTube audio in BOTH directions!).
/// 2) Private GitHub Repo Cloud Sync (works anytime with NO PC around — JSON only,
///    ZERO MP3s ever pushed to Git; hard-refuses any public repository!).
/// 3) Firewall-Proof Encrypted Setup Code (`ls-setup-v1:...`, AES-256-GCM + PIN).
class SyncManager extends ChangeNotifier {
  static const _syncFile = 'lyricstage-sync.json';
  static const _vaultFile = 'vault.enc.json';
  static const setupCodePrefix = 'ls-setup-v1:';
  static const int discoveryPort = 4786;
  static const String discoveryMagic = 'LYRICSTAGE_DISCOVER_V1';
  static const _secure = FlutterSecureStorage(
    aOptions: AndroidOptions(encryptedSharedPreferences: true),
  );

  final LibraryRepository repo;
  Timer? _debounce;
  int _debounceDueAt = 0;
  Timer? _periodic;
  bool _pendingResync = false;
  bool _hydrating = false;

  bool initialized = false;
  bool onboardingDone = false;
  bool busy = false;
  String statusMessage = 'Not synced yet';
  int lastSyncAt = 0;

  String deviceId = '';
  String deviceName = 'Android Phone';
  String pcLanUrl = '';
  String geminiModel = 'gemini-helium';
  String customLang = 'ar';
  String defaultDisplayTrack = 'original'; // 'original' | 'english' | 'phonetic' | 'lang:<code>'
  bool autoTranslateOnImport = false; // optional: off by default
  String autoTranslateLang = 'en'; // 'en' | 'phonetic' | language code (e.g. 'ar', 'fr', 'es')
  String lyricsEnginePolicy = LyricsEngine.policyNewOnly; // 'new_only' | 'auto_upgrade_outdated'
  bool protectManualLyrics = true;
  String cloudRepo = '';

  static const List<({String code, String name, String nativeName})> supportedLanguages = [
    (code: 'en', name: 'English', nativeName: 'English'),
    (code: 'ar', name: 'Arabic', nativeName: 'العربية'),
    (code: 'fr', name: 'French', nativeName: 'Français'),
    (code: 'es', name: 'Spanish', nativeName: 'Español'),
    (code: 'de', name: 'German', nativeName: 'Deutsch'),
    (code: 'ja', name: 'Japanese', nativeName: '日本語'),
    (code: 'ko', name: 'Korean', nativeName: '한국어'),
    (code: 'pt', name: 'Portuguese', nativeName: 'Português'),
    (code: 'it', name: 'Italian', nativeName: 'Italiano'),
    (code: 'tr', name: 'Turkish', nativeName: 'Türkçe'),
    (code: 'ru', name: 'Russian', nativeName: 'Русский'),
    (code: 'hi', name: 'Hindi', nativeName: 'हिन्दी'),
    (code: 'zh-Hans', name: 'Chinese (Simplified)', nativeName: '简体中文'),
  ];

  static ({String trackKey, String mode, String targetLang, String label})
      resolveAutoTranslateSpec(String langCode) {
    final clean = langCode.trim();
    final lower = clean.toLowerCase();
    if (lower.isEmpty || lower == 'en' || lower == 'english') {
      return (
        trackKey: 'english',
        mode: 'english',
        targetLang: 'en',
        label: 'English',
      );
    }
    if (lower == 'phonetic') {
      return (
        trackKey: 'phonetic',
        mode: 'phonetic',
        targetLang: 'en',
        label: 'Sounds Like',
      );
    }
    final code = clean.startsWith('lang:') ? clean.substring(5) : clean;
    final found = supportedLanguages.where((l) => l.code.toLowerCase() == code.toLowerCase());
    final name = found.isNotEmpty ? found.first.name : code.toUpperCase();
    return (
      trackKey: 'lang:$code',
      mode: 'translate',
      targetLang: name,
      label: name,
    );
  }

  static String labelForTrackKey(String key) {
    if (key == 'original') return 'Original';
    if (key == 'english') return 'English';
    if (key == 'phonetic') return 'Sounds Like';
    if (key.startsWith('lang:')) {
      final code = key.substring(5);
      final found = supportedLanguages.where((l) => l.code.toLowerCase() == code.toLowerCase());
      if (found.isNotEmpty) return found.first.name;
      return code.toUpperCase();
    }
    return key;
  }

  String resolvePreferredTrackForSong(SongRecord song) {
    final pref = defaultDisplayTrack;
    if (pref.isEmpty || pref == 'original') return 'original';
    return LibraryRepository.isTrackCached(song.cues, song.tracks[pref])
        ? pref
        : 'original';
  }
  String cloudBranch = 'main';
  bool cloudEnabled = false;

  // User-owned Google Drive Apps Script Web App
  String driveBackupUrl = '';
  bool driveBackupEnabled = false;

  // Zero-Knowledge Account Directory (stores encrypted links only)
  String accountEmail = '';
  String accountName = '';

  // Stored strictly inside hardware-backed Android Keystore (FlutterSecureStorage)
  String _geminiApiKey = '';
  String _pcSyncToken = '';
  String _cloudToken = '';
  String _driveBackupToken = '';
  String _accountSessionToken = '';
  String _accountVaultKeyB64 = '';
  String _accountVaultSaltB64 = '';

  String get geminiApiKey => _geminiApiKey;
  bool get hasApiKey => _geminiApiKey.isNotEmpty;
  String get apiKeyMasked => _mask(_geminiApiKey);
  bool get isPcPaired => pcLanUrl.isNotEmpty && _pcSyncToken.isNotEmpty;
  bool get hasCloudToken => _cloudToken.isNotEmpty;
  String get cloudTokenMasked => _mask(_cloudToken);
  bool get isCloudConfigured =>
      cloudEnabled && cloudRepo.isNotEmpty && _cloudToken.isNotEmpty;
  bool get hasDriveBackupToken => _driveBackupToken.isNotEmpty;
  String get driveBackupTokenMasked => _mask(_driveBackupToken);
  bool get isDriveBackupConfigured =>
      driveBackupEnabled && driveBackupUrl.isNotEmpty && _driveBackupToken.isNotEmpty;
  bool get hasAccountSession =>
      accountEmail.isNotEmpty && _accountSessionToken.isNotEmpty && _accountVaultKeyB64.isNotEmpty;
  bool get accountDirectoryConfigured => AccountDirectoryService.isConfigured;
  bool get hasAnySyncChannel =>
      isPcPaired || isDriveBackupConfigured || isCloudConfigured;

  SyncManager(this.repo);

  static String _mask(String s) {
    if (s.isEmpty) return '';
    if (s.length <= 8) return '••••••••';
    return '${s.substring(0, 4)}••••••••${s.substring(s.length - 4)}';
  }

  Future<void> init() async {
    final prefs = await SharedPreferences.getInstance();
    onboardingDone = prefs.getBool('ls_onboarding_done') ?? false;
    deviceId = prefs.getString('ls_device_id') ?? '';
    if (deviceId.isEmpty) {
      deviceId = LibraryRepository.createId('phone');
      await prefs.setString('ls_device_id', deviceId);
    }
    deviceName = prefs.getString('ls_device_name') ??
        'Android (${Platform.operatingSystemVersion.split(' ').first})';
    pcLanUrl = prefs.getString('ls_pc_lan_url') ?? '';
    geminiModel =
        prefs.getString('ls_gemini_model') ?? 'gemini-helium';
    customLang = prefs.getString('ls_custom_lang') ?? 'ar';
    defaultDisplayTrack = prefs.getString('ls_default_display_track') ?? 'original';
    autoTranslateOnImport = prefs.getBool('ls_auto_translate_on_import') ?? false;
    autoTranslateLang = prefs.getString('ls_auto_translate_lang') ?? 'en';
    lyricsEnginePolicy =
        prefs.getString('ls_lyrics_engine_policy') ?? LyricsEngine.policyNewOnly;
    protectManualLyrics = prefs.getBool('ls_protect_manual_lyrics') ?? true;
    cloudRepo = prefs.getString('ls_cloud_repo') ?? '';
    cloudBranch = prefs.getString('ls_cloud_branch') ?? 'main';
    cloudEnabled = prefs.getBool('ls_cloud_enabled') ?? false;
    driveBackupUrl = prefs.getString('ls_drive_backup_url') ?? '';
    driveBackupEnabled = prefs.getBool('ls_drive_backup_enabled') ?? false;
    accountEmail = prefs.getString('ls_acct_email') ?? '';
    accountName = prefs.getString('ls_acct_name') ?? '';
    lastSyncAt = prefs.getInt('ls_last_sync_at') ?? 0;
    statusMessage = prefs.getString('ls_last_status') ?? 'Ready to sync';

    _geminiApiKey = (await _secure.read(key: 'ls_gemini_key')) ?? '';
    _pcSyncToken = (await _secure.read(key: 'ls_pc_sync_token')) ?? '';
    _cloudToken = (await _secure.read(key: 'ls_cloud_token')) ?? '';
    _driveBackupToken = (await _secure.read(key: 'ls_drive_backup_token')) ?? '';
    _accountSessionToken = (await _secure.read(key: 'ls_acct_session')) ?? '';
    _accountVaultKeyB64 = (await _secure.read(key: 'ls_acct_vault_key')) ?? '';
    _accountVaultSaltB64 = (await _secure.read(key: 'ls_acct_vault_salt')) ?? '';

    repo.onLocalMutation = scheduleAutoSync;
    initialized = true;
    notifyListeners();

    _startPeriodicLoop();
    if (hasAnySyncChannel) {
      // Quiet boot sync: tries LAN first (2.5s timeout), Cloud DB (with Drive fallback) & GitHub!
      unawaited(syncAll(quiet: true));
    }
  }

  void _startPeriodicLoop() {
    _periodic?.cancel();
    _periodic = Timer.periodic(const Duration(minutes: 5), (_) {
      if (!busy && hasAnySyncChannel) {
        unawaited(syncAll(quiet: true));
      }
    });
  }

  void scheduleAutoSync({bool urgent = false}) {
    if (!hasAnySyncChannel) return;
    if (busy) {
      // Never drop changes made while another sync is in flight!
      _pendingResync = true;
      return;
    }
    final delayMs = urgent ? 300 : 1500;
    final targetDue = DateTime.now().millisecondsSinceEpoch + delayMs;
    // Keep an already-sooner scheduled sync instead of delaying it
    if (_debounce != null && _debounce!.isActive && _debounceDueAt > 0 && _debounceDueAt <= targetDue) {
      return;
    }
    _debounce?.cancel();
    _debounceDueAt = targetDue;
    _debounce = Timer(Duration(milliseconds: delayMs), () {
      _debounce = null;
      _debounceDueAt = 0;
      if (busy) {
        _pendingResync = true;
        return;
      }
      unawaited(syncAll(quiet: true));
    });
  }

  /// Flushes any queued local change immediately (e.g. when the app moves to background).
  Future<void> flushPendingSync() async {
    if (!hasAnySyncChannel) return;
    if (_debounce != null && _debounce!.isActive) {
      _debounce!.cancel();
      _debounce = null;
      _debounceDueAt = 0;
      if (busy) {
        _pendingResync = true;
        return;
      }
      await syncAll(quiet: true).catchError((_) => '');
    }
  }

  void _drainPendingResync() {
    if (!_pendingResync) return;
    _pendingResync = false;
    Timer(const Duration(milliseconds: 150), () {
      if (!busy && hasAnySyncChannel) {
        unawaited(syncAll(quiet: true));
      }
    });
  }

  Future<void> markOnboardingComplete() async {
    onboardingDone = true;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool('ls_onboarding_done', true);
    notifyListeners();
  }

  Future<void> saveLanguagePrefs({
    String? defaultTrack,
    bool? autoTranslate,
    String? targetLang,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    if (defaultTrack != null && defaultTrack.isNotEmpty) {
      defaultDisplayTrack = defaultTrack;
      await prefs.setString('ls_default_display_track', defaultDisplayTrack);
    }
    if (autoTranslate != null) {
      autoTranslateOnImport = autoTranslate;
      await prefs.setBool('ls_auto_translate_on_import', autoTranslateOnImport);
    }
    if (targetLang != null && targetLang.isNotEmpty) {
      autoTranslateLang = targetLang;
      await prefs.setString('ls_auto_translate_lang', autoTranslateLang);
    }
    notifyListeners();
  }

  Future<void> saveApiKey(String key, {String? model}) async {
    _geminiApiKey = key.trim();
    if (_geminiApiKey.isEmpty) {
      await _secure.delete(key: 'ls_gemini_key');
    } else {
      await _secure.write(key: 'ls_gemini_key', value: _geminiApiKey);
    }
    if (model != null && model.isNotEmpty) {
      geminiModel = model;
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString('ls_gemini_model', geminiModel);
    }
    notifyListeners();
    if (hasAccountSession) {
      unawaited(pushAccountVault().catchError((_) => ''));
    }
  }

  Future<void> _setStatus(String msg, {bool markTime = false}) async {
    statusMessage = msg;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('ls_last_status', msg);
    if (markTime) {
      lastSyncAt = DateTime.now().millisecondsSinceEpoch;
      await prefs.setInt('ls_last_sync_at', lastSyncAt);
    }
    notifyListeners();
  }

  static String normalizeBaseUrl(String raw) {
    var s = raw.trim().replaceAll(RegExp(r'/+$'), '');
    if (s.isEmpty) return '';
    if (!s.startsWith('http://') && !s.startsWith('https://')) {
      s = 'http://$s';
    }
    final uri = Uri.tryParse(s);
    if (uri != null && !uri.hasPort && uri.scheme == 'http') {
      return '${uri.scheme}://${uri.host}:4785';
    }
    return s;
  }

  /// Parses `lyricstage://pair?url=http%3A%2F%2F10.0.0.5%3A4785&urls=...&code=123456`
  static ({String url, List<String> urls, String code})? parsePairLink(String raw) {
    final uri = Uri.tryParse(raw.trim());
    if (uri == null || uri.scheme != 'lyricstage') return null;
    final primary = (uri.queryParameters['url'] ?? '').trim();
    final extraRaw = (uri.queryParameters['urls'] ?? '').trim();
    final code = (uri.queryParameters['code'] ?? '').trim();
    if (code.isEmpty) return null;
    final all = <String>[];
    if (primary.isNotEmpty) all.add(primary);
    if (extraRaw.isNotEmpty) {
      for (final part in extraRaw.split(',')) {
        final p = part.trim();
        if (p.isNotEmpty && !all.contains(p)) all.add(p);
      }
    }
    return (url: all.isNotEmpty ? all.first : '', urls: all, code: code);
  }

  /// Broadcasts a lightweight UDP discovery packet on port 4786 so the phone
  /// finds LyricStage PC automatically without typing an IP address.
  static Future<List<DiscoveredPc>> discoverPcOnLan({
    Duration timeout = const Duration(milliseconds: 2400),
  }) async {
    final found = <String, DiscoveredPc>{};
    RawDatagramSocket? sock;
    try {
      sock = await RawDatagramSocket.bind(InternetAddress.anyIPv4, 0);
      sock.broadcastEnabled = true;

      final payload = utf8.encode(discoveryMagic);
      final targets = <InternetAddress>{InternetAddress('255.255.255.255')};
      try {
        final ifaces = await NetworkInterface.list(
          type: InternetAddressType.IPv4,
          includeLoopback: false,
        );
        for (final iface in ifaces) {
          for (final addr in iface.addresses) {
            final parts = addr.address.split('.');
            if (parts.length == 4) {
              targets.add(InternetAddress('${parts[0]}.${parts[1]}.${parts[2]}.255'));
            }
          }
        }
      } catch (_) {}

      final sub = sock.listen((event) {
        if (event != RawSocketEvent.read) return;
        final dg = sock?.receive();
        if (dg == null) return;
        try {
          final j = jsonDecode(utf8.decode(dg.data)) as Map<String, dynamic>;
          if (j['app'] != 'LyricStage') return;
          final port = (j['port'] is num) ? (j['port'] as num).toInt() : 4785;
          final senderUrl = 'http://${dg.address.address}:$port';
          final rawUrls = ((j['lanUrls'] as List?) ?? const [])
              .map((e) => e.toString().trim())
              .where((e) => e.isNotEmpty)
              .toList();
          final urls = <String>[
            senderUrl,
            ...rawUrls.where((u) => u != senderUrl),
          ];
          found[senderUrl] = DiscoveredPc(
            deviceName: (j['deviceName'] ?? 'LyricStage PC').toString(),
            primaryUrl: senderUrl,
            lanUrls: urls,
            pairingActive: j['pairingActive'] == true,
            version: (j['version'] ?? '').toString(),
          );
        } catch (_) {}
      });

      // Send two discovery pulses 450ms apart for reliability on Wi-Fi
      for (final t in targets) {
        try {
          sock.send(payload, t, discoveryPort);
        } catch (_) {}
      }
      await Future.delayed(const Duration(milliseconds: 450));
      for (final t in targets) {
        try {
          sock.send(payload, t, discoveryPort);
        } catch (_) {}
      }
      await Future.delayed(timeout);
      await sub.cancel();
    } catch (_) {
      // Ignore if device blocks UDP broadcast
    } finally {
      sock?.close();
    }
    return found.values.toList();
  }

  /// Decodes a PC-generated PIN-encrypted `ls-setup-v1:...` cloud setup code.
  static Future<Map<String, dynamic>> decodeEncryptedSetupCode(
    String rawCode,
    String pin,
  ) async {
    final s = rawCode.trim();
    if (!s.startsWith(setupCodePrefix)) {
      throw Exception('Invalid setup code (must start with "$setupCodePrefix").');
    }
    final cleanB64 =
        base64Url.normalize(s.substring(setupCodePrefix.length).replaceAll(RegExp(r'\s+'), ''));
    Map<String, dynamic> env;
    try {
      env = Map<String, dynamic>.from(
        jsonDecode(utf8.decode(base64Url.decode(cleanB64))) as Map,
      );
    } catch (_) {
      throw Exception('Corrupted setup code — make sure you copied the full text.');
    }
    return CryptoVault.decryptEnvelope(env, pin.trim());
  }

  /// Configures Private GitHub Cloud Sync + Gemini API key in one step using an
  /// encrypted PC setup code — works even when Wi-Fi blocks direct LAN pairing!
  Future<String> applyEncryptedSetupCode({
    required String setupCode,
    required String pin,
  }) async {
    final cleanPin = pin.trim();
    if (cleanPin.length < 4) {
      throw Exception('Enter the PIN shown on your PC (at least 4 characters).');
    }
    busy = true;
    await _setStatus('Unlocking encrypted setup code…');
    try {
      final cfg = await decodeEncryptedSetupCode(setupCode, cleanPin);
      await _applyPcConfig(cfg);
      await markOnboardingComplete();
      busy = false;
      if (isDriveBackupConfigured || isCloudConfigured) {
        final res = await syncAll();
        return 'Setup complete! $res';
      }
      const msg = 'API key & settings imported from PC setup code!';
      await _setStatus(msg, markTime: true);
      return msg;
    } catch (e) {
      busy = false;
      await _setStatus('Setup code failed: $e');
      rethrow;
    }
  }

  /// First-use PC pairing handshake: tries all candidate PC LAN URLs, exchanges 6-digit code
  /// for permanent syncToken, Gemini API key, private GitHub cloud config, and runs full LAN sync!
  Future<String> pairWithPc({
    required String rawUrl,
    List<String> extraUrls = const [],
    required String code,
  }) async {
    final candidates = <String>[];
    for (final u in [rawUrl, ...extraUrls]) {
      final norm = normalizeBaseUrl(u);
      if (norm.isNotEmpty && !candidates.contains(norm)) candidates.add(norm);
    }
    if (candidates.isEmpty) {
      throw Exception('Enter your PC Wi-Fi address or tap "Find PC on Wi-Fi".');
    }
    final cleanCode = code.replaceAll(RegExp(r'\D'), '');
    if (cleanCode.length != 6) {
      throw Exception('Enter the 6-digit pairing code shown on your PC.');
    }

    busy = true;
    await _setStatus('Pairing with PC…');
    try {
      String? connectedBase;
      Map<String, dynamic>? body;
      String? lastNetErr;

      for (var i = 0; i < candidates.length; i++) {
        final base = candidates[i];
        if (candidates.length > 1) {
          await _setStatus('Trying PC (${i + 1}/${candidates.length}): $base…');
        }
        try {
          final res = await http
              .post(
                Uri.parse('$base/api/sync/pair/redeem'),
                headers: {'Content-Type': 'application/json'},
                body: jsonEncode({
                  'code': cleanCode,
                  'deviceId': deviceId,
                  'deviceName': deviceName,
                }),
              )
              .timeout(Duration(seconds: candidates.length > 1 ? 6 : 10));
          final parsed = jsonDecode(res.body) as Map<String, dynamic>;
          if (res.statusCode == 401 || parsed['code'] == 'PAIR_INVALID' || parsed['code'] == 'PAIR_EXPIRED') {
            throw Exception(parsed['error'] ?? 'Invalid or expired 6-digit pairing code.');
          }
          if (res.statusCode != 200 || parsed['ok'] != true) {
            throw Exception(parsed['error'] ?? 'Pairing failed (HTTP ${res.statusCode}).');
          }
          connectedBase = base;
          body = parsed;
          break;
        } catch (e) {
          final msg = e.toString().replaceFirst('Exception: ', '');
          if (msg.toLowerCase().contains('invalid') || msg.toLowerCase().contains('expired')) {
            rethrow;
          }
          lastNetErr = '$base → $msg';
        }
      }

      if (connectedBase == null || body == null) {
        throw Exception(
          'Could not reach PC on Wi-Fi (${lastNetErr ?? candidates.join(', ')}). '
          'Check: (1) phone & PC on the same Wi-Fi/hotspot, (2) run "Allow Windows Firewall (LAN Sync).bat" on PC, '
          'or use the encrypted Cloud Setup Code tab instead.',
        );
      }

      _pcSyncToken = (body['syncToken'] ?? '').toString();
      pcLanUrl = connectedBase;
      await _secure.write(key: 'ls_pc_sync_token', value: _pcSyncToken);
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString('ls_pc_lan_url', pcLanUrl);

      final cfg = body['config'] is Map
          ? Map<String, dynamic>.from(body['config'] as Map)
          : const <String, dynamic>{};
      await _applyPcConfig(cfg);
      await markOnboardingComplete();
      busy = false;
      final syncSummary = await syncWithPcLan();
      return 'Paired ($connectedBase) & synced! $syncSummary';
    } catch (e) {
      busy = false;
      await _setStatus('Pairing failed: $e');
      rethrow;
    }
  }

  Future<void> _applyPcConfig(Map<String, dynamic> cfg) async {
    final prefs = await SharedPreferences.getInstance();
    final key = (cfg['apiKey'] ?? '').toString().trim();
    if (key.isNotEmpty) {
      _geminiApiKey = key;
      await _secure.write(key: 'ls_gemini_key', value: key);
    }
    final m = (cfg['model'] ?? '').toString().trim();
    if (m.isNotEmpty) {
      geminiModel = m;
      await prefs.setString('ls_gemini_model', m);
    }
    final lang = (cfg['customLang'] ?? '').toString().trim();
    if (lang.isNotEmpty) {
      customLang = lang;
      await prefs.setString('ls_custom_lang', lang);
    }
    if (cfg['cloudSync'] is Map) {
      final cs = Map<String, dynamic>.from(cfg['cloudSync'] as Map);
      final r = (cs['repo'] ?? '').toString().trim();
      final tok = (cs['token'] ?? '').toString().trim();
      if (r.isNotEmpty && tok.isNotEmpty) {
        cloudRepo = r;
        cloudBranch = (cs['branch'] ?? 'main').toString().trim();
        cloudEnabled = cs['enabled'] != false;
        _cloudToken = tok;
        await _secure.write(key: 'ls_cloud_token', value: tok);
        await prefs.setString('ls_cloud_repo', cloudRepo);
        await prefs.setString('ls_cloud_branch', cloudBranch);
        await prefs.setBool('ls_cloud_enabled', cloudEnabled);
      }
    }
    if (cfg['driveBackup'] is Map) {
      final dr = Map<String, dynamic>.from(cfg['driveBackup'] as Map);
      final u = (dr['url'] ?? '').toString().trim();
      final tok = (dr['token'] ?? '').toString().trim();
      if (u.startsWith('https://') && tok.isNotEmpty) {
        driveBackupUrl = u;
        driveBackupEnabled = dr['enabled'] != false;
        _driveBackupToken = tok;
        await _secure.write(key: 'ls_drive_backup_token', value: tok);
        await prefs.setString('ls_drive_backup_url', driveBackupUrl);
        await prefs.setBool('ls_drive_backup_enabled', driveBackupEnabled);
      }
    }
    notifyListeners();
  }

  Future<void> unpairPc() async {
    pcLanUrl = '';
    _pcSyncToken = '';
    await _secure.delete(key: 'ls_pc_sync_token');
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove('ls_pc_lan_url');
    notifyListeners();
  }

  /// Bidirectional PC <-> Phone LAN sync (library JSON + API key refresh + MP3 transfer both ways!)
  Future<String> syncWithPcLan({bool shortTimeout = false}) async {
    if (!isPcPaired) throw Exception('Pair with your PC first.');
    busy = true;
    await _setStatus('Syncing with PC over Wi-Fi…');
    try {
      final headers = {
        'Content-Type': 'application/json',
        'X-LyricStage-Token': _pcSyncToken,
      };
      final timeout = Duration(seconds: shortTimeout ? 3 : 15);

      // 1) Pull latest Gemini API key & Cloud Sync config from PC
      try {
        final cfgRes = await http
            .get(Uri.parse('$pcLanUrl/api/sync/config'), headers: headers)
            .timeout(timeout);
        if (cfgRes.statusCode == 200) {
          final cj = jsonDecode(cfgRes.body) as Map<String, dynamic>;
          if (cj['config'] is Map) {
            await _applyPcConfig(Map<String, dynamic>.from(cj['config'] as Map));
          }
        }
      } catch (_) {}

      // 2) Exchange full LWW manifest + audio inventory
      final snap =
          repo.buildPortableSnapshot(deviceId: deviceId, deviceName: deviceName);
      final exRes = await http
          .post(
            Uri.parse('$pcLanUrl/api/sync/exchange'),
            headers: headers,
            body: jsonEncode({
              ...snap,
              'audioInventory': repo.buildAudioInventory(),
            }),
          )
          .timeout(Duration(seconds: shortTimeout ? 4 : 25));

      if (exRes.statusCode == 401) {
        throw Exception('PC rejected sync token — re-pair with a fresh 6-digit code.');
      }
      if (exRes.statusCode != 200) {
        throw Exception('PC LAN sync failed (HTTP ${exRes.statusCode}).');
      }
      final data = jsonDecode(exRes.body) as Map<String, dynamic>;
      final merged = await repo.mergeRemoteSnapshot(
        Map<String, dynamic>.from(data['snapshot'] as Map),
      );

      // 3) Download missing MP3/M4A audio from PC -> Phone (Suno, local & YouTube audio!)
      var dlAudio = 0;
      final avail = (data['availableAudioOnServer'] as List?) ?? const [];
      for (final item in avail) {
        if (item is! Map) continue;
        final sid = item['id'].toString();
        final ext = (item['ext'] ?? '.mp3').toString();
        final mime = LibraryRepository.mimeTypeForExt(ext);
        await _setStatus('Importing audio from PC (${dlAudio + 1}/${avail.length})…');
        try {
          final ar = await http
              .get(Uri.parse('$pcLanUrl/api/sync/songs/$sid/audio'), headers: headers)
              .timeout(const Duration(seconds: 60));
          if (ar.statusCode == 200 && ar.bodyBytes.isNotEmpty) {
            final saved =
                await repo.saveLocalAudioBytes(sid, ar.bodyBytes, ext: ext, mime: mime);
            if (saved != null) {
              final f = repo.getAudioFile(saved);
              if (f != null) {
                await MediaImporter.exportSongAudioToMusicFolder(saved, f,
                    extOverride: ext, mimeOverride: mime);
              }
            }
            dlAudio++;
          }
        } catch (_) {}
      }

      // 4) Upload phone-only audio (local, Suno, AND downloaded YouTube audio) from Phone -> PC
      var ulAudio = 0;
      final missingOnSrv = (data['missingAudioOnServer'] as List?) ?? const [];
      for (final rawId in missingOnSrv) {
        final sid = rawId.toString();
        final song = repo.getById(sid);
        if (song == null) continue;
        final file = repo.getAudioFile(song);
        if (file == null) continue;
        await _setStatus('Sending audio to PC (${ulAudio + 1}/${missingOnSrv.length})…');
        try {
          final req = http.MultipartRequest(
            'POST',
            Uri.parse('$pcLanUrl/api/sync/songs/$sid/audio'),
          )
            ..headers['X-LyricStage-Token'] = _pcSyncToken
            ..files.add(await http.MultipartFile.fromPath('audio', file.path));
          final sr = await req.send().timeout(const Duration(seconds: 60));
          if (sr.statusCode == 200) ulAudio++;
        } catch (_) {}
      }

      // 5) Download missing covers PC -> Phone
      final availCov = (data['availableCoversOnServer'] as List?) ?? const [];
      for (final item in availCov) {
        if (item is! Map) continue;
        final sid = item['id'].toString();
        final ext = (item['ext'] ?? '.jpg').toString();
        try {
          final cr = await http
              .get(Uri.parse('$pcLanUrl/api/sync/songs/$sid/cover'), headers: headers)
              .timeout(const Duration(seconds: 15));
          if (cr.statusCode == 200 && cr.bodyBytes.isNotEmpty) {
            await repo.saveLocalCoverBytes(sid, cr.bodyBytes, ext: ext);
          }
        } catch (_) {}
      }

      final msg =
          'PC LAN ✓  +${merged.added} ~${merged.updated} -${merged.deleted} · ↓$dlAudio ↑$ulAudio MP3';
      await _setStatus(msg, markTime: true);
      return msg;
    } finally {
      busy = false;
      notifyListeners();
      _drainPendingResync();
    }
  }

  Map<String, String> _ghHeaders(String token) => {
        'Authorization': 'Bearer $token',
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'LyricStage-Android/2.1.0',
        'X-GitHub-Api-Version': '2022-11-28',
      };

  /// Configure always-on Private GitHub Cloud Sync (auto-creates private repo if 404,
  /// HARD REFUSES any public repository!).
  Future<String> setupCloudSync({
    required String repoFullName,
    required String token,
    bool createIfMissing = true,
  }) async {
    final clean = repoFullName
        .trim()
        .replaceAll(RegExp(r'^https?://github\.com/', caseSensitive: false), '')
        .replaceAll(RegExp(r'\.git$', caseSensitive: false), '');
    final tok = token.trim().isNotEmpty ? token.trim() : _cloudToken;
    if (!RegExp(r'^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$').hasMatch(clean)) {
      throw Exception('Use "owner/repo" format (e.g. username/lyricstage-sync).');
    }
    if (tok.isEmpty) throw Exception('Enter a GitHub PAT with "repo" scope.');

    busy = true;
    await _setStatus('Checking private GitHub repo…');
    try {
      final check = await http
          .get(Uri.parse('https://api.github.com/repos/$clean'),
              headers: _ghHeaders(tok))
          .timeout(const Duration(seconds: 15));

      String branch = 'main';
      String fullName = clean;
      if (check.statusCode == 200) {
        final j = jsonDecode(check.body) as Map<String, dynamic>;
        if (j['private'] != true) {
          throw Exception(
              'Refusing to sync to PUBLIC repo "$clean". Use a PRIVATE repository only.');
        }
        fullName = (j['full_name'] ?? clean).toString();
        branch = (j['default_branch'] ?? 'main').toString();
      } else if (check.statusCode == 404 && createIfMissing) {
        final nameOnly = clean.split('/').last;
        final cr = await http
            .post(
              Uri.parse('https://api.github.com/user/repos'),
              headers: {..._ghHeaders(tok), 'Content-Type': 'application/json'},
              body: jsonEncode({
                'name': nameOnly,
                'description':
                    'LyricStage private library sync vault (JSON only — no MP3s)',
                'private': true,
                'auto_init': true,
              }),
            )
            .timeout(const Duration(seconds: 20));
        if (cr.statusCode < 200 || cr.statusCode >= 300) {
          throw Exception('Could not create private repo (HTTP ${cr.statusCode}).');
        }
        final j = jsonDecode(cr.body) as Map<String, dynamic>;
        if (j['private'] != true) {
          throw Exception('Created repo was not private — aborting.');
        }
        fullName = (j['full_name'] ?? clean).toString();
        branch = (j['default_branch'] ?? 'main').toString();
      } else {
        throw Exception('GitHub returned HTTP ${check.statusCode}. Check token & repo.');
      }

      cloudRepo = fullName;
      cloudBranch = branch;
      cloudEnabled = true;
      _cloudToken = tok;
      await _secure.write(key: 'ls_cloud_token', value: tok);
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString('ls_cloud_repo', cloudRepo);
      await prefs.setString('ls_cloud_branch', cloudBranch);
      await prefs.setBool('ls_cloud_enabled', true);
      await markOnboardingComplete();
      busy = false;
      if (hasAccountSession) {
        unawaited(pushAccountVault().catchError((_) => ''));
      }
      return await syncWithGitHubCloud();
    } catch (e) {
      busy = false;
      await _setStatus('Cloud setup error: $e');
      rethrow;
    }
  }

  Future<({bool exists, String? sha, Map<String, dynamic>? data})>
      _readGhJson(String filePath) async {
    final res = await http
        .get(
          Uri.parse(
            'https://api.github.com/repos/$cloudRepo/contents/${Uri.encodeComponent(filePath)}?ref=${Uri.encodeComponent(cloudBranch)}',
          ),
          headers: _ghHeaders(_cloudToken),
        )
        .timeout(const Duration(seconds: 20));
    if (res.statusCode == 404) {
      return (exists: false, sha: null, data: null);
    }
    if (res.statusCode != 200) {
      throw Exception('GitHub read failed (HTTP ${res.statusCode}).');
    }
    final j = jsonDecode(res.body) as Map<String, dynamic>;
    String raw = '';
    if (j['content'] != null && j['content'].toString().isNotEmpty) {
      raw = utf8.decode(
          base64Decode(j['content'].toString().replaceAll(RegExp(r'\s+'), '')));
    } else if (j['git_url'] != null) {
      final br = await http
          .get(Uri.parse(j['git_url'].toString()),
              headers: _ghHeaders(_cloudToken))
          .timeout(const Duration(seconds: 25));
      if (br.statusCode == 200) {
        final bj = jsonDecode(br.body) as Map<String, dynamic>;
        raw = utf8.decode(base64Decode(
            (bj['content'] ?? '').toString().replaceAll(RegExp(r'\s+'), '')));
      }
    }
    return (
      exists: true,
      sha: j['sha']?.toString(),
      data: raw.isNotEmpty
          ? Map<String, dynamic>.from(jsonDecode(raw) as Map)
          : null,
    );
  }

  /// Bidirectional Cloud Sync with Private GitHub Repo (NO PC needed, ZERO MP3s in Git!).
  Future<String> syncWithGitHubCloud() async {
    if (!isCloudConfigured) throw Exception('Cloud Sync is not configured.');
    busy = true;
    await _setStatus('Syncing with private cloud…');
    try {
      // Safety verify repo is still PRIVATE
      final check = await http
          .get(Uri.parse('https://api.github.com/repos/$cloudRepo'),
              headers: _ghHeaders(_cloudToken))
          .timeout(const Duration(seconds: 12));
      if (check.statusCode != 200) {
        throw Exception('Could not reach private repo (HTTP ${check.statusCode}).');
      }
      final rj = jsonDecode(check.body) as Map<String, dynamic>;
      if (rj['private'] != true) {
        throw Exception('Blocked: "$cloudRepo" is NOT private!');
      }

      var merged = const MergeResult(changed: false, added: 0, updated: 0, deleted: 0);
      var pushed = false;

      for (var attempt = 0; attempt < 2; attempt++) {
        final remote = await _readGhJson(_syncFile);
        final remoteCore = remote.data != null
            ? jsonEncode({
                'songs': remote.data!['songs'] ?? [],
                'playlists': remote.data!['playlists'] ?? [],
                'deletedSongs': remote.data!['deletedSongs'] ?? {},
                'deletedPlaylists': remote.data!['deletedPlaylists'] ?? {},
              })
            : '';

        if (remote.exists && remote.data != null) {
          merged = await repo.mergeRemoteSnapshot(remote.data!);
        }

        final localSnap = repo.buildPortableSnapshot(
          deviceId: deviceId,
          deviceName: deviceName,
        );
        final localCore = jsonEncode({
          'songs': localSnap['songs'],
          'playlists': localSnap['playlists'],
          'deletedSongs': localSnap['deletedSongs'],
          'deletedPlaylists': localSnap['deletedPlaylists'],
        });

        if (!remote.exists || localCore != remoteCore) {
          final putBody = {
            'message':
                'sync($deviceName): ${(localSnap['songs'] as List).length} tracks',
            'content': base64Encode(utf8.encode(jsonEncode(localSnap))),
            'branch': cloudBranch,
            if (remote.sha != null) 'sha': remote.sha,
          };
          final putRes = await http
              .put(
                Uri.parse(
                    'https://api.github.com/repos/$cloudRepo/contents/$_syncFile'),
                headers: {
                  ..._ghHeaders(_cloudToken),
                  'Content-Type': 'application/json',
                },
                body: jsonEncode(putBody),
              )
              .timeout(const Duration(seconds: 25));
          if (putRes.statusCode == 409 && attempt == 0) continue;
          if (putRes.statusCode < 200 || putRes.statusCode >= 300) {
            throw Exception('Cloud write failed (HTTP ${putRes.statusCode}).');
          }
          pushed = true;
        }
        break;
      }

      // Background-hydrate Suno MP3s directly from Suno CDN (so they play offline!)
      unawaited(_hydrateSunoTracksInBackground());

      final msg =
          'Cloud ✓  +${merged.added} ~${merged.updated} -${merged.deleted}${pushed ? ' (pushed)' : ''}';
      await _setStatus(msg, markTime: true);
      return msg;
    } finally {
      busy = false;
      notifyListeners();
      _drainPendingResync();
    }
  }

  Future<void> _hydrateSunoTracksInBackground() async {
    if (_hydrating) return;
    _hydrating = true;
    try {
      for (final s in List.of(repo.songs)) {
        // Always cache cover art / thumbnail photos locally (even when Suno CDN returns 403)
        if (repo.getCoverFile(s) == null) {
          await MediaImporter.ensureCoverCached(s, repo).catchError((_) => null);
        }
        if (s.source == 'suno' && !repo.hasLocalAudio(s)) {
          await MediaImporter.ensureSunoAudioCached(
            s,
            repo,
            fetchFromCloud: tryDownloadAudioFromCloudOrDrive,
            fetchFromPc: tryDownloadAudioFromPcLan,
          ).catchError((_) => null);
        } else if (s.isYouTube && !repo.hasLocalAudio(s)) {
          // Auto-download YouTube audio (checks Cloud DB -> on-device yt-dlp -> PC -> direct YouTube!)
          await MediaImporter.downloadAudioForExistingYouTubeSong(
            song: s,
            repo: repo,
            autoTreatIfNoLyrics: false,
            fetchFromCloud: tryDownloadAudioFromCloudOrDrive,
            fetchFromPc: tryDownloadAudioFromPcLan,
          ).catchError((_) => (song: s, musicPath: ''));
        }
      }
    } finally {
      _hydrating = false;
    }
  }

  /// Decrypt AES-256-GCM encrypted Gemini key from `vault.enc.json` (no PC needed!)
  Future<void> unlockCloudKeyVault(String passphrase) async {
    if (!isCloudConfigured) throw Exception('Configure Private Cloud Sync first.');
    final file = await _readGhJson(_vaultFile);
    if (!file.exists || file.data == null) {
      throw Exception('No vault.enc.json found in $cloudRepo. Encrypt your key from PC Settings first.');
    }
    final clear = await CryptoVault.decryptEnvelope(file.data!, passphrase);
    final key = (clear['apiKey'] ?? '').toString().trim();
    if (key.isEmpty) throw Exception('Vault contained no API key.');
    await _applyPcConfig(clear);
    await saveApiKey(key, model: clear['model']?.toString());
  }

  Future<void> pushCloudKeyVault(String passphrase) async {
    if (!isCloudConfigured) throw Exception('Configure Private Cloud Sync first.');
    if (_geminiApiKey.isEmpty) throw Exception('No Gemini API key saved on device.');
    final env = await CryptoVault.encryptEnvelope({
      'apiKey': _geminiApiKey,
      'model': geminiModel,
      'customLang': customLang,
      'exportedFrom': deviceName,
      if (driveBackupUrl.isNotEmpty && _driveBackupToken.isNotEmpty)
        'driveBackup': {
          'enabled': driveBackupEnabled,
          'url': driveBackupUrl,
          'token': _driveBackupToken,
        },
    }, passphrase);
    final existing = await _readGhJson(_vaultFile);
    final res = await http.put(
      Uri.parse('https://api.github.com/repos/$cloudRepo/contents/$_vaultFile'),
      headers: {..._ghHeaders(_cloudToken), 'Content-Type': 'application/json'},
      body: jsonEncode({
        'message': 'vault: update AES-256-GCM encrypted key envelope',
        'content': base64Encode(utf8.encode(jsonEncode(env))),
        'branch': cloudBranch,
        if (existing.sha != null) 'sha': existing.sha,
      }),
    );
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw Exception('Could not save vault (HTTP ${res.statusCode}).');
    }
  }

  /// Fast single-song lookup from Google Drive Backup.
  /// Also mirrors any downloaded MP3 directly into public `Music/LyricStage/`.
  Future<File?> tryDownloadAudioFromCloudOrDrive(SongRecord song) async {
    if (isDriveBackupConfigured) {
      try {
        final uri = Uri.parse(driveBackupUrl).replace(queryParameters: {
          'action': 'download_media',
          'songId': song.id,
          'kind': 'audio',
          'token': _driveBackupToken,
        });
        final dr = await http.get(uri).timeout(const Duration(seconds: 60));
        if (dr.statusCode == 200) {
          final dj = jsonDecode(dr.body);
          if (dj is Map && dj['ok'] == true && dj['dataB64'] != null) {
            final bytes = base64Decode(dj['dataB64'].toString());
            if (bytes.length >= 1024 && isValidAudioBytes(bytes)) {
              final rawExt = (dj['ext'] ?? '.mp3').toString().toLowerCase();
              final ext = rawExt.startsWith('.') ? rawExt : '.$rawExt';
              final mime = LibraryRepository.mimeTypeForExt(ext);
              final saved = await repo.saveLocalAudioBytes(
                song.id,
                bytes,
                ext: ext,
                mime: mime,
                audioSource: 'drive-backup',
              );
              if (saved != null) {
                final f = repo.getAudioFile(saved);
                if (f != null) {
                  await MediaImporter.exportSongAudioToMusicFolder(saved, f,
                      extOverride: ext, mimeOverride: mime);
                }
                return f;
              }
            }
          }
        }
      } catch (_) {}
    }
    return null;
  }

  /// On-demand fallback via paired LyricStage PC on LAN (`POST /api/sync/fetch-audio`).
  /// If the phone's direct download is blocked, the paired PC downloads via its own
  /// yt-dlp / Suno extractor and streams the verified audio file straight back.
  Future<File?> tryDownloadAudioFromPcLan(SongRecord song) async {
    if (!isPcPaired || _pcSyncToken.isEmpty) return null;
    final base = pcLanUrl.trim();
    if (base.isEmpty) return null;
    try {
      final uri = Uri.parse('${normalizeBaseUrl(base)}/api/sync/fetch-audio');
      final res = await http
          .post(
            uri,
            headers: {
              'Authorization': 'Bearer $_pcSyncToken',
              'Content-Type': 'application/json',
            },
            body: jsonEncode({
              'songId': song.id,
              'source': song.source,
              'youtubeId': song.youtubeId,
              'url': song.sourceUrl,
            }),
          )
          .timeout(const Duration(seconds: 75));
      if (res.statusCode == 200 &&
          res.bodyBytes.length >= 4096 &&
          isValidAudioBytes(res.bodyBytes)) {
        final hdrExt =
            (res.headers['x-lyricstage-ext'] ?? '').trim().toLowerCase();
        final ct = (res.headers['content-type'] ?? '').toLowerCase();
        final ext = (hdrExt.startsWith('.') && hdrExt.length >= 3)
            ? hdrExt
            : (ct.contains('mp4') || ct.contains('m4a') ? '.m4a' : '.mp3');
        final mime = LibraryRepository.mimeTypeForExt(ext);
        final saved = await repo.saveLocalAudioBytes(
          song.id,
          res.bodyBytes,
          ext: ext,
          mime: mime,
          audioSource: 'pc-lan',
        );
        if (saved != null) {
          final f = repo.getAudioFile(saved);
          if (f != null) {
            await MediaImporter.exportSongAudioToMusicFolder(saved, f,
                extOverride: ext, mimeOverride: mime);
          }
          return f;
        }
      }
    } catch (_) {}
    return null;
  }

  // ---------------------------------------------------------------------------
  // Backup Plan: Google Drive Apps Script Web App Folder Sync
  // ---------------------------------------------------------------------------

  Future<String> setupDriveBackup({
    required String url,
    required String token,
    bool enabled = true,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    if (!enabled) {
      driveBackupEnabled = false;
      await prefs.setBool('ls_drive_backup_enabled', false);
      await _setStatus('Drive backup paused.');
      return 'Google Drive backup paused.';
    }
    final cleanUrl = url.trim();
    final tok = token.trim().isNotEmpty ? token.trim() : _driveBackupToken;
    if (!cleanUrl.startsWith('https://')) {
      throw Exception('Enter your Google Apps Script Web App URL (https://script.google.com/...).');
    }
    if (tok.isEmpty) {
      throw Exception('Enter the secret token configured in your Apps Script.');
    }
    driveBackupUrl = cleanUrl;
    driveBackupEnabled = true;
    _driveBackupToken = tok;
    await _secure.write(key: 'ls_drive_backup_token', value: tok);
    await prefs.setString('ls_drive_backup_url', driveBackupUrl);
    await prefs.setBool('ls_drive_backup_enabled', true);
    notifyListeners();
    if (hasAccountSession) {
      unawaited(pushAccountVault().catchError((_) => ''));
    }
    return await syncWithDriveBackup();
  }

  Future<String> syncWithDriveBackup() async {
    if (!isDriveBackupConfigured) {
      throw Exception('Google Drive backup is not configured.');
    }
    busy = true;
    await _setStatus('Syncing with Google Drive backup…');
    try {
      final readUri = Uri.parse(driveBackupUrl).replace(queryParameters: {
        'action': 'read_snapshot',
        'token': _driveBackupToken,
      });
      final rr = await http.get(readUri).timeout(const Duration(seconds: 30));
      if (rr.statusCode != 200) {
        throw Exception('Drive backup HTTP ${rr.statusCode}');
      }
      final rj = jsonDecode(rr.body) as Map<String, dynamic>;
      if (rj['ok'] != true) {
        throw Exception(rj['error'] ?? 'Drive backup rejected token.');
      }

      var merged = const MergeResult(changed: false, added: 0, updated: 0, deleted: 0);
      if (rj['exists'] == true && rj['snapshot'] is Map) {
        merged = await repo.mergeRemoteSnapshot(
            Map<String, dynamic>.from(rj['snapshot'] as Map));
      }

      final remoteMedia = (rj['media'] is Map)
          ? Map<String, dynamic>.from(rj['media'] as Map)
          : const <String, dynamic>{};
      var dlAudio = 0;
      var ulAudio = 0;

      for (final s in List.of(repo.songs)) {
        final rm = remoteMedia[s.id] is Map ? remoteMedia[s.id] as Map : const {};
        final hasLocal = repo.hasLocalAudio(s);
        if (!hasLocal && rm['hasAudio'] == true) {
          try {
            final dq = Uri.parse(driveBackupUrl).replace(queryParameters: {
              'action': 'download_media',
              'songId': s.id,
              'kind': 'audio',
              'token': _driveBackupToken,
            });
            final dr = await http.get(dq).timeout(const Duration(seconds: 60));
            final dj = jsonDecode(dr.body);
            if (dj is Map && dj['ok'] == true && dj['dataB64'] != null) {
              final bytes = base64Decode(dj['dataB64'].toString());
              if (bytes.length >= 1024 && isValidAudioBytes(bytes)) {
                final rawExt = (dj['ext'] ?? '.mp3').toString().toLowerCase();
                final ext = rawExt.startsWith('.') ? rawExt : '.$rawExt';
                final mime = LibraryRepository.mimeTypeForExt(ext);
                final saved = await repo.saveLocalAudioBytes(
                  s.id,
                  bytes,
                  ext: ext,
                  mime: mime,
                  audioSource: 'drive-backup',
                );
                if (saved != null) {
                  final f = repo.getAudioFile(saved);
                  if (f != null) {
                    await MediaImporter.exportSongAudioToMusicFolder(saved, f,
                        extOverride: ext, mimeOverride: mime);
                  }
                }
                dlAudio++;
              }
            }
          } catch (_) {}
        } else if (hasLocal && rm['hasAudio'] != true) {
          final f = repo.getAudioFile(s);
          if (f != null && await f.length() <= 20 * 1024 * 1024) {
            try {
              final dot = s.localAudioFile.lastIndexOf('.');
              final ext = dot >= 0 ? s.localAudioFile.substring(dot) : '.mp3';
              final ur = await http
                  .post(
                    Uri.parse(driveBackupUrl),
                    headers: {'Content-Type': 'application/json'},
                    body: jsonEncode({
                      'action': 'upload_media',
                      'token': _driveBackupToken,
                      'songId': s.id,
                      'kind': 'audio',
                      'ext': ext,
                      'mimeType': LibraryRepository.mimeTypeForExt(ext),
                      'dataB64': base64Encode(await f.readAsBytes()),
                    }),
                  )
                  .timeout(const Duration(seconds: 90));
              final uj = jsonDecode(ur.body);
              if (uj is Map && uj['ok'] == true) ulAudio++;
            } catch (_) {}
          }
        }
      }

      await http
          .post(
            Uri.parse(driveBackupUrl),
            headers: {'Content-Type': 'application/json'},
            body: jsonEncode({
              'action': 'write_snapshot',
              'token': _driveBackupToken,
              'snapshot': repo.buildPortableSnapshot(
                deviceId: deviceId,
                deviceName: deviceName,
              ),
            }),
          )
          .timeout(const Duration(seconds: 30));

      final msg =
          'Drive ✓  +${merged.added} ~${merged.updated} -${merged.deleted} · ↓$dlAudio ↑$ulAudio MP3';
      await _setStatus(msg, markTime: true);
      return msg;
    } finally {
      busy = false;
      notifyListeners();
      _drainPendingResync();
    }
  }

  /// Auto-recovers when the PC's Wi-Fi IP changed (DHCP lease renewal):
  /// broadcasts a fast UDP discovery packet, verifies our saved sync token against
  /// any responding PC URLs, and updates `pcLanUrl` seamlessly if found!
  Future<bool> ensurePcReachable({Duration timeout = const Duration(seconds: 2)}) async {
    if (!isPcPaired) return false;
    final current = pcLanUrl.trim().replaceAll(RegExp(r'/+$'), '');
    if (current.isNotEmpty) {
      try {
        final ping = await http.get(
          Uri.parse('$current/api/sync/remote/state'),
          headers: {'X-LyricStage-Token': _pcSyncToken},
        ).timeout(timeout);
        if (ping.statusCode == 200) return true;
      } catch (_) {
        // Stale IP or unreachable — fall through to LAN auto-rediscovery!
      }
    }

    final found = await discoverPcOnLan(timeout: const Duration(milliseconds: 1800));
    final candidates = <String>[];
    for (final pc in found) {
      for (final u in [pc.primaryUrl, ...pc.lanUrls]) {
        final norm = normalizeBaseUrl(u);
        if (norm.isNotEmpty && norm != current && !candidates.contains(norm)) {
          candidates.add(norm);
        }
      }
    }

    for (final base in candidates) {
      try {
        final res = await http.get(
          Uri.parse('$base/api/sync/remote/state'),
          headers: {'X-LyricStage-Token': _pcSyncToken},
        ).timeout(const Duration(seconds: 2));
        if (res.statusCode == 200) {
          pcLanUrl = base;
          final prefs = await SharedPreferences.getInstance();
          await prefs.setString('ls_pc_lan_url', pcLanUrl);
          notifyListeners();
          return true;
        }
      } catch (_) {}
    }
    return false;
  }

  /// Fetches the paired PC's live playback state for Remote Control & 1-Tap Handoff.
  /// Automatically recovers via LAN UDP discovery if the PC's Wi-Fi IP changed!
  Future<({String deviceName, bool hasFfmpeg, int sseClients, Map<String, dynamic>? state})>
      fetchPcRemoteState({Duration timeout = const Duration(seconds: 3)}) async {
    if (!isPcPaired) {
      throw Exception('PC is not paired yet. Pair your PC in the Sync tab first.');
    }

    Future<http.Response> doGet(String base) => http.get(
          Uri.parse('$base/api/sync/remote/state'),
          headers: {
            'X-LyricStage-Token': _pcSyncToken,
            'Accept': 'application/json',
          },
        ).timeout(timeout);

    http.Response res;
    try {
      res = await doGet(pcLanUrl);
    } catch (_) {
      final recovered = await ensurePcReachable(timeout: const Duration(seconds: 2));
      if (!recovered) {
        throw Exception(
          'PC unreachable on Wi-Fi ($pcLanUrl). Make sure LyricStage is open on your PC and both devices are on the same Wi-Fi.',
        );
      }
      res = await doGet(pcLanUrl);
    }

    if (res.statusCode == 401) {
      throw Exception('PC pairing expired — re-pair with a fresh 6-digit code in Sync tab.');
    }
    if (res.statusCode != 200) {
      throw Exception('PC remote state returned HTTP ${res.statusCode}');
    }
    final j = jsonDecode(res.body) as Map<String, dynamic>;
    final rawState = j['state'];
    return (
      deviceName: (j['deviceName'] ?? 'LyricStage PC').toString(),
      hasFfmpeg: j['hasFfmpeg'] == true,
      sseClients: (j['sseClients'] is num) ? (j['sseClients'] as num).toInt() : 1,
      state: rawState is Map ? Map<String, dynamic>.from(rawState) : null,
    );
  }

  /// Sends a live remote control command to the paired LyricStage PC.
  Future<void> sendPcRemoteCommand(
    String command, {
    Map<String, dynamic> payload = const {},
    Duration timeout = const Duration(seconds: 4),
  }) async {
    if (!isPcPaired) throw Exception('Pair with your PC first.');

    Future<http.Response> doPost(String base) => http
        .post(
          Uri.parse('$base/api/sync/remote/command'),
          headers: {
            'Content-Type': 'application/json',
            'X-LyricStage-Token': _pcSyncToken,
          },
          body: jsonEncode({'command': command, ...payload}),
        )
        .timeout(timeout);

    http.Response res;
    try {
      res = await doPost(pcLanUrl);
    } catch (_) {
      final recovered = await ensurePcReachable(timeout: const Duration(seconds: 2));
      if (!recovered) {
        throw Exception('PC unreachable on Wi-Fi ($pcLanUrl).');
      }
      res = await doPost(pcLanUrl);
    }

    if (res.statusCode == 401) {
      throw Exception('PC pairing expired — re-pair with a fresh 6-digit code.');
    }
    if (res.statusCode != 200) {
      throw Exception('PC command failed (HTTP ${res.statusCode})');
    }
  }

  /// Bulletproof "Send Phone -> PC" handoff:
  /// 1) Auto-recovers PC LAN IP if DHCP changed it.
  /// 2) Sends the full portable song payload to `POST /api/sync/remote/handoff` so
  ///    the PC NEVER 404s even for a brand-new song added on the phone!
  /// 3) If the PC doesn't have the audio file yet and the phone has it locally,
  ///    immediately uploads the MP3/M4A over Wi-Fi BEFORE starting playback on PC!
  /// 4) Wakes the PC window and starts playback at exact `startSec`!
  Future<String> sendSongToPcHandoff({
    required SongRecord song,
    required double startSec,
    List<String> queueIds = const [],
    int queueIndex = 0,
    bool shuffle = false,
    String repeatMode = 'off',
  }) async {
    if (!isPcPaired) {
      throw Exception('Pair with your PC first in the Sync tab.');
    }

    final localAudio = repo.getAudioFile(song);
    final payload = {
      'songId': song.id,
      'song': song.toPortableJson(),
      'startSec': startSec,
      'queueIds': queueIds,
      'queueIndex': queueIndex,
      'shuffle': shuffle,
      'repeatMode': repeatMode,
      'autoPlay': true,
      'deferPlay': localAudio != null,
    };

    Future<http.Response> doHandoff(String base) => http
        .post(
          Uri.parse('$base/api/sync/remote/handoff'),
          headers: {
            'Content-Type': 'application/json',
            'X-LyricStage-Token': _pcSyncToken,
          },
          body: jsonEncode(payload),
        )
        .timeout(const Duration(seconds: 12));

    http.Response res;
    try {
      res = await doHandoff(pcLanUrl);
    } catch (_) {
      final recovered = await ensurePcReachable(timeout: const Duration(seconds: 2));
      if (!recovered) {
        throw Exception(
          'Could not reach PC on Wi-Fi ($pcLanUrl). Open LyricStage on your PC on the same Wi-Fi.',
        );
      }
      res = await doHandoff(pcLanUrl);
    }

    if (res.statusCode == 401) {
      throw Exception('PC rejected pairing token — re-pair in the Sync tab.');
    }
    if (res.statusCode != 200) {
      String errMsg = 'Send to PC failed (HTTP ${res.statusCode})';
      try {
        final ej = jsonDecode(res.body);
        if (ej is Map && ej['error'] != null) errMsg = ej['error'].toString();
      } catch (_) {}
      throw Exception(errMsg);
    }

    final data = jsonDecode(res.body) as Map<String, dynamic>;
    final resolvedSongId = (data['resolvedSongId'] ?? song.id).toString();
    final needsAudioUpload = data['needsAudioUpload'] == true;
    var sseClients = (data['sseClients'] is num) ? (data['sseClients'] as num).toInt() : 1;

    if (localAudio != null) {
      if (needsAudioUpload) {
        final req = http.MultipartRequest(
          'POST',
          Uri.parse('$pcLanUrl/api/sync/songs/${Uri.encodeComponent(resolvedSongId)}/audio'),
        )
          ..headers['X-LyricStage-Token'] = _pcSyncToken
          ..files.add(await http.MultipartFile.fromPath('audio', localAudio.path));
        final streamed = await req.send().timeout(const Duration(seconds: 60));
        if (streamed.statusCode >= 400) {
          throw Exception('Could not upload audio to PC (HTTP ${streamed.statusCode}).');
        }
      }
      // Now trigger playback on PC once audio is guaranteed on disk!
      await sendPcRemoteCommand('handoffLoad', payload: {
        'songId': resolvedSongId,
        'startSec': startSec,
        'queueIds': queueIds,
        'queueIndex': queueIndex,
        'shuffle': shuffle,
        'repeatMode': repeatMode,
        'autoPlay': true,
      });
    }

    if (sseClients == 0) {
      return 'Sent “${song.title}” to PC! Open the LyricStage window on your PC to start playback.';
    }
    return 'Sent “${song.title}” to PC${needsAudioUpload && localAudio != null ? ' (with audio)' : ''}!';
  }

  /// Requests a GPU/FFmpeg karaoke MP4 clip render from the paired LyricStage PC over LAN
  /// and saves it atomically (`destPath.part` -> `destPath`). Pass a [client] so the caller
  /// can abort immediately when Stop / Cancel is tapped!
  Future<File> exportVideoClipFromPc({
    required String songId,
    required String destPath,
    String aspect = '9:16',
    String track = 'original',
    String secondary = 'none',
    double trimStartSec = 0,
    double? trimEndSec,
    http.Client? client,
  }) async {
    if (!isPcPaired) throw Exception('Pair with your PC first.');
    final httpClient = client ?? http.Client();
    final ownsClient = client == null;
    final partFile = File('$destPath.part');
    final finalFile = File(destPath);
    try {
      await finalFile.parent.create(recursive: true);
      if (await partFile.exists()) await partFile.delete();
      final req = http.Request(
        'POST',
        Uri.parse('$pcLanUrl/api/sync/songs/${Uri.encodeComponent(songId)}/export-video'),
      )
        ..headers['Content-Type'] = 'application/json'
        ..headers['X-LyricStage-Token'] = _pcSyncToken
        ..body = jsonEncode({
          'aspect': aspect,
          'track': track,
          'secondary': secondary,
          'trimStartSec': trimStartSec,
          if (trimEndSec != null) 'trimEndSec': trimEndSec,
        });
      final streamed = await httpClient.send(req).timeout(const Duration(minutes: 4));
      if (streamed.statusCode != 200) {
        final errBody = await streamed.stream.bytesToString().catchError((_) => '');
        String msg = 'PC video render failed (HTTP ${streamed.statusCode})';
        try {
          final j = jsonDecode(errBody);
          if (j is Map && j['error'] != null) msg = j['error'].toString();
        } catch (_) {}
        throw Exception(msg);
      }
      final sink = partFile.openWrite();
      try {
        await streamed.stream.pipe(sink);
      } finally {
        await sink.close();
      }
      if (!await partFile.exists() || await partFile.length() < 4096) {
        throw Exception('PC returned an empty video file.');
      }
      if (await finalFile.exists()) await finalFile.delete();
      await partFile.rename(finalFile.path);
      return finalFile;
    } catch (e) {
      if (await partFile.exists()) {
        try {
          await partFile.delete();
        } catch (_) {}
      }
      rethrow;
    } finally {
      if (ownsClient) httpClient.close();
    }
  }

  /// Saves Lyric Engine Rollout Policy (`new_only` vs `auto_upgrade_outdated`)
  /// and whether manually edited / Tap-Synced lyrics stay protected during rescans.
  Future<void> saveLyricsEnginePrefs({
    String? policy,
    bool? protectManual,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    if (policy != null &&
        (policy == LyricsEngine.policyNewOnly ||
            policy == LyricsEngine.policyAutoUpgrade)) {
      lyricsEnginePolicy = policy;
      await prefs.setString('ls_lyrics_engine_policy', policy);
    }
    if (protectManual != null) {
      protectManualLyrics = protectManual;
      await prefs.setBool('ls_protect_manual_lyrics', protectManual);
    }
    notifyListeners();
  }

  /// Offloads a single-song AI audio analysis (lyrics + timing + notes) to the paired PC over Wi-Fi!
  Future<SongRecord?> rescanSongOnPc(
    String songId, {
    String mode = LyricsEngine.modeAiFull,
  }) async {
    if (!isPcPaired) return null;
    final uri = Uri.parse(
      '${pcLanUrl.replaceAll(RegExp(r'/+$'), '')}/api/sync/songs/${Uri.encodeComponent(songId)}/rescan-lyrics',
    );
    final res = await http
        .post(
          uri,
          headers: {
            'X-LyricStage-Token': _pcSyncToken,
            'Content-Type': 'application/json',
          },
          body: jsonEncode({'mode': mode}),
        )
        .timeout(const Duration(seconds: 120));
    if (res.statusCode < 200 || res.statusCode >= 300) {
      return null;
    }
    final decoded = jsonDecode(res.body);
    if (decoded is Map && decoded['song'] is Map) {
      return SongRecord.fromJson(Map<String, dynamic>.from(decoded['song'] as Map));
    }
    return null;
  }

  /// Exports all currently cached tracks on the phone into public `Music/LyricStage/`.
  Future<int> exportAllCachedToMusicFolder() async {
    var count = 0;
    for (final s in List.of(repo.songs)) {
      final f = repo.getAudioFile(s);
      if (f == null) continue;
      final out = await MediaImporter.exportSongAudioToMusicFolder(s, f);
      if (out.isNotEmpty) count++;
    }
    return count;
  }

  // ---------------------------------------------------------------------------
  // Zero-Knowledge Multi-User Account Directory (Email + Password -> Encrypted Links)
  // ---------------------------------------------------------------------------

  Map<String, dynamic> buildAccountVaultPayload() => {
        'v': 1,
        'apiKey': _geminiApiKey,
        'model': geminiModel,
        'customLang': customLang,
        'defaultLyricTrack': defaultDisplayTrack,
        'autoTranslateOnImport': autoTranslateOnImport,
        'autoTranslateLang': autoTranslateLang,
        'driveBackupEnabled': driveBackupEnabled,
        'driveBackupUrl': driveBackupUrl,
        'driveBackupToken': _driveBackupToken,
        'cloudSyncEnabled': cloudEnabled,
        'cloudSyncRepo': cloudRepo,
        'cloudSyncBranch': cloudBranch,
        'cloudSyncToken': _cloudToken,
        'updatedAt': DateTime.now().millisecondsSinceEpoch,
      };

  Future<void> _applyDecryptedAccountVault(Map<String, dynamic> v) async {
    final prefs = await SharedPreferences.getInstance();
    final apiKey = (v['apiKey'] ?? '').toString().trim();
    if (apiKey.isNotEmpty) {
      _geminiApiKey = apiKey;
      await _secure.write(key: 'ls_gemini_key', value: apiKey);
    }
    final m = (v['model'] ?? '').toString().trim();
    if (m.isNotEmpty) {
      geminiModel = m;
      await prefs.setString('ls_gemini_model', m);
    }
    final cl = (v['customLang'] ?? '').toString().trim();
    if (cl.isNotEmpty) {
      customLang = cl;
      await prefs.setString('ls_custom_lang', cl);
    }
    final dt = (v['defaultLyricTrack'] ?? '').toString().trim();
    if (dt.isNotEmpty) {
      defaultDisplayTrack = dt;
      await prefs.setString('ls_default_display_track', dt);
    }
    if (v['autoTranslateOnImport'] is bool) {
      autoTranslateOnImport = v['autoTranslateOnImport'] as bool;
      await prefs.setBool('ls_auto_translate_on_import', autoTranslateOnImport);
    }
    final al = (v['autoTranslateLang'] ?? '').toString().trim();
    if (al.isNotEmpty) {
      autoTranslateLang = al;
      await prefs.setString('ls_auto_translate_lang', al);
    }
    final dUrl = (v['driveBackupUrl'] ?? '').toString().trim();
    final dTok = (v['driveBackupToken'] ?? '').toString().trim();
    if (dUrl.startsWith('https://') && dTok.isNotEmpty) {
      driveBackupUrl = dUrl;
      driveBackupEnabled = v['driveBackupEnabled'] != false;
      _driveBackupToken = dTok;
      await _secure.write(key: 'ls_drive_backup_token', value: dTok);
      await prefs.setString('ls_drive_backup_url', driveBackupUrl);
      await prefs.setBool('ls_drive_backup_enabled', driveBackupEnabled);
    }
    final ghRepo = (v['cloudSyncRepo'] ?? '').toString().trim();
    final ghTok = (v['cloudSyncToken'] ?? '').toString().trim();
    if (ghRepo.isNotEmpty && ghTok.isNotEmpty) {
      cloudRepo = ghRepo;
      cloudBranch = (v['cloudSyncBranch'] ?? 'main').toString().trim();
      cloudEnabled = v['cloudSyncEnabled'] != false;
      _cloudToken = ghTok;
      await _secure.write(key: 'ls_cloud_token', value: ghTok);
      await prefs.setString('ls_cloud_repo', cloudRepo);
      await prefs.setString('ls_cloud_branch', cloudBranch);
      await prefs.setBool('ls_cloud_enabled', cloudEnabled);
    }
    notifyListeners();
  }

  Future<String> registerAccount({
    required String email,
    required String password,
    String displayName = '',
    String overrideUrl = '',
    http.Client? client,
  }) async {
    final cleanEmail = CryptoVault.normalizeAccountEmail(email);
    final authSecret = await CryptoVault.deriveAuthSecret(cleanEmail, password);
    final saltB64 = CryptoVault.generateVaultSaltB64();
    final vaultKeyB64 = await CryptoVault.deriveVaultKeyB64(password, saltB64);
    final vaultEnc = await CryptoVault.encryptAccountVault(
      buildAccountVaultPayload(),
      vaultKeyB64,
      cleanEmail,
    );

    final res = await AccountDirectoryService.register(
      email: cleanEmail,
      displayName: displayName,
      authSecret: authSecret,
      vaultSaltB64: saltB64,
      vaultEnc: vaultEnc,
      deviceName: deviceName,
      overrideUrl: overrideUrl,
      client: client,
    );

    final user = res['user'] is Map ? Map<String, dynamic>.from(res['user'] as Map) : <String, dynamic>{};
    accountEmail = cleanEmail;
    accountName = (user['displayName'] ?? displayName).toString().trim();
    if (accountName.isEmpty) accountName = cleanEmail;
    _accountSessionToken = (res['sessionToken'] ?? '').toString();
    _accountVaultKeyB64 = vaultKeyB64;
    _accountVaultSaltB64 = saltB64;

    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('ls_acct_email', accountEmail);
    await prefs.setString('ls_acct_name', accountName);
    await _secure.write(key: 'ls_acct_session', value: _accountSessionToken);
    await _secure.write(key: 'ls_acct_vault_key', value: _accountVaultKeyB64);
    await _secure.write(key: 'ls_acct_vault_salt', value: _accountVaultSaltB64);
    await markOnboardingComplete();
    notifyListeners();
    return 'Account created! Your encrypted links are now saved under $accountEmail.';
  }

  Future<String> loginAccount({
    required String email,
    required String password,
    String overrideUrl = '',
    http.Client? client,
    bool runSyncAfter = true,
  }) async {
    final cleanEmail = CryptoVault.normalizeAccountEmail(email);
    final authSecret = await CryptoVault.deriveAuthSecret(cleanEmail, password);

    final res = await AccountDirectoryService.login(
      email: cleanEmail,
      authSecret: authSecret,
      deviceName: deviceName,
      overrideUrl: overrideUrl,
      client: client,
    );

    final saltB64 = (res['vaultSaltB64'] ?? '').toString();
    final vaultKeyB64 = await CryptoVault.deriveVaultKeyB64(password, saltB64);
    Map<String, dynamic> decrypted = <String, dynamic>{};
    if (res['vaultEnc'] is Map) {
      decrypted = await CryptoVault.decryptAccountVault(
        Map<String, dynamic>.from(res['vaultEnc'] as Map),
        vaultKeyB64,
        cleanEmail,
      );
    }

    final user = res['user'] is Map ? Map<String, dynamic>.from(res['user'] as Map) : <String, dynamic>{};
    accountEmail = cleanEmail;
    accountName = (user['displayName'] ?? cleanEmail).toString().trim();
    _accountSessionToken = (res['sessionToken'] ?? '').toString();
    _accountVaultKeyB64 = vaultKeyB64;
    _accountVaultSaltB64 = saltB64;

    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('ls_acct_email', accountEmail);
    await prefs.setString('ls_acct_name', accountName);
    await _secure.write(key: 'ls_acct_session', value: _accountSessionToken);
    await _secure.write(key: 'ls_acct_vault_key', value: _accountVaultKeyB64);
    await _secure.write(key: 'ls_acct_vault_salt', value: _accountVaultSaltB64);

    await _applyDecryptedAccountVault(decrypted);
    await markOnboardingComplete();

    if (runSyncAfter && (isDriveBackupConfigured || isCloudConfigured)) {
      final syncMsg = await syncAll();
      return 'Signed in as $accountEmail · $syncMsg';
    }
    return 'Signed in as $accountEmail! Your links & settings are restored.';
  }

  Future<String> pushAccountVault({String overrideUrl = '', http.Client? client}) async {
    if (!hasAccountSession) throw Exception('Sign in to your account first.');
    final vaultEnc = await CryptoVault.encryptAccountVault(
      buildAccountVaultPayload(),
      _accountVaultKeyB64,
      accountEmail,
    );
    await AccountDirectoryService.vaultSave(
      sessionToken: _accountSessionToken,
      vaultEnc: vaultEnc,
      displayName: accountName,
      overrideUrl: overrideUrl,
      client: client,
    );
    return 'Encrypted Drive, GitHub & API key links saved to your account.';
  }

  Future<String> syncAccountVault({String overrideUrl = '', http.Client? client}) async {
    if (!hasAccountSession) throw Exception('Sign in to your account first.');
    final res = await AccountDirectoryService.vaultGet(
      sessionToken: _accountSessionToken,
      overrideUrl: overrideUrl,
      client: client,
    );
    if (res['vaultEnc'] is Map) {
      final decrypted = await CryptoVault.decryptAccountVault(
        Map<String, dynamic>.from(res['vaultEnc'] as Map),
        _accountVaultKeyB64,
        accountEmail,
      );
      await _applyDecryptedAccountVault(decrypted);
    }
    if (isDriveBackupConfigured || isCloudConfigured) {
      return await syncAll();
    }
    return 'Account links restored from directory.';
  }

  Future<void> logoutAccount({String overrideUrl = '', http.Client? client}) async {
    if (_accountSessionToken.isNotEmpty) {
      await AccountDirectoryService.logout(
        sessionToken: _accountSessionToken,
        overrideUrl: overrideUrl,
        client: client,
      );
    }
    accountEmail = '';
    accountName = '';
    _accountSessionToken = '';
    _accountVaultKeyB64 = '';
    _accountVaultSaltB64 = '';
    driveBackupEnabled = false;
    driveBackupUrl = '';
    _driveBackupToken = '';
    cloudEnabled = false;
    cloudRepo = '';
    _cloudToken = '';
    _geminiApiKey = '';

    final prefs = await SharedPreferences.getInstance();
    await prefs.remove('ls_acct_email');
    await prefs.remove('ls_acct_name');
    await prefs.remove('ls_drive_backup_url');
    await prefs.setBool('ls_drive_backup_enabled', false);
    await prefs.remove('ls_cloud_repo');
    await prefs.setBool('ls_cloud_enabled', false);
    await _secure.delete(key: 'ls_acct_session');
    await _secure.delete(key: 'ls_acct_vault_key');
    await _secure.delete(key: 'ls_acct_vault_salt');
    await _secure.delete(key: 'ls_drive_backup_token');
    await _secure.delete(key: 'ls_cloud_token');
    await _secure.delete(key: 'ls_gemini_key');
    notifyListeners();
  }

  Future<void> deleteAccount({
    required String password,
    String overrideUrl = '',
    http.Client? client,
  }) async {
    if (!hasAccountSession) throw Exception('Sign in to your account first.');
    final authSecret = await CryptoVault.deriveAuthSecret(accountEmail, password);
    await AccountDirectoryService.deleteAccount(
      sessionToken: _accountSessionToken,
      authSecret: authSecret,
      overrideUrl: overrideUrl,
      client: client,
    );
    accountEmail = '';
    accountName = '';
    _accountSessionToken = '';
    _accountVaultKeyB64 = '';
    _accountVaultSaltB64 = '';
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove('ls_acct_email');
    await prefs.remove('ls_acct_name');
    await _secure.delete(key: 'ls_acct_session');
    await _secure.delete(key: 'ls_acct_vault_key');
    await _secure.delete(key: 'ls_acct_vault_salt');
    notifyListeners();
  }

  /// Sync order:
  ///  1) Direct PC LAN (if paired & reachable)
  ///  2) User's Google Drive (songs + MP3s + covers)
  ///  3) User's Private GitHub JSON Repo (metadata/lyrics only, zero MP3s!)
  Future<String> syncAll({bool quiet = false}) async {
    if (busy) {
      _pendingResync = true;
      return statusMessage;
    }
    final parts = <String>[];
    if (isPcPaired) {
      try {
        parts.add(await syncWithPcLan(shortTimeout: quiet));
      } catch (e) {
        if (!isDriveBackupConfigured && !isCloudConfigured && !quiet) {
          rethrow;
        }
      }
    }
    if (isDriveBackupConfigured) {
      try {
        parts.add(await syncWithDriveBackup());
      } catch (e) {
        if (parts.isEmpty && !isCloudConfigured && !quiet) rethrow;
      }
    }
    if (isCloudConfigured) {
      try {
        parts.add(await syncWithGitHubCloud());
      } catch (e) {
        if (parts.isEmpty && !quiet) rethrow;
      }
    }
    if (parts.isEmpty) {
      return isPcPaired
          ? 'PC unreachable on Wi-Fi (connect your Google Drive or GitHub for away-from-PC sync)'
          : 'No sync channel configured';
    }
    final combined = parts.join(' · ');
    await _setStatus(combined, markTime: true);
    return combined;
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _periodic?.cancel();
    super.dispose();
  }
}
