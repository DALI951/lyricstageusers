import 'dart:io';
import 'package:flutter/material.dart';
import 'package:path_provider/path_provider.dart';
import 'package:permission_handler/permission_handler.dart';
import '../models/song.dart';
import '../services/library_repo.dart';
import '../services/media_importer.dart';
import '../services/phone_media_bridge.dart';
import '../services/sync_manager.dart';

/// Opt-in Phone Music Scanner:
/// - Never automatically imports random MP3s or voice memos.
/// - Lets user check exact tracks to import into LyricStage (with optional one-shot AI sync).
/// - Lets user mark unwanted tracks as "Do not scan again" (persistent ignore list + restore sheet).
class ScanPhoneScreen extends StatefulWidget {
  final LibraryRepository repo;
  final SyncManager sync;
  final void Function(int count)? onImportedBatch;

  const ScanPhoneScreen({
    super.key,
    required this.repo,
    required this.sync,
    this.onImportedBatch,
  });

  @override
  State<ScanPhoneScreen> createState() => _ScanPhoneScreenState();
}

class _ScanPhoneScreenState extends State<ScanPhoneScreen> {
  bool _scanning = false;
  bool _importing = false;
  bool _permissionDenied = false;
  bool _autoSyncAi = false;
  String _query = '';
  String _folderFilter = 'ALL';
  String _progressMsg = '';
  String? _error;

  List<ScannedAudioItem> _allFound = [];
  Map<String, Map<String, dynamic>> _ignored = {};
  Set<String> _importedKeys = {};
  final Set<String> _selectedKeys = {};

  @override
  void initState() {
    super.initState();
    _runScan();
  }

  Future<void> _runScan() async {
    setState(() {
      _scanning = true;
      _error = null;
      _permissionDenied = false;
    });
    try {
      final granted = await PhoneMediaBridge.requestAudioScanPermission();
      if (!granted) {
        setState(() {
          _permissionDenied = true;
          _scanning = false;
        });
        return;
      }
      final results = await Future.wait([
        PhoneMediaBridge.scanDeviceAudio(),
        PhoneMediaBridge.loadIgnoredMap(),
        PhoneMediaBridge.loadImportedKeys(),
      ]);
      final found = results[0] as List<ScannedAudioItem>;
      final ignored = results[1] as Map<String, Map<String, dynamic>>;
      final imported = results[2] as Set<String>;

      // Also skip files in Music/LyricStage whose title already matches a song in library
      final existingTitles = widget.repo.songs
          .map((s) => s.title.trim().toLowerCase())
          .toSet();
      final filteredImported = Set<String>.from(imported);
      for (final f in found) {
        if (f.folder.toLowerCase().contains('lyricstage') &&
            existingTitles.contains(f.title.trim().toLowerCase())) {
          filteredImported.add(f.stableKey);
        }
      }

      if (mounted) {
        setState(() {
          _allFound = found;
          _ignored = ignored;
          _importedKeys = filteredImported;
          _selectedKeys.removeWhere(
            (k) => ignored.containsKey(k) || filteredImported.contains(k),
          );
          _scanning = false;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = e.toString();
          _scanning = false;
        });
      }
    }
  }

  List<ScannedAudioItem> get _visibleItems {
    final q = _query.trim().toLowerCase();
    return _allFound.where((it) {
      if (_ignored.containsKey(it.stableKey)) return false;
      if (_importedKeys.contains(it.stableKey)) return false;
      if (_folderFilter != 'ALL' && it.folder != _folderFilter) return false;
      if (q.isEmpty) return true;
      return it.title.toLowerCase().contains(q) ||
          it.displayName.toLowerCase().contains(q) ||
          it.artist.toLowerCase().contains(q) ||
          it.folder.toLowerCase().contains(q);
    }).toList();
  }

  List<String> get _folders {
    final set = <String>{};
    for (final it in _allFound) {
      if (_ignored.containsKey(it.stableKey) ||
          _importedKeys.contains(it.stableKey)) {
        continue;
      }
      if (it.folder.isNotEmpty) set.add(it.folder);
    }
    final list = set.toList()..sort();
    return list;
  }

  String _fmtSize(int bytes) {
    final mb = bytes / (1024 * 1024);
    return mb >= 1 ? '${mb.toStringAsFixed(1)} MB' : '${(bytes / 1024).round()} KB';
  }

  Future<void> _ignoreItems(Iterable<ScannedAudioItem> items) async {
    final list = items.toList();
    if (list.isEmpty) return;
    await PhoneMediaBridge.addIgnoredItems(list);
    final updated = await PhoneMediaBridge.loadIgnoredMap();
    if (mounted) {
      setState(() {
        _ignored = updated;
        for (final it in list) {
          _selectedKeys.remove(it.stableKey);
        }
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            list.length == 1
                ? 'Ignored “${list.first.displayName}” — won’t show in future scans.'
                : 'Ignored ${list.length} files — won’t show in future scans.',
          ),
        ),
      );
    }
  }

  Future<void> _importSelected() async {
    final toImport =
        _allFound.where((it) => _selectedKeys.contains(it.stableKey)).toList();
    if (toImport.isEmpty) return;

    setState(() {
      _importing = true;
      _progressMsg = 'Importing 0 / ${toImport.length}…';
    });

    final tmpDir = await getTemporaryDirectory();
    var okCount = 0;
    final addedKeys = <String>[];

    for (var i = 0; i < toImport.length; i++) {
      final it = toImport[i];
      if (mounted) {
        setState(() => _progressMsg =
            'Adding ${i + 1} / ${toImport.length}: ${it.title}…');
      }
      final tmpFile = File('${tmpDir.path}/ls_scan_${it.mediaId}_${it.displayName.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_')}');
      try {
        await PhoneMediaBridge.copyContentUriToFile(it.contentUri, tmpFile.path);
        await MediaImporter.importLocalAudioFile(
          file: tmpFile,
          displayName: it.displayName,
          repo: widget.repo,
          title: it.title,
          artist: it.artist,
          durationSecHint: it.durationMs / 1000.0,
          apiKey: widget.sync.geminiApiKey,
          model: widget.sync.geminiModel,
          autoSync: _autoSyncAi && widget.sync.hasApiKey,
          onProgress: (m) {
            if (mounted) {
              setState(() =>
                  _progressMsg = '${i + 1}/${toImport.length} · $m');
            }
          },
        );
        addedKeys.add(it.stableKey);
        okCount++;
      } catch (_) {
        // skip unreadable item and continue batch
      } finally {
        if (await tmpFile.exists()) {
          try {
            await tmpFile.delete();
          } catch (_) {}
        }
      }
    }

    await PhoneMediaBridge.markImportedKeys(addedKeys);
    widget.onImportedBatch?.call(okCount);

    if (mounted) {
      setState(() {
        _importedKeys.addAll(addedKeys);
        _selectedKeys.removeAll(addedKeys);
        _importing = false;
        _progressMsg = '';
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Added $okCount track${okCount == 1 ? '' : 's'} to LyricStage!')),
      );
      if (okCount > 0) Navigator.of(context).pop();
    }
  }

  void _openIgnoredSheet() {
    showModalBottomSheet(
      context: context,
      backgroundColor: const Color(0xFF1A0D20),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setSheet) {
          final entries = _ignored.entries.toList();
          return SafeArea(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Row(
                    children: [
                      const Expanded(
                        child: Text(
                          'Ignored Files (Never Scanned)',
                          style: TextStyle(
                              fontSize: 16, fontWeight: FontWeight.w800),
                        ),
                      ),
                      if (entries.isNotEmpty)
                        TextButton(
                          onPressed: () async {
                            await PhoneMediaBridge.clearAllIgnored();
                            setState(() => _ignored = {});
                            setSheet(() {});
                          },
                          child: const Text('Restore All'),
                        ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  if (entries.isEmpty)
                    const Padding(
                      padding: EdgeInsets.all(24),
                      child: Text(
                        'No ignored files yet.',
                        style: TextStyle(color: Colors.white54),
                      ),
                    )
                  else
                    Flexible(
                      child: ListView.builder(
                        shrinkWrap: true,
                        itemCount: entries.length,
                        itemBuilder: (_, i) {
                          final e = entries[i];
                          final name =
                              (e.value['displayName'] ?? e.key).toString();
                          final folder = (e.value['folder'] ?? '').toString();
                          return ListTile(
                            dense: true,
                            title: Text(name,
                                maxLines: 1, overflow: TextOverflow.ellipsis),
                            subtitle: Text(folder,
                                style: const TextStyle(fontSize: 11)),
                            trailing: TextButton(
                              onPressed: () async {
                                await PhoneMediaBridge.removeIgnoredKey(e.key);
                                final next =
                                    await PhoneMediaBridge.loadIgnoredMap();
                                setState(() => _ignored = next);
                                setSheet(() {});
                              },
                              child: const Text('Restore'),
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

  @override
  Widget build(BuildContext context) {
    final visible = _visibleItems;
    final selectedCount = _selectedKeys.length;
    final allVisibleSelected = visible.isNotEmpty &&
        visible.every((it) => _selectedKeys.contains(it.stableKey));

    return Scaffold(
      backgroundColor: const Color(0xFF120814),
      appBar: AppBar(
        backgroundColor: const Color(0xFF190C1E),
        title: const Text('Scan Phone Audio',
            style: TextStyle(fontWeight: FontWeight.w800)),
        actions: [
          TextButton.icon(
            onPressed: _openIgnoredSheet,
            icon: const Icon(Icons.visibility_off_outlined, size: 17),
            label: Text('Ignored (${_ignored.length})'),
          ),
          IconButton(
            tooltip: 'Rescan device',
            onPressed: _scanning || _importing ? null : _runScan,
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 6),
            child: Column(
              children: [
                TextField(
                  onChanged: (v) => setState(() => _query = v),
                  decoration: InputDecoration(
                    hintText: 'Filter by title, artist, filename or folder…',
                    prefixIcon: const Icon(Icons.search, size: 19),
                    isDense: true,
                  ),
                ),
                const SizedBox(height: 8),
                SizedBox(
                  height: 34,
                  child: ListView(
                    scrollDirection: Axis.horizontal,
                    children: [
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ChoiceChip(
                          label: const Text('All Folders',
                              style: TextStyle(fontSize: 11.5)),
                          selected: _folderFilter == 'ALL',
                          onSelected: (_) =>
                              setState(() => _folderFilter = 'ALL'),
                          visualDensity: VisualDensity.compact,
                        ),
                      ),
                      for (final f in _folders)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ChoiceChip(
                            label: Text(f, style: const TextStyle(fontSize: 11.5)),
                            selected: _folderFilter == f,
                            onSelected: (_) =>
                                setState(() => _folderFilter = f),
                            visualDensity: VisualDensity.compact,
                          ),
                        ),
                    ],
                  ),
                ),
                const SizedBox(height: 6),
                Row(
                  children: [
                    Text(
                      '${visible.length} new audio files',
                      style: const TextStyle(
                          fontSize: 12, color: Color(0xAAFFE0F0)),
                    ),
                    const Spacer(),
                    if (visible.isNotEmpty)
                      TextButton(
                        onPressed: _importing
                            ? null
                            : () {
                                setState(() {
                                  if (allVisibleSelected) {
                                    for (final it in visible) {
                                      _selectedKeys.remove(it.stableKey);
                                    }
                                  } else {
                                    for (final it in visible) {
                                      _selectedKeys.add(it.stableKey);
                                    }
                                  }
                                });
                              },
                        child: Text(
                            allVisibleSelected ? 'Deselect All' : 'Select All'),
                      ),
                  ],
                ),
                if (widget.sync.hasApiKey)
                  SwitchListTile(
                    dense: true,
                    contentPadding: EdgeInsets.zero,
                    value: _autoSyncAi,
                    onChanged: _importing
                        ? null
                        : (v) => setState(() => _autoSyncAi = v),
                    title: const Text(
                      'Auto-transcribe & sync imported tracks with Gemini AI',
                      style: TextStyle(fontSize: 12.5),
                    ),
                  ),
              ],
            ),
          ),
          const Divider(height: 1, color: Colors.white12),
          Expanded(
            child: _scanning
                ? const Center(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        CircularProgressIndicator(),
                        SizedBox(height: 12),
                        Text('Scanning phone audio folders…'),
                      ],
                    ),
                  )
                : _permissionDenied
                    ? Center(
                        child: Padding(
                          padding: const EdgeInsets.all(24),
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              const Icon(Icons.folder_off,
                                  size: 48, color: Colors.white54),
                              const SizedBox(height: 12),
                              const Text(
                                'Audio permission is needed only when you run a manual scan. LyricStage never adds files without your selection.',
                                textAlign: TextAlign.center,
                              ),
                              const SizedBox(height: 14),
                              FilledButton(
                                onPressed: () => openAppSettings(),
                                child: const Text('Open App Permissions'),
                              ),
                              TextButton(
                                onPressed: _runScan,
                                child: const Text('Try Again'),
                              ),
                            ],
                          ),
                        ),
                      )
                    : _error != null
                        ? Center(child: Text('Scan error: $_error'))
                        : visible.isEmpty
                            ? const Center(
                                child: Text(
                                  'No new un-ignored audio files found.',
                                  style: TextStyle(color: Color(0x99FFE0F0)),
                                ),
                              )
                            : ListView.builder(
                                padding: const EdgeInsets.only(bottom: 100),
                                itemCount: visible.length,
                                itemBuilder: (context, i) {
                                  final it = visible[i];
                                  final checked =
                                      _selectedKeys.contains(it.stableKey);
                                  return CheckboxListTile(
                                    value: checked,
                                    onChanged: _importing
                                        ? null
                                        : (v) {
                                            setState(() {
                                              if (v == true) {
                                                _selectedKeys.add(it.stableKey);
                                              } else {
                                                _selectedKeys
                                                    .remove(it.stableKey);
                                              }
                                            });
                                          },
                                    title: Text(
                                      it.title,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(
                                          fontWeight: FontWeight.w700,
                                          fontSize: 14),
                                    ),
                                    subtitle: Text(
                                      '${it.folder} · ${formatDuration(it.durationMs / 1000.0)} · ${_fmtSize(it.sizeBytes)}'
                                      '${it.artist.isNotEmpty ? ' · ${it.artist}' : ''}',
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(
                                          fontSize: 11.5,
                                          color: Color(0x99FFE0F0)),
                                    ),
                                    secondary: IconButton(
                                      tooltip: 'Do not scan this file again',
                                      icon: const Icon(
                                        Icons.visibility_off_outlined,
                                        size: 19,
                                        color: Colors.white54,
                                      ),
                                      onPressed: _importing
                                          ? null
                                          : () => _ignoreItems([it]),
                                    ),
                                  );
                                },
                              ),
          ),
          if (selectedCount > 0 || _importing)
            Container(
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 16),
              decoration: const BoxDecoration(
                color: Color(0xFF1C0E24),
                border: Border(top: BorderSide(color: Colors.white12)),
              ),
              child: SafeArea(
                top: false,
                child: _importing
                    ? Row(
                        children: [
                          const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          ),
                          const SizedBox(width: 12),
                          Expanded(
                            child: Text(
                              _progressMsg,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                        ],
                      )
                    : Row(
                        children: [
                          OutlinedButton.icon(
                            onPressed: () => _ignoreItems(_allFound.where(
                                (it) => _selectedKeys.contains(it.stableKey))),
                            icon: const Icon(Icons.visibility_off, size: 16),
                            label: Text('Ignore ($selectedCount)'),
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            child: FilledButton.icon(
                              onPressed: _importSelected,
                              icon: const Icon(Icons.add_circle_outline, size: 18),
                              label: Text('Add to App ($selectedCount)'),
                            ),
                          ),
                        ],
                      ),
              ),
            ),
        ],
      ),
    );
  }
}
