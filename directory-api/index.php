<?php
declare(strict_types=1);

/**
 * LyricStage Users — Multi-User Zero-Knowledge Account Directory (PHP 8 + MySQL PDO)
 *
 * Stores ONLY:
 *   - lsu_users       (email, Argon2id verifier of client authSecret, vault salt, <= 64 KB AES-256-GCM encrypted links vault)
 *   - lsu_sessions    (SHA-256 hashed revocable per-device session tokens)
 *   - lsu_rate_limits (IP + email brute-force protection)
 *
 * Stores ZERO user songs, ZERO lyrics, ZERO MP3s, and NEVER sees plaintext API keys,
 * Drive tokens, GitHub PATs, or raw passwords.
 */

const LSU_DIRECTORY_VERSION = '1.0.0';
const LSU_MAX_VAULT_BYTES = 65536; // 64 KB max (links & settings only — never media)
const LSU_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days sliding
const LSU_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LSU_RATE_MAX_ATTEMPTS = 15;

header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header('Referrer-Policy: no-referrer');
header('Cache-Control: no-store');

function lsu_cfg(): array
{
    static $cfg = null;
    if ($cfg !== null) return $cfg;
    $path = __DIR__ . '/config.php';
    if (!is_file($path)) {
        lsu_json(500, ['ok' => false, 'error' => 'Account directory config.php is missing on server.']);
    }
    $cfg = require $path;
    return is_array($cfg) ? $cfg : [];
}

function lsu_apply_cors(): void
{
    $origin = trim((string)($_SERVER['HTTP_ORIGIN'] ?? ''));
    if ($origin !== '') {
        $allowed = lsu_cfg()['allowedOrigins'] ?? [];
        $isLocal = (bool)preg_match('#^https?://(127\.0\.0\.1|localhost)(:\d+)?$#i', $origin);
        $isListed = is_array($allowed) && in_array($origin, $allowed, true);
        if ($isLocal || $isListed) {
            header('Access-Control-Allow-Origin: ' . $origin);
            header('Vary: Origin');
        }
    }
    header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
    header('Access-Control-Allow-Headers: Authorization, Content-Type');
    if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') {
        http_response_code(204);
        exit;
    }
}

function lsu_json(int $status, array $payload): never
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function lsu_now_ms(): int
{
    return (int)round(microtime(true) * 1000);
}

function lsu_client_ip(): string
{
    $ip = trim((string)($_SERVER['REMOTE_ADDR'] ?? 'unknown'));
    return substr($ip, 0, 64);
}

function lsu_password_algo(): string|int
{
    return defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_BCRYPT;
}

function lsu_db(): PDO
{
    static $pdo = null;
    if ($pdo !== null) return $pdo;
    $db = lsu_cfg()['db'] ?? [];
    if (empty($db['name']) || empty($db['user'])) {
        lsu_json(500, ['ok' => false, 'error' => 'Database credentials not configured.']);
    }
    $dsn = sprintf(
        'mysql:host=%s;dbname=%s;charset=%s',
        $db['host'] ?? 'localhost',
        $db['name'],
        $db['charset'] ?? 'utf8mb4'
    );
    $pdo = new PDO($dsn, (string)$db['user'], (string)($db['pass'] ?? ''), [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES   => false,
    ]);
    lsu_ensure_schema($pdo);
    return $pdo;
}

function lsu_ensure_schema(PDO $pdo): void
{
    static $done = false;
    if ($done) return;
    $done = true;

    $pdo->exec("
        CREATE TABLE IF NOT EXISTS lsu_users (
            id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
            email          VARCHAR(255) NOT NULL UNIQUE,
            display_name   VARCHAR(120) NOT NULL DEFAULT '',
            password_hash  VARCHAR(255) NOT NULL,
            vault_salt_b64 VARCHAR(64)  NOT NULL,
            vault_enc_json MEDIUMTEXT   NULL,
            vault_version  INT          NOT NULL DEFAULT 1,
            created_at     BIGINT       NOT NULL DEFAULT 0,
            updated_at     BIGINT       NOT NULL DEFAULT 0,
            INDEX idx_lsu_users_upd (updated_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    ");

    $pdo->exec("
        CREATE TABLE IF NOT EXISTS lsu_sessions (
            token_hash   CHAR(64)        NOT NULL PRIMARY KEY,
            user_id      BIGINT UNSIGNED NOT NULL,
            device_name  VARCHAR(80)     NOT NULL DEFAULT '',
            created_at   BIGINT          NOT NULL DEFAULT 0,
            expires_at   BIGINT          NOT NULL DEFAULT 0,
            last_used_at BIGINT          NOT NULL DEFAULT 0,
            INDEX idx_lsu_sess_user (user_id),
            INDEX idx_lsu_sess_exp (expires_at),
            CONSTRAINT fk_lsu_sess_user
                FOREIGN KEY (user_id) REFERENCES lsu_users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    ");

    $pdo->exec("
        CREATE TABLE IF NOT EXISTS lsu_rate_limits (
            bucket_key   VARCHAR(128) NOT NULL PRIMARY KEY,
            attempts     INT          NOT NULL DEFAULT 0,
            window_start BIGINT       NOT NULL DEFAULT 0
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    ");
}

function lsu_read_json_body(): array
{
    $raw = (string)file_get_contents('php://input');
    if (strlen($raw) > LSU_MAX_VAULT_BYTES + 8192) {
        lsu_json(413, ['ok' => false, 'error' => 'Request payload too large.']);
    }
    $decoded = json_decode($raw, true);
    if (!is_array($decoded)) {
        lsu_json(400, ['ok' => false, 'error' => 'Invalid JSON payload.']);
    }
    return $decoded;
}

function lsu_normalize_email(string $raw): string
{
    $email = strtolower(trim($raw));
    if ($email === '' || strlen($email) > 250 || !filter_var($email, FILTER_VALIDATE_EMAIL)) {
        lsu_json(400, ['ok' => false, 'error' => 'Please enter a valid email address.']);
    }
    return $email;
}

function lsu_validate_auth_secret(string $raw): string
{
    $secret = trim($raw);
    if (strlen($secret) < 32 || strlen($secret) > 256) {
        lsu_json(400, ['ok' => false, 'error' => 'Invalid authentication secret format.']);
    }
    return $secret;
}

function lsu_validate_salt(string $raw): string
{
    $salt = trim($raw);
    $bin = base64_decode($salt, true);
    if ($bin === false || strlen($bin) < 12 || strlen($bin) > 48) {
        lsu_json(400, ['ok' => false, 'error' => 'Invalid vault salt.']);
    }
    return $salt;
}

function lsu_validate_vault_envelope(mixed $raw): ?string
{
    if ($raw === null || $raw === '') {
        return null;
    }
    $json = is_string($raw) ? $raw : json_encode($raw, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if (!is_string($json) || strlen($json) > LSU_MAX_VAULT_BYTES) {
        lsu_json(413, ['ok' => false, 'error' => 'Encrypted vault exceeds 64 KB limit.']);
    }
    $parsed = json_decode($json, true);
    if (
        !is_array($parsed) ||
        ($parsed['format'] ?? '') !== 'lsu-vault-v1' ||
        empty($parsed['ivB64']) ||
        empty($parsed['tagB64']) ||
        empty($parsed['dataB64'])
    ) {
        lsu_json(400, ['ok' => false, 'error' => 'Invalid encrypted vault envelope.']);
    }
    return $json;
}

function lsu_check_rate_limit(PDO $pdo, string $scope, string $key): void
{
    $bucket = $scope . ':' . hash('sha256', strtolower($key));
    $now = lsu_now_ms();
    $stmt = $pdo->prepare('SELECT attempts, window_start FROM lsu_rate_limits WHERE bucket_key = ?');
    $stmt->execute([$bucket]);
    $row = $stmt->fetch();

    if (!$row || ($now - (int)$row['window_start']) > LSU_RATE_WINDOW_MS) {
        $up = $pdo->prepare('REPLACE INTO lsu_rate_limits (bucket_key, attempts, window_start) VALUES (?, 1, ?)');
        $up->execute([$bucket, $now]);
        return;
    }

    $attempts = (int)$row['attempts'];
    if ($attempts >= LSU_RATE_MAX_ATTEMPTS) {
        lsu_json(429, ['ok' => false, 'error' => 'Too many attempts. Please wait a few minutes and try again.']);
    }

    $inc = $pdo->prepare('UPDATE lsu_rate_limits SET attempts = attempts + 1 WHERE bucket_key = ?');
    $inc->execute([$bucket]);
}

function lsu_reset_rate_limit(PDO $pdo, string $scope, string $key): void
{
    $bucket = $scope . ':' . hash('sha256', strtolower($key));
    $del = $pdo->prepare('DELETE FROM lsu_rate_limits WHERE bucket_key = ?');
    $del->execute([$bucket]);
}

function lsu_extract_bearer_token(): string
{
    $auth = (string)($_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '');
    if ($auth === '' && function_exists('apache_request_headers')) {
        foreach (apache_request_headers() as $k => $v) {
            if (strcasecmp($k, 'Authorization') === 0) {
                $auth = (string)$v;
                break;
            }
        }
    }
    if (preg_match('/^Bearer\s+(.+)$/i', trim($auth), $m)) {
        return trim($m[1]);
    }
    return '';
}

function lsu_issue_session(PDO $pdo, int $userId, string $deviceName): string
{
    $token = 'lsu_' . bin2hex(random_bytes(32));
    $hash = hash('sha256', $token);
    $now = lsu_now_ms();
    $exp = $now + LSU_SESSION_TTL_MS;
    $cleanDevice = substr(trim($deviceName), 0, 80);

    $pdo->prepare('DELETE FROM lsu_sessions WHERE expires_at < ?')->execute([$now]);
    $ins = $pdo->prepare(
        'INSERT INTO lsu_sessions (token_hash, user_id, device_name, created_at, expires_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?)'
    );
    $ins->execute([$hash, $userId, $cleanDevice, $now, $exp, $now]);
    return $token;
}

function lsu_require_session(PDO $pdo): array
{
    $token = lsu_extract_bearer_token();
    if ($token === '' || !str_starts_with($token, 'lsu_') || strlen($token) < 36) {
        lsu_json(401, ['ok' => false, 'error' => 'Missing or invalid session token. Please sign in again.']);
    }
    $hash = hash('sha256', $token);
    $now = lsu_now_ms();
    $stmt = $pdo->prepare(
        'SELECT s.token_hash, s.user_id, s.expires_at,
                u.email, u.display_name, u.password_hash, u.vault_salt_b64, u.vault_enc_json, u.vault_version, u.updated_at
         FROM lsu_sessions s
         INNER JOIN lsu_users u ON u.id = s.user_id
         WHERE s.token_hash = ?'
    );
    $stmt->execute([$hash]);
    $row = $stmt->fetch();
    if (!$row || (int)$row['expires_at'] < $now) {
        if ($row) {
            $pdo->prepare('DELETE FROM lsu_sessions WHERE token_hash = ?')->execute([$hash]);
        }
        lsu_json(401, ['ok' => false, 'error' => 'Your session has expired. Please sign in again.']);
    }

    $pdo->prepare('UPDATE lsu_sessions SET last_used_at = ?, expires_at = ? WHERE token_hash = ?')
        ->execute([$now, $now + LSU_SESSION_TTL_MS, $hash]);

    return $row;
}

function lsu_user_payload(array $row): array
{
    $vaultObj = null;
    if (!empty($row['vault_enc_json'])) {
        $decoded = json_decode((string)$row['vault_enc_json'], true);
        if (is_array($decoded)) $vaultObj = $decoded;
    }
    return [
        'user' => [
            'email'       => (string)$row['email'],
            'displayName' => (string)$row['display_name'],
            'updatedAt'   => (int)$row['updated_at'],
        ],
        'vaultSaltB64' => (string)$row['vault_salt_b64'],
        'vaultEnc'     => $vaultObj,
        'vaultVersion' => (int)($row['vault_version'] ?? 1),
    ];
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

lsu_apply_cors();
$action = strtolower(trim((string)($_GET['action'] ?? 'health')));
$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));

try {
    if ($action === 'health') {
        lsu_json(200, [
            'ok'           => true,
            'app'          => 'LyricStage Account Directory',
            'version'      => LSU_DIRECTORY_VERSION,
            'serverTimeMs' => lsu_now_ms(),
        ]);
    }

    $pdo = lsu_db();

    if ($action === 'register' && $method === 'POST') {
        $body = lsu_read_json_body();
        $email = lsu_normalize_email((string)($body['email'] ?? ''));
        lsu_check_rate_limit($pdo, 'reg_ip', lsu_client_ip());
        lsu_check_rate_limit($pdo, 'reg_email', $email);

        $authSecret = lsu_validate_auth_secret((string)($body['authSecret'] ?? ''));
        $vaultSaltB64 = lsu_validate_salt((string)($body['vaultSaltB64'] ?? ''));
        $vaultEncJson = lsu_validate_vault_envelope($body['vaultEnc'] ?? null);
        $displayName = substr(trim((string)($body['displayName'] ?? '')), 0, 120);
        if ($displayName === '') {
            $displayName = explode('@', $email)[0];
        }
        $deviceName = (string)($body['deviceName'] ?? 'LyricStage Device');

        $exists = $pdo->prepare('SELECT id FROM lsu_users WHERE email = ?');
        $exists->execute([$email]);
        if ($exists->fetch()) {
            lsu_json(409, ['ok' => false, 'error' => 'An account with this email already exists. Please sign in instead.']);
        }

        $now = lsu_now_ms();
        $pwHash = password_hash($authSecret, lsu_password_algo());
        $ins = $pdo->prepare(
            'INSERT INTO lsu_users (email, display_name, password_hash, vault_salt_b64, vault_enc_json, vault_version, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?)'
        );
        $ins->execute([$email, $displayName, $pwHash, $vaultSaltB64, $vaultEncJson, $now, $now]);
        $userId = (int)$pdo->lastInsertId();

        $sessionToken = lsu_issue_session($pdo, $userId, $deviceName);
        lsu_json(201, array_merge(
            ['ok' => true, 'sessionToken' => $sessionToken],
            lsu_user_payload([
                'email'          => $email,
                'display_name'   => $displayName,
                'vault_salt_b64' => $vaultSaltB64,
                'vault_enc_json' => $vaultEncJson,
                'vault_version'  => 1,
                'updated_at'     => $now,
            ])
        ));
    }

    if ($action === 'login' && $method === 'POST') {
        $body = lsu_read_json_body();
        $email = lsu_normalize_email((string)($body['email'] ?? ''));
        lsu_check_rate_limit($pdo, 'login_ip', lsu_client_ip());
        lsu_check_rate_limit($pdo, 'login_email', $email);

        $authSecret = lsu_validate_auth_secret((string)($body['authSecret'] ?? ''));
        $deviceName = (string)($body['deviceName'] ?? 'LyricStage Device');

        $stmt = $pdo->prepare(
            'SELECT id, email, display_name, password_hash, vault_salt_b64, vault_enc_json, vault_version, updated_at
             FROM lsu_users WHERE email = ?'
        );
        $stmt->execute([$email]);
        $user = $stmt->fetch();

        if (!$user || !password_verify($authSecret, (string)$user['password_hash'])) {
            usleep(350000);
            lsu_json(401, ['ok' => false, 'error' => 'Invalid email or password.']);
        }

        lsu_reset_rate_limit($pdo, 'login_email', $email);
        $sessionToken = lsu_issue_session($pdo, (int)$user['id'], $deviceName);

        lsu_json(200, array_merge(
            ['ok' => true, 'sessionToken' => $sessionToken],
            lsu_user_payload($user)
        ));
    }

    if ($action === 'vault_get' && $method === 'GET') {
        $row = lsu_require_session($pdo);
        lsu_json(200, array_merge(['ok' => true], lsu_user_payload($row)));
    }

    if ($action === 'vault_save' && $method === 'POST') {
        $row = lsu_require_session($pdo);
        $body = lsu_read_json_body();
        $vaultEncJson = lsu_validate_vault_envelope($body['vaultEnc'] ?? null);
        if ($vaultEncJson === null) {
            lsu_json(400, ['ok' => false, 'error' => 'Missing encrypted vault payload.']);
        }
        $displayName = array_key_exists('displayName', $body)
            ? substr(trim((string)$body['displayName']), 0, 120)
            : (string)$row['display_name'];
        $now = lsu_now_ms();
        $nextVer = (int)$row['vault_version'] + 1;

        $upd = $pdo->prepare(
            'UPDATE lsu_users SET display_name = ?, vault_enc_json = ?, vault_version = ?, updated_at = ? WHERE id = ?'
        );
        $upd->execute([$displayName, $vaultEncJson, $nextVer, $now, (int)$row['user_id']]);

        lsu_json(200, [
            'ok'           => true,
            'vaultVersion' => $nextVer,
            'updatedAt'    => $now,
        ]);
    }

    if ($action === 'change_password' && $method === 'POST') {
        $row = lsu_require_session($pdo);
        $body = lsu_read_json_body();
        $curSecret = lsu_validate_auth_secret((string)($body['currentAuthSecret'] ?? ''));
        $newSecret = lsu_validate_auth_secret((string)($body['newAuthSecret'] ?? ''));
        $newSalt = lsu_validate_salt((string)($body['newVaultSaltB64'] ?? ''));
        $newVaultJson = lsu_validate_vault_envelope($body['newVaultEnc'] ?? null);

        if (!password_verify($curSecret, (string)$row['password_hash'])) {
            usleep(350000);
            lsu_json(401, ['ok' => false, 'error' => 'Current password is incorrect.']);
        }

        $now = lsu_now_ms();
        $newHash = password_hash($newSecret, lsu_password_algo());
        $nextVer = (int)$row['vault_version'] + 1;

        $pdo->beginTransaction();
        $pdo->prepare(
            'UPDATE lsu_users SET password_hash = ?, vault_salt_b64 = ?, vault_enc_json = ?, vault_version = ?, updated_at = ? WHERE id = ?'
        )->execute([$newHash, $newSalt, $newVaultJson, $nextVer, $now, (int)$row['user_id']]);
        // Revoke all other devices on password change
        $pdo->prepare('DELETE FROM lsu_sessions WHERE user_id = ? AND token_hash <> ?')
            ->execute([(int)$row['user_id'], (string)$row['token_hash']]);
        $pdo->commit();

        lsu_json(200, [
            'ok'           => true,
            'vaultVersion' => $nextVer,
            'updatedAt'    => $now,
        ]);
    }

    if ($action === 'logout' && $method === 'POST') {
        $row = lsu_require_session($pdo);
        $pdo->prepare('DELETE FROM lsu_sessions WHERE token_hash = ?')->execute([(string)$row['token_hash']]);
        lsu_json(200, ['ok' => true]);
    }

    if ($action === 'delete_account' && $method === 'POST') {
        $row = lsu_require_session($pdo);
        $body = lsu_read_json_body();
        $authSecret = lsu_validate_auth_secret((string)($body['authSecret'] ?? ''));
        if (!password_verify($authSecret, (string)$row['password_hash'])) {
            usleep(350000);
            lsu_json(401, ['ok' => false, 'error' => 'Password confirmation failed.']);
        }
        $pdo->prepare('DELETE FROM lsu_users WHERE id = ?')->execute([(int)$row['user_id']]);
        lsu_json(200, ['ok' => true, 'deleted' => true]);
    }

    lsu_json(404, ['ok' => false, 'error' => 'Unknown action.']);
} catch (Throwable $e) {
    if (isset($pdo) && $pdo instanceof PDO && $pdo->inTransaction()) {
        $pdo->rollBack();
    }
    error_log('[LyricStage Directory] ' . $e->getMessage());
    lsu_json(500, ['ok' => false, 'error' => 'Internal server error.']);
}
