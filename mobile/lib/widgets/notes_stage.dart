import 'package:flutter/material.dart';
import '../models/song.dart';

const Map<String, int> _pitchClassSemitone = {
  'C': 0,
  'C#': 1,
  'Db': 1,
  'D': 2,
  'D#': 3,
  'Eb': 3,
  'E': 4,
  'F': 5,
  'F#': 6,
  'Gb': 6,
  'G': 7,
  'G#': 8,
  'Ab': 8,
  'A': 9,
  'A#': 10,
  'Bb': 10,
  'B': 11,
};

int pitchToMidi(String noteName) {
  final clean = noteName.trim().replaceAll('♯', '#').replaceAll('♭', 'b');
  final m = RegExp(r'^([A-Ga-g][#b]?)([0-8])?$').firstMatch(clean);
  if (m == null) return 60;
  final rawPc = m.group(1)!;
  final pc = rawPc[0].toUpperCase() + rawPc.substring(1);
  final semi = _pitchClassSemitone[pc] ?? 0;
  final oct = m.group(2) != null ? int.tryParse(m.group(2)!) ?? 4 : 4;
  return (oct + 1) * 12 + semi;
}

class _PitchContourRow extends StatelessWidget {
  final List<String> notes;
  final double progress;
  final bool isActive;
  final SongPalette pal;
  final bool compact;

  const _PitchContourRow({
    required this.notes,
    required this.progress,
    required this.isActive,
    required this.pal,
    this.compact = false,
  });

  @override
  Widget build(BuildContext context) {
    if (notes.isEmpty) return const SizedBox.shrink();
    final midis = notes.map(pitchToMidi).toList();
    var minM = midis.first;
    var maxM = midis.first;
    for (final v in midis) {
      if (v < minM) minM = v;
      if (v > maxM) maxM = v;
    }
    final span = (maxM - minM) < 4 ? 4 : (maxM - minM);

    return Wrap(
      spacing: compact ? 4 : 6,
      runSpacing: compact ? 4 : 6,
      children: [
        for (var i = 0; i < notes.length; i++)
          Builder(
            builder: (_) {
              final segStart = i / notes.length;
              final segEnd = (i + 1) / notes.length;
              final isCurrent =
                  isActive && progress >= segStart && progress < segEnd;
              final isLit = isActive && progress >= segEnd;
              final frac =
                  (0.28 + ((midis[i] - minM) / span) * 0.72).clamp(0.25, 1.0);
              final barH = compact ? 15.0 : 22.0;

              return AnimatedContainer(
                duration: const Duration(milliseconds: 120),
                padding: EdgeInsets.symmetric(
                  horizontal: compact ? 6 : 8,
                  vertical: compact ? 3 : 5,
                ),
                decoration: BoxDecoration(
                  color: isCurrent
                      ? pal.accent
                      : isLit
                          ? pal.accent.withValues(alpha: 0.22)
                          : Colors.white.withValues(alpha: 0.06),
                  borderRadius: BorderRadius.circular(compact ? 8 : 10),
                  border: Border.all(
                    color: isCurrent
                        ? Colors.white
                        : isLit
                            ? pal.accent.withValues(alpha: 0.55)
                            : Colors.white.withValues(alpha: 0.12),
                  ),
                ),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: compact ? 4.5 : 6,
                      height: barH,
                      alignment: Alignment.bottomCenter,
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.12),
                        borderRadius: BorderRadius.circular(99),
                      ),
                      child: Container(
                        width: double.infinity,
                        height: barH * frac,
                        decoration: BoxDecoration(
                          color: isCurrent
                              ? const Color(0xFF120814)
                              : isLit
                                  ? pal.lit
                                  : Colors.white54,
                          borderRadius: BorderRadius.circular(99),
                        ),
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      notes[i],
                      style: TextStyle(
                        fontSize: compact ? 10 : 11.5,
                        fontWeight: FontWeight.w800,
                        fontFamily: 'monospace',
                        color: isCurrent
                            ? const Color(0xFF120814)
                            : isLit
                                ? pal.lit
                                : Colors.white70,
                      ),
                    ),
                  ],
                ),
              );
            },
          ),
      ],
    );
  }
}

/// Compact pinned live chord + melody strip shown above lyrics in "Both" mode.
class NotesStageStrip extends StatelessWidget {
  final SongRecord song;
  final int nowMs;
  final SongPalette pal;
  final bool busyNotes;
  final bool canGenerate;
  final void Function(int startMs)? onSeekMs;
  final VoidCallback? onGenerateNotes;

  const NotesStageStrip({
    super.key,
    required this.song,
    required this.nowMs,
    required this.pal,
    this.busyNotes = false,
    this.canGenerate = false,
    this.onSeekMs,
    this.onGenerateNotes,
  });

  @override
  Widget build(BuildContext context) {
    final notes = song.noteCues;
    if (notes.isEmpty) {
      return Container(
        margin: const EdgeInsets.fromLTRB(14, 2, 14, 6),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        decoration: BoxDecoration(
          color: Colors.white.withValues(alpha: 0.05),
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: Colors.white12),
        ),
        child: Row(
          children: [
            Icon(Icons.music_note_rounded, size: 16, color: pal.accent),
            const SizedBox(width: 8),
            const Expanded(
              child: Text(
                'No AI musical notes yet',
                style: TextStyle(fontSize: 12, color: Color(0xBBFFE0F0)),
              ),
            ),
            if (canGenerate && onGenerateNotes != null)
              FilledButton.tonalIcon(
                onPressed: busyNotes ? null : onGenerateNotes,
                icon: busyNotes
                    ? const SizedBox(
                        width: 12,
                        height: 12,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.auto_awesome_rounded, size: 14),
                label: Text(
                  busyNotes ? 'Extracting…' : 'Generate Notes',
                  style: const TextStyle(fontSize: 11.5),
                ),
                style: FilledButton.styleFrom(
                  visualDensity: VisualDensity.compact,
                ),
              ),
          ],
        ),
      );
    }

    final idxInfo = findActiveNoteIndex(notes, nowMs);
    final active = idxInfo.activeIdx >= 0 ? notes[idxInfo.activeIdx] : null;
    final next = idxInfo.nextIdx >= 0 ? notes[idxInfo.nextIdx] : null;
    final display = active ?? next ?? notes.first;
    final dur = (display.endMs - display.startMs).clamp(250, 600000);
    final progress =
        active != null ? ((nowMs - active.startMs) / dur).clamp(0.0, 1.0) : 0.0;

    return GestureDetector(
      onTap: () => onSeekMs?.call(display.startMs),
      child: Container(
        margin: const EdgeInsets.fromLTRB(14, 2, 14, 6),
        padding: const EdgeInsets.fromLTRB(12, 9, 12, 9),
        decoration: BoxDecoration(
          gradient: active != null
              ? LinearGradient(
                  colors: [
                    pal.orb1.withValues(alpha: 0.16),
                    pal.orb2.withValues(alpha: 0.16),
                  ],
                )
              : null,
          color: active == null ? Colors.white.withValues(alpha: 0.05) : null,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(
            color: active != null
                ? pal.accent.withValues(alpha: 0.45)
                : Colors.white12,
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                if (display.chord.isNotEmpty)
                  Container(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                    decoration: BoxDecoration(
                      color: pal.accent.withValues(alpha: 0.22),
                      borderRadius: BorderRadius.circular(7),
                      border:
                          Border.all(color: pal.accent.withValues(alpha: 0.45)),
                    ),
                    child: Text(
                      display.chord,
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w900,
                        fontFamily: 'monospace',
                        color: pal.lit,
                      ),
                    ),
                  ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '${display.instrument}${song.musicalKey.isNotEmpty ? ' · ${song.musicalKey}' : ''}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 11.5,
                      fontWeight: FontWeight.w700,
                      color: Color(0xCCFFE0F0),
                    ),
                  ),
                ),
                if (next != null && next != display && next.chord.isNotEmpty)
                  Text(
                    'Next: ${next.chord}',
                    style: TextStyle(
                      fontSize: 11,
                      fontWeight: FontWeight.w700,
                      color: pal.lit.withValues(alpha: 0.8),
                    ),
                  ),
              ],
            ),
            if (display.notes.isNotEmpty) ...[
              const SizedBox(height: 6),
              _PitchContourRow(
                notes: display.notes,
                progress: progress,
                isActive: active != null,
                pal: pal,
                compact: true,
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// Full scrolling synced Musical Notes Stage (used in Notes mode & auto-activated for Instrumentals).
class NotesStageFull extends StatefulWidget {
  final SongRecord song;
  final int nowMs;
  final SongPalette pal;
  final bool busySync;
  final bool busyNotes;
  final bool canGenerate;
  final void Function(int startMs)? onSeekMs;
  final VoidCallback? onGenerateNotes;
  final VoidCallback? onRunAiSync;

  const NotesStageFull({
    super.key,
    required this.song,
    required this.nowMs,
    required this.pal,
    this.busySync = false,
    this.busyNotes = false,
    this.canGenerate = false,
    this.onSeekMs,
    this.onGenerateNotes,
    this.onRunAiSync,
  });

  @override
  State<NotesStageFull> createState() => _NotesStageFullState();
}

class _NotesStageFullState extends State<NotesStageFull> {
  final ScrollController _scroll = ScrollController();
  final Map<int, GlobalKey> _itemKeys = {};
  int _lastScrolledIdx = -99;
  String _lastSongId = '';
  DateTime _userScrollUntil = DateTime.fromMillisecondsSinceEpoch(0);

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  void _maybeAutoScroll(int targetIdx) {
    if (targetIdx < 0 || targetIdx == _lastScrolledIdx) return;
    if (DateTime.now().isBefore(_userScrollUntil)) return;
    _lastScrolledIdx = targetIdx;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final key = _itemKeys[targetIdx];
      final ctx = key?.currentContext;
      if (ctx != null) {
        Scrollable.ensureVisible(
          ctx,
          alignment: 0.42,
          duration: const Duration(milliseconds: 280),
          curve: Curves.easeOutCubic,
        );
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final song = widget.song;
    final pal = widget.pal;
    final notes = song.noteCues;

    if (_lastSongId != song.id) {
      _lastSongId = song.id;
      _lastScrolledIdx = -99;
      _itemKeys.clear();
    }

    if (notes.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.music_note_rounded, size: 48, color: pal.accent),
              const SizedBox(height: 12),
              Text(
                song.isInstrumental
                    ? 'Instrumental Track — Ready for AI Notes'
                    : 'No AI musical notes yet',
                style: const TextStyle(
                  fontSize: 15.5,
                  fontWeight: FontWeight.w800,
                  color: Color(0xEEFFE0F0),
                ),
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 6),
              const Text(
                'Gemini AI listens directly to the audio to extract synced melody notes, chords, instruments & key.',
                style: TextStyle(fontSize: 12.5, color: Color(0x88FFE0F0)),
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 18),
              Wrap(
                spacing: 10,
                runSpacing: 8,
                alignment: WrapAlignment.center,
                children: [
                  if (widget.canGenerate && widget.onGenerateNotes != null)
                    FilledButton.icon(
                      onPressed: (widget.busyNotes || widget.busySync)
                          ? null
                          : widget.onGenerateNotes,
                      icon: widget.busyNotes
                          ? const SizedBox(
                              width: 15,
                              height: 15,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : const Icon(Icons.music_note_rounded, size: 17),
                      label: Text(
                        widget.busyNotes
                            ? 'AI Extracting Notes…'
                            : 'Generate Musical Notes (AI)',
                      ),
                    ),
                  if (widget.canGenerate && widget.onRunAiSync != null)
                    OutlinedButton.icon(
                      onPressed: (widget.busySync || widget.busyNotes)
                          ? null
                          : widget.onRunAiSync,
                      icon: widget.busySync
                          ? const SizedBox(
                              width: 15,
                              height: 15,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : const Icon(Icons.auto_awesome_rounded, size: 17),
                      label: Text(
                        widget.busySync
                            ? 'AI Analyzing…'
                            : 'AI Full Scan (Lyrics + Notes)',
                      ),
                    ),
                ],
              ),
            ],
          ),
        ),
      );
    }

    final idxInfo = findActiveNoteIndex(notes, widget.nowMs);
    final targetIdx = idxInfo.activeIdx >= 0
        ? idxInfo.activeIdx
        : (idxInfo.nextIdx > 0 ? idxInfo.nextIdx - 1 : idxInfo.nextIdx);
    _maybeAutoScroll(targetIdx);

    return Column(
      children: [
        // Key / BPM / Instrumental Header
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 2, 14, 6),
          child: Row(
            children: [
              Expanded(
                child: Wrap(
                  spacing: 6,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    if (song.isInstrumental)
                      Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 8, vertical: 3),
                        decoration: BoxDecoration(
                          color: const Color(0x3310B981),
                          borderRadius: BorderRadius.circular(99),
                          border: Border.all(color: const Color(0x6610B981)),
                        ),
                        child: const Text(
                          'Instrumental · Notes Only',
                          style: TextStyle(
                            fontSize: 10.5,
                            fontWeight: FontWeight.w800,
                            color: Color(0xFF6EE7B7),
                          ),
                        ),
                      ),
                    if (song.musicalKey.isNotEmpty)
                      Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 8, vertical: 3),
                        decoration: BoxDecoration(
                          color: Colors.white.withValues(alpha: 0.08),
                          borderRadius: BorderRadius.circular(99),
                        ),
                        child: Text(
                          'Key: ${song.musicalKey}',
                          style: const TextStyle(
                              fontSize: 10.5, fontWeight: FontWeight.w700),
                        ),
                      ),
                    if (song.bpm != null)
                      Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 8, vertical: 3),
                        decoration: BoxDecoration(
                          color: Colors.white.withValues(alpha: 0.08),
                          borderRadius: BorderRadius.circular(99),
                        ),
                        child: Text(
                          '${song.bpm} BPM',
                          style: const TextStyle(
                              fontSize: 10.5, fontWeight: FontWeight.w700),
                        ),
                      ),
                  ],
                ),
              ),
              if (widget.canGenerate && widget.onGenerateNotes != null)
                IconButton(
                  tooltip: 'Regenerate AI Musical Notes',
                  onPressed: widget.busyNotes ? null : widget.onGenerateNotes,
                  icon: widget.busyNotes
                      ? const SizedBox(
                          width: 15,
                          height: 15,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : Icon(Icons.refresh_rounded, size: 19, color: pal.lit),
                  visualDensity: VisualDensity.compact,
                ),
            ],
          ),
        ),
        Expanded(
          child: NotificationListener<UserScrollNotification>(
            onNotification: (_) {
              _userScrollUntil =
                  DateTime.now().add(const Duration(seconds: 4));
              return false;
            },
            child: ListView.builder(
              controller: _scroll,
              padding: const EdgeInsets.fromLTRB(14, 16, 14, 120),
              itemCount: notes.length,
              itemBuilder: (_, idx) {
                final nc = notes[idx];
                final prevSec = idx > 0 ? notes[idx - 1].section : '';
                final showSec = nc.section.isNotEmpty && nc.section != prevSec;
                final isActive = idx == idxInfo.activeIdx;
                final isPast = idxInfo.activeIdx >= 0
                    ? idx < idxInfo.activeIdx
                    : widget.nowMs > nc.endMs;
                final dur = (nc.endMs - nc.startMs).clamp(250, 600000);
                final progress = isActive
                    ? ((widget.nowMs - nc.startMs) / dur).clamp(0.0, 1.0)
                    : (isPast ? 1.0 : 0.0);
                final key = _itemKeys.putIfAbsent(idx, () => GlobalKey());

                return Column(
                  key: key,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (showSec)
                      Padding(
                        padding: const EdgeInsets.only(top: 10, bottom: 6),
                        child: Row(
                          children: [
                            Container(
                              padding: const EdgeInsets.symmetric(
                                  horizontal: 9, vertical: 3),
                              decoration: BoxDecoration(
                                color: pal.accent.withValues(alpha: 0.16),
                                borderRadius: BorderRadius.circular(99),
                              ),
                              child: Text(
                                nc.section.toUpperCase(),
                                style: TextStyle(
                                  fontSize: 10,
                                  fontWeight: FontWeight.w900,
                                  letterSpacing: 0.8,
                                  color: pal.lit,
                                ),
                              ),
                            ),
                            const SizedBox(width: 8),
                            const Expanded(
                              child: Divider(color: Color(0x22FFFFFF)),
                            ),
                          ],
                        ),
                      ),
                    GestureDetector(
                      onTap: () => widget.onSeekMs?.call(nc.startMs),
                      child: AnimatedOpacity(
                        duration: const Duration(milliseconds: 180),
                        opacity: isActive ? 1.0 : (isPast ? 0.45 : 0.72),
                        child: AnimatedContainer(
                          duration: const Duration(milliseconds: 180),
                          margin: const EdgeInsets.only(bottom: 10),
                          padding: const EdgeInsets.all(13),
                          decoration: BoxDecoration(
                            gradient: isActive
                                ? LinearGradient(
                                    colors: [
                                      pal.orb1.withValues(alpha: 0.2),
                                      pal.orb2.withValues(alpha: 0.2),
                                    ],
                                  )
                                : null,
                            color: isActive
                                ? null
                                : Colors.white.withValues(alpha: 0.045),
                            borderRadius: BorderRadius.circular(16),
                            border: Border.all(
                              color: isActive
                                  ? pal.accent
                                  : Colors.white.withValues(alpha: 0.09),
                              width: isActive ? 1.4 : 1.0,
                            ),
                          ),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  Text(
                                    formatDuration(nc.startMs / 1000.0),
                                    style: const TextStyle(
                                      fontSize: 11,
                                      fontFamily: 'monospace',
                                      color: Color(0x88FFE0F0),
                                    ),
                                  ),
                                  const SizedBox(width: 8),
                                  if (nc.chord.isNotEmpty) ...[
                                    Container(
                                      padding: const EdgeInsets.symmetric(
                                          horizontal: 8, vertical: 2),
                                      decoration: BoxDecoration(
                                        color:
                                            pal.accent.withValues(alpha: 0.22),
                                        borderRadius: BorderRadius.circular(7),
                                        border: Border.all(
                                          color: pal.accent
                                              .withValues(alpha: 0.45),
                                        ),
                                      ),
                                      child: Text(
                                        nc.chord,
                                        style: TextStyle(
                                          fontSize: 13,
                                          fontWeight: FontWeight.w900,
                                          fontFamily: 'monospace',
                                          color: pal.lit,
                                        ),
                                      ),
                                    ),
                                    const SizedBox(width: 8),
                                  ],
                                  Expanded(
                                    child: Text(
                                      nc.instrument,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(
                                        fontSize: 12,
                                        fontWeight: FontWeight.w700,
                                        color: Color(0xCCFFE0F0),
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                              if (nc.motif.isNotEmpty) ...[
                                const SizedBox(height: 4),
                                Text(
                                  nc.motif,
                                  style: const TextStyle(
                                    fontSize: 11.5,
                                    fontStyle: FontStyle.italic,
                                    color: Color(0x99FFE0F0),
                                  ),
                                ),
                              ],
                              if (nc.notes.isNotEmpty) ...[
                                const SizedBox(height: 9),
                                _PitchContourRow(
                                  notes: nc.notes,
                                  progress: progress,
                                  isActive: isActive,
                                  pal: pal,
                                ),
                              ],
                            ],
                          ),
                        ),
                      ),
                    ),
                  ],
                );
              },
            ),
          ),
        ),
      ],
    );
  }
}
