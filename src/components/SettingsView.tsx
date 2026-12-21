import { useState, type FormEvent } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  LogOut,
  MailCheck,
  Moon,
  RefreshCw,
  Sun,
  Trash2,
} from 'lucide-react';
import { setAuthToken } from '../api';
import {
  changeAccountPassword,
  deleteCurrentAccount,
  DISPLAY_NAME_MAX,
  DISPLAY_NAME_MIN,
  formatFirebaseAuthError,
  refreshCurrentUser,
  resendVerificationEmail,
  updateAccountDisplayName,
} from '../firebase';
import type { DocumentItem, UsageSummary, User } from '../types';
import { EvaluationPanel } from './EvaluationPanel';

interface SettingsViewProps {
  user: User;
  darkMode: boolean;
  usage?: UsageSummary | null;
  documents: DocumentItem[];
  onToggleDarkMode: (nextDark: boolean) => void;
  onUserUpdated: (user: User) => void;
  onLogout: () => Promise<void>;
  onAccountDeleted: () => void;
  onOpenUploadModal: () => void;
  onNotify: (toast: {
    type: 'success' | 'error' | 'info';
    title: string;
    description?: string;
  }) => void;
}

export function SettingsView({
  user,
  darkMode,
  usage,
  documents,
  onToggleDarkMode,
  onUserUpdated,
  onLogout,
  onAccountDeleted,
  onOpenUploadModal,
  onNotify,
}: SettingsViewProps) {
  const [settingsSection, setSettingsSection] = useState<'general' | 'evaluation'>('general');
  const [displayName, setDisplayName] = useState(user.name);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);

  const [savingProfile, setSavingProfile] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [verifyingEmail, setVerifyingEmail] = useState(false);

  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deletingAccount, setDeletingAccount] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const handleSaveName = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setStatusMessage(null);
    setSavingProfile(true);
    try {
      const updated = await updateAccountDisplayName(displayName);
      onUserUpdated({
        id: updated.uid,
        name: updated.displayName || displayName.trim(),
        email: updated.email || user.email,
        emailVerified: updated.emailVerified,
      });
      setStatusMessage('Display name updated.');
      onNotify({ type: 'success', title: 'Display name updated' });
    } catch (err) {
      const msg = formatFirebaseAuthError(err);
      setError(msg);
      onNotify({ type: 'error', title: 'Update failed', description: msg });
    } finally {
      setSavingProfile(false);
    }
  };

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setStatusMessage(null);

    if (newPassword.length < 8 || newPassword.length > 128) {
      setError('New password must be between 8 and 128 characters.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setError('New passwords do not match.');
      return;
    }

    setSavingPassword(true);
    try {
      await changeAccountPassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setStatusMessage('Password updated successfully.');
      onNotify({ type: 'success', title: 'Password updated successfully' });
    } catch (err) {
      const msg = formatFirebaseAuthError(err);
      setError(msg);
      onNotify({ type: 'error', title: 'Password change failed', description: msg });
    } finally {
      setSavingPassword(false);
    }
  };

  const handleResendVerification = async () => {
    setError(null);
    setStatusMessage(null);
    setVerifyingEmail(true);
    try {
      await resendVerificationEmail();
      const msg = `Verification email sent to ${user.email}.`;
      setStatusMessage(msg);
      onNotify({ type: 'info', title: 'Verification email sent', description: msg });
    } catch (err) {
      setError(formatFirebaseAuthError(err));
    } finally {
      setVerifyingEmail(false);
    }
  };

  const handleRefreshVerification = async () => {
    setError(null);
    setStatusMessage(null);
    setVerifyingEmail(true);
    try {
      const refreshed = await refreshCurrentUser();
      if (refreshed) {
        const refreshedToken = await refreshed.getIdToken();
        setAuthToken(refreshedToken);
        onUserUpdated({
          id: refreshed.uid,
          name: refreshed.displayName || user.name,
          email: refreshed.email || user.email,
          emailVerified: refreshed.emailVerified,
        });
        setStatusMessage(
          refreshed.emailVerified
            ? 'Email verified and synced to cloud profile.'
            : 'Email is not verified yet. Open the link in your inbox first.'
        );
      }
    } catch (err) {
      setError(formatFirebaseAuthError(err));
    } finally {
      setVerifyingEmail(false);
    }
  };

  const handleDeleteAccount = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setDeletingAccount(true);
    try {
      await deleteCurrentAccount(deletePassword);
      onNotify({ type: 'info', title: 'Account deleted' });
      onAccountDeleted();
    } catch (err) {
      const msg = formatFirebaseAuthError(err);
      setError(msg);
      onNotify({ type: 'error', title: 'Could not delete account', description: msg });
    } finally {
      setDeletingAccount(false);
    }
  };

  return (
    <div
      className={`p-4 sm:p-8 mx-auto space-y-6 ${
        settingsSection === 'evaluation' ? 'max-w-5xl' : 'max-w-3xl'
      }`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-semibold text-slate-900 dark:text-slate-100">
            Settings
          </h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {settingsSection === 'evaluation'
              ? 'Benchmark RAG accuracy across 20 test questions and compare saved runs.'
              : 'Customize your workspace appearance and manage your account.'}
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg self-start sm:self-auto shrink-0">
          <button
            type="button"
            onClick={() => setSettingsSection('general')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              settingsSection === 'general'
                ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            General
          </button>
          <button
            type="button"
            onClick={() => setSettingsSection('evaluation')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              settingsSection === 'evaluation'
                ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            Evaluation
          </button>
        </div>
      </div>

      {settingsSection === 'evaluation' ? (
        user.emailVerified ? (
          <EvaluationPanel
            documents={documents}
            onOpenUploadModal={onOpenUploadModal}
            onNotify={onNotify}
          />
        ) : (
          <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-xs space-y-4">
            {error && (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-sm text-red-800 dark:text-red-200"
              >
                <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}
            {statusMessage && (
              <div
                role="status"
                className="flex items-start gap-2.5 rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 px-4 py-3 text-sm text-emerald-900 dark:text-emerald-200"
              >
                <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
                <span>{statusMessage}</span>
              </div>
            )}
            <div className="space-y-1.5">
              <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Verify your email to use Evaluation
              </h3>
              <p className="text-sm text-slate-600 dark:text-slate-400">
                Confirm <span className="font-medium text-slate-900 dark:text-slate-200">{user.email}</span> before running RAG evaluations or viewing saved evaluation runs.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={verifyingEmail}
                onClick={() => void handleResendVerification()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                {verifyingEmail && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>Resend verification email</span>
              </button>
              <button
                type="button"
                disabled={verifyingEmail}
                onClick={() => void handleRefreshVerification()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Refresh status</span>
              </button>
            </div>
          </section>
        )
      ) : (
        <>
          {error && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-sm text-red-800 dark:text-red-200"
            >
              <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {statusMessage && (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 px-4 py-3 text-sm text-emerald-900 dark:text-emerald-200"
            >
              <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
              <span>{statusMessage}</span>
            </div>
          )}

      {/* Appearance Section */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-xs space-y-4">
        <div>
          <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
            Appearance
          </h3>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Theme preferences are saved automatically across reloads and logins.
          </p>
        </div>

        <div className="flex items-center justify-between gap-4 pt-2 border-t border-slate-100 dark:border-slate-800">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 shrink-0">
              {darkMode ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
            </div>
            <div>
              <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
                Dark mode
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Switch between clean light cards and a dark navy workspace
              </div>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={darkMode}
            aria-label="Toggle dark mode"
            onClick={() => onToggleDarkMode(!darkMode)}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-slate-900 cursor-pointer ${
              darkMode ? 'bg-indigo-600' : 'bg-slate-300 dark:bg-slate-700'
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                darkMode ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>
      </section>

      {/* Usage Limits Section */}
      {usage && (
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-xs space-y-4">
          <div>
            <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              Usage
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Current activity against your hourly question and daily upload limits.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-slate-100 dark:border-slate-800">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-4">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Questions (past hour)
              </div>
              <div className="mt-1 font-mono text-lg font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                {usage.questions.used} / {usage.questions.limit}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-4">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Document uploads (past 24h)
              </div>
              <div className="mt-1 font-mono text-lg font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                {usage.uploads.used} / {usage.uploads.limit}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Profile & Security */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-xs space-y-6">
        <div className="border-b border-slate-100 dark:border-slate-800 pb-5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Account
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                {user.email} ·{' '}
                {user.emailVerified
                  ? 'Verified email'
                  : 'Pending email verification'}
              </p>
            </div>
            {user.emailVerified && (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 shrink-0">
                <MailCheck className="h-4 w-4" />
                <span>Verified</span>
              </span>
            )}
          </div>

          {!user.emailVerified && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={verifyingEmail}
                onClick={() => void handleResendVerification()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                {verifyingEmail && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>Resend verification email</span>
              </button>
              <button
                type="button"
                disabled={verifyingEmail}
                onClick={() => void handleRefreshVerification()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Refresh status</span>
              </button>
            </div>
          )}
        </div>

        {/* Display Name */}
        <form
          onSubmit={handleSaveName}
          className="border-b border-slate-100 dark:border-slate-800 pb-5 space-y-3"
        >
          <label
            htmlFor="settings-display-name"
            className="block text-sm font-medium text-slate-900 dark:text-slate-100"
          >
            Display name
          </label>
          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            <input
              id="settings-display-name"
              type="text"
              required
              minLength={DISPLAY_NAME_MIN}
              maxLength={DISPLAY_NAME_MAX}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-600 dark:focus:border-indigo-500 focus:bg-white dark:focus:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
            />
            <button
              type="submit"
              disabled={savingProfile}
              className="inline-flex items-center justify-center rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60 cursor-pointer whitespace-nowrap shrink-0"
            >
              {savingProfile ? 'Saving...' : 'Save name'}
            </button>
          </div>
        </form>

        {/* Change Password */}
        <form onSubmit={handleChangePassword} className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-sm font-medium text-slate-900 dark:text-slate-100">
              Change password
            </h4>
            <button
              type="button"
              onClick={() => setShowPasswords((prev) => !prev)}
              className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 cursor-pointer"
            >
              {showPasswords ? (
                <>
                  <EyeOff className="h-3.5 w-3.5" />
                  <span>Hide</span>
                </>
              ) : (
                <>
                  <Eye className="h-3.5 w-3.5" />
                  <span>Show</span>
                </>
              )}
            </button>
          </div>

          <div>
            <label
              htmlFor="settings-current-pw"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Current password
            </label>
            <input
              id="settings-current-pw"
              type={showPasswords ? 'text' : 'password'}
              required
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="settings-new-pw"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                New password
              </label>
              <input
                id="settings-new-pw"
                type={showPasswords ? 'text' : 'password'}
                required
                minLength={8}
                maxLength={128}
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Min 8 characters"
                className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
              />
            </div>
            <div>
              <label
                htmlFor="settings-confirm-pw"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Confirm new password
              </label>
              <input
                id="settings-confirm-pw"
                type={showPasswords ? 'text' : 'password'}
                required
                minLength={8}
                maxLength={128}
                autoComplete="new-password"
                value={confirmNewPassword}
                onChange={(e) => setConfirmNewPassword(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
              />
            </div>
          </div>

          <div className="pt-1 flex justify-end">
            <button
              type="submit"
              disabled={savingPassword}
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60 cursor-pointer whitespace-nowrap"
            >
              {savingPassword && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>Update password</span>
            </button>
          </div>
        </form>
      </section>

      {/* Session & Account Actions */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-xs space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Sign out
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Sign out of your StudyMate AI session on this browser.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void onLogout()}
            className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>Log out</span>
          </button>
        </div>

        <div className="pt-5 border-t border-slate-100 dark:border-slate-800 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-red-700 dark:text-red-400">
                Delete account
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Permanently remove your account credentials and sign out.
              </p>
            </div>
            {!showDeleteConfirm && (
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(true)}
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-red-200 dark:border-red-900/70 bg-red-50 dark:bg-red-950/30 px-4 py-2 text-xs font-medium text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-950/60 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Delete account</span>
              </button>
            )}
          </div>

          {showDeleteConfirm && (
            <form
              onSubmit={handleDeleteAccount}
              className="rounded-xl border border-red-200 dark:border-red-900/70 bg-red-50/70 dark:bg-red-950/30 p-4 space-y-3"
            >
              <p className="text-xs text-red-800 dark:text-red-200 leading-relaxed">
                This action permanently deletes your Firebase login account and cannot be undone. Enter your current password to confirm.
              </p>
              <input
                type="password"
                required
                autoComplete="current-password"
                value={deletePassword}
                onChange={(e) => setDeletePassword(e.target.value)}
                placeholder="Enter current password"
                className="w-full rounded-lg border border-red-300 dark:border-red-800 bg-white dark:bg-slate-900 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-red-500 focus:outline-none focus:ring-2 focus:ring-red-500/20"
              />
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={deletingAccount}
                  onClick={() => {
                    setShowDeleteConfirm(false);
                    setDeletePassword('');
                  }}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={deletingAccount || !deletePassword}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-60 cursor-pointer"
                >
                  {deletingAccount && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Confirm delete account</span>
                </button>
              </div>
            </form>
          )}
        </div>
      </section>
        </>
      )}
    </div>
  );
}
