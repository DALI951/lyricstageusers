import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';
import '../services/player_controller.dart';

/// Pure, chrome-free, non-interactive YouTube video surface for Android.
/// - Disables all native YouTube controls, CC/subtitles, keyboard, logo, & hover UI.
/// - Controlled strictly via `PlayerController.ytBridge` (bottom PlayerDock only).
/// - Wrapped in `IgnorePointer` + vertical letterbox overscan + borderless poster veil while paused.
class YouTubeCleanSurface extends StatefulWidget {
  final String videoId;
  final String posterUrl;
  final PlayerController controller;

  const YouTubeCleanSurface({
    super.key,
    required this.videoId,
    required this.posterUrl,
    required this.controller,
  });

  @override
  State<YouTubeCleanSurface> createState() => _YouTubeCleanSurfaceState();
}

class _YouTubeCleanSurfaceState extends State<YouTubeCleanSurface> {
  late final WebViewController _wv;
  bool _revealed = false;
  bool _ready = false;
  bool _pendingPlay = false;
  double? _pendingSeek;
  String _loadedVideoId = '';

  @override
  void initState() {
    super.initState();
    _wv = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(const Color(0xFF000000))
      ..addJavaScriptChannel(
        'LSYT',
        onMessageReceived: (msg) {
          try {
            final j = jsonDecode(msg.message) as Map<String, dynamic>;
            final type = j['type']?.toString();
            if (type == 'ready') {
              _ready = true;
              _wv.runJavaScript(
                'window.__lsSetVol(${(widget.controller.volume * 100).round()}, ${widget.controller.muted});',
              );
              if (_pendingSeek != null) {
                final s = _pendingSeek!;
                _pendingSeek = null;
                _wv.runJavaScript('window.__lsSeek($s);');
              }
              if (_pendingPlay) {
                _pendingPlay = false;
                _wv.runJavaScript('window.__lsPlay();');
              }
            } else if (type == 'state') {
              final st = (j['state'] as num?)?.toInt() ?? -1;
              final t = (j['time'] as num?)?.toDouble();
              final d = (j['dur'] as num?)?.toDouble();
              if (st == 1) {
                if (!_revealed && mounted) {
                  Future.delayed(const Duration(milliseconds: 260), () {
                    if (mounted && widget.controller.isPlaying) {
                      setState(() => _revealed = true);
                    }
                  });
                }
                widget.controller.onYouTubeState(
                  playing: true,
                  timeSec: t,
                  durSec: d,
                );
              } else if (st == 2 || st == 5 || st == -1) {
                if (_revealed && mounted) setState(() => _revealed = false);
                if (st == 2 || st == 5) {
                  widget.controller.onYouTubeState(
                    playing: false,
                    timeSec: t,
                    durSec: d,
                  );
                }
              } else if (st == 0) {
                if (_revealed && mounted) setState(() => _revealed = false);
                widget.controller.onYouTubeState(
                  playing: false,
                  ended: true,
                  timeSec: t,
                  durSec: d,
                );
              }
            } else if (type == 'tick') {
              final t = (j['time'] as num?)?.toDouble();
              final d = (j['dur'] as num?)?.toDouble();
              if (t != null) {
                widget.controller.onYouTubeState(
                  playing: widget.controller.isPlaying,
                  timeSec: t,
                  durSec: d,
                );
              }
            }
          } catch (_) {}
        },
      );

    final platform = _wv.platform;
    if (platform is AndroidWebViewController) {
      platform.setMediaPlaybackRequiresUserGesture(false);
    }

    _attachBridge();
    _loadHtml(widget.videoId);
  }

  void _attachBridge() {
    widget.controller.ytBridge
      ..play = () async {
        if (_ready) {
          await _wv.runJavaScript('window.__lsPlay();');
        } else {
          _pendingPlay = true;
        }
      }
      ..pause = () async {
        _pendingPlay = false;
        if (mounted && _revealed) setState(() => _revealed = false);
        if (_ready) {
          await _wv.runJavaScript('window.__lsPause();');
        }
      }
      ..seekTo = (sec) async {
        if (_ready) {
          await _wv.runJavaScript('window.__lsSeek($sec);');
        } else {
          _pendingSeek = sec;
        }
      }
      ..setVolume = (v) async {
        if (_ready) {
          await _wv.runJavaScript(
            'window.__lsSetVol(${(v * 100).round()}, ${widget.controller.muted});',
          );
        }
      }
      ..setMuted = (m) async {
        if (_ready) {
          await _wv.runJavaScript(
            'window.__lsSetVol(${(widget.controller.volume * 100).round()}, $m);',
          );
        }
      }
      ..setPlaybackRate = (r) async {
        if (_ready) {
          await _wv.runJavaScript('window.__lsRate($r);');
        }
      };
  }

  void _loadHtml(String videoId) {
    _loadedVideoId = videoId;
    _ready = false;
    _revealed = false;
    final safeId = videoId.replaceAll(RegExp(r'[^a-zA-Z0-9_-]'), '');
    final html = '''<!doctype html><html><head>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>
  html,body{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden;pointer-events:none;user-select:none;}
  #host{position:fixed;left:0;right:0;top:-96px;width:100%;height:calc(100% + 192px);pointer-events:none;}
  iframe{width:100%;height:100%;border:0;pointer-events:none !important;}
</style></head><body><div id="host"><div id="p"></div></div>
<script>
var player=null;
function stripCC(t){try{t.unloadModule('captions');t.unloadModule('cc');t.setOption('captions','track',{});t.setOption('cc','track',{});}catch(e){}}
function send(o){try{LSYT.postMessage(JSON.stringify(o));}catch(e){}}
function onYouTubeIframeAPIReady(){
  player=new YT.Player('p',{
    videoId:'$safeId',width:'100%',height:'100%',
    playerVars:{autoplay:0,controls:0,disablekb:1,fs:0,rel:0,modestbranding:1,playsinline:1,iv_load_policy:3,cc_load_policy:0,enablejsapi:1},
    events:{
      onReady:function(e){stripCC(e.target);send({type:'ready'});},
      onApiChange:function(e){stripCC(e.target);},
      onStateChange:function(e){stripCC(e.target);send({type:'state',state:e.data,time:e.target.getCurrentTime?e.target.getCurrentTime():0,dur:e.target.getDuration?e.target.getDuration():0});}
    }
  });
}
setInterval(function(){if(player&&player.getPlayerState&&player.getPlayerState()===1){send({type:'tick',time:player.getCurrentTime()||0,dur:player.getDuration()||0});}},400);
window.__lsPlay=function(){if(player&&player.playVideo){stripCC(player);player.playVideo();}};
window.__lsPause=function(){if(player&&player.pauseVideo)player.pauseVideo();};
window.__lsSeek=function(s){if(player&&player.seekTo)player.seekTo(s,true);};
window.__lsSetVol=function(v,m){if(!player)return;if(player.setVolume)player.setVolume(v);if(m&&player.mute)player.mute();else if(!m&&player.unMute)player.unMute();};
window.__lsRate=function(r){if(player&&player.setPlaybackRate)player.setPlaybackRate(r);};
window.__lsCue=function(id,auto){if(!player)return;if(auto&&player.loadVideoById)player.loadVideoById(id);else if(player.cueVideoById)player.cueVideoById(id);stripCC(player);};
</script>
<script src="https://www.youtube.com/iframe_api"></script>
</body></html>''';
    _wv.loadHtmlString(html, baseUrl: 'https://www.youtube-nocookie.com');
  }

  @override
  void didUpdateWidget(covariant YouTubeCleanSurface oldWidget) {
    super.didUpdateWidget(oldWidget);
    _attachBridge();
    if (widget.videoId != _loadedVideoId) {
      _loadedVideoId = widget.videoId;
      final safeId = widget.videoId.replaceAll(RegExp(r'[^a-zA-Z0-9_-]'), '');
      if (mounted) setState(() => _revealed = false);
      if (_ready) {
        _wv.runJavaScript(
          "window.__lsCue('$safeId', ${widget.controller.isPlaying});",
        );
      } else {
        _loadHtml(widget.videoId);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final poster = widget.posterUrl.isNotEmpty
        ? widget.posterUrl
        : 'https://i.ytimg.com/vi/${widget.videoId}/hqdefault.jpg';

    return ClipRRect(
      borderRadius: BorderRadius.circular(18),
      child: IgnorePointer(
        ignoring: true,
        child: Container(
          color: Colors.black,
          child: Stack(
            fit: StackFit.expand,
            children: [
              WebViewWidget(controller: _wv),
              AnimatedOpacity(
                opacity: _revealed ? 0.0 : 1.0,
                duration: const Duration(milliseconds: 260),
                child: Image.network(
                  poster,
                  fit: BoxFit.cover,
                  errorBuilder: (_, __, ___) =>
                      Container(color: const Color(0xFF0A0610)),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
