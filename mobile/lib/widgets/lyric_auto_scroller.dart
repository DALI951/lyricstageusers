import 'package:flutter/widgets.dart';

/// Keeps the lyric line being sung in the MIDDLE of the lyric view.
///
/// The old code scrolled to a fixed guess (`idx * 62 - 110`), which parked the
/// active line at the top edge of the list where it was easy to lose. This
/// helper centres the real widget of the active line instead, and handles the
/// lazy-list case where the target row has not been built yet.
class LyricAutoScroller {
  static const double alignment = 0.42; // just above dead centre
  static const double _rowEstimate = 62.0;
  static const Duration _move = Duration(milliseconds: 320);

  final ScrollController controller;

  LyricAutoScroller(this.controller);

  final Map<int, GlobalKey> _keys = {};
  String _owner = '';
  int _lastIndex = -1;

  int get lastIndex => _lastIndex;

  /// Stable per-row key. Rows are recycled by `ListView.builder`, so the key
  /// must come from a map instead of being created inside `itemBuilder`.
  GlobalKey keyFor(String owner, int index) {
    if (_owner != owner) {
      _owner = owner;
      _keys.clear();
      _lastIndex = -1;
    }
    return _keys.putIfAbsent(index, () => GlobalKey());
  }

  /// True when [index] is a new line worth scrolling to.
  bool shouldFocus(String owner, int index) {
    keyFor(owner, index);
    return index != _lastIndex;
  }

  void focus(int index) {
    _lastIndex = index;
    if (!controller.hasClients) return;
    final ctx = _keys[index]?.currentContext;
    if (ctx != null) {
      Scrollable.ensureVisible(
        ctx,
        alignment: alignment,
        duration: _move,
        curve: Curves.easeOutCubic,
      );
      return;
    }
    // The line is still off-screen, so the lazy list has not built it: jump to
    // an estimate first, then centre the real row once it exists.
    final max = controller.position.maxScrollExtent;
    final estimate = (index * _rowEstimate).clamp(0.0, max);
    controller.jumpTo(estimate);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!controller.hasClients) return;
      final c = _keys[index]?.currentContext;
      if (c == null) return;
      Scrollable.ensureVisible(
        c,
        alignment: alignment,
        duration: const Duration(milliseconds: 240),
        curve: Curves.easeOutCubic,
      );
    });
  }

  void reset() {
    _keys.clear();
    _owner = '';
    _lastIndex = -1;
  }
}
