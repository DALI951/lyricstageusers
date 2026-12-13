import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../services/sync_manager.dart';

/// First-use onboarding screen: pairs with PC over Wi-Fi (syncing Gemini API key,
/// cloud vault config, full library, and local MP3s immediately!), OR connects to
/// the private GitHub sync repo away from PC.
class OnboardingPairScreen extends StatefulWidget {
  final SyncManager sync;
  final VoidCallback onDone;

  const OnboardingPairScreen({
    super.key,
    required this.sync,
    required this.onDone,
  });

  @override
  State<OnboardingPairScreen> createState() => _OnboardingPairScreenState();
}

class _OnboardingPairScreenState extends State<OnboardingPairScreen> {
  int _tab = 0; // 0 = PC Wi-Fi, 1 = Setup Code, 2 = GitHub Cloud, 3 = Account Login
  final _urlCtrl = TextEditingController();
  final _codeCtrl = TextEditingController();
  final _setupCodeCtrl = TextEditingController();
  final _setupPinCtrl = TextEditingController();
  final _repoCtrl = TextEditingController();
  final _tokenCtrl = TextEditingController();
  final _passCtrl = TextEditingController();
  final _acctEmailCtrl = TextEditingController();
  final _acctPassCtrl = TextEditingController();
  bool _acctRegisterMode = false;

  List<String> _extraLanUrls = const [];
  List<DiscoveredPc> _discoveredPcs = const [];
  bool _scanningLan = false;
  bool _working = false;
  String? _error;
  String? _success;

  @override
  void dispose() {
    _urlCtrl.dispose();
    _codeCtrl.dispose();
    _setupCodeCtrl.dispose();
    _setupPinCtrl.dispose();
    _repoCtrl.dispose();
    _tokenCtrl.dispose();
    _passCtrl.dispose();
    _acctEmailCtrl.dispose();
    _acctPassCtrl.dispose();
    super.dispose();
  }

  Future<void> _findPcOnWifi() async {
    setState(() {
      _scanningLan = true;
      _error = null;
      _success = null;
    });
    try {
      final pcs = await SyncManager.discoverPcOnLan();
      if (!mounted) return;
      setState(() {
        _discoveredPcs = pcs;
        if (pcs.isNotEmpty) {
          _urlCtrl.text = pcs.first.primaryUrl;
          _extraLanUrls = pcs.first.lanUrls;
          _success =
              'Found ${pcs.first.deviceName} at ${pcs.first.primaryUrl}'
              '${pcs.first.pairingActive ? ' (pairing code ready!)' : ''}';
        } else {
          _error =
              'No PC responded on Wi-Fi UDP :4786. Make sure PC & phone share the same Wi-Fi/hotspot, '
              'run "Allow Windows Firewall (LAN Sync).bat" on PC, or switch to the "Setup Code" tab.';
        }
      });
    } finally {
      if (mounted) setState(() => _scanningLan = false);
    }
  }

  Future<void> _pastePairLink() async {
    final data = await Clipboard.getData('text/plain');
    final txt = (data?.text ?? '').trim();
    if (txt.isEmpty) {
      setState(() => _error = 'Clipboard is empty.');
      return;
    }
    if (txt.startsWith(SyncManager.setupCodePrefix)) {
      _setupCodeCtrl.text = txt;
      setState(() {
        _tab = 1;
        _error = null;
        _success = 'Encrypted setup code pasted — enter your PC PIN and tap Connect!';
      });
      return;
    }
    final parsed = SyncManager.parsePairLink(txt);
    if (parsed != null) {
      if (parsed.url.isNotEmpty) _urlCtrl.text = parsed.url;
      _extraLanUrls = parsed.urls;
      _codeCtrl.text = parsed.code;
      setState(() {
        _error = null;
        _success =
            'Pairing link pasted (${parsed.urls.length} PC IP${parsed.urls.length == 1 ? '' : 's'}) — tap Pair & Sync Now!';
      });
    } else if (RegExp(r'^\d{6}$').hasMatch(txt)) {
      _codeCtrl.text = txt;
      setState(() => _error = null);
    } else {
      _urlCtrl.text = txt;
      _extraLanUrls = const [];
      setState(() => _error = null);
    }
  }

  Future<void> _doPairPc() async {
    setState(() {
      _working = true;
      _error = null;
      _success = null;
    });
    try {
      final msg = await widget.sync.pairWithPc(
        rawUrl: _urlCtrl.text,
        extraUrls: _extraLanUrls,
        code: _codeCtrl.text,
      );
      setState(() => _success = msg);
      await Future.delayed(const Duration(milliseconds: 500));
      if (mounted) widget.onDone();
    } catch (e) {
      setState(() => _error = e.toString().replaceFirst('Exception: ', ''));
    } finally {
      if (mounted) setState(() => _working = false);
    }
  }

  Future<void> _doApplySetupCode() async {
    setState(() {
      _working = true;
      _error = null;
      _success = null;
    });
    try {
      final msg = await widget.sync.applyEncryptedSetupCode(
        setupCode: _setupCodeCtrl.text,
        pin: _setupPinCtrl.text,
      );
      setState(() => _success = msg);
      await Future.delayed(const Duration(milliseconds: 500));
      if (mounted) widget.onDone();
    } catch (e) {
      setState(() => _error = e.toString().replaceFirst('Exception: ', ''));
    } finally {
      if (mounted) setState(() => _working = false);
    }
  }

  Future<void> _doCloudSetup() async {
    setState(() {
      _working = true;
      _error = null;
      _success = null;
    });
    try {
      final msg = await widget.sync.setupCloudSync(
        repoFullName: _repoCtrl.text,
        token: _tokenCtrl.text,
      );
      if (_passCtrl.text.trim().isNotEmpty) {
        try {
          await widget.sync.unlockCloudKeyVault(_passCtrl.text.trim());
        } catch (_) {}
      }
      setState(() => _success = msg);
      await Future.delayed(const Duration(milliseconds: 500));
      if (mounted) widget.onDone();
    } catch (e) {
      setState(() => _error = e.toString().replaceFirst('Exception: ', ''));
    } finally {
      if (mounted) setState(() => _working = false);
    }
  }

  Future<void> _doAccountAuth() async {
    setState(() {
      _working = true;
      _error = null;
      _success = null;
    });
    try {
      final msg = _acctRegisterMode
          ? await widget.sync.registerAccount(
              email: _acctEmailCtrl.text,
              password: _acctPassCtrl.text,
            )
          : await widget.sync.loginAccount(
              email: _acctEmailCtrl.text,
              password: _acctPassCtrl.text,
            );
      setState(() => _success = msg);
      await Future.delayed(const Duration(milliseconds: 500));
      if (mounted) widget.onDone();
    } catch (e) {
      setState(() => _error = e.toString().replaceFirst('Exception: ', ''));
    } finally {
      if (mounted) setState(() => _working = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Container(
        decoration: const BoxDecoration(
          gradient: RadialGradient(
            center: Alignment(-0.5, -0.7),
            radius: 1.3,
            colors: [Color(0xFF3A1242), Color(0xFF120814)],
          ),
        ),
        child: SafeArea(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const SizedBox(height: 16),
                Row(
                  children: [
                    Container(
                      width: 48,
                      height: 48,
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(14),
                        gradient: const LinearGradient(
                          colors: [Color(0xFFFF5EA8), Color(0xFF8B5CF6)],
                        ),
                      ),
                      alignment: Alignment.center,
                      child: const Icon(Icons.graphic_eq, color: Colors.white, size: 28),
                    ),
                    const SizedBox(width: 14),
                    const Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            'LyricStage',
                            style: TextStyle(
                              fontSize: 24,
                              fontWeight: FontWeight.w900,
                              letterSpacing: -0.5,
                            ),
                          ),
                          Text(
                            'Welcome · Choose how you want to start',
                            style: TextStyle(color: Color(0xCCFFE0F0), fontSize: 13),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 18),
                Container(
                  padding: const EdgeInsets.all(16),
                  decoration: BoxDecoration(
                    color: Colors.white.withValues(alpha: 0.06),
                    borderRadius: BorderRadius.circular(16),
                    border: Border.all(color: const Color(0x44FF8CC6)),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      const Text(
                        'Start Offline Right Away',
                        style: TextStyle(fontSize: 15, fontWeight: FontWeight.w800),
                      ),
                      const SizedBox(height: 4),
                      const Text(
                        'No account or PC required. Download YouTube/Suno tracks, scan phone MP3s with free synced LRCLIB/ID3 lyrics, and pair or add cloud sync anytime later in the Sync tab.',
                        style: TextStyle(fontSize: 12.2, color: Color(0xCCFFE0F0), height: 1.4),
                      ),
                      const SizedBox(height: 12),
                      FilledButton.icon(
                        onPressed: _working
                            ? null
                            : () async {
                                await widget.sync.markOnboardingComplete();
                                if (mounted) widget.onDone();
                              },
                        icon: const Icon(Icons.play_arrow_rounded),
                        label: const Text('Start Offline (Local Only)'),
                        style: FilledButton.styleFrom(
                          padding: const EdgeInsets.symmetric(vertical: 13),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 22),
                const Text(
                  'Or sync an existing PC / Cloud library:',
                  style: TextStyle(
                    fontSize: 13.5,
                    fontWeight: FontWeight.w700,
                    color: Color(0xDDFFE0F0),
                  ),
                ),
                const SizedBox(height: 10),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    ChoiceChip(
                      selected: _tab == 0,
                      avatar: const Icon(Icons.wifi, size: 16),
                      label: const Text('PC Wi-Fi'),
                      onSelected: (_) => setState(() {
                        _tab = 0;
                        _error = null;
                        _success = null;
                      }),
                    ),
                    ChoiceChip(
                      selected: _tab == 1,
                      avatar: const Icon(Icons.lock_outline, size: 16),
                      label: const Text('Setup Code'),
                      onSelected: (_) => setState(() {
                        _tab = 1;
                        _error = null;
                        _success = null;
                      }),
                    ),
                    ChoiceChip(
                      selected: _tab == 2,
                      avatar: const Icon(Icons.cloud_outlined, size: 16),
                      label: const Text('GitHub Cloud'),
                      onSelected: (_) => setState(() {
                        _tab = 2;
                        _error = null;
                        _success = null;
                      }),
                    ),
                    ChoiceChip(
                      selected: _tab == 3,
                      avatar: const Icon(Icons.shield_outlined, size: 16),
                      label: const Text('Account Login'),
                      onSelected: (_) => setState(() {
                        _tab = 3;
                        _error = null;
                        _success = null;
                      }),
                    ),
                  ],
                ),
                const SizedBox(height: 18),
                if (_tab == 0) ...[
                  Container(
                    padding: const EdgeInsets.all(14),
                    decoration: BoxDecoration(
                      color: Colors.white.withValues(alpha: 0.05),
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(
                        color: const Color(0x33FFB6D9),
                      ),
                    ),
                    child: const Text(
                      'On PC:\n1. Open LyricStage → Settings → "Start Phone Pairing"\n2. Tap "Find PC on Wi-Fi" below (or paste the pair link)\n3. If Public Wi-Fi blocks it, run "Allow Windows Firewall (LAN Sync).bat" on PC or use the Setup Code tab.',
                      style: TextStyle(fontSize: 12.2, height: 1.48, color: Color(0xD8FFF4FA)),
                    ),
                  ),
                  const SizedBox(height: 12),
                  Row(
                    children: [
                      Expanded(
                        child: FilledButton.tonalIcon(
                          onPressed: (_working || _scanningLan) ? null : _findPcOnWifi,
                          icon: _scanningLan
                              ? const SizedBox(
                                  width: 15,
                                  height: 15,
                                  child: CircularProgressIndicator(strokeWidth: 2),
                                )
                              : const Icon(Icons.radar, size: 17),
                          label: Text(_scanningLan ? 'Scanning…' : 'Find PC on Wi-Fi'),
                        ),
                      ),
                      const SizedBox(width: 8),
                      IconButton.outlined(
                        tooltip: 'Paste pair link or setup code',
                        onPressed: _working ? null : _pastePairLink,
                        icon: const Icon(Icons.content_paste, size: 18),
                      ),
                    ],
                  ),
                  if (_discoveredPcs.isNotEmpty) ...[
                    const SizedBox(height: 8),
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: [
                        for (final pc in _discoveredPcs)
                          ActionChip(
                            avatar: const Icon(Icons.computer, size: 14),
                            label: Text(
                              '${pc.deviceName} · ${pc.primaryUrl.replaceFirst('http://', '')}',
                              style: const TextStyle(fontSize: 11.5),
                            ),
                            onPressed: () {
                              setState(() {
                                _urlCtrl.text = pc.primaryUrl;
                                _extraLanUrls = pc.lanUrls;
                              });
                            },
                          ),
                      ],
                    ),
                  ],
                  const SizedBox(height: 12),
                  TextField(
                    controller: _urlCtrl,
                    decoration: const InputDecoration(
                      labelText: 'PC Wi-Fi Address',
                      hintText: '192.168.1.50:4785',
                      prefixIcon: Icon(Icons.computer),
                    ),
                    keyboardType: TextInputType.url,
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: _codeCtrl,
                    decoration: const InputDecoration(
                      labelText: '6-Digit Pairing Code',
                      hintText: '123456',
                      prefixIcon: Icon(Icons.pin),
                    ),
                    keyboardType: TextInputType.number,
                    maxLength: 6,
                    style: const TextStyle(
                      fontSize: 20,
                      fontWeight: FontWeight.w800,
                      letterSpacing: 6,
                    ),
                  ),
                  const SizedBox(height: 8),
                  FilledButton.icon(
                    onPressed: _working ? null : _doPairPc,
                    icon: _working
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.sync),
                    label: Text(_working ? 'Pairing & Importing…' : 'Pair & Sync Everything from PC'),
                    style: FilledButton.styleFrom(
                      padding: const EdgeInsets.symmetric(vertical: 15),
                    ),
                  ),
                ] else if (_tab == 1) ...[
                  Container(
                    padding: const EdgeInsets.all(14),
                    decoration: BoxDecoration(
                      color: Colors.white.withValues(alpha: 0.05),
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(color: const Color(0x33A78BFA)),
                    ),
                    child: const Text(
                      'Works even behind strict firewalls or on different Wi-Fi:\nOn PC → Settings → "Generate Cloud Setup Code", then paste the ls-setup-v1:... text and 6-digit PIN below.',
                      style: TextStyle(fontSize: 12.2, height: 1.48, color: Color(0xD8FFF4FA)),
                    ),
                  ),
                  const SizedBox(height: 12),
                  OutlinedButton.icon(
                    onPressed: _working
                        ? null
                        : () async {
                            final d = await Clipboard.getData('text/plain');
                            final t = (d?.text ?? '').trim();
                            if (t.isNotEmpty) {
                              _setupCodeCtrl.text = t;
                              setState(() => _error = null);
                            }
                          },
                    icon: const Icon(Icons.content_paste, size: 17),
                    label: const Text('Paste Encrypted Setup Code'),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    controller: _setupCodeCtrl,
                    maxLines: 3,
                    decoration: const InputDecoration(
                      labelText: 'Setup Code (ls-setup-v1:...)',
                      hintText: 'ls-setup-v1:eyJhcHAiOiJMeXJpY1N0YWdlIi...',
                    ),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    controller: _setupPinCtrl,
                    decoration: const InputDecoration(
                      labelText: 'PC Setup PIN',
                      hintText: '123456',
                      prefixIcon: Icon(Icons.pin),
                    ),
                    obscureText: true,
                  ),
                  const SizedBox(height: 14),
                  FilledButton.icon(
                    onPressed: _working ? null : _doApplySetupCode,
                    icon: _working
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.lock_open_rounded),
                    label: Text(_working ? 'Unlocking & Syncing…' : 'Unlock Setup Code & Sync'),
                    style: FilledButton.styleFrom(
                      padding: const EdgeInsets.symmetric(vertical: 15),
                    ),
                  ),
                ] else if (_tab == 2) ...[
                  TextField(
                    controller: _repoCtrl,
                    decoration: const InputDecoration(
                      labelText: 'Private GitHub Sync Repo (owner/repo)',
                      hintText: 'username/lyricstage-sync',
                      prefixIcon: Icon(Icons.lock_outline),
                    ),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: _tokenCtrl,
                    obscureText: true,
                    decoration: const InputDecoration(
                      labelText: 'GitHub PAT (repo scope)',
                      prefixIcon: Icon(Icons.key),
                    ),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: _passCtrl,
                    obscureText: true,
                    decoration: const InputDecoration(
                      labelText: 'Encrypted API Key Passphrase (optional)',
                      hintText: 'Unlocks vault.enc.json if backed up from PC',
                      prefixIcon: Icon(Icons.enhanced_encryption),
                    ),
                  ),
                  const SizedBox(height: 16),
                  FilledButton.icon(
                    onPressed: _working ? null : _doCloudSetup,
                    icon: _working
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.cloud_download),
                    label: Text(_working ? 'Syncing Private Cloud…' : 'Connect Private GitHub Cloud'),
                    style: FilledButton.styleFrom(
                      padding: const EdgeInsets.symmetric(vertical: 15),
                    ),
                  ),
                ] else ...[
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
                  const SizedBox(height: 12),
                  TextField(
                    controller: _acctEmailCtrl,
                    keyboardType: TextInputType.emailAddress,
                    decoration: const InputDecoration(
                      labelText: 'Email',
                      hintText: 'you@example.com',
                      prefixIcon: Icon(Icons.mail_outline),
                    ),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: _acctPassCtrl,
                    obscureText: true,
                    decoration: InputDecoration(
                      labelText: _acctRegisterMode
                          ? 'Password (min 6 chars)'
                          : 'Password',
                      prefixIcon: const Icon(Icons.lock_outline),
                    ),
                  ),
                  const SizedBox(height: 16),
                  FilledButton.icon(
                    onPressed: (_working || !widget.sync.accountDirectoryConfigured)
                        ? null
                        : _doAccountAuth,
                    icon: _working
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.shield_outlined),
                    label: Text(_working
                        ? 'Unlocking Encrypted Links…'
                        : _acctRegisterMode
                            ? 'Create Account'
                            : 'Sign In & Restore Library'),
                    style: FilledButton.styleFrom(
                      padding: const EdgeInsets.symmetric(vertical: 15),
                    ),
                  ),
                ],
                if (_error != null) ...[
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: const Color(0x33EF4444),
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(color: const Color(0x88F87171)),
                    ),
                    child: Text(_error!, style: const TextStyle(color: Color(0xFFFECACA))),
                  ),
                ],
                if (_success != null) ...[
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: const Color(0x3310B981),
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(color: const Color(0x8834D399)),
                    ),
                    child: Text(_success!, style: const TextStyle(color: Color(0xFFA7F3D0))),
                  ),
                ],
                const SizedBox(height: 18),
                TextButton(
                  onPressed: _working
                      ? null
                      : () async {
                          await widget.sync.markOnboardingComplete();
                          if (mounted) widget.onDone();
                        },
                  child: const Text('Skip for now (Start Offline · pair later in Sync tab)'),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
