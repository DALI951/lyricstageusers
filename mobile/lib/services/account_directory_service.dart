import 'dart:convert';
import 'package:http/http.dart' as http;

/// Client for the hidden multi-user Account Directory (`directory-api/index.php`).
/// Never shown to users; configured via `--dart-define=ACCOUNT_DIRECTORY_URL=...`
/// or by setting [defaultDirectoryUrl] before building a release.
class AccountDirectoryService {
  static const String defaultDirectoryUrl = String.fromEnvironment(
    'ACCOUNT_DIRECTORY_URL',
    defaultValue: '',
  );

  static String resolveUrl([String overrideUrl = '']) {
    final raw = (overrideUrl.isNotEmpty ? overrideUrl : defaultDirectoryUrl).trim();
    if (raw.isEmpty || !RegExp(r'^https?://', caseSensitive: false).hasMatch(raw)) {
      return '';
    }
    final cleaned = raw.replaceAll(RegExp(r'[?#].*$'), '');
    if (RegExp(r'/index\.php$', caseSensitive: false).hasMatch(cleaned)) {
      return cleaned;
    }
    return cleaned.endsWith('/') ? '${cleaned}index.php' : cleaned;
  }

  static bool get isConfigured => resolveUrl().isNotEmpty;

  static Future<Map<String, dynamic>> _call({
    required String action,
    String method = 'POST',
    String sessionToken = '',
    Map<String, dynamic>? body,
    String overrideUrl = '',
    http.Client? client,
  }) async {
    final baseUrl = resolveUrl(overrideUrl);
    if (baseUrl.isEmpty) {
      throw Exception(
        'Account sign-in is not enabled in this build yet. Start offline or connect your own Google Drive / GitHub directly.',
      );
    }
    final uri = Uri.parse('$baseUrl?action=${Uri.encodeQueryComponent(action)}');
    final headers = <String, String>{
      'User-Agent': 'LyricStage-Android/1.0',
      if (sessionToken.isNotEmpty) 'Authorization': 'Bearer $sessionToken',
      if (body != null) 'Content-Type': 'application/json',
    };

    final c = client ?? http.Client();
    try {
      final res = method == 'GET'
          ? await c.get(uri, headers: headers).timeout(const Duration(seconds: 15))
          : await c
              .post(uri, headers: headers, body: jsonEncode(body ?? const {}))
              .timeout(const Duration(seconds: 15));
      Map<String, dynamic>? data;
      try {
        final decoded = jsonDecode(res.body);
        if (decoded is Map) data = Map<String, dynamic>.from(decoded);
      } catch (_) {}
      if (res.statusCode < 200 || res.statusCode >= 300 || data?['ok'] != true) {
        throw Exception(
          (data?['error'] ?? 'Account service error (HTTP ${res.statusCode})').toString(),
        );
      }
      return data!;
    } finally {
      if (client == null) c.close();
    }
  }

  static Future<Map<String, dynamic>> register({
    required String email,
    required String authSecret,
    required String vaultSaltB64,
    required Map<String, dynamic> vaultEnc,
    String displayName = '',
    String deviceName = 'Android Phone',
    String overrideUrl = '',
    http.Client? client,
  }) =>
      _call(
        action: 'register',
        body: {
          'email': email,
          'displayName': displayName,
          'authSecret': authSecret,
          'vaultSaltB64': vaultSaltB64,
          'vaultEnc': vaultEnc,
          'deviceName': deviceName,
        },
        overrideUrl: overrideUrl,
        client: client,
      );

  static Future<Map<String, dynamic>> login({
    required String email,
    required String authSecret,
    String deviceName = 'Android Phone',
    String overrideUrl = '',
    http.Client? client,
  }) =>
      _call(
        action: 'login',
        body: {
          'email': email,
          'authSecret': authSecret,
          'deviceName': deviceName,
        },
        overrideUrl: overrideUrl,
        client: client,
      );

  static Future<Map<String, dynamic>> vaultGet({
    required String sessionToken,
    String overrideUrl = '',
    http.Client? client,
  }) =>
      _call(
        action: 'vault_get',
        method: 'GET',
        sessionToken: sessionToken,
        overrideUrl: overrideUrl,
        client: client,
      );

  static Future<Map<String, dynamic>> vaultSave({
    required String sessionToken,
    required Map<String, dynamic> vaultEnc,
    String? displayName,
    String overrideUrl = '',
    http.Client? client,
  }) =>
      _call(
        action: 'vault_save',
        sessionToken: sessionToken,
        body: {
          'vaultEnc': vaultEnc,
          if (displayName != null && displayName.trim().isNotEmpty)
            'displayName': displayName.trim(),
        },
        overrideUrl: overrideUrl,
        client: client,
      );

  static Future<void> logout({
    required String sessionToken,
    String overrideUrl = '',
    http.Client? client,
  }) async {
    try {
      await _call(
        action: 'logout',
        sessionToken: sessionToken,
        body: const {},
        overrideUrl: overrideUrl,
        client: client,
      );
    } catch (_) {}
  }

  static Future<void> deleteAccount({
    required String sessionToken,
    required String authSecret,
    String overrideUrl = '',
    http.Client? client,
  }) async {
    await _call(
      action: 'delete_account',
      sessionToken: sessionToken,
      body: {'authSecret': authSecret},
      overrideUrl: overrideUrl,
      client: client,
    );
  }
}
