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

  testWidgets('with half-viewport padding, even line 0 and the last line sit in the middle',
      (tester) async {
    final c = ScrollController();
    addTearDown(c.dispose);
    final scroll = LyricAutoScroller(c);
    const viewportH = 400.0;
    const halfPad = viewportH * 0.44;

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            height: viewportH,
            child: ListView.builder(
              controller: c,
              padding: const EdgeInsets.symmetric(vertical: halfPad),
              itemCount: 40,
              itemBuilder: (context, i) => SizedBox(
                key: scroll.keyFor('song-pad', i),
                height: i.isEven ? 54 : 112, // variable wrapped line heights
                child: Center(child: Text('padded line $i')),
              ),
            ),
          ),
        ),
      ),
    );

    // Line 0 (first line of song) sits in the middle band, NOT pinned to top edge!
    scroll.focus(0, animate: false, topPadding: halfPad);
    await tester.pumpAndSettle();
    final firstRel = tester.getRect(find.text('padded line 0')).center.dy / viewportH;
    expect(firstRel, greaterThan(0.32),
        reason: 'first lyric line must sit in the middle, not the top edge');
    expect(firstRel, lessThan(0.68));

    // Jumping far ahead with variable row heights converges right into the middle!
    scroll.focus(35, animate: false, topPadding: halfPad);
    await tester.pumpAndSettle();
    final farRel = tester.getRect(find.text('padded line 35')).center.dy / viewportH;
    expect(farRel, greaterThan(0.30));
    expect(farRel, lessThan(0.70));

    // Very last line also lands in the middle band!
    scroll.focus(39, animate: false, topPadding: halfPad);
    await tester.pumpAndSettle();
    final lastRel = tester.getRect(find.text('padded line 39')).center.dy / viewportH;
    expect(lastRel, greaterThan(0.30));
    expect(lastRel, lessThan(0.70));
  });

  testWidgets('manual user scroll pauses auto-focus until cleared or forced',
      (tester) async {
    final c = ScrollController();
    addTearDown(c.dispose);
    final scroll = LyricAutoScroller(c);

    await tester.pumpWidget(harness(c, scroll));
    scroll.focus(10, animate: false);
    await tester.pumpAndSettle();
    final lockedOffset = c.offset;

    scroll.notifyUserScroll(lock: const Duration(seconds: 5));
    expect(scroll.isUserScrolling, isTrue);

    // Normal focus respects the user's thumb
    scroll.focus(25, animate: false);
    await tester.pumpAndSettle();
    expect(c.offset, closeTo(lockedOffset, 1.0));

    // Forced focus (e.g. tapping "Sync to live line") snaps straight to middle
    scroll.clearUserScrollLock();
    scroll.focus(25, animate: false, force: true);
    await tester.pumpAndSettle();
    final rel = tester.getRect(find.text('line 25')).center.dy / 400.0;
    expect(rel, greaterThan(0.30));
    expect(rel, lessThan(0.70));
  });
}
