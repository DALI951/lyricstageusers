import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

test('PC App.jsx prevents stale HTMLAudioElement readyState race & syncs queue on track end', () => {
  const src = fs.readFileSync(path.join(ROOT, 'client', 'src', 'App.jsx'), 'utf8');

  // 1) Synchronous ref update in commitQueue before setPlaybackQueue
  assert.match(
    src,
    /const commitQueue = useCallback\(\(updater\) => \{\s*const prev = playbackQueueRef\.current;[\s\S]*?playbackQueueRef\.current = next;[\s\S]*?setPlaybackQueue\(next\);/
  );

  // 2) Must verify el.currentSrc === expectedHref && !el.ended before firing play() in useEffect
  assert.match(src, /el\.currentSrc === expectedHref && !el\.ended && el\.readyState >= 2/);
  assert.match(src, /if \(err\?\.name === 'AbortError'\)/);
  assert.match(src, /onLoadedData=\{\(e\) => \{/);

  // 3) handleTrackEnded must sync an empty or out-of-sync queue before checking getNextQueueId
  assert.match(
    src,
    /if \(curId && \(q\.ids\.length === 0 \|\| currentQueueId\(q\) !== curId\)\)/
  );

  // 4) Playing a single search result must not shrink the playback queue to 1 song
  assert.match(src, /visibleIds\.length > 1 \|\| Boolean\(activePlaylistId\)/);
});

test('Android PlayerController arms completion only after setAudioSource & play to prevent Track 2+ lockup', () => {
  const src = fs.readFileSync(
    path.join(ROOT, 'mobile', 'lib', 'services', 'player_controller.dart'),
    'utf8'
  );

  assert.match(src, /int _armedCompletionEpoch = -1;/);
  assert.match(
    src,
    /if \(_armedCompletionEpoch != _playEpoch \|\|\s*_completedEpoch == _playEpoch \|\|\s*_audio\.processingState != ProcessingState\.completed\)/
  );
  // Must not call _audio.pause() while player is already in ProcessingState.completed
  assert.match(
    src,
    /if \(_audio\.playing && _audio\.processingState != ProcessingState\.completed\)/
  );
  // Must arm _armedCompletionEpoch = myEpoch AFTER setAudioSource & play()
  assert.match(src, /_armedCompletionEpoch = myEpoch;/);
});
