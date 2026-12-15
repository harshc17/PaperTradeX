'use client';

import { useEffect, useState } from 'react';
import { KeyRound, X } from 'lucide-react';
import { useAuth } from '@/context/AuthContext';

export default function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
    const { changePassword } = useAuth();
    const [currentPassword, setCurrentPassword] = useState('');
    const [newPassword, setNewPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [error, setError] = useState('');
    const [success, setSuccess] = useState(false);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !busy) onClose();
        };
        window.addEventListener('keydown', closeOnEscape);
        return () => window.removeEventListener('keydown', closeOnEscape);
    }, [busy, onClose]);

    async function submit(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        setError('');
        if (newPassword !== confirmPassword) {
            setError('The new passwords do not match.');
            return;
        }
        setBusy(true);
        try {
            await changePassword(currentPassword, newPassword, confirmPassword);
            setCurrentPassword('');
            setNewPassword('');
            setConfirmPassword('');
            setSuccess(true);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Unable to change your password. Please try again.');
        } finally {
            setBusy(false);
        }
    }

    const inputClass = 'mt-1.5 min-h-12 w-full rounded-xl border border-line bg-surface-2 px-3.5 text-base text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/20';

    return (
        <div
            className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-3 sm:p-5"
            onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}
        >
            <section
                role="dialog"
                aria-modal="true"
                aria-labelledby="change-password-title"
                className="max-h-[min(90dvh,760px)] w-full max-w-md overflow-y-auto rounded-2xl border border-line bg-surface shadow-2xl"
            >
                <div className="flex items-start justify-between gap-4 border-b border-line p-5 sm:p-6">
                    <div className="flex min-w-0 items-start gap-3">
                        <span className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                            <KeyRound className="h-5 w-5" aria-hidden="true" />
                        </span>
                        <div>
                            <h2 id="change-password-title" className="text-lg font-semibold text-ink-heading">Change password</h2>
                            <p className="mt-1 text-sm leading-5 text-ink-muted">Verify your current password and choose a new one.</p>
                        </div>
                    </div>
                    <button type="button" aria-label="Close change password" onClick={onClose} disabled={busy} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-ink-muted hover:bg-surface-2 hover:text-ink disabled:opacity-50">
                        <X className="h-5 w-5" aria-hidden="true" />
                    </button>
                </div>

                {success ? (
                    <div className="space-y-5 p-5 sm:p-6">
                        <p role="status" className="rounded-xl border border-up/30 bg-up/10 px-4 py-3 text-sm leading-6 text-up">
                            Your password has been updated. Other signed-in sessions have been signed out.
                        </p>
                        <button type="button" onClick={onClose} className="min-h-12 w-full rounded-xl bg-primary px-4 py-3 font-semibold text-[var(--primary-ink)]">
                            Done
                        </button>
                    </div>
                ) : (
                    <form onSubmit={submit} className="space-y-4 p-5 sm:p-6">
                        <label className="block text-sm font-medium text-ink">
                            Current password
                            <input autoComplete="current-password" type="password" required value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} className={inputClass} />
                        </label>
                        <label className="block text-sm font-medium text-ink">
                            New password
                            <input autoComplete="new-password" type="password" required minLength={8} value={newPassword} onChange={event => setNewPassword(event.target.value)} className={inputClass} />
                        </label>
                        <label className="block text-sm font-medium text-ink">
                            Confirm new password
                            <input autoComplete="new-password" type="password" required minLength={8} value={confirmPassword} onChange={event => setConfirmPassword(event.target.value)} className={inputClass} />
                        </label>
                        <p className="text-xs leading-5 text-ink-faint">Use at least 8 characters with a letter and a number.</p>
                        {error && <p role="alert" className="rounded-xl border border-down/30 bg-down/10 px-3.5 py-3 text-sm leading-5 text-down">{error}</p>}
                        <button type="submit" disabled={busy} className="min-h-12 w-full rounded-xl bg-primary px-4 py-3 font-semibold text-[var(--primary-ink)] disabled:cursor-wait disabled:opacity-60">
                            {busy ? 'Updating password…' : 'Update password'}
                        </button>
                    </form>
                )}
            </section>
        </div>
    );
}

