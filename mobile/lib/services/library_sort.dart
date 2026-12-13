import '../models/song.dart';

/// View-level sort orders for the Library tab.
///
/// NOTE: `LibraryRepository.songs` keeps its canonical `updatedAt` desc order
/// and `PlaybackQueue` owns playback order (see RULES.md). These modes only
/// sort a display copy for the user's browsing view.
enum LibrarySortMode {
  recent('Recent'),
  titleAsc('A–Z'),
  artistAsc('Artist'),
  mostPlayed('Most Played'),
  newest('Newest');

  final String label;
  const LibrarySortMode(this.label);
}

List<SongRecord> sortSongsView(
  Iterable<SongRecord> songs,
  LibrarySortMode mode,
) {
  final list = songs.toList();
  switch (mode) {
    case LibrarySortMode.recent:
      list.sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
    case LibrarySortMode.titleAsc:
      list.sort((a, b) => a.title.toLowerCase().compareTo(b.title.toLowerCase()));
    case LibrarySortMode.artistAsc:
      list.sort((a, b) {
        final aa = a.artist.trim().toLowerCase();
        final bb = b.artist.trim().toLowerCase();
        if (aa.isEmpty && bb.isNotEmpty) return 1;
        if (aa.isNotEmpty && bb.isEmpty) return -1;
        final c = aa.compareTo(bb);
        return c != 0 ? c : a.title.toLowerCase().compareTo(b.title.toLowerCase());
      });
    case LibrarySortMode.mostPlayed:
      list.sort((a, b) {
        final c = b.playCount.compareTo(a.playCount);
        return c != 0 ? c : b.updatedAt.compareTo(a.updatedAt);
      });
    case LibrarySortMode.newest:
      list.sort((a, b) => b.createdAt.compareTo(a.createdAt));
  }
  return list;
}
