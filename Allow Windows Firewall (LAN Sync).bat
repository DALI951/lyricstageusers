@echo off
title LyricStage — Allow Windows Firewall (Phone LAN Sync)
echo.
echo This adds inbound Windows Defender Firewall rules so your Android phone
echo can pair and sync MP3/M4A files with LyricStage over Wi-Fi:
echo   - TCP port 4785 (LyricStage LAN Sync API)
echo   - UDP port 4786 (LyricStage Wi-Fi Auto-Discovery)
echo.

net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Requesting Administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

netsh advfirewall firewall delete rule name="LyricStage LAN Sync (TCP 4785)" >nul 2>&1
netsh advfirewall firewall delete rule name="LyricStage Auto-Discovery (UDP 4786)" >nul 2>&1

netsh advfirewall firewall add rule name="LyricStage LAN Sync (TCP 4785)" dir=in action=allow protocol=TCP localport=4785 profile=private,public enable=yes
netsh advfirewall firewall add rule name="LyricStage Auto-Discovery (UDP 4786)" dir=in action=allow protocol=UDP localport=4786 profile=private,public enable=yes

echo.
if %errorlevel% equ 0 (
  echo Done! Windows Firewall now allows LyricStage Phone LAN Sync on Private and Public Wi-Fi.
) else (
  echo Could not add firewall rule automatically. Allow TCP 4785 and UDP 4786 in Windows Defender Firewall.
)
echo.
pause
