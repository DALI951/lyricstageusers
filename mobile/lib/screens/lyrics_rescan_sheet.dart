import 'package:flutter/material.dart';
import '../services/library_repo.dart';
import '../services/lyrics_engine.dart';
import '../services/media_importer.dart';
import '../services/phone_media_bridge.dart';
import '../services/sync_manager.dart';

/// Shared in-process rescan controller so closing the sheet NEVER kills an active
/// batch rescan and repeated taps can never launch overlapping jobs!
class MobileRescanController extends ChangeNotifier {
  MobileRescanController._();
  static final MobileRescanController instance = MobileRescanController._();

  bool running = false;
  bool cancelRequested = false;
  bool cancelled = false;
  int total = 0;
  int processed = 0;
  int upgraded = 0;
  int unchanged = 0;
  int failed = 0;
  String currentTitle = '';
  String statusNote = '';
  final List<({
    String songId,
    String title,
    String status,
    String beforeOrigin,
    String beforeVersion,
    String afterOrigin,
    String afterVersion,
    String detail,
  })> results = [];

  void requestCancel() {
    if (!running) return;
    cancelRequested = true;
    statusNote = 'Stopping after current song…';
    notifyListeners();
  }

  Future<void> startBatch({
    required LibraryRepository repo,
    required SyncManager sync,
    required String scope,
    required String mode,
    required bool protectManual,
    Set<String>? songIds,
  }) async {
    // Hard in-process lock: never run overlapping rescans!
    if (running) return;

    final targets = LyricsEngine.selectSongsForRescan(
      repo.songs,
      scope: scope,
      protectManual: protectManual,
      songIds: songIds,
    );
    if (targets.isEmpty) {
      statusNote = 'No songs matched the selected scope.';
      notifyListeners();
      return;
    }

    await PhoneMediaBridge.requestNotificationPermissionIfNeeded();

    running = true;
    cancelRequested = false;
    cancelled = false;
    total = targets.length;
    processed = 0;
    upgraded = 0;
    unchanged = 0;
    failed = 0;
    currentTitle = targets.first.title;
    statusNote = 'Starting v${LyricsEngine.currentVersion} engine…';
    results.clear();
    notifyListeners();

    final usePc = sync.isPcPaired;
    var anyMutated = false;

    try {
      for (final s in targets) {
        if (cancelRequested) {
          cancelled = true;
          break;
        }
        currentTitle = s.title;
        statusNote = 'Scanning “${s.title}”…';
        notifyListeners();

        try {
          final outcome = await MediaImporter.rescanSongLyrics(
            song: s,
            repo: repo,
            mode: mode,
            apiKey: sync.geminiApiKey,
            model: sync.geminiModel,
            markAuditedAsCurrent: true,
            rescanViaPc: usePc
                ? (song, m) => sync.rescanSongOnPc(song.id, mode: m)
                : null,
            onProgress: (m) {
              statusNote = m;
              notifyListeners();
            },
          );
          processed++;
          if (outcome.status == 'upgraded') {
            upgraded++;
            anyMutated = true;
          } else if (outcome.status == 'failed') {
            failed++;
          } else {
            unchanged++;
            if (outcome.afterVersion != outcome.beforeVersion) {
              anyMutated = true;
            }
          }
          results.insert(0, (
            songId: s.id,
            title: s.title,
            status: outcome.status,
            beforeOrigin: outcome.beforeOrigin,
            beforeVersion: outcome.beforeVersion,
            afterOrigin: outcome.afterOrigin,
            afterVersion: outcome.afterVersion,
            detail: outcome.detail,
          ));
          if (results.length > 80) results.removeLast();
        } catch (e) {
          processed++;
          failed++;
          results.insert(0, (
            songId: s.id,
            title: s.title,
            status: 'failed',
            beforeOrigin: LyricsEngine.inferOrigin(s),
            beforeVersion: s.lyricsEngineVersion,
            afterOrigin: LyricsEngine.inferOrigin(s),
            afterVersion: s.lyricsEngineVersion,
            detail: e.toString().replaceFirst('Exception: ', ''),
          ));
        }
        notifyListeners();
      }
    } finally {
      running = false;
      currentTitle = '';
      if (anyMutated) {
        sync.scheduleAutoSync(urgent: true);
      }
      final summary = cancelled
          ? 'Stopped at $processed/$total · $upgraded upgraded (completed upgrades kept)'
          : 'Done: $upgraded upgraded, $unchanged verified${failed > 0 ? ', $failed failed' : ''}';
      statusNote = summary;
      notifyListeners();

      // Always notify user via Android system notification on completion or failure
      await PhoneMediaBridge.showTaskNotification(
        title: cancelled
            ? 'LyricStage Rescan Stopped'
            : failed > 0 && upgraded == 0
                ? 'LyricStage Rescan Finished with Issues'
                : 'LyricStage Rescan Complete (v${LyricsEngine.currentVersion})',
        body: summary,
        isError: failed > 0 && upgraded == 0,
      );
    }
  }
}

/// Full Android Lyric Engine & Batch Rescan Studio Bottom Sheet.
class LyricsRescanSheet extends StatefulWidget {
  final LibraryRepository repo;
  final SyncManager sync;
  final String initialScope;

  const LyricsRescanSheet({
    super.key,
    required this.repo,
    required this.sync,
    this.initialScope = LyricsEngine.scopeOutdated,
  });

  @override
  State<LyricsRescanSheet> createState() => _LyricsRescanSheetState();
}

class _LyricsRescanSheetState extends State<LyricsRescanSheet> {
  late String _scope;
  String _mode = LyricsEngine.modeAiFull;

  @override
  void initState() {
    super.initState();
    _scope = widget.initialScope;
  }

  @override
  Widget build(BuildContext context) {
    final ctrl = MobileRescanController.instance;
    return ListenableBuilder(
      listenable: Listenable.merge([widget.repo, widget.sync, ctrl]),
      builder: (context, _) {
        final breakdown = LyricsEngine.computeBreakdown(widget.repo.songs);
        final protectManual = widget.sync.protectManualLyrics;
        final policy = widget.sync.lyricsEnginePolicy;
        final matchedTargets = LyricsEngine.selectSongsForRescan(
          widget.repo.songs,
          scope: _scope,
          protectManual: protectManual,
        );
        final progressVal =
            ctrl.total > 0 ? (ctrl.processed / ctrl.total).clamp(0.0, 1.0) : 0.0;

        Widget pill(String label, {Color? color}) => Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
              decoration: BoxDecoration(
                color: (color ?? Colors.white).withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(999),
                border: Border.all(
                  color: (color ?? Colors.white).withValues(alpha: 0.25),
                ),
              ),
              child: Text(
                label,
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: FontWeight.w700,
                  color: color ?? Colors.white,
                ),
              ),
            );

        return DraggableScrollableSheet(
          initialChildSize: 0.86,
          minChildSize: 0.5,
          maxChildSize: 0.95,
          expand: false,
          builder: (ctx, scrollCtrl) => SafeArea(
            child: ListView(
              controller: scrollCtrl,
              padding: const EdgeInsets.fromLTRB(18, 12, 18, 28),
              children: [
                Center(
                  child: Container(
                    width: 40,
                    height: 4,
                    margin: const EdgeInsets.only(bottom: 12),
                    decoration: BoxDecoration(
                      color: Colors.white24,
                      borderRadius: BorderRadius.circular(999),
                    ),
                  ),
                ),
                Row(
                  children: [
                    const Icon(Icons.auto_fix_high_rounded,
                        color: Color(0xFFFF8CC6)),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'Lyric Engine v${LyricsEngine.currentVersion} Rescan Studio',
                        style: const TextStyle(
                          fontSize: 16.5,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                    ),
                    IconButton(
                      onPressed: () => Navigator.of(context).pop(),
                      icon: const Icon(Icons.close_rounded, size: 20),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    pill(
                      'v${breakdown.currentVersion} Current: ${breakdown.currentCount}',
                      color: const Color(0xFF6EE7B7),
                    ),
                    pill(
                      'Outdated / Legacy: ${breakdown.outdatedCount}',
                      color: breakdown.outdatedCount > 0
                          ? const Color(0xFFFDE68A)
                          : const Color(0xFF6EE7B7),
                    ),
                    pill('AI / Auto-ASR: ${breakdown.aiAsrCount}'),
                    pill('DB / ID3: ${breakdown.dbCount}'),
                    pill('Manual Protected: ${breakdown.manualCount}'),
                    pill('Missing / BPM: ${breakdown.missingCount}'),
                  ],
                ),
                const SizedBox(height: 14),

                // Engine Rollout Policy Card
                Container(
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: Colors.white.withValues(alpha: 0.05),
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(color: Colors.white12),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      const Text(
                        'Engine Rollout Policy',
                        style: TextStyle(
                            fontSize: 13, fontWeight: FontWeight.w800),
                      ),
                      const SizedBox(height: 6),
                      Wrap(
                        spacing: 8,
                        runSpacing: 6,
                        children: [
                          ChoiceChip(
                            label: const Text('New Songs Only'),
                            selected: policy == LyricsEngine.policyNewOnly,
                            onSelected: (_) => widget.sync.saveLyricsEnginePrefs(
                              policy: LyricsEngine.policyNewOnly,
                            ),
                          ),
                          ChoiceChip(
                            label: const Text('Auto-Upgrade Outdated on Play'),
                            selected: policy == LyricsEngine.policyAutoUpgrade,
                            onSelected: (_) => widget.sync.saveLyricsEnginePrefs(
                              policy: LyricsEngine.policyAutoUpgrade,
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      Text(
                        policy == LyricsEngine.policyAutoUpgrade
                            ? 'Legacy tracks automatically run Free DB + Caption Upgrade to v${LyricsEngine.currentVersion} when played.'
                            : 'Existing songs keep their current lyrics until you tap Rescan below. New imports always use v${LyricsEngine.currentVersion}.',
                        style: const TextStyle(
                            fontSize: 11.5, color: Color(0xAAFFE0F0)),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 14),

                // Scope selector
                const Text(
                  '1. Which songs to rescan',
                  style: TextStyle(fontSize: 13, fontWeight: FontWeight.w800),
                ),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 8,
                  runSpacing: 6,
                  children: [
                    ChoiceChip(
                      label: const Text('Outdated / Legacy'),
                      selected: _scope == LyricsEngine.scopeOutdated,
                      onSelected: ctrl.running
                          ? null
                          : (_) => setState(() => _scope = LyricsEngine.scopeOutdated),
                    ),
                    ChoiceChip(
                      label: const Text('All Songs (even with lyrics)'),
                      selected: _scope == LyricsEngine.scopeAll,
                      onSelected: ctrl.running
                          ? null
                          : (_) => setState(() => _scope = LyricsEngine.scopeAll),
                    ),
                    ChoiceChip(
                      label: const Text('AI & YT Auto-ASR'),
                      selected: _scope == LyricsEngine.scopeAiAndAsr,
                      onSelected: ctrl.running
                          ? null
                          : (_) => setState(() => _scope = LyricsEngine.scopeAiAndAsr),
                    ),
                    ChoiceChip(
                      label: const Text('Missing / BPM'),
                      selected: _scope == LyricsEngine.scopeMissing,
                      onSelected: ctrl.running
                          ? null
                          : (_) => setState(() => _scope = LyricsEngine.scopeMissing),
                    ),
                  ],
                ),
                const SizedBox(height: 14),

                // Mode selector
                const Text(
                  '2. AI analysis mode',
                  style: TextStyle(fontSize: 13, fontWeight: FontWeight.w800),
                ),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 8,
                  runSpacing: 6,
                  children: [
                    ChoiceChip(
                      label: Text(widget.sync.isPcPaired
                          ? 'AI Full Scan (Lyrics + Notes · PC/Phone)'
                          : 'AI Full Scan (Lyrics + Timing + Notes)'),
                      selected: _mode == LyricsEngine.modeAiFull,
                      onSelected: ctrl.running
                          ? null
                          : (_) =>
                              setState(() => _mode = LyricsEngine.modeAiFull),
                    ),
                    ChoiceChip(
                      label: const Text('AI Musical Notes Only'),
                      selected: _mode == LyricsEngine.modeAiNotesOnly,
                      onSelected: ctrl.running
                          ? null
                          : (_) => setState(
                              () => _mode = LyricsEngine.modeAiNotesOnly),
                    ),
                  ],
                ),
                const SizedBox(height: 8),

                SwitchListTile.adaptive(
                  contentPadding: EdgeInsets.zero,
                  value: protectManual,
                  onChanged: ctrl.running
                      ? null
                      : (v) => widget.sync.saveLyricsEnginePrefs(protectManual: v),
                  title: const Text(
                    'Protect manually edited & Tap-Synced lyrics',
                    style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
                  ),
                  subtitle: const Text(
                    'Turn off to force-rescan literally every song including hand-timed ones.',
                    style: TextStyle(fontSize: 11.5, color: Color(0x99FFE0F0)),
                  ),
                ),
                const SizedBox(height: 10),

                // Action button (Start locked while running / Stop-Cancel while active)
                if (ctrl.running)
                  FilledButton.tonalIcon(
                    style: FilledButton.styleFrom(
                      backgroundColor: const Color(0x44EF4444),
                      foregroundColor: const Color(0xFFFECACA),
                      padding: const EdgeInsets.symmetric(vertical: 14),
                    ),
                    onPressed: ctrl.cancelRequested ? null : ctrl.requestCancel,
                    icon: const Icon(Icons.stop_rounded, size: 18),
                    label: Text(ctrl.cancelRequested
                        ? 'Stopping after current song…'
                        : 'Stop / Cancel Rescan'),
                  )
                else
                  FilledButton.icon(
                    style: FilledButton.styleFrom(
                      padding: const EdgeInsets.symmetric(vertical: 14),
                    ),
                    onPressed: matchedTargets.isEmpty
                        ? null
                        : () => ctrl.startBatch(
                              repo: widget.repo,
                              sync: widget.sync,
                              scope: _scope,
                              mode: _mode,
                              protectManual: protectManual,
                            ),
                    icon: const Icon(Icons.refresh_rounded, size: 18),
                    label: Text(
                      matchedTargets.isEmpty
                          ? 'No matching songs to rescan'
                          : 'Rescan ${matchedTargets.length} Song${matchedTargets.length == 1 ? '' : 's'} (v${LyricsEngine.currentVersion})',
                    ),
                  ),

                // Live progress & audit log
                if (ctrl.total > 0 || ctrl.statusNote.isNotEmpty) ...[
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: Colors.black.withValues(alpha: 0.3),
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(color: Colors.white12),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Expanded(
                              child: Text(
                                ctrl.running
                                    ? 'Scanning ${ctrl.processed + 1}/${ctrl.total}: ${ctrl.currentTitle}'
                                    : ctrl.statusNote,
                                style: const TextStyle(
                                    fontSize: 12.5, fontWeight: FontWeight.w800),
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                            if (ctrl.total > 0)
                              Text(
                                '${(progressVal * 100).round()}%',
                                style: const TextStyle(
                                    fontFamily: 'monospace', fontSize: 12),
                              ),
                          ],
                        ),
                        if (ctrl.total > 0) ...[
                          const SizedBox(height: 8),
                          ClipRRect(
                            borderRadius: BorderRadius.circular(999),
                            child: LinearProgressIndicator(
                              value: progressVal,
                              minHeight: 6,
                              backgroundColor: Colors.white12,
                              color: ctrl.cancelled
                                  ? const Color(0xFFFBBF24)
                                  : const Color(0xFFFF8CC6),
                            ),
                          ),
                          const SizedBox(height: 8),
                          Text(
                            'Upgraded: ${ctrl.upgraded} · Verified/Kept: ${ctrl.unchanged}${ctrl.failed > 0 ? ' · Failed: ${ctrl.failed}' : ''}',
                            style: const TextStyle(
                                fontSize: 11.5, color: Color(0xBBFFE0F0)),
                          ),
                        ],
                        if (ctrl.results.isNotEmpty) ...[
                          const SizedBox(height: 10),
                          const Divider(height: 1, color: Colors.white12),
                          const SizedBox(height: 6),
                          for (final r in ctrl.results.take(20))
                            Padding(
                              padding: const EdgeInsets.symmetric(vertical: 4),
                              child: Row(
                                children: [
                                  Expanded(
                                    flex: 4,
                                    child: Text(
                                      r.title,
                                      style: const TextStyle(
                                          fontSize: 11.5,
                                          fontWeight: FontWeight.w700),
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                                  const SizedBox(width: 8),
                                  Expanded(
                                    flex: 5,
                                    child: Text(
                                      '${LyricsEngine.formatOriginString(r.beforeOrigin)} (${LyricsEngine.formatVersionBadge(r.beforeVersion)}) → ${LyricsEngine.formatOriginString(r.afterOrigin)} (${LyricsEngine.formatVersionBadge(r.afterVersion)})',
                                      textAlign: TextAlign.right,
                                      style: TextStyle(
                                        fontSize: 11,
                                        color: r.status == 'upgraded'
                                            ? const Color(0xFF6EE7B7)
                                            : r.status == 'failed'
                                                ? const Color(0xFFFCA5A5)
                                                : const Color(0xAAFFE0F0),
                                      ),
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                        ],
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
        );
      },
    );
  }
}
