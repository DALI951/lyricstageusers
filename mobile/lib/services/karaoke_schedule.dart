import '../models/song.dart';

/// Dart port of the PC karaoke engine (`client/src/lib/karaoke.js`).
///
/// The WEB/PC app highlights every lyric line word-by-word at 60fps:
///  - songs with true Gemini word timestamps (`cue.words`) are highlighted from
///    the real per-word times;
///  - every other song is highlighted by interpolating each word across the
///    cue's vocal window (weighted by word length + punctuation pauses), which
///    is why the PC always "sings along" even for plain `ai-line` / `bpm` cues.
///
/// The phone used to only highlight words when `cue.words` existed, so 9 out of
/// 10 songs showed a static line. This file restores full PC parity.
class KaraokeWord {
  final String text;
  final int index;
  final int startMs;
  final int endMs;

  const KaraokeWord({
    required this.text,
    required this.index,
    required this.startMs,
    required this.endMs,
  });
}

class KaraokeSchedule {
  final List<List<KaraokeWord>> lines;
  final int totalWords;

  /// The display text the words were tokenized from, kept verbatim so inactive
  /// lines can render their original punctuation/newlines (CJK would otherwise
  /// gain spaces between characters).
  final String text;

  const KaraokeSchedule({
    required this.lines,
    required this.totalWords,
    this.text = '',
  });

  static const KaraokeSchedule empty =
      KaraokeSchedule(lines: [], totalWords: 0);

  bool get isEmpty => totalWords == 0;

  List<KaraokeWord> get flat => [for (final line in lines) ...line];
}

final RegExp _diacriticsRe =
    RegExp(r'[\u064B-\u065F\u0670\u06D6-\u06ED\u0300-\u036F]');
final RegExp _punctOnlyRe =
    RegExp(r'^[\p{P}\p{S}\uFE0E\uFE0F\u200D]+$', unicode: true);
final RegExp _punctRe = RegExp(r'[\p{P}\p{S}]', unicode: true);
final RegExp _pauseEndRe = RegExp(r'[,،;؛:.!?؟…—–]$');
final RegExp _cjkRe =
    RegExp(r'[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]');

bool _isCjkLine(String line) => _cjkRe.hasMatch(line) && !line.contains(' ');

List<List<String>> tokenizeLines(String text) {
  if (text.isEmpty) return const [];
  final rawLines = text
      .replaceAll('\r\n', '\n')
      .split('\n')
      .map((l) => l.trim())
      .where((l) => l.isNotEmpty);

  final lines = <List<String>>[];
  for (final line in rawLines) {
    final words = <String>[];
    if (_isCjkLine(line)) {
      for (final rune in line.runes) {
        final ch = String.fromCharCode(rune);
        if (ch.trim().isEmpty) continue;
        if (_punctOnlyRe.hasMatch(ch) && words.isNotEmpty) {
          words[words.length - 1] = words.last + ch;
        } else {
          words.add(ch);
        }
      }
    } else {
      for (final tok in line.split(RegExp(r'\s+')).where((t) => t.isNotEmpty)) {
        if (_punctOnlyRe.hasMatch(tok) && words.isNotEmpty) {
          words[words.length - 1] = '${words.last} $tok';
        } else {
          words.add(tok);
        }
      }
    }
    if (words.isNotEmpty) lines.add(words);
  }
  return lines;
}

double computeWordWeight(String word) {
  final stripped =
      word.replaceAll(_diacriticsRe, '').replaceAll(_punctRe, '');
  final baseLen = stripped.isEmpty ? 1 : stripped.length;
  final pauseBonus = _pauseEndRe.hasMatch(word) ? 1.25 : 0.0;
  return 1.6 + baseLen + pauseBonus;
}

int interpolateBeatTime(List<BeatPoint>? beats, double progress) {
  final p = progress.clamp(0.0, 1.0);
  if (beats == null || beats.isEmpty) return 0;
  if (beats.length == 1 || p <= beats.first.progress) return beats.first.timeMs;
  final last = beats.last;
  if (p >= last.progress) return last.timeMs;
  for (var i = 0; i < beats.length - 1; i++) {
    final a = beats[i];
    final b = beats[i + 1];
    if (p >= a.progress && p <= b.progress) {
      final span = b.progress - a.progress;
      if (span <= 1e-6) return a.timeMs;
      return (a.timeMs + ((p - a.progress) / span) * (b.timeMs - a.timeMs))
          .round();
    }
  }
  return last.timeMs;
}

/// Builds the word timeline for one cue exactly like the PC engine.
KaraokeSchedule buildWordSchedule({
  required LyricCue cue,
  required String displayText,
  bool isOriginalTrack = true,
}) {
  final text = displayText.trim().isEmpty ? cue.text : displayText;

  // Fast path: real Gemini word timestamps (only valid for the original track).
  final words = cue.words;
  if (isOriginalTrack &&
      words != null &&
      words.isNotEmpty &&
      !text.contains('\n')) {
    final list = <KaraokeWord>[];
    for (var i = 0; i < words.length; i++) {
      final w = words[i];
      list.add(KaraokeWord(
        text: w.text,
        index: i,
        startMs: w.startMs,
        endMs: w.endMs > w.startMs + 45 ? w.endMs : w.startMs + 45,
      ));
    }
    return KaraokeSchedule(lines: [list], totalWords: list.length, text: text);
  }

  final tokenizedLines = tokenizeLines(text);
  final flatCount = tokenizedLines.fold<int>(0, (a, l) => a + l.length);
  if (flatCount == 0) return KaraokeSchedule.empty;

  final startMs = cue.startMs;
  final endMs = cue.endMs > startMs + 250 ? cue.endMs : startMs + 250;
  final vocalStartMs = cue.vocalStartMs >= startMs && cue.vocalStartMs < endMs
      ? cue.vocalStartMs
      : startMs;
  final vocalEndMs = cue.vocalEndMs > vocalStartMs && cue.vocalEndMs <= endMs
      ? cue.vocalEndMs
      : endMs;

  final weights = <double>[];
  for (final line in tokenizedLines) {
    for (final w in line) {
      weights.add(computeWordWeight(w));
    }
  }
  final totalWeight = weights.fold<double>(0, (a, b) => a + b);

  List<BeatPoint> curve;
  if (cue.beats != null && cue.beats!.length >= 2) {
    curve = cue.beats!;
  } else {
    final vocalDur = (vocalEndMs - vocalStartMs) < 180
        ? 180
        : vocalEndMs - vocalStartMs;
    var totalChars = 0;
    for (final line in tokenizedLines) {
      for (final w in line) {
        final stripped =
            w.replaceAll(_diacriticsRe, '').replaceAll(_punctRe, '');
        totalChars += stripped.isEmpty ? 1 : stripped.length;
      }
    }
    final maxNatural = [2400, flatCount * 760 + totalChars * 55]
        .reduce((a, b) => a > b ? a : b);
    final effDur = (vocalDur * 0.94) < maxNatural ? vocalDur * 0.94 : maxNatural.toDouble();
    final effEnd = [
      endMs,
      (vocalStartMs + [140, effDur.round()].reduce((a, b) => a > b ? a : b))
    ].reduce((a, b) => a < b ? a : b);
    curve = [
      BeatPoint(timeMs: vocalStartMs, progress: 0),
      BeatPoint(timeMs: effEnd, progress: 1),
    ];
  }

  var cumWeight = 0.0;
  var globalIdx = 0;
  final scheduled = <List<KaraokeWord>>[];
  for (final lineWords in tokenizedLines) {
    final outLine = <KaraokeWord>[];
    for (final wordText in lineWords) {
      final w = weights[globalIdx];
      final pStart = cumWeight / totalWeight;
      cumWeight += w;
      final pEnd = cumWeight / totalWeight;
      final wStart = [endMs, interpolateBeatTime(curve, pStart)]
          .reduce((a, b) => a < b ? a : b);
      final rawEnd = interpolateBeatTime(curve, pEnd);
      final wEnd = [endMs, [wStart + 35, rawEnd].reduce((a, b) => a > b ? a : b)]
          .reduce((a, b) => a < b ? a : b);
      outLine.add(KaraokeWord(
        text: wordText,
        index: globalIdx,
        startMs: wStart,
        endMs: wEnd,
      ));
      globalIdx++;
    }
    scheduled.add(outLine);
  }

  return KaraokeSchedule(lines: scheduled, totalWords: globalIdx, text: text);
}

class WordState {
  final double progress; // 0 = not sung yet, 1 = fully sung
  const WordState(this.progress);

  bool get isUpcoming => progress <= 0;
  bool get isLit => progress >= 1;
  bool get isActive => progress > 0 && progress < 1;
}

WordState getWordState(KaraokeWord word, int nowMs) {
  if (nowMs < word.startMs) return const WordState(0);
  if (nowMs >= word.endMs) return const WordState(1);
  final span = word.endMs - word.startMs;
  if (span <= 1) return const WordState(1);
  return WordState(((nowMs - word.startMs) / span).clamp(0.0, 1.0));
}

/// Overall sung fraction of a whole line (used for the sweep glow).
double lineProgress(KaraokeSchedule schedule, int nowMs) {
  if (schedule.isEmpty) return 0;
  var done = 0.0;
  for (final line in schedule.lines) {
    for (final w in line) {
      done += getWordState(w, nowMs).progress;
    }
  }
  return done / schedule.totalWords;
}
