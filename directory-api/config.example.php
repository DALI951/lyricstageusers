<?php
/**
 * LyricStage Users — Account Directory configuration template.
 *
 * Copy to config.php on your PHP 8 + MySQL host.
 * config.php is blocked by .htaccess and gitignored — NEVER commit real credentials.
 */
return [
    'db' => [
        'host'    => 'localhost',
        'name'    => 'YOUR_MYSQL_DB_NAME',
        'user'    => 'YOUR_MYSQL_DB_USER',
        'pass'    => 'YOUR_MYSQL_DB_PASSWORD',
        'charset' => 'utf8mb4',
    ],
    // Optional extra allowed CORS origins (localhost / 127.0.0.1 and native mobile apps work automatically)
    'allowedOrigins' => [],
];
