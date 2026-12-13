import 'dart:math';

/// Pure, plugin-free playback queue.
///
/// The library list (`LibraryRepository.songs`) is sorted by `updatedAt`, so
/// deriving "next" from its indexes made playback ping-pong between two tracks
/// whenever a play was recorded. This queue is a snapshot of ids: re-sorting the
/// library can never move the cursor.
class PlaybackQueue {
  List<String> _ids;
  int _index;

  PlaybackQueue({List<String>? ids, int index = -1})
      : _ids = List<String>.from(ids ?? const <String>[]),
        _index = index;

  List<String> get ids => List.unmodifiable(_ids);
  int get index => _index;
  int get length => _ids.length;
  bool get isEmpty => _ids.isEmpty;

  String? get currentId =>
      (_index >= 0 && _index < _ids.length) ? _ids[_index] : null;

  /// Replaces the queue. `shuffle` shuffles a copy; `startId` positions the
  /// cursor on an existing entry.
  void replace(
    Iterable<String> ids, {
    String? startId,
    bool shuffle = false,
    Random? random,
  }) {
    _ids = ids.toList();
    if (shuffle && _ids.length > 1) _ids.shuffle(random ?? Random());
    _index = startId == null ? -1 : _ids.indexOf(startId);
  }

  /// Points the cursor at [id]. When [id] is not queued (first play, playlist
  /// change, deleted song...), the queue is rebuilt from [libraryIds].
  int syncTo(
    String? id,
    Iterable<String> libraryIds, {
    bool shuffle = false,
    Random? random,
  }) {
    if (id == null) return -1;
    final i = _ids.indexOf(id);
    if (i >= 0) {
      _index = i;
      return i;
    }
    replace(libraryIds, startId: id, shuffle: shuffle, random: random);
    return _index;
  }

  String? nextId({bool repeatAll = false}) {
    if (_index >= 0 && _index < _ids.length - 1) return _ids[_index + 1];
    if (repeatAll && _ids.isNotEmpty) return _ids.first;
    return null;
  }

  String? previousId({bool repeatAll = false}) {
    if (_index > 0) return _ids[_index - 1];
    if (repeatAll && _ids.length > 1) return _ids.last;
    return null;
  }

  /// A random queued id other than the current one (shuffle mode).
  String? randomOtherId({Random? random}) {
    if (_ids.length < 2) return null;
    final cur = currentId;
    final pool = _ids.where((id) => id != cur).toList();
    if (pool.isEmpty) return null;
    return pool[(random ?? Random()).nextInt(pool.length)];
  }

  void remove(String id) {
    final idx = _ids.indexOf(id);
    if (idx < 0) return;
    removeAt(idx);
  }

  /// Inserts [id] immediately after the current track (moving it if already queued).
  void insertNext(String id) {
    if (id.isEmpty) return;
    if (_ids.isEmpty) {
      _ids.add(id);
      _index = -1;
      return;
    }
    if (currentId == id) return;
    final existing = _ids.indexOf(id);
    if (existing >= 0) {
      _ids.removeAt(existing);
      if (existing < _index) _index--;
    }
    final target = (_index + 1).clamp(0, _ids.length);
    _ids.insert(target, id);
  }

  /// Appends [id] to the end of the queue (moving it there if already queued and not active).
  void enqueue(String id) {
    if (id.isEmpty) return;
    if (currentId == id) return;
    final existing = _ids.indexOf(id);
    if (existing >= 0) {
      _ids.removeAt(existing);
      if (existing < _index) _index--;
    }
    _ids.add(id);
  }

  /// Reorders an item to final index [newIndex] (Flutter `onReorderItem` semantics)
  /// while keeping the cursor attached to the same currently playing track.
  void move(int oldIndex, int newIndex) {
    if (oldIndex < 0 || oldIndex >= _ids.length) return;
    if (newIndex < 0 || newIndex >= _ids.length || newIndex == oldIndex) return;
    final curId = currentId;
    final item = _ids.removeAt(oldIndex);
    _ids.insert(newIndex, item);
    if (curId != null) {
      _index = _ids.indexOf(curId);
    }
  }

  /// Removes the entry at [idx], keeping [_index] aligned with the active track.
  void removeAt(int idx) {
    if (idx < 0 || idx >= _ids.length) return;
    _ids.removeAt(idx);
    if (_ids.isEmpty) {
      _index = -1;
    } else if (idx < _index) {
      _index--;
    } else if (_index >= _ids.length) {
      _index = _ids.length - 1;
    }
  }

  /// Clears every entry after the currently playing track.
  void clearUpcoming() {
    if (_index < 0) {
      clear();
      return;
    }
    if (_index + 1 < _ids.length) {
      _ids.removeRange(_index + 1, _ids.length);
    }
  }

  String? jumpTo(int idx) {
    if (idx < 0 || idx >= _ids.length) return null;
    _index = idx;
    return _ids[idx];
  }

  void clear() {
    _ids = [];
    _index = -1;
  }
}
