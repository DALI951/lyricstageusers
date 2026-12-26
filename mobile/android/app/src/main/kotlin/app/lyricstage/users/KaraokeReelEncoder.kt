package app.lyricstage.users

import android.graphics.*
import android.media.*
import android.os.Build
import android.text.Layout
import android.text.StaticLayout
import android.text.TextPaint
import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.min

/**
 * Hardware-accelerated standalone Android Karaoke Video Reel Renderer.
 *
 * Uses Android's native MediaCodec H.264 hardware encoder (`createInputSurface` +
 * `lockHardwareCanvas`) + MediaExtractor/MediaMuxer (with automatic MP3/WAV -> AAC
 * transcode when needed) so users can export crisp 9:16, 1:1, or 16:9 karaoke MP4 reels
 * completely offline with real trimmed audio and progressive word highlight!
 */
object KaraokeReelEncoder {
    private val busy = AtomicBoolean(false)
    private val cancelled = AtomicBoolean(false)

    data class CueSpec(
        val text: String,
        val secondaryText: String,
        val startMs: Long,
        val endMs: Long,
    )

    data class RenderRequest(
        val outputPath: String,
        val audioPath: String,
        val coverPath: String?,
        val title: String,
        val artist: String,
        val aspect: String,       // "9:16" | "1:1" | "16:9"
        val theme: String,        // "midnight" | "neon" | "vinyl"
        val bgDeepColor: Int,
        val accentColor: Int,
        val litColor: Int,
        val startMs: Long,
        val endMs: Long,
        val cues: List<CueSpec>,
    )

    fun cancelActiveRender() {
        cancelled.set(true)
    }

    fun isRendering(): Boolean = busy.get()

    fun render(
        req: RenderRequest,
        onProgress: (Int, String) -> Unit
    ): Map<String, Any> {
        if (!busy.compareAndSet(false, true)) {
            throw IllegalStateException("Another video clip is already rendering.")
        }
        cancelled.set(false)

        val outFile = File(req.outputPath)
        outFile.parentFile?.mkdirs()
        val partFile = File("${req.outputPath}.part")
        val tmpVideo = File(outFile.parentFile, "ls_clip_vid_${System.currentTimeMillis()}.mp4")
        val tmpAudio = File(outFile.parentFile, "ls_clip_aud_${System.currentTimeMillis()}.m4a")

        fun cleanupTemps(includePart: Boolean) {
            try { if (tmpVideo.exists()) tmpVideo.delete() } catch (_: Exception) {}
            try { if (tmpAudio.exists()) tmpAudio.delete() } catch (_: Exception) {}
            if (includePart) {
                try { if (partFile.exists()) partFile.delete() } catch (_: Exception) {}
            }
        }

        try {
            val clipDurMs = max(1200L, min(65_000L, req.endMs - req.startMs))
            val fps = 30
            val (width, height) = when (req.aspect) {
                "1:1" -> 960 to 960
                "16:9" -> 1280 to 720
                else -> 720 to 1280
            }

            onProgress(3, "Preparing trimmed audio…")
            var hasAudioTrack = false
            val srcAudioFile = File(req.audioPath)
            if (srcAudioFile.exists() && srcAudioFile.length() > 1024L) {
                hasAudioTrack = prepareTrimmedAacAudio(
                    srcPath = srcAudioFile.absolutePath,
                    destM4aPath = tmpAudio.absolutePath,
                    startUs = max(0L, req.startMs) * 1000L,
                    durationUs = clipDurMs * 1000L
                )
            }
            checkCancelled()

            onProgress(18, "Rendering animated karaoke frames…")
            encodeVideoSurface(
                req = req,
                destVideoPath = tmpVideo.absolutePath,
                width = width,
                height = height,
                fps = fps,
                clipDurMs = clipDurMs,
                onProgress = { pct ->
                    val scaled = 18 + (pct * 74) / 100
                    onProgress(scaled.coerceIn(18, 92), "Encoding video ($pct%)…")
                }
            )
            checkCancelled()

            onProgress(93, "Muxing audio & video…")
            if (partFile.exists()) partFile.delete()
            muxVideoAndAudio(
                videoPath = tmpVideo.absolutePath,
                audioPath = if (hasAudioTrack && tmpAudio.exists() && tmpAudio.length() > 512L) {
                    tmpAudio.absolutePath
                } else {
                    null
                },
                destPath = partFile.absolutePath
            )
            checkCancelled()

            if (!partFile.exists() || partFile.length() < 4096L) {
                throw IllegalStateException("Rendered video file was unexpectedly empty.")
            }
            if (outFile.exists()) outFile.delete()
            if (!partFile.renameTo(outFile)) {
                partFile.copyTo(outFile, overwrite = true)
                partFile.delete()
            }
            cleanupTemps(includePart = false)
            onProgress(100, "Video reel ready!")
            return mapOf(
                "path" to outFile.absolutePath,
                "sizeBytes" to outFile.length(),
                "durationMs" to clipDurMs,
                "width" to width,
                "height" to height,
                "hasAudio" to hasAudioTrack,
            )
        } catch (e: Exception) {
            cleanupTemps(includePart = true)
            throw e
        } finally {
            busy.set(false)
            cancelled.set(false)
        }
    }

    private fun checkCancelled() {
        if (cancelled.get()) {
            throw InterruptedException("Render cancelled by user.")
        }
    }

    /**
     * Produces a clean AAC-LC `.m4a` trimmed to `[startUs, startUs + durationUs]` shifted to PTS 0.
     * - If source is already AAC (`audio/mp4a-latm`), performs fast zero-loss packet copy.
     * - If source is MP3/WAV/OGG/FLAC, decodes via MediaCodec and encodes to AAC-LC 128kbps.
     */
    private fun prepareTrimmedAacAudio(
        srcPath: String,
        destM4aPath: String,
        startUs: Long,
        durationUs: Long
    ): Boolean {
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(srcPath)
            var audioTrack = -1
            var srcFormat: MediaFormat? = null
            for (i in 0 until extractor.trackCount) {
                val fmt = extractor.getTrackFormat(i)
                val mime = fmt.getString(MediaFormat.KEY_MIME) ?: ""
                if (mime.startsWith("audio/")) {
                    audioTrack = i
                    srcFormat = fmt
                    break
                }
            }
            if (audioTrack < 0 || srcFormat == null) return false
            val mime = srcFormat.getString(MediaFormat.KEY_MIME) ?: return false
            extractor.selectTrack(audioTrack)
            extractor.seekTo(startUs, MediaExtractor.SEEK_TO_CLOSEST_SYNC)

            if (mime == MediaFormat.MIMETYPE_AUDIO_AAC) {
                return copyAacAudioSegment(extractor, srcFormat, destM4aPath, startUs, durationUs)
            }
            return transcodeAudioToAac(extractor, srcFormat, mime, destM4aPath, startUs, durationUs)
        } catch (e: InterruptedException) {
            throw e
        } catch (_: Exception) {
            return false
        } finally {
            try { extractor.release() } catch (_: Exception) {}
        }
    }

    private fun copyAacAudioSegment(
        extractor: MediaExtractor,
        srcFormat: MediaFormat,
        destM4aPath: String,
        startUs: Long,
        durationUs: Long
    ): Boolean {
        val dest = File(destM4aPath)
        if (dest.exists()) dest.delete()
        var muxer: MediaMuxer? = null
        var started = false
        var written = 0
        try {
            muxer = MediaMuxer(destM4aPath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            val dstTrack = muxer.addTrack(srcFormat)
            muxer.start()
            started = true

            val buf = ByteBuffer.allocate(256 * 1024)
            val info = MediaCodec.BufferInfo()
            val endUs = startUs + durationUs
            var firstPts = -1L
            var lastPts = -1L

            while (true) {
                checkCancelled()
                val size = extractor.readSampleData(buf, 0)
                if (size < 0) break
                val pts = extractor.sampleTime
                if (pts < 0) {
                    extractor.advance()
                    continue
                }
                if (pts > endUs) break
                if (pts >= startUs - 50_000L) {
                    if (firstPts < 0) firstPts = pts
                    val relPts = max(lastPts + 1L, pts - firstPts)
                    lastPts = relPts
                    info.offset = 0
                    info.size = size
                    info.presentationTimeUs = relPts
                    var flags = 0
                    if ((extractor.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC) != 0) {
                        flags = flags or MediaCodec.BUFFER_FLAG_KEY_FRAME
                    }
                    info.flags = flags
                    muxer.writeSampleData(dstTrack, buf, info)
                    written++
                }
                extractor.advance()
            }
            return written > 0
        } finally {
            try { if (started) muxer?.stop() } catch (_: Exception) {}
            try { muxer?.release() } catch (_: Exception) {}
        }
    }

    private fun transcodeAudioToAac(
        extractor: MediaExtractor,
        srcFormat: MediaFormat,
        srcMime: String,
        destM4aPath: String,
        startUs: Long,
        durationUs: Long
    ): Boolean {
        val sampleRate = if (srcFormat.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
            srcFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        } else 44100
        val channels = if (srcFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
            srcFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT).coerceIn(1, 2)
        } else 2

        val decoder = MediaCodec.createDecoderByType(srcMime)
        val encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
        var muxer: MediaMuxer? = null
        var muxerStarted = false
        var audioMuxTrack = -1
        var writtenFrames = 0

        try {
            decoder.configure(srcFormat, null, null, 0)
            decoder.start()

            val encFormat = MediaFormat.createAudioFormat(
                MediaFormat.MIMETYPE_AUDIO_AAC,
                sampleRate,
                channels
            ).apply {
                setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
                setInteger(MediaFormat.KEY_BIT_RATE, 128_000)
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 65_536)
            }
            encoder.configure(encFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            encoder.start()

            muxer = MediaMuxer(destM4aPath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)

            val decInfo = MediaCodec.BufferInfo()
            val encInfo = MediaCodec.BufferInfo()
            val endUs = startUs + durationUs
            var inputDone = false
            var decoderDone = false
            var encoderDone = false
            var totalSamplesEncoded = 0L
            var lastMuxPts = -1L

            fun drainEncoder() {
                while (true) {
                    val outIdx = encoder.dequeueOutputBuffer(encInfo, 0)
                    when {
                        outIdx == MediaCodec.INFO_TRY_AGAIN_LATER -> return
                        outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                            if (!muxerStarted) {
                                audioMuxTrack = muxer!!.addTrack(encoder.outputFormat)
                                muxer.start()
                                muxerStarted = true
                            }
                        }
                        outIdx >= 0 -> {
                            val outBuf = encoder.getOutputBuffer(outIdx)
                            if (outBuf != null && encInfo.size > 0 &&
                                (encInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0 &&
                                muxerStarted
                            ) {
                                outBuf.position(encInfo.offset)
                                outBuf.limit(encInfo.offset + encInfo.size)
                                val pts = max(lastMuxPts + 1L, encInfo.presentationTimeUs)
                                lastMuxPts = pts
                                encInfo.presentationTimeUs = pts
                                muxer!!.writeSampleData(audioMuxTrack, outBuf, encInfo)
                                writtenFrames++
                            }
                            val eos = (encInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
                            encoder.releaseOutputBuffer(outIdx, false)
                            if (eos) {
                                encoderDone = true
                                return
                            }
                        }
                    }
                }
            }

            fun feedPcmToEncoder(pcmBytes: ByteArray, length: Int, eos: Boolean) {
                var offset = 0
                while (offset < length || (eos && offset == length)) {
                    checkCancelled()
                    val encInIdx = encoder.dequeueInputBuffer(10_000)
                    if (encInIdx >= 0) {
                        val encInBuf = encoder.getInputBuffer(encInIdx)!!
                        encInBuf.clear()
                        val chunk = min(encInBuf.capacity(), length - offset)
                        if (chunk > 0) {
                            encInBuf.put(pcmBytes, offset, chunk)
                        }
                        val ptsUs = (totalSamplesEncoded * 1_000_000L) / sampleRate
                        totalSamplesEncoded += chunk / (2 * channels)
                        offset += chunk
                        val isLast = eos && offset >= length
                        val flags = if (isLast) MediaCodec.BUFFER_FLAG_END_OF_STREAM else 0
                        encoder.queueInputBuffer(encInIdx, 0, chunk, ptsUs, flags)
                        drainEncoder()
                        if (isLast) break
                    } else {
                        drainEncoder()
                    }
                }
            }

            while (!encoderDone) {
                checkCancelled()
                if (!inputDone) {
                    val inIdx = decoder.dequeueInputBuffer(5_000)
                    if (inIdx >= 0) {
                        val inBuf = decoder.getInputBuffer(inIdx)!!
                        val sampleSize = extractor.readSampleData(inBuf, 0)
                        val pts = extractor.sampleTime
                        if (sampleSize < 0 || pts > endUs + 50_000L) {
                            decoder.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                            inputDone = true
                        } else {
                            decoder.queueInputBuffer(inIdx, 0, sampleSize, pts, 0)
                            extractor.advance()
                        }
                    }
                }

                if (!decoderDone) {
                    val outIdx = decoder.dequeueOutputBuffer(decInfo, 5_000)
                    if (outIdx >= 0) {
                        val outBuf = decoder.getOutputBuffer(outIdx)
                        val decEos = (decInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
                        if (outBuf != null && decInfo.size > 0 && decInfo.presentationTimeUs >= startUs) {
                            val bytes = ByteArray(decInfo.size)
                            outBuf.position(decInfo.offset)
                            outBuf.get(bytes)
                            feedPcmToEncoder(bytes, bytes.size, decEos)
                        } else if (decEos) {
                            feedPcmToEncoder(ByteArray(0), 0, true)
                        }
                        decoder.releaseOutputBuffer(outIdx, false)
                        if (decEos) decoderDone = true
                    }
                }
                drainEncoder()
            }
            return writtenFrames > 0
        } finally {
            try { decoder.stop() } catch (_: Exception) {}
            try { decoder.release() } catch (_: Exception) {}
            try { encoder.stop() } catch (_: Exception) {}
            try { encoder.release() } catch (_: Exception) {}
            try { if (muxerStarted) muxer?.stop() } catch (_: Exception) {}
            try { muxer?.release() } catch (_: Exception) {}
        }
    }

    private fun encodeVideoSurface(
        req: RenderRequest,
        destVideoPath: String,
        width: Int,
        height: Int,
        fps: Int,
        clipDurMs: Long,
        onProgress: (Int) -> Unit
    ) {
        val totalFrames = max(1, ((clipDurMs * fps) / 1000L).toInt())
        val frameDurUs = 1_000_000L / fps

        // Prepare cover bitmap once (background dimmed copy + crisp thumbnail)
        val rawCover: Bitmap? = req.coverPath?.let { p ->
            val f = File(p)
            if (f.exists() && f.length() > 512L) {
                try { BitmapFactory.decodeFile(f.absolutePath) } catch (_: Exception) { null }
            } else null
        }

        val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, 4_200_000)
            setInteger(MediaFormat.KEY_FRAME_RATE, fps)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
            }
        }

        val encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        var inputSurface: android.view.Surface? = null
        var muxer: MediaMuxer? = null
        var muxerStarted = false
        var videoTrack = -1
        var outFrameIdx = 0L

        try {
            encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            inputSurface = encoder.createInputSurface()
            encoder.start()
            muxer = MediaMuxer(destVideoPath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)

            val info = MediaCodec.BufferInfo()

            fun drain(endOfStream: Boolean) {
                if (endOfStream) encoder.signalEndOfInputStream()
                while (true) {
                    val outIdx = encoder.dequeueOutputBuffer(info, if (endOfStream) 10_000 else 0)
                    when {
                        outIdx == MediaCodec.INFO_TRY_AGAIN_LATER -> {
                            if (!endOfStream) return
                        }
                        outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                            if (!muxerStarted) {
                                videoTrack = muxer!!.addTrack(encoder.outputFormat)
                                muxer.start()
                                muxerStarted = true
                            }
                        }
                        outIdx >= 0 -> {
                            val buf = encoder.getOutputBuffer(outIdx)
                            if (buf != null && info.size > 0 &&
                                (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0 &&
                                muxerStarted
                            ) {
                                buf.position(info.offset)
                                buf.limit(info.offset + info.size)
                                // Enforce exact 30fps presentation timestamps independent of render speed!
                                info.presentationTimeUs = outFrameIdx * frameDurUs
                                outFrameIdx++
                                muxer!!.writeSampleData(videoTrack, buf, info)
                            }
                            val eos = (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
                            encoder.releaseOutputBuffer(outIdx, false)
                            if (eos) return
                        }
                    }
                }
            }

            // Pre-build reusable Paint objects for fast 30fps canvas rendering
            val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
            val coverBgPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply {
                alpha = if (req.theme == "vinyl") 42 else 74
            }
            val dimPaint = Paint().apply {
                color = Color.argb(if (req.theme == "neon") 145 else 185, 8, 5, 14)
            }
            val titlePaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.WHITE
                textSize = width * 0.044f
                typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
                textAlign = Paint.Align.CENTER
            }
            val artistPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.argb(185, 255, 224, 240)
                textSize = width * 0.030f
                typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.NORMAL)
                textAlign = Paint.Align.CENTER
            }
            val badgePaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.argb(140, 255, 255, 255)
                textSize = width * 0.025f
                typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
                textAlign = Paint.Align.CENTER
            }
            val unlitLyricPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.argb(115, 255, 240, 248)
                textSize = if (width >= height) width * 0.044f else width * 0.068f
                typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            }
            val litLyricPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
                color = req.litColor
                textSize = unlitLyricPaint.textSize
                typeface = unlitLyricPaint.typeface
                setShadowLayer(16f, 0f, 0f, req.accentColor)
            }
            val secPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.argb(195, 255, 228, 244)
                textSize = unlitLyricPaint.textSize * 0.56f
                typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.NORMAL)
            }
            val nextPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.argb(95, 255, 255, 255)
                textSize = unlitLyricPaint.textSize * 0.58f
                typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.NORMAL)
            }

            var lastPct = -1
            for (frame in 0 until totalFrames) {
                checkCancelled()
                val relMs = (frame * 1000L) / fps
                val songMs = req.startMs + relMs

                val canvas = try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        inputSurface!!.lockHardwareCanvas()
                    } else {
                        inputSurface!!.lockCanvas(null)
                    }
                } catch (_: Exception) {
                    inputSurface!!.lockCanvas(null)
                }

                try {
                    drawKaraokeFrame(
                        canvas = canvas,
                        req = req,
                        rawCover = rawCover,
                        width = width,
                        height = height,
                        songMs = songMs,
                        progress01 = frame.toFloat() / max(1, totalFrames - 1).toFloat(),
                        bgPaint = bgPaint,
                        coverBgPaint = coverBgPaint,
                        dimPaint = dimPaint,
                        titlePaint = titlePaint,
                        artistPaint = artistPaint,
                        badgePaint = badgePaint,
                        unlitLyricPaint = unlitLyricPaint,
                        litLyricPaint = litLyricPaint,
                        secPaint = secPaint,
                        nextPaint = nextPaint,
                    )
                } finally {
                    inputSurface!!.unlockCanvasAndPost(canvas)
                }

                drain(false)
                val pct = ((frame + 1) * 100) / totalFrames
                if (pct != lastPct && (pct % 4 == 0 || pct == 100)) {
                    lastPct = pct
                    onProgress(pct)
                }
            }
            drain(true)
        } finally {
            rawCover?.recycle()
            try { inputSurface?.release() } catch (_: Exception) {}
            try { encoder.stop() } catch (_: Exception) {}
            try { encoder.release() } catch (_: Exception) {}
            try { if (muxerStarted) muxer?.stop() } catch (_: Exception) {}
            try { muxer?.release() } catch (_: Exception) {}
        }
    }

    private fun drawKaraokeFrame(
        canvas: Canvas,
        req: RenderRequest,
        rawCover: Bitmap?,
        width: Int,
        height: Int,
        songMs: Long,
        progress01: Float,
        bgPaint: Paint,
        coverBgPaint: Paint,
        dimPaint: Paint,
        titlePaint: TextPaint,
        artistPaint: TextPaint,
        badgePaint: TextPaint,
        unlitLyricPaint: TextPaint,
        litLyricPaint: TextPaint,
        secPaint: TextPaint,
        nextPaint: TextPaint,
    ) {
        // 1) Rich mood theme gradient backdrop
        val topColor = when (req.theme) {
            "neon" -> blendColors(req.bgDeepColor, req.accentColor, 0.34f)
            "vinyl" -> Color.rgb(12, 10, 16)
            else -> blendColors(req.bgDeepColor, req.accentColor, 0.16f)
        }
        val botColor = when (req.theme) {
            "neon" -> Color.rgb(8, 4, 18)
            "vinyl" -> Color.rgb(5, 4, 8)
            else -> req.bgDeepColor
        }
        bgPaint.shader = LinearGradient(
            0f, 0f, width.toFloat(), height.toFloat(),
            topColor, botColor, Shader.TileMode.CLAMP
        )
        canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), bgPaint)
        bgPaint.shader = null

        // 2) Full-bleed dimmed cover backdrop
        if (rawCover != null) {
            val scale = max(width.toFloat() / rawCover.width, height.toFloat() / rawCover.height)
            val dw = rawCover.width * scale
            val dh = rawCover.height * scale
            val dst = RectF((width - dw) / 2f, (height - dh) / 2f, (width + dw) / 2f, (height + dh) / 2f)
            canvas.drawBitmap(rawCover, null, dst, coverBgPaint)
            canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), dimPaint)
        }

        // Animated mood glow orb
        val orbPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        val orbCx = width * (0.5f + 0.14f * kotlin.math.sin(progress01 * Math.PI * 2.0).toFloat())
        val orbCy = height * 0.44f
        val orbR = min(width, height) * 0.62f
        orbPaint.shader = RadialGradient(
            orbCx, orbCy, orbR,
            Color.argb(if (req.theme == "neon") 95 else 55, Color.red(req.accentColor), Color.green(req.accentColor), Color.blue(req.accentColor)),
            Color.TRANSPARENT,
            Shader.TileMode.CLAMP
        )
        canvas.drawCircle(orbCx, orbCy, orbR, orbPaint)

        // 3) Cover Art Thumbnail + Song Header
        val isPortrait = height > width
        val coverSize = (min(width, height) * (if (isPortrait) 0.28f else 0.24f))
        val headerTop = if (isPortrait) height * 0.11f else height * 0.08f
        val cx = width / 2f

        if (rawCover != null) {
            val left = cx - coverSize / 2f
            val rect = RectF(left, headerTop, left + coverSize, headerTop + coverSize)
            val path = Path()
            if (req.theme == "vinyl") {
                path.addOval(rect, Path.Direction.CW)
            } else {
                path.addRoundRect(rect, 26f, 26f, Path.Direction.CW)
            }
            canvas.save()
            canvas.clipPath(path)
            canvas.drawBitmap(rawCover, null, rect, null)
            canvas.restore()

            val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                style = Paint.Style.STROKE
                strokeWidth = 3f
                color = Color.argb(120, Color.red(req.accentColor), Color.green(req.accentColor), Color.blue(req.accentColor))
            }
            canvas.drawPath(path, borderPaint)
        }

        val textHeaderY = headerTop + (if (rawCover != null) coverSize + 44f else 24f)
        canvas.drawText(ellipsize(req.title, 34), cx, textHeaderY, titlePaint)
        if (req.artist.isNotEmpty()) {
            canvas.drawText(ellipsize(req.artist, 38), cx, textHeaderY + titlePaint.textSize * 0.92f, artistPaint)
        }

        // 4) Find active cue & progressive highlight fraction
        var activeIdx = -1
        for (i in req.cues.indices) {
            val c = req.cues[i]
            if (songMs >= c.startMs && songMs <= c.endMs) {
                activeIdx = i
                break
            }
        }
        if (activeIdx < 0 && req.cues.isNotEmpty()) {
            // Stay gently on nearest active/upcoming cue
            activeIdx = req.cues.indexOfFirst { songMs < it.startMs }
            if (activeIdx < 0) activeIdx = req.cues.lastIndex
        }

        val maxTextWidth = (width * 0.84f).toInt()
        val centerY = if (isPortrait) height * 0.56f else height * 0.62f

        if (activeIdx >= 0 && activeIdx < req.cues.size) {
            val cur = req.cues[activeIdx]
            val dur = max(250L, cur.endMs - cur.startMs)
            val sweep01 = ((songMs - cur.startMs).toFloat() / dur.toFloat()).coerceIn(0f, 1f)

            val unlitLayout = buildStaticLayout(cur.text, unlitLyricPaint, maxTextWidth)
            val litLayout = buildStaticLayout(cur.text, litLyricPaint, maxTextWidth)
            val blockHeight = unlitLayout.height.toFloat()
            val startY = centerY - blockHeight / 2f
            val startX = (width - maxTextWidth) / 2f

            // Draw unlit base text
            canvas.save()
            canvas.translate(startX, startY)
            unlitLayout.draw(canvas)

            // Draw progressive line-by-line karaoke wipe across StaticLayout lines!
            val lineCount = litLayout.lineCount
            val lineWeights = FloatArray(lineCount) { li ->
                max(1f, litLayout.getLineWidth(li))
            }
            val totalWidth = lineWeights.sum().coerceAtLeast(1f)
            var remainPx = sweep01 * totalWidth
            for (li in 0 until lineCount) {
                if (remainPx <= 0f) break
                val lw = lineWeights[li]
                val lineFrac = (remainPx / lw).coerceIn(0f, 1f)
                remainPx -= lw
                val lineLeft = litLayout.getLineLeft(li)
                val lineRight = lineLeft + lw * lineFrac
                val lineTop = litLayout.getLineTop(li).toFloat() - 8f
                val lineBot = litLayout.getLineBottom(li).toFloat() + 8f
                canvas.save()
                canvas.clipRect(lineLeft - 6f, lineTop, lineRight + 4f, lineBot)
                litLayout.draw(canvas)
                canvas.restore()
            }
            canvas.restore()

            var belowY = startY + blockHeight + 22f
            if (cur.secondaryText.isNotBlank()) {
                val secLayout = buildStaticLayout(cur.secondaryText, secPaint, maxTextWidth)
                canvas.save()
                canvas.translate(startX, belowY)
                secLayout.draw(canvas)
                canvas.restore()
                belowY += secLayout.height + 24f
            }

            if (activeIdx + 1 < req.cues.size) {
                val nxt = req.cues[activeIdx + 1]
                val nxtLayout = buildStaticLayout(nxt.text, nextPaint, maxTextWidth)
                canvas.save()
                canvas.translate(startX, belowY + 10f)
                nxtLayout.draw(canvas)
                canvas.restore()
            }
        }

        // 5) Bottom progress bar + LyricStage watermark
        val barW = width * 0.48f
        val barX = (width - barW) / 2f
        val barY = height - (if (isPortrait) 96f else 62f)
        val railPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(48, 255, 255, 255) }
        val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = req.accentColor }
        canvas.drawRoundRect(RectF(barX, barY, barX + barW, barY + 6f), 4f, 4f, railPaint)
        canvas.drawRoundRect(RectF(barX, barY, barX + barW * progress01.coerceIn(0f, 1f), barY + 6f), 4f, 4f, fillPaint)
        canvas.drawText("LYRICSTAGE", cx, barY + 34f, badgePaint)
    }

    private fun buildStaticLayout(text: String, paint: TextPaint, width: Int): StaticLayout {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            StaticLayout.Builder.obtain(text, 0, text.length, paint, width)
                .setAlignment(Layout.Alignment.ALIGN_CENTER)
                .setLineSpacing(6f, 1.12f)
                .setIncludePad(false)
                .build()
        } else {
            @Suppress("DEPRECATION")
            StaticLayout(text, paint, width, Layout.Alignment.ALIGN_CENTER, 1.12f, 6f, false)
        }
    }

    private fun blendColors(c1: Int, c2: Int, ratio: Float): Int {
        val inv = 1f - ratio
        val r = (Color.red(c1) * inv + Color.red(c2) * ratio).toInt().coerceIn(0, 255)
        val g = (Color.green(c1) * inv + Color.green(c2) * ratio).toInt().coerceIn(0, 255)
        val b = (Color.blue(c1) * inv + Color.blue(c2) * ratio).toInt().coerceIn(0, 255)
        return Color.rgb(r, g, b)
    }

    private fun ellipsize(text: String, maxChars: Int): String {
        val clean = text.trim()
        return if (clean.length <= maxChars) clean else clean.substring(0, maxChars - 1) + "…"
    }

    private fun muxVideoAndAudio(videoPath: String, audioPath: String?, destPath: String) {
        val vidExt = MediaExtractor()
        val audExt = if (audioPath != null) MediaExtractor() else null
        var muxer: MediaMuxer? = null
        var started = false
        try {
            vidExt.setDataSource(videoPath)
            var vidSrcIdx = -1
            var vidFmt: MediaFormat? = null
            for (i in 0 until vidExt.trackCount) {
                val f = vidExt.getTrackFormat(i)
                if ((f.getString(MediaFormat.KEY_MIME) ?: "").startsWith("video/")) {
                    vidSrcIdx = i
                    vidFmt = f
                    break
                }
            }
            if (vidSrcIdx < 0 || vidFmt == null) {
                throw IllegalStateException("Encoded video track missing.")
            }
            vidExt.selectTrack(vidSrcIdx)

            var audSrcIdx = -1
            var audFmt: MediaFormat? = null
            if (audExt != null && audioPath != null) {
                audExt.setDataSource(audioPath)
                for (i in 0 until audExt.trackCount) {
                    val f = audExt.getTrackFormat(i)
                    if ((f.getString(MediaFormat.KEY_MIME) ?: "").startsWith("audio/")) {
                        audSrcIdx = i
                        audFmt = f
                        break
                    }
                }
                if (audSrcIdx >= 0) audExt.selectTrack(audSrcIdx)
            }

            muxer = MediaMuxer(destPath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            val dstVid = muxer.addTrack(vidFmt)
            val dstAud = if (audFmt != null) muxer.addTrack(audFmt) else -1
            muxer.start()
            started = true

            val buf = ByteBuffer.allocate(512 * 1024)
            val info = MediaCodec.BufferInfo()

            var lastVidPts = -1L
            while (true) {
                checkCancelled()
                val sz = vidExt.readSampleData(buf, 0)
                if (sz < 0) break
                info.offset = 0
                info.size = sz
                val pts = max(lastVidPts + 1L, vidExt.sampleTime)
                lastVidPts = pts
                info.presentationTimeUs = pts
                var flags = 0
                if ((vidExt.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC) != 0) {
                    flags = flags or MediaCodec.BUFFER_FLAG_KEY_FRAME
                }
                info.flags = flags
                muxer.writeSampleData(dstVid, buf, info)
                vidExt.advance()
            }

            if (audExt != null && dstAud >= 0) {
                var lastAudPts = -1L
                while (true) {
                    checkCancelled()
                    val sz = audExt.readSampleData(buf, 0)
                    if (sz < 0) break
                    info.offset = 0
                    info.size = sz
                    val pts = max(lastAudPts + 1L, audExt.sampleTime)
                    lastAudPts = pts
                    info.presentationTimeUs = pts
                    var flags = 0
                    if ((audExt.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC) != 0) {
                        flags = flags or MediaCodec.BUFFER_FLAG_KEY_FRAME
                    }
                    info.flags = flags
                    muxer.writeSampleData(dstAud, buf, info)
                    audExt.advance()
                }
            }
        } finally {
            try { if (started) muxer?.stop() } catch (_: Exception) {}
            try { muxer?.release() } catch (_: Exception) {}
            try { vidExt.release() } catch (_: Exception) {}
            try { audExt?.release() } catch (_: Exception) {}
        }
    }
}
