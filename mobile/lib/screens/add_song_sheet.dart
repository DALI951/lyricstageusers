import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../models/song.dart';
import '../services/library_repo.dart';
import '../services/lyric_parser.dart';
import '../services/media_importer.dart';
import '../services/phone_media_bridge.dart';
import '../services/sync_manager.dart';

/// Add-a-song sheet — phone parity with the PC `AddSongModal`:
/// Suno link, YouTube link, pasted lyric block (with optional audio) and a
/// plain MP3 file. Pasting any Suno/YouTube link into ANY field jumps straight
/// to the matching tab, exactly like the PC app.
class AddSongSheet extends StatefulWidget {
  final LibraryRepository repo;
  final SyncManager sync;
  final void Function(SongRecord song) onImported;

  /// When true the form is rendered as a normal page (the "Add" tab) instead of
  /// a bottom sheet: no sheet padding, and it never pops the navigator.
  final bool embedded;

  /// Optional live notifier for Android Share-Sheet (`ACTION_SEND`) text/links.
  final ValueNotifier<String?>? incomingShare;

  const AddSongSheet({
    super.key,
    required this.repo,
    required this.sync,
    required this.onImported,
    this.embedded = false,
    this.incomingShare,
  });

  @override
  State<AddSongSheet> createState() => _AddSongSheetState();
}

class _AddSongSheetState extends State<AddSongSheet> {
  static const int _tabSuno = 0;
  static const int _tabYouTube = 1;
  static const int _tabLyrics = 2;
  static const int _tabFile = 3;

  int _tab = _tabSuno;
  final _sunoUrlCtrl = TextEditingController();
  final _sunoLyricsCtrl = TextEditingController();
  final _ytUrlCtrl = TextEditingController();

  // Pasted-lyrics tab
  final _lyricsCtrl = TextEditingController();
  final _pasteTitleCtrl = TextEditingController();
  final _pasteArtistCtrl = TextEditingController();
  final _pasteStyleCtrl = TextEditingController();
  File? _pasteAudio;

  // Local MP3 tab
  final _localTitleCtrl = TextEditingController();
  final _localArtistCtrl = TextEditingController();
  final _localLyricsCtrl = TextEditingController();
  File? _pickedFile;
  String _pickedName = '';

  bool _autoSync = true;
  bool _ytImportCaptions = true;
  bool _ytDownloadMusic = true;
  late bool _autoTranslate;
  late String _autoTranslateLang;
  bool _busy = false;
  String _progress = '';
  String? _error;

  @override
  void initState() {
    super.initState();
    _autoTranslate = widget.sync.autoTranslateOnImport;
    _autoTranslateLang = widget.sync.autoTranslateLang;
    widget.incomingShare?.addListener(_consumeIncomingShare);
    _consumeIncomingShare(fromInitState: true);
  }

  @override
  void didUpdateWidget(covariant AddSongSheet oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.incomingShare != widget.incomingShare) {
      oldWidget.incomingShare?.removeListener(_consumeIncomingShare);
      widget.incomingShare?.addListener(_consumeIncomingShare);
      _consumeIncomingShare();
    }
  }

  void _applyIncomingShare(String raw) {
    final link = detectSongLink(raw);
    _error = null;
    if (link != null && link.kind == 'suno') {
      _tab = _tabSuno;
      _sunoUrlCtrl.text = link.url;
    } else if (link != null && link.kind == 'youtube') {
      _tab = _tabYouTube;
      _ytUrlCtrl.text = link.url;
    } else {
      _tab = _tabLyrics;
      _lyricsCtrl.text = raw;
    }
  }

  void _consumeIncomingShare({bool fromInitState = false}) {
    final notifier = widget.incomingShare;
    if (notifier == null) return;
    final raw = notifier.value?.trim() ?? '';
    if (raw.isEmpty) return;
    notifier.value = null;
    if (fromInitState) {
      _applyIncomingShare(raw);
      return;
    }
    if (!mounted) return;
    setState(() => _applyIncomingShare(raw));
  }

  @override
  void dispose() {
    widget.incomingShare?.removeListener(_consumeIncomingShare);
    _sunoUrlCtrl.dispose();
    _sunoLyricsCtrl.dispose();
    _ytUrlCtrl.dispose();
    _lyricsCtrl.dispose();
    _pasteTitleCtrl.dispose();
    _pasteArtistCtrl.dispose();
    _pasteStyleCtrl.dispose();
    _localTitleCtrl.dispose();
    _localArtistCtrl.dispose();
    _localLyricsCtrl.dispose();
    super.dispose();
  }

  /// PC `handleSmartChange` parity: a Suno/YouTube link pasted into any field
  /// auto-switches the sheet to that tab instead of failing the import.
  bool _smartRoute(String value, int sourceTab) {
    final link = detectSongLink(value);
    if (link == null) return false;
    if (link.kind == 'suno' && sourceTab != _tabSuno) {
      setState(() {
        _tab = _tabSuno;
        _sunoUrlCtrl.text = link.url;
        _error = null;
      });
      return true;
    }
    if (link.kind == 'youtube' && sourceTab != _tabYouTube) {
      setState(() {
        _tab = _tabYouTube;
        _ytUrlCtrl.text = link.url;
        _error = null;
      });
      return true;
    }
    return false;
  }

  Future<void> _pasteClipboardInto(TextEditingController ctrl, int sourceTab) async {
    final data = await Clipboard.getData('text/plain');
    final txt = (data?.text ?? '').trim();
    if (txt.isEmpty || !mounted) return;
    if (!_smartRoute(txt, sourceTab)) {
      setState(() {
        ctrl.text = txt;
        _error = null;
      });
    }
  }

  Future<void> _pickAudio({required bool forPaste}) async {
    final picked = await PhoneMediaBridge.pickSingleAudioFile();
    if (picked == null || !mounted) return;
    setState(() {
      if (forPaste) {
        _pasteAudio = picked.file;
      } else {
        _pickedFile = picked.file;
        _pickedName = picked.name;
        if (_localTitleCtrl.text.trim().isEmpty) {
          _localTitleCtrl.text = picked.name.replaceAll(RegExp(r'\.[^.]+$'), '');
        }
      }
    });
  }

  Future<void> _submit() async {
    setState(() {
      _busy = true;
      _error = null;
      _progress = 'Starting…';
    });
    try {
      SongRecord song;
      if (_tab == _tabSuno) {
        song = await MediaImporter.importSunoUrl(
          url: _sunoUrlCtrl.text,
          repo: widget.repo,
          apiKey: widget.sync.geminiApiKey,
          model: widget.sync.geminiModel,
          overrideLyrics: _sunoLyricsCtrl.text,
          autoSync: _autoSync,
          fetchFromCloud: widget.sync.tryDownloadAudioFromCloudOrDrive,
          fetchFromPc: widget.sync.tryDownloadAudioFromPcLan,
          onProgress: (m) => mounted ? setState(() => _progress = m) : null,
        );
      } else if (_tab == _tabYouTube) {
        song = await MediaImporter.importYouTubeUrl(
          url: _ytUrlCtrl.text,
          repo: widget.repo,
          skipCaptions: !_ytImportCaptions,
          downloadAudioToMusic: _ytDownloadMusic,
          apiKey: widget.sync.geminiApiKey,
          model: widget.sync.geminiModel,
          autoSyncIfNoCaptions: _autoSync,
          fetchFromCloud: widget.sync.tryDownloadAudioFromCloudOrDrive,
          fetchFromPc: widget.sync.tryDownloadAudioFromPcLan,
          onProgress: (m) => mounted ? setState(() => _progress = m) : null,
        );
      } else if (_tab == _tabLyrics) {
        song = await MediaImporter.importPastedLyrics(
          rawLyrics: _lyricsCtrl.text,
          repo: widget.repo,
          title: _pasteTitleCtrl.text,
          artist: _pasteArtistCtrl.text,
          styleTags: _pasteStyleCtrl.text,
          audioFile: _pasteAudio,
          audioDisplayName: _pasteAudio?.path.split(RegExp(r'[\\/]')).last ?? '',
          apiKey: widget.sync.geminiApiKey,
          model: widget.sync.geminiModel,
          autoSync: _autoSync,
          onProgress: (m) => mounted ? setState(() => _progress = m) : null,
        );
      } else {
        if (_pickedFile == null) {
          throw Exception('Pick an MP3/M4A/WAV audio file first.');
        }
        song = await MediaImporter.importLocalAudioFile(
          file: _pickedFile!,
          displayName: _pickedName,
          repo: widget.repo,
          title: _localTitleCtrl.text,
          artist: _localArtistCtrl.text,
          rawLyrics: _localLyricsCtrl.text,
          apiKey: widget.sync.geminiApiKey,
          model: widget.sync.geminiModel,
          autoSync: _autoSync,
          onProgress: (m) => mounted ? setState(() => _progress = m) : null,
        );
      }
      if (_autoTranslate && widget.sync.hasApiKey && song.cues.isNotEmpty) {
        song = await MediaImporter.maybeAutoTranslateSong(
          song: song,
          repo: widget.repo,
          enabled: true,
          targetLang: _autoTranslateLang,
          apiKey: widget.sync.geminiApiKey,
          model: widget.sync.geminiModel,
          onProgress: (m) => mounted ? setState(() => _progress = m) : null,
        );
      }
      widget.onImported(song);
      if (widget.embedded) {
        _reset();
      } else if (mounted) {
        Navigator.of(context).pop();
      }
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = e.toString().replaceFirst('Exception: ', ''));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// Clears the form after a successful import so the tab is ready for the next
  /// song instead of showing the previous one's text.
  void _reset() {
    if (!mounted) return;
    setState(() {
      _sunoUrlCtrl.clear();
      _sunoLyricsCtrl.clear();
      _ytUrlCtrl.clear();
      _lyricsCtrl.clear();
      _pasteTitleCtrl.clear();
      _pasteArtistCtrl.clear();
      _pasteStyleCtrl.clear();
      _localTitleCtrl.clear();
      _localArtistCtrl.clear();
      _localLyricsCtrl.clear();
      _pasteAudio = null;
      _pickedFile = null;
      _pickedName = '';
      _progress = '';
      _tab = _tabSuno;
    });
  }

  Widget _tabChip(int value, String label, IconData icon) {
    final selected = _tab == value;
    return ChoiceChip(
      selected: selected,
      showCheckmark: false,
      avatar: Icon(
        icon,
        size: 16,
        color: selected ? const Color(0xFF2A0A1C) : const Color(0xFFE9B8D4),
      ),
      label: Text(label),
      labelStyle: TextStyle(
        fontSize: 12.5,
        fontWeight: selected ? FontWeight.w800 : FontWeight.w600,
        color: selected ? const Color(0xFF2A0A1C) : const Color(0xFFE9B8D4),
      ),
      onSelected: (_) => setState(() {
        _tab = value;
        _error = null;
      }),
    );
  }

  String get _actionLabel => switch (_tab) {
        _tabSuno => 'Import Suno Song',
        _tabYouTube => 'Import YouTube Video',
        _tabLyrics => 'Save Pasted Song',
        _ => 'Import & Save MP3',
      };

  @override
  Widget build(BuildContext context) {
    final bottom = MediaQuery.of(context).viewInsets.bottom;
    final form = Padding(
      padding: widget.embedded
          // The tab lives in a Scaffold body that already shrinks above the
          // keyboard; adding viewInsets again left a keyboard-sized gap.
          ? const EdgeInsets.fromLTRB(16, 8, 16, 28)
          : EdgeInsets.fromLTRB(20, 16, 20, bottom + 20),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const Text(
              'Add Song on Phone',
              style: TextStyle(fontSize: 19, fontWeight: FontWeight.w800),
            ),
            const SizedBox(height: 4),
            const Text(
              'Paste a Suno/YouTube link, a full lyrics block, or pick a local file — same as the PC app.',
              style: TextStyle(fontSize: 12, color: Color(0xAAFFE0F0)),
            ),
            const SizedBox(height: 14),
            // All import modes must be visible at once — a horizontal
            // SegmentedButton used to scroll the "Lyrics" tab off-screen.
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                _tabChip(_tabSuno, 'Suno link', Icons.auto_awesome),
                _tabChip(_tabYouTube, 'YouTube link', Icons.smart_display),
                _tabChip(_tabLyrics, 'Paste lyrics', Icons.content_paste),
                _tabChip(_tabFile, 'MP3 file', Icons.audio_file),
              ],
            ),
            const SizedBox(height: 14),
            if (_tab == _tabSuno) ...[
              TextField(
                controller: _sunoUrlCtrl,
                decoration: InputDecoration(
                  labelText: 'Suno Song Link',
                  hintText: 'https://suno.com/song/...',
                  suffixIcon: IconButton(
                    tooltip: 'Paste from clipboard',
                    icon: const Icon(Icons.content_paste_rounded, size: 19),
                    onPressed: () => _pasteClipboardInto(_sunoUrlCtrl, _tabSuno),
                  ),
                ),
                keyboardType: TextInputType.url,
                onChanged: (v) => _smartRoute(v, _tabSuno),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _sunoLyricsCtrl,
                maxLines: 3,
                decoration: const InputDecoration(
                  labelText: 'Optional Lyrics Override',
                  hintText: 'Leave blank to auto-extract from Suno',
                ),
                onChanged: (v) => _smartRoute(v, _tabSuno),
              ),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                value: _autoSync,
                onChanged: (v) => setState(() => _autoSync = v),
                title: const Text('Auto-download MP3 & AI-sync vocals'),
                subtitle: Text(
                  widget.sync.hasApiKey
                      ? 'Uses the Gemini key synced from your PC (runs once)'
                      : 'Add a Gemini key in Sync to let the phone AI-sync vocals',
                  style: const TextStyle(fontSize: 11.5),
                ),
              ),
            ] else if (_tab == _tabYouTube) ...[
              TextField(
                controller: _ytUrlCtrl,
                decoration: InputDecoration(
                  labelText: 'YouTube Video URL',
                  hintText: 'https://www.youtube.com/watch?v=...',
                  suffixIcon: IconButton(
                    tooltip: 'Paste from clipboard',
                    icon: const Icon(Icons.content_paste_rounded, size: 19),
                    onPressed: () => _pasteClipboardInto(_ytUrlCtrl, _tabYouTube),
                  ),
                ),
                keyboardType: TextInputType.url,
                onChanged: (v) => _smartRoute(v, _tabYouTube),
              ),
              const SizedBox(height: 8),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                value: _ytDownloadMusic,
                onChanged: (v) => setState(() => _ytDownloadMusic = v),
                title: const Text('Save audio-only + cover photo'),
                subtitle: const Text(
                  'Saves audio into Music/LyricStage/ for offline & background playback.',
                  style: TextStyle(fontSize: 11.5),
                ),
              ),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                value: _ytImportCaptions,
                onChanged: (v) => setState(() => _ytImportCaptions = v),
                title: const Text('Import native YouTube subtitles first'),
                subtitle: const Text(
                  'Uses YouTube captions first (AI scans audio only if none exist).',
                  style: TextStyle(fontSize: 11.5),
                ),
              ),
            ] else if (_tab == _tabLyrics) ...[
              TextField(
                controller: _lyricsCtrl,
                maxLines: 8,
                minLines: 4,
                keyboardType: TextInputType.multiline,
                decoration: const InputDecoration(
                  labelText: 'Song header & lyrics block',
                  hintText:
                      '"Song Title" — dreamy synthpop, 92 bpm\n[Verse]\nFirst line\nSecond line',
                  alignLabelWithHint: true,
                ),
                onChanged: (v) => _smartRoute(v, _tabLyrics),
              ),
              const SizedBox(height: 10),
              OutlinedButton.icon(
                onPressed: _busy ? null : () => _pickAudio(forPaste: true),
                icon: const Icon(Icons.audio_file),
                label: Text(_pasteAudio == null
                    ? 'Attach audio (optional)'
                    : _pasteAudio!.path.split(RegExp(r'[\\/]')).last),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _pasteTitleCtrl,
                decoration: const InputDecoration(
                  labelText: 'Title override (optional)',
                  hintText: 'Auto-detected from the first line',
                ),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _pasteArtistCtrl,
                decoration: const InputDecoration(labelText: 'Artist (optional)'),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _pasteStyleCtrl,
                decoration: const InputDecoration(
                  labelText: 'Extra style / mood tags (optional)',
                  hintText: 'e.g. calm, rain, acoustic',
                ),
              ),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                value: _autoSync,
                onChanged: (v) => setState(() => _autoSync = v),
                title: const Text('AI-sync word timings once audio is attached'),
                subtitle: Text(
                  widget.sync.hasApiKey
                      ? 'Uses the Gemini key synced from your PC'
                      : 'Without a Gemini key the lyrics stay BPM-timed',
                  style: const TextStyle(fontSize: 11.5),
                ),
              ),
            ] else ...[
              OutlinedButton.icon(
                onPressed: _busy ? null : () => _pickAudio(forPaste: false),
                icon: const Icon(Icons.audio_file),
                label: Text(_pickedName.isEmpty
                    ? 'Choose MP3 / M4A / WAV / FLAC'
                    : _pickedName),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _localTitleCtrl,
                decoration: const InputDecoration(labelText: 'Song Title'),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _localArtistCtrl,
                decoration: const InputDecoration(labelText: 'Artist'),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _localLyricsCtrl,
                maxLines: 3,
                decoration: const InputDecoration(
                  labelText: 'Lyrics block (optional — AI transcribes if blank)',
                ),
                onChanged: (v) => _smartRoute(v, _tabFile),
              ),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                value: _autoSync,
                onChanged: (v) => setState(() => _autoSync = v),
                title: const Text('Treat & sync vocals with Gemini AI once'),
              ),
            ],
            const Divider(height: 16, color: Color(0x1FFFFFFF)),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              value: _autoTranslate,
              onChanged: (v) => setState(() => _autoTranslate = v),
              title: const Text('Auto-translate on import (optional)'),
              subtitle: Text(
                widget.sync.hasApiKey
                    ? 'When enabled, translates this song immediately after import'
                    : 'Optional — add a Gemini key in Sync to enable auto-translation',
                style: const TextStyle(fontSize: 11.5),
              ),
            ),
            if (_autoTranslate) ...[
              DropdownButtonFormField<String>(
                initialValue: _autoTranslateLang,
                decoration: const InputDecoration(
                  labelText: 'Translate added song into',
                  isDense: true,
                ),
                items: [
                  const DropdownMenuItem(value: 'en', child: Text('English')),
                  const DropdownMenuItem(
                    value: 'phonetic',
                    child: Text('Sounds Like (Phonetic)'),
                  ),
                  for (final l in SyncManager.supportedLanguages)
                    if (l.code != 'en')
                      DropdownMenuItem(
                        value: l.code,
                        child: Text('${l.name} (${l.nativeName})'),
                      ),
                ],
                onChanged: (v) {
                  if (v != null) setState(() => _autoTranslateLang = v);
                },
              ),
              const SizedBox(height: 8),
            ],
            if (_error != null) ...[
              const SizedBox(height: 10),
              Text(_error!, style: const TextStyle(color: Color(0xFFFCA5A5))),
            ],
            const SizedBox(height: 12),
            FilledButton.icon(
              onPressed: _busy ? null : _submit,
              icon: _busy
                  ? const SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.add_circle_outline),
              label: Text(_busy ? _progress : _actionLabel),
              style: FilledButton.styleFrom(
                padding: const EdgeInsets.symmetric(vertical: 14),
              ),
            ),
          ],
        ),
      ),
    );
    return widget.embedded ? SafeArea(top: false, child: form) : form;
  }
}
