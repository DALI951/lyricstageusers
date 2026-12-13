import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/services/karaoke_schedule.dart';
import 'package:lyricstage_mobile/widgets/karaoke_line.dart';

/// Widget-level guard: the karaoke line must render the full lyric and expose
/// the sung words with the lit colour while the line is active.
void main() {
  final schedule = buildWordSchedule(
    cue: const LyricCue(
      id: 0,
      text: 'I woke up in the glow',
      startMs: 0,
      endMs: 4000,
      vocalStartMs: 0,
      vocalEndMs: 4000,
    ),
    displayText: 'I woke up in the glow',
  );

  testWidgets('renders every word of an active line', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: KaraokeLine(
            schedule: schedule,
            nowMs: 2000,
            isActive: true,
            isPast: false,
            fontSize: 20,
            litColor: const Color(0xFFFFB3DB),
            glowColor: const Color(0xFFFF8CC6),
          ),
        ),
      ),
    );
    expect(find.byType(RichText), findsWidgets);

    final rich = tester.widget<RichText>(find.byType(RichText).last);
    final spans = (rich.text as TextSpan).children ?? const <InlineSpan>[];
    expect(spans.length, schedule.totalWords);
    final joined = spans.whereType<TextSpan>().map((s) => s.text).join();
    expect(joined, 'I woke up in the glow');
    final litColors = spans
        .whereType<TextSpan>()
        .where((s) => s.style?.color == const Color(0xFFFFB3DB))
        .length;
    expect(litColors, greaterThan(0), reason: 'some words must be lit at 2s');
  });

  testWidgets('lit words grow monotonically across the line (left-to-right)',
      (tester) async {
    const lit = Color(0xFFFFB3DB);
    final counts = <int>[];
    for (final t in [0, 1000, 2000, 3000, 4000]) {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: KaraokeLine(
              schedule: schedule,
              nowMs: t,
              isActive: true,
              isPast: false,
              fontSize: 20,
              litColor: lit,
              glowColor: const Color(0xFFFF8CC6),
            ),
          ),
        ),
      );
      final rich = tester.widget<RichText>(find.byType(RichText).last);
      final spans = (rich.text as TextSpan).children ?? const <InlineSpan>[];
      counts.add(spans
          .whereType<TextSpan>()
          .where((s) => (s.style?.color == lit))
          .length);
    }
    for (var i = 1; i < counts.length; i++) {
      expect(counts[i], greaterThanOrEqualTo(counts[i - 1]),
          reason: 'row t=${i * 1000}ms must not un-light words');
    }
    expect(counts.first, 0, reason: 'nothing is lit before the line starts');
    expect(counts.last, schedule.totalWords,
        reason: 'every word is lit once the line is over');
  });

  testWidgets('upcoming lines render plain, without spans', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: KaraokeLine(
            schedule: schedule,
            nowMs: 0,
            isActive: false,
            isPast: false,
            fontSize: 20,
            litColor: const Color(0xFFFFB3DB),
            glowColor: const Color(0xFFFF8CC6),
          ),
        ),
      ),
    );
    expect(find.text('I woke up in the glow'), findsOneWidget);
  });
}
