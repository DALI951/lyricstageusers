import '../models/song.dart';

/// View-level sort orders for the Library tab.
///
/// NOTE: `LibraryRepository.songs` keeps its canonical `updatedAt` desc order
/// and `PlaybackQueue` owns playback order (see RULES.md). These modes only
/// sort a display copy for the user's browsing view.
enum LibrarySortMode {
  newest('Date Added'),
  titleAsc('A–Z'),
  artistAsc('Artist'),
  mostPlayed('Most Played'),
  recent('Recently Edited');

  final String label;
  const LibrarySortMode(this.label);

  static LibrarySortMode fromStorage(String? raw) {
    for (final m in values) {
      if (m.name == raw) return m;
    }
    return LibrarySortMode.newest;
  }
}

List<SongRecord> sortSongsView(
  Iterable<SongRecord> songs,
  LibrarySortMode mode,
) {
  final list = songs.toList();
  switch (mode) {
    case LibrarySortMode.recent:
      list.sort((a, b) {
        final c = b.updatedAt.compareTo(a.updatedAt);
        if (c != 0) return c;
        final cr = b.createdAt.compareTo(a.createdAt);
        return cr != 0 ? cr : a.id.compareTo(b.id);
      });
    case LibrarySortMode.titleAsc:
      list.sort((a, b) {
        final c = a.title.toLowerCase().compareTo(b.title.toLowerCase());
        return c != 0 ? c : a.id.compareTo(b.id);
      });
    case LibrarySortMode.artistAsc:
      list.sort((a, b) {
        final aa = a.artist.trim().toLowerCase();
        final bb = b.artist.trim().toLowerCase();
        if (aa.isEmpty && bb.isNotEmpty) return 1;
        if (aa.isNotEmpty && bb.isEmpty) return -1;
        final c = aa.compareTo(bb);
        if (c != 0) return c;
        final t = a.title.toLowerCase().compareTo(b.title.toLowerCase());
        return t != 0 ? t : a.id.compareTo(b.id);
      });
    case LibrarySortMode.mostPlayed:
      list.sort((a, b) {
        final c = b.playCount.compareTo(a.playCount);
        if (c != 0) return c;
        final u = b.updatedAt.compareTo(a.updatedAt);
        return u != 0 ? u : a.id.compareTo(b.id);
      });
    case LibrarySortMode.newest:
      list.sort((a, b) {
        final c = b.createdAt.compareTo(a.createdAt);
        return c != 0 ? c : a.id.compareTo(b.id);
      });
  }
  return list;
}
