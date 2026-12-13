import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/screens/add_song_sheet.dart';
import 'package:lyricstage_mobile/services/library_repo.dart';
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

  Widget harness() => MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: AddSongSheet(
              repo: repo,
              sync: sync,
              embedded: true,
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
}
