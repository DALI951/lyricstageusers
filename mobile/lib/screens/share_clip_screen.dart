import 'dart:io';
import 'dart:math';
import 'dart:ui' as ui;
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';
import '../models/song.dart';
import '../services/library_repo.dart';
import '../services/phone_media_bridge.dart';
import '../services/sync_manager.dart';
import '../widgets/song_cover.dart';

/// Direct Phone Lyric Clip & Share Studio:
/// - Instant HD Lyric Quote Cards (PNG -> Pictures/LyricStage & native Share Sheet)
/// - Animated 9:16 / 1:1 / 16:9 Karaoke Video Reels (MP4 with real trimmed audio +
///   progressive word sweep) via Standalone Hardware On-Device Renderer OR Paired PC Turbo Render!
class ShareClipScreen extends StatefulWidget {
  final SongRecord song;
  final LibraryRepository repo;
  final SyncManager sync;
  final String primaryTrack;
  final String secondaryTrack;
  final int initialStartIndex;

  const ShareClipScreen({
    super.key,
    required this.song,
    required this.repo,
    required this.sync,
    this.primaryTrack = 'original',
    this.secondaryTrack = 'none',
    this.initialStartIndex = 0,
  });

  @override
  State<ShareClipScreen> createState() => _ShareClipScreenState();
}

class _ShareClipScreenState extends State<ShareClipScreen> {
  final GlobalKey _cardKey = GlobalKey();
  late int _startIdx;
  late int _endIdx;
  String _aspect = '9:16'; // '9:16' | '1:1' | '16:9'
  String _theme = 'midnight'; // 'midnight' | 'neon' | 'vinyl'
  bool _includeSecondary = false;

  bool _busyImage = false;
  bool _busyVideo = false;
  int _videoProgress = 0;
  String _videoStatus = '';
  String? _renderedVideoPath;
  http.Client? _activePcClient;
  bool _cancelRequested = false;

  List<LyricCue> get _cues => widget.song.cues;

  bool get _hasSecondaryTrack =>
      widget.secondaryTrack != 'none' &&
      widget.secondaryTrack != widget.primaryTrack &&
      LibraryRepository.isTrackCached(
        widget.song.cues,
        widget.song.tracks[widget.secondaryTrack],
      );

  @override
  void initState() {
    super.initState();
    final n = _cues.length;
    _startIdx = n == 0 ? 0 : widget.initialStartIndex.clamp(0, n - 1);
    _endIdx = n == 0 ? 0 : min(n - 1, _startIdx + 2);
    _includeSecondary = _hasSecondaryTrack;
    PhoneMediaBridge.addClipRenderProgressListener(_onNativeRenderProgress);
  }

  @override
  void dispose() {
    PhoneMediaBridge.removeClipRenderProgressListener(_onNativeRenderProgress);
    _activePcClient?.close();
    super.dispose();
  }

  void _onNativeRenderProgress(int pct, String msg) {
    if (!mounted || !_busyVideo) return;
    setState(() {
      _videoProgress = pct.clamp(0, 100);
      _videoStatus = msg;
    });
  }

  List<LyricCue> get _selectedCues {
    if (_cues.isEmpty) return const [];
    final s = _startIdx.clamp(0, _cues.length - 1);
    final e = _endIdx.clamp(s, _cues.length - 1);
    return _cues.sublist(s, e + 1);
  }

  ({int startMs, int endMs}) get _clipWindowMs {
    final sel = _selectedCues;
    if (sel.isEmpty) return (startMs: 0, endMs: 10000);
    final off = widget.song.syncOffsetMs;
    final rawStart = max(0, sel.first.startMs + off - 350);
    final rawEnd = max(rawStart + 1800, sel.last.endMs + off + 650);
    final maxDurMs = widget.song.durationSec > 0
        ? (widget.song.durationSec * 1000).round()
        : rawEnd;
    final clampedEnd = min(max(rawStart + 1800, maxDurMs), rawEnd);
    return (startMs: rawStart, endMs: clampedEnd);
  }

  void _selectLineTap(int index) {
    if (_busyVideo) return;
    setState(() {
      _renderedVideoPath = null;
      if (index < _startIdx) {
        _startIdx = index;
        if (_endIdx - _startIdx >= 6) _endIdx = _startIdx + 5;
      } else if (index > _endIdx) {
        _endIdx = min(index, _startIdx + 5);
      } else if (index == _startIdx && _endIdx > _startIdx) {
        _startIdx = index + 1;
      } else if (index == _endIdx && _endIdx > _startIdx) {
        _endIdx = index - 1;
      } else {
        _startIdx = index;
        _endIdx = index;
      }
    });
  }

  String _safeStem() {
    final clean = widget.song.title
        .replaceAll(RegExp(r'[^a-zA-Z0-9_-]+'), '_')
        .replaceAll(RegExp(r'_+'), '_')
        .replaceAll(RegExp(r'^_|_$'), '');
    final base = clean.isEmpty ? 'lyricstage_clip' : clean;
    return base.length > 36 ? base.substring(0, 36) : base;
  }

  Future<File> _captureQuoteCardPng() async {
    final boundary = _cardKey.currentContext?.findRenderObject() as RenderRepaintBoundary?;
    if (boundary == null) {
      throw Exception('Card preview not ready yet.');
    }
    final image = await boundary.toImage(pixelRatio: 3.0);
    final byteData = await image.toByteData(format: ui.ImageByteFormat.png);
    image.dispose();
    if (byteData == null) throw Exception('Failed to encode PNG.');
    final bytes = byteData.buffer.asUint8List();
    final tmpDir = await getTemporaryDirectory();
    final file = File(
      '${tmpDir.path}/${_safeStem()}_${DateTime.now().millisecondsSinceEpoch}.png',
    );
    await file.writeAsBytes(bytes, flush: true);
    return file;
  }

  Future<void> _exportQuoteCard({required bool share}) async {
    if (_busyImage || _busyVideo) return;
    setState(() => _busyImage = true);
    try {
      final png = await _captureQuoteCardPng();
      if (share) {
        await PhoneMediaBridge.shareFile(
          path: png.path,
          mimeType: 'image/png',
          title: '${widget.song.title} · Lyric Quote Card',
        );
      } else {
        final saved = await PhoneMediaBridge.saveMediaToGallery(
          sourcePath: png.path,
          fileName: '${_safeStem()}_card.png',
          mimeType: 'image/png',
          kind: 'image',
        );
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(
                'Saved quote card to ${saved?.displayPath ?? 'Pictures/LyricStage'}!',
              ),
            ),
          );
        }
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Quote card failed: $e')),
        );
      }
    } finally {
      if (mounted) setState(() => _busyImage = false);
    }
  }

  Future<void> _renderReelOnPhone() async {
    if (_busyVideo || _busyImage) return;
    final audioFile = widget.repo.getAudioFile(widget.song);
    if (audioFile == null || !audioFile.existsSync()) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Download or attach the song audio first to render a video reel.'),
        ),
      );
      return;
    }

    setState(() {
      _busyVideo = true;
      _cancelRequested = false;
      _videoProgress = 2;
      _videoStatus = 'Starting hardware encoder…';
      _renderedVideoPath = null;
    });

    try {
      final tmpDir = await getTemporaryDirectory();
      final outPath =
          '${tmpDir.path}/${_safeStem()}_${_aspect.replaceAll(':', 'x')}_${DateTime.now().millisecondsSinceEpoch}.mp4';
      final coverFile = widget.repo.getCoverFile(widget.song);
      final win = _clipWindowMs;
      final pal = widget.song.palette;

      final cueMaps = [
        for (final c in _selectedCues)
          {
            'text': widget.song.resolveTrackText(c, widget.primaryTrack),
            'secondaryText': _includeSecondary && _hasSecondaryTrack
                ? widget.song.resolveTrackText(c, widget.secondaryTrack)
                : '',
            'startMs': max(0, c.startMs + widget.song.syncOffsetMs),
            'endMs': max(
              c.startMs + widget.song.syncOffsetMs + 300,
              (c.vocalEndMs > 0 ? c.vocalEndMs : c.endMs) + widget.song.syncOffsetMs,
            ),
          },
      ];

      final res = await PhoneMediaBridge.renderKaraokeVideoClip(
        outputPath: outPath,
        audioPath: audioFile.path,
        coverPath: coverFile?.path,
        title: widget.song.title,
        artist: widget.song.artist,
        aspect: _aspect,
        theme: _theme,
        bgDeepColor: pal.bgDeep.toARGB32(),
        accentColor: pal.accent.toARGB32(),
        litColor: pal.lit.toARGB32(),
        startMs: win.startMs,
        endMs: win.endMs,
        cues: cueMaps,
      );

      final path = (res['path'] ?? outPath).toString();
      if (!mounted) return;
      setState(() {
        _renderedVideoPath = path;
        _videoProgress = 100;
        _videoStatus = 'Karaoke MP4 Reel ready!';
      });
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Karaoke MP4 Reel ready — tap Share or Save!')),
      );
    } catch (e) {
      if (!mounted) return;
      final cancelled = _cancelRequested || e.toString().contains('CANCELLED');
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            cancelled ? 'Video render cancelled.' : 'Render failed: $e',
          ),
        ),
      );
    } finally {
      if (mounted) {
        setState(() {
          _busyVideo = false;
          _cancelRequested = false;
        });
      }
    }
  }

  Future<void> _renderReelOnPc() async {
    if (_busyVideo || _busyImage) return;
    if (!widget.sync.isPcPaired) return;
    setState(() {
      _busyVideo = true;
      _cancelRequested = false;
      _videoProgress = 12;
      _videoStatus = 'Rendering with GPU/FFmpeg on paired PC…';
      _renderedVideoPath = null;
    });

    final client = http.Client();
    _activePcClient = client;
    try {
      final tmpDir = await getTemporaryDirectory();
      final outPath =
          '${tmpDir.path}/${_safeStem()}_pc_${_aspect.replaceAll(':', 'x')}_${DateTime.now().millisecondsSinceEpoch}.mp4';
      final win = _clipWindowMs;
      final file = await widget.sync.exportVideoClipFromPc(
        songId: widget.song.id,
        destPath: outPath,
        aspect: _aspect,
        track: widget.primaryTrack,
        secondary: _includeSecondary && _hasSecondaryTrack ? widget.secondaryTrack : 'none',
        trimStartSec: win.startMs / 1000.0,
        trimEndSec: win.endMs / 1000.0,
        client: client,
      );
      if (!mounted) return;
      setState(() {
        _renderedVideoPath = file.path;
        _videoProgress = 100;
        _videoStatus = 'PC Turbo Reel ready!';
      });
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('PC Turbo Karaoke Reel ready — tap Share or Save!')),
      );
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            _cancelRequested ? 'PC render cancelled.' : 'PC render failed: $e',
          ),
        ),
      );
    } finally {
      client.close();
      if (_activePcClient == client) _activePcClient = null;
      if (mounted) {
        setState(() {
          _busyVideo = false;
          _cancelRequested = false;
        });
      }
    }
  }

  Future<void> _cancelActiveRender() async {
    _cancelRequested = true;
    _activePcClient?.close();
    _activePcClient = null;
    await PhoneMediaBridge.cancelKaraokeVideoClip();
    if (mounted) {
      setState(() => _videoStatus = 'Cancelling…');
    }
  }

  Future<void> _shareRenderedVideo() async {
    final p = _renderedVideoPath;
    if (p == null || !File(p).existsSync()) return;
    await PhoneMediaBridge.shareFile(
      path: p,
      mimeType: 'video/mp4',
      title: '${widget.song.title} · Karaoke Reel',
    );
  }

  Future<void> _saveRenderedVideo() async {
    final p = _renderedVideoPath;
    if (p == null || !File(p).existsSync()) return;
    try {
      final saved = await PhoneMediaBridge.saveMediaToGallery(
        sourcePath: p,
        fileName: '${_safeStem()}_${_aspect.replaceAll(':', 'x')}.mp4',
        mimeType: 'video/mp4',
        kind: 'video',
      );
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              'Saved reel to ${saved?.displayPath ?? 'Movies/LyricStage'}!',
            ),
          ),
        );
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not save video: $e')),
        );
      }
    }
  }

  Widget _buildQuoteCardPreview() {
    final pal = widget.song.palette;
    final selected = _selectedCues;
    final ratio = _aspect == '1:1'
        ? 1.0
        : _aspect == '16:9'
            ? 16 / 9
            : 9 / 14;

    final List<Color> bgColors = switch (_theme) {
      'neon' => [
          Color.lerp(pal.bgDeep, pal.accent, 0.36)!,
          pal.bgDeep,
          const Color(0xFF07030F),
        ],
      'vinyl' => const [
          Color(0xFF14111A),
          Color(0xFF0A080E),
          Color(0xFF050408),
        ],
      _ => [
          Color.lerp(pal.bgDeep, pal.accent, 0.18)!,
          pal.bgDeep,
          Color.lerp(pal.bgDeep, Colors.black, 0.35)!,
        ],
    };

    return Center(
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxWidth: _aspect == '16:9' ? 360 : 280,
          maxHeight: 380,
        ),
        child: AspectRatio(
          aspectRatio: ratio,
          child: RepaintBoundary(
            key: _cardKey,
            child: ClipRRect(
              borderRadius: BorderRadius.circular(22),
              child: Container(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                    colors: bgColors,
                  ),
                  border: Border.all(
                    color: pal.accent.withValues(alpha: _theme == 'neon' ? 0.55 : 0.28),
                    width: 1.5,
                  ),
                ),
                padding: const EdgeInsets.all(18),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Row(
                      children: [
                        ClipRRect(
                          borderRadius: BorderRadius.circular(_theme == 'vinyl' ? 99 : 10),
                          child: SongCover(
                            song: widget.song,
                            repo: widget.repo,
                            size: 42,
                            radius: _theme == 'vinyl' ? 21 : 10,
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                widget.song.title,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontSize: 13.5,
                                  fontWeight: FontWeight.w800,
                                  color: Colors.white,
                                ),
                              ),
                              if (widget.song.artist.isNotEmpty)
                                Text(
                                  widget.song.artist,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 11,
                                    color: Colors.white.withValues(alpha: 0.68),
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ],
                    ),
                    const Spacer(),
                    for (var i = 0; i < selected.length; i++) ...[
                      Text(
                        widget.song.resolveTrackText(selected[i], widget.primaryTrack),
                        textAlign: TextAlign.left,
                        maxLines: 3,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: selected.length >= 4 ? 14.5 : 17,
                          fontWeight: FontWeight.w800,
                          height: 1.25,
                          color: i == selected.length - 1 ? pal.lit : Colors.white,
                          shadows: _theme == 'neon'
                              ? [
                                  Shadow(
                                    color: pal.accent.withValues(alpha: 0.65),
                                    blurRadius: 12,
                                  ),
                                ]
                              : null,
                        ),
                      ),
                      if (_includeSecondary && _hasSecondaryTrack) ...[
                        const SizedBox(height: 2),
                        Text(
                          widget.song.resolveTrackText(selected[i], widget.secondaryTrack),
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11,
                            color: Colors.white.withValues(alpha: 0.68),
                            height: 1.22,
                          ),
                        ),
                      ],
                      if (i < selected.length - 1) const SizedBox(height: 8),
                    ],
                    const Spacer(),
                    Row(
                      children: [
                        Container(
                          width: 7,
                          height: 7,
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: pal.accent,
                          ),
                        ),
                        const SizedBox(width: 6),
                        Text(
                          'LYRICSTAGE',
                          style: TextStyle(
                            fontSize: 9.5,
                            fontWeight: FontWeight.w900,
                            letterSpacing: 1.6,
                            color: Colors.white.withValues(alpha: 0.62),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final win = _clipWindowMs;
    final clipSec = ((win.endMs - win.startMs) / 1000.0).toStringAsFixed(1);
    final hasLocalAudio = widget.repo.hasLocalAudio(widget.song);
    final pal = widget.song.palette;

    return Scaffold(
      backgroundColor: const Color(0xFF100716),
      appBar: AppBar(
        backgroundColor: Colors.transparent,
        title: const Text(
          'Share Lyric Card & Reel',
          style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800),
        ),
      ),
      body: _cues.isEmpty
          ? const Center(
              child: Padding(
                padding: EdgeInsets.all(24),
                child: Text(
                  'This song has no lyric lines yet. Fetch or paste lyrics first to create cards & reels.',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: Colors.white70),
                ),
              ),
            )
          : ListView(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 28),
              children: [
                _buildQuoteCardPreview(),
                const SizedBox(height: 14),

                // Aspect & Theme Pickers
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  alignment: WrapAlignment.center,
                  children: [
                    for (final a in const ['9:16', '1:1', '16:9'])
                      ChoiceChip(
                        label: Text(a, style: const TextStyle(fontSize: 12)),
                        selected: _aspect == a,
                        onSelected: _busyVideo
                            ? null
                            : (_) => setState(() {
                                  _aspect = a;
                                  _renderedVideoPath = null;
                                }),
                        visualDensity: VisualDensity.compact,
                      ),
                    for (final th in const [
                      ('midnight', 'Midnight'),
                      ('neon', 'Neon Stage'),
                      ('vinyl', 'Vinyl'),
                    ])
                      ChoiceChip(
                        label: Text(th.$2, style: const TextStyle(fontSize: 12)),
                        selected: _theme == th.$1,
                        onSelected: _busyVideo
                            ? null
                            : (_) => setState(() {
                                  _theme = th.$1;
                                  _renderedVideoPath = null;
                                }),
                        visualDensity: VisualDensity.compact,
                      ),
                    if (_hasSecondaryTrack)
                      FilterChip(
                        label: const Text('Dual-Line', style: TextStyle(fontSize: 12)),
                        selected: _includeSecondary,
                        onSelected: _busyVideo
                            ? null
                            : (v) => setState(() {
                                  _includeSecondary = v;
                                  _renderedVideoPath = null;
                                }),
                        visualDensity: VisualDensity.compact,
                      ),
                  ],
                ),
                const SizedBox(height: 16),

                // Quote Card Export Row
                Row(
                  children: [
                    Expanded(
                      child: FilledButton.icon(
                        onPressed: (_busyImage || _busyVideo)
                            ? null
                            : () => _exportQuoteCard(share: true),
                        icon: _busyImage
                            ? const SizedBox(
                                width: 15,
                                height: 15,
                                child: CircularProgressIndicator(strokeWidth: 2),
                              )
                            : const Icon(Icons.share_rounded, size: 17),
                        label: const Text('Share Quote Card'),
                      ),
                    ),
                    const SizedBox(width: 10),
                    OutlinedButton.icon(
                      onPressed: (_busyImage || _busyVideo)
                          ? null
                          : () => _exportQuoteCard(share: false),
                      icon: const Icon(Icons.download_rounded, size: 17),
                      label: const Text('Save PNG'),
                    ),
                  ],
                ),
                const SizedBox(height: 14),

                // Video Reel Export Box
                Container(
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: Colors.white.withValues(alpha: 0.05),
                    borderRadius: BorderRadius.circular(16),
                    border: Border.all(color: pal.accent.withValues(alpha: 0.28)),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Row(
                        children: [
                          Icon(Icons.movie_creation_rounded, size: 18, color: pal.lit),
                          const SizedBox(width: 8),
                          const Expanded(
                            child: Text(
                              'Animated Karaoke Video Reel (MP4)',
                              style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w800),
                            ),
                          ),
                          Text(
                            '${clipSec}s · ${_selectedCues.length} lines',
                            style: const TextStyle(
                              fontSize: 11.5,
                              color: Colors.white60,
                              fontFamily: 'monospace',
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      if (_busyVideo) ...[
                        LinearProgressIndicator(
                          value: _videoProgress > 0 ? _videoProgress / 100.0 : null,
                          minHeight: 6,
                          borderRadius: BorderRadius.circular(6),
                        ),
                        const SizedBox(height: 8),
                        Row(
                          children: [
                            Expanded(
                              child: Text(
                                _videoStatus.isNotEmpty
                                    ? _videoStatus
                                    : 'Rendering $_videoProgress%…',
                                style: const TextStyle(fontSize: 12, color: Colors.white70),
                              ),
                            ),
                            FilledButton.tonalIcon(
                              onPressed: _cancelActiveRender,
                              icon: const Icon(Icons.stop_rounded, size: 16),
                              label: const Text('Stop / Cancel'),
                              style: FilledButton.styleFrom(
                                backgroundColor: Colors.red.withValues(alpha: 0.28),
                                foregroundColor: Colors.redAccent,
                              ),
                            ),
                          ],
                        ),
                      ] else ...[
                        Wrap(
                          spacing: 8,
                          runSpacing: 8,
                          children: [
                            FilledButton.icon(
                              onPressed: hasLocalAudio ? _renderReelOnPhone : null,
                              icon: const Icon(Icons.smartphone_rounded, size: 17),
                              label: const Text('Render Reel on Phone'),
                            ),
                            if (widget.sync.isPcPaired)
                              OutlinedButton.icon(
                                onPressed: _renderReelOnPc,
                                icon: const Icon(Icons.bolt_rounded, size: 17),
                                label: const Text('Turbo Render on PC'),
                              ),
                          ],
                        ),
                        if (!hasLocalAudio)
                          const Padding(
                            padding: EdgeInsets.only(top: 6),
                            child: Text(
                              'Download or attach audio first to render on phone.',
                              style: TextStyle(fontSize: 11.5, color: Colors.amberAccent),
                            ),
                          ),
                      ],
                      if (_renderedVideoPath != null && !_busyVideo) ...[
                        const SizedBox(height: 12),
                        Container(
                          padding: const EdgeInsets.all(10),
                          decoration: BoxDecoration(
                            color: Colors.green.withValues(alpha: 0.14),
                            borderRadius: BorderRadius.circular(12),
                            border: Border.all(color: Colors.greenAccent.withValues(alpha: 0.4)),
                          ),
                          child: Row(
                            children: [
                              const Icon(Icons.check_circle_rounded,
                                  color: Colors.greenAccent, size: 18),
                              const SizedBox(width: 8),
                              const Expanded(
                                child: Text(
                                  'MP4 Reel Ready!',
                                  style: TextStyle(fontWeight: FontWeight.w700, fontSize: 13),
                                ),
                              ),
                              FilledButton.tonal(
                                onPressed: _saveRenderedVideo,
                                child: const Text('Save'),
                              ),
                              const SizedBox(width: 6),
                              FilledButton(
                                onPressed: _shareRenderedVideo,
                                child: const Text('Share'),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(height: 18),

                // Interactive Line Range Selector (1–6 consecutive lines)
                Row(
                  children: [
                    const Text(
                      'Select Lyrics (1–6 consecutive lines)',
                      style: TextStyle(fontSize: 13, fontWeight: FontWeight.w800),
                    ),
                    const Spacer(),
                    Text(
                      'Lines ${_startIdx + 1}–${_endIdx + 1}',
                      style: TextStyle(fontSize: 11.5, color: pal.lit),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                ...List.generate(_cues.length, (i) {
                  final c = _cues[i];
                  final selected = i >= _startIdx && i <= _endIdx;
                  final lineTxt = widget.song.resolveTrackText(c, widget.primaryTrack);
                  return Padding(
                    padding: const EdgeInsets.only(bottom: 5),
                    child: InkWell(
                      borderRadius: BorderRadius.circular(12),
                      onTap: () => _selectLineTap(i),
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                        decoration: BoxDecoration(
                          color: selected
                              ? pal.accent.withValues(alpha: 0.22)
                              : Colors.white.withValues(alpha: 0.04),
                          borderRadius: BorderRadius.circular(12),
                          border: Border.all(
                            color: selected
                                ? pal.accent.withValues(alpha: 0.72)
                                : Colors.white10,
                          ),
                        ),
                        child: Row(
                          children: [
                            Icon(
                              selected
                                  ? Icons.check_circle_rounded
                                  : Icons.radio_button_unchecked,
                              size: 17,
                              color: selected ? pal.lit : Colors.white38,
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: Text(
                                lineTxt,
                                style: TextStyle(
                                  fontSize: 13.5,
                                  fontWeight: selected ? FontWeight.w700 : FontWeight.w400,
                                  color: selected ? Colors.white : Colors.white70,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  );
                }),
              ],
            ),
    );
  }
}
