import 'dart:convert';
import 'dart:math';
import 'package:cryptography/cryptography.dart';

/// Byte-for-byte compatible with PC `server/lib/sync-service.js` (`ls-vault-v1`)
/// AND `server/lib/account-crypto.js` (`lsu-vault-v1`):
/// PBKDF2-HMAC-SHA256 + AES-256-GCM (12-byte IV, 16-byte tag).
class CryptoVault {
  static const int defaultIterations = 120000;
  static const int authKdfIterations = 100000;
  static const int accountVaultKdfIterations = 210000;
  static const String accountVaultFormat = 'lsu-vault-v1';

  static List<int> _randomBytes(int length) {
    final rng = Random.secure();
    return List<int>.generate(length, (_) => rng.nextInt(256));
  }

  static String normalizeAccountEmail(String raw) => raw.trim().toLowerCase();

  /// Generates a 16-byte random Base64 salt for per-user account vault KDF.
  static String generateVaultSaltB64() => base64Encode(_randomBytes(16));

  /// Derives the domain-separated authSecret sent to the hidden Account Directory.
  /// Matches Node `deriveAuthSecret(email, password)` byte-for-byte.
  static Future<String> deriveAuthSecret(String email, String password) async {
    final cleanEmail = normalizeAccountEmail(email);
    if (cleanEmail.isEmpty || !cleanEmail.contains('@')) {
      throw ArgumentError('Please enter a valid email address.');
    }
    if (password.length < 6) {
      throw ArgumentError('Password must be at least 6 characters.');
    }
    final pbkdf2 = Pbkdf2(
      macAlgorithm: Hmac.sha256(),
      iterations: authKdfIterations,
      bits: 256,
    );
    final secretKey = await pbkdf2.deriveKeyFromPassword(
      password: password,
      nonce: utf8.encode('lsu-auth-v1:$cleanEmail'),
    );
    final bytes = await secretKey.extractBytes();
    return base64Encode(bytes);
  }

  /// Derives the 256-bit device-only vault key (Base64). Never sent to the server.
  /// Matches Node `deriveVaultKey(password, vaultSaltB64)` byte-for-byte.
  static Future<String> deriveVaultKeyB64(
    String password,
    String vaultSaltB64,
  ) async {
    if (password.length < 6) {
      throw ArgumentError('Password must be at least 6 characters.');
    }
    final salt = base64Decode(vaultSaltB64.trim());
    if (salt.length < 12) {
      throw ArgumentError('Invalid vault salt.');
    }
    final pbkdf2 = Pbkdf2(
      macAlgorithm: Hmac.sha256(),
      iterations: accountVaultKdfIterations,
      bits: 256,
    );
    final secretKey = await pbkdf2.deriveKeyFromPassword(
      password: password,
      nonce: salt,
    );
    final bytes = await secretKey.extractBytes();
    return base64Encode(bytes);
  }

  /// Encrypts the user's links/settings payload with AES-256-GCM + email AAD.
  /// Matches Node `encryptAccountVault(payloadObj, vaultKeyBuf, email)` byte-for-byte.
  static Future<Map<String, dynamic>> encryptAccountVault(
    Map<String, dynamic> payload,
    String vaultKeyB64,
    String email,
  ) async {
    final keyBytes = base64Decode(vaultKeyB64.trim());
    if (keyBytes.length != 32) {
      throw ArgumentError('Invalid 256-bit vault key.');
    }
    final cleanEmail = normalizeAccountEmail(email);
    final iv = _randomBytes(12);
    final aes = AesGcm.with256bits();
    final box = await aes.encrypt(
      utf8.encode(jsonEncode(payload)),
      secretKey: SecretKey(keyBytes),
      nonce: iv,
      aad: cleanEmail.isNotEmpty ? utf8.encode(cleanEmail) : const <int>[],
    );
    return {
      'app': 'LyricStage',
      'format': accountVaultFormat,
      'kdf': 'pbkdf2-sha256',
      'iterations': accountVaultKdfIterations,
      'cipher': 'aes-256-gcm',
      'ivB64': base64Encode(iv),
      'tagB64': base64Encode(box.mac.bytes),
      'dataB64': base64Encode(box.cipherText),
      'updatedAt': DateTime.now().millisecondsSinceEpoch,
    };
  }

  /// Decrypts a `lsu-vault-v1` envelope encrypted by PC Node or Android Dart.
  static Future<Map<String, dynamic>> decryptAccountVault(
    Map<String, dynamic> envelope,
    String vaultKeyB64,
    String email,
  ) async {
    if (envelope['format'] != accountVaultFormat) {
      throw FormatException('Unsupported encrypted account vault format.');
    }
    final keyBytes = base64Decode(vaultKeyB64.trim());
    if (keyBytes.length != 32) {
      throw ArgumentError('Invalid 256-bit vault key.');
    }
    final cleanEmail = normalizeAccountEmail(email);
    final iv = base64Decode(envelope['ivB64'].toString());
    final tag = base64Decode(envelope['tagB64'].toString());
    final cipherText = base64Decode(envelope['dataB64'].toString());
    final aes = AesGcm.with256bits();
    try {
      final clear = await aes.decrypt(
        SecretBox(cipherText, nonce: iv, mac: Mac(tag)),
        secretKey: SecretKey(keyBytes),
        aad: cleanEmail.isNotEmpty ? utf8.encode(cleanEmail) : const <int>[],
      );
      final decoded = jsonDecode(utf8.decode(clear));
      return decoded is Map ? Map<String, dynamic>.from(decoded) : <String, dynamic>{};
    } catch (_) {
      throw Exception('Could not decrypt your account links. Check your password and try again.');
    }
  }

  static Future<Map<String, dynamic>> encryptEnvelope(
    Map<String, dynamic> payload,
    String passphrase,
  ) async {
    if (passphrase.length < 4) {
      throw ArgumentError('Passphrase must be at least 4 characters.');
    }
    final salt = _randomBytes(16);
    final iv = _randomBytes(12);
    final pbkdf2 = Pbkdf2(
      macAlgorithm: Hmac.sha256(),
      iterations: defaultIterations,
      bits: 256,
    );
    final secretKey = await pbkdf2.deriveKeyFromPassword(
      password: passphrase,
      nonce: salt,
    );
    final aes = AesGcm.with256bits();
    final box = await aes.encrypt(
      utf8.encode(jsonEncode(payload)),
      secretKey: secretKey,
      nonce: iv,
    );
    return {
      'app': 'LyricStage',
      'format': 'ls-vault-v1',
      'kdf': 'pbkdf2-sha256',
      'iterations': defaultIterations,
      'cipher': 'aes-256-gcm',
      'saltB64': base64Encode(salt),
      'ivB64': base64Encode(iv),
      'tagB64': base64Encode(box.mac.bytes),
      'dataB64': base64Encode(box.cipherText),
      'updatedAt': DateTime.now().millisecondsSinceEpoch,
    };
  }

  static Future<Map<String, dynamic>> decryptEnvelope(
    Map<String, dynamic> envelope,
    String passphrase,
  ) async {
    if (envelope['format'] != 'ls-vault-v1') {
      throw FormatException('Unsupported encrypted vault format.');
    }
    final iters = (envelope['iterations'] is num)
        ? (envelope['iterations'] as num).toInt()
        : defaultIterations;
    final salt = base64Decode(envelope['saltB64'].toString());
    final iv = base64Decode(envelope['ivB64'].toString());
    final tag = base64Decode(envelope['tagB64'].toString());
    final cipherText = base64Decode(envelope['dataB64'].toString());

    final pbkdf2 = Pbkdf2(
      macAlgorithm: Hmac.sha256(),
      iterations: iters,
      bits: 256,
    );
    final secretKey = await pbkdf2.deriveKeyFromPassword(
      password: passphrase,
      nonce: salt,
    );
    final aes = AesGcm.with256bits();
    try {
      final clear = await aes.decrypt(
        SecretBox(cipherText, nonce: iv, mac: Mac(tag)),
        secretKey: secretKey,
      );
      return Map<String, dynamic>.from(jsonDecode(utf8.decode(clear)) as Map);
    } catch (_) {
      throw Exception('Wrong passphrase or corrupted encrypted vault.');
    }
  }
}
