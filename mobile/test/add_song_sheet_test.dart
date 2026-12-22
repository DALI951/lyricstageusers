import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/screens/add_song_sheet.dart';
import 'package:lyricstage_mobile/services/library_repo.dart';
import 'package:lyricstage_mobile/services/lyric_parser.dart';
import 'package:lyricstage_mobile/services/sync_manager.dart';

/// Regression suite for "I don't see any way to add a song".
///
/// The add form has to be reachable from a permanent place (the Add tab, which
/// embeds this widget) and every import mode has to be visible at once.
void main() {
  late LibraryRepository repo;
  late SyncManager sync;

  setUp(() {
    repo = LibraryRepository();
    sync = SyncManager(repo);
  });

  Widget harness({ValueNotifier<String?>? incomingShare}) => MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: AddSongSheet(
              repo: repo,
              sync: sync,
              embedded: true,
              incomingShare: incomingShare,
              onImported: (_) {},
            ),
          ),
        ),
      );

  testWidgets('shows all four import modes without scrolling', (tester) async {
    await tester.pumpWidget(harness());
    await tester.pumpAndSettle();

    expect(find.text('Suno link'), findsOneWidget);
    expect(find.text('YouTube link'), findsOneWidget);
    expect(find.text('Paste lyrics'), findsOneWidget);
    expect(find.text('MP3 file'), findsOneWidget);
  });

  testWidgets('"Paste lyrics" really switches to the lyric-block editor',
      (tester) async {
    await tester.pumpWidget(harness());
    await tester.pumpAndSettle();

    await tester.tap(find.text('Paste lyrics'));
    await tester.pumpAndSettle();

    expect(find.text('Song header & lyrics block'), findsOneWidget);
    expect(find.text('Attach audio (optional)'), findsOneWidget);
  });

  testWidgets('"MP3 file" switches to the local-file editor', (tester) async {
    await tester.pumpWidget(harness());
    await tester.pumpAndSettle();

    await tester.tap(find.text('MP3 file'));
    await tester.pumpAndSettle();

    expect(find.text('Choose MP3 / M4A / WAV / FLAC'), findsOneWidget);
  });

  testWidgets('embedded form builds as a plain page (no sheet route needed)',
      (tester) async {
    // The Add tab embeds the form directly in the page, outside any modal
    // route; it must build there without errors.
    await tester.pumpWidget(harness());
    await tester.pumpAndSettle();
    expect(find.byType(AddSongSheet), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  test('detectSongLink extracts YouTube and Suno URLs from wrapped share text',
      () {
    final yt1 = detectSongLink('https://youtu.be/dQw4w9WgXcQ?si=abc123');
    expect(yt1?.kind, 'youtube');
    expect(yt1?.url, 'https://youtu.be/dQw4w9WgXcQ?si=abc123');

    final yt2 = detectSongLink(
      'Check out this song! https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=xyz.',
    );
    expect(yt2?.kind, 'youtube');
    expect(yt2?.url, 'https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=xyz');

    final yt3 = detectSongLink(
      'Cool Song Title\nhttps://www.youtube.com/shorts/abc123XYZ?feature=share',
    );
    expect(yt3?.kind, 'youtube');
    expect(
        yt3?.url, 'https://www.youtube.com/shorts/abc123XYZ?feature=share');

    final suno = detectSongLink('My AI track (https://suno.com/song/1234-5678)');
    expect(suno?.kind, 'suno');
    expect(suno?.url, 'https://suno.com/song/1234-5678');
  });

  testWidgets(
      'incomingShare switches to YouTube tab on both initial and live shares',
      (tester) async {
    final share = ValueNotifier<String?>(
      'Amazing Track https://youtu.be/firstVideo1?si=111',
    );
    addTearDown(share.dispose);

    await tester.pumpWidget(harness(incomingShare: share));
    await tester.pumpAndSettle();

    expect(find.text('https://youtu.be/firstVideo1?si=111'), findsOneWidget);
    expect(share.value, isNull);

    // Live share while app is already open
    share.value = 'https://www.youtube.com/watch?v=secondVideo2';
    await tester.pumpAndSettle();

    expect(
      find.text('https://www.youtube.com/watch?v=secondVideo2'),
      findsOneWidget,
    );
    expect(share.value, isNull);
    expect(tester.takeException(), isNull);
  });
}
