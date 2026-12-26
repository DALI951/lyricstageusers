import 'dart:math';
import 'package:flutter/material.dart';
import '../models/song.dart';
import '../services/library_repo.dart';
import '../services/lyric_parser.dart';
import '../services/lyrics_engine.dart';
import '../services/lyrics_fetcher.dart';
import '../services/phone_media_bridge.dart';
import '../services/player_controller.dart';
import '../widgets/song_cover.dart';

/// Mobile Song Editor & interactive Tap-to-Sync screen.
/// Lets users edit title, artist, vibe tags, custom cover photo, and raw lyrics,
/// or interactively tap each line in real time to stamp manual karaoke cues.
class EditSongScreen extends StatefulWidget {
  final SongRecord song;
  final LibraryRepository repo;
  final PlayerController player;
  final bool startInTapSync;

  const EditSongScreen({
    super.key,
    required this.song,
    required this.repo,
    required this.player,
    this.startInTapSync = false,
  });

  /// Pure helper: builds updated cues from live tap-sync timestamps (ms).
  /// Each cue runs until `nextStart - 80ms` (with a sensible minimum window).
  static List<LyricCue> buildCuesFromTapStamps(
    List<LyricCue> existing,
    List<int?> stampsMs,
    double durationSec,
  ) {
    if (existing.isEmpty) return const [];
    final maxDurMs = durationSec > 0 ? (durationSec * 1000).round() : 0;
    final out = <LyricCue>[];
    for (var i = 0; i < existing.length; i++) {
      final prev = existing[i];
      final stamped = i < stampsMs.length ? stampsMs[i] : null;
      final start = stamped ?? prev.startMs;
      int? nextStart;
      for (var j = i + 1; j < existing.length; j++) {
        final s = j < stampsMs.length ? stampsMs[j] : null;
        if (s != null && s > start) {
          nextStart = s;
          break;
        }
        if (existing[j].startMs > start) {
          nextStart = existing[j].startMs;
          break;
        }
      }
      int end;
      if (nextStart != null) {
        end = max<int>(start + 350, nextStart - 80);
      } else {
        final fallbackEnd = start + max<int>(2500, prev.endMs - prev.startMs);
        end = maxDurMs > start + 500
            ? min<int>(maxDurMs, fallbackEnd)
            : fallbackEnd;
      }
      out.add(
        LyricCue(
          id: prev.id,
          text: prev.text,
          section: prev.section,
          intensity: prev.intensity,
          startMs: max(0, start),
          endMs: max(start + 350, end),
          vocalStartMs: max(0, start),
          vocalEndMs: max(start + 350, end),
        ),
      );
    }
    return out;
  }

  /// Pure helper: applies edited raw lyric text to an existing song's cues.
  /// Preserves existing timestamps when line count is unchanged; otherwise
  /// rebuilds BPM-timed cues so the user can immediately play or Tap-to-Sync.
  static ({List<LyricCue> cues, String timingSource}) rebuildCuesForEditedLyrics(
    SongRecord song,
    String newRawLyrics,
  ) {
    final cleanNew = newRawLyrics.replaceAll('\r\n', '\n').trim();
    final existingText = song.cues.map((c) => c.text).join('\n').trim();
    if (cleanNew == song.rawLyrics.trim() || cleanNew == existingText) {
      return (cues: song.cues, timingSource: song.timingSource);
    }
    if (cleanNew.isEmpty) {
      return (cues: const [], timingSource: 'none');
    }
    final parsed = parseLyricBlock(
      cleanNew,
      title: song.title,
      artist: song.artist,
      styleTags: song.styleTags,
      bpm: song.bpm,
      durationSec: song.durationSec > 0 ? song.durationSec : null,
    );
    if (parsed.cues.length == song.cues.length && song.cues.isNotEmpty) {
      final merged = <LyricCue>[];
      for (var i = 0; i < song.cues.length; i++) {
        final oldCue = song.cues[i];
        final nextCue = parsed.cues[i];
        final textChanged = oldCue.text.trim() != nextCue.text.trim();
        merged.add(
          LyricCue(
            id: oldCue.id,
            text: nextCue.text,
            section: nextCue.section.isNotEmpty ? nextCue.section : oldCue.section,
            intensity: nextCue.intensity,
            startMs: oldCue.startMs,
            endMs: oldCue.endMs,
            vocalStartMs: oldCue.vocalStartMs,
            vocalEndMs: oldCue.vocalEndMs,
            beats: textChanged ? null : oldCue.beats,
            words: textChanged ? null : oldCue.words,
          ),
        );
      }
      return (cues: merged, timingSource: song.timingSource);
    }
    return (cues: parsed.cues, timingSource: 'bpm');
  }

  @override
  State<EditSongScreen> createState() => _EditSongScreenState();
}

class _EditSongScreenState extends State<EditSongScreen> {
  late SongRecord _song;
  late int _mode; // 0 = Details & Lyrics, 1 = Tap-to-Sync
  late final TextEditingController _titleCtrl;
  late final TextEditingController _artistCtrl;
  late final TextEditingController _tagsCtrl;
  late final TextEditingController _lyricsCtrl;
  bool _saving = false;
  bool _pickingCover = false;
  bool _fetchingLyrics = false;

  // Tap-to-Sync state
  late List<int?> _tapStamps;
  int _tapIndex = 0;
  final ScrollController _tapScroll = ScrollController();

  @override
  void initState() {
    super.initState();
    _song = widget.repo.getById(widget.song.id) ?? widget.song;
    _mode = widget.startInTapSync ? 1 : 0;
    _titleCtrl = TextEditingController(text: _song.title);
    _artistCtrl = TextEditingController(text: _song.artist);
    _tagsCtrl = TextEditingController(text: _song.styleTags);
    final initialLyrics = _song.rawLyrics.trim().isNotEmpty
        ? _song.rawLyrics
        : _song.cues.map((c) => c.text).join('\n');
    _lyricsCtrl = TextEditingController(text: initialLyrics);
    _tapStamps = List<int?>.filled(_song.cues.length, null);
  }

  @override
  void dispose() {
    _titleCtrl.dispose();
    _artistCtrl.dispose();
    _tagsCtrl.dispose();
    _lyricsCtrl.dispose();
    _tapScroll.dispose();
    super.dispose();
  }

  Future<void> _pickCoverImage() async {
    if (_pickingCover) return;
    setState(() => _pickingCover = true);
    try {
      final picked = await PhoneMediaBridge.pickSingleImageFile();
      if (picked == null) return;
      final bytes = await picked.file.readAsBytes();
      if (bytes.isEmpty) return;
      final dot = picked.name.lastIndexOf('.');
      final ext = dot >= 0 ? picked.name.substring(dot).toLowerCase() : '.jpg';
      await widget.repo.saveLocalCoverBytes(_song.id, bytes, ext: ext);
      if (mounted) {
        setState(() {
          _song = widget.repo.getById(_song.id) ?? _song;
        });
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Cover photo updated!')),
        );
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not pick image: $e')),
        );
      }
    } finally {
      if (mounted) setState(() => _pickingCover = false);
    }
  }

  Future<void> _fetchSyncedLyrics() async {
    if (_fetchingLyrics) return;
    setState(() => _fetchingLyrics = true);
    try {
      final audioFile = widget.repo.getAudioFile(_song);
      final res = await LyricsFetcher.resolveLocalTrackLyrics(
        audioFile: audioFile,
        title: _titleCtrl.text.trim().isNotEmpty ? _titleCtrl.text.trim() : _song.title,
        artist: _artistCtrl.text.trim().isNotEmpty ? _artistCtrl.text.trim() : _song.artist,
        durationSec: _song.durationSec,
      );
      if (!mounted) return;
      if (res == null || !res.found || (res.cues.isEmpty && res.rawLyrics.isEmpty)) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('No embedded ID3 lyrics or LRCLIB match found for this track.'),
          ),
        );
        return;
      }

      final latest = widget.repo.getById(_song.id) ?? _song;
      final betterArtist = res.artist.isNotEmpty &&
              (_artistCtrl.text.trim().isEmpty ||
                  _artistCtrl.text.trim().toLowerCase() == 'local track' ||
                  _artistCtrl.text.trim().toLowerCase() == 'unknown')
          ? res.artist
          : _artistCtrl.text.trim();
      final updated = latest.copyWith(
        artist: betterArtist,
        rawLyrics: res.rawLyrics,
        cues: res.cues,
        timingSource: res.timingSource,
        lyricsEngineVersion: LyricsEngine.currentVersion,
        lyricsOrigin: LyricsEngine.originFromDbSource(res.source),
        lyricsUpdatedAt: DateTime.now().millisecondsSinceEpoch,
        syncConfidence: res.synced ? 0.92 : null,
        durationSec: latest.durationSec > 0 ? latest.durationSec : res.durationSec,
        tracks: const {},
      );
      await widget.repo.upsertSong(updated, urgentSync: true);
      if (!mounted) return;
      setState(() {
        _song = updated;
        _lyricsCtrl.text = updated.rawLyrics;
        if (betterArtist.isNotEmpty && _artistCtrl.text.trim() != betterArtist) {
          _artistCtrl.text = betterArtist;
        }
        _tapStamps = List<int?>.filled(updated.cues.length, null);
        _tapIndex = 0;
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            res.synced
                ? 'Loaded ${updated.cues.length} synced lines (${res.source})!'
                : 'Loaded plain lyrics (${res.source}).',
          ),
        ),
      );
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Lyric fetch failed: $e')),
        );
      }
    } finally {
      if (mounted) setState(() => _fetchingLyrics = false);
    }
  }

  Future<void> _saveDetails() async {
    if (_saving) return;
    final cleanTitle = _titleCtrl.text.trim();
    if (cleanTitle.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Song title cannot be empty.')),
      );
      return;
    }
    setState(() => _saving = true);
    try {
      final latest = widget.repo.getById(_song.id) ?? _song;
      final rawLyrics = _lyricsCtrl.text;
      final rebuilt = EditSongScreen.rebuildCuesForEditedLyrics(latest, rawLyrics);
      final cleanTags = _tagsCtrl.text.trim();
      final lineCountChanged = rebuilt.cues.length != latest.cues.length;
      final lyricsChanged = rawLyrics.trim() != latest.rawLyrics.trim();
      final updated = latest.copyWith(
        title: cleanTitle,
        artist: _artistCtrl.text.trim(),
        styleTags: cleanTags,
        displayTags: extractDisplayTags(cleanTags),
        rawLyrics: rawLyrics,
        cues: rebuilt.cues,
        timingSource: rebuilt.timingSource,
        lyricsEngineVersion: lyricsChanged
            ? LyricsEngine.currentVersion
            : latest.lyricsEngineVersion,
        lyricsOrigin: lyricsChanged
            ? (rebuilt.timingSource == 'bpm' ? 'manual:paste' : 'manual:edit')
            : latest.lyricsOrigin,
        lyricsUpdatedAt: lyricsChanged
            ? DateTime.now().millisecondsSinceEpoch
            : latest.lyricsUpdatedAt,
        tracks: lineCountChanged ? const {} : latest.tracks,
      );
      final saved = await widget.repo.upsertSong(updated, urgentSync: true);
      if (mounted) {
        setState(() {
          _song = saved;
          _tapStamps = List<int?>.filled(saved.cues.length, null);
          _tapIndex = 0;
        });
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Saved “${saved.title}”!')),
        );
        Navigator.of(context).pop(saved);
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  void _stampNextLine() {
    if (_song.cues.isEmpty || _tapIndex >= _song.cues.length) return;
    final p = widget.player;
    final ms = max(0, (p.currentSec * 1000).round());
    setState(() {
      _tapStamps[_tapIndex] = ms;
      _tapIndex++;
    });
    if (_tapScroll.hasClients && _tapIndex > 2) {
      final target = ((_tapIndex - 2) * 52.0)
          .clamp(0.0, _tapScroll.position.maxScrollExtent);
      _tapScroll.animateTo(
        target,
        duration: const Duration(milliseconds: 180),
        curve: Curves.easeOut,
      );
    }
  }

  void _undoLastTap() {
    if (_tapIndex <= 0) return;
    setState(() {
      _tapIndex--;
      _tapStamps[_tapIndex] = null;
    });
  }

  void _resetTaps() {
    setState(() {
      _tapStamps = List<int?>.filled(_song.cues.length, null);
      _tapIndex = 0;
    });
  }

  Future<void> _saveTapSync() async {
    if (_saving || _song.cues.isEmpty) return;
    final stampedCount = _tapStamps.where((v) => v != null).length;
    if (stampedCount == 0) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Tap at least one lyric line before saving.')),
      );
      return;
    }
    setState(() => _saving = true);
    try {
      final latest = widget.repo.getById(_song.id) ?? _song;
      final dur = widget.player.durationSec > 0
          ? widget.player.durationSec
          : latest.durationSec;
      final nextCues = EditSongScreen.buildCuesFromTapStamps(
        latest.cues,
        _tapStamps,
        dur,
      );
      final saved = await widget.repo.upsertSong(
        latest.copyWith(
          cues: nextCues,
          timingSource: 'manual',
          lyricsEngineVersion: LyricsEngine.currentVersion,
          lyricsOrigin: 'manual:tap-sync',
          lyricsUpdatedAt: DateTime.now().millisecondsSinceEpoch,
          syncOffsetMs: 0,
        ),
        urgentSync: true,
      );
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Saved $stampedCount synced lines!')),
        );
        Navigator.of(context).pop(saved);
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final pal = _song.palette;
    return Scaffold(
      backgroundColor: pal.bgDeep,
      appBar: AppBar(
        backgroundColor: Colors.transparent,
        title: Text(
          _mode == 0 ? 'Edit Song & Lyrics' : 'Tap-to-Sync',
          style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800),
        ),
        actions: [
          if (_mode == 0)
            TextButton.icon(
              onPressed: _saving ? null : _saveDetails,
              icon: const Icon(Icons.check_rounded, size: 18),
              label: const Text('Save'),
            )
          else
            TextButton.icon(
              onPressed: _saving ? null : _saveTapSync,
              icon: const Icon(Icons.check_rounded, size: 18),
              label: const Text('Apply'),
            ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
            child: Wrap(
              spacing: 8,
              children: [
                ChoiceChip(
                  selected: _mode == 0,
                  label: const Text('Details & Lyrics'),
                  avatar: const Icon(Icons.edit_note_rounded, size: 16),
                  onSelected: (_) => setState(() => _mode = 0),
                ),
                ChoiceChip(
                  selected: _mode == 1,
                  label: Text('Tap-to-Sync (${_song.cues.length})'),
                  avatar: const Icon(Icons.touch_app_rounded, size: 16),
                  onSelected: (_) => setState(() => _mode = 1),
                ),
              ],
            ),
          ),
          Expanded(
            child: _mode == 0 ? _buildDetailsTab(pal) : _buildTapSyncTab(pal),
          ),
        ],
      ),
    );
  }

  Widget _buildDetailsTab(SongPalette pal) {
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 36),
      children: [
        Row(
          children: [
            SongCover(song: _song, repo: widget.repo, size: 78, radius: 14),
            const SizedBox(width: 14),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  OutlinedButton.icon(
                    onPressed: _pickingCover ? null : _pickCoverImage,
                    icon: const Icon(Icons.image_outlined, size: 18),
                    label: Text(
                      _pickingCover ? 'Updating cover…' : 'Change Cover Photo',
                    ),
                  ),
                  const SizedBox(height: 4),
                  const Text(
                    'Stored locally with the song',
                    style: TextStyle(fontSize: 11.5, color: Color(0x99FFE0F0)),
                  ),
                ],
              ),
            ),
          ],
        ),
        const SizedBox(height: 16),
        TextField(
          controller: _titleCtrl,
          decoration: const InputDecoration(labelText: 'Song Title'),
        ),
        const SizedBox(height: 10),
        TextField(
          controller: _artistCtrl,
          decoration: const InputDecoration(labelText: 'Artist'),
        ),
        const SizedBox(height: 10),
        TextField(
          controller: _tagsCtrl,
          decoration: const InputDecoration(
            labelText: 'Style / Mood Tags',
            hintText: 'e.g. dreamy synthpop, 92 bpm, late night',
          ),
        ),
        const SizedBox(height: 14),
        Row(
          children: [
            const Expanded(
              child: Text(
                'Lyrics',
                style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
              ),
            ),
            OutlinedButton.icon(
              onPressed: (_fetchingLyrics || _saving) ? null : _fetchSyncedLyrics,
              icon: _fetchingLyrics
                  ? const SizedBox(
                      width: 14,
                      height: 14,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.auto_awesome_rounded, size: 16),
              label: Text(
                _fetchingLyrics ? 'Searching…' : 'Fetch Lyrics (LRCLIB / ID3)',
                style: const TextStyle(fontSize: 12),
              ),
            ),
          ],
        ),
        const SizedBox(height: 8),
        TextField(
          controller: _lyricsCtrl,
          minLines: 10,
          maxLines: 22,
          keyboardType: TextInputType.multiline,
          decoration: const InputDecoration(
            labelText: 'Lyrics (one line per cue, [Section] headers supported)',
            alignLabelWithHint: true,
          ),
        ),
        const SizedBox(height: 8),
        const Text(
          'Tip: Keeping the same number of lines preserves existing karaoke timestamps. Changing line count recalculates timings so you can Tap-to-Sync.',
          style: TextStyle(fontSize: 11.5, color: Color(0x99FFE0F0)),
        ),
        const SizedBox(height: 16),
        FilledButton.icon(
          onPressed: _saving ? null : _saveDetails,
          icon: const Icon(Icons.save_rounded),
          label: Text(_saving ? 'Saving…' : 'Save Changes'),
          style: FilledButton.styleFrom(
            backgroundColor: pal.accent,
            foregroundColor: Colors.black,
            padding: const EdgeInsets.symmetric(vertical: 14),
          ),
        ),
      ],
    );
  }

  Widget _buildTapSyncTab(SongPalette pal) {
    if (_song.cues.isEmpty) {
      return const Center(
        child: Padding(
          padding: EdgeInsets.all(24),
          child: Text(
            'Add lyrics in the Details & Lyrics tab first, then tap here to sync each line.',
            textAlign: TextAlign.center,
            style: TextStyle(color: Color(0xAAFFE0F0)),
          ),
        ),
      );
    }

    return ListenableBuilder(
      listenable: Listenable.merge([
        widget.player,
        widget.player.positionNotifier,
      ]),
      builder: (context, _) {
        final p = widget.player;
        final isThisDeck = p.playingSong?.id == _song.id;
        final curSec = isThisDeck ? p.currentSec : 0.0;
        final nextCue =
            _tapIndex < _song.cues.length ? _song.cues[_tapIndex] : null;
        final stampedCount = _tapStamps.where((v) => v != null).length;

        return Column(
          children: [
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Row(
                children: [
                  FilledButton.icon(
                    onPressed: () {
                      if (!isThisDeck) {
                        p.playSong(_song.id, startSec: 0, forceRestart: true);
                      } else {
                        p.togglePlay();
                      }
                    },
                    icon: Icon(
                      isThisDeck && p.isPlaying
                          ? Icons.pause_rounded
                          : Icons.play_arrow_rounded,
                    ),
                    label: Text(
                      isThisDeck && p.isPlaying ? 'Pause' : 'Play Track',
                    ),
                    style: FilledButton.styleFrom(
                      backgroundColor: pal.accent,
                      foregroundColor: Colors.black,
                    ),
                  ),
                  const SizedBox(width: 8),
                  IconButton.filledTonal(
                    tooltip: 'Back 3s',
                    onPressed: isThisDeck ? () => p.skip(-3) : null,
                    icon: const Icon(Icons.replay_5_rounded, size: 19),
                  ),
                  IconButton.filledTonal(
                    tooltip: 'Undo last tap',
                    onPressed: _tapIndex > 0 ? _undoLastTap : null,
                    icon: const Icon(Icons.undo_rounded, size: 19),
                  ),
                  IconButton.filledTonal(
                    tooltip: 'Reset all taps',
                    onPressed: stampedCount > 0 ? _resetTaps : null,
                    icon: const Icon(Icons.restart_alt_rounded, size: 19),
                  ),
                  const Spacer(),
                  Text(
                    formatDuration(curSec),
                    style: const TextStyle(
                      fontFamily: 'monospace',
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 10),
            Expanded(
              child: ListView.builder(
                controller: _tapScroll,
                padding: const EdgeInsets.symmetric(horizontal: 14),
                itemCount: _song.cues.length,
                itemBuilder: (_, i) {
                  final cue = _song.cues[i];
                  final stamped = _tapStamps[i];
                  final isCurrent = i == _tapIndex;
                  return ListTile(
                    dense: true,
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(10),
                    ),
                    tileColor: isCurrent
                        ? pal.accent.withValues(alpha: 0.22)
                        : null,
                    leading: Text(
                      stamped != null
                          ? formatDuration(stamped / 1000.0)
                          : formatDuration(cue.startMs / 1000.0),
                      style: TextStyle(
                        fontFamily: 'monospace',
                        fontSize: 11.5,
                        color: stamped != null
                            ? const Color(0xFF6EE7B7)
                            : Colors.white38,
                      ),
                    ),
                    title: Text(
                      cue.text,
                      style: TextStyle(
                        fontWeight:
                            isCurrent ? FontWeight.w800 : FontWeight.w500,
                        color: isCurrent
                            ? Colors.white
                            : stamped != null
                                ? Colors.white70
                                : Colors.white54,
                      ),
                    ),
                    trailing: stamped != null
                        ? const Icon(Icons.check_circle,
                            size: 16, color: Color(0xFF6EE7B7))
                        : null,
                    onTap: () => setState(() => _tapIndex = i),
                  );
                },
              ),
            ),
            SafeArea(
              top: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (nextCue != null)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 8),
                        child: Text(
                          'Next (${_tapIndex + 1}/${_song.cues.length}): “${nextCue.text}”',
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w700,
                            color: pal.lit,
                          ),
                        ),
                      ),
                    FilledButton.icon(
                      onPressed: nextCue != null
                          ? () {
                              if (!isThisDeck) {
                                p.playSong(_song.id, startSec: 0);
                              }
                              _stampNextLine();
                            }
                          : _saveTapSync,
                      icon: Icon(
                        nextCue != null
                            ? Icons.touch_app_rounded
                            : Icons.check_circle_rounded,
                        size: 24,
                      ),
                      label: Text(
                        nextCue != null
                            ? 'TAP ON LINE START (${formatDuration(curSec)})'
                            : 'All Lines Stamped — Save Sync!',
                        style: const TextStyle(
                          fontSize: 15,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                      style: FilledButton.styleFrom(
                        backgroundColor:
                            nextCue != null ? pal.accent : const Color(0xFF34D399),
                        foregroundColor: Colors.black,
                        padding: const EdgeInsets.symmetric(vertical: 18),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
        );
      },
    );
  }
}
