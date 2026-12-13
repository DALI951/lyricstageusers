import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Loader2,
  Lock,
  Mail,
  Music2,
  ShieldCheck,
  User,
  X,
} from 'lucide-react';
import { api } from '../lib/api.js';

export default function LoginGate({
  open,
  authStatus,
  syncEvent,
  canDismiss = true,
  onClose,
  onSignedIn,
}) {
  const [mode, setMode] = useState('login'); // 'login' | 'register'
  const [email, setEmail] = useState(authStatus?.account?.email || '');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');

  useEffect(() => {
    if (!open) return;
    if (authStatus?.account?.email) setEmail(authStatus.account.email);
    setError('');
    setInfo('');
    setPassword('');
    setConfirmPassword('');
  }, [open, authStatus?.account?.email]);

  useEffect(() => {
    if (!open || !syncEvent) return;
    if (syncEvent.phase === 'syncing') {
      setBusy(false);
      setError('');
      setInfo(syncEvent.message || 'Pulling your songs & links from your cloud...');
    } else if (syncEvent.phase === 'ready') {
      setBusy(false);
      setError('');
      setInfo(syncEvent.message || 'Everything is synced and ready!');
    } else if (syncEvent.phase === 'error') {
      setBusy(false);
      setError(syncEvent.error || 'Sync failed.');
    }
  }, [open, syncEvent]);

  if (!open) return null;

  const isSyncing = syncEvent?.phase === 'syncing';
  const isReady = syncEvent?.phase === 'ready';
  const dirReady = authStatus?.directoryConfigured !== false;

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setInfo('');

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setError('Please enter a valid email address.');
      return;
    }
    if (password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    if (mode === 'register' && password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setBusy(true);
    try {
      const res =
        mode === 'register'
          ? await api.registerAccount({
              email: cleanEmail,
              password,
              displayName: displayName.trim(),
            })
          : await api.loginWithAccount({
              email: cleanEmail,
              password,
            });
      if (res?.ok) {
        setInfo(
          mode === 'register'
            ? 'Account created! Your Google Drive, GitHub & API key links are now encrypted under your email.'
            : 'Signed in! Restoring your Google Drive / GitHub links and pulling your library...'
        );
        onSignedIn?.(res);
      }
    } catch (err) {
      setError(err?.message || (mode === 'register' ? 'Could not create account.' : 'Sign-in failed.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-gate-backdrop" role="dialog" aria-modal="true" aria-label="LyricStage Account">
      <div className="login-gate-card">
        {canDismiss && !isSyncing && (
          <button
            type="button"
            className="login-gate-close"
            onClick={onClose}
            aria-label="Close sign in"
          >
            <X size={18} />
          </button>
        )}

        <div className="login-gate-brand">
          <div className="login-gate-logo">
            <Music2 size={24} />
          </div>
          <div>
            <h2>{mode === 'register' ? 'Create LyricStage Account' : 'Sign in to LyricStage'}</h2>
            <p className="login-gate-sub">
              Your Google Drive, GitHub &amp; Gemini links are encrypted end-to-end with your password so any PC or Android device pulls your library directly.
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          <button
            type="button"
            className={mode === 'login' ? 'btn-accent btn-sm' : 'btn-ghost btn-sm'}
            style={{ flex: 1 }}
            onClick={() => {
              setMode('login');
              setError('');
              setInfo('');
            }}
            disabled={busy || isSyncing}
          >
            Sign In
          </button>
          <button
            type="button"
            className={mode === 'register' ? 'btn-accent btn-sm' : 'btn-ghost btn-sm'}
            style={{ flex: 1 }}
            onClick={() => {
              setMode('register');
              setError('');
              setInfo('');
            }}
            disabled={busy || isSyncing}
          >
            Create Account
          </button>
        </div>

        {!dirReady && (
          <div className="login-gate-alert info" style={{ marginBottom: 12 }}>
            <ShieldCheck size={16} />
            <span>
              Cloud account directory is not configured in this build yet. Continue offline and connect your own Google Drive, GitHub, or LAN sync in Settings.
            </span>
          </div>
        )}

        {error && (
          <div className="login-gate-alert error" role="alert">
            <span>{error}</span>
          </div>
        )}

        {(info || isSyncing || isReady) && (
          <div className={`login-gate-alert ${isReady ? 'good' : 'info'}`}>
            {isSyncing ? <Loader2 size={16} className="spin" /> : <CheckCircle2 size={16} />}
            <span>{info}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="login-gate-form">
          {mode === 'register' && (
            <label className="login-field">
              <span>
                <User size={13} /> Display Name (optional)
              </span>
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Your name"
                autoComplete="name"
              />
            </label>
          )}

          <label className="login-field">
            <span>
              <Mail size={13} /> Email
            </span>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
              required
            />
          </label>

          <label className="login-field">
            <span>
              <Lock size={13} /> Password {mode === 'register' ? '(min 6 chars — encrypts your links)' : ''}
            </span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              required
            />
          </label>

          {mode === 'register' && (
            <label className="login-field">
              <span>
                <Lock size={13} /> Confirm Password
              </span>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="••••••••"
                autoComplete="new-password"
                required
              />
            </label>
          )}

          <button
            type="submit"
            className="btn-accent login-submit-btn"
            disabled={busy || isSyncing || !dirReady}
          >
            {busy || isSyncing ? <Loader2 size={16} className="spin" /> : <ShieldCheck size={16} />}
            <span>
              {busy
                ? mode === 'register'
                  ? 'Encrypting & creating account...'
                  : 'Signing in & unlocking links...'
                : mode === 'register'
                  ? 'Create Account & Encrypt Links'
                  : 'Sign In & Sync My Library'}
            </span>
          </button>
        </form>

        <div className="login-gate-footer">
          <span className="studio-hint" style={{ margin: 0, fontSize: 11.5 }}>
            AES-256-GCM encrypted client-side · Zero songs or MP3s stored on our directory
          </span>
          {canDismiss && !isSyncing && (
            <button type="button" className="btn-ghost btn-xs" onClick={onClose}>
              Continue Offline
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
