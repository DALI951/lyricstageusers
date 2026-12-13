import 'dart:async';
import 'package:flutter/material.dart';
import 'screens/home_screen.dart';
import 'screens/onboarding_pair_screen.dart';
import 'services/library_repo.dart';
import 'services/media_session.dart';
import 'services/phone_media_bridge.dart';
import 'services/player_controller.dart';
import 'services/sync_manager.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  // One media session for the whole app (notification + lock screen + buttons).
  final audio = await LyricStageAudioHandler.start();
  runApp(LyricStageApp(audio: audio));
}

class LyricStageApp extends StatefulWidget {
  final LyricStageAudioHandler audio;

  const LyricStageApp({super.key, required this.audio});

  @override
  State<LyricStageApp> createState() => _LyricStageAppState();
}

class _LyricStageAppState extends State<LyricStageApp>
    with WidgetsBindingObserver {
  final LibraryRepository _repo = LibraryRepository();
  late final SyncManager _sync = SyncManager(_repo);
  late final PlayerController _player = PlayerController(
    _repo,
    sync: _sync,
    audio: widget.audio.player,
    session: widget.audio,
  );
  bool _ready = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _boot();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.inactive ||
        state == AppLifecycleState.detached) {
      unawaited(_player.persistPlaybackState(force: true));
      unawaited(_sync.flushPendingSync());
    }
  }

  Future<void> _boot() async {
    await _repo.init();
    await _sync.init();
    await _player.restoreLastPlaybackPosition();
    await PhoneMediaBridge.requestNotificationPermissionIfNeeded();
    if (mounted) setState(() => _ready = true);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _player.dispose();
    _sync.dispose();
    _repo.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = ThemeData(
      useMaterial3: true,
      brightness: Brightness.dark,
      colorScheme: ColorScheme.fromSeed(
        seedColor: const Color(0xFFFF6EB4),
        brightness: Brightness.dark,
        surface: const Color(0xFF120814),
      ),
      scaffoldBackgroundColor: const Color(0xFF120814),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: Colors.white.withValues(alpha: 0.06),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(12),
          borderSide: BorderSide(color: Colors.white.withValues(alpha: 0.16)),
        ),
      ),
    );

    return MaterialApp(
      title: 'LyricStage',
      debugShowCheckedModeBanner: false,
      theme: theme,
      home: !_ready
          ? const Scaffold(
              body: Center(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    CircularProgressIndicator(),
                    SizedBox(height: 14),
                    Text('Warming up LyricStage…'),
                  ],
                ),
              ),
            )
          : !_sync.onboardingDone
              ? OnboardingPairScreen(
                  sync: _sync,
                  onDone: () => setState(() {}),
                )
              : HomeScreen(
                  repo: _repo,
                  sync: _sync,
                  player: _player,
                ),
    );
  }
}
