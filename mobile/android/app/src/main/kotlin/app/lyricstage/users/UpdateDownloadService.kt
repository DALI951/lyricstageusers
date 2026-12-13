package app.lyricstage.users

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Native Android foreground service for automatic, resumable APK update downloads.
 *
 * Key guarantees:
 * 1) Persists partial bytes in internal `files/updates/<tag>.apk.part` and sends HTTP
 *    `Range: bytes=<offset>-` on every resume so Wi-Fi/mobile switches NEVER restart from 0%.
 * 2) Runs with `stopWithTask="false"` so downloads continue even when the user leaves
 *    or swipes the app out of Android Recents.
 * 3) Verifies SHA-256 against `SHA256SUMS.txt` (when available) and posts a high-priority
 *    "Install Update" notification that opens Android's installer directly from anywhere.
 */
class UpdateDownloadService : Service() {
    private val running = AtomicBoolean(false)
    @Volatile private var workerThread: Thread? = null
    @Volatile private var activeTag: String = ""

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val tag = intent?.getStringExtra(EXTRA_TAG)?.trim().orEmpty()
        val apkUrl = intent?.getStringExtra(EXTRA_APK_URL)?.trim().orEmpty()
        val apkName = intent?.getStringExtra(EXTRA_APK_NAME)?.trim().orEmpty()
        val expectedSize = intent?.getLongExtra(EXTRA_APK_SIZE, 0L) ?: 0L
        val checksumUrl = intent?.getStringExtra(EXTRA_CHECKSUM_URL)?.trim().orEmpty()
        val releaseUrl = intent?.getStringExtra(EXTRA_RELEASE_URL)?.trim().orEmpty()

        if (tag.isEmpty() || apkUrl.isEmpty()) {
            stopSelf(startId)
            return START_NOT_STICKY
        }

        ensureChannels(this)

        // Already downloaded & ready? Post ready notification immediately and finish.
        val ready = readReadyUpdate(this)
        if (ready != null && ready["tag"] == tag) {
            val p = ready["apkPath"] as? String ?: ""
            if (p.isNotEmpty() && File(p).exists()) {
                publishState(
                    status = "ready",
                    tag = tag,
                    progress = 1.0,
                    bytesDownloaded = File(p).length(),
                    totalBytes = File(p).length(),
                    label = "Update $tag ready to install",
                    apkPath = p,
                    verifiedSha256 = ready["verifiedSha256"] as? Boolean ?: false,
                    error = ""
                )
                postReadyNotification(this, tag, p, ready["verifiedSha256"] as? Boolean ?: false)
                stopSelf(startId)
                return START_NOT_STICKY
            }
        }

        // If already downloading the exact same tag, keep existing download going without restarting!
        if (running.get() && activeTag == tag) {
            return START_REDELIVER_INTENT
        }

        activeTag = tag
        running.set(true)

        val initNote = buildProgressNotification(
            tag = tag,
            text = "Preparing update $tag…",
            progressPct = 0,
            indeterminate = true
        )
        startForegroundSafe(initNote)

        workerThread = Thread {
            try {
                runResumableDownload(
                    tag = tag,
                    apkUrl = apkUrl,
                    apkName = apkName,
                    expectedSize = expectedSize,
                    checksumUrl = checksumUrl,
                    releaseUrl = releaseUrl
                )
            } finally {
                running.set(false)
                stopForegroundCompat(removeNotification = true)
                stopSelf()
            }
        }.also { it.start() }

        return START_REDELIVER_INTENT
    }

    private fun startForegroundSafe(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIF_ID_PROGRESS,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(NOTIF_ID_PROGRESS, notification)
        }
    }

    private fun stopForegroundCompat(removeNotification: Boolean) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(
                    if (removeNotification) STOP_FOREGROUND_REMOVE else STOP_FOREGROUND_DETACH
                )
            } else {
                @Suppress("DEPRECATION")
                stopForeground(removeNotification)
            }
        } catch (_: Exception) {
        }
    }

    private fun runResumableDownload(
        tag: String,
        apkUrl: String,
        apkName: String,
        expectedSize: Long,
        checksumUrl: String,
        releaseUrl: String
    ) {
        val updDir = updatesDir(this)
        updDir.mkdirs()
        val safeTag = tag.replace(Regex("[^a-zA-Z0-9._-]"), "_")
        val apkFile = File(updDir, "lyricstage-$safeTag.apk")
        val partFile = File(updDir, "lyricstage-$safeTag.apk.part")

        // Remove older version APKs & obsolete .part files for OTHER tags only
        // (NEVER delete our own .part file so resume works across restarts/Wi-Fi changes!)
        updDir.listFiles()?.forEach { f ->
            if (f.isFile && f.name != apkFile.name && f.name != partFile.name &&
                (f.name.endsWith(".apk") || f.name.endsWith(".apk.part"))
            ) {
                try { f.delete() } catch (_: Exception) {}
            }
        }

        // Already fully present on disk with matching size?
        if (apkFile.exists() && apkFile.length() >= 500_000L &&
            (expectedSize <= 0L || apkFile.length() == expectedSize)
        ) {
            val verified = verifySha256IfAvailable(apkFile, checksumUrl, apkName)
            if (verified != false) {
                saveReadyMeta(this, tag, apkFile.absolutePath, verified == true, apkFile.length(), releaseUrl)
                publishState(
                    status = "ready",
                    tag = tag,
                    progress = 1.0,
                    bytesDownloaded = apkFile.length(),
                    totalBytes = apkFile.length(),
                    label = "Update $tag ready to install",
                    apkPath = apkFile.absolutePath,
                    verifiedSha256 = verified == true,
                    error = ""
                )
                postReadyNotification(this, tag, apkFile.absolutePath, verified == true)
                return
            } else {
                try { apkFile.delete() } catch (_: Exception) {}
            }
        }

        var attempt = 0
        val maxAttempts = 24
        var lastError = "Network error"
        var totalExpected = expectedSize

        while (attempt < maxAttempts) {
            attempt++
            val existingBytes = if (partFile.exists()) partFile.length() else 0L
            var conn: HttpURLConnection? = null
            try {
                if (existingBytes > 0 && totalExpected > 0 && existingBytes == totalExpected) {
                    // Already downloaded all bytes in .part — jump straight to verification!
                    break
                }

                val initPct = if (totalExpected > 0) ((existingBytes * 100) / totalExpected).toInt().coerceIn(0, 99) else 0
                val initLabel = if (existingBytes > 0) {
                    "Resuming $tag (${formatMb(existingBytes)} MB saved)…"
                } else {
                    "Downloading LyricStage $tag…"
                }
                publishState(
                    status = "downloading",
                    tag = tag,
                    progress = if (totalExpected > 0) (existingBytes.toDouble() / totalExpected).coerceIn(0.01, 0.96) else 0.02,
                    bytesDownloaded = existingBytes,
                    totalBytes = totalExpected,
                    label = initLabel,
                    apkPath = "",
                    verifiedSha256 = false,
                    error = ""
                )
                updateProgressNotification(tag, initLabel, initPct, totalExpected <= 0L)

                conn = openResumableConnection(apkUrl, existingBytes)
                val code = conn.responseCode

                if (code == 416) {
                    // Range not satisfiable: either file is complete or stale
                    if (totalExpected > 0 && existingBytes >= totalExpected) {
                        break
                    }
                    try { partFile.delete() } catch (_: Exception) {}
                    continue
                }

                if (code != 200 && code != 206) {
                    throw IllegalStateException("Download server returned HTTP $code")
                }

                val isResumed = code == 206 && existingBytes > 0L
                val contentRange = conn.getHeaderField("Content-Range")
                val headerLen = conn.contentLengthLong
                if (isResumed && !contentRange.isNullOrBlank()) {
                    val slashIdx = contentRange.lastIndexOf('/')
                    if (slashIdx >= 0) {
                        val parsedTot = contentRange.substring(slashIdx + 1).trim().toLongOrNull()
                        if (parsedTot != null && parsedTot > 0L) totalExpected = parsedTot
                    }
                } else if (isResumed && headerLen > 0L) {
                    totalExpected = existingBytes + headerLen
                } else if (!isResumed && headerLen > 0L) {
                    totalExpected = headerLen
                }

                var downloaded = if (isResumed) existingBytes else 0L
                var lastUiPush = 0L

                conn.inputStream.use { inp ->
                    FileOutputStream(partFile, isResumed).use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = inp.read(buf)
                            if (n < 0) break
                            if (n == 0) continue
                            out.write(buf, 0, n)
                            downloaded += n

                            val now = System.currentTimeMillis()
                            if (now - lastUiPush >= 350L) {
                                lastUiPush = now
                                val frac = if (totalExpected > 0L) {
                                    (downloaded.toDouble() / totalExpected).coerceIn(0.0, 0.96)
                                } else {
                                    0.35
                                }
                                val pct = if (totalExpected > 0L) {
                                    ((downloaded * 100L) / totalExpected).toInt().coerceIn(0, 99)
                                } else {
                                    0
                                }
                                val label = if (totalExpected > 0L) {
                                    "Downloading $tag · ${formatMb(downloaded)} / ${formatMb(totalExpected)} MB ($pct%)"
                                } else {
                                    "Downloading $tag · ${formatMb(downloaded)} MB"
                                }
                                publishState(
                                    status = "downloading",
                                    tag = tag,
                                    progress = frac,
                                    bytesDownloaded = downloaded,
                                    totalBytes = totalExpected,
                                    label = label,
                                    apkPath = "",
                                    verifiedSha256 = false,
                                    error = ""
                                )
                                updateProgressNotification(tag, label, pct, totalExpected <= 0L)
                            }
                        }
                        out.flush()
                    }
                }

                if (totalExpected > 0L && partFile.length() < totalExpected) {
                    // Truncated mid-stream (e.g. Wi-Fi switched cleanly mid-read) — loop & resume!
                    throw java.io.IOException("Stream ended early at ${partFile.length()} / $totalExpected bytes")
                }
                if (partFile.length() < 500_000L) {
                    throw java.io.IOException("Downloaded APK appears incomplete (${partFile.length()} bytes)")
                }

                // Download completed! Exit retry loop to verify SHA-256.
                lastError = ""
                break
            } catch (e: Exception) {
                lastError = e.message ?: "Connection interrupted"
                val savedBytes = if (partFile.exists()) partFile.length() else 0L
                val pct = if (totalExpected > 0L) ((savedBytes * 100L) / totalExpected).toInt().coerceIn(0, 99) else 0
                val waitLabel = if (savedBytes > 0L && totalExpected > 0L) {
                    "Network changed — saved $pct% (${formatMb(savedBytes)} MB), resuming…"
                } else {
                    "Waiting for network to resume $tag…"
                }
                publishState(
                    status = "waiting_network",
                    tag = tag,
                    progress = if (totalExpected > 0L) (savedBytes.toDouble() / totalExpected).coerceIn(0.0, 0.96) else 0.05,
                    bytesDownloaded = savedBytes,
                    totalBytes = totalExpected,
                    label = waitLabel,
                    apkPath = "",
                    verifiedSha256 = false,
                    error = ""
                )
                updateProgressNotification(tag, waitLabel, pct, totalExpected <= 0L)
                waitForNetworkOrBackoff(attempt)
            } finally {
                try { conn?.disconnect() } catch (_: Exception) {}
            }
        }

        if (lastError.isNotEmpty() || !partFile.exists() || partFile.length() < 500_000L) {
            publishState(
                status = "error",
                tag = tag,
                progress = if (totalExpected > 0L && partFile.exists()) (partFile.length().toDouble() / totalExpected).coerceIn(0.0, 0.96) else 0.0,
                bytesDownloaded = if (partFile.exists()) partFile.length() else 0L,
                totalBytes = totalExpected,
                label = "Paused — tap Update to resume ($lastError)",
                apkPath = "",
                verifiedSha256 = false,
                error = lastError
            )
            return
        }

        // Verify SHA-256 (streaming — zero large memory spike)
        publishState(
            status = "verifying",
            tag = tag,
            progress = 0.98,
            bytesDownloaded = partFile.length(),
            totalBytes = partFile.length(),
            label = "Verifying $tag checksum…",
            apkPath = "",
            verifiedSha256 = false,
            error = ""
        )
        updateProgressNotification(tag, "Verifying $tag integrity…", 98, false)

        val verified = verifySha256IfAvailable(partFile, checksumUrl, apkName)
        if (verified == false) {
            try { partFile.delete() } catch (_: Exception) {}
            publishState(
                status = "error",
                tag = tag,
                progress = 0.0,
                bytesDownloaded = 0L,
                totalBytes = totalExpected,
                label = "SHA-256 verification failed — aborted safely",
                apkPath = "",
                verifiedSha256 = false,
                error = "APK SHA-256 checksum mismatch"
            )
            return
        }

        if (apkFile.exists()) {
            try { apkFile.delete() } catch (_: Exception) {}
        }
        val moved = partFile.renameTo(apkFile)
        if (!moved) {
            partFile.copyTo(apkFile, overwrite = true)
            try { partFile.delete() } catch (_: Exception) {}
        }

        val finalLen = apkFile.length()
        val isVerified = verified == true
        saveReadyMeta(this, tag, apkFile.absolutePath, isVerified, finalLen, releaseUrl)

        publishState(
            status = "ready",
            tag = tag,
            progress = 1.0,
            bytesDownloaded = finalLen,
            totalBytes = finalLen,
            label = "Update $tag ready — tap to install",
            apkPath = apkFile.absolutePath,
            verifiedSha256 = isVerified,
            error = ""
        )

        // Post high-priority out-of-app notification so user can tap "Install Update" from anywhere!
        postReadyNotification(this, tag, apkFile.absolutePath, isVerified)
    }

    /**
     * Follows HTTP 301/302/303/307/308 redirects explicitly so `Range: bytes=<offset>-`
     * is preserved on GitHub's redirected CDN download URL.
     */
    private fun openResumableConnection(initialUrl: String, offsetBytes: Long): HttpURLConnection {
        var currentUrl = initialUrl
        for (hop in 0 until 8) {
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 20_000
                readTimeout = 30_000
                setRequestProperty("User-Agent", "LyricStage-Android-Updater")
                setRequestProperty("Accept", "*/*")
                if (offsetBytes > 0L) {
                    setRequestProperty("Range", "bytes=$offsetBytes-")
                }
            }
            val code = conn.responseCode
            if (code in listOf(301, 302, 303, 307, 308)) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) throw IllegalStateException("Redirect without Location")
                currentUrl = URL(URL(currentUrl), loc).toString()
                continue
            }
            return conn
        }
        throw IllegalStateException("Too many redirects while downloading update")
    }

    /**
     * Waits for an active internet network after a Wi-Fi drop/switch using
     * ConnectivityManager.NetworkCallback, or falls back to short backoff.
     */
    private fun waitForNetworkOrBackoff(attempt: Int) {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (cm == null) {
            Thread.sleep((attempt.coerceAtMost(5) * 3000L))
            return
        }
        val activeCap = cm.getNetworkCapabilities(cm.activeNetwork)
        val hasNet = activeCap?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
        if (hasNet) {
            // Brief settle pause when switching between Wi-Fi / cellular
            Thread.sleep((attempt.coerceAtMost(4) * 2000L))
            return
        }
        val latch = CountDownLatch(1)
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                latch.countDown()
            }
        }
        try {
            val req = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.registerNetworkCallback(req, cb)
            // Wait up to 90s for Wi-Fi / mobile data to come back
            latch.await(90, TimeUnit.SECONDS)
        } catch (_: Exception) {
            Thread.sleep(5000L)
        } finally {
            try { cm.unregisterNetworkCallback(cb) } catch (_: Exception) {}
        }
        // Small settle delay so DNS & routing finish coming up on the new network
        try { Thread.sleep(1500L) } catch (_: Exception) {}
    }

    /**
     * Returns true if verified, false if MISMATCH (corrupt!), or null if checksum file unavailable.
     */
    private fun verifySha256IfAvailable(file: File, checksumUrl: String, apkName: String): Boolean? {
        if (checksumUrl.isEmpty() || apkName.isEmpty()) return null
        try {
            val conn = openResumableConnection(checksumUrl, 0L)
            try {
                if (conn.responseCode != 200) return null
                val body = conn.inputStream.bufferedReader().use { it.readText() }
                var expected: String? = null
                for (raw in body.split(Regex("\\r?\\n"))) {
                    val line = raw.trim()
                    if (line.endsWith(" $apkName") || line.endsWith("*$apkName")) {
                        val tok = line.split(Regex("\\s+")).firstOrNull()?.lowercase().orEmpty()
                        if (Regex("^[0-9a-f]{64}$").matches(tok)) {
                            expected = tok
                            break
                        }
                    }
                }
                if (expected == null) return null
                val md = MessageDigest.getInstance("SHA-256")
                FileInputStream(file).use { fis ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = fis.read(buf)
                        if (n < 0) break
                        if (n > 0) md.update(buf, 0, n)
                    }
                }
                val actual = md.digest().joinToString("") { "%02x".format(it) }
                return actual == expected
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            return null
        }
    }

    private fun buildProgressNotification(
        tag: String,
        text: String,
        progressPct: Int,
        indeterminate: Boolean
    ): Notification {
        val openAppIntent = packageManager.getLaunchIntentForPackage(packageName)
        val openPi = openAppIntent?.let {
            PendingIntent.getActivity(
                this,
                47861,
                it,
                PendingIntent.FLAG_UPDATE_CURRENT or
                    (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
            )
        }
        return NotificationCompat.Builder(this, CHANNEL_PROGRESS)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("LyricStage Update $tag")
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setProgress(100, progressPct.coerceIn(0, 100), indeterminate)
            .apply { if (openPi != null) setContentIntent(openPi) }
            .build()
    }

    private fun updateProgressNotification(
        tag: String,
        text: String,
        progressPct: Int,
        indeterminate: Boolean
    ) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.notify(NOTIF_ID_PROGRESS, buildProgressNotification(tag, text, progressPct, indeterminate))
    }

    private fun formatMb(bytes: Long): String = String.format(java.util.Locale.US, "%.1f", bytes / (1024.0 * 1024.0))

    companion object {
        const val EXTRA_TAG = "tag"
        const val EXTRA_APK_URL = "apkUrl"
        const val EXTRA_APK_NAME = "apkName"
        const val EXTRA_APK_SIZE = "apkSizeBytes"
        const val EXTRA_CHECKSUM_URL = "checksumUrl"
        const val EXTRA_RELEASE_URL = "releaseUrl"

        const val CHANNEL_PROGRESS = "lyricstage_update_progress"
        const val CHANNEL_READY = "lyricstage_update_ready"
        const val NOTIF_ID_PROGRESS = 47861
        const val NOTIF_ID_READY = 47862

        @Volatile var liveState: Map<String, Any> = mapOf("status" to "idle")
        @Volatile var onStateChanged: ((Map<String, Any>) -> Unit)? = null

        fun updatesDir(context: Context): File = File(context.filesDir, "updates")

        fun readyMetaFile(context: Context): File = File(updatesDir(context), "ready_update.json")

        fun ensureChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            if (nm.getNotificationChannel(CHANNEL_PROGRESS) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_PROGRESS,
                        "Update Downloads",
                        NotificationManager.IMPORTANCE_LOW
                    ).apply {
                        description = "Shows background download progress for LyricStage updates"
                        setShowBadge(false)
                    }
                )
            }
            if (nm.getNotificationChannel(CHANNEL_READY) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_READY,
                        "Updates Ready to Install",
                        NotificationManager.IMPORTANCE_HIGH
                    ).apply {
                        description = "Notifies you when a downloaded LyricStage update is ready to install"
                    }
                )
            }
        }

        fun publishState(
            status: String,
            tag: String,
            progress: Double,
            bytesDownloaded: Long,
            totalBytes: Long,
            label: String,
            apkPath: String,
            verifiedSha256: Boolean,
            error: String
        ) {
            val state = mapOf<String, Any>(
                "status" to status,
                "tag" to tag,
                "progress" to progress,
                "bytesDownloaded" to bytesDownloaded,
                "totalBytes" to totalBytes,
                "label" to label,
                "apkPath" to apkPath,
                "verifiedSha256" to verifiedSha256,
                "error" to error
            )
            liveState = state
            try {
                onStateChanged?.invoke(state)
            } catch (_: Exception) {
            }
        }

        fun saveReadyMeta(
            context: Context,
            tag: String,
            apkPath: String,
            verifiedSha256: Boolean,
            sizeBytes: Long,
            releaseUrl: String
        ) {
            try {
                val f = readyMetaFile(context)
                f.parentFile?.mkdirs()
                val obj = JSONObject().apply {
                    put("tag", tag)
                    put("apkPath", apkPath)
                    put("verifiedSha256", verifiedSha256)
                    put("sizeBytes", sizeBytes)
                    put("releaseUrl", releaseUrl)
                    put("downloadedAt", System.currentTimeMillis())
                }
                f.writeText(obj.toString())
            } catch (_: Exception) {
            }
        }

        fun readReadyUpdate(context: Context): Map<String, Any>? {
            try {
                val f = readyMetaFile(context)
                if (!f.exists()) return null
                val obj = JSONObject(f.readText())
                val tag = obj.optString("tag", "")
                val apkPath = obj.optString("apkPath", "")
                if (tag.isEmpty() || apkPath.isEmpty()) return null
                val apkFile = File(apkPath)
                if (!apkFile.exists() || apkFile.length() < 500_000L) return null
                return mapOf(
                    "status" to "ready",
                    "tag" to tag,
                    "apkPath" to apkPath,
                    "verifiedSha256" to obj.optBoolean("verifiedSha256", false),
                    "bytesDownloaded" to apkFile.length(),
                    "totalBytes" to apkFile.length(),
                    "progress" to 1.0,
                    "label" to "Update $tag ready — tap to install",
                    "releaseUrl" to obj.optString("releaseUrl", ""),
                    "error" to ""
                )
            } catch (_: Exception) {
                return null
            }
        }

        fun clearReadyUpdate(context: Context) {
            try {
                readyMetaFile(context).delete()
                updatesDir(context).listFiles()?.forEach { f ->
                    if (f.isFile && f.name.endsWith(".apk")) {
                        try { f.delete() } catch (_: Exception) {}
                    }
                }
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                nm?.cancel(NOTIF_ID_READY)
                if (liveState["status"] == "ready") {
                    liveState = mapOf("status" to "idle")
                }
            } catch (_: Exception) {
            }
        }

        fun postReadyNotification(
            context: Context,
            tag: String,
            apkPath: String,
            verifiedSha256: Boolean
        ) {
            ensureChannels(context)
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            val installIntent = Intent(context, UpdateInstallReceiver::class.java).apply {
                putExtra(UpdateInstallReceiver.EXTRA_APK_PATH, apkPath)
            }
            val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
                (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
            val installPi = PendingIntent.getBroadcast(context, NOTIF_ID_READY, installIntent, piFlags)

            val note = NotificationCompat.Builder(context, CHANNEL_READY)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("Install Update — LyricStage $tag")
                .setContentText(
                    if (verifiedSha256)
                        "Update downloaded & verified. Tap to install now."
                    else
                        "Update downloaded and ready. Tap to install now."
                )
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(false)
                .setContentIntent(installPi)
                .addAction(0, "Install Update", installPi)
                .build()

            nm.notify(NOTIF_ID_READY, note)
        }

        fun getCurrentState(context: Context): Map<String, Any> {
            val st = liveState
            val status = st["status"] as? String ?: "idle"
            if (status == "downloading" || status == "waiting_network" || status == "verifying") {
                return st
            }
            val ready = readReadyUpdate(context)
            if (ready != null) return ready
            return st
        }
    }
}
