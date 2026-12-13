@echo off
title LyricStage v2.0 (Phone LAN Mode)
cd /d "%~dp0"
set LYRICSTAGE_LAN=1
echo Starting LyricStage with Phone / Wi-Fi LAN companion enabled...
node scripts\launch.mjs
