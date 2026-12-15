'use client';

import { FormEvent, useEffect, useState } from 'react';
import { AlertTriangle, RotateCcw, Trash2, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';

type AccountAction = 'reset' | 'delete';

export default function AccountManagementDialog({ action, onClose }: { action: AccountAction; onClose: () => void }) {
    const router = useRouter();
    const { resetAccount, deleteAccount } = useAuth();
    const [confirmation, setConfirmation] = useState('');
    const [currentPassword, setCurrentPassword] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [resetComplete, setResetComplete] = useState(false);
    const isReset = action === 'reset';
    const confirmWord = isReset ? 'RESET' : 'DELETE';
    const title = isReset ? 'Reset your account?' : 'Delete your account?';
    const inputClass = 'mt-1.5 min-h-12 w-full rounded-xl border border-line bg-surface-2 px-3.5 text-base text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/20';

    useEffect(() => {
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !busy) onClose();
        };
        window.addEventListener('keydown', closeOnEscape);
        return () => window.removeEventListener('keydown', closeOnEscape);
    }, [busy, onClose]);

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        setError('');
        if (confirmation.trim().toUpperCase() !== confirmWord) {
            setError(`Type ${confirmWord} exactly to continue.`);
            return;
        }

        setBusy(true);
        try {
            if (isReset) {
                await resetAccount(confirmWord, currentPassword);
                setCurrentPassword('');
                setConfirmation('');
                setResetComplete(true);
            } else {
                await deleteAccount(confirmWord, currentPassword);
                router.replace('/login');
                router.refresh();
            }
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : `Unable to ${isReset ? 'reset' : 'delete'} your account. Please try again.`);
        } finally {
            setBusy(false);
        }
    }

    return (
        <div
            className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-3 sm:p-5"
            onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}
        >
            <section role="dialog" aria-modal="true" aria-labelledby="account-action-title"
                className="max-h-[min(90dvh,760px)] w-full max-w-md overflow-y-auto rounded-2xl border border-line bg-surface shadow-2xl">
                <div className="flex items-start justify-between gap-4 border-b border-line p-5 sm:p-6">
                    <div className="flex min-w-0 items-start gap-3">
                        <span className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${isReset ? 'bg-amber-500/10 text-amber-500' : 'bg-down/10 text-down'}`}>
                            {isReset ? <RotateCcw className="h-5 w-5" aria-hidden="true" /> : <Trash2 className="h-5 w-5" aria-hidden="true" />}
                        </span>
                        <div>
                            <h2 id="account-action-title" className="text-lg font-semibold text-ink-heading">{resetComplete ? 'Account reset complete' : title}</h2>
                            <p className="mt-1 text-sm leading-5 text-ink-muted">
                                {resetComplete ? 'Your paper-trading account has been cleared.' : 'Are you sure? This action affects your PaperTradeX account.'}
                            </p>
                        </div>
                    </div>
                    <button type="button" aria-label="Close" onClick={onClose} disabled={busy}
                        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-ink-muted hover:bg-surface-2 hover:text-ink disabled:opacity-50">
                        <X className="h-5 w-5" aria-hidden="true" />
                    </button>
                </div>

                {resetComplete ? (
                    <div className="space-y-5 p-5 sm:p-6">
                        <p role="status" className="rounded-xl border border-up/30 bg-up/10 px-4 py-3 text-sm leading-6 text-up">
                            Holdings, orders, trades, and challenge records were cleared. Your available balance is now ₹1,00,000.
                        </p>
                        <button type="button" onClick={() => window.location.assign('/dashboard')}
                            className="min-h-12 w-full rounded-xl bg-primary px-4 py-3 font-semibold text-[var(--primary-ink)]">
                            Go to dashboard
                        </button>
                    </div>
                ) : (
                    <form onSubmit={submit} className="space-y-4 p-5 sm:p-6">
                        <div className={`rounded-xl border px-4 py-3 ${isReset ? 'border-amber-500/30 bg-amber-500/10' : 'border-down/30 bg-down/10'}`}>
                            <div className="flex items-start gap-2.5">
                                <AlertTriangle className={`mt-0.5 h-4 w-4 shrink-0 ${isReset ? 'text-amber-500' : 'text-down'}`} aria-hidden="true" />
                                <p className="text-sm leading-5 text-ink">
                                    {isReset
                                        ? 'All holdings, orders, completed trades, and weekly challenge records will be cleared. Your balance will return to ₹1,00,000.'
                                        : 'Your account and its holdings, orders, trades, and challenge records will be permanently deleted. This cannot be undone.'}
                                </p>
                            </div>
                        </div>

                        <label className="block text-sm font-medium text-ink">
                            Current password
                            <input autoComplete="current-password" type="password" value={currentPassword}
                                onChange={event => setCurrentPassword(event.target.value)} className={inputClass}
                                placeholder="Leave blank if you use Google sign-in" />
                        </label>
                        <p className="-mt-2 text-xs leading-5 text-ink-faint">Password accounts must confirm their current password. Google sign-in accounts can leave this blank.</p>

                        <label className="block text-sm font-medium text-ink">
                            Type <span className="font-bold text-ink-heading">{confirmWord}</span> to confirm
                            <input autoComplete="off" autoCapitalize="characters" value={confirmation}
                                onChange={event => setConfirmation(event.target.value)} className={inputClass}
                                aria-label={`Type ${confirmWord} to confirm`} />
                        </label>

                        {error && <p role="alert" className="rounded-xl border border-down/30 bg-down/10 px-3.5 py-3 text-sm leading-5 text-down">{error}</p>}
                        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                            <button type="button" onClick={onClose} disabled={busy}
                                className="min-h-12 rounded-xl border border-line px-4 py-3 font-semibold text-ink-muted hover:bg-surface-2 disabled:opacity-60">
                                Cancel
                            </button>
                            <button type="submit" disabled={busy || confirmation.trim().toUpperCase() !== confirmWord}
                                className={`min-h-12 rounded-xl px-4 py-3 font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50 ${isReset ? 'bg-amber-600 hover:bg-amber-700' : 'bg-down hover:brightness-110'}`}>
                                {busy ? (isReset ? 'Resetting…' : 'Deleting…') : (isReset ? 'Reset account' : 'Delete permanently')}
                            </button>
                        </div>
                    </form>
                )}
            </section>
        </div>
    );
}

