; LyricStage custom NSIS installer hooks (electron-builder include)
; - Upgrades: electron-builder itself runs the old uninstaller from the install
;   section (after the user clicked Install). User data lives in
;   %APPDATA%\LyricStage (app.getPath userData) and deleteAppDataOnUninstall is
;   false, so the library is preserved.
;   NOTE: do NOT uninstall from customInit. customInit runs in .onInit, before
;   the wizard is shown: cancelling the wizard then left the user with no app,
;   and $INSTDIR is not yet the old install location at that point.
; - Adds $INSTDIR\bin (ffmpeg shim) and %LOCALAPPDATA%\LyricStage\bin (yt-dlp)
;   to the user PATH (idempotent). Never touches unrelated tools or user data.
; - yt-dlp goes to %LOCALAPPDATA%\LyricStage\bin, NOT $INSTDIR\bin: the
;   upgrade uninstall wipes $INSTDIR, which made the installer re-ask and
;   re-download yt-dlp on every update.

!macro customInstall
  ; Bundled ffmpeg shim (re-copied on every install; $INSTDIR is recreated).
  CreateDirectory "$INSTDIR\bin"
  IfFileExists "$INSTDIR\resources\app.asar.unpacked\node_modules\ffmpeg-static\ffmpeg.exe" 0 +3
    CopyFiles /SILENT "$INSTDIR\resources\app.asar.unpacked\node_modules\ffmpeg-static\ffmpeg.exe" "$INSTDIR\bin\ffmpeg.exe"
    Goto ffmpeg_done
  IfFileExists "$INSTDIR\resources\node_modules\ffmpeg-static\ffmpeg.exe" 0 ffmpeg_done
    CopyFiles /SILENT "$INSTDIR\resources\node_modules\ffmpeg-static\ffmpeg.exe" "$INSTDIR\bin\ffmpeg.exe"
  ffmpeg_done:

  ; Add tool dirs to the user PATH (idempotent, exact-entry match, user-level).
  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -Command "$$p=[Environment]::GetEnvironmentVariable(''Path'',''User''); $$parts=@(); if($$p){ $$parts=@($$p.Split('';'') | Where-Object { $$_ }) }; foreach($$d in @(''$INSTDIR\bin'',''$LOCALAPPDATA\LyricStage\bin'')){ if(-not ($$parts -contains $$d)){ $$parts += $$d } }; [Environment]::SetEnvironmentVariable(''Path'',($$parts -join '';''),''User'')"'
  Pop $0

  ; yt-dlp: do NOT reinstall if already present anywhere. Ask only if missing.
  CreateDirectory "$LOCALAPPDATA\LyricStage\bin"
  IfFileExists "$LOCALAPPDATA\LyricStage\bin\yt-dlp.exe" yt_present
  nsExec::ExecToStack 'where.exe yt-dlp.exe'
  Pop $0
  Pop $1
  StrCmp $0 "0" yt_present 0
  MessageBox MB_YESNO|MB_ICONQUESTION "LyricStage needs yt-dlp for YouTube import.$\n$\nyt-dlp was NOT found on this PC.$\n$\nDownload and install yt-dlp now? (recommended)$\nChoose No to skip (install later).$\n$\nIf yt-dlp is already installed in a custom location, choose No." /SD IDNO IDNO yt_skip
  DetailPrint "Downloading yt-dlp.exe (user approved)..."
  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -Command "try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri ''https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'' -OutFile ''$LOCALAPPDATA\LyricStage\bin\yt-dlp.exe'' -UseBasicParsing; exit 0 } catch { exit 1 }"'
  Pop $0
  StrCmp $0 "0" yt_done yt_fail
  yt_fail:
    DetailPrint "yt-dlp download failed (offline/blocked). Install later with: pip install -U yt-dlp"
    Goto yt_done
  yt_present:
    DetailPrint "yt-dlp already present - skipping (not reinstalled)."
    Goto yt_done
  yt_skip:
    DetailPrint "yt-dlp install skipped by user."
  yt_done:

  ; Browser Extension (Chrome / Edge / Brave / Vivaldi / Opera) — IDM-style direct setup.
  ; Bundled unpacked files + signed CRX3 live in $INSTDIR\resources\extension and are
  ; mirrored to %LOCALAPPDATA%\LyricStage\extension so they survive app upgrades.
  IfFileExists "$INSTDIR\resources\scripts\install-extension.ps1" 0 ext_done
  IfFileExists "$LOCALAPPDATA\LyricStage\extension\.installed" ext_silent_update 0
  MessageBox MB_YESNO|MB_ICONQUESTION "Set up the LyricStage Browser Extension (Chrome / Edge / Brave / Opera / Vivaldi) now?$\n$\nAdds a 1-click 'Send to LyricStage' button on YouTube & Suno pages (like IDM).$\n$\nChoose Yes to register the extension in your browser and open its Extensions page." /SD IDNO IDNO ext_skip
  DetailPrint "Installing LyricStage Browser Extension..."
  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\scripts\install-extension.ps1" -Action Install -SourceDir "$INSTDIR\resources\extension" -OpenBrowser'
  Pop $0
  StrCmp $0 "0" 0 ext_fail
  MessageBox MB_OK|MB_ICONINFORMATION "LyricStage Browser Extension files & browser registry keys have been installed!$\n$\nIf your browser opened its Extensions page:$\n1. Turn ON 'Developer mode' (top-right)$\n2. Drag 'lyricstage-extension.crx' from the opened folder onto the browser window$\n   (or click 'Load unpacked' and press Ctrl+V — the folder path is already copied!)." /SD IDOK
  Goto ext_done
  ext_silent_update:
    DetailPrint "Updating LyricStage Browser Extension files & registry..."
    nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\scripts\install-extension.ps1" -Action Update -SourceDir "$INSTDIR\resources\extension" -Silent'
    Pop $0
    Goto ext_done
  ext_fail:
    DetailPrint "Browser extension setup could not complete automatically. You can re-run it anytime from LyricStage Settings."
    Goto ext_done
  ext_skip:
    DetailPrint "Browser extension setup skipped by user (available anytime in Settings)."
  ext_done:

  DetailPrint "LyricStage installed. User data/library preserved at %APPDATA%\LyricStage\data."
!macroend

!macro customUnInstall
  ; Remove only the PATH entries we added; NEVER delete user data or tools.
  ; (Also runs during upgrades; customInstall of the new version re-adds them.)
  ; The legacy $INSTDIR entry is cleaned up too (added by v2.4.7 installers).
  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -Command "$$p=[Environment]::GetEnvironmentVariable(''Path'',''User''); if($$p){ $$parts=$$p.Split('';'') | Where-Object { $$_ -and $$_ -ne ''$INSTDIR'' -and $$_ -ne ''$INSTDIR\bin'' -and $$_ -ne ''$LOCALAPPDATA\LyricStage\bin'' }; [Environment]::SetEnvironmentVariable(''Path'',($$parts -join '';''),''User'') }"'
  Pop $0
  ; Remove only our browser extension registry entries (re-added automatically on upgrade).
  IfFileExists "$INSTDIR\resources\scripts\install-extension.ps1" 0 ext_uninst_done
    nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\scripts\install-extension.ps1" -Action Uninstall -Silent'
    Pop $0
  ext_uninst_done:
  DetailPrint "LyricStage program removed. Your library/data were kept in %APPDATA%\LyricStage."
!macroend
