package app.lyricstage.users

import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentUris
import android.content.Context
import android.content.ContentValues
import android.content.Intent
import androidx.core.app.NotificationCompat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.view.WindowManager
import androidx.core.content.FileProvider
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import com.ryanheise.audioservice.AudioServiceActivity
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.ByteBuffer

class MainActivity : AudioServiceActivity() {
    companion object {
        private const val SHARE_SHORTCUT_ID = "import_to_lyricstage"
        private const val SHARE_CATEGORY = "app.lyricstage.users.category.SHARE_SONG_LINK"
        @Volatile private var pendingSharedText: String? = null
    }

    private val channelName = "app.lyricstage.users/media_store"
    private val pickAudioReqCode = 47851
    private val pickImageReqCode = 47852
    private var mediaChannel: MethodChannel? = null
    private var pendingPickResult: MethodChannel.Result? = null
    private var pendingImageResult: MethodChannel.Result? = null
    @Volatile private var ytDlpInitialized = false
    @Volatile private var ytDlpAutoUpdatedSession = false
    private val ytDlpLock = Any()

    // CRITICAL: Keep the shared AudioService FlutterEngine alive when the user
    // swipes LyricStage away from Android Recents so playback & background
    // updates continue uninterrupted!
    override fun shouldDestroyEngineWithHost(): Boolean = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        publishDirectShareShortcut()
        extractSharedText(intent)?.let { shared ->
            pendingSharedText = shared
            reportDirectShareUsed()
        }
    }

    override fun onResume() {
        super.onResume()
        if (pendingSharedText != null) {
            dispatchPendingSharedText()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val shared = extractSharedText(intent)
        if (!shared.isNullOrBlank()) {
            pendingSharedText = shared
            reportDirectShareUsed()
            dispatchPendingSharedText()
        }
    }

    private fun publishDirectShareShortcut() {
        try {
            val shortcutIntent = Intent(this, MainActivity::class.java).apply {
                action = Intent.ACTION_VIEW
            }
            val shortcut = ShortcutInfoCompat.Builder(this, SHARE_SHORTCUT_ID)
                .setShortLabel("Import to LyricStage")
                .setLongLabel("Import song to LyricStage")
                .setIcon(IconCompat.createWithResource(this, R.mipmap.ic_launcher))
                .setIntent(shortcutIntent)
                .setLongLived(true)
                .setCategories(setOf(SHARE_CATEGORY))
                .setRank(0)
                .build()
            ShortcutManagerCompat.pushDynamicShortcut(this, shortcut)
        } catch (_: Exception) {
        }
    }

    private fun reportDirectShareUsed() {
        try {
            ShortcutManagerCompat.reportShortcutUsed(this, SHARE_SHORTCUT_ID)
        } catch (_: Exception) {
        }
    }

    private fun dispatchPendingSharedText() {
        val shared = pendingSharedText ?: return
        val ch = mediaChannel ?: return
        runOnUiThread {
            try {
                ch.invokeMethod("onSharedText", shared, object : MethodChannel.Result {
                    override fun success(result: Any?) {
                        if (result == true && pendingSharedText == shared) {
                            pendingSharedText = null
                        }
                    }

                    override fun error(code: String, msg: String?, details: Any?) {}
                    override fun notImplemented() {}
                })
            } catch (_: Exception) {
            }
        }
    }

    private fun extractSharedText(intent: Intent?): String? {
        if (intent == null) return null
        if (intent.action == Intent.ACTION_SEND &&
            (intent.type == null || intent.type?.startsWith("text/") == true)
        ) {
            val txt = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim()
            if (!txt.isNullOrEmpty()) return txt
            val subj = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim()
            if (!subj.isNullOrEmpty()) return subj
            val clip = intent.clipData
            if (clip != null && clip.itemCount > 0) {
                val coerced = clip.getItemAt(0)?.coerceToText(this)?.toString()?.trim()
                if (!coerced.isNullOrEmpty()) return coerced
            }
        }
        return null
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val ch = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, channelName)
        mediaChannel = ch
        UpdateDownloadService.onStateChanged = { state ->
            runOnUiThread {
                try {
                    mediaChannel?.invokeMethod("onUpdateDownloadState", state)
                } catch (_: Exception) {
                }
            }
        }
        ch.setMethodCallHandler { call, result ->
                when (call.method) {
                    "scanAudioFiles" -> {
                        Thread {
                            try {
                                val items = queryAudioFiles()
                                runOnUiThread { result.success(items) }
                            } catch (e: Exception) {
                                runOnUiThread { result.error("SCAN_ERROR", e.message, null) }
                            }
                        }.start()
                    }
                    "saveToMusicFolder" -> {
                        val srcPath = call.argument<String>("sourcePath") ?: ""
                        val fileName = call.argument<String>("fileName") ?: "track.mp3"
                        val mimeType = call.argument<String>("mimeType") ?: "audio/mpeg"
                        val title = call.argument<String>("title") ?: ""
                        val artist = call.argument<String>("artist") ?: ""
                        val subFolder = call.argument<String>("subFolder") ?: "LyricStage"
                        Thread {
                            try {
                                val info = saveFileToMusic(srcPath, fileName, mimeType, title, artist, subFolder)
                                runOnUiThread { result.success(info) }
                            } catch (e: Exception) {
                                runOnUiThread { result.error("SAVE_ERROR", e.message, null) }
                            }
                        }.start()
                    }
                    "extractAudioFromMp4" -> {
                        val srcPath = call.argument<String>("sourcePath") ?: ""
                        val destPath = call.argument<String>("destPath") ?: ""
                        Thread {
                            try {
                                val size = remuxAudioTrackFromMp4(srcPath, destPath)
                                runOnUiThread { result.success(size) }
                            } catch (e: Exception) {
                                runOnUiThread { result.error("REMUX_ERROR", e.message, null) }
                            }
                        }.start()
                    }
                    "canInstallPackages" -> {
                        val ok = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            packageManager.canRequestPackageInstalls()
                        } else {
                            true
                        }
                        result.success(ok)
                    }
                    "installApk" -> {
                        val apkPath = call.argument<String>("apkPath") ?: ""
                        try {
                            val status = launchApkInstaller(apkPath)
                            result.success(status)
                        } catch (e: Exception) {
                            result.error("INSTALL_ERROR", e.message, null)
                        }
                    }
                    "startBackgroundUpdateDownload" -> {
                        val tag = call.argument<String>("tag") ?: ""
                        val apkUrl = call.argument<String>("apkUrl") ?: ""
                        val apkName = call.argument<String>("apkName") ?: ""
                        val apkSizeBytes = (call.argument<Number>("apkSizeBytes")?.toLong()) ?: 0L
                        val checksumUrl = call.argument<String>("checksumUrl") ?: ""
                        val releaseUrl = call.argument<String>("releaseUrl") ?: ""
                        try {
                            val svcIntent = Intent(this, UpdateDownloadService::class.java).apply {
                                putExtra(UpdateDownloadService.EXTRA_TAG, tag)
                                putExtra(UpdateDownloadService.EXTRA_APK_URL, apkUrl)
                                putExtra(UpdateDownloadService.EXTRA_APK_NAME, apkName)
                                putExtra(UpdateDownloadService.EXTRA_APK_SIZE, apkSizeBytes)
                                putExtra(UpdateDownloadService.EXTRA_CHECKSUM_URL, checksumUrl)
                                putExtra(UpdateDownloadService.EXTRA_RELEASE_URL, releaseUrl)
                            }
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                                startForegroundService(svcIntent)
                            } else {
                                startService(svcIntent)
                            }
                            result.success(UpdateDownloadService.getCurrentState(applicationContext))
                        } catch (e: Exception) {
                            result.error("UPDATE_SVC_ERROR", e.message, null)
                        }
                    }
                    "getUpdateDownloadState" -> {
                        result.success(UpdateDownloadService.getCurrentState(applicationContext))
                    }
                    "showUpdateReadyNotification" -> {
                        val tag = call.argument<String>("tag") ?: ""
                        val apkPath = call.argument<String>("apkPath") ?: ""
                        val verified = call.argument<Boolean>("verifiedSha256") ?: false
                        if (tag.isNotEmpty() && apkPath.isNotEmpty()) {
                            UpdateDownloadService.postReadyNotification(applicationContext, tag, apkPath, verified)
                        }
                        result.success(true)
                    }
                    "clearReadyUpdate" -> {
                        UpdateDownloadService.clearReadyUpdate(applicationContext)
                        result.success(true)
                    }
                    "copyContentUriToFile" -> {
                        val uriStr = call.argument<String>("contentUri") ?: ""
                        val destPath = call.argument<String>("destPath") ?: ""
                        Thread {
                            try {
                                val uri = Uri.parse(uriStr)
                                val dest = File(destPath)
                                dest.parentFile?.mkdirs()
                                contentResolver.openInputStream(uri)?.use { input ->
                                    FileOutputStream(dest).use { output ->
                                        input.copyTo(output)
                                    }
                                } ?: throw IllegalStateException("Cannot open audio URI")
                                runOnUiThread { result.success(dest.length()) }
                            } catch (e: Exception) {
                                runOnUiThread { result.error("COPY_ERROR", e.message, null) }
                            }
                        }.start()
                    }
                    "pickAudioFile" -> {
                        if (pendingPickResult != null) {
                            result.error("BUSY", "File picker already open", null)
                            return@setMethodCallHandler
                        }
                        pendingPickResult = result
                        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                            addCategory(Intent.CATEGORY_OPENABLE)
                            type = "audio/*"
                        }
                        @Suppress("DEPRECATION")
                        startActivityForResult(intent, pickAudioReqCode)
                    }
                    "pickImageFile" -> {
                        if (pendingImageResult != null) {
                            result.error("BUSY", "Image picker already open", null)
                            return@setMethodCallHandler
                        }
                        pendingImageResult = result
                        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                            addCategory(Intent.CATEGORY_OPENABLE)
                            type = "image/*"
                        }
                        @Suppress("DEPRECATION")
                        startActivityForResult(intent, pickImageReqCode)
                    }
                    "consumeInitialSharedText" -> {
                        val txt = pendingSharedText
                        pendingSharedText = null
                        result.success(txt)
                    }
                    "setKeepScreenOn" -> {
                        val enabled = call.argument<Boolean>("enabled") ?: false
                        runOnUiThread {
                            if (enabled) {
                                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                            } else {
                                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                            }
                            result.success(true)
                        }
                    }
                    "ytDlpDownloadAudio" -> {
                        val url = call.argument<String>("url") ?: ""
                        val outputDir = call.argument<String>("outputDir") ?: ""
                        val filePrefix = call.argument<String>("filePrefix") ?: "ytdlp_audio"
                        val autoUpdateOnRetry = call.argument<Boolean>("autoUpdateOnRetry") ?: true
                        Thread {
                            try {
                                val info = downloadAudioWithYtDlp(url, outputDir, filePrefix, autoUpdateOnRetry)
                                runOnUiThread { result.success(info) }
                            } catch (e: Exception) {
                                runOnUiThread {
                                    result.error("YTDLP_ERROR", e.message ?: "yt-dlp failed", null)
                                }
                            }
                        }.start()
                    }
                    "ytDlpUpdate" -> {
                        val nightly = call.argument<Boolean>("nightly") ?: false
                        Thread {
                            try {
                                ensureYtDlpInitialized()
                                val channel = if (nightly) {
                                    YoutubeDL.UpdateChannel.NIGHTLY
                                } else {
                                    YoutubeDL.UpdateChannel.STABLE
                                }
                                val status = YoutubeDL.getInstance().updateYoutubeDL(applicationContext, channel)
                                val ver = YoutubeDL.getInstance().version(applicationContext) ?: ""
                                runOnUiThread {
                                    result.success(
                                        mapOf(
                                            "status" to (status?.name ?: "DONE"),
                                            "version" to ver
                                        )
                                    )
                                }
                            } catch (e: Exception) {
                                runOnUiThread {
                                    result.error("YTDLP_UPDATE_ERROR", e.message ?: "yt-dlp update failed", null)
                                }
                            }
                        }.start()
                    }
                    "ytDlpVersion" -> {
                        Thread {
                            try {
                                ensureYtDlpInitialized()
                                val ver = YoutubeDL.getInstance().version(applicationContext) ?: ""
                                runOnUiThread { result.success(ver) }
                            } catch (e: Exception) {
                                runOnUiThread { result.success("") }
                            }
                        }.start()
                    }
                    "shareFile" -> {
                        val filePath = call.argument<String>("path") ?: ""
                        val mimeType = call.argument<String>("mimeType") ?: "*/*"
                        val title = call.argument<String>("title") ?: "Share via LyricStage"
                        try {
                            shareFileViaSheet(filePath, mimeType, title)
                            result.success(true)
                        } catch (e: Exception) {
                            result.error("SHARE_ERROR", e.message, null)
                        }
                    }
                    "saveMediaToGallery" -> {
                        val srcPath = call.argument<String>("sourcePath") ?: ""
                        val fileName = call.argument<String>("fileName") ?: "lyricstage_clip"
                        val mimeType = call.argument<String>("mimeType") ?: "image/png"
                        val kind = call.argument<String>("kind") ?: "image"
                        val subFolder = call.argument<String>("subFolder") ?: "LyricStage"
                        Thread {
                            try {
                                val info = saveMediaFileToGallery(srcPath, fileName, mimeType, kind, subFolder)
                                runOnUiThread { result.success(info) }
                            } catch (e: Exception) {
                                runOnUiThread { result.error("GALLERY_SAVE_ERROR", e.message, null) }
                            }
                        }.start()
                    }
                    "renderKaraokeVideoClip" -> {
                        val outputPath = call.argument<String>("outputPath") ?: ""
                        val audioPath = call.argument<String>("audioPath") ?: ""
                        val coverPath = call.argument<String>("coverPath")
                        val title = call.argument<String>("title") ?: "LyricStage"
                        val artist = call.argument<String>("artist") ?: ""
                        val aspect = call.argument<String>("aspect") ?: "9:16"
                        val theme = call.argument<String>("theme") ?: "midnight"
                        val bgDeepColor = (call.argument<Number>("bgDeepColor")?.toLong() ?: 0xFF120814L).toInt()
                        val accentColor = (call.argument<Number>("accentColor")?.toLong() ?: 0xFFFF8CC6L).toInt()
                        val litColor = (call.argument<Number>("litColor")?.toLong() ?: 0xFFFFB3DBL).toInt()
                        val startMs = (call.argument<Number>("startMs")?.toLong()) ?: 0L
                        val endMs = (call.argument<Number>("endMs")?.toLong()) ?: 10_000L
                        @Suppress("UNCHECKED_CAST")
                        val rawCues = (call.argument<List<Map<String, Any?>>>("cues")) ?: emptyList()
                        val cueSpecs = rawCues.map { m ->
                            KaraokeReelEncoder.CueSpec(
                                text = (m["text"] ?: "").toString(),
                                secondaryText = (m["secondaryText"] ?: "").toString(),
                                startMs = (m["startMs"] as? Number)?.toLong() ?: 0L,
                                endMs = (m["endMs"] as? Number)?.toLong() ?: 0L,
                            )
                        }
                        val req = KaraokeReelEncoder.RenderRequest(
                            outputPath = outputPath,
                            audioPath = audioPath,
                            coverPath = coverPath,
                            title = title,
                            artist = artist,
                            aspect = aspect,
                            theme = theme,
                            bgDeepColor = bgDeepColor,
                            accentColor = accentColor,
                            litColor = litColor,
                            startMs = startMs,
                            endMs = endMs,
                            cues = cueSpecs,
                        )
                        Thread {
                            try {
                                val res = KaraokeReelEncoder.render(req) { pct, msg ->
                                    runOnUiThread {
                                        try {
                                            mediaChannel?.invokeMethod(
                                                "onClipRenderProgress",
                                                mapOf("progress" to pct, "message" to msg)
                                            )
                                        } catch (_: Exception) {}
                                    }
                                }
                                runOnUiThread { result.success(res) }
                            } catch (e: InterruptedException) {
                                runOnUiThread { result.error("CANCELLED", "Render cancelled", null) }
                            } catch (e: Exception) {
                                runOnUiThread { result.error("RENDER_ERROR", e.message ?: "Video render failed", null) }
                            }
                        }.start()
                    }
                    "cancelKaraokeVideoClip" -> {
                        KaraokeReelEncoder.cancelActiveRender()
                        result.success(true)
                    }
                    "showTaskNotification" -> {
                        val title = call.argument<String>("title") ?: "LyricStage"
                        val body = call.argument<String>("body") ?: ""
                        val isError = call.argument<Boolean>("isError") ?: false
                        try {
                            postTaskNotification(title, body, isError)
                            result.success(true)
                        } catch (e: Exception) {
                            result.success(false)
                        }
                    }
                    else -> result.notImplemented()
                }
            }
        if (pendingSharedText != null) {
            dispatchPendingSharedText()
        }
    }

    /**
     * Extracts ONLY the compressed audio track from a muxed MP4 file into a pure M4A
     * container using Android's native MediaExtractor + MediaMuxer (zero re-encoding,
     * fast ~200ms, dramatically smaller file size).
     */
    private fun remuxAudioTrackFromMp4(srcPath: String, destPath: String): Long {
        val src = File(srcPath)
        if (!src.exists() || src.length() < 4096L) {
            throw IllegalArgumentException("Source MP4 file missing or empty")
        }
        val dest = File(destPath)
        dest.parentFile?.mkdirs()
        if (dest.exists()) dest.delete()

        val extractor = MediaExtractor()
        var muxer: MediaMuxer? = null
        var muxerStarted = false
        try {
            extractor.setDataSource(src.absolutePath)
            var audioTrackIndex = -1
            var audioFormat: MediaFormat? = null
            for (i in 0 until extractor.trackCount) {
                val fmt = extractor.getTrackFormat(i)
                val mime = fmt.getString(MediaFormat.KEY_MIME) ?: ""
                if (mime.startsWith("audio/")) {
                    audioTrackIndex = i
                    audioFormat = fmt
                    break
                }
            }
            if (audioTrackIndex < 0 || audioFormat == null) {
                throw IllegalStateException("No audio track found in downloaded stream")
            }

            extractor.selectTrack(audioTrackIndex)
            muxer = MediaMuxer(dest.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            val dstTrack = muxer.addTrack(audioFormat)
            muxer.start()
            muxerStarted = true

            val maxInput = if (audioFormat.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) {
                maxOf(65536, audioFormat.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE))
            } else {
                256 * 1024
            }
            val buffer = ByteBuffer.allocate(maxInput)
            val info = MediaCodec.BufferInfo()
            while (true) {
                info.offset = 0
                info.size = extractor.readSampleData(buffer, 0)
                if (info.size < 0) break
                info.presentationTimeUs = extractor.sampleTime
                val sampleFlags = extractor.sampleFlags
                var codecFlags = 0
                if ((sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC) != 0) {
                    codecFlags = codecFlags or MediaCodec.BUFFER_FLAG_KEY_FRAME
                }
                if ((sampleFlags and MediaExtractor.SAMPLE_FLAG_PARTIAL_FRAME) != 0) {
                    codecFlags = codecFlags or MediaCodec.BUFFER_FLAG_PARTIAL_FRAME
                }
                info.flags = codecFlags
                muxer.writeSampleData(dstTrack, buffer, info)
                extractor.advance()
            }
        } catch (e: Exception) {
            if (dest.exists()) dest.delete()
            throw e
        } finally {
            try {
                if (muxerStarted) muxer?.stop()
            } catch (_: Exception) {
            }
            try {
                muxer?.release()
            } catch (_: Exception) {
            }
            try {
                extractor.release()
            } catch (_: Exception) {
            }
        }
        val outLen = dest.length()
        if (outLen < 2048L) {
            dest.delete()
            throw IllegalStateException("Extracted audio track was empty")
        }
        return outLen
    }

    /**
     * Triggers Android's native package installer for a downloaded release APK via FileProvider.
     * On Android 8+, opens "Install unknown apps" permission screen first if not granted yet.
     */
    private fun launchApkInstaller(apkPath: String): String {
        val file = File(apkPath)
        if (!file.exists() || file.length() < 100_000L) {
            throw IllegalArgumentException("Downloaded APK file missing or incomplete")
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
            val permIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:$packageName")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(permIntent)
            return "needs_permission"
        }

        val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        startActivity(installIntent)
        return "launched"
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == pickAudioReqCode || requestCode == pickImageReqCode) {
            val isImage = requestCode == pickImageReqCode
            val cb = if (isImage) pendingImageResult else pendingPickResult
            if (isImage) pendingImageResult = null else pendingPickResult = null
            if (cb == null) return
            if (resultCode != Activity.RESULT_OK || data?.data == null) {
                cb.success(null)
                return
            }
            val uri = data.data!!
            Thread {
                try {
                    var displayName = if (isImage) "cover.jpg" else "track.mp3"
                    contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                        if (c.moveToFirst()) {
                            val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                            if (idx >= 0) displayName = c.getString(idx) ?: displayName
                        }
                    }
                    val safeName = displayName.replace(Regex("[^a-zA-Z0-9._-]"), "_")
                    val prefix = if (isImage) "ls_img_" else "ls_pick_"
                    val tmp = File(cacheDir, "${prefix}${System.currentTimeMillis()}_$safeName")
                    contentResolver.openInputStream(uri)?.use { inp ->
                        FileOutputStream(tmp).use { out -> inp.copyTo(out) }
                    } ?: throw IllegalStateException("Cannot read selected file")
                    runOnUiThread {
                        cb.success(mapOf("path" to tmp.absolutePath, "name" to displayName))
                    }
                } catch (e: Exception) {
                    runOnUiThread { cb.error("PICK_ERROR", e.message, null) }
                }
            }.start()
            return
        }
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
    }

    private fun queryAudioFiles(): List<Map<String, Any?>> {
        val list = mutableListOf<Map<String, Any?>>()
        val collection = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL)
        } else {
            MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
        }

        val cols = mutableListOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.DISPLAY_NAME,
            MediaStore.Audio.Media.TITLE,
            MediaStore.Audio.Media.ARTIST,
            MediaStore.Audio.Media.DURATION,
            MediaStore.Audio.Media.SIZE,
            MediaStore.Audio.Media.MIME_TYPE,
            MediaStore.Audio.Media.DATE_MODIFIED
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            cols.add(MediaStore.Audio.Media.RELATIVE_PATH)
        } else {
            @Suppress("DEPRECATION")
            cols.add(MediaStore.Audio.Media.DATA)
        }

        val sort = "${MediaStore.Audio.Media.DATE_MODIFIED} DESC"
        contentResolver.query(collection, cols.toTypedArray(), null, null, sort)?.use { cursor ->
            val idIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media._ID)
            val nameIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DISPLAY_NAME)
            val titleIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.TITLE)
            val artistIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.ARTIST)
            val durIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DURATION)
            val sizeIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.SIZE)
            val mimeIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.MIME_TYPE)
            val modIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DATE_MODIFIED)
            val relIdx = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                cursor.getColumnIndex(MediaStore.Audio.Media.RELATIVE_PATH)
            } else {
                @Suppress("DEPRECATION")
                cursor.getColumnIndex(MediaStore.Audio.Media.DATA)
            }

            while (cursor.moveToNext()) {
                val id = cursor.getLong(idIdx)
                val size = cursor.getLong(sizeIdx)
                if (size < 16384L) continue // skip tiny UI notification blips < 16 KB
                val displayName = cursor.getString(nameIdx) ?: continue
                val title = cursor.getString(titleIdx) ?: displayName
                val artistRaw = cursor.getString(artistIdx) ?: ""
                val artist = if (artistRaw == "<unknown>") "" else artistRaw
                val durationMs = cursor.getLong(durIdx)
                val mime = cursor.getString(mimeIdx) ?: "audio/mpeg"
                val mod = cursor.getLong(modIdx)
                val relOrData = if (relIdx >= 0) (cursor.getString(relIdx) ?: "") else ""
                val folder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    relOrData.trimEnd('/')
                } else {
                    File(relOrData).parentFile?.name ?: "Storage"
                }
                val contentUri = ContentUris.withAppendedId(collection, id).toString()
                val stableKey = "${folder.lowercase()}/${displayName.lowercase()}::$size"

                list.add(
                    mapOf(
                        "mediaId" to id.toString(),
                        "stableKey" to stableKey,
                        "displayName" to displayName,
                        "title" to title,
                        "artist" to artist,
                        "folder" to folder,
                        "durationMs" to durationMs,
                        "sizeBytes" to size,
                        "mimeType" to mime,
                        "dateModifiedSec" to mod,
                        "contentUri" to contentUri
                    )
                )
            }
        }
        return list
    }

    private fun saveFileToMusic(
        srcPath: String,
        rawFileName: String,
        mimeType: String,
        title: String,
        artist: String,
        subFolder: String
    ): Map<String, String> {
        val src = File(srcPath)
        if (!src.exists()) throw IllegalArgumentException("Source file not found")
        val srcLen = src.length()
        val cleanName = rawFileName.replace(Regex("[<>:\"/\\\\|?*\\x00-\\x1F]"), "_").trim()
        val safeName = if (cleanName.isNotEmpty()) cleanName else "lyricstage_track.mp3"

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val relPath = "${Environment.DIRECTORY_MUSIC}/$subFolder/"
            val collection = MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)

            // Deduplicate: skip rewriting if identical file already exists in Music/LyricStage/
            try {
                val sel = "${MediaStore.Audio.Media.RELATIVE_PATH} = ? AND ${MediaStore.Audio.Media.DISPLAY_NAME} = ?"
                contentResolver.query(
                    collection,
                    arrayOf(MediaStore.Audio.Media._ID, MediaStore.Audio.Media.SIZE),
                    sel,
                    arrayOf(relPath, safeName),
                    null
                )?.use { c ->
                    if (c.moveToFirst()) {
                        val existingId = c.getLong(0)
                        val existingSize = c.getLong(1)
                        val existingUri = ContentUris.withAppendedId(collection, existingId)
                        if (existingSize == srcLen) {
                            return mapOf(
                                "displayPath" to "Music/$subFolder/$safeName",
                                "contentUri" to existingUri.toString(),
                                "fileName" to safeName
                            )
                        }
                        // Attempt to replace owned stale file of different size
                        try {
                            contentResolver.delete(existingUri, null, null)
                        } catch (_: Exception) {
                        }
                    }
                }
            } catch (_: Exception) {
            }

            // If upgrading to .mp3, remove stale owned .m4a/.mp4 copy with the same stem
            if (safeName.lowercase().endsWith(".mp3")) {
                val stem = safeName.dropLast(4)
                for (oldExt in listOf(".m4a", ".mp4", ".webm")) {
                    try {
                        val sel = "${MediaStore.Audio.Media.RELATIVE_PATH} = ? AND ${MediaStore.Audio.Media.DISPLAY_NAME} = ?"
                        contentResolver.delete(collection, sel, arrayOf(relPath, "$stem$oldExt"))
                    } catch (_: Exception) {
                    }
                }
            }

            val values = ContentValues().apply {
                put(MediaStore.Audio.Media.DISPLAY_NAME, safeName)
                put(MediaStore.Audio.Media.MIME_TYPE, mimeType)
                put(MediaStore.Audio.Media.RELATIVE_PATH, relPath)
                put(MediaStore.Audio.Media.IS_MUSIC, 1)
                put(MediaStore.Audio.Media.IS_PENDING, 1)
                if (title.isNotEmpty()) put(MediaStore.Audio.Media.TITLE, title)
                if (artist.isNotEmpty()) put(MediaStore.Audio.Media.ARTIST, artist)
            }
            val inserted = contentResolver.insert(collection, values)
                ?: throw IllegalStateException("MediaStore insert returned null")
            contentResolver.openOutputStream(inserted)?.use { out ->
                FileInputStream(src).use { inp -> inp.copyTo(out) }
            } ?: throw IllegalStateException("Cannot write MediaStore output stream")

            values.clear()
            values.put(MediaStore.Audio.Media.IS_PENDING, 0)
            contentResolver.update(inserted, values, null, null)

            return mapOf(
                "displayPath" to "Music/$subFolder/$safeName",
                "contentUri" to inserted.toString(),
                "fileName" to safeName
            )
        } else {
            @Suppress("DEPRECATION")
            val musicDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC)
            val targetDir = File(musicDir, subFolder)
            targetDir.mkdirs()
            val dest = File(targetDir, safeName)
            if (!dest.exists() || dest.length() != srcLen) {
                FileInputStream(src).use { inp ->
                    FileOutputStream(dest).use { out -> inp.copyTo(out) }
                }
            }
            return mapOf(
                "displayPath" to dest.absolutePath,
                "contentUri" to Uri.fromFile(dest).toString(),
                "fileName" to safeName
            )
        }
    }

    private fun shareFileViaSheet(filePath: String, mimeType: String, title: String) {
        val file = File(filePath)
        if (!file.exists() || file.length() == 0L) {
            throw IllegalArgumentException("File not found for sharing")
        }
        val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
        val sendIntent = Intent(Intent.ACTION_SEND).apply {
            type = mimeType
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(sendIntent, title).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        startActivity(chooser)
    }

    private fun saveMediaFileToGallery(
        srcPath: String,
        rawFileName: String,
        mimeType: String,
        kind: String,
        subFolder: String
    ): Map<String, String> {
        val src = File(srcPath)
        if (!src.exists() || src.length() == 0L) {
            throw IllegalArgumentException("Source media file missing")
        }
        val isVideo = kind.equals("video", ignoreCase = true) || mimeType.startsWith("video/")
        val cleanName = rawFileName.replace(Regex("[<>:\"/\\\\|?*\\x00-\\x1F]"), "_").trim()
        val safeName = if (cleanName.isNotEmpty()) cleanName else if (isVideo) "lyricstage_reel.mp4" else "lyricstage_card.png"

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val baseDir = if (isVideo) Environment.DIRECTORY_MOVIES else Environment.DIRECTORY_PICTURES
            val relPath = "$baseDir/$subFolder/"
            val collection = if (isVideo) {
                MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            } else {
                MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            }
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                put(MediaStore.MediaColumns.RELATIVE_PATH, relPath)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val inserted = contentResolver.insert(collection, values)
                ?: throw IllegalStateException("MediaStore insert returned null")
            contentResolver.openOutputStream(inserted)?.use { out ->
                FileInputStream(src).use { inp -> inp.copyTo(out) }
            } ?: throw IllegalStateException("Cannot open gallery output stream")

            values.clear()
            values.put(MediaStore.MediaColumns.IS_PENDING, 0)
            contentResolver.update(inserted, values, null, null)

            return mapOf(
                "displayPath" to "$baseDir/$subFolder/$safeName",
                "contentUri" to inserted.toString(),
                "fileName" to safeName,
            )
        } else {
            @Suppress("DEPRECATION")
            val pubBase = Environment.getExternalStoragePublicDirectory(
                if (isVideo) Environment.DIRECTORY_MOVIES else Environment.DIRECTORY_PICTURES
            )
            val targetDir = File(pubBase, subFolder)
            targetDir.mkdirs()
            val dest = File(targetDir, safeName)
            FileInputStream(src).use { inp ->
                FileOutputStream(dest).use { out -> inp.copyTo(out) }
            }
            return mapOf(
                "displayPath" to dest.absolutePath,
                "contentUri" to Uri.fromFile(dest).toString(),
                "fileName" to safeName,
            )
        }
    }

    private fun ensureYtDlpInitialized() {
        if (ytDlpInitialized) return
        synchronized(ytDlpLock) {
            if (ytDlpInitialized) return
            YoutubeDL.getInstance().init(applicationContext)
            ytDlpInitialized = true
        }
    }

    /**
     * Downloads best native audio stream on-device via bundled yt-dlp (no ffmpeg needed).
     * If yt-dlp falls back to a muxed MP4 container (e.g. format 18), automatically remuxes
     * out the pure audio track into .m4a using Android's native MediaExtractor + MediaMuxer.
     */
    private fun downloadAudioWithYtDlp(
        url: String,
        outputDirPath: String,
        rawPrefix: String,
        autoUpdateOnRetry: Boolean
    ): Map<String, Any> {
        val cleanUrl = url.trim()
        if (cleanUrl.isEmpty()) {
            throw IllegalArgumentException("Missing URL for yt-dlp download")
        }
        ensureYtDlpInitialized()

        val outDir = if (outputDirPath.isNotEmpty()) File(outputDirPath) else File(cacheDir, "ytdlp")
        outDir.mkdirs()
        val prefix = rawPrefix.replace(Regex("[^a-zA-Z0-9_-]"), "_").ifEmpty { "ytdlp_audio" }

        fun cleanPrefixFiles() {
            outDir.listFiles()?.forEach { f ->
                if (f.isFile && f.name.startsWith("$prefix.")) {
                    try { f.delete() } catch (_: Exception) {}
                }
            }
        }

        fun runOnce(): File {
            cleanPrefixFiles()
            val req = YoutubeDLRequest(cleanUrl).apply {
                addOption("-f", "bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio[ext=webm]/bestaudio[acodec!=none]/18/best")
                addOption("--no-playlist")
                addOption("--no-part")
                addOption("--no-mtime")
                addOption("--socket-timeout", "20")
                addOption("--retries", "3")
                addOption("--fragment-retries", "3")
                addOption("-o", "${outDir.absolutePath}/$prefix.%(ext)s")
            }
            YoutubeDL.getInstance().execute(req, "ls_dl_${System.currentTimeMillis()}", null)
            val found = outDir.listFiles()
                ?.filter { f ->
                    f.isFile &&
                        f.name.startsWith("$prefix.") &&
                        !f.name.endsWith(".part") &&
                        !f.name.endsWith(".ytdl") &&
                        f.length() >= 4096L
                }
                ?.maxByOrNull { it.length() }
            if (found == null) {
                throw IllegalStateException("yt-dlp completed without producing an audio file")
            }
            return found
        }

        var downloaded: File = try {
            runOnce()
        } catch (firstErr: Exception) {
            if (autoUpdateOnRetry && !ytDlpAutoUpdatedSession) {
                ytDlpAutoUpdatedSession = true
                try {
                    YoutubeDL.getInstance().updateYoutubeDL(applicationContext, YoutubeDL.UpdateChannel.NIGHTLY)
                } catch (_: Exception) {
                    try {
                        YoutubeDL.getInstance().updateYoutubeDL(applicationContext, YoutubeDL.UpdateChannel.STABLE)
                    } catch (_: Exception) {}
                }
                runOnce()
            } else {
                throw firstErr
            }
        }

        val dotIdx = downloaded.name.lastIndexOf('.')
        var ext = if (dotIdx >= 0) downloaded.name.substring(dotIdx).lowercase() else ".m4a"
        // If yt-dlp fell back to muxed MP4 (format 18), extract pure AAC audio into .m4a
        if (ext == ".mp4") {
            val remuxed = File(outDir, "${prefix}_audio.m4a")
            try {
                val len = remuxAudioTrackFromMp4(downloaded.absolutePath, remuxed.absolutePath)
                if (len >= 4096L && remuxed.exists()) {
                    try { downloaded.delete() } catch (_: Exception) {}
                    downloaded = remuxed
                    ext = ".m4a"
                }
            } catch (_: Exception) {
                // Keep playable .mp4 if remux is unsupported on this stream
            }
        }

        return mapOf(
            "path" to downloaded.absolutePath,
            "ext" to ext,
            "sizeBytes" to downloaded.length()
        )
    }

    private fun postTaskNotification(title: String, body: String, isError: Boolean) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channelId = "lyricstage_tasks"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val existing = nm.getNotificationChannel(channelId)
            if (existing == null) {
                val ch = NotificationChannel(
                    channelId,
                    "LyricStage Tasks",
                    NotificationManager.IMPORTANCE_DEFAULT
                ).apply {
                    description = "Completion and status notifications for lyric rescans and exports"
                }
                nm.createNotificationChannel(ch)
            }
        }
        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val piFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val pi = PendingIntent.getActivity(this, 47861, launchIntent, piFlags)
        val notif = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(if (isError) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        nm.notify(47861, notif)
    }
}
