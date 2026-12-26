import 'dart:async';
import 'package:flutter/material.dart';
import '../services/player_controller.dart';
import '../services/sync_manager.dart';

/// Live Phone <-> PC Remote Control & 1-Tap Handoff ("Spotify Connect" for LyricStage).
class PcRemoteSheet extends StatefulWidget {
  final SyncManager sync;
  final PlayerController player;
  final void Function(String message)? onToast;

  const PcRemoteSheet({
    super.key,
    required this.sync,
    required this.player,
    this.onToast,
  });

  @override
  State<PcRemoteSheet> createState() => _PcRemoteSheetState();
}

class _PcRemoteSheetState extends State<PcRemoteSheet> {
  Timer? _pollTimer;
  bool _loading = true;
  bool _busyHandoff = false;
  String? _error;
  String _deviceName = 'LyricStage PC';
  Map<String, dynamic>? _pcState;
  double? _dragSeekSec;
  double? _dragVolume;

  @override
  void initState() {
    super.initState();
    _poll();
    _pollTimer = Timer.periodic(const Duration(milliseconds: 1100), (_) => _poll(silent: true));
  }

  @override
  void dispose() {
    _pollTimer?.cancel();
    super.dispose();
  }

  Future<void> _poll({bool silent = false}) async {
    if (!mounted) return;
    if (!widget.sync.isPcPaired) {
      setState(() {
        _loading = false;
        _pcState = null;
        _error = 'PC is not paired yet. Go to the Sync tab and pair with your PC first.';
      });
      return;
    }
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final res = await widget.sync.fetchPcRemoteState();
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = null;
        _deviceName = res.deviceName;
        _pcState = res.state;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e.toString().replaceFirst('Exception: ', '');
      });
    }
  }

  Future<void> _send(String command, [Map<String, dynamic> payload = const {}]) async {
    try {
      await widget.sync.sendPcRemoteCommand(command, payload: payload);
      unawaited(Future.delayed(const Duration(milliseconds: 220), () => _poll(silent: true)));
    } catch (e) {
      if (!mounted) return;
      widget.onToast?.call('PC command failed: $e');
    }
  }

  Future<void> _takeOverOnPhone() async {
    if (_busyHandoff) return;
    final st = _pcState;
    final songId = (st?['songId'] ?? '').toString().trim();
    if (songId.isEmpty) {
      widget.onToast?.call('Nothing is loaded on your PC right now.');
      return;
    }
    setState(() => _busyHandoff = true);
    try {
      final startSec = ((st?['currentSec'] as num?) ?? 0).toDouble();
      final qIds = ((st?['queueIds'] as List?) ?? const [])
          .map((e) => e.toString())
          .where((e) => e.isNotEmpty)
          .toList();
      final shuf = st?['shuffle'] is bool ? st!['shuffle'] as bool : null;
      final rep = (st?['repeatMode'] ?? '').toString();

      // Pause PC immediately so audio never plays from both devices at once
      await widget.sync.sendPcRemoteCommand('pause').catchError((_) {});

      // If phone doesn't have this track or its audio yet, pull quickly over LAN!
      if (widget.player.repo.getById(songId) == null) {
        await widget.sync.syncWithPcLan(shortTimeout: false).catchError((_) => '');
      }
      final song = widget.player.repo.getById(songId);
      if (song == null) {
        throw Exception('Could not find that song on your phone yet — run LAN sync first.');
      }

      await widget.player.applyHandoffFromPc(
        songId: songId,
        startSec: startSec,
        queueIds: qIds,
        nextShuffle: shuf,
        nextRepeatMode: rep.isNotEmpty ? rep : null,
      );
      if (mounted) {
        widget.onToast?.call('Took over “${song.title}” on phone!');
        Navigator.of(context).pop();
      }
    } catch (e) {
      if (mounted) widget.onToast?.call('Take over failed: $e');
    } finally {
      if (mounted) setState(() => _busyHandoff = false);
    }
  }

  Future<void> _sendPhoneToPc() async {
    if (_busyHandoff) return;
    final song = widget.player.playingSong ?? widget.player.viewedSong;
    if (song == null) {
      widget.onToast?.call('Play or open a song on your phone first.');
      return;
    }
    setState(() => _busyHandoff = true);
    try {
      final posSec =
          widget.player.playingSong?.id == song.id ? widget.player.currentSec : 0.0;
      await widget.player.pauseIfPlaying();
      final msg = await widget.sync.sendSongToPcHandoff(
        song: song,
        startSec: posSec,
        queueIds: widget.player.queue,
        queueIndex: widget.player.queueIndex,
        shuffle: widget.player.shuffle,
        repeatMode: widget.player.repeatMode.name,
      );
      unawaited(Future.delayed(const Duration(milliseconds: 550), () => _poll(silent: true)));
      if (mounted) {
        widget.onToast?.call(msg);
      }
    } catch (e) {
      if (mounted) {
        widget.onToast?.call('Send to PC failed: ${e.toString().replaceFirst('Exception: ', '')}');
      }
    } finally {
      if (mounted) setState(() => _busyHandoff = false);
    }
  }

  String _fmt(double sec) {
    final s = sec.isFinite && sec > 0 ? sec.floor() : 0;
    final m = s ~/ 60;
    final r = s % 60;
    return '$m:${r.toString().padLeft(2, '0')}';
  }

  @override
  Widget build(BuildContext context) {
    final st = _pcState;
    final title = (st?['title'] ?? '').toString().trim();
    final artist = (st?['artist'] ?? '').toString().trim();
    final isPlaying = st?['isPlaying'] == true;
    final curSec = _dragSeekSec ?? ((st?['currentSec'] as num?) ?? 0).toDouble();
    final durSec = ((st?['durationSec'] as num?) ?? 0).toDouble();
    final safeMax = durSec > 1 ? durSec : (curSec > 1 ? curSec : 1.0);
    final vol = _dragVolume ?? ((st?['volume'] as num?) ?? 0.9).toDouble().clamp(0.0, 1.0);
    final muted = st?['muted'] == true;
    final vocalRem = ((st?['vocalRemoval'] as num?) ?? 0).toDouble();
    final offsetMs = ((st?['syncOffsetMs'] as num?) ?? 0).round();
    final primaryTrack = (st?['primaryTrack'] ?? 'original').toString();
    final activeCueText = (st?['activeCueText'] ?? '').toString().trim();
    final nextCueText = (st?['nextCueText'] ?? '').toString().trim();

    final accent = Theme.of(context).colorScheme.primary;

    return SafeArea(
      top: false,
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(18, 12, 18, 22),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Center(
              child: Container(
                width: 40,
                height: 4,
                decoration: BoxDecoration(
                  color: Colors.white24,
                  borderRadius: BorderRadius.circular(99),
                ),
              ),
            ),
            const SizedBox(height: 12),
            Row(
              children: [
                Icon(Icons.computer_rounded, color: accent, size: 22),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        _deviceName,
                        style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800),
                      ),
                      Text(
                        _error != null
                            ? 'Offline / Unreachable'
                            : isPlaying
                                ? 'Live Connected · Playing on PC'
                                : 'Live Connected · Ready',
                        style: TextStyle(
                          fontSize: 11.5,
                          color: _error != null ? Colors.amberAccent : Colors.white60,
                        ),
                      ),
                    ],
                  ),
                ),
                IconButton(
                  tooltip: 'Refresh',
                  onPressed: () => _poll(),
                  icon: const Icon(Icons.refresh_rounded, size: 20),
                ),
              ],
            ),
            const SizedBox(height: 14),

            // 1-Tap Handoff Bar (Spotify Connect style!)
            Row(
              children: [
                Expanded(
                  child: FilledButton.icon(
                    onPressed: (_busyHandoff || _error != null || title.isEmpty)
                        ? null
                        : _takeOverOnPhone,
                    icon: _busyHandoff
                        ? const SizedBox(
                            width: 15,
                            height: 15,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.smartphone_rounded, size: 17),
                    label: const Text('Take Over Here', style: TextStyle(fontSize: 12.5)),
                    style: FilledButton.styleFrom(
                      padding: const EdgeInsets.symmetric(vertical: 12),
                    ),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: OutlinedButton.icon(
                    onPressed: (_busyHandoff ||
                            _error != null ||
                            (widget.player.playingSong ?? widget.player.viewedSong) == null)
                        ? null
                        : _sendPhoneToPc,
                    icon: _busyHandoff
                        ? const SizedBox(
                            width: 15,
                            height: 15,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.cast_connected_rounded, size: 17),
                    label: const Text('Send Phone → PC', style: TextStyle(fontSize: 12.5)),
                    style: OutlinedButton.styleFrom(
                      padding: const EdgeInsets.symmetric(vertical: 12),
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 14),

            if (_loading && _pcState == null)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 28),
                child: Center(child: CircularProgressIndicator()),
              )
            else if (_error != null)
              Container(
                padding: const EdgeInsets.all(14),
                decoration: BoxDecoration(
                  color: Colors.amber.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(color: Colors.amber.withValues(alpha: 0.35)),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(
                      _error!,
                      style: const TextStyle(fontSize: 12.5, color: Colors.white70, height: 1.4),
                    ),
                    if (widget.sync.isPcPaired) ...[
                      const SizedBox(height: 10),
                      FilledButton.tonalIcon(
                        onPressed: () async {
                          setState(() => _loading = true);
                          await widget.sync.ensurePcReachable();
                          await _poll();
                        },
                        icon: const Icon(Icons.wifi_find_rounded, size: 17),
                        label: const Text('Auto-Find PC on Wi-Fi'),
                      ),
                    ],
                  ],
                ),
              )
            else ...[
              // Live PC Now Playing + Synced Lyric Preview
              Container(
                padding: const EdgeInsets.all(14),
                decoration: BoxDecoration(
                  color: Colors.white.withValues(alpha: 0.06),
                  borderRadius: BorderRadius.circular(16),
                  border: Border.all(color: Colors.white12),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title.isNotEmpty ? title : 'No track loaded on PC',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w800),
                    ),
                    if (artist.isNotEmpty)
                      Text(
                        artist,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 12, color: Colors.white60),
                      ),
                    if (activeCueText.isNotEmpty || nextCueText.isNotEmpty) ...[
                      const SizedBox(height: 10),
                      if (activeCueText.isNotEmpty)
                        Text(
                          activeCueText,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 14.5,
                            fontWeight: FontWeight.w700,
                            color: accent,
                          ),
                        ),
                      if (nextCueText.isNotEmpty) ...[
                        const SizedBox(height: 3),
                        Text(
                          nextCueText,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 12, color: Colors.white54),
                        ),
                      ],
                    ],
                  ],
                ),
              ),
              const SizedBox(height: 12),

              // PC Seek Scrubber
              Row(
                children: [
                  Text(_fmt(curSec), style: const TextStyle(fontSize: 11, color: Colors.white60)),
                  Expanded(
                    child: Slider(
                      value: curSec.clamp(0.0, safeMax),
                      max: safeMax,
                      onChanged: (v) => setState(() => _dragSeekSec = v),
                      onChangeEnd: (v) {
                        setState(() => _dragSeekSec = null);
                        _send('seek', {'sec': v});
                      },
                    ),
                  ),
                  Text(_fmt(durSec), style: const TextStyle(fontSize: 11, color: Colors.white60)),
                ],
              ),

              // Main Transport Controls
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  IconButton(
                    iconSize: 28,
                    onPressed: () => _send('prev'),
                    icon: const Icon(Icons.skip_previous_rounded),
                  ),
                  const SizedBox(width: 14),
                  FilledButton(
                    onPressed: () => _send('togglePlay'),
                    style: FilledButton.styleFrom(
                      shape: const CircleBorder(),
                      padding: const EdgeInsets.all(16),
                    ),
                    child: Icon(
                      isPlaying ? Icons.pause_rounded : Icons.play_arrow_rounded,
                      size: 28,
                    ),
                  ),
                  const SizedBox(width: 14),
                  IconButton(
                    iconSize: 28,
                    onPressed: () => _send('next'),
                    icon: const Icon(Icons.skip_next_rounded),
                  ),
                ],
              ),
              const SizedBox(height: 10),

              // PC Volume Slider
              Row(
                children: [
                  IconButton(
                    onPressed: () => _send('toggleMute'),
                    icon: Icon(
                      muted || vol <= 0.01 ? Icons.volume_off_rounded : Icons.volume_up_rounded,
                      size: 20,
                    ),
                  ),
                  Expanded(
                    child: Slider(
                      value: muted ? 0.0 : vol,
                      onChanged: (v) => setState(() => _dragVolume = v),
                      onChangeEnd: (v) {
                        setState(() => _dragVolume = null);
                        _send('setVolume', {'volume': v});
                      },
                    ),
                  ),
                  Text(
                    '${((muted ? 0 : vol) * 100).round()}%',
                    style: const TextStyle(fontSize: 11.5, color: Colors.white60),
                  ),
                ],
              ),
              const SizedBox(height: 6),

              // Quick Studio / Track / Sync Controls
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  ChoiceChip(
                    label: Text(vocalRem > 0.1 ? 'Vocal Remover ON' : 'Vocal Remover'),
                    selected: vocalRem > 0.1,
                    onSelected: (on) => _send('setVocalRemoval', {'value': on ? 1.0 : 0.0}),
                  ),
                  ActionChip(
                    label: const Text('Offset -100ms'),
                    onPressed: () => _send('adjustOffset', {'delta': -100}),
                  ),
                  ActionChip(
                    label: Text('Sync: ${offsetMs > 0 ? '+' : ''}${offsetMs}ms'),
                    onPressed: () => _send('adjustOffset', {'delta': -offsetMs}),
                  ),
                  ActionChip(
                    label: const Text('Offset +100ms'),
                    onPressed: () => _send('adjustOffset', {'delta': 100}),
                  ),
                  for (final tr in const [
                    ('original', 'Original'),
                    ('english', 'English'),
                    ('phonetic', 'Sounds Like'),
                  ])
                    ChoiceChip(
                      label: Text(tr.$2),
                      selected: primaryTrack == tr.$1,
                      onSelected: (_) => _send('setTrack', {'primary': tr.$1}),
                    ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}
