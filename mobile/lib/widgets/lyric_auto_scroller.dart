import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';

/// Keeps the lyric line currently being sung locked in the MIDDLE of the
/// lyric viewport — whether it is line 1, line 50, wrapped across multiple
/// lines, dual-track translated, or jumped to from off-screen.
///
/// Uses `RenderAbstractViewport.getOffsetToReveal(..., alignment)` for exact
/// optical centering, iterative lazy-list convergence when the target row has
/// not been built yet, and respects manual finger-drag scrolling with a
/// temporary cooldown so the app never fights the user's thumb.
class LyricAutoScroller {
  static const double alignment = 0.46; // optical middle of the lyric viewport
  static const double _fallbackRowHeight = 76.0;
  static const Duration _move = Duration(milliseconds: 340);

  final ScrollController controller;

  LyricAutoScroller(this.controller);

  final Map<int, GlobalKey> _keys = {};
  String _owner = '';
  int _lastIndex = -1;
  int _focusToken = 0;
  DateTime _userLockUntil = DateTime.fromMillisecondsSinceEpoch(0);

  int get lastIndex => _lastIndex;

  bool get isUserScrolling => DateTime.now().isBefore(_userLockUntil);

  /// Pauses automatic centering briefly after the user drags the lyric list.
  void notifyUserScroll({Duration lock = const Duration(milliseconds: 4500)}) {
    _userLockUntil = DateTime.now().add(lock);
  }

  void clearUserScrollLock() {
    _userLockUntil = DateTime.fromMillisecondsSinceEpoch(0);
  }

  /// Stable per-row key. Rows are recycled by `ListView.builder`, so the key
  /// must come from a map instead of being created inside `itemBuilder`.
  GlobalKey keyFor(String owner, int index) {
    if (_owner != owner) {
      _owner = owner;
      _keys.clear();
      _lastIndex = -1;
      _focusToken++;
    }
    return _keys.putIfAbsent(index, () => GlobalKey());
  }

  /// True when [index] is a new line worth scrolling to.
  bool shouldFocus(String owner, int index) {
    keyFor(owner, index);
    return index != _lastIndex;
  }

  double _averageMountedRowHeight() {
    var sum = 0.0;
    var count = 0;
    for (final key in _keys.values) {
      final ro = key.currentContext?.findRenderObject();
      if (ro is RenderBox && ro.hasSize && ro.size.height > 12) {
        sum += ro.size.height;
        count++;
      }
    }
    return count > 0 ? sum / count : _fallbackRowHeight;
  }

  double? _exactCenterOffsetFor(BuildContext ctx) {
    final ro = ctx.findRenderObject();
    if (ro == null || !ro.attached) return null;
    final viewport = RenderAbstractViewport.maybeOf(ro);
    if (viewport == null || !controller.hasClients) return null;
    final reveal = viewport.getOffsetToReveal(ro, alignment);
    if (!reveal.offset.isFinite) return null;
    final pos = controller.position;
    return reveal.offset.clamp(pos.minScrollExtent, pos.maxScrollExtent);
  }

  void _scrollToOffset(double target, {required bool animate, Duration? duration}) {
    if (!controller.hasClients) return;
    final pos = controller.position;
    final clamped = target.clamp(pos.minScrollExtent, pos.maxScrollExtent);
    if ((clamped - pos.pixels).abs() < 1.5) return;
    if (!animate) {
      controller.jumpTo(clamped);
    } else {
      controller.animateTo(
        clamped,
        duration: duration ?? _move,
        curve: Curves.easeOutCubic,
      );
    }
  }

  void _convergeOffscreen(
    int index,
    int token, {
    required double topPadding,
    required bool animate,
    required int attempt,
  }) {
    if (token != _focusToken || !controller.hasClients) return;
    final ctx = _keys[index]?.currentContext;
    if (ctx != null) {
      final exact = _exactCenterOffsetFor(ctx);
      if (exact != null) {
        _scrollToOffset(
          exact,
          animate: animate,
          duration: const Duration(milliseconds: 240),
        );
      }
      return;
    }
    if (attempt >= 4) return;

    final pos = controller.position;
    final avgH = _averageMountedRowHeight();
    final viewH = pos.viewportDimension;

    double estimate;
    // If any rows are currently mounted, step relative to the closest mounted row
    // so variable-height wrapped / dual-track rows converge accurately.
    int? nearestIdx;
    BuildContext? nearestCtx;
    for (final entry in _keys.entries) {
      if (entry.value.currentContext != null) {
        if (nearestIdx == null ||
            (entry.key - index).abs() < (nearestIdx - index).abs()) {
          nearestIdx = entry.key;
          nearestCtx = entry.value.currentContext;
        }
      }
    }
    if (nearestIdx != null && nearestCtx != null) {
      final anchor = _exactCenterOffsetFor(nearestCtx) ?? pos.pixels;
      estimate = anchor + (index - nearestIdx) * avgH;
    } else {
      estimate = topPadding + index * avgH - (viewH * alignment) + (avgH * 0.5);
    }

    final clamped = estimate.clamp(pos.minScrollExtent, pos.maxScrollExtent);
    controller.jumpTo(clamped);

    WidgetsBinding.instance.addPostFrameCallback((_) {
      _convergeOffscreen(
        index,
        token,
        topPadding: topPadding,
        animate: animate,
        attempt: attempt + 1,
      );
    });
  }

  void focus(
    int index, {
    bool animate = true,
    bool force = false,
    double topPadding = 0.0,
  }) {
    if (!force && isUserScrolling) return;
    _lastIndex = index;
    final token = ++_focusToken;
    if (!controller.hasClients) return;

    final ctx = _keys[index]?.currentContext;
    if (ctx != null) {
      final exact = _exactCenterOffsetFor(ctx);
      if (exact != null) {
        _scrollToOffset(exact, animate: animate);
        // Re-check once after layout in case the newly active line grew in height
        // (larger active font size can wrap from 1 line to 2 lines).
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (token != _focusToken || !controller.hasClients) return;
          final c2 = _keys[index]?.currentContext;
          if (c2 == null) return;
          final refined = _exactCenterOffsetFor(c2);
          if (refined != null && (refined - controller.position.pixels).abs() > 6.0) {
            _scrollToOffset(
              refined,
              animate: animate,
              duration: const Duration(milliseconds: 220),
            );
          }
        });
        return;
      }
    }

    // Off-screen row in a lazy ListView.builder: jump near it & converge cleanly.
    _convergeOffscreen(
      index,
      token,
      topPadding: topPadding,
      animate: animate,
      attempt: 0,
    );
  }

  void reset() {
    _keys.clear();
    _owner = '';
    _lastIndex = -1;
    _focusToken++;
    clearUserScrollLock();
  }
}
