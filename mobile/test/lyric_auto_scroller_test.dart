import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/widgets/lyric_auto_scroller.dart';

/// Regression suite for "the sung line sits at the top where I can't see it".
///
/// The lyric list used to scroll to a fixed guess, which parked the active line
/// at the top edge. It must land in the middle of the viewport.
void main() {
  Widget harness(ScrollController c, LyricAutoScroller scroll) {
    return MaterialApp(
      home: Scaffold(
        body: SizedBox(
          height: 400,
          child: ListView.builder(
            controller: c,
            itemCount: 60,
            itemBuilder: (context, i) => SizedBox(
              key: scroll.keyFor('song-a', i),
              height: 62,
              child: Text('line $i'),
            ),
          ),
        ),
      ),
    );
  }

  testWidgets('centres the active line instead of pinning it to the top',
      (tester) async {
    final c = ScrollController();
    addTearDown(c.dispose);
    final scroll = LyricAutoScroller(c);

    await tester.pumpWidget(harness(c, scroll));
    scroll.focus(12);
    await tester.pumpAndSettle();

    final box = tester.getRect(find.text('line 12'));
    const viewportTop = 0.0;
    const viewportHeight = 400.0;
    final relative =
        (box.center.dy - viewportTop) / viewportHeight;
    expect(relative, greaterThan(0.25),
        reason: 'active line must not hug the top edge');
    expect(relative, lessThan(0.75),
        reason: 'active line must stay in the middle band of the viewport');
  });

  testWidgets('jumping far ahead still centres the target (lazy list)',
      (tester) async {
    final c = ScrollController();
    addTearDown(c.dispose);
    final scroll = LyricAutoScroller(c);

    await tester.pumpWidget(harness(c, scroll));
    scroll.focus(40);
    await tester.pumpAndSettle();

    final relative =
        (tester.getRect(find.text('line 40')).center.dy) / 400.0;
    expect(relative, greaterThan(0.2));
    expect(relative, lessThan(0.8));
  });

  testWidgets('a new song re-focuses the same cue index', (tester) async {
    final c = ScrollController();
    addTearDown(c.dispose);
    final scroll = LyricAutoScroller(c);

    await tester.pumpWidget(harness(c, scroll));
    expect(scroll.shouldFocus('song-a', 3), isTrue);
    scroll.focus(3);
    expect(scroll.shouldFocus('song-a', 3), isFalse);
    expect(scroll.shouldFocus('song-b', 3), isTrue,
        reason: 'switching songs must re-centre even on the same index');
  });
}
