'use client';
import { apiFetch as fetch } from '@/lib/backend';

import { createContext, useContext, useState, useEffect, ReactNode, useCallback } from 'react';
import { API_URL as API } from '@/lib/config';

interface User {
    id: number;
    name: string;
    email: string;
    role: string;
    balance: number;
}

interface AuthContextType {
    user: User | null;
    token: string | null;
    balance: number;
    loading: boolean;
    login: (email: string, password: string) => Promise<void>;
    changePassword: (currentPassword: string, newPassword: string, confirmPassword: string) => Promise<void>;
    resetAccount: (confirmation: string, currentPassword: string) => Promise<void>;
    deleteAccount: (confirmation: string, currentPassword: string) => Promise<void>;
    loginWithGoogle: (credential: string, challenge: string) => Promise<void>;
    register: (name: string, email: string, password: string) => Promise<void>;
    verifySignup: (email: string, code: string) => Promise<void>;
    logout: () => void;
    refreshBalance: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
    const [user, setUser] = useState<User | null>(null);
    const [token, setToken] = useState<string | null>(null);
    const [balance, setBalance] = useState<number>(0);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        const storedToken = localStorage.getItem('ptx_token');
        const storedUser = localStorage.getItem('ptx_user');
        if (storedToken && storedUser) {
            try {
                const parsedUser = JSON.parse(storedUser);
                setToken(storedToken);
                setUser(parsedUser);
                setBalance(parsedUser.balance || 0);
            } catch {
                localStorage.removeItem('ptx_token');
                localStorage.removeItem('ptx_user');
            }
        }
        setLoading(false);
    }, []);

    const refreshBalance = useCallback(async () => {
        const t = localStorage.getItem('ptx_token');
        if (!t) return;
        try {
            const res = await fetch(`${API}/api/portfolio`, {
                headers: { Authorization: `Bearer ${t}` }
            });
            if (res.status === 401 || res.status === 403) {
                logout();
                return;
            }
            if (res.ok) {
                const data = await res.json();
                setBalance(data.balance ?? 0);
                // Update stored user balance
                const storedUser = localStorage.getItem('ptx_user');
                if (storedUser) {
                    const u = JSON.parse(storedUser);
                    u.balance = data.balance;
                    localStorage.setItem('ptx_user', JSON.stringify(u));
                }
            }
        } catch (e) {
            // silent
        }
    }, []);

    const loginWithGoogle = async (credential: string, challenge: string) => {
        const res = await fetch(`${API}/api/auth/google`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ credential, challenge }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Google login failed');
        localStorage.setItem('ptx_token', data.token);
        localStorage.setItem('ptx_user', JSON.stringify(data.user));
        localStorage.setItem('token', data.token);
        setToken(data.token);
        setUser(data.user);
        setBalance(data.user.balance ?? 0);
    };

    const login = async (email: string, password: string) => {
        const res = await fetch(`${API}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Login failed');
        localStorage.setItem('ptx_token', data.token);
        localStorage.setItem('ptx_user', JSON.stringify(data.user));
        // legacy key for TradingPanel compatibility
        localStorage.setItem('token', data.token);
        setToken(data.token);
        setUser(data.user);
        setBalance(data.user.balance ?? 0);
    };

    const changePassword = async (currentPassword: string, newPassword: string, confirmPassword: string) => {
        const activeToken = token || localStorage.getItem('ptx_token') || localStorage.getItem('token');
        if (!activeToken) throw new Error('Your session has expired. Sign in again.');
        const res = await fetch(`${API}/api/change-password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${activeToken}` },
            body: JSON.stringify({ currentPassword, newPassword, confirmPassword }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Unable to change your password.');
        localStorage.setItem('ptx_token', data.token);
        localStorage.setItem('ptx_user', JSON.stringify(data.user));
        localStorage.setItem('token', data.token);
        setToken(data.token);
        setUser(data.user);
        setBalance(data.user.balance ?? 0);
    };

    const resetAccount = async (confirmation: string, currentPassword: string) => {
        const activeToken = token || localStorage.getItem('ptx_token') || localStorage.getItem('token');
        if (!activeToken) throw new Error('Your session has expired. Sign in again.');
        const res = await fetch(`${API}/api/account/reset`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${activeToken}` },
            body: JSON.stringify({ confirmation, currentPassword }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Unable to reset your account.');
        localStorage.setItem('ptx_token', data.token);
        localStorage.setItem('ptx_user', JSON.stringify(data.user));
        localStorage.setItem('token', data.token);
        setToken(data.token);
        setUser(data.user);
        setBalance(data.user.balance ?? 100000);
    };

    const deleteAccount = async (confirmation: string, currentPassword: string) => {
        const activeToken = token || localStorage.getItem('ptx_token') || localStorage.getItem('token');
        if (!activeToken) throw new Error('Your session has expired. Sign in again.');
        const res = await fetch(`${API}/api/account`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${activeToken}` },
            body: JSON.stringify({ confirmation, currentPassword }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Unable to delete your account.');
        logout();
    };

    const register = async (name: string, email: string, password: string) => {
        const res = await fetch(`${API}/api/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, email, password })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Registration failed');
    };

    const verifySignup = async (email: string, code: string) => {
        const res = await fetch(`${API}/api/verify-signup-otp`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, code }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Verification failed');
        localStorage.setItem('ptx_token', data.token);
        localStorage.setItem('ptx_user', JSON.stringify(data.user));
        localStorage.setItem('token', data.token);
        setToken(data.token);
        setUser(data.user);
        setBalance(data.user.balance ?? 100000);
    };

    const logout = () => {
        localStorage.removeItem('ptx_token');
        localStorage.removeItem('ptx_user');
        localStorage.removeItem('token');
        localStorage.removeItem('user');
        setToken(null);
        setUser(null);
        setBalance(0);
    };

    return (
        <AuthContext.Provider value={{ user, token, balance, loading, login, changePassword, resetAccount, deleteAccount, loginWithGoogle, register, verifySignup, logout, refreshBalance }}>
            {children}
        </AuthContext.Provider>
    );
}

export function useAuth() {
    const ctx = useContext(AuthContext);
    if (!ctx) throw new Error('useAuth must be used within AuthProvider');
    return ctx;
}

