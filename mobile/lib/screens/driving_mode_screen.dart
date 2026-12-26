import 'dart:async';
import 'package:flutter/material.dart';
import '../models/song.dart';
import '../services/karaoke_schedule.dart';
import '../services/phone_media_bridge.dart';
import '../services/player_controller.dart';
import '../widgets/karaoke_line.dart';

/// Hands-Free Driving / Car Gesture Mode:
/// - Ultra-high-contrast dark canvas + giant centered 2-line karaoke display
/// - Whole-screen blind gestures: tap = play/pause, swipe left/right = next/prev,
///   double-tap left/right half = -10s / +10s
/// - Keeps screen awake automatically while open
class DrivingModeScreen extends StatefulWidget {
  final PlayerController player;

  const DrivingModeScreen({super.key, required this.player});

  @override
  State<DrivingModeScreen> createState() => _DrivingModeScreenState();
}

class _DrivingModeScreenState extends State<DrivingModeScreen> {
  String? _hudLabel;
  IconData? _hudIcon;
  Timer? _hudTimer;
  double _dragDx = 0;

  @override
  void initState() {
    super.initState();
    PhoneMediaBridge.setKeepScreenOn(true);
    widget.player.addListener(_onPlayerChanged);
  }

  @override
  void dispose() {
    _hudTimer?.cancel();
    widget.player.removeListener(_onPlayerChanged);
    super.dispose();
  }

  void _onPlayerChanged() {
    if (mounted) setState(() {});
  }

  void _flashHud(IconData icon, String label) {
    _hudTimer?.cancel();
    setState(() {
      _hudIcon = icon;
      _hudLabel = label;
    });
    _hudTimer = Timer(const Duration(milliseconds: 950), () {
      if (mounted) {
        setState(() {
          _hudIcon = null;
          _hudLabel = null;
        });
      }
    });
  }

  void _handleSingleTap() {
    final willPlay = !widget.player.isPlaying;
    widget.player.togglePlay();
    _flashHud(
      willPlay ? Icons.play_arrow_rounded : Icons.pause_rounded,
      willPlay ? 'Playing' : 'Paused',
    );
  }

  void _handleDoubleTap(TapDownDetails details, double width) {
    final isLeft = details.localPosition.dx < width * 0.5;
    if (isLeft) {
      widget.player.skip(-10);
      _flashHud(Icons.replay_10_rounded, '-10s');
    } else {
      widget.player.skip(10);
      _flashHud(Icons.forward_10_rounded, '+10s');
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = widget.player;
    final song = p.playingSong ?? p.viewedSong;
    final pal = song?.palette ?? const SongPalette();
    final cues = song?.cues ?? const <LyricCue>[];
    final pace = cues.isNotEmpty ? computeSongPace(cues, bpm: song?.bpm) : null;

    return Scaffold(
      backgroundColor: const Color(0xFF060409),
      body: LayoutBuilder(
        builder: (context, constraints) {
          TapDownDetails? lastDoubleTapDown;
          return Stack(
            fit: StackFit.expand,
            children: [
              // Subtle mood glow aura (kept pitch-dark for night-driving safety)
              DecoratedBox(
                decoration: BoxDecoration(
                  gradient: RadialGradient(
                    center: const Alignment(0, -0.15),
                    radius: 1.05,
                    colors: [
                      pal.accent.withValues(alpha: 0.16),
                      const Color(0xFF060409),
                    ],
                  ),
                ),
              ),

              // Full-screen blind gesture zone
              GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: _handleSingleTap,
                onDoubleTapDown: (d) => lastDoubleTapDown = d,
                onDoubleTap: () {
                  if (lastDoubleTapDown != null) {
                    _handleDoubleTap(lastDoubleTapDown!, constraints.maxWidth);
                  }
                },
                onHorizontalDragStart: (_) => _dragDx = 0,
                onHorizontalDragUpdate: (d) => _dragDx += d.delta.dx,
                onHorizontalDragEnd: (d) {
                  final vx = d.primaryVelocity ?? 0;
                  if (_dragDx < -65 || vx < -420) {
                    p.playNext();
                    _flashHud(Icons.skip_next_rounded, 'Next Track');
                  } else if (_dragDx > 65 || vx > 420) {
                    p.playPrevious();
                    _flashHud(Icons.skip_previous_rounded, 'Previous Track');
                  }
                  _dragDx = 0;
                },
                child: SafeArea(
                  child: Column(
                    children: [
                      // Top minimal header
                      Padding(
                        padding: const EdgeInsets.fromLTRB(16, 10, 12, 8),
                        child: Row(
                          children: [
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                              decoration: BoxDecoration(
                                color: pal.accent.withValues(alpha: 0.18),
                                borderRadius: BorderRadius.circular(99),
                                border: Border.all(color: pal.accent.withValues(alpha: 0.45)),
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(Icons.directions_car_rounded, size: 15, color: pal.lit),
                                  const SizedBox(width: 6),
                                  const Text(
                                    'DRIVING MODE',
                                    style: TextStyle(
                                      fontSize: 11,
                                      fontWeight: FontWeight.w800,
                                      letterSpacing: 1.0,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                            const Spacer(),
                            ChoiceChip(
                              label: const Text('Auto-DJ', style: TextStyle(fontSize: 12)),
                              avatar: const Icon(Icons.radio_rounded, size: 15),
                              selected: p.autoDj,
                              onSelected: (_) => p.toggleAutoDj(),
                            ),
                            const SizedBox(width: 8),
                            IconButton.filledTonal(
                              tooltip: 'Exit Driving Mode',
                              onPressed: () => Navigator.of(context).pop(),
                              icon: const Icon(Icons.close_rounded, size: 22),
                            ),
                          ],
                        ),
                      ),

                      // Giant centered live 2-line karaoke readout (50fps isolated rebuild!)
                      Expanded(
                        child: Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 24),
                          child: ValueListenableBuilder<int>(
                            valueListenable: p.deckNowMsNotifier,
                            builder: (context, nowMs, _) {
                              if (song == null) {
                                return const Center(
                                  child: Text(
                                    'No song loaded',
                                    style: TextStyle(fontSize: 24, color: Colors.white54),
                                  ),
                                );
                              }
                              if (cues.isEmpty) {
                                return Center(
                                  child: Text(
                                    song.title,
                                    textAlign: TextAlign.center,
                                    style: const TextStyle(
                                      fontSize: 30,
                                      fontWeight: FontWeight.w800,
                                    ),
                                  ),
                                );
                              }

                              final loc = findActiveCueIndex(cues, nowMs);
                              final activeIdx = loc.activeIdx;
                              final nextIdx = loc.nextIdx;
                              final activeCue = activeIdx >= 0 ? cues[activeIdx] : null;
                              final upcomingIdx = activeIdx >= 0
                                  ? (activeIdx + 1 < cues.length ? activeIdx + 1 : -1)
                                  : nextIdx;
                              final upcomingCue = upcomingIdx >= 0 ? cues[upcomingIdx] : null;

                              final primaryText = activeCue != null
                                  ? song.resolveTrackText(activeCue, p.primaryTrack)
                                  : '';
                              final nextText = upcomingCue != null
                                  ? song.resolveTrackText(upcomingCue, p.primaryTrack)
                                  : '';
                              final nextCueStartMs = (activeIdx >= 0 && activeIdx + 1 < cues.length)
                                  ? cues[activeIdx + 1].startMs
                                  : null;

                              return Column(
                                mainAxisAlignment: MainAxisAlignment.center,
                                children: [
                                  if (activeCue != null)
                                    KaraokeLine(
                                      schedule: buildWordSchedule(
                                        cue: activeCue,
                                        displayText: primaryText,
                                        isOriginalTrack: p.primaryTrack == 'original',
                                        nextCueStartMs: nextCueStartMs,
                                        songPace: pace,
                                      ),
                                      nowMs: nowMs,
                                      isActive: true,
                                      isPast: false,
                                      fontSize: 32,
                                      inactiveFontSize: 28,
                                      textAlign: TextAlign.center,
                                      litColor: pal.lit,
                                      glowColor: pal.accent,
                                      upcomingColor: Colors.white.withValues(alpha: 0.45),
                                      pastColor: Colors.white.withValues(alpha: 0.45),
                                    )
                                  else
                                    Text(
                                      '♪  ·  ·  ·',
                                      style: TextStyle(
                                        fontSize: 30,
                                        fontWeight: FontWeight.w800,
                                        color: pal.lit.withValues(alpha: 0.72),
                                      ),
                                    ),
                                  const SizedBox(height: 24),
                                  if (nextText.isNotEmpty)
                                    Text(
                                      nextText,
                                      textAlign: TextAlign.center,
                                      maxLines: 2,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(
                                        fontSize: 19,
                                        fontWeight: FontWeight.w600,
                                        color: Colors.white.withValues(alpha: 0.42),
                                        height: 1.35,
                                      ),
                                    ),
                                ],
                              );
                            },
                          ),
                        ),
                      ),

                      // Gesture hint strip + oversized thumb-safe bottom bar
                      Padding(
                        padding: const EdgeInsets.fromLTRB(20, 0, 20, 18),
                        child: Column(
                          children: [
                            Text(
                              'Tap anywhere: Play/Pause · Swipe: Next/Prev · Double-tap sides: ±10s',
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                fontSize: 11,
                                color: Colors.white.withValues(alpha: 0.42),
                              ),
                            ),
                            const SizedBox(height: 14),
                            if (song != null) ...[
                              Text(
                                song.title,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontSize: 18,
                                  fontWeight: FontWeight.w800,
                                ),
                              ),
                              if (song.artist.isNotEmpty)
                                Text(
                                  song.artist,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(fontSize: 13, color: Colors.white60),
                                ),
                              const SizedBox(height: 14),
                            ],
                            Row(
                              mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                              children: [
                                IconButton.filledTonal(
                                  iconSize: 34,
                                  padding: const EdgeInsets.all(16),
                                  onPressed: () {
                                    p.playPrevious();
                                    _flashHud(Icons.skip_previous_rounded, 'Previous');
                                  },
                                  icon: const Icon(Icons.skip_previous_rounded),
                                ),
                                FilledButton(
                                  onPressed: _handleSingleTap,
                                  style: FilledButton.styleFrom(
                                    backgroundColor: pal.accent,
                                    foregroundColor: Colors.black,
                                    shape: const CircleBorder(),
                                    padding: const EdgeInsets.all(24),
                                  ),
                                  child: Icon(
                                    p.isPlaying ? Icons.pause_rounded : Icons.play_arrow_rounded,
                                    size: 40,
                                  ),
                                ),
                                IconButton.filledTonal(
                                  iconSize: 34,
                                  padding: const EdgeInsets.all(16),
                                  onPressed: () {
                                    p.playNext();
                                    _flashHud(Icons.skip_next_rounded, 'Next');
                                  },
                                  icon: const Icon(Icons.skip_next_rounded),
                                ),
                              ],
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ),

              // Center translucent gesture feedback HUD
              if (_hudIcon != null && _hudLabel != null)
                IgnorePointer(
                  child: Center(
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 26, vertical: 20),
                      decoration: BoxDecoration(
                        color: Colors.black.withValues(alpha: 0.78),
                        borderRadius: BorderRadius.circular(24),
                        border: Border.all(color: pal.accent.withValues(alpha: 0.5)),
                      ),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(_hudIcon, size: 46, color: pal.lit),
                          const SizedBox(height: 8),
                          Text(
                            _hudLabel!,
                            style: const TextStyle(
                              fontSize: 16,
                              fontWeight: FontWeight.w800,
                              color: Colors.white,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
            ],
          );
        },
      ),
    );
  }
}
