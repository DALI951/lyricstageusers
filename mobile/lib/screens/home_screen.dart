import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';
import '../models/song.dart';
import '../services/gemini_client.dart';
import '../services/library_repo.dart';
import '../services/library_sort.dart';
import '../services/lyric_parser.dart';
import '../services/lyrics_engine.dart';
import '../services/media_importer.dart';
import '../services/karaoke_schedule.dart';
import '../services/phone_media_bridge.dart';
import '../services/player_controller.dart';
import '../services/sync_manager.dart';
import '../services/updater_service.dart';
import '../widgets/karaoke_line.dart';
import '../widgets/lyric_auto_scroller.dart';
import '../widgets/notes_stage.dart';
import '../widgets/song_cover.dart';
import 'add_song_sheet.dart';
import 'driving_mode_screen.dart';
import 'edit_song_screen.dart';
import 'lyrics_rescan_sheet.dart';
import 'pc_remote_sheet.dart';
import 'scan_phone_screen.dart';
import 'share_clip_screen.dart';
import 'sync_settings_screen.dart';

class HomeScreen extends StatefulWidget {
  final LibraryRepository repo;
  final SyncManager sync;
  final PlayerController player;

  const HomeScreen({
    super.key,
    required this.repo,
    required this.sync,
    required this.player,
  });

  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> with WidgetsBindingObserver {
  int _tab = 0; // 0 = Library, 1 = Stage, 2 = Add, 3 = Sync
  String _query = '';
  String _filter = 'all'; // all | suno | youtube | local | fav
  String? _activePlaylistId;
  LibrarySortMode _sortMode = LibrarySortMode.newest;
  bool _selectMode = false;
  final Set<String> _selectedIds = {};
  bool _busyBatchDownload = false;
  bool _keepScreenOn = true;
  bool _cinemaMode = false;
  bool _lastWakeLockApplied = false;
  final ValueNotifier<String?> _incomingShare = ValueNotifier<String?>(null);
  String? _lastHandledShareText;
  DateTime _lastHandledShareAt = DateTime.fromMillisecondsSinceEpoch(0);

  bool _busyTransform = false;
  bool _busyRescanSong = false;
  bool _busyAiNotes = false;
  String _stageDisplayMode = 'lyrics'; // 'lyrics' | 'notes' | 'both'
  bool _busyYtDownload = false;
  final Set<String> _autoUpgradedSongIds = <String>{};
  bool _busyAttach = false;
  String _ytDownloadMsg = '';
  AppUpdateInfo? _updateInfo;
  UpdateDownloadState _updState = const UpdateDownloadState();
  bool _dismissedUpdate = false;
  DateTime _lastUpdateCheckAt = DateTime.fromMillisecondsSinceEpoch(0);

  final ScrollController _lyricsScroll = ScrollController();
  int _lastScrolledCue = -99;
  String _scrollSongId = '';
  String _scrollTrackSig = '';
  double _stageHalfPad = 180.0;
  bool _showSyncLivePill = false;
  Timer? _syncLivePillTimer;

  static const String _prefKeepScreenOn = 'ls_keep_screen_on_v1';
  static const String _prefLibrarySort = 'ls_library_sort_v1';
  static const String _prefStageDisplayMode = 'ls_stage_display_mode_v1';

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.player.addListener(_syncWakeLock);
    widget.player.addListener(_maybeAutoUpgradePlayingSong);
    PhoneMediaBridge.setSharedTextListener(_handleIncomingSharedText);
    PhoneMediaBridge.addUpdateDownloadListener(_handleUpdateStateEvent);
    unawaited(_loadUiPrefs());
    unawaited(_checkInitialSharedText());
    unawaited(_checkUpdateSilently());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      unawaited(_refreshUpdateStateOnResume());
      unawaited(_checkInitialSharedText());
    }
  }

  void _handleUpdateStateEvent(Map<String, dynamic> raw) {
    if (!mounted) return;
    final st = UpdateDownloadState.fromMap(raw);
    setState(() {
      _updState = st;
      if (st.isReady) _dismissedUpdate = false;
    });
  }

  Future<void> _refreshUpdateStateOnResume() async {
    final st = await UpdaterService.getCurrentDownloadState();
    if (mounted) {
      setState(() {
        _updState = st;
        if (st.isReady) _dismissedUpdate = false;
      });
    }
    if (!st.isReady &&
        !st.isActive &&
        DateTime.now().difference(_lastUpdateCheckAt) >
            const Duration(minutes: 20)) {
      unawaited(_checkUpdateSilently());
    }
  }

  Future<void> _loadUiPrefs() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final keep = prefs.getBool(_prefKeepScreenOn);
      final savedSort = prefs.getString(_prefLibrarySort);
      final savedDisplayMode = prefs.getString(_prefStageDisplayMode);
      if (mounted) {
        setState(() {
          if (keep != null) _keepScreenOn = keep;
          if (savedSort != null) {
            _sortMode = LibrarySortMode.fromStorage(savedSort);
          }
          if (savedDisplayMode == 'lyrics' ||
              savedDisplayMode == 'notes' ||
              savedDisplayMode == 'both') {
            _stageDisplayMode = savedDisplayMode!;
          }
        });
      }
    } catch (_) {}
    _syncWakeLock();
  }

  Future<void> _setSortModePref(LibrarySortMode mode) async {
    setState(() => _sortMode = mode);
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_prefLibrarySort, mode.name);
    } catch (_) {}
  }

  Future<void> _setStageDisplayMode(String mode) async {
    if (mode != 'lyrics' && mode != 'notes' && mode != 'both') return;
    setState(() => _stageDisplayMode = mode);
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_prefStageDisplayMode, mode);
    } catch (_) {}
  }

  void _onUserDraggedLyrics() {
    _lyricsFocus.notifyUserScroll();
    _syncLivePillTimer?.cancel();
    if (!_showSyncLivePill && mounted) {
      setState(() => _showSyncLivePill = true);
    }
    _syncLivePillTimer = Timer(const Duration(milliseconds: 4600), () {
      if (mounted && _showSyncLivePill) {
        setState(() => _showSyncLivePill = false);
      }
    });
  }

  int _computeTargetLyricIndex(
    List<LyricCue> cues,
    ({int activeIdx, int nextIdx}) idxInfo,
    int nowMs,
  ) {
    if (cues.isEmpty) return -1;
    if (idxInfo.activeIdx >= 0) return idxInfo.activeIdx;
    if (idxInfo.nextIdx == 0) return 0;
    if (idxInfo.nextIdx > 0) {
      // Anticipate the upcoming line smoothly when within 1.1s of vocals starting.
      final nextStart = cues[idxInfo.nextIdx].startMs;
      if (nextStart - nowMs <= 1100) return idxInfo.nextIdx;
      return idxInfo.nextIdx - 1;
    }
    return cues.length - 1;
  }

  void _recenterActiveLyric({bool animate = true, bool force = false}) {
    final song = widget.player.viewedSong;
    if (song == null || song.cues.isEmpty) return;
    if (force) {
      _lyricsFocus.clearUserScrollLock();
      _syncLivePillTimer?.cancel();
      if (_showSyncLivePill && mounted) {
        setState(() => _showSyncLivePill = false);
      }
    }
    final isViewingPlaying = widget.player.isViewingPlaying;
    final nowMs = isViewingPlaying ? widget.player.deckNowMs : 0;
    final idxInfo = isViewingPlaying
        ? findActiveCueIndex(song.cues, nowMs)
        : (activeIdx: 0, nextIdx: 1);
    final targetIdx = _computeTargetLyricIndex(song.cues, idxInfo, nowMs);
    if (targetIdx < 0) return;
    _lastScrolledCue = targetIdx;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _lyricsFocus.focus(
        targetIdx,
        animate: animate,
        force: force,
        topPadding: _stageHalfPad,
      );
    });
  }

  void _openStageTab({bool animateScroll = false}) {
    setState(() => _tab = 1);
    _syncWakeLock();
    _recenterActiveLyric(animate: animateScroll, force: true);
  }

  Future<void> _setKeepScreenOnPref(bool enabled) async {
    setState(() => _keepScreenOn = enabled);
    _syncWakeLock();
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setBool(_prefKeepScreenOn, enabled);
    } catch (_) {}
  }

  void _syncWakeLock() {
    final shouldKeep = _keepScreenOn && _tab == 1 && widget.player.isPlaying;
    if (shouldKeep == _lastWakeLockApplied) return;
    _lastWakeLockApplied = shouldKeep;
    unawaited(PhoneMediaBridge.setKeepScreenOn(shouldKeep));
  }

  void _maybeAutoUpgradePlayingSong() {
    if (widget.sync.lyricsEnginePolicy != LyricsEngine.policyAutoUpgrade) return;
    final song = widget.player.playingSong;
    if (song == null || !LyricsEngine.isOutdated(song)) return;
    if (widget.sync.protectManualLyrics && LyricsEngine.isManualLyrics(song)) {
      return;
    }
    if (_autoUpgradedSongIds.contains(song.id)) return;
    _autoUpgradedSongIds.add(song.id);

    unawaited(() async {
      try {
        final outcome = await MediaImporter.rescanSongLyrics(
          song: song,
          repo: widget.repo,
          mode: LyricsEngine.modeAiFull,
          apiKey: widget.sync.geminiApiKey,
          model: widget.sync.geminiModel,
          markAuditedAsCurrent: true,
          rescanViaPc: widget.sync.isPcPaired
              ? (s, m) => widget.sync.rescanSongOnPc(s.id, mode: m)
              : null,
        );
        if (outcome.status == 'upgraded') {
          widget.sync.scheduleAutoSync(urgent: true);
          if (mounted) {
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(
                content: Text(
                  'Auto-upgraded “${song.title}” → ${LyricsEngine.formatOriginString(outcome.afterOrigin)} (v${LyricsEngine.currentVersion})',
                ),
              ),
            );
          }
        }
      } catch (_) {}
    }());
  }

  Future<void> _checkInitialSharedText() async {
    final text = await PhoneMediaBridge.consumeInitialSharedText();
    if (text != null && text.isNotEmpty && mounted) {
      _handleIncomingSharedText(text);
    }
  }

  void _handleIncomingSharedText(String text) {
    final clean = text.trim();
    if (clean.isEmpty || !mounted) return;
    final now = DateTime.now();
    if (_lastHandledShareText == clean &&
        now.difference(_lastHandledShareAt) < const Duration(milliseconds: 1500)) {
      return;
    }
    _lastHandledShareText = clean;
    _lastHandledShareAt = now;

    // Close any pushed screen/modal sheet so the Add tab is immediately visible.
    Navigator.of(context).popUntil((route) => route.isFirst);
    _incomingShare.value = clean;
    setState(() => _tab = 2);
    _syncWakeLock();

    final link = detectSongLink(clean);
    final label = link?.kind == 'youtube'
        ? 'YouTube link received — ready to import!'
        : link?.kind == 'suno'
            ? 'Suno link received — ready to import!'
            : 'Received shared link/text — ready to import!';
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(label)),
    );
  }

  Future<void> _checkUpdateSilently() async {
    _lastUpdateCheckAt = DateTime.now();
    try {
      final res = await UpdaterService.checkAndAutoDownload();
      if (!mounted) return;
      setState(() {
        if (res.info != null) _updateInfo = res.info;
        _updState = res.state;
        if (res.state.isReady) _dismissedUpdate = false;
      });
    } catch (_) {}
  }

  Future<void> _startInAppUpdate() async {
    // Already downloaded & verified on disk? Launch Android installer immediately!
    if (_updState.isReady) {
      try {
        final st = await PhoneMediaBridge.installApk(_updState.apkPath);
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(
                st == 'needs_permission'
                    ? 'Enable "Allow from this source" for LyricStage, then tap Install Update again.'
                    : 'Installer opened for ${_updState.tag}${_updState.verifiedSha256 ? ' · SHA-256 ✓' : ''}!',
              ),
            ),
          );
        }
      } catch (e) {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(content: Text('Install error: ${e.toString().replaceFirst('Exception: ', '')}')),
          );
        }
      }
      return;
    }

    final info = _updateInfo;
    if (info == null || _updState.isActive) return;
    try {
      final st = await UpdaterService.startBackgroundDownload(info);
      if (mounted) {
        setState(() => _updState = st);
        if (st.isReady) {
          await _startInAppUpdate();
        }
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Update error: ${e.toString().replaceFirst('Exception: ', '')}')),
        );
      }
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    widget.player.removeListener(_syncWakeLock);
    widget.player.removeListener(_maybeAutoUpgradePlayingSong);
    PhoneMediaBridge.setSharedTextListener(null);
    PhoneMediaBridge.removeUpdateDownloadListener(_handleUpdateStateEvent);
    unawaited(PhoneMediaBridge.setKeepScreenOn(false));
    _incomingShare.dispose();
    _syncLivePillTimer?.cancel();
    _lyricsScroll.dispose();
    super.dispose();
  }

  Future<void> _selectTrack(
    SongRecord song,
    String key, {
    bool force = false,
    bool secondary = false,
  }) async {
    if (secondary && key == 'none') {
      widget.player.setTracks(secondary: 'none');
      return;
    }
    if (key == 'original') {
      if (secondary) {
        widget.player.setTracks(secondary: 'original');
      } else {
        widget.player.setTracks(primary: 'original');
      }
      return;
    }
    final cached = song.tracks[key];
    if (!force && LibraryRepository.isTrackCached(song.cues, cached)) {
      if (secondary) {
        widget.player.setTracks(secondary: key);
      } else {
        widget.player.setTracks(primary: key);
      }
      return;
    }
    if (song.cues.isEmpty) return;
    if (!widget.sync.hasApiKey) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Pair with PC or add Gemini API key in Sync tab first.')),
      );
      return;
    }
    final String mode;
    final String targetLang;
    final String label = SyncManager.labelForTrackKey(key);
    if (key == 'phonetic') {
      mode = 'phonetic';
      targetLang = 'en';
    } else if (key == 'english') {
      mode = 'english';
      targetLang = 'en';
    } else if (key.startsWith('lang:')) {
      mode = 'translate';
      targetLang = label;
    } else {
      mode = 'english';
      targetLang = 'en';
    }

    setState(() => _busyTransform = true);
    try {
      final map = await GeminiClient.transformTrack(
        apiKey: widget.sync.geminiApiKey,
        model: widget.sync.geminiModel,
        cues: song.cues,
        mode: mode,
        targetLang: targetLang,
      );
      if (map.isNotEmpty) {
        final normalized =
            LibraryRepository.normalizeTrackMapForCache(song.cues, map);
        final nextTracks = Map<String, Map<String, String>>.from(song.tracks);
        nextTracks[key] = normalized;
        await widget.repo.upsertSong(
          song.copyWith(tracks: nextTracks),
          urgentSync: true,
        );
        if (secondary) {
          widget.player.setTracks(secondary: key);
        } else {
          widget.player.setTracks(primary: key);
        }
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text('$label saved & syncing!'),
            ),
          );
        }
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Transform error: $e')),
        );
      }
    } finally {
      if (mounted) setState(() => _busyTransform = false);
    }
  }

  void _showLanguageSheet(SongRecord song, {bool initialSecondary = false}) {
    var pickingSecondary = initialSecondary;
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: const Color(0xFF1A0D20),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (ctx) {
        return StatefulBuilder(
          builder: (ctx, setSheetState) {
            final currentPrimary = widget.player.primaryTrack;
            final currentSecondary = widget.player.secondaryTrack;
            final currentKey = pickingSecondary ? currentSecondary : currentPrimary;
            final currentDefault = widget.sync.defaultDisplayTrack;
            final options = <({String key, String label, String sub})>[
              if (pickingSecondary)
                (key: 'none', label: 'Off (Single Line)', sub: 'Hide second lyric track'),
              (key: 'original', label: 'Original Lyrics', sub: 'As written / sung'),
              (key: 'english', label: 'English', sub: 'Natural translation'),
              (key: 'phonetic', label: 'Sounds Like', sub: 'English phonetic pronunciation'),
              for (final l in SyncManager.supportedLanguages)
                if (l.code != 'en')
                  (key: 'lang:${l.code}', label: l.name, sub: l.nativeName),
            ];

            return SafeArea(
              child: DraggableScrollableSheet(
                expand: false,
                initialChildSize: 0.68,
                maxChildSize: 0.9,
                builder: (_, scrollCtrl) => Column(
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(18, 16, 18, 8),
                      child: Row(
                        children: [
                          const Icon(Icons.translate_rounded, size: 20),
                          const SizedBox(width: 8),
                          const Expanded(
                            child: Text(
                              'Lyrics Language & Dual-Track',
                              style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800),
                            ),
                          ),
                          if (!pickingSecondary)
                            TextButton(
                              onPressed: () async {
                                await widget.sync.saveLanguagePrefs(defaultTrack: currentPrimary);
                                if (ctx.mounted) Navigator.pop(ctx);
                                if (mounted) {
                                  ScaffoldMessenger.of(context).showSnackBar(
                                    SnackBar(
                                      content: Text(
                                        'Default language set to ${SyncManager.labelForTrackKey(currentPrimary)}.',
                                      ),
                                    ),
                                  );
                                }
                              },
                              child: Text(
                                currentDefault == currentPrimary
                                    ? 'Default ✓'
                                    : 'Set Default',
                                style: const TextStyle(fontSize: 12.5),
                              ),
                            ),
                        ],
                      ),
                    ),
                    Padding(
                      padding: const EdgeInsets.fromLTRB(18, 0, 18, 8),
                      child: Wrap(
                        spacing: 8,
                        children: [
                          ChoiceChip(
                            label: Text(
                              'Main: ${SyncManager.labelForTrackKey(currentPrimary)}',
                              style: const TextStyle(fontSize: 12),
                            ),
                            selected: !pickingSecondary,
                            onSelected: (_) => setSheetState(() => pickingSecondary = false),
                            visualDensity: VisualDensity.compact,
                          ),
                          ChoiceChip(
                            label: Text(
                              currentSecondary == 'none'
                                  ? '2nd Line: Off'
                                  : '2nd Line: ${SyncManager.labelForTrackKey(currentSecondary)}',
                              style: const TextStyle(fontSize: 12),
                            ),
                            selected: pickingSecondary,
                            onSelected: (_) => setSheetState(() => pickingSecondary = true),
                            visualDensity: VisualDensity.compact,
                          ),
                        ],
                      ),
                    ),
                    const Divider(height: 1, color: Color(0x1FFFFFFF)),
                    Expanded(
                      child: ListView.builder(
                        controller: scrollCtrl,
                        itemCount: options.length,
                        itemBuilder: (_, i) {
                          final opt = options[i];
                          final isSelected = currentKey == opt.key;
                          final isCached = opt.key == 'original' ||
                              opt.key == 'none' ||
                              LibraryRepository.isTrackCached(
                                  song.cues, song.tracks[opt.key]);
                          final isDef = !pickingSecondary && currentDefault == opt.key;
                          return ListTile(
                            dense: true,
                            title: Text(
                              '${opt.label}${isCached && opt.key != 'original' && opt.key != 'none' ? ' ✓' : ''}',
                              style: TextStyle(
                                fontWeight: isSelected ? FontWeight.w800 : FontWeight.w500,
                              ),
                            ),
                            subtitle: Text(
                              isDef ? '${opt.sub} · Default for all songs' : opt.sub,
                              style: const TextStyle(fontSize: 11.5, color: Color(0x99FFE0F0)),
                            ),
                            trailing: isSelected
                                ? const Icon(Icons.check_circle, color: Color(0xFFFF72D2), size: 19)
                                : (!pickingSecondary
                                    ? IconButton(
                                        icon: Icon(
                                          isDef ? Icons.star_rounded : Icons.star_border_rounded,
                                          size: 18,
                                          color: isDef ? const Color(0xFFFFB74D) : Colors.white38,
                                        ),
                                        tooltip: 'Set as default display language',
                                        onPressed: () async {
                                          await widget.sync.saveLanguagePrefs(defaultTrack: opt.key);
                                          if (ctx.mounted) Navigator.pop(ctx);
                                          await _selectTrack(song, opt.key);
                                        },
                                      )
                                    : null),
                            onTap: () {
                              Navigator.pop(ctx);
                              _selectTrack(song, opt.key, secondary: pickingSecondary);
                            },
                          );
                        },
                      ),
                    ),
                  ],
                ),
              ),
            );
          },
        );
      },
    );
  }

  Future<void> _attachLocalAudio(SongRecord song) async {
    if (_busyAttach) return;
    setState(() => _busyAttach = true);
    try {
      final picked = await PhoneMediaBridge.pickSingleAudioFile();
      if (picked == null) return;
      final updated = await MediaImporter.attachAudioFileToSong(
        song: song,
        file: picked.file,
        displayName: picked.name,
        repo: widget.repo,
      );
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Attached “${picked.name}” to “${updated.title}”!')),
        );
      }
      await widget.player.playSong(updated.id);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Attach failed: $e')),
        );
      }
    } finally {
      if (mounted) setState(() => _busyAttach = false);
    }
  }

  void _openScanPhone() {
    Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => ScanPhoneScreen(
          repo: widget.repo,
          sync: widget.sync,
        ),
      ),
    );
  }

  void _openPcRemoteSheet() {
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: const Color(0xFF1A0D20),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(22)),
      ),
      builder: (_) => PcRemoteSheet(
        sync: widget.sync,
        player: widget.player,
        onToast: (msg) {
          if (mounted) {
            ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
          }
        },
      ),
    );
  }

  void _openDrivingMode() {
    Navigator.of(context)
        .push(
          MaterialPageRoute(
            builder: (_) => DrivingModeScreen(player: widget.player),
          ),
        )
        .then((_) => _syncWakeLock());
  }

  void _openShareClip(SongRecord song, {int initialIndex = 0}) {
    Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => ShareClipScreen(
          song: song,
          repo: widget.repo,
          sync: widget.sync,
          primaryTrack: widget.player.primaryTrack,
          secondaryTrack: widget.player.secondaryTrack,
          initialStartIndex: initialIndex,
        ),
      ),
    );
  }

  void _openRescanStudio({String initialScope = LyricsEngine.scopeOutdated}) {
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: const Color(0xFF1A0D20),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(22)),
      ),
      builder: (_) => LyricsRescanSheet(
        repo: widget.repo,
        sync: widget.sync,
        initialScope: initialScope,
      ),
    );
  }

  Future<void> _rescanSingleSong(
    SongRecord song, {
    String mode = LyricsEngine.modeAiFull,
  }) async {
    if (_busyRescanSong || _busyAiNotes) return;
    setState(() => _busyRescanSong = true);
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          mode == LyricsEngine.modeAiNotesOnly
              ? 'Gemini AI is listening to “${song.title}” for musical notes…'
              : 'Gemini AI is listening to “${song.title}” for lyrics, timing & notes…',
        ),
      ),
    );
    try {
      final outcome = await MediaImporter.rescanSongLyrics(
        song: song,
        repo: widget.repo,
        mode: mode,
        apiKey: widget.sync.geminiApiKey,
        model: widget.sync.geminiModel,
        markAuditedAsCurrent: true,
        rescanViaPc: widget.sync.isPcPaired
            ? (s, m) => widget.sync.rescanSongOnPc(s.id, mode: m)
            : null,
      );
      if (outcome.status == 'upgraded' ||
          outcome.afterVersion != outcome.beforeVersion) {
        widget.sync.scheduleAutoSync(urgent: true);
      }
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            outcome.status == 'upgraded'
                ? 'AI updated “${song.title}”: ${outcome.detail}!'
                : outcome.detail,
          ),
        ),
      );
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('AI scan failed: $e')),
        );
      }
    } finally {
      if (mounted) setState(() => _busyRescanSong = false);
    }
  }

  Future<void> _generateNotesForSong(SongRecord song) async {
    if (_busyAiNotes || _busyRescanSong) return;
    setState(() => _busyAiNotes = true);
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text('Gemini AI is extracting musical notes for “${song.title}”…'),
      ),
    );
    try {
      final outcome = await MediaImporter.rescanSongLyrics(
        song: song,
        repo: widget.repo,
        mode: LyricsEngine.modeAiNotesOnly,
        apiKey: widget.sync.geminiApiKey,
        model: widget.sync.geminiModel,
        rescanViaPc: widget.sync.isPcPaired
            ? (s, m) => widget.sync.rescanSongOnPc(s.id, mode: m)
            : null,
      );
      if (outcome.status == 'upgraded') {
        widget.sync.scheduleAutoSync(urgent: true);
      }
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(outcome.detail)),
      );
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('AI notes failed: $e')),
        );
      }
    } finally {
      if (mounted) setState(() => _busyAiNotes = false);
    }
  }

  Future<void> _sendSongDirectlyToPc(SongRecord song) async {
    if (!widget.sync.isPcPaired) {
      _openPcRemoteSheet();
      return;
    }
    try {
      final posSec =
          widget.player.playingSong?.id == song.id ? widget.player.currentSec : 0.0;
      await widget.player.pauseIfPlaying();
      final msg = await widget.sync.sendSongToPcHandoff(
        song: song,
        startSec: posSec,
        queueIds: widget.player.queue,
        queueIndex: widget.player.queueIndex,
        shuffle: widget.player.shuffle,
        repeatMode: widget.player.repeatMode.name,
      );
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              'Send to PC failed: ${e.toString().replaceFirst('Exception: ', '')}',
            ),
          ),
        );
      }
    }
  }

  Future<void> _downloadYtAudio(SongRecord song) async {
    if (_busyYtDownload) return;
    setState(() {
      _busyYtDownload = true;
      _ytDownloadMsg = 'Starting…';
    });
    try {
      final res = await MediaImporter.downloadAudioForExistingYouTubeSong(
        song: song,
        repo: widget.repo,
        apiKey: widget.sync.geminiApiKey,
        model: widget.sync.geminiModel,
        fetchFromCloud: widget.sync.tryDownloadAudioFromCloudOrDrive,
        fetchFromPc: widget.sync.tryDownloadAudioFromPcLan,
        onProgress: (m) => mounted ? setState(() => _ytDownloadMsg = m) : null,
      );
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              'Saved to ${res.musicPath} — background playback & cloud sync ready!',
            ),
          ),
        );
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Download failed: ${e.toString().replaceFirst('Exception: ', '')}')),
        );
      }
    } finally {
      if (mounted) {
        setState(() {
          _busyYtDownload = false;
          _ytDownloadMsg = '';
        });
      }
    }
  }

  Future<void> _fetchSunoAudio(SongRecord song) async {
    if (_busyYtDownload) return;
    setState(() {
      _busyYtDownload = true;
      _ytDownloadMsg = 'Checking Cloud DB & Suno…';
    });
    try {
      final f = await MediaImporter.ensureSunoAudioCached(
        song,
        widget.repo,
        fetchFromCloud: widget.sync.tryDownloadAudioFromCloudOrDrive,
        fetchFromPc: widget.sync.tryDownloadAudioFromPcLan,
        onProgress: (m) => mounted ? setState(() => _ytDownloadMsg = m) : null,
      );
      if (mounted) {
        if (f != null) {
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(
              content: Text('Saved MP3 to Music/LyricStage/ — ready to play!'),
            ),
          );
          await widget.player.playSong(song.id);
        } else {
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(
              content: Text(
                'Suno blocks direct MP3 download (403 / encoded stream). Tap "Open Suno" to download it once, then "Attach MP3" — it syncs to your Cloud DB & PC automatically.',
              ),
              duration: Duration(seconds: 6),
            ),
          );
        }
      }
    } finally {
      if (mounted) {
        setState(() {
          _busyYtDownload = false;
          _ytDownloadMsg = '';
        });
      }
    }
  }

  Future<void> _exportSongToMusic(SongRecord song) async {
    final f = widget.repo.getAudioFile(song);
    if (f == null) return;
    final out = await MediaImporter.exportSongAudioToMusicFolder(song, f);
    if (mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            out.isNotEmpty
                ? 'Saved to $out!'
                : 'Could not export to Music/LyricStage/.',
          ),
        ),
      );
    }
  }

  void _openAddSheet() {
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: const Color(0xFF1A0D20),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(22)),
      ),
      builder: (_) => AddSongSheet(
        repo: widget.repo,
        sync: widget.sync,
        onImported: _onSongImported,
      ),
    );
  }

  void _onSongImported(SongRecord song) {
    widget.player.viewSong(song.id);
    _openStageTab();
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text('Imported ${song.title} — syncing automatically!')),
    );
  }

  void _openEditSong(SongRecord song, {bool tapSync = false}) {
    Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => EditSongScreen(
          song: song,
          repo: widget.repo,
          player: widget.player,
          startInTapSync: tapSync,
        ),
      ),
    );
  }

  /// The "Add" tab: the SAME add-song form as the sheet, but as a permanent
  /// page. The sheet entry point was too easy to miss, so adding songs is now a
  /// bottom-bar tab.
  Widget _buildAddTab() {
    return AddSongSheet(
      repo: widget.repo,
      sync: widget.sync,
      embedded: true,
      incomingShare: _incomingShare,
      onImported: _onSongImported,
    );
  }

  void _showQueueSheet() {
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: const Color(0xFF1A0D20),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (ctx) => ListenableBuilder(
        listenable: Listenable.merge([widget.player, widget.repo]),
        builder: (context, _) {
          final p = widget.player;
          final queueIds = p.queue;
          final curIdx = p.queueIndex;
          return SafeArea(
            child: DraggableScrollableSheet(
              expand: false,
              initialChildSize: 0.65,
              maxChildSize: 0.9,
              builder: (_, scrollCtrl) => Column(
                children: [
                  Padding(
                    padding: const EdgeInsets.fromLTRB(18, 16, 12, 8),
                    child: Row(
                      children: [
                        const Icon(Icons.queue_music_rounded, size: 20),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            'Up Next Queue (${queueIds.length})',
                            style: const TextStyle(
                              fontSize: 16,
                              fontWeight: FontWeight.w800,
                            ),
                          ),
                        ),
                        if (queueIds.length > curIdx + 1)
                          TextButton(
                            onPressed: p.clearUpcomingQueue,
                            child: const Text('Clear Upcoming'),
                          ),
                      ],
                    ),
                  ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                    child: Wrap(
                      spacing: 8,
                      runSpacing: 6,
                      children: [
                        FilterChip(
                          avatar: const Icon(Icons.shuffle_rounded, size: 15),
                          label: Text(
                            p.shuffle ? 'Shuffle On' : 'Shuffle Off',
                            style: const TextStyle(fontSize: 11.5),
                          ),
                          selected: p.shuffle,
                          onSelected: (_) => p.toggleShuffle(),
                          visualDensity: VisualDensity.compact,
                        ),
                        ActionChip(
                          avatar: Icon(
                            p.repeatMode == RepeatModeKind.one
                                ? Icons.repeat_one_rounded
                                : Icons.repeat_rounded,
                            size: 15,
                          ),
                          label: Text(
                            'Repeat: ${p.repeatMode.name}',
                            style: const TextStyle(fontSize: 11.5),
                          ),
                          onPressed: p.cycleRepeat,
                          visualDensity: VisualDensity.compact,
                        ),
                        FilterChip(
                          avatar: const Icon(Icons.radio_rounded, size: 15),
                          label: Text(
                            p.autoDj ? 'Auto-DJ On' : 'Auto-DJ',
                            style: const TextStyle(fontSize: 11.5),
                          ),
                          selected: p.autoDj,
                          onSelected: (_) => p.toggleAutoDj(),
                          visualDensity: VisualDensity.compact,
                        ),
                      ],
                    ),
                  ),
                  const Divider(height: 1, color: Color(0x1FFFFFFF)),
                  Expanded(
                    child: queueIds.isEmpty
                        ? const Center(
                            child: Text(
                              'Queue is empty. Tap any song to start playing or long-press a song to add it here.',
                              textAlign: TextAlign.center,
                              style: TextStyle(color: Color(0x99FFE0F0)),
                            ),
                          )
                        : ReorderableListView.builder(
                            scrollController: scrollCtrl,
                            buildDefaultDragHandles: false,
                            itemCount: queueIds.length,
                            onReorderItem: p.reorderQueue,
                            itemBuilder: (_, i) {
                              final sid = queueIds[i];
                              final s = widget.repo.getById(sid);
                              final isCur = i == curIdx;
                              return Dismissible(
                                key: ValueKey('q_$sid'),
                                direction: DismissDirection.endToStart,
                                background: Container(
                                  alignment: Alignment.centerRight,
                                  padding: const EdgeInsets.only(right: 18),
                                  color: const Color(0x55F87171),
                                  child: const Icon(Icons.delete_outline,
                                      color: Color(0xFFFCA5A5)),
                                ),
                                onDismissed: (_) => p.removeFromQueueAt(i),
                                child: ListTile(
                                  dense: true,
                                  tileColor: isCur
                                      ? const Color(0x28FF72D2)
                                      : null,
                                  leading: s != null
                                      ? SongCover(song: s, repo: widget.repo, size: 40, radius: 8)
                                      : const Icon(Icons.music_note),
                                  title: Text(
                                    s?.title ?? 'Removed track',
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontWeight: isCur ? FontWeight.w800 : FontWeight.w600,
                                      color: isCur ? const Color(0xFFFFB3DB) : Colors.white,
                                    ),
                                  ),
                                  subtitle: Text(
                                    isCur
                                        ? 'Now Playing'
                                        : (s?.artist.isNotEmpty == true ? s!.artist : 'Queued'),
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: const TextStyle(fontSize: 11.5, color: Color(0x99FFE0F0)),
                                  ),
                                  trailing: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      IconButton(
                                        icon: const Icon(Icons.close, size: 17),
                                        tooltip: 'Remove from queue',
                                        onPressed: () => p.removeFromQueueAt(i),
                                      ),
                                      ReorderableDragStartListener(
                                        index: i,
                                        child: const Padding(
                                          padding: EdgeInsets.symmetric(horizontal: 6),
                                          child: Icon(Icons.drag_handle_rounded,
                                              size: 20, color: Colors.white54),
                                        ),
                                      ),
                                    ],
                                  ),
                                  onTap: () {
                                    Navigator.pop(ctx);
                                    p.playQueueIndex(i);
                                  },
                                ),
                              );
                            },
                          ),
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }

  void _showVolumeSheet() {
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: const Color(0xFF1A0D20),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (_) => StatefulBuilder(
        builder: (ctx, setSheetState) => ListenableBuilder(
          listenable: Listenable.merge([
            widget.player,
            widget.player.positionNotifier,
            widget.repo,
          ]),
          builder: (context, _) {
            final p = widget.player;
            final deck = p.playingSong;
            return SafeArea(
              child: SingleChildScrollView(
                padding: const EdgeInsets.all(20),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const Text('Deck & Practice Controls',
                        style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800)),
                    const SizedBox(height: 12),
                    Row(
                      children: [
                        IconButton(
                          onPressed: p.toggleMute,
                          icon: Icon(p.muted || p.volume < 0.01
                              ? Icons.volume_off
                              : Icons.volume_up),
                        ),
                        Expanded(
                          child: Slider(
                            value: p.muted ? 0 : p.volume,
                            onChanged: p.setVolume,
                          ),
                        ),
                        Text('${((p.muted ? 0 : p.volume) * 100).round()}%'),
                      ],
                    ),
                    Wrap(
                      spacing: 8,
                      runSpacing: 6,
                      alignment: WrapAlignment.center,
                      children: [
                        FilterChip(
                          label: const Text('Shuffle'),
                          selected: p.shuffle,
                          onSelected: (_) => p.toggleShuffle(),
                        ),
                        ActionChip(
                          label: Text('Repeat: ${p.repeatMode.name}'),
                          onPressed: p.cycleRepeat,
                        ),
                        FilterChip(
                          avatar: const Icon(Icons.radio_rounded, size: 15),
                          label: const Text('Auto-DJ Radio'),
                          selected: p.autoDj,
                          onSelected: (_) => p.toggleAutoDj(),
                        ),
                        FilterChip(
                          avatar: const Icon(Icons.graphic_eq_rounded, size: 15),
                          label: const Text('Smart Silence Trim'),
                          selected: p.smartSilenceTrim,
                          onSelected: (_) => p.toggleSmartSilenceTrim(),
                        ),
                      ],
                    ),
                    const SizedBox(height: 10),
                    Row(
                      children: [
                        const Icon(Icons.speed_rounded, size: 17),
                        const SizedBox(width: 6),
                        const Text(
                          'Playback Speed',
                          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
                        ),
                        const Spacer(),
                        Text(
                          '${p.playbackRate}×',
                          style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
                        ),
                      ],
                    ),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: [
                        for (final spd in const [0.75, 0.85, 1.0, 1.15, 1.25])
                          ChoiceChip(
                            label: Text('$spd×', style: const TextStyle(fontSize: 11.5)),
                            selected: (p.playbackRate - spd).abs() < 0.01,
                            onSelected: (_) => p.setPlaybackRate(spd),
                            visualDensity: VisualDensity.compact,
                          ),
                      ],
                    ),
                    const SizedBox(height: 14),
                    // Pitch / Key Shift (-6 .. +6 semitones)
                    Row(
                      children: [
                        const Icon(Icons.music_note_rounded, size: 17),
                        const SizedBox(width: 6),
                        const Text(
                          'Key / Pitch Shift',
                          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
                        ),
                        const Spacer(),
                        if (p.pitchSemitones != 0)
                          TextButton(
                            onPressed: () => p.setPitchSemitones(0),
                            style: TextButton.styleFrom(
                              visualDensity: VisualDensity.compact,
                            ),
                            child: const Text('Reset'),
                          ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        IconButton.filledTonal(
                          onPressed: p.pitchSemitones > -6
                              ? () => p.setPitchSemitones(p.pitchSemitones - 1)
                              : null,
                          icon: const Icon(Icons.remove, size: 18),
                          tooltip: 'Lower 1 semitone',
                        ),
                        Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 16),
                          child: Text(
                            p.pitchSemitones == 0
                                ? 'Original Key (0 st)'
                                : '${p.pitchSemitones > 0 ? '+' : ''}${p.pitchSemitones} semitone${p.pitchSemitones.abs() == 1 ? '' : 's'}',
                            style: const TextStyle(
                              fontWeight: FontWeight.w700,
                              fontFamily: 'monospace',
                            ),
                          ),
                        ),
                        IconButton.filledTonal(
                          onPressed: p.pitchSemitones < 6
                              ? () => p.setPitchSemitones(p.pitchSemitones + 1)
                              : null,
                          icon: const Icon(Icons.add, size: 18),
                          tooltip: 'Raise 1 semitone',
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    // A-B Practice Loop
                    Row(
                      children: [
                        const Icon(Icons.repeat_rounded, size: 17),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            p.hasActiveLoop
                                ? 'A–B Loop (${formatDuration(p.loopA!)} → ${formatDuration(p.loopB!)})'
                                : p.loopA != null
                                    ? 'A–B Loop (A: ${formatDuration(p.loopA!)} · set B)'
                                    : 'A–B Practice Loop',
                            style: const TextStyle(
                              fontSize: 13,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                        if (p.hasLoopPoints)
                          TextButton(
                            onPressed: p.clearLoop,
                            style: TextButton.styleFrom(
                              visualDensity: VisualDensity.compact,
                            ),
                            child: const Text('Clear'),
                          ),
                      ],
                    ),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 8,
                      runSpacing: 6,
                      children: [
                        FilledButton.tonalIcon(
                          onPressed: deck == null ? null : () => p.setLoopA(),
                          icon: const Icon(Icons.first_page_rounded, size: 16),
                          label: Text(
                            p.loopA != null
                                ? 'A: ${formatDuration(p.loopA!)}'
                                : 'Set A (${formatDuration(p.currentSec)})',
                            style: const TextStyle(fontSize: 12),
                          ),
                        ),
                        FilledButton.tonalIcon(
                          onPressed: deck == null ? null : () => p.setLoopB(),
                          icon: const Icon(Icons.last_page_rounded, size: 16),
                          label: Text(
                            p.loopB != null
                                ? 'B: ${formatDuration(p.loopB!)}'
                                : 'Set B (${formatDuration(p.currentSec)})',
                            style: const TextStyle(fontSize: 12),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 14),
                    Row(
                      children: [
                        const Icon(Icons.bedtime_outlined, size: 17),
                        const SizedBox(width: 6),
                        Text(
                          p.hasSleepTimer
                              ? 'Sleep Timer (${p.sleepTimerLabel})'
                              : 'Sleep Timer',
                          style: const TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: [
                        ChoiceChip(
                          label: const Text('Off', style: TextStyle(fontSize: 11.5)),
                          selected: p.sleepTimerMode == SleepTimerMode.off,
                          onSelected: (_) => p.cancelSleepTimer(),
                          visualDensity: VisualDensity.compact,
                        ),
                        for (final mins in const [15, 30, 60])
                          ActionChip(
                            label: Text('${mins}m', style: const TextStyle(fontSize: 11.5)),
                            onPressed: () => p.setSleepTimerMinutes(mins),
                            visualDensity: VisualDensity.compact,
                          ),
                        ChoiceChip(
                          label: const Text('End of song', style: TextStyle(fontSize: 11.5)),
                          selected: p.sleepTimerMode == SleepTimerMode.endOfTrack,
                          onSelected: (_) => p.setSleepTimerEndOfTrack(),
                          visualDensity: VisualDensity.compact,
                        ),
                      ],
                    ),
                    SwitchListTile(
                      contentPadding: EdgeInsets.zero,
                      dense: true,
                      value: _keepScreenOn,
                      onChanged: (v) async {
                        await _setKeepScreenOnPref(v);
                        setSheetState(() {});
                      },
                      title: const Text(
                        'Keep screen awake on Stage',
                        style: TextStyle(fontSize: 13),
                      ),
                      subtitle: const Text(
                        'Prevents screen dimming while singing lyrics',
                        style: TextStyle(fontSize: 11),
                      ),
                    ),
                    if (deck != null) ...[
                      const SizedBox(height: 8),
                      Row(
                        children: [
                          const Icon(Icons.av_timer_rounded, size: 17),
                          const SizedBox(width: 6),
                          const Text(
                            'Lyric Sync Offset',
                            style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
                          ),
                          const Spacer(),
                          Text(
                            '${deck.syncOffsetMs >= 0 ? '+' : ''}${deck.syncOffsetMs} ms',
                            style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
                          ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        alignment: WrapAlignment.center,
                        children: [
                          ActionChip(
                            label: const Text('-0.5s', style: TextStyle(fontSize: 11.5)),
                            visualDensity: VisualDensity.compact,
                            onPressed: () =>
                                widget.repo.adjustSyncOffset(deck.id, deck.syncOffsetMs - 500),
                          ),
                          ActionChip(
                            label: const Text('-0.1s', style: TextStyle(fontSize: 11.5)),
                            visualDensity: VisualDensity.compact,
                            onPressed: () =>
                                widget.repo.adjustSyncOffset(deck.id, deck.syncOffsetMs - 100),
                          ),
                          ActionChip(
                            label: const Text('Reset 0', style: TextStyle(fontSize: 11.5)),
                            visualDensity: VisualDensity.compact,
                            onPressed: deck.syncOffsetMs == 0
                                ? null
                                : () => widget.repo.adjustSyncOffset(deck.id, 0),
                          ),
                          ActionChip(
                            label: const Text('+0.1s', style: TextStyle(fontSize: 11.5)),
                            visualDensity: VisualDensity.compact,
                            onPressed: () =>
                                widget.repo.adjustSyncOffset(deck.id, deck.syncOffsetMs + 100),
                          ),
                          ActionChip(
                            label: const Text('+0.5s', style: TextStyle(fontSize: 11.5)),
                            visualDensity: VisualDensity.compact,
                            onPressed: () =>
                                widget.repo.adjustSyncOffset(deck.id, deck.syncOffsetMs + 500),
                          ),
                        ],
                      ),
                    ],
                  ],
                ),
              ),
            );
          },
        ),
      ),
    );
  }

  Future<void> _createPlaylistDialog() async {
    final ctrl = TextEditingController();
    final name = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('New Playlist'),
        content: TextField(
          controller: ctrl,
          autofocus: true,
          decoration: const InputDecoration(hintText: 'Playlist name'),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, ctrl.text.trim()),
            child: const Text('Create'),
          ),
        ],
      ),
    );
    if (name != null && name.isNotEmpty) {
      await widget.repo.createPlaylist(name);
    }
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: Listenable.merge([widget.repo, widget.sync, widget.player]),
      builder: (context, _) {
        final viewed = widget.player.viewedSong;
        final deck = widget.player.playingSong;
        final pal = (viewed ?? deck)?.palette ?? const SongPalette();

        return Stack(
          children: [
            Scaffold(
              backgroundColor: pal.bgDeep,
              body: Container(
                decoration: BoxDecoration(
                  gradient: RadialGradient(
                    center: const Alignment(-0.6, -0.8),
                    radius: 1.4,
                    colors: [
                      pal.orb1.withValues(alpha: 0.28),
                      pal.bgMid.withValues(alpha: 0.65),
                      pal.bgDeep,
                    ],
                  ),
                ),
                child: SafeArea(
                  bottom: false,
                  child: Column(
                    children: [
                      if (_tab != 1) _buildTopBar(pal),
                      if (_tab != 1 &&
                          (_updState.isReady ||
                              _updState.isActive ||
                              _updateInfo?.hasUpdate == true) &&
                          !_dismissedUpdate)
                        Container(
                          margin: const EdgeInsets.fromLTRB(14, 0, 14, 6),
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                          decoration: BoxDecoration(
                            color: _updState.isReady
                                ? const Color(0x2810B981)
                                : pal.accent.withValues(alpha: 0.16),
                            borderRadius: BorderRadius.circular(12),
                            border: Border.all(
                              color: _updState.isReady
                                  ? const Color(0xAA34D399)
                                  : pal.accent.withValues(alpha: 0.45),
                            ),
                          ),
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Row(
                                children: [
                                  Icon(
                                    _updState.isReady
                                        ? Icons.install_mobile_rounded
                                        : Icons.system_update_rounded,
                                    size: 17,
                                    color: _updState.isReady
                                        ? const Color(0xFF6EE7B7)
                                        : pal.lit,
                                  ),
                                  const SizedBox(width: 8),
                                  Expanded(
                                    child: Text(
                                      _updState.isReady
                                          ? 'Update ${_updState.tag} downloaded & ready!'
                                          : _updState.isActive
                                              ? (_updState.label.isNotEmpty
                                                  ? _updState.label
                                                  : 'Downloading update ${_updState.tag}…')
                                              : 'Update ${_updateInfo?.latestTag ?? _updState.tag} available',
                                      style: const TextStyle(
                                          fontSize: 12, fontWeight: FontWeight.w700),
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                                  if (!_updState.isActive) ...[
                                    FilledButton(
                                      onPressed: _startInAppUpdate,
                                      style: FilledButton.styleFrom(
                                        visualDensity: VisualDensity.compact,
                                        padding: const EdgeInsets.symmetric(horizontal: 10),
                                        backgroundColor: _updState.isReady
                                            ? const Color(0xFF34D399)
                                            : pal.accent,
                                        foregroundColor: Colors.black,
                                      ),
                                      child: Text(
                                        _updState.isReady
                                            ? 'Install Update'
                                            : 'Resume Download',
                                        style: const TextStyle(
                                            fontSize: 11.5, fontWeight: FontWeight.w800),
                                      ),
                                    ),
                                    IconButton(
                                      visualDensity: VisualDensity.compact,
                                      padding: EdgeInsets.zero,
                                      constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
                                      icon: const Icon(Icons.close, size: 16),
                                      onPressed: () => setState(() => _dismissedUpdate = true),
                                    ),
                                  ],
                                ],
                              ),
                              if (_updState.isActive) ...[
                                const SizedBox(height: 6),
                                LinearProgressIndicator(
                                  value: _updState.progress > 0 ? _updState.progress : null,
                                  minHeight: 3.5,
                                  borderRadius: BorderRadius.circular(4),
                                ),
                              ],
                            ],
                          ),
                        ),
                      Expanded(
                        child: IndexedStack(
                          index: _tab,
                          children: [
                            _buildLibraryTab(pal),
                            _buildStageTab(pal, viewed),
                            _buildAddTab(),
                            SyncSettingsScreen(sync: widget.sync),
                          ],
                        ),
                      ),
                      if (deck != null && !(_cinemaMode && _tab == 1))
                        _buildSinglePlayerDock(pal, deck),
                      if (!(_cinemaMode && _tab == 1))
                        NavigationBar(
                        height: 60,
                        backgroundColor: const Color(0xCC0D0714),
                        indicatorColor: pal.accent.withValues(alpha: 0.25),
                        selectedIndex: _tab,
                        onDestinationSelected: (i) {
                          setState(() {
                            _tab = i;
                            if (i != 1) _cinemaMode = false;
                          });
                          _syncWakeLock();
                          if (i == 1) {
                            _recenterActiveLyric(animate: false, force: true);
                          }
                        },
                        destinations: const [
                          NavigationDestination(
                            icon: Icon(Icons.library_music_outlined),
                            selectedIcon: Icon(Icons.library_music),
                            label: 'Library',
                          ),
                          NavigationDestination(
                            icon: Icon(Icons.lyrics_outlined),
                            selectedIcon: Icon(Icons.lyrics),
                            label: 'Stage',
                          ),
                          NavigationDestination(
                            icon: Icon(Icons.add_circle_outline),
                            selectedIcon: Icon(Icons.add_circle),
                            label: 'Add',
                          ),
                          NavigationDestination(
                            icon: Icon(Icons.sync_outlined),
                            selectedIcon: Icon(Icons.sync),
                            label: 'Sync',
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
              floatingActionButton: _tab == 0
                  ? Padding(
                      padding: EdgeInsets.only(bottom: deck != null ? 112 : 12),
                      child: FloatingActionButton(
                        backgroundColor: pal.accent,
                        foregroundColor: Colors.black,
                        onPressed: _openAddSheet,
                        child: const Icon(Icons.add),
                      ),
                    )
                  : null,
            ),
          ],
        );
      },
    );
  }

  Widget _buildTopBar(SongPalette pal) {
    final s = widget.sync;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 12, 6),
      child: Row(
        children: [
          Container(
            width: 32,
            height: 32,
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(9),
              gradient: LinearGradient(colors: [pal.orb1, pal.orb2]),
            ),
            child: const Icon(Icons.graphic_eq, size: 18, color: Colors.white),
          ),
          const SizedBox(width: 10),
          const Text(
            'LyricStage',
            style: TextStyle(fontSize: 18, fontWeight: FontWeight.w900, letterSpacing: -0.4),
          ),
          const Spacer(),
          IconButton(
            tooltip: s.isPcPaired
                ? 'PC Remote Control & Send to PC'
                : 'Pair PC for Remote Control & Send to PC',
            icon: Icon(
              Icons.cast_connected_rounded,
              size: 22,
              color: s.isPcPaired ? pal.lit : Colors.white54,
            ),
            onPressed: _openPcRemoteSheet,
          ),
          IconButton(
            tooltip: 'Listening Stats & Library Health',
            icon: const Icon(Icons.bar_chart_rounded, size: 22),
            onPressed: _showStatsSheet,
          ),
          IconButton(
            tooltip: 'Scan phone for MP3s (opt-in)',
            icon: const Icon(Icons.manage_search_rounded, size: 22),
            onPressed: _openScanPhone,
          ),
          ActionChip(
            avatar: s.busy
                ? const SizedBox(
                    width: 13,
                    height: 13,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Icon(
                    s.isCloudConfigured || s.isDriveBackupConfigured
                            ? Icons.cloud_done
                            : s.isPcPaired
                                ? Icons.wifi
                                : Icons.cloud_off,
                    size: 15,
                    color: s.hasAnySyncChannel
                        ? const Color(0xFF6EE7B7)
                        : Colors.white54,
                  ),
            label: Text(
              s.busy
                  ? 'Syncing…'
                  : (s.isDriveBackupConfigured
                          ? 'Drive'
                          : s.isCloudConfigured
                              ? 'Synced'
                              : s.isPcPaired
                                  ? 'PC Wi-Fi'
                                  : 'Setup Sync'),
              style: const TextStyle(fontSize: 11.5),
            ),
            onPressed: () {
              if (!s.hasAnySyncChannel) {
                setState(() => _tab = 3);
              } else {
                s.syncAll().then((msg) {
                  if (mounted) {
                    ScaffoldMessenger.of(context)
                        .showSnackBar(SnackBar(content: Text(msg)));
                  }
                }).catchError((e) {
                  if (mounted) {
                    ScaffoldMessenger.of(context)
                        .showSnackBar(SnackBar(content: Text('$e')));
                  }
                });
              }
            },
          ),
        ],
      ),
    );
  }

  void _showStatsSheet() {
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: const Color(0xFF1A0D20),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(22)),
      ),
      builder: (_) => DraggableScrollableSheet(
        initialChildSize: 0.72,
        minChildSize: 0.45,
        maxChildSize: 0.92,
        expand: false,
        builder: (ctx, scrollCtrl) {
          return StatefulBuilder(
            builder: (ctx, setSheetState) {
              final songs = widget.repo.songs;
              final totalPlays = songs.fold<int>(0, (a, s) => a + s.playCount);
              final synced = songs
                  .where((s) =>
                      s.cues.isNotEmpty &&
                      s.timingSource != 'bpm' &&
                      s.timingSource != 'none')
                  .length;
              final withAudio =
                  songs.where((s) => widget.repo.hasLocalAudio(s)).length;
              final missingLyrics = songs
                  .where((s) =>
                      s.cues.isEmpty ||
                      s.timingSource == 'bpm' ||
                      s.timingSource == 'none')
                  .toList();
              final estSec = songs.fold<double>(
                0,
                (a, s) =>
                    a + s.playCount * (s.durationSec > 0 ? s.durationSec : 180),
              );
              final hrs = (estSec / 3600).floor();
              final mins = ((estSec % 3600) / 60).floor();
              final estLabel = hrs > 0 ? '${hrs}h ${mins}m' : '${mins}m';
              final topSongs = [...songs]
                  .where((s) => s.playCount > 0)
                  .toList()
                ..sort((a, b) => b.playCount.compareTo(a.playCount));
              final artistMap = <String, ({int songs, int plays})>{};
              for (final s in songs) {
                final a = s.artist.trim().isNotEmpty ? s.artist.trim() : 'Unknown';
                final prev = artistMap[a] ?? (songs: 0, plays: 0);
                artistMap[a] = (songs: prev.songs + 1, plays: prev.plays + s.playCount);
              }
              final topArtists = artistMap.entries.toList()
                ..sort((a, b) => b.value.plays != a.value.plays
                    ? b.value.plays.compareTo(a.value.plays)
                    : b.value.songs.compareTo(a.value.songs));

              Widget statCard(String value, String label, IconData icon) => Expanded(
                    child: Container(
                      padding: const EdgeInsets.symmetric(vertical: 12, horizontal: 10),
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.06),
                        borderRadius: BorderRadius.circular(14),
                        border: Border.all(color: Colors.white12),
                      ),
                      child: Column(
                        children: [
                          Icon(icon, size: 17, color: const Color(0xFFFF8CC6)),
                          const SizedBox(height: 4),
                          Text(value,
                              style: const TextStyle(
                                  fontSize: 17, fontWeight: FontWeight.w900)),
                          Text(label,
                              style: const TextStyle(
                                  fontSize: 10.5, color: Color(0x99FFE0F0))),
                        ],
                      ),
                    ),
                  );

              return SafeArea(
                child: ListView(
                  controller: scrollCtrl,
                  padding: const EdgeInsets.fromLTRB(18, 14, 18, 28),
                  children: [
                    Row(
                      children: [
                        const Icon(Icons.bar_chart_rounded,
                            color: Color(0xFFFF8CC6)),
                        const SizedBox(width: 8),
                        const Text(
                          'Listening Stats & Health',
                          style: TextStyle(
                              fontSize: 17, fontWeight: FontWeight.w900),
                        ),
                      ],
                    ),
                    const SizedBox(height: 14),
                    Row(
                      children: [
                        statCard('${songs.length}', 'Tracks', Icons.music_note),
                        const SizedBox(width: 8),
                        statCard('$totalPlays', 'Plays', Icons.play_arrow_rounded),
                        const SizedBox(width: 8),
                        statCard(estLabel, 'Listened', Icons.schedule_rounded),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        statCard(
                          songs.isEmpty
                              ? '0%'
                              : '${(synced * 100 / songs.length).round()}%',
                          'Synced',
                          Icons.lyrics_rounded,
                        ),
                        const SizedBox(width: 8),
                        statCard(
                          songs.isEmpty
                              ? '0%'
                              : '${(withAudio * 100 / songs.length).round()}%',
                          'Offline Audio',
                          Icons.offline_pin_rounded,
                        ),
                        const SizedBox(width: 8),
                        statCard(
                          '${songs.where((s) => s.favorite).length}',
                          'Favorites',
                          Icons.favorite_rounded,
                        ),
                      ],
                    ),
                    const SizedBox(height: 14),
                    Builder(
                      builder: (context) {
                        final bd = LyricsEngine.computeBreakdown(songs);
                        return Container(
                          padding: const EdgeInsets.all(14),
                          decoration: BoxDecoration(
                            color: Colors.white.withValues(alpha: 0.05),
                            borderRadius: BorderRadius.circular(14),
                            border: Border.all(color: Colors.white12),
                          ),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              Row(
                                children: [
                                  const Icon(Icons.auto_fix_high_rounded,
                                      size: 17, color: Color(0xFFFF8CC6)),
                                  const SizedBox(width: 8),
                                  Expanded(
                                    child: Text(
                                      'Lyric Engine v${bd.currentVersion} Coverage',
                                      style: const TextStyle(
                                          fontWeight: FontWeight.w800),
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 6),
                              Text(
                                '${bd.currentCount}/${bd.total} on v${bd.currentVersion} · '
                                '${bd.outdatedCount} legacy/outdated · '
                                '${bd.aiAsrCount} AI/YT ASR · ${bd.manualCount} manual',
                                style: const TextStyle(
                                    fontSize: 12, color: Color(0xBBFFE0F0)),
                              ),
                              const SizedBox(height: 10),
                              FilledButton.icon(
                                onPressed: () {
                                  Navigator.pop(ctx);
                                  _openRescanStudio();
                                },
                                icon: const Icon(Icons.refresh_rounded, size: 17),
                                label: const Text(
                                    'Open Lyric Engine Rescan Studio (All / Outdated)'),
                              ),
                            ],
                          ),
                        );
                      },
                    ),
                    if (missingLyrics.isNotEmpty) ...[
                      const SizedBox(height: 14),
                      Container(
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: Colors.white.withValues(alpha: 0.05),
                          borderRadius: BorderRadius.circular(14),
                          border: Border.all(color: Colors.white12),
                        ),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            Text(
                              '${missingLyrics.length} tracks missing AI lyrics or notes',
                              style: const TextStyle(fontWeight: FontWeight.w700),
                            ),
                            const SizedBox(height: 8),
                            FilledButton.icon(
                              onPressed: () {
                                Navigator.pop(ctx);
                                _openRescanStudio(
                                  initialScope: LyricsEngine.scopeMissing,
                                );
                              },
                              icon: const Icon(Icons.auto_awesome_rounded, size: 17),
                              label: const Text('Scan Missing Tracks with AI'),
                            ),
                          ],
                        ),
                      ),
                    ],
                    if (topSongs.isNotEmpty) ...[
                      const SizedBox(height: 16),
                      const Text(
                        'Top Played Songs',
                        style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w800),
                      ),
                      const SizedBox(height: 6),
                      for (var i = 0; i < topSongs.take(6).length; i++)
                        ListTile(
                          dense: true,
                          contentPadding: EdgeInsets.zero,
                          leading: CircleAvatar(
                            radius: 14,
                            backgroundColor: const Color(0x33FF8CC6),
                            child: Text('#${i + 1}',
                                style: const TextStyle(
                                    fontSize: 11, fontWeight: FontWeight.w800)),
                          ),
                          title: Text(topSongs[i].title,
                              maxLines: 1, overflow: TextOverflow.ellipsis),
                          subtitle: Text(
                            topSongs[i].artist.isNotEmpty
                                ? topSongs[i].artist
                                : topSongs[i].source.toUpperCase(),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          trailing: Text('${topSongs[i].playCount} plays',
                              style: const TextStyle(
                                  fontFamily: 'monospace', fontSize: 11.5)),
                          onTap: () {
                            Navigator.pop(ctx);
                            widget.player.playSong(topSongs[i].id);
                            _openStageTab();
                          },
                        ),
                    ],
                    if (topArtists.isNotEmpty) ...[
                      const SizedBox(height: 12),
                      const Text(
                        'Top Artists',
                        style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w800),
                      ),
                      const SizedBox(height: 6),
                      for (final e in topArtists.take(5))
                        ListTile(
                          dense: true,
                          contentPadding: EdgeInsets.zero,
                          title: Text(e.key,
                              maxLines: 1, overflow: TextOverflow.ellipsis),
                          subtitle: Text('${e.value.songs} track${e.value.songs == 1 ? '' : 's'}'),
                          trailing: Text('${e.value.plays} plays',
                              style: const TextStyle(
                                  fontFamily: 'monospace', fontSize: 11.5)),
                        ),
                    ],
                  ],
                ),
              );
            },
          );
        },
      ),
    );
  }

  Future<void> _batchAddToPlaylist() async {
    if (_selectedIds.isEmpty) return;
    if (widget.repo.playlists.isEmpty) {
      await _createPlaylistDialog();
      if (widget.repo.playlists.isEmpty || !mounted) return;
    }
    final picked = await showDialog<PlaylistRecord>(
      context: context,
      builder: (ctx) => SimpleDialog(
        title: Text('Add ${_selectedIds.length} songs to playlist'),
        children: [
          for (final pl in widget.repo.playlists)
            SimpleDialogOption(
              onPressed: () => Navigator.pop(ctx, pl),
              child: Text('${pl.name} (${pl.songIds.length})'),
            ),
        ],
      ),
    );
    if (picked == null) return;
    final count = _selectedIds.length;
    await widget.repo.addSongsToPlaylist(picked.id, _selectedIds);
    if (mounted) {
      setState(() {
        _selectMode = false;
        _selectedIds.clear();
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Added $count songs to “${picked.name}”.')),
      );
    }
  }

  Future<void> _batchDownloadAudio() async {
    if (_busyBatchDownload || _selectedIds.isEmpty) return;
    final targets = _selectedIds
        .map(widget.repo.getById)
        .whereType<SongRecord>()
        .where((s) => !widget.repo.hasLocalAudio(s) && (s.isYouTube || s.isSuno))
        .toList();
    if (targets.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('All selected songs already have offline audio!')),
      );
      return;
    }
    setState(() => _busyBatchDownload = true);
    var ok = 0;
    try {
      for (final s in targets) {
        try {
          if (s.isYouTube) {
            await MediaImporter.downloadAudioForExistingYouTubeSong(
              song: s,
              repo: widget.repo,
              autoTreatIfNoLyrics: false,
              fetchFromCloud: widget.sync.tryDownloadAudioFromCloudOrDrive,
              fetchFromPc: widget.sync.tryDownloadAudioFromPcLan,
            );
            ok++;
          } else if (s.isSuno) {
            final f = await MediaImporter.ensureSunoAudioCached(
              s,
              widget.repo,
              fetchFromCloud: widget.sync.tryDownloadAudioFromCloudOrDrive,
              fetchFromPc: widget.sync.tryDownloadAudioFromPcLan,
            );
            if (f != null) ok++;
          }
        } catch (_) {}
      }
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Downloaded audio for $ok/${targets.length} songs.')),
        );
        setState(() {
          _selectMode = false;
          _selectedIds.clear();
        });
      }
    } finally {
      if (mounted) setState(() => _busyBatchDownload = false);
    }
  }

  Future<void> _batchDeleteSongs() async {
    if (_selectedIds.isEmpty) return;
    final ids = _selectedIds.toList();
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('Delete ${ids.length} songs?'),
        content: const Text(
          'This removes the selected tracks from your phone and syncs deletion to connected devices.',
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: const Color(0xFFEF4444)),
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('Delete'),
          ),
        ],
      ),
    );
    if (ok != true) return;
    await widget.repo.deleteSongsBatch(ids);
    for (final id in ids) {
      await widget.player.stopIfDeleted(id);
    }
    if (mounted) {
      setState(() {
        _selectMode = false;
        _selectedIds.clear();
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Deleted ${ids.length} songs.')),
      );
    }
  }

  Widget _buildLibraryTab(SongPalette pal) {
    final activePl = _activePlaylistId == null
        ? null
        : widget.repo.playlists
            .where((p) => p.id == _activePlaylistId)
            .firstOrNull;
    final q = _query.trim().toLowerCase();
    final canReorderPlaylist = activePl != null &&
        q.isEmpty &&
        _filter == 'all' &&
        !_selectMode;

    List<SongRecord> filtered;
    if (activePl != null) {
      // Preserve explicit playlist order when viewing a playlist!
      final byId = {for (final s in widget.repo.songs) s.id: s};
      filtered = [
        for (final id in activePl.songIds)
          if (byId[id] != null) byId[id]!,
      ].where((s) {
        if (_filter == 'suno' && s.source != 'suno') return false;
        if (_filter == 'youtube' && s.source != 'youtube') return false;
        if (_filter == 'local' && s.source != 'local' && s.source != 'paste') {
          return false;
        }
        if (_filter == 'fav' && !s.favorite) return false;
        if (_filter == 'synced' &&
            (s.cues.isEmpty || s.timingSource == 'bpm' || s.timingSource == 'none')) {
          return false;
        }
        if (_filter == 'nolyrics' &&
            s.cues.isNotEmpty &&
            s.timingSource != 'bpm' &&
            s.timingSource != 'none') {
          return false;
        }
        if (q.isEmpty) return true;
        return s.title.toLowerCase().contains(q) ||
            s.artist.toLowerCase().contains(q) ||
            s.rawLyrics.toLowerCase().contains(q);
      }).toList();
    } else {
      final base = widget.repo.songs.where((s) {
        if (_filter == 'suno' && s.source != 'suno') return false;
        if (_filter == 'youtube' && s.source != 'youtube') return false;
        if (_filter == 'local' && s.source != 'local' && s.source != 'paste') {
          return false;
        }
        if (_filter == 'fav' && !s.favorite) return false;
        if (_filter == 'synced' &&
            (s.cues.isEmpty || s.timingSource == 'bpm' || s.timingSource == 'none')) {
          return false;
        }
        if (_filter == 'nolyrics' &&
            s.cues.isNotEmpty &&
            s.timingSource != 'bpm' &&
            s.timingSource != 'none') {
          return false;
        }
        if (q.isEmpty) return true;
        return s.title.toLowerCase().contains(q) ||
            s.artist.toLowerCase().contains(q) ||
            s.rawLyrics.toLowerCase().contains(q);
      });
      filtered = sortSongsView(base, _sortMode);
    }

    Widget buildSongCard(SongRecord s, {int? reorderIndex}) {
      final isDeck = widget.player.playingSong?.id == s.id;
      final isDeckPlaying = isDeck && widget.player.isPlaying;
      final hasMp3 = widget.repo.hasLocalAudio(s);
      final isSelected = _selectedIds.contains(s.id);
      return Card(
        key: ValueKey('lib_${s.id}'),
        color: isSelected
            ? pal.accent.withValues(alpha: 0.22)
            : isDeckPlaying
                ? pal.accent.withValues(alpha: 0.16)
                : Colors.white.withValues(alpha: 0.04),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(14),
          side: BorderSide(
            color: isSelected || isDeckPlaying
                ? pal.accent.withValues(alpha: 0.7)
                : Colors.transparent,
          ),
        ),
        margin: const EdgeInsets.symmetric(vertical: 3.5),
        child: ListTile(
          onTap: () {
            if (_selectMode) {
              setState(() {
                if (isSelected) {
                  _selectedIds.remove(s.id);
                } else {
                  _selectedIds.add(s.id);
                }
              });
              return;
            }
            widget.player.viewSong(s.id);
            _openStageTab();
          },
          leading: _selectMode
              ? Checkbox(
                  value: isSelected,
                  onChanged: (v) {
                    setState(() {
                      if (v == true) {
                        _selectedIds.add(s.id);
                      } else {
                        _selectedIds.remove(s.id);
                      }
                    });
                  },
                )
              : Stack(
                  alignment: Alignment.center,
                  children: [
                    SongCover(song: s, repo: widget.repo, size: 50),
                    if (isDeckPlaying)
                      Container(
                        width: 50,
                        height: 50,
                        decoration: BoxDecoration(
                          color: Colors.black45,
                          borderRadius: BorderRadius.circular(11),
                        ),
                        child: Icon(Icons.equalizer, color: pal.lit),
                      ),
                  ],
                ),
          title: Text(
            s.title,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontWeight: FontWeight.w700),
          ),
          subtitle: Row(
            children: [
              Text(
                s.source.toUpperCase(),
                style: TextStyle(
                  fontSize: 10,
                  fontWeight: FontWeight.w800,
                  color: s.isYouTube
                      ? const Color(0xFFFCA5A5)
                      : pal.accent,
                ),
              ),
              const Text(' · ', style: TextStyle(fontSize: 11)),
              Expanded(
                child: Text(
                  '${s.artist.isNotEmpty ? s.artist : 'Track'}'
                  '${s.cues.isNotEmpty ? ' · ${s.cues.length} lines' : ''}'
                  '${s.playCount > 0 ? ' · ▶${s.playCount}' : ''}'
                  '${!hasMp3 ? (s.isYouTube ? ' · tap to download' : s.isSuno ? ' · needs MP3' : ' · pending sync') : ''}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                      fontSize: 11.5, color: Color(0x99FFE0F0)),
                ),
              ),
            ],
          ),
          trailing: _selectMode
              ? null
              : Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (!isDeckPlaying)
                      IconButton(
                        tooltip: 'Play now',
                        icon: const Icon(Icons.play_arrow_rounded),
                        onPressed: () {
                          // Never shrink the playback queue to a 1-song search result!
                          final ctxIds = activePl != null
                              ? activePl.songIds
                              : (_query.trim().isEmpty && filtered.length > 1
                                  ? filtered.map((x) => x.id)
                                  : null);
                          if (ctxIds != null) {
                            widget.player.setQueue(ctxIds, startId: s.id);
                          }
                          widget.player.playSong(s.id);
                          _openStageTab();
                        },
                      ),
                    if (reorderIndex != null)
                      ReorderableDragStartListener(
                        index: reorderIndex,
                        child: const Padding(
                          padding: EdgeInsets.symmetric(horizontal: 6),
                          child: Icon(Icons.drag_handle_rounded,
                              size: 20, color: Colors.white54),
                        ),
                      )
                    else
                      IconButton(
                        icon: Icon(
                          s.favorite
                              ? Icons.favorite
                              : Icons.favorite_border,
                          size: 19,
                          color: s.favorite ? pal.accent : Colors.white54,
                        ),
                        onPressed: () => widget.repo.toggleFavorite(s.id),
                      ),
                  ],
                ),
          onLongPress: _selectMode ? null : () => _songOptionsMenu(s),
        ),
      );
    }

    return RefreshIndicator(
      onRefresh: () async {
        await widget.sync.syncAll(quiet: true);
      },
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
            child: TextField(
              onChanged: (v) => setState(() => _query = v),
              decoration: InputDecoration(
                hintText: 'Search title, artist, or any lyric line…',
                prefixIcon: const Icon(Icons.search, size: 19),
                isDense: true,
                filled: true,
                fillColor: Colors.white.withValues(alpha: 0.06),
                border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(14),
                  borderSide: BorderSide.none,
                ),
              ),
            ),
          ),
          SizedBox(
            height: 36,
            child: ListView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: 16),
              children: [
                if (activePl == null)
                  Padding(
                    padding: const EdgeInsets.only(right: 6),
                    child: PopupMenuButton<LibrarySortMode>(
                      tooltip: 'Sort library',
                      onSelected: _setSortModePref,
                      itemBuilder: (_) => [
                        for (final m in LibrarySortMode.values)
                          PopupMenuItem(
                            value: m,
                            child: Row(
                              children: [
                                if (_sortMode == m)
                                  const Icon(Icons.check, size: 16)
                                else
                                  const SizedBox(width: 16),
                                const SizedBox(width: 8),
                                Text(m.label),
                              ],
                            ),
                          ),
                      ],
                      child: Chip(
                        avatar: const Icon(Icons.sort_rounded, size: 15),
                        label: Text(_sortMode.label, style: const TextStyle(fontSize: 11.5)),
                        visualDensity: VisualDensity.compact,
                      ),
                    ),
                  ),
                Padding(
                  padding: const EdgeInsets.only(right: 6),
                  child: FilterChip(
                    avatar: Icon(
                      _selectMode ? Icons.close : Icons.checklist_rounded,
                      size: 15,
                    ),
                    label: Text(
                      _selectMode ? 'Done' : 'Select',
                      style: const TextStyle(fontSize: 11.5),
                    ),
                    selected: _selectMode,
                    onSelected: (v) => setState(() {
                      _selectMode = v;
                      if (!v) _selectedIds.clear();
                    }),
                    visualDensity: VisualDensity.compact,
                  ),
                ),
                for (final f in const [
                  ('all', 'All'),
                  ('suno', 'Suno'),
                  ('youtube', 'YouTube'),
                  ('local', 'Local'),
                  ('fav', '★ Fav'),
                  ('synced', 'Synced'),
                  ('nolyrics', 'No Lyrics'),
                ])
                  Padding(
                    padding: const EdgeInsets.only(right: 6),
                    child: ChoiceChip(
                      label: Text(f.$2, style: const TextStyle(fontSize: 12)),
                      selected: _filter == f.$1,
                      onSelected: (_) => setState(() => _filter = f.$1),
                      visualDensity: VisualDensity.compact,
                    ),
                  ),
                const VerticalDivider(width: 14),
                ActionChip(
                  avatar: const Icon(Icons.playlist_add, size: 15),
                  label: const Text('New Playlist', style: TextStyle(fontSize: 11.5)),
                  visualDensity: VisualDensity.compact,
                  onPressed: _createPlaylistDialog,
                ),
                for (final pl in widget.repo.playlists)
                  Padding(
                    padding: const EdgeInsets.only(left: 6),
                    child: ChoiceChip(
                      label: Text('${pl.name} (${pl.songIds.length})',
                          style: const TextStyle(fontSize: 11.5)),
                      selected: _activePlaylistId == pl.id,
                      onSelected: (sel) => setState(
                          () => _activePlaylistId = sel ? pl.id : null),
                      visualDensity: VisualDensity.compact,
                    ),
                  ),
              ],
            ),
          ),
          if (activePl != null && !_selectMode)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 6, 16, 0),
              child: Row(
                children: [
                  Icon(Icons.playlist_play_rounded, size: 18, color: pal.lit),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      canReorderPlaylist
                          ? '${activePl.name} · Drag ≡ to reorder'
                          : activePl.name,
                      style: const TextStyle(fontSize: 12, color: Color(0xCCFFE0F0)),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  if (filtered.isNotEmpty)
                    TextButton.icon(
                      onPressed: () {
                        widget.player.setQueue(
                          activePl.songIds,
                          startId: filtered.first.id,
                        );
                        widget.player.playSong(filtered.first.id);
                        _openStageTab();
                      },
                      icon: const Icon(Icons.play_arrow_rounded, size: 17),
                      label: const Text('Play All', style: TextStyle(fontSize: 12)),
                    ),
                ],
              ),
            ),
          if (_selectMode)
            Container(
              margin: const EdgeInsets.fromLTRB(12, 8, 12, 0),
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
              decoration: BoxDecoration(
                color: pal.accent.withValues(alpha: 0.16),
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: pal.accent.withValues(alpha: 0.4)),
              ),
              child: Row(
                children: [
                  Text(
                    '${_selectedIds.length} selected',
                    style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w800),
                  ),
                  TextButton(
                    onPressed: () => setState(() {
                      if (_selectedIds.length == filtered.length) {
                        _selectedIds.clear();
                      } else {
                        _selectedIds
                          ..clear()
                          ..addAll(filtered.map((s) => s.id));
                      }
                    }),
                    child: Text(
                      _selectedIds.length == filtered.length && filtered.isNotEmpty
                          ? 'None'
                          : 'All',
                      style: const TextStyle(fontSize: 12),
                    ),
                  ),
                  const Spacer(),
                  IconButton(
                    tooltip: 'Add selected to playlist',
                    icon: const Icon(Icons.playlist_add_rounded, size: 20),
                    onPressed: _selectedIds.isEmpty ? null : _batchAddToPlaylist,
                  ),
                  IconButton(
                    tooltip: 'Download offline audio for selected',
                    icon: _busyBatchDownload
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.download_rounded, size: 20),
                    onPressed: _selectedIds.isEmpty || _busyBatchDownload
                        ? null
                        : _batchDownloadAudio,
                  ),
                  IconButton(
                    tooltip: 'Delete selected',
                    icon: const Icon(Icons.delete_outline,
                        size: 20, color: Color(0xFFFCA5A5)),
                    onPressed: _selectedIds.isEmpty ? null : _batchDeleteSongs,
                  ),
                ],
              ),
            ),
          const SizedBox(height: 6),
          Expanded(
            child: filtered.isEmpty
                ? ListView(
                    children: [
                      const SizedBox(height: 80),
                      Icon(Icons.music_note,
                          size: 56, color: pal.accent.withValues(alpha: 0.45)),
                      const SizedBox(height: 12),
                      Center(
                        child: Text(
                          widget.repo.songs.isEmpty
                              ? 'Your library is empty.\nSync from PC or tap + to add a song.'
                              : 'No matching tracks',
                          textAlign: TextAlign.center,
                          style: const TextStyle(color: Color(0xAAFFE0F0)),
                        ),
                      ),
                    ],
                  )
                : canReorderPlaylist
                    ? ReorderableListView.builder(
                        padding: const EdgeInsets.fromLTRB(12, 0, 12, 100),
                        buildDefaultDragHandles: false,
                        itemCount: filtered.length,
                        onReorderItem: (oldIndex, newIndex) => widget.repo
                            .reorderPlaylistSongs(activePl.id, oldIndex, newIndex),
                        itemBuilder: (_, i) =>
                            buildSongCard(filtered[i], reorderIndex: i),
                      )
                    : ListView.builder(
                        padding: const EdgeInsets.fromLTRB(12, 0, 12, 100),
                        itemCount: filtered.length,
                        itemBuilder: (_, i) => buildSongCard(filtered[i]),
                      ),
          ),
        ],
      ),
    );
  }

  void _songOptionsMenu(SongRecord s) {
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: const Color(0xFF1A0D20),
      builder: (ctx) => SafeArea(
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              ListTile(
                leading: const Icon(Icons.play_circle),
                title: Text('Play “${s.title}”'),
                onTap: () {
                  Navigator.pop(ctx);
                  widget.player.playSong(s.id);
                  _openStageTab();
                },
              ),
              ListTile(
                leading: const Icon(Icons.playlist_play_rounded),
                title: const Text('Play Next'),
                onTap: () {
                  Navigator.pop(ctx);
                  widget.player.playNextInQueue(s.id);
                  ScaffoldMessenger.of(context).showSnackBar(
                    SnackBar(content: Text('“${s.title}” will play next.')),
                  );
                },
              ),
              ListTile(
                leading: const Icon(Icons.add_to_queue_rounded),
                title: const Text('Add to Up Next Queue'),
                onTap: () {
                  Navigator.pop(ctx);
                  widget.player.addToQueue(s.id);
                  ScaffoldMessenger.of(context).showSnackBar(
                    SnackBar(content: Text('Added “${s.title}” to queue.')),
                  );
                },
              ),
              if (widget.sync.isPcPaired)
                ListTile(
                  leading: const Icon(Icons.cast_connected_rounded, color: Color(0xFFFF8CC6)),
                  title: const Text('Send to PC & Play'),
                  onTap: () {
                    Navigator.pop(ctx);
                    _sendSongDirectlyToPc(s);
                  },
                ),
              ListTile(
                leading: const Icon(Icons.edit_note_rounded),
                title: const Text('Edit Song, Cover & Lyrics'),
                onTap: () {
                  Navigator.pop(ctx);
                  _openEditSong(s);
                },
              ),
              ListTile(
                leading: const Icon(Icons.touch_app_rounded),
                title: const Text('Tap-to-Sync Lyrics'),
                onTap: () {
                  Navigator.pop(ctx);
                  _openEditSong(s, tapSync: true);
                },
              ),
              if (widget.repo.hasLocalAudio(s))
                ListTile(
                  leading: const Icon(Icons.folder_copy_outlined),
                  title: const Text('Save copy to Music/LyricStage'),
                  onTap: () {
                    Navigator.pop(ctx);
                    _exportSongToMusic(s);
                  },
                ),
              ListTile(
                leading: const Icon(Icons.checklist_rounded),
                title: const Text('Select Multiple Songs'),
                onTap: () {
                  Navigator.pop(ctx);
                  setState(() {
                    _selectMode = true;
                    _selectedIds.add(s.id);
                  });
                },
              ),
              const Divider(height: 1, color: Color(0x1FFFFFFF)),
              for (final pl in widget.repo.playlists)
                ListTile(
                  leading: Icon(pl.songIds.contains(s.id)
                      ? Icons.playlist_add_check
                      : Icons.playlist_add),
                  title: Text(pl.songIds.contains(s.id)
                      ? 'Remove from ${pl.name}'
                      : 'Add to ${pl.name}'),
                  onTap: () {
                    Navigator.pop(ctx);
                    widget.repo.toggleSongInPlaylist(pl.id, s.id);
                  },
                ),
              ListTile(
                leading: const Icon(Icons.delete_outline, color: Color(0xFFF87171)),
                title: const Text('Delete track (syncs deletion)',
                    style: TextStyle(color: Color(0xFFFCA5A5))),
                onTap: () async {
                  Navigator.pop(ctx);
                  await widget.repo.deleteSong(s.id);
                  await widget.player.stopIfDeleted(s.id);
                },
              ),
            ],
          ),
        ),
      ),
    );
  }

  void _showStageToolsSheet(SongRecord song) {
    final hasAudio = widget.repo.hasLocalAudio(song);
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: const Color(0xFF1A0D20),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (ctx) => SafeArea(
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(18, 14, 18, 10),
                child: Row(
                  children: [
                    SongCover(song: song, repo: widget.repo, size: 42, radius: 10),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            song.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w800,
                            ),
                          ),
                          Text(
                            '${song.artist.isNotEmpty ? song.artist : song.source.toUpperCase()} · ${song.timingSource}',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 11.5,
                              color: Color(0x99FFE0F0),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
              const Divider(height: 1, color: Color(0x1FFFFFFF)),
              ListTile(
                leading: const Icon(Icons.translate_rounded),
                title: const Text('Lyrics Language & Dual-Track'),
                subtitle: Text(
                  'Main: ${SyncManager.labelForTrackKey(widget.player.primaryTrack)}'
                  '${widget.player.secondaryTrack != 'none' ? ' · 2nd: ${SyncManager.labelForTrackKey(widget.player.secondaryTrack)}' : ''}',
                  style: const TextStyle(fontSize: 11.5),
                ),
                onTap: () {
                  Navigator.pop(ctx);
                  _showLanguageSheet(song);
                },
              ),
              ListTile(
                leading: const Icon(Icons.tune_rounded),
                title: const Text('Deck & Practice Controls'),
                subtitle: const Text(
                  'Speed, Key/Pitch Shift, A–B Loop, Auto-DJ & Silence Trim',
                  style: TextStyle(fontSize: 11.5),
                ),
                onTap: () {
                  Navigator.pop(ctx);
                  _showVolumeSheet();
                },
              ),
              if (song.cues.isNotEmpty)
                ListTile(
                  leading: const Icon(Icons.movie_creation_rounded),
                  title: const Text('Share Lyric Card / Karaoke Reel'),
                  subtitle: const Text(
                    'Export HD PNG quote card or animated MP4 reel with audio',
                    style: TextStyle(fontSize: 11.5),
                  ),
                  onTap: () {
                    Navigator.pop(ctx);
                    final idxInfo = findActiveCueIndex(song.cues, widget.player.deckNowMs);
                    final startIdx = idxInfo.activeIdx >= 0 ? idxInfo.activeIdx : 0;
                    _openShareClip(song, initialIndex: startIdx);
                  },
                ),
              ListTile(
                leading: const Icon(Icons.directions_car_rounded),
                title: const Text('Driving / Hands-Free Mode'),
                subtitle: const Text(
                  'Giant centered 2-line lyrics with blind tap & swipe gestures',
                  style: TextStyle(fontSize: 11.5),
                ),
                onTap: () {
                  Navigator.pop(ctx);
                  _openDrivingMode();
                },
              ),
              ListTile(
                leading: const Icon(Icons.cast_connected_rounded),
                title: Text(widget.sync.isPcPaired
                    ? 'PC Remote Control & Send to PC'
                    : 'Connect PC (Remote & Send to PC)'),
                subtitle: const Text(
                  'Control PC playback or send this song straight to your PC',
                  style: TextStyle(fontSize: 11.5),
                ),
                onTap: () {
                  Navigator.pop(ctx);
                  _openPcRemoteSheet();
                },
              ),
              ListTile(
                leading: const Icon(Icons.edit_note_rounded),
                title: const Text('Edit Song, Cover & Lyrics'),
                onTap: () {
                  Navigator.pop(ctx);
                  _openEditSong(song);
                },
              ),
              if (song.cues.isNotEmpty)
                ListTile(
                  leading: const Icon(Icons.touch_app_rounded),
                  title: const Text('Tap-to-Sync Lyrics'),
                  onTap: () {
                    Navigator.pop(ctx);
                    _openEditSong(song, tapSync: true);
                  },
                ),
              ListTile(
                leading: const Icon(Icons.auto_awesome_rounded, color: Color(0xFFFF8CC6)),
                title: Text(
                  _busyRescanSong
                      ? 'AI Listening & Syncing…'
                      : 'AI Sync Lyrics & Notes',
                ),
                subtitle: Text(
                  'Source: ${LyricsEngine.formatSongBadge(song)} · listens directly to audio with Gemini AI',
                  style: const TextStyle(fontSize: 11.5),
                ),
                onTap: (_busyRescanSong || _busyAiNotes)
                    ? null
                    : () {
                        Navigator.pop(ctx);
                        _rescanSingleSong(song, mode: LyricsEngine.modeAiFull);
                      },
              ),
              ListTile(
                leading: const Icon(Icons.music_note_rounded, color: Color(0xFFFF8CC6)),
                title: Text(
                  _busyAiNotes
                      ? 'AI Extracting Musical Notes…'
                      : 'AI Generate Musical Notes Only',
                ),
                subtitle: Text(
                  song.noteCues.isNotEmpty
                      ? '${song.noteCues.length} note phrases${song.musicalKey.isNotEmpty ? ' · ${song.musicalKey}' : ''} — tap to regenerate'
                      : 'Extracts synced melody notes, chords, instruments & key from audio',
                  style: const TextStyle(fontSize: 11.5),
                ),
                onTap: (_busyAiNotes || _busyRescanSong)
                    ? null
                    : () {
                        Navigator.pop(ctx);
                        _generateNotesForSong(song);
                      },
              ),
              ListTile(
                leading: const Icon(Icons.auto_fix_high_rounded),
                title: const Text('Batch AI Scan Library (All / Outdated)…'),
                subtitle: const Text(
                  'Re-analyze songs directly from audio with Gemini AI',
                  style: TextStyle(fontSize: 11.5),
                ),
                onTap: () {
                  Navigator.pop(ctx);
                  _openRescanStudio();
                },
              ),
              if (!hasAudio && song.isYouTube)
                ListTile(
                  leading: const Icon(Icons.download_rounded),
                  title: const Text('Download YouTube Audio'),
                  onTap: () {
                    Navigator.pop(ctx);
                    _downloadYtAudio(song);
                  },
                ),
              if (!hasAudio && song.isSuno)
                ListTile(
                  leading: const Icon(Icons.cloud_download_outlined),
                  title: const Text('Fetch Suno MP3'),
                  onTap: () {
                    Navigator.pop(ctx);
                    _fetchSunoAudio(song);
                  },
                ),
              if (!hasAudio && song.isSuno && song.sourceUrl.startsWith('http'))
                ListTile(
                  leading: const Icon(Icons.open_in_new),
                  title: const Text('Open on Suno'),
                  onTap: () {
                    Navigator.pop(ctx);
                    final u = Uri.tryParse(song.sourceUrl);
                    if (u != null) {
                      launchUrl(u, mode: LaunchMode.externalApplication);
                    }
                  },
                ),
              if (!hasAudio)
                ListTile(
                  leading: const Icon(Icons.audio_file_rounded),
                  title: const Text('Attach Local MP3'),
                  onTap: () {
                    Navigator.pop(ctx);
                    _attachLocalAudio(song);
                  },
                ),
              if (!hasAudio && widget.sync.isPcPaired)
                ListTile(
                  leading: const Icon(Icons.wifi_rounded),
                  title: const Text('Sync Audio with PC'),
                  onTap: () async {
                    Navigator.pop(ctx);
                    final messenger = ScaffoldMessenger.of(context);
                    try {
                      final m = await widget.sync.syncWithPcLan();
                      if (mounted) {
                        messenger.showSnackBar(SnackBar(content: Text(m)));
                      }
                    } catch (e) {
                      if (mounted) {
                        messenger.showSnackBar(
                          SnackBar(content: Text('PC sync error: $e')),
                        );
                      }
                    }
                  },
                ),
              if (!hasAudio && song.cues.isNotEmpty)
                ListTile(
                  leading: const Icon(Icons.timer_outlined),
                  title: const Text('Start Silent Lyric Timer'),
                  onTap: () {
                    Navigator.pop(ctx);
                    widget.player.startSilentLyricTimer();
                  },
                ),
              if (hasAudio)
                ListTile(
                  leading: const Icon(Icons.folder_copy_outlined),
                  title: const Text('Save Copy to Music/LyricStage'),
                  onTap: () {
                    Navigator.pop(ctx);
                    _exportSongToMusic(song);
                  },
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildVocalCountdownPill(int waitMs, int totalGapMs, SongPalette pal) {
    final frac = (1.0 - waitMs / (totalGapMs > 0 ? totalGapMs : 1)).clamp(0.0, 1.0);
    final litDots = frac < 0.33 ? 1 : (frac < 0.66 ? 2 : 3);
    final secs = (waitMs / 1000).ceil().clamp(1, 99);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
      decoration: BoxDecoration(
        color: pal.bgDeep.withValues(alpha: 0.78),
        borderRadius: BorderRadius.circular(99),
        border: Border.all(color: pal.accent.withValues(alpha: 0.38)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (var d = 1; d <= 3; d++)
            Container(
              width: 7,
              height: 7,
              margin: const EdgeInsets.only(right: 5),
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: d <= litDots
                    ? pal.lit
                    : Colors.white.withValues(alpha: 0.22),
                boxShadow: d <= litDots
                    ? [
                        BoxShadow(
                          color: pal.accent.withValues(alpha: 0.65),
                          blurRadius: 6,
                        ),
                      ]
                    : null,
              ),
            ),
          const SizedBox(width: 2),
          Text(
            'Vocals in ${secs}s',
            style: TextStyle(
              fontSize: 11.5,
              fontWeight: FontWeight.w700,
              color: pal.lit,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildCinemaMiniDock(SongPalette pal, SongRecord deck) {
    final p = widget.player;
    final dur = p.durationSec > 0
        ? p.durationSec
        : (deck.durationSec > 0 ? deck.durationSec : 1.0);
    return SafeArea(
      top: false,
      child: Container(
        margin: const EdgeInsets.fromLTRB(20, 4, 20, 10),
        padding: const EdgeInsets.fromLTRB(14, 8, 14, 8),
        decoration: BoxDecoration(
          color: const Color(0xCC12081A),
          borderRadius: BorderRadius.circular(24),
          border: Border.all(color: Colors.white.withValues(alpha: 0.12)),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ValueListenableBuilder<double>(
              valueListenable: p.positionNotifier,
              builder: (_, sec, __) {
                final pos = sec.clamp(0.0, dur);
                return Row(
                  children: [
                    Text(
                      formatDuration(pos),
                      style: const TextStyle(
                        fontSize: 10.5,
                        fontFamily: 'monospace',
                        color: Color(0xAAFFE0F0),
                      ),
                    ),
                    Expanded(
                      child: SizedBox(
                        height: 22,
                        child: SliderTheme(
                          data: SliderTheme.of(context).copyWith(
                            trackHeight: 2.5,
                            thumbShape: const RoundSliderThumbShape(
                                enabledThumbRadius: 4.5),
                            overlayShape: const RoundSliderOverlayShape(
                                overlayRadius: 10),
                            activeTrackColor: pal.accent,
                            thumbColor: Colors.white,
                            inactiveTrackColor: Colors.white12,
                          ),
                          child: Slider(
                            value: pos,
                            min: 0,
                            max: dur,
                            onChanged: (v) {
                              p.seekTo(v);
                              _recenterActiveLyric(animate: false, force: true);
                            },
                          ),
                        ),
                      ),
                    ),
                    Text(
                      formatDuration(dur),
                      style: const TextStyle(
                        fontSize: 10.5,
                        fontFamily: 'monospace',
                        color: Color(0xAAFFE0F0),
                      ),
                    ),
                  ],
                );
              },
            ),
            Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                IconButton(
                  icon: const Icon(Icons.skip_previous_rounded, size: 24),
                  onPressed: p.playPrevious,
                  visualDensity: VisualDensity.compact,
                ),
                const SizedBox(width: 12),
                Container(
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    gradient: LinearGradient(colors: [pal.orb1, pal.orb2]),
                  ),
                  child: IconButton(
                    icon: Icon(
                      p.isPlaying
                          ? Icons.pause_rounded
                          : Icons.play_arrow_rounded,
                      color: Colors.white,
                    ),
                    onPressed: p.togglePlay,
                  ),
                ),
                const SizedBox(width: 12),
                IconButton(
                  icon: const Icon(Icons.skip_next_rounded, size: 24),
                  onPressed: p.playNext,
                  visualDensity: VisualDensity.compact,
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildStageTab(SongPalette pal, SongRecord? song) {
    if (song == null) {
      return Center(
        child: FilledButton.icon(
          onPressed: _openAddSheet,
          icon: const Icon(Icons.add),
          label: const Text('Add Your First Song'),
        ),
      );
    }

    final isViewingPlaying = widget.player.isViewingPlaying;
    final hasAudio = widget.repo.hasLocalAudio(song);
    final isTranslatedOrDual = widget.player.primaryTrack != 'original' ||
        widget.player.secondaryTrack != 'none';

    // Switching songs or lyric track layout must re-center immediately.
    final trackSig =
        '${song.id}|${widget.player.primaryTrack}|${widget.player.secondaryTrack}|${_cinemaMode ? 'c' : 'n'}';
    if (_scrollSongId != song.id) {
      _scrollSongId = song.id;
      _scrollTrackSig = trackSig;
      _lastScrolledCue = -99;
      _lyricsFocus.clearUserScrollLock();
    } else if (_scrollTrackSig != trackSig) {
      _scrollTrackSig = trackSig;
      _lastScrolledCue = -99;
    }

    // Extract distinct song sections for compact jump & long-press loop pills.
    final sections = <({String label, int startMs, int endMs, int firstIdx, int lastIdx})>[];
    for (var i = 0; i < song.cues.length; i++) {
      final c = song.cues[i];
      if (c.section.trim().isEmpty) continue;
      if (sections.isEmpty || sections.last.label != c.section) {
        sections.add((
          label: c.section,
          startMs: c.startMs,
          endMs: c.endMs,
          firstIdx: i,
          lastIdx: i,
        ));
      } else {
        final prev = sections.removeLast();
        sections.add((
          label: prev.label,
          startMs: prev.startMs,
          endMs: c.endMs > prev.endMs ? c.endMs : prev.endMs,
          firstIdx: prev.firstIdx,
          lastIdx: i,
        ));
      }
    }

    final deck = widget.player.playingSong;

    return Column(
      children: [
        // Compact Stage Header (reclaims ~155dp for the lyrics stage!)
        if (_cinemaMode)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 6, 10, 4),
            child: Row(
              children: [
                SongCover(song: song, repo: widget.repo, size: 30, radius: 7),
                const SizedBox(width: 10),
                Expanded(
                  child: Text(
                    '${song.title}${song.artist.isNotEmpty ? ' · ${song.artist}' : ''}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w800,
                      color: Color(0xDDFFE0F0),
                    ),
                  ),
                ),
                IconButton(
                  tooltip: 'Lyrics Language & Dual-Track',
                  icon: Icon(
                    Icons.translate_rounded,
                    size: 19,
                    color: isTranslatedOrDual ? pal.lit : Colors.white70,
                  ),
                  onPressed: _busyTransform ? null : () => _showLanguageSheet(song),
                  visualDensity: VisualDensity.compact,
                ),
                FilledButton.tonalIcon(
                  onPressed: () {
                    setState(() => _cinemaMode = false);
                    _recenterActiveLyric(animate: false, force: true);
                  },
                  icon: const Icon(Icons.fullscreen_exit_rounded, size: 15),
                  label: const Text('Exit', style: TextStyle(fontSize: 11.5)),
                  style: FilledButton.styleFrom(visualDensity: VisualDensity.compact),
                ),
              ],
            ),
          )
        else
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 6, 6, 4),
            child: Row(
              children: [
                GestureDetector(
                  onTap: () => _showStageToolsSheet(song),
                  child: Container(
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(11),
                      boxShadow: [
                        BoxShadow(
                          color: pal.orb1.withValues(alpha: 0.28),
                          blurRadius: 12,
                          spreadRadius: 1,
                        ),
                      ],
                    ),
                    child: SongCover(
                      song: song,
                      repo: widget.repo,
                      size: 46,
                      radius: 11,
                    ),
                  ),
                ),
                const SizedBox(width: 11),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        song.title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 15.5,
                          fontWeight: FontWeight.w900,
                          letterSpacing: -0.2,
                        ),
                      ),
                      const SizedBox(height: 1.5),
                      Text(
                        '${song.artist.isNotEmpty ? song.artist : song.source.toUpperCase()}'
                        '${hasAudio ? ' · Offline' : song.isYouTube ? ' · Audio pending' : ' · Needs MP3'}'
                        '${widget.player.primaryTrack != 'original' ? ' · ${SyncManager.labelForTrackKey(widget.player.primaryTrack)}' : ''}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 11.5,
                          color: Color(0xAAFFE0F0),
                        ),
                      ),
                    ],
                  ),
                ),
                if (_busyTransform || _busyRescanSong || _busyAiNotes)
                  const Padding(
                    padding: EdgeInsets.symmetric(horizontal: 6),
                    child: SizedBox(
                      width: 15,
                      height: 15,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  ),
                IconButton(
                  tooltip: 'Lyrics Language & Dual-Track',
                  icon: Icon(
                    Icons.translate_rounded,
                    size: 20,
                    color: isTranslatedOrDual ? pal.lit : Colors.white70,
                  ),
                  onPressed: _busyTransform ? null : () => _showLanguageSheet(song),
                  visualDensity: VisualDensity.compact,
                ),
                IconButton(
                  tooltip: 'Driving / Hands-Free Gesture Mode',
                  icon: const Icon(Icons.directions_car_rounded, size: 20),
                  onPressed: _openDrivingMode,
                  visualDensity: VisualDensity.compact,
                ),
                IconButton(
                  tooltip: 'Cinema Fullscreen Lyrics',
                  icon: const Icon(Icons.fullscreen_rounded, size: 22),
                  onPressed: () {
                    setState(() => _cinemaMode = true);
                    _recenterActiveLyric(animate: false, force: true);
                  },
                  visualDensity: VisualDensity.compact,
                ),
                IconButton(
                  tooltip: 'Stage Tools & Track Actions',
                  icon: const Icon(Icons.more_vert_rounded, size: 21),
                  onPressed: () => _showStageToolsSheet(song),
                  visualDensity: VisualDensity.compact,
                ),
              ],
            ),
          ),

        // Contextual Action Strip (ONLY visible when something actually needs attention)
        if (!_cinemaMode &&
            (!isViewingPlaying ||
                !hasAudio ||
                widget.player.pitchSemitones != 0 ||
                widget.player.hasLoopPoints ||
                (widget.player.statusNotice != null && isViewingPlaying)))
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 0, 14, 4),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(
                    children: [
                      if (!isViewingPlaying)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: FilledButton.icon(
                            onPressed: () {
                              widget.player.playSong(song.id);
                              _recenterActiveLyric(animate: false, force: true);
                            },
                            icon: const Icon(Icons.play_arrow_rounded, size: 16),
                            label: const Text('Play This Track',
                                style: TextStyle(fontSize: 12)),
                            style: FilledButton.styleFrom(
                              visualDensity: VisualDensity.compact,
                              backgroundColor: pal.accent,
                              foregroundColor: Colors.black,
                            ),
                          ),
                        ),
                      if (!hasAudio && song.isYouTube)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ActionChip(
                            avatar: _busyYtDownload
                                ? const SizedBox(
                                    width: 12,
                                    height: 12,
                                    child: CircularProgressIndicator(strokeWidth: 2),
                                  )
                                : const Icon(Icons.download_rounded, size: 14),
                            label: Text(
                              _busyYtDownload ? _ytDownloadMsg : 'Download Audio',
                              style: const TextStyle(fontSize: 11),
                            ),
                            visualDensity: VisualDensity.compact,
                            onPressed:
                                _busyYtDownload ? null : () => _downloadYtAudio(song),
                          ),
                        ),
                      if (!hasAudio && !song.isYouTube) ...[
                        if (song.isSuno)
                          Padding(
                            padding: const EdgeInsets.only(right: 6),
                            child: ActionChip(
                              avatar: _busyYtDownload
                                  ? const SizedBox(
                                      width: 12,
                                      height: 12,
                                      child: CircularProgressIndicator(strokeWidth: 2),
                                    )
                                  : const Icon(Icons.cloud_download_outlined, size: 14),
                              label: Text(
                                _busyYtDownload ? _ytDownloadMsg : 'Fetch MP3',
                                style: const TextStyle(fontSize: 11),
                              ),
                              visualDensity: VisualDensity.compact,
                              onPressed:
                                  _busyYtDownload ? null : () => _fetchSunoAudio(song),
                            ),
                          ),
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ActionChip(
                            avatar: _busyAttach
                                ? const SizedBox(
                                    width: 12,
                                    height: 12,
                                    child: CircularProgressIndicator(strokeWidth: 2),
                                  )
                                : const Icon(Icons.audio_file_rounded, size: 14),
                            label: Text(
                              _busyAttach ? 'Attaching…' : 'Attach MP3',
                              style: const TextStyle(fontSize: 11),
                            ),
                            visualDensity: VisualDensity.compact,
                            onPressed:
                                _busyAttach ? null : () => _attachLocalAudio(song),
                          ),
                        ),
                      ],
                      if (isViewingPlaying &&
                          widget.player.needsAudioFile &&
                          song.cues.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ActionChip(
                            avatar: const Icon(Icons.timer_outlined, size: 14),
                            label: const Text('Silent Timer',
                                style: TextStyle(fontSize: 11)),
                            visualDensity: VisualDensity.compact,
                            onPressed: widget.player.startSilentLyricTimer,
                          ),
                        ),
                      if (widget.player.pitchSemitones != 0)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ActionChip(
                            avatar: const Icon(Icons.music_note_rounded, size: 13),
                            label: Text(
                              'Key ${widget.player.pitchSemitones > 0 ? '+' : ''}${widget.player.pitchSemitones} st',
                              style: const TextStyle(fontSize: 11),
                            ),
                            visualDensity: VisualDensity.compact,
                            onPressed: _showVolumeSheet,
                          ),
                        ),
                      if (widget.player.hasLoopPoints)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ActionChip(
                            avatar: const Icon(Icons.repeat_rounded, size: 13),
                            label: Text(
                              widget.player.hasActiveLoop
                                  ? 'Loop ${formatDuration(widget.player.loopA!)}–${formatDuration(widget.player.loopB!)}'
                                  : 'Loop A ${formatDuration(widget.player.loopA!)}',
                              style: const TextStyle(fontSize: 11),
                            ),
                            visualDensity: VisualDensity.compact,
                            onPressed: _showVolumeSheet,
                          ),
                        ),
                    ],
                  ),
                ),
                if (widget.player.statusNotice != null && isViewingPlaying)
                  Padding(
                    padding: const EdgeInsets.only(top: 3),
                    child: Text(
                      widget.player.statusNotice!,
                      style: TextStyle(fontSize: 11, color: pal.lit),
                      textAlign: TextAlign.center,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
              ],
            ),
          ),

        // Lyrics | Notes | Both Mode Switcher (automatically selects Notes Only for instrumentals!)
        if (!_cinemaMode)
          Builder(
            builder: (_) {
              final autoNotesOnly = song.cues.isEmpty &&
                  (song.noteCues.isNotEmpty || song.isInstrumental);
              final effMode = autoNotesOnly ? 'notes' : _stageDisplayMode;
              return Padding(
                padding: const EdgeInsets.fromLTRB(14, 2, 14, 4),
                child: Row(
                  children: [
                    Container(
                      padding: const EdgeInsets.all(3),
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.06),
                        borderRadius: BorderRadius.circular(99),
                        border: Border.all(color: Colors.white12),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          for (final opt in const [
                            ('lyrics', 'Lyrics'),
                            ('notes', 'Notes'),
                            ('both', 'Both'),
                          ])
                            GestureDetector(
                              onTap: (autoNotesOnly && opt.$1 != 'notes')
                                  ? null
                                  : () => _setStageDisplayMode(opt.$1),
                              child: AnimatedContainer(
                                duration: const Duration(milliseconds: 140),
                                padding: const EdgeInsets.symmetric(
                                    horizontal: 12, vertical: 4),
                                decoration: BoxDecoration(
                                  color: effMode == opt.$1
                                      ? pal.accent
                                      : Colors.transparent,
                                  borderRadius: BorderRadius.circular(99),
                                ),
                                child: Text(
                                  opt.$2,
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    fontWeight: FontWeight.w800,
                                    color: effMode == opt.$1
                                        ? const Color(0xFF120814)
                                        : (autoNotesOnly && opt.$1 != 'notes')
                                            ? Colors.white24
                                            : Colors.white70,
                                  ),
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        autoNotesOnly
                            ? 'Instrumental · Notes Only'
                            : song.musicalKey.isNotEmpty
                                ? 'Key: ${song.musicalKey}'
                                : (song.noteCues.isNotEmpty
                                    ? '${song.noteCues.length} note phrases'
                                    : ''),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                            fontSize: 11, color: Color(0x88FFE0F0)),
                      ),
                    ),
                    if (_busyRescanSong || _busyAiNotes)
                      const SizedBox(
                        width: 14,
                        height: 14,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                  ],
                ),
              );
            },
          ),

        // Main Centered Karaoke / Musical Notes Stage (ONLY this subtree rebuilds on 50fps clock ticks!)
        Expanded(
          child: Builder(
            builder: (_) {
              final autoNotesOnly = song.cues.isEmpty &&
                  (song.noteCues.isNotEmpty || song.isInstrumental);
              final effMode = autoNotesOnly ? 'notes' : _stageDisplayMode;

              if (effMode == 'notes') {
                return ValueListenableBuilder<int>(
                  valueListenable: widget.player.deckNowMsNotifier,
                  builder: (context, deckMs, _) {
                    final nowMs = isViewingPlaying ? deckMs : 0;
                    return NotesStageFull(
                      song: song,
                      nowMs: nowMs,
                      pal: pal,
                      busySync: _busyRescanSong,
                      busyNotes: _busyAiNotes,
                      canGenerate: hasAudio,
                      onSeekMs: (ms) {
                        final targetSec =
                            ((ms + song.syncOffsetMs) / 1000.0).clamp(0.0, 36000.0);
                        if (isViewingPlaying) {
                          widget.player.seekTo(targetSec);
                          if (!widget.player.isPlaying) {
                            widget.player.togglePlay();
                          }
                        } else {
                          widget.player.playSong(song.id, startSec: targetSec);
                        }
                      },
                      onGenerateNotes: () => _generateNotesForSong(song),
                      onRunAiSync: () =>
                          _rescanSingleSong(song, mode: LyricsEngine.modeAiFull),
                    );
                  },
                );
              }

              if (song.cues.isEmpty) {
                return Center(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(Icons.auto_awesome_rounded, size: 46, color: pal.accent),
                        const SizedBox(height: 12),
                        const Text(
                          'No AI lyrics or notes yet for this track.',
                          style: TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w800,
                            color: Color(0xEEFFE0F0),
                          ),
                          textAlign: TextAlign.center,
                        ),
                        const SizedBox(height: 6),
                        const Text(
                          'Gemini AI listens directly to the audio for exact lyrics, sound-locked timing & musical notes (shows Notes Only if instrumental).',
                          style: TextStyle(fontSize: 12.5, color: Color(0x88FFE0F0)),
                          textAlign: TextAlign.center,
                        ),
                        const SizedBox(height: 18),
                        Wrap(
                          spacing: 10,
                          runSpacing: 8,
                          alignment: WrapAlignment.center,
                          children: [
                            FilledButton.icon(
                              onPressed: (_busyRescanSong || _busyAiNotes)
                                  ? null
                                  : () => _rescanSingleSong(
                                        song,
                                        mode: LyricsEngine.modeAiFull,
                                      ),
                              icon: _busyRescanSong
                                  ? const SizedBox(
                                      width: 15,
                                      height: 15,
                                      child: CircularProgressIndicator(strokeWidth: 2),
                                    )
                                  : const Icon(Icons.auto_awesome_rounded, size: 17),
                              label: Text(
                                _busyRescanSong
                                    ? 'AI Listening…'
                                    : 'AI Sync Lyrics & Notes',
                              ),
                            ),
                            OutlinedButton.icon(
                              onPressed: (_busyAiNotes || _busyRescanSong)
                                  ? null
                                  : () => _generateNotesForSong(song),
                              icon: _busyAiNotes
                                  ? const SizedBox(
                                      width: 15,
                                      height: 15,
                                      child: CircularProgressIndicator(strokeWidth: 2),
                                    )
                                  : const Icon(Icons.music_note_rounded, size: 17),
                              label: Text(
                                _busyAiNotes ? 'Extracting…' : 'AI Notes Only',
                              ),
                            ),
                            OutlinedButton.icon(
                              onPressed: () => _openEditSong(song),
                              icon: const Icon(Icons.edit_note_rounded, size: 17),
                              label: const Text('Paste / Edit'),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                );
              }

              return ValueListenableBuilder<int>(
                  valueListenable: widget.player.deckNowMsNotifier,
                  builder: (context, deckMs, _) {
                    final nowMs = isViewingPlaying ? deckMs : 0;
                    final idxInfo = isViewingPlaying
                        ? findActiveCueIndex(song.cues, nowMs)
                        : (activeIdx: -1, nextIdx: -1);
                    final targetIdx = isViewingPlaying
                        ? _computeTargetLyricIndex(song.cues, idxInfo, nowMs)
                        : -1;
                    final focusRefIdx = idxInfo.activeIdx >= 0
                        ? idxInfo.activeIdx
                        : (idxInfo.nextIdx >= 0 ? idxInfo.nextIdx : 0);

                    // Auto-center the currently sung line right in the MIDDLE of the screen!
                    if (_tab == 1 &&
                        isViewingPlaying &&
                        targetIdx >= 0 &&
                        targetIdx != _lastScrolledCue &&
                        !_lyricsFocus.isUserScrolling) {
                      final wasUnset = _lastScrolledCue < 0;
                      _lastScrolledCue = targetIdx;
                      WidgetsBinding.instance.addPostFrameCallback((_) {
                        if (!mounted || _tab != 1) return;
                        _lyricsFocus.focus(
                          targetIdx,
                          animate: !wasUnset,
                          topPadding: _stageHalfPad,
                        );
                      });
                    }

                    // Vocal countdown dots during intro or long instrumental breaks (> 2.2s)
                    ({int waitMs, int totalGapMs})? countdown;
                    if (isViewingPlaying &&
                        widget.player.isPlaying &&
                        idxInfo.activeIdx < 0 &&
                        idxInfo.nextIdx >= 0) {
                      final nextCue = song.cues[idxInfo.nextIdx];
                      final waitMs = nextCue.startMs - nowMs;
                      if (waitMs >= 500 && waitMs <= 28000) {
                        final prevEnd = idxInfo.nextIdx > 0
                            ? song.cues[idxInfo.nextIdx - 1].endMs
                            : 0;
                        final gap = (nextCue.startMs - prevEnd).clamp(0, 600000);
                        if (gap >= 2200) {
                          countdown = (
                            waitMs: waitMs,
                            totalGapMs: gap < 2500 ? 2500 : gap,
                          );
                        }
                      }
                    }

                    return Column(
                      children: [
                        if (effMode == 'both' && !_cinemaMode)
                          NotesStageStrip(
                            song: song,
                            nowMs: nowMs,
                            pal: pal,
                            busyNotes: _busyAiNotes,
                            canGenerate: hasAudio,
                            onSeekMs: (ms) {
                              final targetSec =
                                  ((ms + song.syncOffsetMs) / 1000.0)
                                      .clamp(0.0, 36000.0);
                              if (isViewingPlaying) {
                                widget.player.seekTo(targetSec);
                              } else {
                                widget.player.playSong(song.id, startSec: targetSec);
                              }
                            },
                            onGenerateNotes: () => _generateNotesForSong(song),
                          ),
                        if (sections.length > 1 && !_cinemaMode)
                          SizedBox(
                            height: 32,
                            child: ListView.separated(
                              scrollDirection: Axis.horizontal,
                              padding: const EdgeInsets.symmetric(
                                  horizontal: 14, vertical: 2),
                              itemCount: sections.length,
                              separatorBuilder: (_, __) =>
                                  const SizedBox(width: 6),
                              itemBuilder: (_, idx) {
                                final sec = sections[idx];
                                final isCurSec = isViewingPlaying &&
                                    idxInfo.activeIdx >= sec.firstIdx &&
                                    idxInfo.activeIdx <= sec.lastIdx;
                                return GestureDetector(
                                  onLongPress: () {
                                    final offsetSec =
                                        song.syncOffsetMs / 1000.0;
                                    final a = (sec.startMs / 1000.0 + offsetSec)
                                        .clamp(0.0, 36000.0);
                                    final b = (sec.endMs / 1000.0 + offsetSec)
                                        .clamp(a + 1.0, 36000.0);
                                    if (!isViewingPlaying) {
                                      widget.player.playSong(song.id, startSec: a);
                                    } else {
                                      widget.player.seekTo(a);
                                      if (!widget.player.isPlaying) {
                                        widget.player.togglePlay();
                                      }
                                    }
                                    widget.player.setLoopRange(a, b);
                                    _recenterActiveLyric(
                                        animate: true, force: true);
                                    ScaffoldMessenger.of(context).showSnackBar(
                                      SnackBar(
                                        content: Text(
                                          'Looping ${sec.label} (hold to loop, tap to jump)',
                                        ),
                                      ),
                                    );
                                  },
                                  child: InkWell(
                                    borderRadius: BorderRadius.circular(99),
                                    onTap: () {
                                      final targetSec =
                                          ((sec.startMs + song.syncOffsetMs) /
                                                  1000.0)
                                              .clamp(0.0, 36000.0);
                                      if (isViewingPlaying) {
                                        widget.player.seekTo(targetSec);
                                        if (!widget.player.isPlaying) {
                                          widget.player.togglePlay();
                                        }
                                      } else {
                                        widget.player.playSong(song.id,
                                            startSec: targetSec);
                                      }
                                      _recenterActiveLyric(
                                          animate: true, force: true);
                                    },
                                    child: AnimatedContainer(
                                      duration:
                                          const Duration(milliseconds: 180),
                                      padding: const EdgeInsets.symmetric(
                                          horizontal: 11, vertical: 4),
                                      decoration: BoxDecoration(
                                        color: isCurSec
                                            ? pal.accent.withValues(alpha: 0.24)
                                            : Colors.white
                                                .withValues(alpha: 0.06),
                                        borderRadius:
                                            BorderRadius.circular(99),
                                        border: Border.all(
                                          color: isCurSec
                                              ? pal.accent
                                                  .withValues(alpha: 0.72)
                                              : Colors.white
                                                  .withValues(alpha: 0.1),
                                        ),
                                      ),
                                      alignment: Alignment.center,
                                      child: Text(
                                        sec.label,
                                        style: TextStyle(
                                          fontSize: 11,
                                          fontWeight: isCurSec
                                              ? FontWeight.w800
                                              : FontWeight.w600,
                                          color: isCurSec
                                              ? pal.lit
                                              : const Color(0xBBFFE0F0),
                                        ),
                                      ),
                                    ),
                                  ),
                                );
                              },
                            ),
                          ),
                        Expanded(
                          child: LayoutBuilder(
                            builder: (context, constraints) {
                              final halfPad = (constraints.maxHeight * 0.44)
                                  .clamp(110.0, 340.0);
                              _stageHalfPad = halfPad;
                              return Stack(
                                children: [
                                  NotificationListener<ScrollNotification>(
                                    onNotification: (notification) {
                                      if (notification
                                              is ScrollUpdateNotification &&
                                          notification.dragDetails != null) {
                                        _onUserDraggedLyrics();
                                      }
                                      return false;
                                    },
                                    child: ShaderMask(
                                      shaderCallback: (bounds) =>
                                          const LinearGradient(
                                        begin: Alignment.topCenter,
                                        end: Alignment.bottomCenter,
                                        colors: [
                                          Colors.transparent,
                                          Colors.white,
                                          Colors.white,
                                          Colors.transparent,
                                        ],
                                        stops: [0.0, 0.12, 0.88, 1.0],
                                      ).createShader(bounds),
                                      blendMode: BlendMode.dstIn,
                                      child: ListView.builder(
                                        controller: _lyricsScroll,
                                        physics: const BouncingScrollPhysics(
                                          parent:
                                              AlwaysScrollableScrollPhysics(),
                                        ),
                                        padding: EdgeInsets.fromLTRB(
                                            16, halfPad, 16, halfPad),
                                        itemCount: song.cues.length,
                                        itemBuilder: (context, i) {
                                          final cue = song.cues[i];
                                          final prevSec = i > 0
                                              ? song.cues[i - 1].section
                                              : '';
                                          final showSectionHeader =
                                              cue.section.trim().isNotEmpty &&
                                                  cue.section != prevSec;
                                          final isActive =
                                              isViewingPlaying &&
                                                  i == idxInfo.activeIdx;
                                          final isPast = isViewingPlaying &&
                                              ((idxInfo.activeIdx >= 0 &&
                                                      i < idxInfo.activeIdx) ||
                                                  (idxInfo.activeIdx < 0 &&
                                                      idxInfo.nextIdx >= 0 &&
                                                      i < idxInfo.nextIdx) ||
                                                  (idxInfo.activeIdx < 0 &&
                                                      idxInfo.nextIdx < 0 &&
                                                      nowMs > cue.endMs));
                                          final dist = isViewingPlaying
                                              ? (i - focusRefIdx).abs()
                                              : (i == 0 ? 0 : 1);
                                          final text = song.resolveTrackText(
                                              cue, widget.player.primaryTrack);

                                          return Column(
                                            key: _lyricsFocus.keyFor(
                                                song.id, i),
                                            mainAxisSize: MainAxisSize.min,
                                            children: [
                                              if (showSectionHeader)
                                                Padding(
                                                  padding:
                                                      const EdgeInsets.fromLTRB(
                                                          0, 14, 0, 6),
                                                  child: Container(
                                                    padding: const EdgeInsets
                                                        .symmetric(
                                                      horizontal: 10,
                                                      vertical: 3,
                                                    ),
                                                    decoration: BoxDecoration(
                                                      color: Colors.white
                                                          .withValues(
                                                              alpha: 0.06),
                                                      borderRadius:
                                                          BorderRadius.circular(
                                                              99),
                                                      border: Border.all(
                                                        color: Colors.white
                                                            .withValues(
                                                                alpha: 0.1),
                                                      ),
                                                    ),
                                                    child: Text(
                                                      cue.section.toUpperCase(),
                                                      style: TextStyle(
                                                        fontSize: 10,
                                                        fontWeight:
                                                            FontWeight.w800,
                                                        letterSpacing: 1.1,
                                                        color: pal.accent
                                                            .withValues(
                                                                alpha: 0.85),
                                                      ),
                                                    ),
                                                  ),
                                                ),
                                              Material(
                                                color: Colors.transparent,
                                                child: InkWell(
                                                  borderRadius:
                                                      BorderRadius.circular(18),
                                                  onLongPress: () =>
                                                      _showLyricLineActions(
                                                          song,
                                                          cue,
                                                          text,
                                                          isViewingPlaying),
                                                  onTap: () {
                                                    final targetSec =
                                                        ((cue.startMs +
                                                                    song
                                                                        .syncOffsetMs) /
                                                                1000.0)
                                                            .clamp(0.0, 36000.0);
                                                    if (isViewingPlaying) {
                                                      widget.player
                                                          .seekTo(targetSec);
                                                      if (!widget
                                                          .player.isPlaying) {
                                                        widget.player
                                                            .togglePlay();
                                                      }
                                                    } else {
                                                      widget.player.playSong(
                                                          song.id,
                                                          startSec: targetSec);
                                                    }
                                                    _lyricsFocus
                                                        .clearUserScrollLock();
                                                    _syncLivePillTimer?.cancel();
                                                    if (_showSyncLivePill &&
                                                        mounted) {
                                                      setState(() =>
                                                          _showSyncLivePill =
                                                              false);
                                                    }
                                                    _lastScrolledCue = i;
                                                    WidgetsBinding.instance
                                                        .addPostFrameCallback(
                                                            (_) {
                                                      if (!mounted) return;
                                                      _lyricsFocus.focus(
                                                        i,
                                                        animate: true,
                                                        force: true,
                                                        topPadding: halfPad,
                                                      );
                                                    });
                                                  },
                                                  child: AnimatedContainer(
                                                    duration: const Duration(
                                                        milliseconds: 220),
                                                    curve: Curves.easeOutCubic,
                                                    width: double.infinity,
                                                    margin: EdgeInsets.symmetric(
                                                      vertical:
                                                          isActive ? 6 : 3,
                                                      horizontal: 2,
                                                    ),
                                                    padding: EdgeInsets.symmetric(
                                                      vertical:
                                                          isActive ? 14 : 9,
                                                      horizontal:
                                                          isActive ? 16 : 12,
                                                    ),
                                                    decoration: BoxDecoration(
                                                      color: isActive
                                                          ? pal.accent
                                                              .withValues(
                                                                  alpha: 0.13)
                                                          : Colors.transparent,
                                                      borderRadius:
                                                          BorderRadius.circular(
                                                              18),
                                                      border: Border.all(
                                                        color: isActive
                                                            ? pal.accent
                                                                .withValues(
                                                                    alpha: 0.30)
                                                            : Colors
                                                                .transparent,
                                                      ),
                                                      boxShadow: isActive
                                                          ? [
                                                              BoxShadow(
                                                                color: pal.orb1
                                                                    .withValues(
                                                                        alpha:
                                                                            0.14),
                                                                blurRadius: 22,
                                                                spreadRadius: 1,
                                                              ),
                                                            ]
                                                          : null,
                                                    ),
                                                    child: _buildLyricLine(
                                                      song: song,
                                                      cue: cue,
                                                      nextCueStartMs: i + 1 <
                                                              song.cues.length
                                                          ? song
                                                              .cues[i + 1]
                                                              .startMs
                                                          : null,
                                                      text: text,
                                                      isActive: isActive,
                                                      isPast: isPast,
                                                      dist: dist,
                                                      nowMs: nowMs,
                                                      pal: pal,
                                                    ),
                                                  ),
                                                ),
                                              ),
                                            ],
                                          );
                                        },
                                      ),
                                    ),
                                  ),
                                  if (countdown != null)
                                    Positioned(
                                      top: 10,
                                      left: 0,
                                      right: 0,
                                      child: Center(
                                        child: _buildVocalCountdownPill(
                                          countdown.waitMs,
                                          countdown.totalGapMs,
                                          pal,
                                        ),
                                      ),
                                    ),
                                  if (_showSyncLivePill &&
                                      isViewingPlaying &&
                                      targetIdx >= 0)
                                    Positioned(
                                      bottom: 14,
                                      left: 0,
                                      right: 0,
                                      child: Center(
                                        child: FilledButton.tonalIcon(
                                          onPressed: () => _recenterActiveLyric(
                                            animate: true,
                                            force: true,
                                          ),
                                          icon: const Icon(
                                              Icons.my_location_rounded,
                                              size: 16),
                                          label: const Text(
                                            'Sync to live line',
                                            style: TextStyle(
                                              fontSize: 12,
                                              fontWeight: FontWeight.w700,
                                            ),
                                          ),
                                          style: FilledButton.styleFrom(
                                            backgroundColor: pal.bgMid
                                                .withValues(alpha: 0.92),
                                            foregroundColor: pal.lit,
                                            side: BorderSide(
                                              color: pal.accent
                                                  .withValues(alpha: 0.55),
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                ],
                              );
                            },
                          ),
                        ),
                      ],
                    );
                  },
                );
            },
          ),
        ),

        if (_cinemaMode && deck != null) _buildCinemaMiniDock(pal, deck),
      ],
    );
  }

  void _showLyricLineActions(
    SongRecord song,
    LyricCue cue,
    String text,
    bool isViewingPlaying,
  ) {
    final secKey = widget.player.secondaryTrack;
    final secText = secKey != 'none' && secKey != widget.player.primaryTrack
        ? song.resolveTrackText(cue, secKey)
        : '';
    final targetSec =
        ((cue.startMs + song.syncOffsetMs) / 1000.0).clamp(0.0, 36000.0);
    showModalBottomSheet(
      context: context,
      backgroundColor: const Color(0xFF1A0D20),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
      ),
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 14, 18, 8),
              child: Column(
                children: [
                  Text(
                    formatDuration(cue.startMs / 1000.0),
                    style: const TextStyle(
                      fontSize: 11,
                      fontFamily: 'monospace',
                      color: Color(0x99FFE0F0),
                    ),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    '“$text”',
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w700,
                      color: Color(0xFFFFB3DB),
                    ),
                  ),
                ],
              ),
            ),
            const Divider(height: 1, color: Color(0x1FFFFFFF)),
            ListTile(
              leading: const Icon(Icons.movie_creation_rounded),
              title: const Text('Share Lyric Card / Karaoke Reel'),
              subtitle: const Text(
                'Create PNG quote card or MP4 video reel from this line',
                style: TextStyle(fontSize: 11.5),
              ),
              onTap: () {
                Navigator.pop(ctx);
                final idx = song.cues.indexWhere((c) => c.id == cue.id);
                _openShareClip(song, initialIndex: idx >= 0 ? idx : 0);
              },
            ),
            ListTile(
              leading: const Icon(Icons.copy_rounded),
              title: const Text('Copy Lyric Line'),
              onTap: () {
                Navigator.pop(ctx);
                Clipboard.setData(ClipboardData(text: text));
                ScaffoldMessenger.of(context).showSnackBar(
                  const SnackBar(content: Text('Lyric line copied!')),
                );
              },
            ),
            if (secText.trim().isNotEmpty && secText.trim() != text.trim())
              ListTile(
                leading: const Icon(Icons.translate_rounded),
                title: const Text('Copy Line + Translation'),
                onTap: () {
                  Navigator.pop(ctx);
                  Clipboard.setData(ClipboardData(text: '$text\n$secText'));
                  ScaffoldMessenger.of(context).showSnackBar(
                    const SnackBar(content: Text('Dual lyric line copied!')),
                  );
                },
              ),
            ListTile(
              leading: const Icon(Icons.first_page_rounded),
              title: Text('Set Practice Loop A (${formatDuration(targetSec)})'),
              onTap: () {
                Navigator.pop(ctx);
                if (!isViewingPlaying) {
                  widget.player.playSong(song.id, startSec: targetSec);
                }
                widget.player.setLoopA(targetSec);
                ScaffoldMessenger.of(context).showSnackBar(
                  SnackBar(
                      content: Text('Loop A set to ${formatDuration(targetSec)}')),
                );
              },
            ),
            ListTile(
              leading: const Icon(Icons.last_page_rounded),
              title: Text(
                  'Set Practice Loop B (${formatDuration(((cue.endMs + song.syncOffsetMs) / 1000.0).clamp(0.0, 36000.0))})'),
              onTap: () {
                Navigator.pop(ctx);
                final endSec = ((cue.endMs + song.syncOffsetMs) / 1000.0)
                    .clamp(0.0, 36000.0);
                widget.player.setLoopB(endSec);
                ScaffoldMessenger.of(context).showSnackBar(
                  SnackBar(
                      content: Text('Loop B set to ${formatDuration(endSec)}')),
                );
              },
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildLyricLine({
    required SongRecord song,
    required LyricCue cue,
    int? nextCueStartMs,
    required String text,
    required bool isActive,
    required bool isPast,
    required int dist,
    required int nowMs,
    required SongPalette pal,
  }) {
    final schedule = _scheduleFor(song, cue, text, nextCueStartMs);
    final secKey = widget.player.secondaryTrack;
    final showSecondary =
        secKey != 'none' && secKey != widget.player.primaryTrack;
    final secText = showSecondary ? song.resolveTrackText(cue, secKey) : '';

    final activeSize = _cinemaMode ? 27.0 : 23.5;
    final inactiveSize = dist <= 1
        ? (_cinemaMode ? 20.0 : 18.5)
        : dist == 2
            ? (_cinemaMode ? 18.0 : 17.0)
            : (_cinemaMode ? 17.0 : 16.0);
    final inactiveAlpha = dist <= 1
        ? (isPast ? 0.48 : 0.66)
        : dist == 2
            ? (isPast ? 0.30 : 0.38)
            : (isPast ? 0.20 : 0.24);

    final primaryWidget = KaraokeLine(
      schedule: schedule,
      nowMs: nowMs,
      isActive: isActive && widget.player.isViewingPlaying,
      isPast: isPast,
      fontSize: activeSize,
      inactiveFontSize: inactiveSize,
      textAlign: TextAlign.center,
      litColor: pal.lit,
      glowColor: pal.accent,
      upcomingColor: isActive
          ? Colors.white.withValues(alpha: 0.45)
          : Colors.white.withValues(alpha: inactiveAlpha),
      pastColor: Colors.white.withValues(alpha: inactiveAlpha),
    );
    if (!showSecondary || secText.trim().isEmpty || secText.trim() == text.trim()) {
      return primaryWidget;
    }
    final secDir =
        hasRtlCharacters(secText) ? TextDirection.rtl : TextDirection.ltr;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.center,
      mainAxisSize: MainAxisSize.min,
      children: [
        primaryWidget,
        const SizedBox(height: 5),
        Text(
          secText,
          textAlign: TextAlign.center,
          textDirection: secDir,
          style: TextStyle(
            fontSize: isActive ? (_cinemaMode ? 15.5 : 14.5) : 12.5,
            height: 1.28,
            fontWeight: isActive ? FontWeight.w600 : FontWeight.w400,
            color: isActive
                ? pal.lit.withValues(alpha: 0.90)
                : Colors.white.withValues(alpha: inactiveAlpha * 0.85),
          ),
        ),
      ],
    );
  }

  /// Word timelines & song tempo are cached for the WHOLE song + selected track:
  /// the lyric list rebuilds smoothly while a song plays, so re-tokenizing ~100
  /// lines on every frame would burn battery and drop frames.
  String _scheduleOwner = '';
  SongPace? _scheduleSongPace;
  Map<int, KaraokeSchedule> _schedules = {};

  KaraokeSchedule _scheduleFor(
    SongRecord song,
    LyricCue cue,
    String text,
    int? nextCueStartMs,
  ) {
    final owner =
        '${song.id}|${widget.player.primaryTrack}|${song.cues.length}|${song.updatedAt}';
    if (owner != _scheduleOwner) {
      _scheduleOwner = owner;
      _scheduleSongPace = computeSongPace(song.cues, bpm: song.bpm);
      _schedules = {};
    }
    return _schedules.putIfAbsent(
      cue.id,
      () => buildWordSchedule(
        cue: cue,
        displayText: text,
        isOriginalTrack: widget.player.primaryTrack == 'original',
        nextCueStartMs: nextCueStartMs,
        songPace: _scheduleSongPace,
      ),
    );
  }

  /// Keeps the line being sung in the MIDDLE of the lyric view.
  late final LyricAutoScroller _lyricsFocus = LyricAutoScroller(_lyricsScroll);

  /// THE single sound & playback control deck across the entire Android app.
  /// Only the thin seek bar & clock text listen to `positionNotifier` at 50fps,
  /// keeping the rest of the dock and app completely rebuild-free while playing!
  Widget _buildSinglePlayerDock(SongPalette pal, SongRecord deck) {
    final p = widget.player;
    final dur = p.durationSec > 0
        ? p.durationSec
        : (deck.durationSec > 0 ? deck.durationSec : 1.0);

    return Container(
      decoration: BoxDecoration(
        color: const Color(0xE8100718),
        border: Border(
          top: BorderSide(color: Colors.white.withValues(alpha: 0.1)),
        ),
      ),
      padding: const EdgeInsets.fromLTRB(12, 2, 6, 6),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          ValueListenableBuilder<double>(
            valueListenable: p.positionNotifier,
            builder: (_, sec, __) {
              final pos = sec.clamp(0.0, dur);
              return SizedBox(
                height: 20,
                child: SliderTheme(
                  data: SliderTheme.of(context).copyWith(
                    trackHeight: 2.8,
                    thumbShape:
                        const RoundSliderThumbShape(enabledThumbRadius: 5.0),
                    overlayShape:
                        const RoundSliderOverlayShape(overlayRadius: 11),
                    activeTrackColor: pal.accent,
                    thumbColor: Colors.white,
                    inactiveTrackColor: Colors.white12,
                  ),
                  child: Slider(
                    value: pos,
                    min: 0,
                    max: dur,
                    onChanged: (v) {
                      p.seekTo(v);
                      if (_tab == 1) {
                        _recenterActiveLyric(animate: false, force: true);
                      }
                    },
                  ),
                ),
              );
            },
          ),
          Row(
            children: [
              Expanded(
                child: InkWell(
                  borderRadius: BorderRadius.circular(10),
                  onTap: () {
                    p.focusPlayingSong();
                    _openStageTab();
                  },
                  child: Row(
                    children: [
                      SongCover(
                          song: deck, repo: widget.repo, size: 38, radius: 8),
                      const SizedBox(width: 9),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              children: [
                                Flexible(
                                  child: Text(
                                    deck.title,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: const TextStyle(
                                      fontSize: 12.5,
                                      fontWeight: FontWeight.w800,
                                    ),
                                  ),
                                ),
                                if (p.isViewingOther && p.isPlaying)
                                  Container(
                                    margin: const EdgeInsets.only(left: 5),
                                    padding: const EdgeInsets.symmetric(
                                        horizontal: 5, vertical: 1),
                                    decoration: BoxDecoration(
                                      color: pal.accent.withValues(alpha: 0.25),
                                      borderRadius: BorderRadius.circular(99),
                                    ),
                                    child: Text(
                                      'LIVE',
                                      style: TextStyle(
                                        fontSize: 8.5,
                                        fontWeight: FontWeight.w900,
                                        color: pal.lit,
                                      ),
                                    ),
                                  ),
                              ],
                            ),
                            Row(
                              children: [
                                ValueListenableBuilder<double>(
                                  valueListenable: p.positionNotifier,
                                  builder: (_, sec, __) => Text(
                                    '${formatDuration(sec.clamp(0.0, dur))} / ${formatDuration(dur)}',
                                    style: const TextStyle(
                                      fontSize: 10.5,
                                      fontFamily: 'monospace',
                                      color: Color(0xAAFFE0F0),
                                    ),
                                  ),
                                ),
                                if (p.hasSleepTimer) ...[
                                  const SizedBox(width: 6),
                                  Icon(Icons.bedtime_rounded,
                                      size: 11, color: pal.lit),
                                  const SizedBox(width: 2),
                                  Text(
                                    p.sleepTimerLabel,
                                    style: TextStyle(
                                      fontSize: 10,
                                      fontWeight: FontWeight.w700,
                                      color: pal.lit,
                                    ),
                                  ),
                                ],
                              ],
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              IconButton(
                icon: const Icon(Icons.skip_previous_rounded, size: 22),
                onPressed: p.playPrevious,
                visualDensity: VisualDensity.compact,
              ),
              Container(
                width: 38,
                height: 38,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  gradient: LinearGradient(colors: [pal.orb1, pal.orb2]),
                ),
                child: IconButton(
                  padding: EdgeInsets.zero,
                  icon: p.loadingAudio
                      ? const SizedBox(
                          width: 17,
                          height: 17,
                          child: CircularProgressIndicator(
                              strokeWidth: 2, color: Colors.white),
                        )
                      : Icon(
                          p.isPlaying
                              ? Icons.pause_rounded
                              : Icons.play_arrow_rounded,
                          color: Colors.white,
                          size: 22,
                        ),
                  onPressed: p.togglePlay,
                ),
              ),
              IconButton(
                icon: const Icon(Icons.skip_next_rounded, size: 22),
                onPressed: p.playNext,
                visualDensity: VisualDensity.compact,
              ),
              IconButton(
                icon: const Icon(Icons.queue_music_rounded, size: 19),
                tooltip: 'Up Next Queue',
                onPressed: _showQueueSheet,
                visualDensity: VisualDensity.compact,
              ),
              IconButton(
                icon: const Icon(Icons.tune_rounded, size: 19),
                tooltip: 'Volume, speed, sleep timer & offset',
                onPressed: _showVolumeSheet,
                visualDensity: VisualDensity.compact,
              ),
            ],
          ),
        ],
      ),
    );
  }
}
