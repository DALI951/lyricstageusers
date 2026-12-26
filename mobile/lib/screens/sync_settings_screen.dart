import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:url_launcher/url_launcher.dart';
import '../services/lyrics_engine.dart';
import '../services/phone_media_bridge.dart';
import '../services/sync_manager.dart';
import '../services/updater_service.dart';
import 'lyrics_rescan_sheet.dart';

class SyncSettingsScreen extends StatefulWidget {
  final SyncManager sync;
  const SyncSettingsScreen({super.key, required this.sync});

  @override
  State<SyncSettingsScreen> createState() => _SyncSettingsScreenState();
}

class _SyncSettingsScreenState extends State<SyncSettingsScreen> {
  late final TextEditingController _lanUrlCtrl;
  final _codeCtrl = TextEditingController();
  final _setupCodeCtrl = TextEditingController();
  final _setupPinCtrl = TextEditingController();
  late final TextEditingController _repoCtrl;
  final _ghTokenCtrl = TextEditingController();
  late final TextEditingController _acctEmailCtrl;
  final _acctPassCtrl = TextEditingController();
  bool _acctRegisterMode = false;
  bool _acctBusy = false;
  late final TextEditingController _driveUrlCtrl;
  final _driveTokenCtrl = TextEditingController();
  final _passCtrl = TextEditingController();
  final _geminiCtrl = TextEditingController();

  List<String> _extraLanUrls = const [];
  List<DiscoveredPc> _discoveredPcs = const [];
  bool _scanningLan = false;
  bool _exportingMusic = false;
  String? _banner;
  bool _bannerOk = true;
  AppUpdateInfo? _upd;
  UpdateDownloadState _updState = const UpdateDownloadState();
  bool _checkingUpd = false;
  String _ytDlpVersion = '';
  bool _updatingYtDlp = false;

  void _onUpdateState(Map<String, dynamic> raw) {
    if (!mounted) return;
    setState(() => _updState = UpdateDownloadState.fromMap(raw));
  }

  @override
  void initState() {
    super.initState();
    PhoneMediaBridge.addUpdateDownloadListener(_onUpdateState);
    PhoneMediaBridge.ytDlpVersion().then((v) {
      if (mounted && v.isNotEmpty) setState(() => _ytDlpVersion = v);
    });
    UpdaterService.getCurrentDownloadState().then((st) {
      if (mounted) setState(() => _updState = st);
    });
    _lanUrlCtrl = TextEditingController(
      text: widget.sync.pcLanUrl.isNotEmpty ? widget.sync.pcLanUrl : '',
    );
    _repoCtrl = TextEditingController(
      text: widget.sync.cloudRepo,
    );
    _acctEmailCtrl = TextEditingController(
      text: widget.sync.accountEmail,
    );
    _driveUrlCtrl = TextEditingController(
      text: widget.sync.driveBackupUrl,
    );
  }

  @override
  void dispose() {
    PhoneMediaBridge.removeUpdateDownloadListener(_onUpdateState);
    _lanUrlCtrl.dispose();
    _codeCtrl.dispose();
    _setupCodeCtrl.dispose();
    _setupPinCtrl.dispose();
    _repoCtrl.dispose();
    _ghTokenCtrl.dispose();
    _acctEmailCtrl.dispose();
    _acctPassCtrl.dispose();
    _driveUrlCtrl.dispose();
    _driveTokenCtrl.dispose();
    _passCtrl.dispose();
    _geminiCtrl.dispose();
    super.dispose();
  }

  void _msg(String text, {bool ok = true}) {
    if (!mounted) return;
    setState(() {
      _banner = text;
      _bannerOk = ok;
    });
  }

  /// Asks Android to exempt LyricStage from battery optimisation (the manifest
  /// declares REQUEST_IGNORE_BATTERY_OPTIMIZATIONS for exactly this). Without
  /// it Samsung/Xiaomi freeze the app after a few minutes of screen-off play.
  Future<void> _requestIgnoreBatteryOptimizations() async {
    final messenger = ScaffoldMessenger.of(context);
    try {
      final status = await Permission.ignoreBatteryOptimizations.request();
      messenger.showSnackBar(SnackBar(
        content: Text(status.isGranted
            ? 'Battery optimisation is off for LyricStage — background playback allowed.'
            : 'Not allowed. You can still change it in Settings → Apps → LyricStage → Battery.'),
      ));
    } catch (e) {
      messenger.showSnackBar(SnackBar(content: Text('Could not open the battery setting: $e')));
    }
  }

  Widget _card({required Widget child}) => Container(
        margin: const EdgeInsets.only(bottom: 14),
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: Colors.white.withValues(alpha: 0.05),
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: Colors.white.withValues(alpha: 0.12)),
        ),
        child: child,
      );

  @override
  Widget build(BuildContext context) {
    final s = widget.sync;
    return ListenableBuilder(
      listenable: s,
      builder: (context, _) {
        final missingMp3Count = s.repo.songs
            .where((x) => !s.repo.hasLocalAudio(x))
            .length;
        return ListView(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 120),
          children: [
            _card(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      const Icon(Icons.sync, color: Color(0xFFFF8CC6)),
                      const SizedBox(width: 8),
                      const Expanded(
                        child: Text(
                          'Sync Overview',
                          style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800),
                        ),
                      ),
                      FilledButton.tonalIcon(
                        onPressed: s.busy
                            ? null
                            : () async {
                                try {
                                  final r = await s.syncAll();
                                  _msg(r);
                                } catch (e) {
                                  _msg(e.toString().replaceFirst('Exception: ', ''),
                                      ok: false);
                                }
                              },
                        icon: s.busy
                            ? const SizedBox(
                                width: 14,
                                height: 14,
                                child: CircularProgressIndicator(strokeWidth: 2),
                              )
                            : const Icon(Icons.refresh, size: 16),
                        label: const Text('Sync All'),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  Text(
                    s.statusMessage,
                    style: const TextStyle(fontSize: 12.5, color: Color(0xCCFFE0F0)),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    '${s.repo.songs.length} tracks on phone · ${s.repo.playlists.length} playlists'
                    '${missingMp3Count > 0 ? ' · $missingMp3Count waiting for audio cache/Wi-Fi' : ' · all audio ready'}',
                    style: const TextStyle(fontSize: 11.5, color: Color(0x88FFE0F0)),
                  ),
                ],
              ),
            ),

            if (_banner != null)
              Container(
                margin: const EdgeInsets.only(bottom: 14),
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: _bannerOk
                      ? const Color(0x2810B981)
                      : const Color(0x28EF4444),
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(
                    color: _bannerOk
                        ? const Color(0x8834D399)
                        : const Color(0x88F87171),
                  ),
                ),
                child: Text(
                  _banner!,
                  style: TextStyle(
                    fontSize: 12.5,
                    color: _bannerOk
                        ? const Color(0xFFA7F3D0)
                        : const Color(0xFFFECACA),
                  ),
                ),
              ),

            // 0) Zero-Knowledge Account Login (Encrypted Google Drive / GitHub / API Key links)
            _card(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      const Icon(Icons.shield_outlined,
                          size: 18, color: Color(0xFF6EE7B7)),
                      const SizedBox(width: 8),
                      const Expanded(
                        child: Text(
                          'LyricStage Account (Encrypted Links)',
                          style: TextStyle(fontWeight: FontWeight.w800),
                        ),
                      ),
                      if (s.hasAccountSession)
                        const Chip(
                          label: Text('Signed In', style: TextStyle(fontSize: 10.5)),
                          visualDensity: VisualDensity.compact,
                        ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  Text(
                    s.hasAccountSession
                        ? 'Signed in as ${s.accountEmail}. Your Google Drive, GitHub, and Gemini API key links are encrypted end-to-end with your password.'
                        : 'Sign in or create an account to save your Google Drive, GitHub & Gemini links encrypted under your email so any new device restores your library directly.',
                    style: const TextStyle(fontSize: 12, color: Color(0xAAFFE0F0)),
                  ),
                  const SizedBox(height: 10),
                  if (s.hasAccountSession)
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: [
                        FilledButton.icon(
                          onPressed: _acctBusy
                              ? null
                              : () async {
                                  setState(() => _acctBusy = true);
                                  try {
                                    final r = await s.pushAccountVault();
                                    _msg(r);
                                  } catch (e) {
                                    _msg(e.toString().replaceFirst('Exception: ', ''),
                                        ok: false);
                                  } finally {
                                    if (mounted) setState(() => _acctBusy = false);
                                  }
                                },
                          icon: const Icon(Icons.cloud_upload_outlined, size: 16),
                          label: const Text('Save Encrypted Links'),
                        ),
                        OutlinedButton.icon(
                          onPressed: _acctBusy
                              ? null
                              : () async {
                                  setState(() => _acctBusy = true);
                                  try {
                                    final r = await s.syncAccountVault();
                                    _msg(r);
                                  } catch (e) {
                                    _msg(e.toString().replaceFirst('Exception: ', ''),
                                        ok: false);
                                  } finally {
                                    if (mounted) setState(() => _acctBusy = false);
                                  }
                                },
                          icon: const Icon(Icons.sync, size: 15),
                          label: const Text('Restore & Sync'),
                        ),
                        OutlinedButton(
                          onPressed: _acctBusy
                              ? null
                              : () async {
                                  setState(() => _acctBusy = true);
                                  try {
                                    await s.logoutAccount();
                                    _acctEmailCtrl.clear();
                                    _acctPassCtrl.clear();
                                    _msg('Signed out locally.');
                                  } finally {
                                    if (mounted) setState(() => _acctBusy = false);
                                  }
                                },
                          child: const Text('Sign Out'),
                        ),
                      ],
                    )
                  else ...[
                    if (!s.accountDirectoryConfigured)
                      const Padding(
                        padding: EdgeInsets.only(bottom: 8),
                        child: Text(
                          'Account directory is not enabled in this build yet — use Google Drive, GitHub, or PC Wi-Fi sync below.',
                          style: TextStyle(fontSize: 11.5, color: Color(0xFFFCD34D)),
                        ),
                      ),
                    Wrap(
                      spacing: 8,
                      children: [
                        ChoiceChip(
                          selected: !_acctRegisterMode,
                          label: const Text('Sign In'),
                          onSelected: (_) => setState(() => _acctRegisterMode = false),
                        ),
                        ChoiceChip(
                          selected: _acctRegisterMode,
                          label: const Text('Create Account'),
                          onSelected: (_) => setState(() => _acctRegisterMode = true),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    TextField(
                      controller: _acctEmailCtrl,
                      keyboardType: TextInputType.emailAddress,
                      decoration: const InputDecoration(
                        labelText: 'Email',
                        hintText: 'you@example.com',
                      ),
                    ),
                    const SizedBox(height: 8),
                    TextField(
                      controller: _acctPassCtrl,
                      obscureText: true,
                      decoration: InputDecoration(
                        labelText: _acctRegisterMode
                            ? 'Password (min 6 chars — encrypts your links)'
                            : 'Password',
                      ),
                    ),
                    const SizedBox(height: 10),
                    FilledButton.icon(
                      onPressed: (_acctBusy || !s.accountDirectoryConfigured)
                          ? null
                          : () async {
                              setState(() => _acctBusy = true);
                              try {
                                final msg = _acctRegisterMode
                                    ? await s.registerAccount(
                                        email: _acctEmailCtrl.text,
                                        password: _acctPassCtrl.text,
                                      )
                                    : await s.loginAccount(
                                        email: _acctEmailCtrl.text,
                                        password: _acctPassCtrl.text,
                                      );
                                _acctPassCtrl.clear();
                                _msg(msg);
                              } catch (e) {
                                _msg(e.toString().replaceFirst('Exception: ', ''),
                                    ok: false);
                              } finally {
                                if (mounted) setState(() => _acctBusy = false);
                              }
                            },
                      icon: const Icon(Icons.lock_open_rounded, size: 16),
                      label: Text(_acctRegisterMode
                          ? 'Create Account & Encrypt Links'
                          : 'Sign In & Restore Library'),
                    ),
                  ],
                ],
              ),
            ),

            // 0b) User-Owned Google Drive Sync (Songs + Lyrics + MP3s)
            _card(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      const Icon(Icons.add_to_drive_rounded,
                          size: 18, color: Color(0xFFFCD34D)),
                      const SizedBox(width: 8),
                      const Expanded(
                        child: Text(
                          'Your Google Drive Sync (Songs & MP3s)',
                          style: TextStyle(fontWeight: FontWeight.w800),
                        ),
                      ),
                      if (s.isDriveBackupConfigured)
                        const Chip(
                          label: Text('Connected', style: TextStyle(fontSize: 10.5)),
                          visualDensity: VisualDensity.compact,
                        ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  const Text(
                    'Syncs your songs, lyrics, cover photos, and full MP3 files via your own Google Apps Script Web App. Every downloaded MP3 is also saved to Music/LyricStage/.',
                    style: TextStyle(fontSize: 12, color: Color(0xAAFFE0F0)),
                  ),
                  const SizedBox(height: 8),
                  Align(
                    alignment: Alignment.centerLeft,
                    child: OutlinedButton.icon(
                      onPressed: _exportingMusic
                          ? null
                          : () async {
                              setState(() => _exportingMusic = true);
                              try {
                                final n = await s.exportAllCachedToMusicFolder();
                                _msg('Saved $n track(s) into public Music/LyricStage/!');
                              } finally {
                                if (mounted) setState(() => _exportingMusic = false);
                              }
                            },
                      icon: const Icon(Icons.library_music_outlined, size: 15),
                      label: Text(_exportingMusic
                          ? 'Saving…'
                          : 'Export All Cached to Music/'),
                    ),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    controller: _driveUrlCtrl,
                    keyboardType: TextInputType.url,
                    decoration: const InputDecoration(
                      labelText: 'Apps Script Web App URL',
                      hintText: 'https://script.google.com/macros/s/.../exec',
                    ),
                  ),
                  const SizedBox(height: 8),
                  TextField(
                    controller: _driveTokenCtrl,
                    obscureText: true,
                    decoration: InputDecoration(
                      labelText: s.hasDriveBackupToken
                          ? 'Script Secret (${s.driveBackupTokenMasked})'
                          : 'Apps Script Secret Token',
                    ),
                  ),
                  const SizedBox(height: 10),
                  Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: [
                      FilledButton.tonalIcon(
                        onPressed: s.busy
                            ? null
                            : () async {
                                try {
                                  final r = await s.setupDriveBackup(
                                    url: _driveUrlCtrl.text,
                                    token: _driveTokenCtrl.text,
                                    enabled: true,
                                  );
                                  _driveTokenCtrl.clear();
                                  _msg(r);
                                } catch (e) {
                                  _msg(e.toString().replaceFirst('Exception: ', ''),
                                      ok: false);
                                }
                              },
                        icon: const Icon(Icons.backup_rounded, size: 16),
                        label: const Text('Save & Sync Drive'),
                      ),
                      if (s.isDriveBackupConfigured)
                        OutlinedButton(
                          onPressed: s.busy
                              ? null
                              : () async {
                                  await s.setupDriveBackup(
                                      url: s.driveBackupUrl,
                                      token: '',
                                      enabled: false);
                                  _msg('Google Drive backup paused.');
                                },
                          child: const Text('Pause'),
                        ),
                    ],
                  ),
                ],
              ),
            ),

            // 1) PC Wi-Fi Direct Pairing & Bidirectional MP3 Sync
            _card(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      const Icon(Icons.wifi, size: 18, color: Color(0xFFFF8CC6)),
                      const SizedBox(width: 8),
                      const Expanded(
                        child: Text(
                          'PC Wi-Fi Sync (MP3s + API Key)',
                          style: TextStyle(fontWeight: FontWeight.w800),
                        ),
                      ),
                      if (s.isPcPaired)
                        const Chip(
                          label: Text('Paired', style: TextStyle(fontSize: 10.5)),
                          visualDensity: VisualDensity.compact,
                        ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  const Text(
                    'Transfers custom MP3s both ways (PC ↔ Phone) and syncs your Gemini API key & private cloud settings automatically.',
                    style: TextStyle(fontSize: 12, color: Color(0xAAFFE0F0)),
                  ),
                  const SizedBox(height: 10),
                  if (s.isPcPaired) ...[
                    Text(
                      'Connected PC: ${s.pcLanUrl}',
                      style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
                    ),
                    const SizedBox(height: 10),
                    Row(
                      children: [
                        Expanded(
                          child: FilledButton.icon(
                            onPressed: s.busy
                                ? null
                                : () async {
                                    try {
                                      _msg(await s.syncWithPcLan());
                                    } catch (e) {
                                      _msg(
                                        e.toString().replaceFirst('Exception: ', ''),
                                        ok: false,
                                      );
                                    }
                                  },
                            icon: const Icon(Icons.swap_horiz, size: 17),
                            label: const Text('Sync PC ↔ Phone'),
                          ),
                        ),
                        const SizedBox(width: 8),
                        OutlinedButton(
                          onPressed: s.busy ? null : s.unpairPc,
                          child: const Text('Unpair'),
                        ),
                      ],
                    ),
                  ] else ...[
                    Row(
                      children: [
                        Expanded(
                          child: FilledButton.tonalIcon(
                            onPressed: (s.busy || _scanningLan)
                                ? null
                                : () async {
                                    setState(() => _scanningLan = true);
                                    try {
                                      final pcs = await SyncManager.discoverPcOnLan();
                                      if (!mounted) return;
                                      setState(() => _discoveredPcs = pcs);
                                      if (pcs.isNotEmpty) {
                                        _lanUrlCtrl.text = pcs.first.primaryUrl;
                                        _extraLanUrls = pcs.first.lanUrls;
                                        _msg('Found ${pcs.first.deviceName} at ${pcs.first.primaryUrl}');
                                      } else {
                                        _msg(
                                          'No PC found on Wi-Fi UDP :4786. Run "Allow Windows Firewall (LAN Sync).bat" on PC or paste an encrypted Setup Code below.',
                                          ok: false,
                                        );
                                      }
                                    } finally {
                                      if (mounted) setState(() => _scanningLan = false);
                                    }
                                  },
                            icon: _scanningLan
                                ? const SizedBox(
                                    width: 14,
                                    height: 14,
                                    child: CircularProgressIndicator(strokeWidth: 2),
                                  )
                                : const Icon(Icons.radar, size: 16),
                            label: Text(_scanningLan ? 'Scanning Wi-Fi…' : 'Find PC on Wi-Fi'),
                          ),
                        ),
                      ],
                    ),
                    if (_discoveredPcs.isNotEmpty) ...[
                      const SizedBox(height: 6),
                      Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        children: [
                          for (final pc in _discoveredPcs)
                            ActionChip(
                              label: Text(
                                '${pc.deviceName} (${pc.primaryUrl.replaceFirst('http://', '')})',
                                style: const TextStyle(fontSize: 11),
                              ),
                              visualDensity: VisualDensity.compact,
                              onPressed: () {
                                _lanUrlCtrl.text = pc.primaryUrl;
                                _extraLanUrls = pc.lanUrls;
                              },
                            ),
                        ],
                      ),
                    ],
                    const SizedBox(height: 8),
                    TextField(
                      controller: _lanUrlCtrl,
                      decoration: const InputDecoration(
                        labelText: 'PC Wi-Fi URL',
                        hintText: '192.168.1.50:4785',
                      ),
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            controller: _codeCtrl,
                            maxLength: 6,
                            keyboardType: TextInputType.number,
                            decoration: const InputDecoration(
                              labelText: '6-digit code',
                              counterText: '',
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                        IconButton.outlined(
                          tooltip: 'Paste pair link',
                          onPressed: () async {
                            final d = await Clipboard.getData('text/plain');
                            final raw = (d?.text ?? '').trim();
                            if (raw.startsWith(SyncManager.setupCodePrefix)) {
                              _setupCodeCtrl.text = raw;
                              _msg('Encrypted setup code pasted below — enter PIN and unlock!');
                              return;
                            }
                            final p = SyncManager.parsePairLink(raw);
                            if (p != null) {
                              if (p.url.isNotEmpty) _lanUrlCtrl.text = p.url;
                              _extraLanUrls = p.urls;
                              _codeCtrl.text = p.code;
                              _msg('Pasted pair link (${p.urls.length} candidate IP(s)).');
                            }
                          },
                          icon: const Icon(Icons.content_paste),
                        ),
                      ],
                    ),
                    const SizedBox(height: 10),
                    FilledButton(
                      onPressed: s.busy
                          ? null
                          : () async {
                              try {
                                _msg(await s.pairWithPc(
                                  rawUrl: _lanUrlCtrl.text,
                                  extraUrls: _extraLanUrls,
                                  code: _codeCtrl.text,
                                ));
                                _codeCtrl.clear();
                              } catch (e) {
                                _msg(
                                  e.toString().replaceFirst('Exception: ', ''),
                                  ok: false,
                                );
                              }
                            },
                      child: const Text('Pair with PC & Sync Audio'),
                    ),
                  ],
                  const Divider(height: 22, color: Color(0x1FFFFFFF)),
                  const Text(
                    'Wi-Fi blocked? Paste a PIN-encrypted Setup Code (ls-setup-v1:...) from PC Settings:',
                    style: TextStyle(fontSize: 11.5, color: Color(0xAAFFE0F0)),
                  ),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          controller: _setupCodeCtrl,
                          decoration: const InputDecoration(
                            labelText: 'Setup code (ls-setup-v1:...)',
                            isDense: true,
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                      SizedBox(
                        width: 92,
                        child: TextField(
                          controller: _setupPinCtrl,
                          obscureText: true,
                          decoration: const InputDecoration(
                            labelText: 'PIN',
                            isDense: true,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  OutlinedButton.icon(
                    onPressed: s.busy
                        ? null
                        : () async {
                            try {
                              final r = await s.applyEncryptedSetupCode(
                                setupCode: _setupCodeCtrl.text,
                                pin: _setupPinCtrl.text,
                              );
                              _setupCodeCtrl.clear();
                              _setupPinCtrl.clear();
                              _msg(r);
                            } catch (e) {
                              _msg(
                                e.toString().replaceFirst('Exception: ', ''),
                                ok: false,
                              );
                            }
                          },
                    icon: const Icon(Icons.lock_open_rounded, size: 16),
                    label: const Text('Unlock Setup Code & Connect Cloud'),
                  ),
                ],
              ),
            ),

            // 2) Always-On Private GitHub Cloud Sync (No PC needed, zero MP3s!)
            _card(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      const Icon(Icons.cloud_done_outlined,
                          size: 18, color: Color(0xFFA78BFA)),
                      const SizedBox(width: 8),
                      const Expanded(
                        child: Text(
                          'Private GitHub Cloud (No PC Needed)',
                          style: TextStyle(fontWeight: FontWeight.w800),
                        ),
                      ),
                      if (s.isCloudConfigured)
                        const Chip(
                          label: Text('Instant Sync', style: TextStyle(fontSize: 10.5)),
                          visualDensity: VisualDensity.compact,
                        ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  const Text(
                    'Auto-syncs songs, saved translations, lyrics & playlists on every change inside a strictly PRIVATE repo. Raw MP3/M4A files never go to Git — YouTube audio downloads on-device and Suno/local MP3s transfer over Wi-Fi.',
                    style: TextStyle(fontSize: 12, color: Color(0xAAFFE0F0)),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    controller: _repoCtrl,
                    decoration: const InputDecoration(
                      labelText: 'Private Repo (owner/repo)',
                    ),
                  ),
                  const SizedBox(height: 8),
                  TextField(
                    controller: _ghTokenCtrl,
                    obscureText: true,
                    decoration: InputDecoration(
                      labelText: s.hasCloudToken
                          ? 'GitHub PAT (${s.cloudTokenMasked})'
                          : 'GitHub PAT (repo scope)',
                      hintText: s.hasCloudToken
                          ? 'Leave blank to keep saved token'
                          : 'ghp_...',
                    ),
                  ),
                  const SizedBox(height: 10),
                  Row(
                    children: [
                      Expanded(
                        child: FilledButton.tonal(
                          onPressed: s.busy
                              ? null
                              : () async {
                                  try {
                                    _msg(await s.setupCloudSync(
                                      repoFullName: _repoCtrl.text,
                                      token: _ghTokenCtrl.text,
                                    ));
                                    _ghTokenCtrl.clear();
                                  } catch (e) {
                                    _msg(
                                      e.toString().replaceFirst('Exception: ', ''),
                                      ok: false,
                                    );
                                  }
                                },
                          child: Text(s.isCloudConfigured
                              ? 'Save & Sync Cloud'
                              : 'Enable Private Cloud'),
                        ),
                      ),
                    ],
                  ),
                  if (s.isCloudConfigured) ...[
                    const Divider(height: 22),
                    TextField(
                      controller: _passCtrl,
                      obscureText: true,
                      decoration: const InputDecoration(
                        labelText: 'Encrypted Key Vault Passphrase',
                        hintText: 'AES-256-GCM vault.enc.json',
                      ),
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        Expanded(
                          child: OutlinedButton.icon(
                            onPressed: s.busy
                                ? null
                                : () async {
                                    try {
                                      await s.unlockCloudKeyVault(_passCtrl.text.trim());
                                      _passCtrl.clear();
                                      _msg('Unlocked Gemini API key from private vault!');
                                    } catch (e) {
                                      _msg(
                                        e.toString().replaceFirst('Exception: ', ''),
                                        ok: false,
                                      );
                                    }
                                  },
                            icon: const Icon(Icons.lock_open, size: 15),
                            label: const Text('Unlock Key'),
                          ),
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: OutlinedButton.icon(
                            onPressed: s.busy || !s.hasApiKey
                                ? null
                                : () async {
                                    try {
                                      await s.pushCloudKeyVault(_passCtrl.text.trim());
                                      _passCtrl.clear();
                                      _msg('Encrypted Gemini key pushed to vault.enc.json!');
                                    } catch (e) {
                                      _msg(
                                        e.toString().replaceFirst('Exception: ', ''),
                                        ok: false,
                                      );
                                    }
                                  },
                            icon: const Icon(Icons.lock, size: 15),
                            label: const Text('Backup Key'),
                          ),
                        ),
                      ],
                    ),
                  ],
                ],
              ),
            ),

            // 3) Gemini API Key (synced from PC, stored in Android Keystore)
            _card(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      const Icon(Icons.key, size: 18, color: Color(0xFF6EE7B7)),
                      const SizedBox(width: 8),
                      const Expanded(
                        child: Text(
                          'Gemini API Key (Android Keystore)',
                          style: TextStyle(fontWeight: FontWeight.w800),
                        ),
                      ),
                      if (s.hasApiKey)
                        Text(
                          s.apiKeyMasked,
                          style: const TextStyle(
                            fontSize: 11,
                            fontFamily: 'monospace',
                            color: Color(0xFF6EE7B7),
                          ),
                        ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  TextField(
                    controller: _geminiCtrl,
                    obscureText: true,
                    decoration: InputDecoration(
                      labelText: s.hasApiKey
                          ? 'Replace API Key (synced from PC)'
                          : 'Paste Gemini API Key (or pair with PC)',
                    ),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      FilledButton.tonal(
                        onPressed: () async {
                          if (_geminiCtrl.text.trim().isEmpty) return;
                          await s.saveApiKey(_geminiCtrl.text.trim());
                          _geminiCtrl.clear();
                          _msg('Saved Gemini API key in encrypted Keystore.');
                        },
                        child: const Text('Save Key'),
                      ),
                      const SizedBox(width: 8),
                      if (s.hasApiKey)
                        TextButton(
                          onPressed: () async {
                            await s.saveApiKey('');
                            _msg('Cleared saved key.');
                          },
                          child: const Text('Clear'),
                        ),
                    ],
                  ),
                ],
              ),
            ),

            // Background playback (battery optimisation / Samsung sleeping apps)
            _card(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const Text(
                    'Background playback & lock screen',
                    style: TextStyle(fontWeight: FontWeight.w800),
                  ),
                  const SizedBox(height: 6),
                  const Text(
                    'Playback keeps running even with the screen off or when you swipe LyricStage away from Recents, with Previous · Play-Pause · Next controls on your lock screen. '
                    'On Samsung/Xiaomi phones, tap below (or put LyricStage in “Never sleeping apps”) so the OS never freezes background playback.',
                    style: TextStyle(fontSize: 11.5, color: Color(0xBBFFE0F0)),
                  ),
                  const SizedBox(height: 8),
                  OutlinedButton.icon(
                    icon: const Icon(Icons.battery_saver_outlined, size: 18),
                    label: const Text('Allow playback with screen off'),
                    onPressed: _requestIgnoreBatteryOptimizations,
                  ),
                ],
              ),
            ),
            // 4) Self-Updater (Automatic Resumable Background APK Download + SHA-256 Verify + Native Installer)
            _card(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      const Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              'LyricStage Android v${UpdaterService.currentVersion}',
                              style: TextStyle(fontWeight: FontWeight.w800),
                            ),
                            Text(
                              'Auto-downloads in background · resumes if Wi-Fi changes',
                              style: TextStyle(fontSize: 11.5, color: Color(0x99FFE0F0)),
                            ),
                          ],
                        ),
                      ),
                      OutlinedButton(
                        onPressed: (_checkingUpd || _updState.isActive)
                            ? null
                            : () async {
                                setState(() => _checkingUpd = true);
                                try {
                                  final res = await UpdaterService.checkAndAutoDownload();
                                  if (mounted) {
                                    setState(() {
                                      _upd = res.info;
                                      _updState = res.state;
                                    });
                                  }
                                  if (res.state.isReady) {
                                    _msg('Update ${res.state.tag} is already downloaded & ready — tap Install Update!');
                                  } else if (res.info?.hasUpdate == true) {
                                    _msg('Found ${res.info!.latestTag} — downloading automatically in the background (resumes across Wi-Fi switches)!');
                                  } else if (res.info != null) {
                                    _msg('You are on the latest release (${res.info!.latestTag}).');
                                  } else {
                                    _msg('Could not reach GitHub Releases right now.', ok: false);
                                  }
                                } catch (e) {
                                  _msg('Update check failed: $e', ok: false);
                                } finally {
                                  if (mounted) setState(() => _checkingUpd = false);
                                }
                              },
                        child: Text(_checkingUpd ? 'Checking…' : 'Check'),
                      ),
                    ],
                  ),
                  if (_updState.isReady || _updState.isActive || _upd?.hasUpdate == true) ...[
                    const SizedBox(height: 10),
                    if (_updState.isActive) ...[
                      Text(
                        _updState.label.isNotEmpty
                            ? _updState.label
                            : 'Downloading ${_updState.tag} in background…',
                        style: const TextStyle(fontSize: 12, color: Color(0xDDFFE0F0)),
                      ),
                      const SizedBox(height: 6),
                      LinearProgressIndicator(
                        value: _updState.progress > 0 ? _updState.progress : null,
                        minHeight: 5,
                        borderRadius: BorderRadius.circular(4),
                      ),
                    ] else
                      Row(
                        children: [
                          Expanded(
                            child: FilledButton.icon(
                              onPressed: () async {
                                try {
                                  if (_updState.isReady) {
                                    final st = await PhoneMediaBridge.installApk(_updState.apkPath);
                                    _msg(st == 'needs_permission'
                                        ? 'Allow "Install unknown apps" for LyricStage in Settings, then tap Install Update again.'
                                        : 'Android installer launched for ${_updState.tag}${_updState.verifiedSha256 ? ' · SHA-256 ✓' : ''}!');
                                  } else if (_upd != null) {
                                    final nextSt = await UpdaterService.startBackgroundDownload(_upd!);
                                    if (mounted) setState(() => _updState = nextSt);
                                    _msg('Downloading ${_upd!.latestTag} in background — you can leave the app, we will notify you when ready!');
                                  }
                                } catch (e) {
                                  _msg(
                                    'Update error: ${e.toString().replaceFirst('Exception: ', '')}',
                                    ok: false,
                                  );
                                }
                              },
                              style: _updState.isReady
                                  ? FilledButton.styleFrom(
                                      backgroundColor: const Color(0xFF34D399),
                                      foregroundColor: Colors.black,
                                    )
                                  : null,
                              icon: Icon(
                                _updState.isReady
                                    ? Icons.install_mobile_rounded
                                    : Icons.system_update_rounded,
                                size: 17,
                              ),
                              label: Text(_updState.isReady
                                  ? 'Install Update ${_updState.tag}'
                                  : 'Download ${_upd?.latestTag ?? _updState.tag}'),
                            ),
                          ),
                          if (_upd != null) ...[
                            const SizedBox(width: 8),
                            OutlinedButton(
                              onPressed: () async {
                                final target = _upd!.apkUrl.isNotEmpty
                                    ? _upd!.apkUrl
                                    : _upd!.releaseUrl;
                                final u = Uri.tryParse(target);
                                final ok = u != null &&
                                    await launchUrl(
                                      u,
                                      mode: LaunchMode.externalApplication,
                                    );
                                if (!ok) {
                                  _msg('Could not open browser for $target', ok: false);
                                }
                              },
                              child: const Text('Browser'),
                            ),
                          ],
                        ],
                      ),
                  ],
                ],
              ),
            ),
            const SizedBox(height: 12),
            _card(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const Row(
                    children: [
                      Icon(Icons.translate_rounded, size: 18),
                      SizedBox(width: 8),
                      Text(
                        'Lyrics Language & Auto-Translate',
                        style: TextStyle(fontSize: 15, fontWeight: FontWeight.w800),
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  const Text(
                    'Choose what language songs open in by default, and optionally auto-translate every newly added song.',
                    style: TextStyle(fontSize: 12, color: Color(0xAAFFE0F0)),
                  ),
                  const SizedBox(height: 12),
                  DropdownButtonFormField<String>(
                    initialValue: widget.sync.defaultDisplayTrack,
                    decoration: const InputDecoration(
                      labelText: 'Default Song Display Language',
                      isDense: true,
                    ),
                    items: [
                      const DropdownMenuItem(
                        value: 'original',
                        child: Text('Original Lyrics'),
                      ),
                      const DropdownMenuItem(
                        value: 'english',
                        child: Text('English'),
                      ),
                      const DropdownMenuItem(
                        value: 'phonetic',
                        child: Text('Sounds Like (Phonetic)'),
                      ),
                      for (final l in SyncManager.supportedLanguages)
                        if (l.code != 'en')
                          DropdownMenuItem(
                            value: 'lang:${l.code}',
                            child: Text('${l.name} (${l.nativeName})'),
                          ),
                    ],
                    onChanged: (v) async {
                      if (v == null) return;
                      await widget.sync.saveLanguagePrefs(defaultTrack: v);
                      _msg('Default display language: ${SyncManager.labelForTrackKey(v)}');
                    },
                  ),
                  const SizedBox(height: 8),
                  SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    value: widget.sync.autoTranslateOnImport,
                    onChanged: (v) async {
                      await widget.sync.saveLanguagePrefs(autoTranslate: v);
                      _msg(v
                          ? 'Auto-translate enabled for newly added songs.'
                          : 'Auto-translate disabled (songs stay in original language).');
                    },
                    title: const Text(
                      'Auto-translate every added song (optional)',
                      style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                    ),
                    subtitle: const Text(
                      'Off by default. Uses your Gemini key once when adding a new song.',
                      style: TextStyle(fontSize: 11.5),
                    ),
                  ),
                  if (widget.sync.autoTranslateOnImport) ...[
                    const SizedBox(height: 4),
                    DropdownButtonFormField<String>(
                      initialValue: widget.sync.autoTranslateLang,
                      decoration: const InputDecoration(
                        labelText: 'Auto-Translate Target Language',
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
                      onChanged: (v) async {
                        if (v == null) return;
                        await widget.sync.saveLanguagePrefs(targetLang: v);
                        _msg('Auto-translate target: ${SyncManager.resolveAutoTranslateSpec(v).label}');
                      },
                    ),
                  ],
                ],
              ),
            ),
            const SizedBox(height: 12),
            _card(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      const Icon(Icons.auto_fix_high_rounded,
                          size: 18, color: Color(0xFFFF8CC6)),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          'Lyric Engine Policy (v${LyricsEngine.currentVersion})',
                          style: const TextStyle(
                              fontSize: 15, fontWeight: FontWeight.w800),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  Builder(
                    builder: (context) {
                      final bd = LyricsEngine.computeBreakdown(s.repo.songs);
                      return Text(
                        '${bd.currentCount}/${bd.total} songs on v${bd.currentVersion} · '
                        '${bd.outdatedCount} legacy/outdated · ${bd.aiAsrCount} AI/ASR · '
                        '${bd.manualCount} manual',
                        style: const TextStyle(
                            fontSize: 12, color: Color(0xAAFFE0F0)),
                      );
                    },
                  ),
                  const SizedBox(height: 10),
                  DropdownButtonFormField<String>(
                    initialValue: s.lyricsEnginePolicy,
                    decoration: const InputDecoration(
                      labelText: 'How new lyric engine versions apply',
                      border: OutlineInputBorder(),
                      isDense: true,
                    ),
                    items: const [
                      DropdownMenuItem(
                        value: LyricsEngine.policyNewOnly,
                        child: Text('New songs only (manual rescan for older songs)'),
                      ),
                      DropdownMenuItem(
                        value: LyricsEngine.policyAutoUpgrade,
                        child: Text('Auto-upgrade outdated songs when played'),
                      ),
                    ],
                    onChanged: (v) async {
                      if (v == null) return;
                      await s.saveLyricsEnginePrefs(policy: v);
                      _msg(
                        v == LyricsEngine.policyAutoUpgrade
                            ? 'Outdated songs will auto-upgrade to v${LyricsEngine.currentVersion} when played.'
                            : 'Only newly added songs use v${LyricsEngine.currentVersion}; existing songs stay untouched until rescan.',
                      );
                    },
                  ),
                  const SizedBox(height: 6),
                  SwitchListTile.adaptive(
                    contentPadding: EdgeInsets.zero,
                    value: s.protectManualLyrics,
                    onChanged: (v) async {
                      await s.saveLyricsEnginePrefs(protectManual: v);
                      _msg(v
                          ? 'Manually edited & Tap-Synced lyrics are protected.'
                          : 'Rescan can overwrite manually edited lyrics.');
                    },
                    title: const Text(
                      'Protect manually edited & Tap-Synced lyrics',
                      style:
                          TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
                    ),
                  ),
                  const SizedBox(height: 6),
                  FilledButton.tonalIcon(
                    onPressed: () {
                      showModalBottomSheet(
                        context: context,
                        isScrollControlled: true,
                        backgroundColor: const Color(0xFF1A0D20),
                        shape: const RoundedRectangleBorder(
                          borderRadius:
                              BorderRadius.vertical(top: Radius.circular(22)),
                        ),
                        builder: (_) => LyricsRescanSheet(
                          repo: s.repo,
                          sync: s,
                        ),
                      );
                    },
                    icon: const Icon(Icons.refresh_rounded, size: 17),
                    label: const Text('Open Library Rescan Studio (All / Outdated)'),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 12),
            _card(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const Row(
                    children: [
                      Icon(Icons.download_for_offline_rounded, size: 18),
                      SizedBox(width: 8),
                      Text(
                        'On-Device Downloader Engine (yt-dlp)',
                        style: TextStyle(fontSize: 15, fontWeight: FontWeight.w800),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              _ytDlpVersion.isNotEmpty
                                  ? 'yt-dlp $_ytDlpVersion'
                                  : 'On-device yt-dlp ready',
                              style: const TextStyle(
                                  fontSize: 13, fontWeight: FontWeight.w700),
                            ),
                            const SizedBox(height: 2),
                            const Text(
                              'Powers standalone YouTube & Suno downloads. Update if YouTube changes extractors.',
                              style: TextStyle(fontSize: 11.5, color: Color(0x99FFE0F0)),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(width: 8),
                      OutlinedButton(
                        onPressed: _updatingYtDlp
                            ? null
                            : () async {
                                setState(() => _updatingYtDlp = true);
                                try {
                                  final res = await PhoneMediaBridge.ytDlpUpdate(nightly: true);
                                  if (mounted && res.version.isNotEmpty) {
                                    setState(() => _ytDlpVersion = res.version);
                                  }
                                  _msg(
                                    res.status == 'ALREADY_UP_TO_DATE'
                                        ? 'yt-dlp is already up to date (${res.version}).'
                                        : 'Updated yt-dlp (${res.version})!',
                                  );
                                } catch (e) {
                                  _msg('yt-dlp update failed: $e', ok: false);
                                } finally {
                                  if (mounted) setState(() => _updatingYtDlp = false);
                                }
                              },
                        child: Text(_updatingYtDlp ? 'Updating…' : 'Update'),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ],
        );
      },
    );
  }
}
