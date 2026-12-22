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
import '../services/lyrics_fetcher.dart';
import '../services/media_importer.dart';
import '../services/karaoke_schedule.dart';
import '../services/phone_media_bridge.dart';
import '../services/player_controller.dart';
import '../services/sync_manager.dart';
import '../services/updater_service.dart';
import '../widgets/karaoke_line.dart';
import '../widgets/lyric_auto_scroller.dart';
import '../widgets/song_cover.dart';
import 'add_song_sheet.dart';
import 'edit_song_screen.dart';
import 'scan_phone_screen.dart';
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
  LibrarySortMode _sortMode = LibrarySortMode.recent;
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
  bool _busyFetchLyrics = false;
  bool _busyYtDownload = false;
  bool _busyAttach = false;
  String _ytDownloadMsg = '';
  AppUpdateInfo? _updateInfo;
  UpdateDownloadState _updState = const UpdateDownloadState();
  bool _dismissedUpdate = false;
  DateTime _lastUpdateCheckAt = DateTime.fromMillisecondsSinceEpoch(0);

  final ScrollController _lyricsScroll = ScrollController();
  int _lastScrolledCue = -99;
  String _scrollSongId = '';

  static const String _prefKeepScreenOn = 'ls_keep_screen_on_v1';

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.player.addListener(_syncWakeLock);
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
      if (keep != null && mounted) {
        setState(() => _keepScreenOn = keep);
      }
    } catch (_) {}
    _syncWakeLock();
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
    PhoneMediaBridge.setSharedTextListener(null);
    PhoneMediaBridge.removeUpdateDownloadListener(_handleUpdateStateEvent);
    unawaited(PhoneMediaBridge.setKeepScreenOn(false));
    _incomingShare.dispose();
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
    setState(() => _tab = 1);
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
                                key: ValueKey('q_${sid}_$i'),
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

  Future<void> _fetchLyricsForSong(SongRecord song) async {
    if (_busyFetchLyrics) return;
    setState(() => _busyFetchLyrics = true);
    try {
      final audioFile = widget.repo.getAudioFile(song);
      final res = await LyricsFetcher.resolveLocalTrackLyrics(
        audioFile: audioFile,
        title: song.title,
        artist: song.artist,
        durationSec: song.durationSec,
      );
      if (!mounted) return;
      if (res == null || !res.found || (res.cues.isEmpty && res.rawLyrics.isEmpty)) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('No embedded ID3 lyrics or LRCLIB match found for this track.'),
          ),
        );
        return;
      }
      final latest = widget.repo.getById(song.id) ?? song;
      final betterArtist = res.artist.isNotEmpty &&
              (latest.artist.isEmpty ||
                  latest.artist.toLowerCase() == 'local track' ||
                  latest.artist.toLowerCase() == 'unknown')
          ? res.artist
          : latest.artist;
      var updated = latest.copyWith(
        artist: betterArtist,
        rawLyrics: res.rawLyrics,
        cues: res.cues,
        timingSource: res.timingSource,
        syncConfidence: res.synced ? 0.92 : null,
        durationSec: latest.durationSec > 0 ? latest.durationSec : res.durationSec,
        tracks: const {},
      );
      updated = await widget.repo.upsertSong(updated, urgentSync: true);
      if (widget.sync.autoTranslateOnImport && widget.sync.geminiApiKey.isNotEmpty) {
        updated = await MediaImporter.maybeAutoTranslateSong(
          song: updated,
          repo: widget.repo,
          enabled: true,
          targetLang: widget.sync.autoTranslateLang,
          apiKey: widget.sync.geminiApiKey,
          model: widget.sync.geminiModel,
        );
      }
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            res.synced
                ? 'Loaded ${updated.cues.length} synced lines (${res.source})!'
                : 'Loaded plain lyrics (${res.source}).',
          ),
        ),
      );
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not fetch lyrics: $e')),
        );
      }
    } finally {
      if (mounted) setState(() => _busyFetchLyrics = false);
    }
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
          listenable: Listenable.merge([widget.player, widget.repo]),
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
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceEvenly,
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
                      if (!(_cinemaMode && _tab == 1)) _buildTopBar(pal),
                      if (!(_cinemaMode && _tab == 1) &&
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
                      if (deck != null) _buildSinglePlayerDock(pal, deck),
                      if (!(_cinemaMode && _tab == 1))
                        NavigationBar(
                        height: 62,
                        backgroundColor: const Color(0xCC0D0714),
                        indicatorColor: pal.accent.withValues(alpha: 0.25),
                        selectedIndex: _tab,
                        onDestinationSelected: (i) {
                          setState(() {
                            _tab = i;
                            if (i != 1) _cinemaMode = false;
                          });
                          _syncWakeLock();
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
          var batchFetching = false;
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
                              '${missingLyrics.length} tracks missing synced lyrics',
                              style: const TextStyle(fontWeight: FontWeight.w700),
                            ),
                            const SizedBox(height: 8),
                            FilledButton.icon(
                              onPressed: batchFetching
                                  ? null
                                  : () async {
                                      setSheetState(() => batchFetching = true);
                                      var ok = 0;
                                      final batch = missingLyrics.take(12).toList();
                                      for (final s in batch) {
                                        try {
                                          final res = await LyricsFetcher.resolveLocalTrackLyrics(
                                            audioFile: widget.repo.getAudioFile(s),
                                            title: s.title,
                                            artist: s.artist,
                                            durationSec: s.durationSec,
                                          );
                                          if (res != null && res.found && res.cues.isNotEmpty) {
                                            await widget.repo.upsertSong(
                                              s.copyWith(
                                                rawLyrics: res.rawLyrics,
                                                cues: res.cues,
                                                timingSource: res.timingSource,
                                                syncConfidence: res.synced ? 0.92 : null,
                                                tracks: const {},
                                              ),
                                              urgentSync: true,
                                            );
                                            ok++;
                                          }
                                        } catch (_) {}
                                      }
                                      if (ctx.mounted) {
                                        setSheetState(() => batchFetching = false);
                                      }
                                      if (mounted) {
                                        ScaffoldMessenger.of(context).showSnackBar(
                                          SnackBar(
                                            content: Text(
                                              'Auto-fetched lyrics for $ok/${batch.length} songs!',
                                            ),
                                          ),
                                        );
                                      }
                                    },
                              icon: batchFetching
                                  ? const SizedBox(
                                      width: 15,
                                      height: 15,
                                      child: CircularProgressIndicator(strokeWidth: 2),
                                    )
                                  : const Icon(Icons.auto_awesome_rounded, size: 17),
                              label: Text(
                                batchFetching
                                    ? 'Searching LRCLIB…'
                                    : 'Auto-Fetch Missing Lyrics (Free)',
                              ),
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
                            setState(() => _tab = 1);
                            _syncWakeLock();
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
            setState(() => _tab = 1);
            _syncWakeLock();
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
                          if (activePl != null) {
                            widget.player.setQueue(activePl.songIds, startId: s.id);
                          }
                          widget.player.playSong(s.id);
                          setState(() => _tab = 1);
                          _syncWakeLock();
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
                      onSelected: (m) => setState(() => _sortMode = m),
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
                        setState(() => _tab = 1);
                        _syncWakeLock();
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
                  setState(() => _tab = 1);
                  _syncWakeLock();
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
    final nowMs = isViewingPlaying ? widget.player.deckNowMs : 0;
    final idxInfo = isViewingPlaying
        ? findActiveCueIndex(song.cues, nowMs)
        : (activeIdx: -1, nextIdx: -1);

    // Switching songs must re-centre even if both start on the same cue index.
    if (_scrollSongId != song.id) {
      _scrollSongId = song.id;
      _lastScrolledCue = -99;
    }

    if (isViewingPlaying &&
        idxInfo.activeIdx >= 0 &&
        idxInfo.activeIdx != _lastScrolledCue) {
      _lastScrolledCue = idxInfo.activeIdx;
      // Defer: we are inside build(), the scroll view has not laid out yet.
      WidgetsBinding.instance
          .addPostFrameCallback((_) => _lyricsFocus.focus(idxInfo.activeIdx));
    }

    // Extract distinct song sections for one-tap jump & long-press section looping
    final sections = <({String label, int startMs, int endMs})>[];
    for (final c in song.cues) {
      if (c.section.trim().isEmpty) continue;
      if (sections.isEmpty || sections.last.label != c.section) {
        sections.add((label: c.section, startMs: c.startMs, endMs: c.endMs));
      } else {
        final prev = sections.removeLast();
        sections.add((
          label: prev.label,
          startMs: prev.startMs,
          endMs: c.endMs > prev.endMs ? c.endMs : prev.endMs,
        ));
      }
    }

    return Column(
      children: [
        if (_cinemaMode)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 6, 12, 4),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    '${song.title}${song.artist.isNotEmpty ? ' · ${song.artist}' : ''}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 13.5,
                      fontWeight: FontWeight.w800,
                      color: Color(0xDDFFE0F0),
                    ),
                  ),
                ),
                FilledButton.tonalIcon(
                  onPressed: () => setState(() => _cinemaMode = false),
                  icon: const Icon(Icons.fullscreen_exit_rounded, size: 16),
                  label: const Text('Exit Cinema', style: TextStyle(fontSize: 11.5)),
                  style: FilledButton.styleFrom(visualDensity: VisualDensity.compact),
                ),
              ],
            ),
          )
        else
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
          child: Column(
            children: [
              // Pure cover-photo + audio stage for ALL sources (including YouTube audio-only!)
              Row(
                children: [
                  SongCover(song: song, repo: widget.repo, size: 84, radius: 16),
                  const SizedBox(width: 14),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          song.title,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                              fontSize: 18, fontWeight: FontWeight.w900),
                        ),
                        const SizedBox(height: 3),
                        Text(
                          '${song.artist.isNotEmpty ? song.artist : song.source.toUpperCase()} · ${song.timingSource}'
                          '${widget.repo.hasLocalAudio(song) ? ' · OFFLINE / BG' : song.isYouTube ? ' · AUDIO PENDING' : ' · NEEDS MP3'}',
                          style: const TextStyle(
                              fontSize: 12, color: Color(0xAAFFE0F0)),
                        ),
                      ],
                    ),
                  ),
                  IconButton(
                    tooltip: 'Cinema Fullscreen Lyrics',
                    icon: const Icon(Icons.fullscreen_rounded, size: 22),
                    onPressed: () => setState(() => _cinemaMode = true),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: [
                    if (!isViewingPlaying)
                      Padding(
                        padding: const EdgeInsets.only(right: 8),
                        child: FilledButton.icon(
                          onPressed: () => widget.player.playSong(song.id),
                          icon: const Icon(Icons.play_arrow, size: 17),
                          label: const Text('Play This Track'),
                          style: FilledButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                            backgroundColor: pal.accent,
                            foregroundColor: Colors.black,
                          ),
                        ),
                      ),
                    if (song.isYouTube && !widget.repo.hasLocalAudio(song))
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ActionChip(
                          avatar: _busyYtDownload
                              ? const SizedBox(
                                  width: 13,
                                  height: 13,
                                  child: CircularProgressIndicator(strokeWidth: 2),
                                )
                              : const Icon(Icons.download_rounded, size: 15),
                          label: Text(
                            _busyYtDownload ? _ytDownloadMsg : 'Download Audio',
                            style: const TextStyle(fontSize: 11.5),
                          ),
                          visualDensity: VisualDensity.compact,
                          onPressed: _busyYtDownload ? null : () => _downloadYtAudio(song),
                        ),
                      ),
                    if (!song.isYouTube && !widget.repo.hasLocalAudio(song)) ...[
                      if (song.isSuno)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ActionChip(
                            avatar: _busyYtDownload
                                ? const SizedBox(
                                    width: 13,
                                    height: 13,
                                    child: CircularProgressIndicator(strokeWidth: 2),
                                  )
                                : const Icon(Icons.cloud_download_outlined, size: 15),
                            label: Text(
                              _busyYtDownload ? _ytDownloadMsg : 'Fetch MP3',
                              style: const TextStyle(fontSize: 11.5),
                            ),
                            visualDensity: VisualDensity.compact,
                            onPressed: _busyYtDownload ? null : () => _fetchSunoAudio(song),
                          ),
                        ),
                      if (song.isSuno && song.sourceUrl.startsWith('http'))
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ActionChip(
                            avatar: const Icon(Icons.open_in_new, size: 14),
                            label: const Text('Open Suno', style: TextStyle(fontSize: 11.5)),
                            visualDensity: VisualDensity.compact,
                            onPressed: () {
                              final u = Uri.tryParse(song.sourceUrl);
                              if (u != null) {
                                launchUrl(u, mode: LaunchMode.externalApplication);
                              }
                            },
                          ),
                        ),
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ActionChip(
                          avatar: _busyAttach
                              ? const SizedBox(
                                  width: 13,
                                  height: 13,
                                  child: CircularProgressIndicator(strokeWidth: 2),
                                )
                              : const Icon(Icons.audio_file_rounded, size: 15),
                          label: Text(
                            _busyAttach ? 'Attaching…' : 'Attach MP3',
                            style: const TextStyle(fontSize: 11.5),
                          ),
                          visualDensity: VisualDensity.compact,
                          onPressed: _busyAttach ? null : () => _attachLocalAudio(song),
                        ),
                      ),
                    ],
                    if (!widget.repo.hasLocalAudio(song) && widget.sync.isPcPaired)
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ActionChip(
                          avatar: const Icon(Icons.wifi_rounded, size: 14),
                          label: const Text('Sync PC', style: TextStyle(fontSize: 11.5)),
                          visualDensity: VisualDensity.compact,
                          onPressed: widget.sync.busy
                              ? null
                              : () async {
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
                      ),
                    if (isViewingPlaying &&
                        widget.player.needsAudioFile &&
                        song.cues.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ActionChip(
                          avatar: const Icon(Icons.timer_outlined, size: 14),
                          label: const Text('Silent Timer', style: TextStyle(fontSize: 11.5)),
                          visualDensity: VisualDensity.compact,
                          onPressed: widget.player.startSilentLyricTimer,
                        ),
                      ),
                    for (final tk in [
                      ('original', 'Original'),
                      ('english', 'English'),
                      ('phonetic', 'Sounds Like'),
                      for (final k in song.tracks.keys)
                        if (k.startsWith('lang:')) (k, SyncManager.labelForTrackKey(k)),
                    ])
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ChoiceChip(
                          label: Text(
                            tk.$1 != 'original' &&
                                    LibraryRepository.isTrackCached(
                                        song.cues, song.tracks[tk.$1])
                                ? '${tk.$2} ✓'
                                : tk.$2,
                            style: const TextStyle(fontSize: 11.5),
                          ),
                          selected: widget.player.primaryTrack == tk.$1,
                          onSelected: _busyTransform
                              ? null
                              : (_) => _selectTrack(song, tk.$1),
                          visualDensity: VisualDensity.compact,
                        ),
                      ),
                    Padding(
                      padding: const EdgeInsets.only(right: 6),
                      child: ActionChip(
                        avatar: const Icon(Icons.translate_rounded, size: 14),
                        label: const Text('More Languages', style: TextStyle(fontSize: 11.5)),
                        visualDensity: VisualDensity.compact,
                        onPressed: _busyTransform ? null : () => _showLanguageSheet(song),
                      ),
                    ),
                    Padding(
                      padding: const EdgeInsets.only(right: 6),
                      child: ActionChip(
                        avatar: const Icon(Icons.subtitles_outlined, size: 14),
                        label: Text(
                          widget.player.secondaryTrack == 'none'
                              ? '2nd Line'
                              : '2nd: ${SyncManager.labelForTrackKey(widget.player.secondaryTrack)}',
                          style: const TextStyle(fontSize: 11.5),
                        ),
                        visualDensity: VisualDensity.compact,
                        onPressed: _busyTransform
                            ? null
                            : () => _showLanguageSheet(song, initialSecondary: true),
                      ),
                    ),
                    Padding(
                      padding: const EdgeInsets.only(right: 6),
                      child: ActionChip(
                        avatar: const Icon(Icons.edit_note_rounded, size: 15),
                        label: const Text('Edit', style: TextStyle(fontSize: 11.5)),
                        visualDensity: VisualDensity.compact,
                        onPressed: () => _openEditSong(song),
                      ),
                    ),
                    if (song.cues.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ActionChip(
                          avatar: const Icon(Icons.touch_app_rounded, size: 14),
                          label: const Text('Tap-Sync', style: TextStyle(fontSize: 11.5)),
                          visualDensity: VisualDensity.compact,
                          onPressed: () => _openEditSong(song, tapSync: true),
                        ),
                      ),
                    if (song.cues.isNotEmpty && song.timingSource == 'bpm')
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ActionChip(
                          avatar: const Icon(Icons.auto_awesome_rounded, size: 14),
                          label: Text(
                            _busyFetchLyrics ? 'Searching…' : 'Fetch Synced Lyrics',
                            style: const TextStyle(fontSize: 11.5),
                          ),
                          visualDensity: VisualDensity.compact,
                          onPressed: _busyFetchLyrics ? null : () => _fetchLyricsForSong(song),
                        ),
                      ),
                    if (widget.player.pitchSemitones != 0)
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ActionChip(
                          avatar: const Icon(Icons.music_note_rounded, size: 14),
                          label: Text(
                            'Key ${widget.player.pitchSemitones > 0 ? '+' : ''}${widget.player.pitchSemitones} st',
                            style: const TextStyle(fontSize: 11.5),
                          ),
                          visualDensity: VisualDensity.compact,
                          onPressed: _showVolumeSheet,
                        ),
                      ),
                    if (widget.player.hasLoopPoints)
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ActionChip(
                          avatar: const Icon(Icons.repeat_rounded, size: 14),
                          label: Text(
                            widget.player.hasActiveLoop
                                ? 'Loop ${formatDuration(widget.player.loopA!)}–${formatDuration(widget.player.loopB!)}'
                                : 'Loop A ${formatDuration(widget.player.loopA!)}',
                            style: const TextStyle(fontSize: 11.5),
                          ),
                          visualDensity: VisualDensity.compact,
                          onPressed: _showVolumeSheet,
                        ),
                      ),
                    if (_busyTransform || _busyFetchLyrics)
                      const Padding(
                        padding: EdgeInsets.only(left: 6),
                        child: SizedBox(
                          width: 14,
                          height: 14,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        ),
                      ),
                  ],
                ),
              ),
              if (widget.player.statusNotice != null && isViewingPlaying)
                Padding(
                  padding: const EdgeInsets.only(top: 6),
                  child: Text(
                    widget.player.statusNotice!,
                    style: TextStyle(fontSize: 11.5, color: pal.lit),
                    textAlign: TextAlign.center,
                  ),
                ),
            ],
          ),
        ),
        if (sections.length > 1)
          SizedBox(
            height: 36,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 3),
              itemCount: sections.length,
              separatorBuilder: (_, __) => const SizedBox(width: 6),
              itemBuilder: (_, idx) {
                final sec = sections[idx];
                return GestureDetector(
                  onLongPress: () {
                    final offsetSec = song.syncOffsetMs / 1000.0;
                    final a = (sec.startMs / 1000.0 + offsetSec).clamp(0.0, 36000.0);
                    final b = (sec.endMs / 1000.0 + offsetSec).clamp(a + 1.0, 36000.0);
                    if (!isViewingPlaying) {
                      widget.player.playSong(song.id, startSec: a);
                    } else {
                      widget.player.seekTo(a);
                      if (!widget.player.isPlaying) widget.player.togglePlay();
                    }
                    widget.player.setLoopRange(a, b);
                    ScaffoldMessenger.of(context).showSnackBar(
                      SnackBar(content: Text('Looping ${sec.label} (hold to loop, tap to jump)')),
                    );
                  },
                  child: ActionChip(
                    label: Text(sec.label, style: const TextStyle(fontSize: 11)),
                    visualDensity: VisualDensity.compact,
                    onPressed: () {
                      final targetSec = ((sec.startMs + song.syncOffsetMs) / 1000.0).clamp(0.0, 36000.0);
                      if (isViewingPlaying) {
                        widget.player.seekTo(targetSec);
                        if (!widget.player.isPlaying) widget.player.togglePlay();
                      } else {
                        widget.player.playSong(song.id, startSec: targetSec);
                      }
                    },
                  ),
                );
              },
            ),
          ),
        const Divider(height: 1, color: Color(0x1FFFFFFF)),
        Expanded(
          child: song.cues.isEmpty
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(Icons.lyrics_outlined, size: 42, color: pal.accent),
                        const SizedBox(height: 10),
                        const Text(
                          'No timed lyrics yet for this track.',
                          style: TextStyle(
                            fontSize: 14.5,
                            fontWeight: FontWeight.w700,
                            color: Color(0xDDFFE0F0),
                          ),
                          textAlign: TextAlign.center,
                        ),
                        const SizedBox(height: 6),
                        const Text(
                          'Search embedded ID3 tags & free LRCLIB synced lyrics, or paste your own.',
                          style: TextStyle(fontSize: 12, color: Color(0x88FFE0F0)),
                          textAlign: TextAlign.center,
                        ),
                        const SizedBox(height: 16),
                        Wrap(
                          spacing: 10,
                          runSpacing: 8,
                          alignment: WrapAlignment.center,
                          children: [
                            FilledButton.icon(
                              onPressed: _busyFetchLyrics
                                  ? null
                                  : () => _fetchLyricsForSong(song),
                              icon: _busyFetchLyrics
                                  ? const SizedBox(
                                      width: 15,
                                      height: 15,
                                      child: CircularProgressIndicator(strokeWidth: 2),
                                    )
                                  : const Icon(Icons.auto_awesome_rounded, size: 17),
                              label: Text(
                                _busyFetchLyrics
                                    ? 'Searching LRCLIB…'
                                    : 'Fetch Synced Lyrics (Free)',
                              ),
                            ),
                            OutlinedButton.icon(
                              onPressed: () => _openEditSong(song),
                              icon: const Icon(Icons.edit_note_rounded, size: 17),
                              label: const Text('Paste / Edit Lyrics'),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                )
              : ListView.builder(
                  controller: _lyricsScroll,
                  padding: const EdgeInsets.fromLTRB(18, 16, 18, 90),
                  itemCount: song.cues.length,
                  itemBuilder: (context, i) {
                    final cue = song.cues[i];
                    final isActive = i == idxInfo.activeIdx;
                    final isPast =
                        isViewingPlaying && idxInfo.activeIdx >= 0 && i < idxInfo.activeIdx;
                    final text =
                        song.resolveTrackText(cue, widget.player.primaryTrack);
                    return InkWell(
                      key: _lyricsFocus.keyFor(song.id, i),
                      borderRadius: BorderRadius.circular(12),
                      onLongPress: () => _showLyricLineActions(song, cue, text, isViewingPlaying),
                      onTap: () {
                        final targetSec =
                            ((cue.startMs + song.syncOffsetMs) / 1000.0)
                                .clamp(0.0, 36000.0);
                        if (isViewingPlaying) {
                          widget.player.seekTo(targetSec);
                          if (!widget.player.isPlaying) {
                            widget.player.togglePlay();
                          }
                        } else {
                          widget.player.playSong(song.id, startSec: targetSec);
                        }
                      },
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                            vertical: 10, horizontal: 8),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            SizedBox(
                              width: 42,
                              child: Text(
                                formatDuration(cue.startMs / 1000.0),
                                style: TextStyle(
                                  fontSize: 10.5,
                                  fontFamily: 'monospace',
                                  color: isActive
                                      ? pal.accent
                                      : Colors.white38,
                                ),
                              ),
                            ),
                            Expanded(
                              child: _buildLyricLine(
                                song: song,
                                cue: cue,
                                nextCueStartMs: i + 1 < song.cues.length
                                    ? song.cues[i + 1].startMs
                                    : null,
                                text: text,
                                isActive: isActive,
                                isPast: isPast,
                                nowMs: nowMs,
                                pal: pal,
                              ),
                            ),
                          ],
                        ),
                      ),
                    );
                  },
                ),
        ),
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
              child: Text(
                '“$text”',
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 13.5,
                  fontWeight: FontWeight.w700,
                  color: Color(0xFFFFB3DB),
                ),
              ),
            ),
            const Divider(height: 1, color: Color(0x1FFFFFFF)),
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
                  SnackBar(content: Text('Loop A set to ${formatDuration(targetSec)}')),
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
                  SnackBar(content: Text('Loop B set to ${formatDuration(endSec)}')),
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
    required int nowMs,
    required SongPalette pal,
  }) {
    final schedule = _scheduleFor(song, cue, text, nextCueStartMs);
    final secKey = widget.player.secondaryTrack;
    final showSecondary =
        secKey != 'none' && secKey != widget.player.primaryTrack;
    final secText = showSecondary ? song.resolveTrackText(cue, secKey) : '';
    final primaryWidget = KaraokeLine(
      schedule: schedule,
      nowMs: nowMs,
      isActive: isActive && widget.player.isViewingPlaying,
      isPast: isPast,
      fontSize: 20,
      litColor: pal.lit,
      glowColor: pal.accent,
    );
    if (!showSecondary || secText.trim().isEmpty || secText.trim() == text.trim()) {
      return primaryWidget;
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        primaryWidget,
        const SizedBox(height: 3),
        Text(
          secText,
          style: TextStyle(
            fontSize: 13.5,
            height: 1.25,
            fontWeight: isActive ? FontWeight.w600 : FontWeight.w400,
            color: isActive
                ? pal.lit.withValues(alpha: 0.88)
                : isPast
                    ? Colors.white38
                    : const Color(0x88FFE0F0),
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
  Widget _buildSinglePlayerDock(SongPalette pal, SongRecord deck) {
    final p = widget.player;
    final dur = p.durationSec > 0
        ? p.durationSec
        : (deck.durationSec > 0 ? deck.durationSec : 1.0);
    final pos = p.currentSec.clamp(0.0, dur);

    return Container(
      decoration: BoxDecoration(
        color: const Color(0xE0100718),
        border: Border(top: BorderSide(color: Colors.white.withValues(alpha: 0.1))),
      ),
      padding: const EdgeInsets.fromLTRB(12, 4, 8, 6),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          SliderTheme(
            data: SliderTheme.of(context).copyWith(
              trackHeight: 3,
              thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 5.5),
              overlayShape: const RoundSliderOverlayShape(overlayRadius: 12),
              activeTrackColor: pal.accent,
              thumbColor: Colors.white,
              inactiveTrackColor: Colors.white12,
            ),
            child: Slider(
              value: pos,
              min: 0,
              max: dur,
              onChanged: p.seekTo,
            ),
          ),
          Row(
            children: [
              Expanded(
                child: InkWell(
                  borderRadius: BorderRadius.circular(10),
                  onTap: () {
                    p.focusPlayingSong();
                    setState(() => _tab = 1);
                  },
                  child: Row(
                    children: [
                      SongCover(song: deck, repo: widget.repo, size: 42, radius: 9),
                      const SizedBox(width: 10),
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
                                      fontSize: 13,
                                      fontWeight: FontWeight.w800,
                                    ),
                                  ),
                                ),
                                if (p.isViewingOther && p.isPlaying)
                                  Container(
                                    margin: const EdgeInsets.only(left: 6),
                                    padding: const EdgeInsets.symmetric(
                                        horizontal: 5, vertical: 1),
                                    decoration: BoxDecoration(
                                      color: pal.accent.withValues(alpha: 0.25),
                                      borderRadius: BorderRadius.circular(99),
                                    ),
                                    child: Text(
                                      'LIVE',
                                      style: TextStyle(
                                        fontSize: 9,
                                        fontWeight: FontWeight.w900,
                                        color: pal.lit,
                                      ),
                                    ),
                                  ),
                              ],
                            ),
                            Row(
                              children: [
                                Text(
                                  '${formatDuration(pos)} / ${formatDuration(dur)}',
                                  style: const TextStyle(
                                    fontSize: 11,
                                    fontFamily: 'monospace',
                                    color: Color(0xAAFFE0F0),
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
                icon: const Icon(Icons.skip_previous_rounded),
                onPressed: p.playPrevious,
                visualDensity: VisualDensity.compact,
              ),
              Container(
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  gradient: LinearGradient(colors: [pal.orb1, pal.orb2]),
                ),
                child: IconButton(
                  icon: p.loadingAudio
                      ? const SizedBox(
                          width: 18,
                          height: 18,
                          child: CircularProgressIndicator(
                              strokeWidth: 2, color: Colors.white),
                        )
                      : Icon(
                          p.isPlaying
                              ? Icons.pause_rounded
                              : Icons.play_arrow_rounded,
                          color: Colors.white,
                        ),
                  onPressed: p.togglePlay,
                ),
              ),
              IconButton(
                icon: const Icon(Icons.skip_next_rounded),
                onPressed: p.playNext,
                visualDensity: VisualDensity.compact,
              ),
              IconButton(
                icon: const Icon(Icons.queue_music_rounded, size: 20),
                tooltip: 'Up Next Queue',
                onPressed: _showQueueSheet,
                visualDensity: VisualDensity.compact,
              ),
              IconButton(
                icon: const Icon(Icons.tune_rounded, size: 20),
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
