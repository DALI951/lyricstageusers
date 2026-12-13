import React, { useMemo } from 'react';
import { buildWordSchedule, getWordState, hasRtlCharacters } from '../lib/karaoke.js';

/**
 * Renders a single karaoke lyric cue with 60fps word-by-word highlighting:
 * - LTR (English, Phonetic "Sounds Like", European, Romaji): silky horizontal gradient sweep fill!
 * - RTL (Arabic, Hebrew, Persian, Urdu): whole-word spans inside `dir="rtl"` so cursive letter
 *   joining NEVER breaks, glowing warmly word-by-word!
 */
export default function KaraokeLine({
  cue,
  text,
  isOriginal = true,
  langCode = '',
  nextCueStartMs = null,
  songPace = null,
  audioCadence = null,
  status = 'upcoming', // 'past' | 'active' | 'upcoming'
  nowMs = 0,
  lyricMotion = 'silk',
  variant = 'stage', // 'stage' | 'secondary' | 'subtitle' | 'mini'
}) {
  const rtl = useMemo(() => hasRtlCharacters(text), [text]);
  const schedule = useMemo(
    () =>
      buildWordSchedule(cue, text, isOriginal, langCode, {
        nextCueStartMs,
        songPace,
        audioCadence,
      }),
    [cue, text, isOriginal, langCode, nextCueStartMs, songPace, audioCadence]
  );

  // Fast path for non-active lines (keeps even huge songs pinned at 60fps!)
  if (status !== 'active' && variant === 'stage') {
    return (
      <span
        className={`k-line k-line-${variant} k-state-${status} ${rtl ? 'k-rtl' : 'k-ltr'}`}
        dir={rtl ? 'rtl' : 'ltr'}
      >
        {text.split('\n').map((ln, idx) => (
          <span key={idx} className="k-row">
            {ln}
          </span>
        ))}
      </span>
    );
  }

  return (
    <span
      className={`k-line k-line-${variant} k-state-${status} k-motion-${lyricMotion} ${rtl ? 'k-rtl' : 'k-ltr'}`}
      dir={rtl ? 'rtl' : 'ltr'}
    >
      {schedule.lines.map((lineWords, li) => (
        <span key={li} className="k-row">
          {lineWords.map((w, wi) => {
            const ws =
              status === 'past'
                ? { state: 'lit', progress: 1 }
                : status === 'upcoming'
                  ? { state: 'upcoming', progress: 0 }
                  : getWordState(w, nowMs);

            const pct = (ws.progress * 100).toFixed(1);
            const sep = wi < lineWords.length - 1 ? ' ' : '';

            if (rtl) {
              return (
                <React.Fragment key={w.index}>
                  <span className="k-word k-word-rtl" data-state={ws.state}>
                    {w.text}
                  </span>
                  {sep}
                </React.Fragment>
              );
            }

            return (
              <React.Fragment key={w.index}>
                <span
                  className="k-word k-word-ltr"
                  data-state={ws.state}
                  style={ws.state === 'active' ? { '--kw-p': `${pct}%` } : undefined}
                >
                  {w.text}
                </span>
                {sep}
              </React.Fragment>
            );
          })}
        </span>
      ))}
    </span>
  );
}
