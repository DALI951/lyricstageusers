const PITCH_CLASS_SEMITONE = {
  C: 0,
  'C#': 1,
  Db: 1,
  D: 2,
  'D#': 3,
  Eb: 3,
  E: 4,
  F: 5,
  'F#': 6,
  Gb: 6,
  G: 7,
  'G#': 8,
  Ab: 8,
  A: 9,
  'A#': 10,
  Bb: 10,
  B: 11,
};

/**
 * Converts a scientific pitch name (e.g. "E4", "C#5", "Bb3") to a MIDI note number
 * so we can plot a real rising/falling melody contour.
 */
export function pitchToMidi(noteName) {
  const clean = String(noteName || '').trim().replace(/♯/g, '#').replace(/♭/g, 'b');
  const m = /^([A-Ga-g][#b]?)([0-8])?$/.exec(clean);
  if (!m) return 60;
  const pc = m[1][0].toUpperCase() + m[1].slice(1);
  const semi = PITCH_CLASS_SEMITONE[pc] ?? 0;
  const oct = m[2] !== undefined ? parseInt(m[2], 10) : 4;
  return (oct + 1) * 12 + semi;
}

/**
 * Binary search for active musical note cue at `nowMs` (with 55ms lookahead).
 */
export function findActiveNoteIndex(noteCues = [], nowMs = 0) {
  if (!Array.isArray(noteCues) || noteCues.length === 0) {
    return { activeIdx: -1, nextIdx: -1 };
  }
  let lo = 0;
  let hi = noteCues.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((noteCues[mid]?.startMs || 0) <= nowMs) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate >= 0 && nowMs <= (noteCues[candidate]?.endMs || 0)) {
    return {
      activeIdx: candidate,
      nextIdx: candidate + 1 < noteCues.length ? candidate + 1 : -1,
    };
  }
  const nextIdx = candidate + 1 < noteCues.length ? candidate + 1 : -1;
  if (nextIdx >= 0) {
    const nextStart = noteCues[nextIdx].startMs || 0;
    if (nextStart - nowMs <= 55 && nextStart - nowMs >= 0) {
      return {
        activeIdx: nextIdx,
        nextIdx: nextIdx + 1 < noteCues.length ? nextIdx + 1 : -1,
      };
    }
  }
  return { activeIdx: -1, nextIdx };
}
