import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ClipboardPaste,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  HardDrive,
  KeyRound,
  Loader2,
  Lock,
  Puzzle,
  RefreshCw,
  Smartphone,
  Trash2,
  Upload,
  Wifi,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api.js';
import { qrToSvgDataUri } from '../lib/qr-svg.js';

export default function SettingsModal({ open, settings, updateInfo, onClose, onSaved, onLibraryRestored, onUpdateChecked, onOpenLogin, onOpenStats }) {
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [model, setModel] = useState(settings?.model || 'gemini-3.5-flash-lite');
  const [customLang, setCustomLang] = useState(settings?.customLang || 'ar');
  const [defaultLyricTrack, setDefaultLyricTrack] = useState(settings?.defaultLyricTrack || 'original');
  const [autoTranslateOnImport, setAutoTranslateOnImport] = useState(Boolean(settings?.autoTranslateOnImport));
  const [autoTranslateLang, setAutoTranslateLang] = useState(settings?.autoTranslateLang || 'en');
  const [subtitleBackdrop, setSubtitleBackdrop] = useState(settings?.subtitleBackdrop || 'subtle');
  const [fontScale, setFontScale] = useState(settings?.fontScale || 1.0);
  const [useCoverPalette, setUseCoverPalette] = useState(settings?.useCoverPalette !== false);
  const [reducedMotion, setReducedMotion] = useState(Boolean(settings?.reducedMotion));
  const [lowEndMode, setLowEndMode] = useState(Boolean(settings?.lowEndMode));
  const [lyricsEnginePolicy, setLyricsEnginePolicy] = useState(settings?.lyricsEnginePolicy || 'new_only');
  const [protectManualLyrics, setProtectManualLyrics] = useState(settings?.protectManualLyrics !== false);

  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checkingUpd, setCheckingUpd] = useState(false);
  const [installingUpd, setInstallingUpd] = useState(false);
  const [netInfo, setNetInfo] = useState(null);
  const [syncInfo, setSyncInfo] = useState(null);
  const [pairing, setPairing] = useState(null);
  const [pairBusy, setPairBusy] = useState(false);
  const [selectedLanUrl, setSelectedLanUrl] = useState('');
  const [setupPin, setSetupPin] = useState('');
  const [setupResult, setSetupResult] = useState(null);
  const [setupBusy, setSetupBusy] = useState(false);
  const [hydrateBusy, setHydrateBusy] = useState(false);
  const [musicBusy, setMusicBusy] = useState(false);
  const [musicFolderDir, setMusicFolderDir] = useState(settings?.musicFolderDir || '');
  const [autoMirrorMusic, setAutoMirrorMusic] = useState(settings?.autoMirrorMusicFolder !== false);
  const [driveDir, setDriveDir] = useState(settings?.driveBackupDir || '');
  const [driveUrl, setDriveUrl] = useState(settings?.driveBackupUrl || '');
  const [driveToken, setDriveToken] = useState('');
  const [driveBusy, setDriveBusy] = useState(false);
  const [cloudRepo, setCloudRepo] = useState(settings?.cloudSyncRepo || '');
  const [cloudToken, setCloudToken] = useState('');
  const [cloudBusy, setCloudBusy] = useState(false);
  const [vaultPass, setVaultPass] = useState('');
  const [vaultBusy, setVaultBusy] = useState(false);
  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [showPwForm, setShowPwForm] = useState(false);
  const [acctBusy, setAcctBusy] = useState(false);
  const [extInfo, setExtInfo] = useState(null);
  const [extBusy, setExtBusy] = useState(false);
  const [status, setStatus] = useState(null);
  const restoreInputRef = useRef(null);

  useEffect(() => {
    if (open && settings) {
      setApiKeyInput('');
      setModel(settings.model || 'gemini-3.5-flash-lite');
      setCustomLang(settings.customLang || 'ar');
      setDefaultLyricTrack(settings.defaultLyricTrack || 'original');
      setAutoTranslateOnImport(Boolean(settings.autoTranslateOnImport));
      setAutoTranslateLang(settings.autoTranslateLang || 'en');
      setSubtitleBackdrop(settings.subtitleBackdrop || 'subtle');
      setFontScale(settings.fontScale || 1.0);
      setUseCoverPalette(settings.useCoverPalette !== false);
      setReducedMotion(Boolean(settings.reducedMotion));
      setLowEndMode(Boolean(settings.lowEndMode));
      setLyricsEnginePolicy(settings.lyricsEnginePolicy || 'new_only');
      setProtectManualLyrics(settings.protectManualLyrics !== false);
      setCloudRepo(settings.cloudSyncRepo || '');
      setCloudToken('');
      setMusicFolderDir(settings.musicFolderDir || '');
      setAutoMirrorMusic(settings.autoMirrorMusicFolder !== false);
      setDriveDir(settings.driveBackupDir || '');
      setDriveUrl(settings.driveBackupUrl || '');
      setDriveToken('');
      setCurPw('');
      setNewPw('');
      setShowPwForm(false);
      setStatus(null);
      api.networkInfo().then((ni) => {
        setNetInfo(ni);
        if (ni?.lanUrls?.[0]) setSelectedLanUrl((prev) => (prev && ni.lanUrls.includes(prev) ? prev : ni.lanUrls[0]));
      }).catch(() => {});
      api.getSyncStatus().then((info) => {
        setSyncInfo(info);
        if (info?.pairing?.code) setPairing((prev) => prev || info.pairing);
        if (info?.lanUrls?.[0]) setSelectedLanUrl((prev) => (prev && info.lanUrls.includes(prev) ? prev : info.lanUrls[0]));
      }).catch(() => {});
      api.getExtensionStatus().then((info) => {
        setExtInfo(info);
      }).catch(() => {});
    }
  }, [open, settings]);

  const handleInstallExtension = async () => {
    setExtBusy(true);
    setStatus(null);
    try {
      const res = await api.installBrowserExtension(true);
      setExtInfo(res);
      setStatus({
        ok: true,
        message: res.storeMode
          ? `Registered in ${(res.registeredIn || []).join(', ') || 'your browser'}! Restart your browser to enable.`
          : `Installed to ${res.extensionDir} & opened ${res.openedBrowser || 'your browser'}. Turn ON Developer mode and drag lyricstage-extension.crx onto the page (or click Load unpacked → Ctrl+V).`,
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not set up browser extension.' });
    } finally {
      setExtBusy(false);
    }
  };

  if (!open) return null;

  const handlePasteKey = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        setStatus({ ok: false, message: 'Clipboard is empty.' });
        return;
      }
      setApiKeyInput(text);
      setStatus({ ok: true, message: 'Pasted API key — click Save & Test Key to verify.' });
    } catch {
      setStatus({ ok: false, message: 'Clipboard access blocked — press Ctrl+V inside the box.' });
    }
  };

  const handleSave = async (andTest = false) => {
    setSaving(true);
    setStatus(null);
    try {
      const patch = {
        model,
        customLang,
        defaultLyricTrack,
        autoTranslateOnImport,
        autoTranslateLang,
        subtitleBackdrop,
        fontScale,
        useCoverPalette,
        reducedMotion,
        lowEndMode,
        lyricsEnginePolicy,
        protectManualLyrics,
        musicFolderDir: musicFolderDir.trim(),
        autoMirrorMusicFolder: autoMirrorMusic,
      };
      if (apiKeyInput.trim()) {
        patch.apiKey = apiKeyInput.trim();
      }
      const updated = await api.saveSettings(patch);
      onSaved(updated);
      setApiKeyInput('');

      if (andTest) {
        setTesting(true);
        const testRes = await api.testApiKey(patch.apiKey || '__KEEP__', model);
        setStatus({ ok: testRes.ok, message: testRes.message });
      } else {
        setStatus({ ok: true, message: 'Settings saved locally.' });
      }
    } catch (err) {
      setStatus({ ok: false, message: err.message });
    } finally {
      setSaving(false);
      setTesting(false);
    }
  };

  const handleClearKey = async () => {
    const updated = await api.saveSettings({ apiKey: '' });
    onSaved(updated);
    setApiKeyInput('');
    setStatus({ ok: true, message: 'Saved API key cleared.' });
  };

  const handleRestoreFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const res = await api.restoreBackup(parsed);
      onLibraryRestored?.(res);
      setStatus({
        ok: true,
        message: `Backup restored: +${res.added} new, ${res.updated} updated (${res.total} tracks, ${res.playlists} playlists).`,
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not restore backup file.' });
    }
  };

  const handleCheckUpdate = async () => {
    setCheckingUpd(true);
    try {
      const info = await api.checkUpdate(true);
      onUpdateChecked?.(info);
      setStatus({
        ok: info.ok !== false,
        message: info.hasUpdate
          ? `Update available: ${info.latestTag} (${info.assetName || 'Windows portable ZIP'}, installed v${info.currentVersion})`
          : info.ok === false
            ? info.error || 'Could not check GitHub Releases.'
            : `LyricStage is up to date (${info.latestTag}).`,
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Update check failed.' });
    } finally {
      setCheckingUpd(false);
    }
  };

  const handleInstallUpdate = async () => {
    setInstallingUpd(true);
    setStatus({ ok: true, message: 'Downloading & verifying Windows update package (your data/ folder stays untouched)…' });
    try {
      const res = await api.installUpdate(false);
      if (res.alreadyLatest) {
        setStatus({ ok: true, message: res.message });
        return;
      }
      setStatus({
        ok: true,
        message: `${res.message}${res.verifiedSha256 ? ' (SHA-256 verified ✓)' : ''}`,
      });
      if (res.restarting) {
        setTimeout(() => {
          const poll = setInterval(async () => {
            try {
              const h = await api.health();
              if (h?.ok) {
                clearInterval(poll);
                window.location.reload();
              }
            } catch {}
          }, 1200);
        }, 2500);
      }
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not install update.' });
    } finally {
      setInstallingUpd(false);
    }
  };

  const handleSaveDriveBackup = async (enable = true) => {
    setDriveBusy(true);
    setStatus(null);
    try {
      const res = await api.setupDriveBackup({
        enabled: enable,
        dir: driveDir.trim(),
        url: driveUrl.trim(),
        token: driveToken.trim() || '__KEEP__',
      });
      if (res.settings) onSaved(res.settings);
      setDriveToken('');
      if (res.songs) onLibraryRestored?.({ songs: res.songs });
      setStatus({
        ok: Boolean(res.ok),
        message: enable
          ? res.ok
            ? `Google Drive backup active: ${res.sync?.status || 'OK'}`
            : res.error || 'Google Drive backup failed.'
          : 'Google Drive backup paused.',
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not configure Google Drive backup.' });
    } finally {
      setDriveBusy(false);
    }
  };

  const handleSyncDriveNow = async () => {
    setDriveBusy(true);
    setStatus(null);
    try {
      const res = await api.syncDriveBackupNow();
      if (res.settings) onSaved(res.settings);
      if (res.songs) onLibraryRestored?.({ songs: res.songs, playlists: res.playlists });
      setStatus({ ok: Boolean(res.ok), message: res.ok ? res.status : res.error || 'Drive sync failed.' });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Drive sync failed.' });
    } finally {
      setDriveBusy(false);
    }
  };

  const handleScanMusicFolder = async () => {
    setMusicBusy(true);
    setStatus(null);
    try {
      const res = await api.scanMusicFolder();
      if (res.songs) onLibraryRestored?.({ songs: res.songs });
      setStatus({
        ok: true,
        message: res.linked > 0
          ? `Linked ${res.linked} MP3 file(s) from ${res.musicFolderDir} (or Music\\)!`
          : `Scanned ${res.fileCount} file(s) in Music — no missing tracks needed linking.`,
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Music folder scan failed.' });
    } finally {
      setMusicBusy(false);
    }
  };

  const handleExportAllMusic = async () => {
    setMusicBusy(true);
    setStatus({ ok: true, message: 'Converting tracks to MP3 (if needed) & copying to Music\\LyricStage…' });
    try {
      const res = await api.exportAllToMusicFolder();
      if (res.songs) onLibraryRestored?.({ songs: res.songs });
      setStatus({
        ok: true,
        message: `Exported ${res.exported} track(s) to ${res.dir}${res.converted > 0 ? ` (${res.converted} converted to MP3)` : ''}!`,
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Export failed.' });
    } finally {
      setMusicBusy(false);
    }
  };

  const handleStartPairing = async (overrideUrl = '') => {
    setPairBusy(true);
    setStatus(null);
    try {
      const targetUrl = typeof overrideUrl === 'string' && overrideUrl ? overrideUrl : selectedLanUrl;
      const res = await api.startPhonePairing(targetUrl);
      setPairing(res);
      if (res.lanUrl) setSelectedLanUrl(res.lanUrl);
      setStatus({
        ok: true,
        message: res.lanEnabled
          ? `Pairing code ${res.code} active for 10 min on ${res.lanUrl || 'Wi-Fi'} (includes all ${res.lanUrls?.length || 1} PC IP(s) + UDP auto-discovery).`
          : `Pairing code ${res.code} generated, but LAN mode is disabled (LYRICSTAGE_LAN=0). Restart normally so your phone can connect.`,
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not start pairing.' });
    } finally {
      setPairBusy(false);
    }
  };

  const handleCreateSetupCode = async () => {
    setSetupBusy(true);
    setStatus(null);
    try {
      const res = await api.createSetupCode(setupPin.trim());
      setSetupResult(res);
      setSetupPin(res.pin || '');
      setStatus({
        ok: true,
        message: `Encrypted setup code ready! Copy it into the Android app with PIN ${res.pin} — works even behind strict Wi-Fi firewalls.`,
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not create setup code.' });
    } finally {
      setSetupBusy(false);
    }
  };

  const handleHydrateMedia = async () => {
    setHydrateBusy(true);
    setStatus(null);
    try {
      const res = await api.hydrateMedia();
      if (typeof onLibraryRestored === 'function') onLibraryRestored();
      setStatus({
        ok: true,
        message:
          res.hydrated > 0
            ? `Downloaded audio/covers for ${res.hydrated} track(s)!`
            : 'All available YouTube audio tracks & cover photos are already cached locally.',
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Media hydration failed.' });
    } finally {
      setHydrateBusy(false);
    }
  };

  const handleRevokeDevice = async (deviceId) => {
    try {
      const res = await api.revokePairedDevice(deviceId);
      setSyncInfo((prev) => (prev ? { ...prev, pairedDevices: res.pairedDevices || [] } : prev));
      setStatus({ ok: true, message: 'Paired device removed.' });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not remove device.' });
    }
  };

  const handleSaveCloudSync = async (enable = true) => {
    setCloudBusy(true);
    setStatus(null);
    try {
      const res = await api.setupCloudSync({
        enabled: enable,
        repo: cloudRepo.trim(),
        token: cloudToken.trim() || '__KEEP__',
        createIfMissing: true,
      });
      if (res.settings) onSaved(res.settings);
      setCloudToken('');
      const st = await api.getSyncStatus().catch(() => null);
      if (st) setSyncInfo(st);
      setStatus({
        ok: Boolean(res.ok),
        message: enable
          ? res.ok
            ? `${res.created ? 'Created PRIVATE repo & synced' : 'Cloud Sync active'}: ${res.repo} (${res.sync?.status || 'OK'})`
            : res.error || 'Cloud sync failed.'
          : 'Cloud Sync paused.',
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not configure Cloud Sync.' });
    } finally {
      setCloudBusy(false);
    }
  };

  const handleSyncCloudNow = async () => {
    setCloudBusy(true);
    setStatus(null);
    try {
      const res = await api.syncCloudNow();
      if (res.settings) onSaved(res.settings);
      const st = await api.getSyncStatus().catch(() => null);
      if (st) setSyncInfo(st);
      setStatus({ ok: Boolean(res.ok), message: res.ok ? res.status : res.error || 'Sync failed.' });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Sync failed.' });
    } finally {
      setCloudBusy(false);
    }
  };

  const handleEncryptKeyVault = async () => {
    if (vaultPass.trim().length < 4) {
      setStatus({ ok: false, message: 'Enter a passphrase (at least 4 characters) first.' });
      return;
    }
    setVaultBusy(true);
    setStatus(null);
    try {
      await api.pushEncryptedKeyVault(vaultPass.trim());
      setVaultPass('');
      setStatus({
        ok: true,
        message: 'Saved AES-256-GCM encrypted Gemini key to private repo (vault.enc.json — zero plaintext).',
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not encrypt key vault.' });
    } finally {
      setVaultBusy(false);
    }
  };

  const handleSyncAccountVault = async (direction = 'both') => {
    setAcctBusy(true);
    setStatus(null);
    try {
      const res = await api.syncAccountVault(direction);
      if (res?.settings) onSaved?.(res.settings);
      setStatus({
        ok: true,
        message:
          direction === 'push'
            ? 'Encrypted Google Drive, GitHub & API key links backed up to your account.'
            : 'Account links synced and library refresh started!',
      });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not sync account links.' });
    } finally {
      setAcctBusy(false);
    }
  };

  const handleChangePassword = async () => {
    if (curPw.length < 6 || newPw.length < 6) {
      setStatus({ ok: false, message: 'Enter both current and new passwords (at least 6 characters).' });
      return;
    }
    setAcctBusy(true);
    setStatus(null);
    try {
      const res = await api.changeAccountPassword({ currentPassword: curPw, newPassword: newPw });
      if (res?.settings) onSaved?.(res.settings);
      setCurPw('');
      setNewPw('');
      setShowPwForm(false);
      setStatus({ ok: true, message: 'Password updated and links re-encrypted with AES-256-GCM.' });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not change password.' });
    } finally {
      setAcctBusy(false);
    }
  };

  const handleLogoutAccount = async () => {
    setAcctBusy(true);
    try {
      const res = await api.logoutAccount();
      if (res?.settings) onSaved?.(res.settings);
      setStatus({ ok: true, message: 'Signed out locally. Your encrypted account links remain safely stored for next login.' });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Sign-out failed.' });
    } finally {
      setAcctBusy(false);
    }
  };

  const handleDeleteAccount = async () => {
    const pw = window.prompt('Enter your account password to permanently delete your account from the directory (your local songs and Google Drive / GitHub data will NOT be deleted):');
    if (!pw) return;
    setAcctBusy(true);
    setStatus(null);
    try {
      const res = await api.deleteAccount(pw);
      if (res?.settings) onSaved?.(res.settings);
      setStatus({ ok: true, message: 'Account permanently removed from the directory.' });
    } catch (err) {
      setStatus({ ok: false, message: err?.message || 'Could not delete account.' });
    } finally {
      setAcctBusy(false);
    }
  };

  const lanState = netInfo || syncInfo;
  const lanLoaded = Boolean(lanState);
  const lanActive = Boolean(lanState?.lanEnabled);
  const ifaceList = syncInfo?.lanInterfaces || netInfo?.lanInterfaces || [];
  const activePort = netInfo?.port || 4785;
  const discPort = netInfo?.discoveryPort || syncInfo?.discoveryPort || 4786;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-wide" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-head">
          <div>
            <h2>Settings · LyricStage{updateInfo?.currentVersion ? ` v${updateInfo.currentVersion}` : ''}</h2>
            <p className="modal-sub">BYOK Gemini engine, encrypted account links, Google Drive, GitHub sync, Music folder &amp; updates</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <div className="settings-section">
            <div className="label-row">
              <label className="field-label">
                <Lock size={13} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                LyricStage Account (Encrypted Links Vault)
              </label>
              <span className="key-badge">
                {settings?.hasAccountSession && settings?.accountEmail
                  ? settings.accountEmail
                  : 'Offline mode'}
              </span>
            </div>
            <p className="field-hint" style={{ marginTop: 2, marginBottom: 10 }}>
              Links your email to your own Google Drive, Private GitHub repo, and Gemini API key — encrypted end-to-end (AES-256-GCM) with your password. Log in on any PC or Android phone to pull your library directly.
            </p>
            {settings?.hasAccountSession ? (
              <>
                <div className="btn-row" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  <button
                    type="button"
                    className="btn-accent"
                    onClick={() => handleSyncAccountVault('push')}
                    disabled={acctBusy}
                  >
                    {acctBusy ? <Loader2 size={14} className="spin" /> : <Upload size={14} />}
                    <span>Save Encrypted Links</span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => handleSyncAccountVault('pull')}
                    disabled={acctBusy}
                  >
                    <RefreshCw size={14} className={acctBusy ? 'spin' : ''} />
                    <span>Restore &amp; Sync Now</span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setShowPwForm((v) => !v)}
                    disabled={acctBusy}
                  >
                    Change Password
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={handleLogoutAccount}
                    disabled={acctBusy}
                  >
                    Sign Out
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={handleDeleteAccount}
                    disabled={acctBusy}
                    title="Delete account from directory"
                  >
                    <Trash2 size={13} />
                    <span>Delete Account</span>
                  </button>
                </div>
                {showPwForm && (
                  <div className="key-input-row" style={{ marginTop: 10 }}>
                    <input
                      type="password"
                      value={curPw}
                      onChange={(e) => setCurPw(e.target.value)}
                      placeholder="Current password"
                      autoComplete="current-password"
                    />
                    <input
                      type="password"
                      value={newPw}
                      onChange={(e) => setNewPw(e.target.value)}
                      placeholder="New password (6+ chars)"
                      autoComplete="new-password"
                    />
                    <button
                      type="button"
                      className="btn-accent btn-sm"
                      onClick={handleChangePassword}
                      disabled={acctBusy}
                    >
                      Update
                    </button>
                  </div>
                )}
              </>
            ) : (
              <div className="btn-row" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {onOpenLogin && (
                  <button type="button" className="btn-accent" onClick={onOpenLogin}>
                    <Cloud size={14} />
                    <span>Sign In / Create Account</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="settings-section">
            <div className="label-row">
              <label className="field-label" htmlFor="ls-api-key">
                <KeyRound size={13} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                Gemini API Key (Stored strictly on your device)
              </label>
              {settings?.hasApiKey && (
                <span className="key-badge">
                  Active ({settings.apiKeySource === 'env' ? 'env' : settings.apiKeyMasked})
                </span>
              )}
            </div>

            <div className="key-input-row">
              <input
                id="ls-api-key"
                type="password"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder={
                  settings?.hasApiKey
                    ? 'Saved — paste a new key only to replace it'
                    : 'Paste your Google AI Studio API key…'
                }
                autoComplete="off"
              />
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={handlePasteKey}
                title="Paste API key from clipboard"
              >
                <ClipboardPaste size={14} />
                Paste
              </button>
            </div>

            <div className="key-actions-row">
              {settings?.apiKeySource === 'saved' && (
                <button type="button" className="btn-ghost btn-xs" onClick={handleClearKey}>
                  Clear saved key
                </button>
              )}
              <a
                href="https://aistudio.google.com/apikey"
                target="_blank"
                rel="noreferrer"
                className="inline-link"
                style={{ marginLeft: 'auto' }}
              >
                Get free key ↗
              </a>
            </div>
          </div>

          <div className="field-row-2">
            <div>
              <label className="field-label">Gemini Model</label>
              <select value={model} onChange={(e) => setModel(e.target.value)}>
                {(settings?.models || []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label">Extra Translation Language</label>
              <select value={customLang} onChange={(e) => setCustomLang(e.target.value)}>
                {(settings?.languages || []).map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.name} ({l.nativeName})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="field-row-2">
            <div>
              <label className="field-label">Default Song Display Language</label>
              <select
                value={defaultLyricTrack}
                onChange={(e) => setDefaultLyricTrack(e.target.value)}
              >
                <option value="original">Original Lyrics</option>
                <option value="english">English</option>
                <option value="phonetic">Sounds Like (Phonetic)</option>
                {(settings?.languages || [])
                  .filter((l) => l.code !== 'en')
                  .map((l) => (
                    <option key={l.code} value={`lang:${l.code}`}>
                      {l.name} ({l.nativeName})
                    </option>
                  ))}
              </select>
            </div>
            <div>
              <label className="field-label">Auto-Translate Target Language</label>
              <select
                value={autoTranslateLang}
                onChange={(e) => setAutoTranslateLang(e.target.value)}
                disabled={!autoTranslateOnImport}
              >
                <option value="en">English</option>
                <option value="phonetic">Sounds Like (Phonetic)</option>
                {(settings?.languages || [])
                  .filter((l) => l.code !== 'en')
                  .map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.name} ({l.nativeName})
                    </option>
                  ))}
              </select>
            </div>
          </div>

          <div className="check-row" style={{ marginBottom: 10 }}>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={autoTranslateOnImport}
                onChange={(e) => setAutoTranslateOnImport(e.target.checked)}
              />
              <span>
                Optional: automatically translate every newly added song into the selected language
              </span>
            </label>
          </div>

          <div
            className="settings-section"
            style={{
              padding: '12px 14px',
              borderRadius: 12,
              background: 'rgba(255,255,255,0.035)',
              border: '1px solid rgba(255,255,255,0.09)',
              marginBottom: 12,
            }}
          >
            <div className="label-row" style={{ marginBottom: 6 }}>
              <label className="field-label" style={{ margin: 0 }}>
                Lyric Engine Upgrade Policy (v2.7.1)
              </label>
              {onOpenStats && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => {
                    onClose();
                    onOpenStats();
                  }}
                >
                  <RefreshCw size={12} /> Open Library Rescan Studio
                </button>
              )}
            </div>
            <select
              value={lyricsEnginePolicy}
              onChange={(e) => setLyricsEnginePolicy(e.target.value)}
            >
              <option value="new_only">
                New songs only (keep existing songs untouched until manual rescan)
              </option>
              <option value="auto_upgrade_outdated">
                Auto-upgrade outdated songs (free DB + Auto-Align when played)
              </option>
            </select>
            <label className="checkbox-label" style={{ marginTop: 8 }}>
              <input
                type="checkbox"
                checked={protectManualLyrics}
                onChange={(e) => setProtectManualLyrics(e.target.checked)}
              />
              <span>Protect manually edited &amp; Tap-Synced lyrics during rescans</span>
            </label>
          </div>

          <div className="field-row-2">
            <div>
              <label className="field-label">Subtitle Overlay Backdrop</label>
              <select
                value={subtitleBackdrop}
                onChange={(e) => setSubtitleBackdrop(e.target.value)}
              >
                <option value="none">Clean (Text shadow only)</option>
                <option value="subtle">Frosted Glass</option>
                <option value="solid">Solid Dark Pill</option>
              </select>
            </div>
            <div>
              <label className="field-label">Lyric Font Scale ({Math.round(fontScale * 100)}%)</label>
              <input
                type="range"
                min="0.75"
                max="1.5"
                step="0.05"
                value={fontScale}
                onChange={(e) => setFontScale(parseFloat(e.target.value))}
                style={{ width: '100%', marginTop: 10 }}
              />
            </div>
          </div>

          <div className="check-row">
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={useCoverPalette}
                onChange={(e) => setUseCoverPalette(e.target.checked)}
              />
              <span>Automatically blend album cover colors into the song&apos;s mood theme</span>
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={reducedMotion}
                onChange={(e) => setReducedMotion(e.target.checked)}
              />
              <span>Reduced background motion (disable floating particles)</span>
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={lowEndMode}
                onChange={(e) => setLowEndMode(e.target.checked)}
              />
              <span>
                <strong>Low-End PC Mode (Ultra-Light)</strong> — compact layout, disables all canvases, blurs, animations, visualizer, &amp; background CPU work so it runs smoothly on low-spec laptops
              </span>
            </label>
          </div>

          {/* Privacy-safe Backup, Phone LAN Remote & Self-Update */}
          <div className="field-row-2">
            <div className="settings-mini-box">
              <div className="shortcuts-title">Library Backup (No API key)</div>
              <div className="key-actions-row">
                <a href={api.backupUrl()} download className="btn-ghost btn-xs">
                  <Download size={13} /> Export JSON
                </a>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => restoreInputRef.current?.click()}
                >
                  <Upload size={13} /> Restore JSON
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  disabled={hydrateBusy}
                  onClick={handleHydrateMedia}
                  title="Download audio-only & cover photos for any YouTube tracks not cached yet"
                >
                  {hydrateBusy ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
                  {hydrateBusy ? 'Downloading…' : 'Cache YT Audio'}
                </button>
                <input
                  ref={restoreInputRef}
                  type="file"
                  accept="application/json,.json"
                  style={{ display: 'none' }}
                  onChange={handleRestoreFile}
                />
              </div>
            </div>

            <div className="settings-mini-box">
              <div className="shortcuts-title">GitHub Releases Updater</div>
              <div className="key-actions-row" style={{ flexWrap: 'wrap', gap: 6 }}>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  disabled={checkingUpd || installingUpd}
                  onClick={handleCheckUpdate}
                >
                  <RefreshCw size={12} className={checkingUpd ? 'spin' : ''} />
                  Check Updates
                </button>
                {updateInfo?.hasUpdate && updateInfo?.canSelfInstall && (
                  <button
                    type="button"
                    className="btn-accent btn-xs"
                    disabled={installingUpd || updateInfo?.downloadState?.status === 'downloading'}
                    onClick={handleInstallUpdate}
                  >
                    {installingUpd || updateInfo?.downloadState?.status === 'downloading' ? (
                      <Loader2 size={12} className="spin" />
                    ) : (
                      <Download size={12} />
                    )}
                    {installingUpd
                      ? 'Launching Installer…'
                      : updateInfo?.downloadState?.status === 'ready'
                        ? `Install Update ${updateInfo.latestTag} (Ready)`
                        : updateInfo?.downloadState?.status === 'downloading'
                          ? `Downloading ${Math.round((updateInfo.downloadState.progress || 0) * 100)}%`
                          : `Install ${updateInfo.latestTag}`}
                  </button>
                )}
                {updateInfo?.hasUpdate && (
                  <a
                    href={updateInfo.downloadUrl || updateInfo.releaseUrl}
                    target="_blank"
                    rel="noreferrer"
                    className={updateInfo?.canSelfInstall ? 'btn-ghost btn-xs' : 'btn-accent btn-xs'}
                    title={updateInfo.assetName || 'Download Windows release'}
                  >
                    Download {updateInfo.latestTag} <ExternalLink size={11} />
                  </a>
                )}
              </div>
              {updateInfo?.downloadState?.label && (
                <p className="studio-hint" style={{ margin: '6px 0 0', fontSize: 11, color: updateInfo.downloadState.status === 'ready' ? '#6ee7b7' : undefined }}>
                  {updateInfo.downloadState.label}
                </p>
              )}
              {updateInfo?.assetName && (
                <p className="studio-hint" style={{ margin: '6px 0 0', fontSize: 11 }}>
                  Package: <code>{updateInfo.assetName}</code>
                  {updateInfo.isGitDevRepo ? ' · Dev Git repo (use git pull)' : ' · Preserves data/'}
                </p>
              )}
            </div>
          </div>

          {/* Music Folder Auto-Save & Reader */}
          <div className="settings-mini-box">
            <div className="shortcuts-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <FolderOpen size={12} />
                Music Folder (Downloaded MP3s)
              </span>
              {syncInfo?.musicFolder?.ffmpegAvailable && (
                <span className="key-badge">FFmpeg MP3 Ready</span>
              )}
            </div>
            <p className="studio-hint" style={{ margin: '0 0 8px' }}>
              All downloaded &amp; synced songs are converted to <code>.mp3</code> and saved into{' '}
              <code>{settings?.resolvedMusicFolderDir || 'Music\\LyricStage'}</code>. Also reads matching MP3s you drop into <code>Music\</code>!
            </p>
            <div className="key-input-row" style={{ marginBottom: 8 }}>
              <input
                type="text"
                value={musicFolderDir}
                onChange={(e) => setMusicFolderDir(e.target.value)}
                placeholder={settings?.resolvedMusicFolderDir || 'Default: ~/Music/LyricStage'}
              />
              <label className="checkbox-label" style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={autoMirrorMusic}
                  onChange={(e) => setAutoMirrorMusic(e.target.checked)}
                />
                <span>Auto-save</span>
              </label>
            </div>
            <div className="key-actions-row" style={{ flexWrap: 'wrap', gap: 6 }}>
              <button type="button" className="btn-accent btn-xs" disabled={musicBusy} onClick={handleExportAllMusic}>
                {musicBusy ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
                Save All as MP3
              </button>
              <button type="button" className="btn-ghost btn-xs" disabled={musicBusy} onClick={handleScanMusicFolder}>
                <RefreshCw size={12} className={musicBusy ? 'spin' : ''} />
                Read / Link MP3s from Music
              </button>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => api.openMusicFolder().catch(() => {})}
              >
                <FolderOpen size={12} />
                Open Folder
              </button>
            </div>
          </div>

          {/* User-Owned Google Drive Sync (Local Synced Folder / Apps Script Web App) */}
          <div className="settings-mini-box">
            <div className="shortcuts-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <HardDrive size={12} />
                Your Google Drive Sync (Songs + Lyrics + MP3s)
              </span>
              {settings?.driveBackupEnabled && (
                <span className="key-badge">Connected</span>
              )}
            </div>
            <p className="studio-hint" style={{ margin: '0 0 8px' }}>
              Syncs your songs, lyrics &amp; full <strong>.mp3</strong> files to your own Google Drive folder. Use a local synced Drive folder on PC and/or deploy <code>docs/gdrive-backup-apps-script.gs</code> in your Google account for Android + PC Drive sync.
            </p>
            <input
              type="text"
              value={driveDir}
              onChange={(e) => setDriveDir(e.target.value)}
              placeholder="Local Google Drive folder (e.g. G:\My Drive\LyricStage)"
              style={{ width: '100%', marginBottom: 8 }}
            />
            <div className="field-row-2" style={{ marginBottom: 8 }}>
              <input
                type="text"
                value={driveUrl}
                onChange={(e) => setDriveUrl(e.target.value)}
                placeholder="Optional Apps Script Web App URL (https://script.google.com/...)"
              />
              <input
                type="password"
                value={driveToken}
                onChange={(e) => setDriveToken(e.target.value)}
                placeholder={
                  settings?.hasDriveBackupToken
                    ? `Saved (${settings.driveBackupTokenMasked})`
                    : 'Apps Script secret token'
                }
                autoComplete="off"
              />
            </div>
            <div className="key-actions-row" style={{ flexWrap: 'wrap', gap: 6 }}>
              <button
                type="button"
                className="btn-accent btn-xs"
                disabled={driveBusy}
                onClick={() => handleSaveDriveBackup(true)}
              >
                {driveBusy ? <Loader2 size={12} className="spin" /> : <HardDrive size={12} />}
                Enable &amp; Backup to Drive
              </button>
              {settings?.driveBackupEnabled && (
                <>
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    disabled={driveBusy}
                    onClick={handleSyncDriveNow}
                  >
                    <RefreshCw size={12} className={driveBusy ? 'spin' : ''} />
                    Sync / Read Drive
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    disabled={driveBusy}
                    onClick={() => handleSaveDriveBackup(false)}
                  >
                    Pause
                  </button>
                </>
              )}
              {settings?.driveBackupLastStatus && (
                <span className="studio-hint" style={{ margin: 0, marginLeft: 'auto' }}>
                  {settings.driveBackupLastStatus}
                </span>
              )}
            </div>
          </div>

          {/* Phone APK Pairing (First-use API key + MP3 + Cloud Config sync over Wi-Fi) */}
          <div className="settings-mini-box">
            <div className="shortcuts-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Smartphone size={12} />
              Android APK Pairing &amp; Direct Audio Sync ({!lanLoaded ? 'Checking Wi-Fi…' : lanActive ? 'Wi-Fi LAN Active' : 'Localhost only'})
            </div>
            <p className="studio-hint" style={{ margin: '0 0 8px' }}>
              Pair the Android APK on the same Wi-Fi to transfer your Gemini API key, cloud sync settings, library, Suno MP3s &amp; YouTube audio bidirectionally. Active Wi-Fi IP is selected first; in the phone app you can also tap <strong>Find PC on Wi-Fi</strong> (UDP :{discPort}).
              {lanLoaded && lanActive
                ? <> If your phone times out on a Public Wi-Fi network, run <code>Allow Windows Firewall (LAN Sync).bat</code> once (allows TCP {activePort} &amp; UDP {discPort}).</>
                : lanLoaded
                  ? <> Local Wi-Fi sync is currently disabled in this session. Restart LyricStage normally so your phone can connect.</>
                  : null}
            </p>
            {ifaceList.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                {ifaceList.map((iface) => {
                  const active = (selectedLanUrl || lanState?.lanUrls?.[0]) === iface.url;
                  return (
                    <button
                      key={iface.url}
                      type="button"
                      className={active ? 'btn-accent btn-xs' : 'btn-ghost btn-xs'}
                      onClick={() => setSelectedLanUrl(iface.url)}
                      title={`Use ${iface.name} (${iface.url}) as primary pairing address`}
                    >
                      <Wifi size={11} />
                      <span>{iface.name}:</span>
                      <code style={{ fontSize: 11 }}>{iface.address}:{activePort}</code>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="key-actions-row" style={{ flexWrap: 'wrap', gap: 8 }}>
              <button
                type="button"
                className="btn-accent btn-xs"
                disabled={pairBusy}
                onClick={() => handleStartPairing()}
              >
                {pairBusy ? <Loader2 size={12} className="spin" /> : <Wifi size={12} />}
                {pairing?.code ? 'New Pairing Code' : 'Start Phone Pairing'}
              </button>
              {pairing?.code && (
                <span
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 16,
                    fontWeight: 800,
                    letterSpacing: '0.2em',
                    padding: '2px 10px',
                    borderRadius: 8,
                    background: 'var(--accent-soft)',
                    color: 'var(--lit)',
                  }}
                >
                  {pairing.code}
                </span>
              )}
              {pairing?.deepLink && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => {
                    navigator.clipboard?.writeText(pairing.deepLink).catch(() => {});
                    setStatus({ ok: true, message: 'Copied multi-IP pairing link — paste it inside the Android app!' });
                  }}
                >
                  <Copy size={12} /> Copy Pair Link
                </button>
              )}
            </div>
            {pairing?.deepLink && (
              <div className="pair-qr-row">
                <img
                  src={qrToSvgDataUri(pairing.deepLink)}
                  alt="Scan with phone to pair"
                  width={96}
                  height={96}
                  className="pair-qr-img"
                />
                <div className="studio-hint" style={{ margin: 0 }}>
                  <strong>Quick Scan:</strong> Scan this QR code with your Android camera (or paste the pair link) — enters your PC Wi-Fi IP and 6-digit code automatically!
                </div>
              </div>
            )}
            <div style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid rgba(255,255,255,0.08)' }}>
              <div className="studio-hint" style={{ margin: '0 0 6px' }}>
                <Lock size={11} style={{ marginRight: 5, verticalAlign: '-1px' }} />
                <strong>Wi-Fi blocked / different network?</strong> Generate a PIN-encrypted setup code (AES-256-GCM) to pair Private GitHub Cloud &amp; Gemini key in one paste without direct LAN access:
              </div>
              <div className="key-actions-row" style={{ flexWrap: 'wrap', gap: 6 }}>
                <input
                  type="text"
                  value={setupPin}
                  onChange={(e) => setSetupPin(e.target.value)}
                  placeholder="PIN (optional, auto 6 digits)"
                  style={{ maxWidth: 190, fontSize: 12, padding: '4px 8px' }}
                />
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  disabled={setupBusy}
                  onClick={handleCreateSetupCode}
                >
                  {setupBusy ? <Loader2 size={12} className="spin" /> : <Lock size={12} />}
                  Generate Cloud Setup Code
                </button>
                {setupResult?.setupCode && (
                  <>
                    <span className="meta-pill meta-pill-good" style={{ fontFamily: 'var(--font-mono)' }}>
                      PIN: {setupResult.pin}
                    </span>
                    <button
                      type="button"
                      className="btn-accent btn-xs"
                      onClick={() => {
                        navigator.clipboard?.writeText(setupResult.setupCode).catch(() => {});
                        setStatus({ ok: true, message: `Copied encrypted setup code! Paste in Android with PIN ${setupResult.pin}.` });
                      }}
                    >
                      <Copy size={12} /> Copy Setup Code
                    </button>
                  </>
                )}
              </div>
            </div>
            {syncInfo?.pairedDevices?.length > 0 && (
              <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {syncInfo.pairedDevices.map((d) => (
                  <span key={d.deviceId} className="meta-pill meta-pill-neutral" style={{ gap: 6 }}>
                    {d.deviceName}
                    <button
                      type="button"
                      className="clear-x"
                      onClick={() => handleRevokeDevice(d.deviceId)}
                      title="Unpair device"
                    >
                      <Trash2 size={10} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Always-On Private GitHub Cloud Sync (JSON only — NO MP3s in Git!) */}
          <div className="settings-mini-box">
            <div className="shortcuts-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Cloud size={12} />
                Always-On Cloud Sync (Private GitHub Repo · No PC Needed)
              </span>
              {settings?.cloudSyncEnabled && (
                <span className="key-badge">Instant on every change</span>
              )}
            </div>
            <p className="studio-hint" style={{ margin: '0 0 8px' }}>
              Syncs songs, treated word-level lyrics, translations, playlists &amp; deletions as tiny JSON inside a <strong>strictly PRIVATE</strong> GitHub repo (public repos are blocked). <strong>MP3 files are never pushed to Git</strong> — Suno tracks auto-download on each device and custom MP3s sync over Wi-Fi.
            </p>
            <div className="field-row-2" style={{ marginBottom: 8 }}>
              <input
                type="text"
                value={cloudRepo}
                onChange={(e) => setCloudRepo(e.target.value)}
                placeholder="owner/lyricstage-sync (auto-created private)"
              />
              <input
                type="password"
                value={cloudToken}
                onChange={(e) => setCloudToken(e.target.value)}
                placeholder={
                  settings?.hasCloudToken
                    ? `Saved (${settings.cloudTokenMasked}) — paste to replace`
                    : 'GitHub PAT (repo scope)'
                }
                autoComplete="off"
              />
            </div>
            <div className="key-actions-row" style={{ flexWrap: 'wrap', gap: 6 }}>
              <button
                type="button"
                className="btn-accent btn-xs"
                disabled={cloudBusy || !cloudRepo.trim()}
                onClick={() => handleSaveCloudSync(true)}
              >
                {cloudBusy ? <Loader2 size={12} className="spin" /> : <Cloud size={12} />}
                Enable &amp; Sync
              </button>
              {settings?.cloudSyncEnabled && (
                <>
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    disabled={cloudBusy}
                    onClick={handleSyncCloudNow}
                  >
                    <RefreshCw size={12} className={cloudBusy ? 'spin' : ''} />
                    Sync Now
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    disabled={cloudBusy}
                    onClick={() => handleSaveCloudSync(false)}
                  >
                    Pause
                  </button>
                </>
              )}
              {settings?.cloudSyncLastStatus && (
                <span className="studio-hint" style={{ margin: 0, marginLeft: 'auto' }}>
                  {settings.cloudSyncLastStatus}
                </span>
              )}
            </div>
            {settings?.cloudSyncEnabled && settings?.hasApiKey && (
              <div className="key-input-row" style={{ marginTop: 8 }}>
                <input
                  type="password"
                  value={vaultPass}
                  onChange={(e) => setVaultPass(e.target.value)}
                  placeholder="Optional passphrase to back up encrypted Gemini key (vault.enc.json)…"
                  autoComplete="off"
                />
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  disabled={vaultBusy}
                  onClick={handleEncryptKeyVault}
                >
                  {vaultBusy ? <Loader2 size={12} className="spin" /> : <Lock size={12} />}
                  Encrypt Key
                </button>
              </div>
            )}
          </div>

          {/* Chrome / Edge / Brave Extension direct installer */}
          <div className="settings-mini-box">
            <div
              className="shortcuts-title"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Puzzle size={12} />
                Browser Extension (Chrome / Edge / Brave / Opera / Vivaldi)
              </span>
              {extInfo?.supported !== false && (
                <button
                  type="button"
                  className="btn-accent btn-xs"
                  disabled={extBusy}
                  onClick={handleInstallExtension}
                >
                  {extBusy ? 'Installing…' : extInfo?.installed ? 'Re-Install / Open in Browser' : 'Install in Browser'}
                </button>
              )}
            </div>
            <p className="studio-hint" style={{ margin: '6px 0 0' }}>
              Adds a floating <strong>Send to LyricStage</strong> button on YouTube &amp; Suno pages (like IDM).
              {extInfo?.registeredIn?.length > 0 && (
                <> Registered in <strong>{extInfo.registeredIn.join(', ')}</strong> (v{extInfo.version || 'latest'}).</>
              )}
            </p>
            <p className="studio-hint" style={{ margin: '4px 0 0' }}>
              Clicking <strong>Install in Browser</strong> writes the browser registry keys, copies the extension folder path to your clipboard, and opens your browser&apos;s Extensions page so you can drag <code>lyricstage-extension.crx</code> right in (or click <strong>Load unpacked</strong> → <code>Ctrl+V</code>).
            </p>
          </div>

          <div className="shortcuts-box">
            <div className="shortcuts-title">Keyboard Shortcuts</div>
            <div className="shortcuts-grid">
              <span><kbd>Ctrl K</kbd> Search &amp; Commands</span>
              <span><kbd>Space</kbd> Play / Pause</span>
              <span><kbd>←</kbd> <kbd>→</kbd> Seek ±5s</span>
              <span><kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> Orig / EN / Phonetic</span>
              <span><kbd>S</kbd> Stage / Subtitles</span>
              <span><kbd>E</kbd> Audio Studio / EQ</span>
              <span><kbd>V</kbd> Vocal Remover</span>
              <span><kbd>Q</kbd> Up-Next Queue</span>
              <span><kbd>A</kbd> <kbd>B</kbd> Loop Practice</span>
              <span><kbd>[</kbd> <kbd>]</kbd> Sync ±100ms</span>
              <span><kbd>T</kbd> Tap-to-Sync</span>
              <span><kbd>F</kbd> Fullscreen · <kbd>M</kbd> Mute</span>
            </div>
          </div>

          {status && (
            <div className={`alert-banner ${status.ok ? 'alert-good' : 'alert-error'}`}>
              {status.ok ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
              <span>{status.message}</span>
            </div>
          )}

          <div className="modal-foot">
            <button type="button" className="btn-ghost" onClick={onClose}>
              Close
            </button>
            <button
              type="button"
              className="btn-ghost"
              disabled={saving || testing}
              onClick={() => handleSave(true)}
            >
              {testing ? <Loader2 size={14} className="spin" /> : null}
              Save &amp; Test Key
            </button>
            <button
              type="button"
              className="btn-accent"
              disabled={saving || testing}
              onClick={() => handleSave(false)}
            >
              Save Settings
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
