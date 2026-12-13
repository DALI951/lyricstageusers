import 'package:flutter/material.dart';
import '../services/karaoke_schedule.dart';

/// Word-by-word karaoke renderer — the Flutter twin of the PC `KaraokeLine.jsx`.
///
/// Every word lights up the moment it is sung (instead of the old behaviour of
/// only highlighting songs that happened to have Gemini word timestamps), which
/// is what the phone was missing compared to the PC app.
class KaraokeLine extends StatelessWidget {
  final KaraokeSchedule schedule;
  final int nowMs;
  final bool isActive;
  final bool isPast;
  final double fontSize;
  final Color litColor;
  final Color glowColor;
  final Color upcomingColor;
  final Color pastColor;

  const KaraokeLine({
    super.key,
    required this.schedule,
    required this.nowMs,
    required this.isActive,
    required this.isPast,
    required this.fontSize,
    required this.litColor,
    required this.glowColor,
    this.upcomingColor = const Color(0x6BFFFFFF),
    this.pastColor = const Color(0x75FFFFFF),
  });

  @override
  Widget build(BuildContext context) {
    final baseSize = isActive ? fontSize : fontSize * 0.83;
    final weight = isActive ? FontWeight.w800 : FontWeight.w600;

    if (schedule.isEmpty) {
      return const SizedBox.shrink();
    }

    // Non-active lines stay cheap: plain text, no per-frame span maths.
    if (!isActive) {
      final body = schedule.text.isNotEmpty
          ? schedule.text
          : schedule.lines.map((l) => l.map((w) => w.text).join(' ')).join('\n');
      return Text(
        body,
        style: TextStyle(
          fontSize: baseSize,
          fontWeight: weight,
          height: 1.32,
          color: isPast ? pastColor : upcomingColor,
        ),
      );
    }

    final spans = <TextSpan>[];
    final lines = schedule.lines;
    for (var li = 0; li < lines.length; li++) {
      final lineWords = lines[li];
      // CJK lines are tokenized per character, so they must not gain spaces.
      final noSpace = lineWords.length > 1 &&
          lineWords.every((w) => w.text.runes.length == 1);
      for (var wi = 0; wi < lineWords.length; wi++) {
        final w = lineWords[wi];
        final st = getWordState(w, nowMs);
        final p = st.progress;
        final color = p <= 0
            ? upcomingColor
            : p >= 1
                ? litColor
                : Color.lerp(upcomingColor, litColor, p)!;
        final isLast = wi + 1 == lineWords.length;
        spans.add(TextSpan(
          text: isLast ? w.text : (noSpace ? w.text : '${w.text} '),
          style: TextStyle(
            color: color,
            shadows: p > 0
                ? [
                    Shadow(
                      color: glowColor.withValues(alpha: 0.35 + 0.45 * p),
                      blurRadius: 6 + 10 * p,
                    ),
                  ]
                : null,
          ),
        ));
      }
      if (li + 1 < lines.length) spans.add(const TextSpan(text: '\n'));
    }

    return RichText(
      text: TextSpan(
        style: TextStyle(
          fontSize: baseSize,
          fontWeight: weight,
          height: 1.32,
        ),
        children: spans,
      ),
    );
  }
}
