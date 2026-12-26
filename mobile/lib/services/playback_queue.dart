import 'dart:math';

/// Pure, plugin-free playback queue.
///
/// The library list (`LibraryRepository.songs`) is sorted by `updatedAt`, so
/// deriving "next" from its indexes made playback ping-pong between two tracks
/// whenever a play or sync updated metadata. This queue is a persisted snapshot
/// of IDs: re-sorting or syncing the library can never scramble or reset it.
class PlaybackQueue {
  List<String> _ids;
  int _index;
  List<String>? _unshuffledIds;
  bool _shuffled;

  PlaybackQueue({
    List<String>? ids,
    int index = -1,
    List<String>? unshuffledIds,
    bool shuffled = false,
  })  : _ids = _dedupe(ids ?? const <String>[]),
        _index = index,
        _unshuffledIds =
            unshuffledIds != null ? _dedupe(unshuffledIds) : null,
        _shuffled = shuffled;

  static List<String> _dedupe(Iterable<String> raw) {
    final out = <String>[];
    final seen = <String>{};
    for (final id in raw) {
      if (id.isNotEmpty && seen.add(id)) out.add(id);
    }
    return out;
  }

  List<String> get ids => List.unmodifiable(_ids);
  int get index => _index;
  int get length => _ids.length;
  bool get isEmpty => _ids.isEmpty;
  bool get isShuffled => _shuffled;

  String? get currentId =>
      (_index >= 0 && _index < _ids.length) ? _ids[_index] : null;

  /// Replaces the queue. When `shuffle` is true and `startId` is present,
  /// `startId` is pinned at index 0 and all remaining entries are shuffled
  /// after it so playback walks every track once without repeating or hitting
  /// end-of-queue on the first track.
  void replace(
    Iterable<String> ids, {
    String? startId,
    bool shuffle = false,
    Random? random,
  }) {
    final unique = _dedupe(ids);
    if (unique.isEmpty) {
      _ids = [];
      _index = -1;
      _unshuffledIds = null;
      _shuffled = shuffle;
      return;
    }

    if (shuffle && unique.length > 1) {
      final rng = random ?? Random();
      _unshuffledIds = List<String>.from(unique);
      _shuffled = true;
      if (startId != null && unique.contains(startId)) {
        final rest = unique.where((id) => id != startId).toList()..shuffle(rng);
        _ids = [startId, ...rest];
        _index = 0;
      } else {
        _ids = List<String>.from(unique)..shuffle(rng);
        _index = -1;
      }
      return;
    }

    _ids = unique;
    _unshuffledIds = null;
    _shuffled = false;
    _index = startId == null ? -1 : _ids.indexOf(startId);
  }

  /// Toggles shuffle while keeping the currently playing track active and
  /// preserving the pre-shuffle order so turning shuffle OFF restores it.
  void setShuffle(bool enabled, {Random? random}) {
    if (enabled == _shuffled) return;
    final curId = currentId;

    if (enabled) {
      _unshuffledIds = List<String>.from(_ids);
      _shuffled = true;
      if (_ids.length <= 1) return;
      final rng = random ?? Random();
      if (curId != null && _ids.contains(curId)) {
        final rest = _ids.where((id) => id != curId).toList()..shuffle(rng);
        _ids = [curId, ...rest];
        _index = 0;
      } else {
        _ids = List<String>.from(_ids)..shuffle(rng);
        _index = -1;
      }
      return;
    }

    // Turning shuffle OFF: restore pre-shuffle order filtered to live items,
    // appending any tracks added manually while shuffled.
    final live = _ids.toSet();
    final restored = <String>[];
    final seen = <String>{};
    for (final id in (_unshuffledIds ?? _ids)) {
      if (live.contains(id) && seen.add(id)) restored.add(id);
    }
    for (final id in _ids) {
      if (seen.add(id)) restored.add(id);
    }
    _ids = restored;
    _index = curId == null ? -1 : _ids.indexOf(curId);
    _unshuffledIds = null;
    _shuffled = false;
  }

  /// Points the cursor at [id] without scrambling an existing queue.
  /// - If [id] is already queued, moves the cursor to it.
  /// - If the queue is empty, builds an initial snapshot from [libraryIds].
  /// - If the queue already has items and [id] is new (e.g. newly imported or
  ///   synced), inserts [id] right after the cursor instead of wiping the queue.
  int syncTo(
    String? id,
    Iterable<String> libraryIds, {
    bool shuffle = false,
    Random? random,
  }) {
    if (id == null || id.isEmpty) return -1;
    final i = _ids.indexOf(id);
    if (i >= 0) {
      _index = i;
      return i;
    }
    if (_ids.isEmpty) {
      final seed = _dedupe(libraryIds);
      if (!seed.contains(id)) seed.insert(0, id);
      replace(seed, startId: id, shuffle: shuffle, random: random);
      return _index;
    }
    final insertAt = (_index + 1).clamp(0, _ids.length);
    _ids.insert(insertAt, id);
    _index = insertAt;
    if (_unshuffledIds != null && !_unshuffledIds!.contains(id)) {
      _unshuffledIds!.add(id);
    }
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

  /// A random queued id other than the current one.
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

  /// Drops ONLY IDs missing from [validIds] while keeping order and cursor intact.
  /// Returns true if any entry was removed.
  bool pruneMissing(Set<String> validIds) {
    if (_ids.isEmpty) return false;
    final curId = currentId;
    final nextIds = _ids.where(validIds.contains).toList();
    final nextUnshuffled = _unshuffledIds?.where(validIds.contains).toList();
    if (nextIds.length == _ids.length &&
        (_unshuffledIds == null ||
            nextUnshuffled!.length == _unshuffledIds!.length)) {
      return false;
    }

    var nextIndex = -1;
    if (nextIds.isNotEmpty) {
      if (curId != null && validIds.contains(curId)) {
        nextIndex = nextIds.indexOf(curId);
      } else if (_index >= 0) {
        var survivorsBefore = 0;
        for (var i = 0; i < _index && i < _ids.length; i++) {
          if (validIds.contains(_ids[i])) survivorsBefore++;
        }
        nextIndex = survivorsBefore.clamp(0, nextIds.length - 1);
      }
    }

    _ids = nextIds;
    _index = nextIndex;
    _unshuffledIds = nextUnshuffled;
    return true;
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
    if (_unshuffledIds != null && !_unshuffledIds!.contains(id)) {
      _unshuffledIds!.add(id);
    }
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
    if (_unshuffledIds != null && !_unshuffledIds!.contains(id)) {
      _unshuffledIds!.add(id);
    }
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
    final removed = _ids.removeAt(idx);
    _unshuffledIds?.remove(removed);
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
      if (_unshuffledIds != null) {
        final keep = _ids.toSet();
        _unshuffledIds = _unshuffledIds!.where(keep.contains).toList();
      }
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
    _unshuffledIds = null;
    _shuffled = false;
  }

  Map<String, dynamic> toJson() => {
        'v': 1,
        'ids': _ids,
        'index': _index,
        'shuffled': _shuffled,
        if (_unshuffledIds != null) 'unshuffledIds': _unshuffledIds,
      };

  /// Restores queue state from persisted JSON, pruning deleted songs safely.
  bool restoreFromJson(Map<String, dynamic> json, Set<String> validIds) {
    final rawIds = json['ids'];
    if (rawIds is! List) return false;
    final restoredIds = _dedupe(rawIds.map((e) => e.toString()));
    if (restoredIds.isEmpty) return false;
    final rawIndex = json['index'] is int ? json['index'] as int : -1;
    final shuffled = json['shuffled'] == true;
    final rawUnshuffled = json['unshuffledIds'];
    final unshuffled = shuffled && rawUnshuffled is List
        ? _dedupe(rawUnshuffled.map((e) => e.toString()))
        : null;

    _ids = restoredIds;
    _index = rawIndex >= 0 && rawIndex < _ids.length ? rawIndex : 0;
    _shuffled = shuffled;
    _unshuffledIds = unshuffled;
    pruneMissing(validIds);
    return _ids.isNotEmpty;
  }
}
