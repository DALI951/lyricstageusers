import 'dart:math';
import '../models/song.dart';

/// Adaptive Dart port of the PC karaoke engine (`client/src/lib/karaoke.js`).
///
/// Keeps lyric highlighting speed consistent across fast raps, slow ballads,
/// YouTube captions, audio-cadence beat curves, and AI word timestamps:
///  - Measures each song's own natural syllable tempo (`computeSongPace`)
///  - Clamps overlapping rolling cues (`nextCueStartMs`) so lines never crawl
///    at half speed and cut off mid-sentence
///  - Allocates sung syllable weight to each word and breath pauses AFTER
///    commas, periods, and line breaks instead of stretching words
///  - Rejects burst-collapsed 100ms STT lines and repairs clipped 100ms word stubs
///  - Caps YouTube ASR last-word tail stretches and aligns YouTube char-indexed
///    beats cleanly without short-word skew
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

class SongPace {
  final int msPerSyllable;
  final int p75MsPerSyllable;
  final int sampleCount;

  const SongPace({
    required this.msPerSyllable,
    required this.p75MsPerSyllable,
    required this.sampleCount,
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
final RegExp _punctSpaceRe = RegExp(r'[\p{P}\p{S}\s]', unicode: true);
final RegExp _sentencePauseRe = RegExp(r'[.!?؟…]+["' "'" r'”’)\]]*$');
final RegExp _clausePauseRe = RegExp(r'[,،;؛—–:]+["' "'" r'”’)\]]*$');
final RegExp _cjkRe =
    RegExp(r'[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]');
final RegExp _hangulRe = RegExp(r'[\uAC00-\uD7AF]');
final RegExp _rtlCharRe =
    RegExp(r'[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]');
final RegExp _arabicLongVowelRe = RegExp(r'[اويىآأإة]');
final RegExp _latinVowelGroupRe =
    RegExp(r'[aeiouyà-öø-ÿāēīōūаеёиоуыэюяαεηιουω]+', caseSensitive: false);
final RegExp _asciiOnlyRe = RegExp(r'^[a-zA-Z]+$');
final RegExp _silentERe =
    RegExp(r'[bcdfghjkmnprstvwxz]e$', caseSensitive: false);
final RegExp _syllabicLeRe =
    RegExp(r'[bcdfghjklmnpqrstvwxz]le$', caseSensitive: false);
final RegExp _asciiAlnumRe = RegExp(r'[a-zA-Z0-9]');
final RegExp _nonVocalTagRe = RegExp(
  r'^[\s>♪♫🎵🎶\-–—]*(\[[^\]]+\]|\([^)]*(?:music|instrumental|applause|laughter|silence|cheering|موسيقى)[^)]*\))[\s>♪♫🎵🎶]*$',
  caseSensitive: false,
  unicode: true,
);

bool _isCjkLine(String line) => _cjkRe.hasMatch(line) && !line.contains(' ');

bool hasRtlCharacters(String text) => text.isNotEmpty && _rtlCharRe.hasMatch(text);

bool isNonVocalCueText(String text) {
  final clean = text.trim();
  if (clean.isEmpty) return true;
  if (_nonVocalTagRe.hasMatch(clean)) return true;
  return clean.replaceAll(_punctSpaceRe, '').isEmpty;
}

String stripWordForMeasure(String word) {
  return word.replaceAll(_diacriticsRe, '').replaceAll(_punctRe, '');
}

int countSyllables(String word) {
  final clean = stripWordForMeasure(word);
  if (clean.isEmpty) return 1;

  if (_cjkRe.hasMatch(clean) || _hangulRe.hasMatch(clean)) {
    var morae = 0.0;
    for (final rune in clean.runes) {
      final ch = String.fromCharCode(rune);
      if (_cjkRe.hasMatch(ch) || _hangulRe.hasMatch(ch)) {
        morae += 1.0;
      } else if (_asciiAlnumRe.hasMatch(ch)) {
        morae += 0.5;
      }
    }
    return max(1, morae.round());
  }

  if (_rtlCharRe.hasMatch(clean)) {
    final longVowels = _arabicLongVowelRe.allMatches(clean).length;
    final otherLetters = max(0, clean.length - longVowels);
    return max(1, (longVowels * 0.95 + otherLetters * 0.42).round());
  }

  final vowelMatches = _latinVowelGroupRe.allMatches(clean).length;
  var count = vowelMatches > 0 ? vowelMatches : 1;

  if (count > 1 &&
      _asciiOnlyRe.hasMatch(clean) &&
      _silentERe.hasMatch(clean) &&
      !_syllabicLeRe.hasMatch(clean)) {
    count -= 1;
  }

  return max(1, count);
}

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
      for (final tok
          in line.split(RegExp(r'\s+')).where((t) => t.isNotEmpty)) {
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
  final stripped = stripWordForMeasure(word);
  final baseLen = stripped.isEmpty ? 1 : stripped.length;
  final syll = countSyllables(word);
  return 0.65 + syll * 2.1 + baseLen * 0.32;
}

double computePostWordPauseWeight(
  String word, {
  bool endsLineBreak = false,
  bool isLastWord = false,
}) {
  if (isLastWord) return 0.0;
  final s = word.trim();
  if (endsLineBreak) return 1.35;
  if (_sentencePauseRe.hasMatch(s)) return 1.2;
  if (_clausePauseRe.hasMatch(s)) return 0.65;
  return 0.0;
}

/// Measures a song's own natural singing tempo (ms per syllable) so fast raps
/// and slow ballads each move at their own natural speed.
SongPace computeSongPace(List<LyricCue> cues, {int? bpm}) {
  final defaultMs = (bpm != null && bpm >= 50 && bpm <= 220)
      ? ((60000 / bpm) * 0.42).round().clamp(110, 390)
      : 215;

  if (cues.isEmpty) {
    return SongPace(
      msPerSyllable: defaultMs,
      p75MsPerSyllable: (defaultMs * 1.25).round(),
      sampleCount: 0,
    );
  }

  final samples = <double>[];
  for (var i = 0; i < cues.length; i++) {
    final c = cues[i];
    if (isNonVocalCueText(c.text)) continue;
    final nextStart = i + 1 < cues.length ? cues[i + 1].startMs : null;
    final startMs = c.startMs;
    final rawEnd = max(startMs + 200, c.endMs);
    final effEnd = (nextStart != null && nextStart > startMs + 160)
        ? min(rawEnd, nextStart)
        : rawEnd;
    final durMs = effEnd - startMs;
    if (durMs < 350 || durMs > 12000) continue;

    final words = [for (final line in tokenizeLines(c.text)) ...line];
    if (words.length < 2) continue;
    var sylls = 0;
    for (final w in words) {
      sylls += countSyllables(w);
    }
    if (sylls < 2) continue;

    final msPerSyll = durMs / sylls;
    if (msPerSyll >= 65 && msPerSyll <= 900) {
      samples.add(msPerSyll);
    }
  }

  if (samples.length < 3) {
    return SongPace(
      msPerSyllable: defaultMs,
      p75MsPerSyllable: (defaultMs * 1.25).round(),
      sampleCount: samples.length,
    );
  }

  samples.sort();
  final p50 = samples[(samples.length * 0.5).floor()];
  final p75 = samples[min(samples.length - 1, (samples.length * 0.75).floor())];
  final clampedP50 = p50.round().clamp(95, 460).toInt();
  final clampedP75 = p75.round().clamp(clampedP50, 580).toInt();

  return SongPace(
    msPerSyllable: clampedP50,
    p75MsPerSyllable: clampedP75,
    sampleCount: samples.length,
  );
}

List<KaraokeWord>? sanitizeWordTimings(
  List<WordSpan> rawWords,
  int startMs,
  int effectiveEndMs, {
  SongPace? songPace,
}) {
  if (rawWords.isEmpty) return null;

  final availMs = max(250, effectiveEndMs - startMs);
  final starts = <int>[];
  final ends = <int>[];
  final texts = <String>[];

  for (var i = 0; i < rawWords.length; i++) {
    final w = rawWords[i];
    final s = w.startMs.clamp(0, max(0, effectiveEndMs - 30)).toInt();
    final e = min(effectiveEndMs, max(s + 45, w.endMs));
    texts.add(w.text);
    starts.add(s);
    ends.add(e);
  }

  final firstStart = starts.first;
  final lastEnd = ends.last;
  final spanMs = max(1, lastEnd - firstStart);

  var totalChars = 0;
  var shortCount = 0;
  var maxGap = 0;
  for (var i = 0; i < texts.length; i++) {
    totalChars += max(1, stripWordForMeasure(texts[i]).length);
    if (ends[i] - starts[i] <= 125) shortCount++;
    if (i + 1 < texts.length) {
      final gap = starts[i + 1] - ends[i];
      if (gap > maxGap) maxGap = gap;
    }
  }

  final cps = totalChars / (spanMs / 1000.0);
  final shortFrac = shortCount / texts.length;

  final isBurstCollapsed = texts.length >= 3 &&
      ((cps > 22 && shortFrac >= 0.5) ||
          (spanMs < availMs * 0.45 && cps > 17 && shortFrac >= 0.5) ||
          (maxGap > 4200 && texts.length >= 4 && spanMs > 5500));

  if (isBurstCollapsed) return null;

  final msPerSyll = songPace?.msPerSyllable ?? 220;
  for (var i = 0; i < texts.length; i++) {
    final dur = ends[i] - starts[i];
    final syll = countSyllables(texts[i]);
    final natHold = (syll * msPerSyll * 1.35).round().clamp(190, 1250).toInt();
    final hasPause =
        _sentencePauseRe.hasMatch(texts[i]) || _clausePauseRe.hasMatch(texts[i]);

    if (i + 1 < texts.length) {
      final nextStart = starts[i + 1];
      if (dur <= 145 && nextStart - starts[i] > 180) {
        final breathGap = hasPause ? 110 : 35;
        final targetEnd = min(nextStart - breathGap, starts[i] + natHold);
        if (targetEnd > ends[i]) {
          ends[i] = max(starts[i] + 60, min(nextStart, targetEnd));
        }
      } else if (ends[i] > nextStart && nextStart > starts[i] + 45) {
        ends[i] = nextStart;
      }
    } else if (dur <= 160 && effectiveEndMs - starts[i] > 220) {
      final int targetEnd = min(effectiveEndMs, starts[i] + min(950, natHold));
      if (targetEnd > ends[i]) {
        ends[i] = targetEnd;
      }
    }
  }

  return [
    for (var i = 0; i < texts.length; i++)
      KaraokeWord(
        text: texts[i],
        index: i,
        startMs: starts[i],
        endMs: ends[i],
      ),
  ];
}

List<BeatPoint>? sanitizeBeatCurve(
  List<BeatPoint>? rawBeats,
  int startMs,
  int effectiveEndMs,
) {
  if (rawBeats == null || rawBeats.length < 2) return null;

  final times = <int>[];
  final progs = <double>[];
  for (final b in rawBeats) {
    final t = b.timeMs.clamp(startMs, effectiveEndMs).toInt();
    final p = b.progress.clamp(0.0, 1.0);
    if (times.isEmpty) {
      times.add(t);
      progs.add(p);
    } else {
      final lastIdx = times.length - 1;
      if (t > times[lastIdx] && p >= progs[lastIdx]) {
        times.add(t);
        progs.add(p);
      } else if (t == times[lastIdx] && p > progs[lastIdx]) {
        progs[lastIdx] = p;
      }
    }
  }

  if (times.length < 2) return null;
  if (progs.first > 0.001) {
    times.insert(0, startMs);
    progs.insert(0, 0.0);
  } else {
    progs[0] = 0.0;
  }

  // Cap pathological final-segment tail stretch (common on YouTube ASR inline offsets)
  if (times.length >= 4) {
    final segRates = <double>[];
    for (var i = 0; i < times.length - 2; i++) {
      final dt = times[i + 1] - times[i];
      final dp = progs[i + 1] - progs[i];
      if (dt >= 25 && dp >= 0.015) {
        segRates.add(dt / dp);
      }
    }
    if (segRates.length >= 2) {
      segRates.sort();
      final medRate = segRates[(segRates.length * 0.5).floor()];
      final prevIdx = times.length - 2;
      final lastIdx = times.length - 1;
      final lastDt = times[lastIdx] - times[prevIdx];
      final lastDp = progs[lastIdx] - progs[prevIdx];
      final expectedLast = medRate * max(0.05, lastDp);
      if (lastDt > 1050 && lastDp > 0.02 && lastDt > expectedLast * 2.15) {
        final capped = max(380, min(lastDt, (expectedLast * 1.5).round()));
        times[lastIdx] = min(effectiveEndMs, times[prevIdx] + capped);
      }
    }
  }

  if (progs.last < 0.999) {
    progs[progs.length - 1] = 1.0;
  }

  return [
    for (var i = 0; i < times.length; i++)
      BeatPoint(timeMs: times[i], progress: progs[i]),
  ];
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

/// Builds the word timeline for one cue identically to the PC adaptive engine.
KaraokeSchedule buildWordSchedule({
  required LyricCue cue,
  required String displayText,
  bool isOriginalTrack = true,
  int? nextCueStartMs,
  SongPace? songPace,
}) {
  final text = displayText.trim().isEmpty ? cue.text : displayText;

  final startMs = max(0, cue.startMs);
  final rawEndMs = max(startMs + 250, cue.endMs);
  final effectiveEndMs =
      (nextCueStartMs != null && nextCueStartMs > startMs + 160)
          ? min(rawEndMs, nextCueStartMs)
          : rawEndMs;

  // 1) Verified Gemini / Enhanced LRC word timestamps (original track only).
  var wordsWereCollapsed = false;
  final words = cue.words;
  if (isOriginalTrack &&
      words != null &&
      words.isNotEmpty &&
      !text.contains('\n')) {
    final sanitized = sanitizeWordTimings(
      words,
      startMs,
      effectiveEndMs,
      songPace: songPace,
    );
    if (sanitized != null && sanitized.isNotEmpty) {
      return KaraokeSchedule(
        lines: [sanitized],
        totalWords: sanitized.length,
        text: text,
      );
    }
    wordsWereCollapsed = true;
  }

  final tokenizedLines = tokenizeLines(text);
  final flatWords = [for (final l in tokenizedLines) ...l];
  if (flatWords.isEmpty) return KaraokeSchedule.empty;

  final rawVocalStart =
      cue.vocalStartMs >= startMs && cue.vocalStartMs < effectiveEndMs
          ? cue.vocalStartMs
          : startMs;
  final rawVocalEnd =
      cue.vocalEndMs > rawVocalStart && cue.vocalEndMs <= effectiveEndMs
          ? cue.vocalEndMs
          : effectiveEndMs;

  List<BeatPoint>? curve;
  var useCharIndexedBeats = false;

  if (!wordsWereCollapsed && cue.beats != null && cue.beats!.length >= 2) {
    final sanitizedBeats = sanitizeBeatCurve(cue.beats, startMs, effectiveEndMs);
    if (sanitizedBeats != null) {
      curve = sanitizedBeats;
      final isYouTubeCharBeats = isOriginalTrack &&
          (cue.words == null || cue.words!.isEmpty) &&
          cue.beatsOrigin != 'audio-cadence' &&
          cue.beatsOrigin != 'syllable';
      if (isYouTubeCharBeats) {
        useCharIndexedBeats = true;
      }
    }
  }

  if (curve == null) {
    final vocalStartMs = wordsWereCollapsed ? startMs : rawVocalStart;
    final vocalEndMs = wordsWereCollapsed ? effectiveEndMs : rawVocalEnd;
    final vocalDur = max(180, vocalEndMs - vocalStartMs);
    var totalSylls = 0;
    for (final w in flatWords) {
      totalSylls += countSyllables(w);
    }
    final msPerSyll =
        songPace?.p75MsPerSyllable ?? songPace?.msPerSyllable ?? 260;
    final pauseCount = RegExp(r'[,.;:!?\u060C\u061B\n]').allMatches(text).length;
    final maxNatural =
        max(1500, (totalSylls * msPerSyll * 1.55 + pauseCount * 220 + 400).round());
    final effDur = isNonVocalCueText(text)
        ? vocalDur * 0.94
        : min(vocalDur * 0.95, maxNatural.toDouble());
    final int effEnd =
        min(effectiveEndMs, vocalStartMs + max(160, effDur.round()));
    curve = [
      BeatPoint(timeMs: vocalStartMs, progress: 0),
      BeatPoint(timeMs: effEnd, progress: 1),
    ];
  }

  final scheduled = <List<KaraokeWord>>[];
  var globalIdx = 0;

  if (useCharIndexedBeats) {
    final charLens = [
      for (final w in flatWords)
        max(1, w.replaceAll(RegExp(r'\s+'), '').length),
    ];
    final totalChars = charLens.fold<int>(0, (a, b) => a + b);
    final denom = totalChars > 0 ? totalChars : 1;
    var cumChars = 0;

    for (final lineWords in tokenizedLines) {
      final outLine = <KaraokeWord>[];
      for (final wordText in lineWords) {
        final cl = charLens[globalIdx];
        final pStart = cumChars / denom;
        cumChars += cl;
        final pEnd = cumChars / denom;
        final wStart = min(effectiveEndMs, interpolateBeatTime(curve, pStart));
        final rawEnd = interpolateBeatTime(curve, pEnd);
        final wEnd = min(effectiveEndMs, max(wStart + 35, rawEnd));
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
  } else {
    final wordWeights = <double>[];
    final pauseWeights = <double>[];
    var totalWeight = 0.0;
    var idx = 0;
    for (var li = 0; li < tokenizedLines.length; li++) {
      final lw = tokenizedLines[li];
      for (var wi = 0; wi < lw.length; wi++) {
        final wText = lw[wi];
        final isLastOverall = idx == flatWords.length - 1;
        final endsLineBreak =
            wi == lw.length - 1 && li < tokenizedLines.length - 1;
        final ww = computeWordWeight(wText);
        final pw = computePostWordPauseWeight(
          wText,
          endsLineBreak: endsLineBreak,
          isLastWord: isLastOverall,
        );
        wordWeights.add(ww);
        pauseWeights.add(pw);
        totalWeight += ww + pw;
        idx++;
      }
    }
    final denom = totalWeight > 0 ? totalWeight : 1.0;

    var cumWeight = 0.0;
    for (final lineWords in tokenizedLines) {
      final outLine = <KaraokeWord>[];
      for (final wordText in lineWords) {
        final ww = wordWeights[globalIdx];
        final pw = pauseWeights[globalIdx];
        final pStart = cumWeight / denom;
        final pWordEnd = (cumWeight + ww) / denom;
        cumWeight += ww + pw;
        final wStart = min(effectiveEndMs, interpolateBeatTime(curve, pStart));
        final rawEnd = interpolateBeatTime(curve, pWordEnd);
        final wEnd = min(effectiveEndMs, max(wStart + 35, rawEnd));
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
