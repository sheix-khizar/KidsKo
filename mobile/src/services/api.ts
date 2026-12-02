import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { getApiUrl, setCustomApiUrl } from './config';
import { clearPin } from './pinService';
import { getLocalStudentAvatar, saveLocalStudentAvatar, removeLocalStudentAvatar } from '../utils/avatars';

import { configureBilling } from './billing';

const TOKEN_KEY = 'kidsko_access_token';
const REFRESH_TOKEN_KEY = 'kidsko_refresh_token';
const USER_ID_KEY = 'kidsko_user_id';
const EMAIL_KEY = 'kidsko_user_email';
const LAST_ACTIVE_KEY = 'kidsko_last_active_at';
export const INACTIVITY_LIMIT_MS = 90 * 24 * 60 * 60 * 1000; // 3 months (90 days)

// ---- Global session-expiry callback ----
// Set by App.tsx so any failed token refresh triggers an app-wide logout
let _onSessionExpired: (() => void) | null = null;
export function setSessionExpiredHandler(handler: () => void) {
  _onSessionExpired = handler;
}
export function triggerSessionExpired() {
  if (_onSessionExpired) _onSessionExpired();
}

// ---- Token storage helpers ----
export async function saveToken(
  token: string,
  userId?: string,
  email?: string,
  refreshToken?: string
) {
  await SecureStore.setItemAsync(TOKEN_KEY, token);
  if (refreshToken) {
    await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, refreshToken);
  }
  if (userId) {
    await SecureStore.setItemAsync(USER_ID_KEY, userId);
    configureBilling(userId);
  }
  if (email) {
    await SecureStore.setItemAsync(EMAIL_KEY, email);
  }
  await touchLastActive();
}

export async function touchLastActive(): Promise<void> {
  try {
    await SecureStore.setItemAsync(LAST_ACTIVE_KEY, String(Date.now()));
  } catch { }
}

export async function isInactivityExpired(): Promise<boolean> {
  try {
    const raw = await SecureStore.getItemAsync(LAST_ACTIVE_KEY);
    if (!raw) {
      // First upgrade/launch with tracking enabled: start the 90-day window now
      await touchLastActive();
      return false;
    }
    const lastMs = Number(raw);
    if (!Number.isFinite(lastMs) || lastMs <= 0) {
      await touchLastActive();
      return false;
    }
    return Date.now() - lastMs > INACTIVITY_LIMIT_MS;
  } catch {
    return false;
  }
}

export async function getCurrentUserEmail(): Promise<string | null> {
  const cached = await SecureStore.getItemAsync(EMAIL_KEY);
  if (cached && cached.trim()) return cached.trim();
  // Fallback: Query backend /api/auth/me to fetch email if signed in before email tracking
  try {
    const token = await getValidToken();
    if (!token) return null;
    const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    }, 4000);
    if (res.ok) {
      const data = await res.json();
      if (data?.email) {
        await SecureStore.setItemAsync(EMAIL_KEY, data.email);
        return data.email;
      }
    }
  } catch { }
  return null;
}

export async function getSavedUserId(): Promise<string | null> {
  return SecureStore.getItemAsync(USER_ID_KEY);
}

export async function getToken(): Promise<string | null> {
  return SecureStore.getItemAsync(TOKEN_KEY);
}

export async function getRefreshToken(): Promise<string | null> {
  return SecureStore.getItemAsync(REFRESH_TOKEN_KEY);
}

export async function clearToken() {
  await SecureStore.deleteItemAsync(TOKEN_KEY);
  await SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY);
  await SecureStore.deleteItemAsync(USER_ID_KEY);
  await SecureStore.deleteItemAsync(EMAIL_KEY);
  try {
    await SecureStore.deleteItemAsync(LAST_ACTIVE_KEY);
  } catch { }
  try {
    await clearPin();
  } catch { }
}

function getJwtExpSeconds(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const decoded = typeof atob === 'function' ? atob(padded) : '';
    if (!decoded) return null;
    const payload = JSON.parse(decoded);
    return typeof payload?.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

function isTokenExpiringSoon(token: string, bufferSec = 120): boolean {
  const exp = getJwtExpSeconds(token);
  if (!exp) return false;
  return Date.now() / 1000 >= exp - bufferSec;
}

export type RefreshResult = 'ok' | 'invalid' | 'transient';

// In-flight refresh deduplication lock
let refreshInFlight: Promise<RefreshResult> | null = null;

// Automatically renews expired 1-hour access token using the stored refresh token
export async function refreshSessionDetailed(): Promise<RefreshResult> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async (): Promise<RefreshResult> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35000);
    try {
      const refreshToken = await getRefreshToken();
      if (!refreshToken) return 'invalid';

      const res = await fetch(`${getApiUrl()}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
        signal: controller.signal,
      });

      if (res.status === 400 || res.status === 401) {
        return 'invalid';
      }
      if (!res.ok) {
        // 5xx / 429 / cold-start hiccup — keep stored refresh token intact
        return 'transient';
      }

      const data = await res.json();
      if (data.session?.access_token) {
        await SecureStore.setItemAsync(TOKEN_KEY, data.session.access_token);
        if (data.session.refresh_token) {
          await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, data.session.refresh_token);
        }
        await touchLastActive();
        return 'ok';
      }
      return 'transient';
    } catch {
      // Network error or timeout — do NOT treat as revoked session
      return 'transient';
    } finally {
      clearTimeout(timer);
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

export async function refreshSession(): Promise<boolean> {
  return (await refreshSessionDetailed()) === 'ok';
}

export async function getValidToken(): Promise<string | null> {
  const rawToken = await getToken();
  if (!rawToken) return null;
  if (isTokenExpiringSoon(rawToken)) {
    const res = await refreshSessionDetailed();
    if (res === 'ok') {
      return await getToken();
    }
    if (res === 'invalid') {
      await clearToken();
      triggerSessionExpired();
      return null;
    }
  }
  return rawToken;
}

// Helper: fetch with timeout, automatic token refresh on 401, and emulator fallback
export async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 20000,
  isRetry = false
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });

    // Automatic transparent token refresh on HTTP 401 (excluding auth routes)
    if (
      res.status === 401 &&
      !isRetry &&
      !url.includes('/api/auth/login') &&
      !url.includes('/api/auth/register') &&
      !url.includes('/api/auth/verify-otp') &&
      !url.includes('/api/auth/refresh') &&
      !url.includes('/api/auth/forgot-password') &&
      !url.includes('/api/auth/reset-password')
    ) {
      const refreshResult = await refreshSessionDetailed();
      if (refreshResult === 'ok') {
        const freshToken = await getToken();
        const updatedHeaders = {
          ...(options.headers || {}),
          Authorization: `Bearer ${freshToken}`,
        };
        return fetchWithTimeout(url, { ...options, headers: updatedHeaders }, timeoutMs, true);
      }
      if (refreshResult === 'invalid') {
        // Refresh token genuinely invalid/revoked — clear session and redirect to Login
        await clearToken();
        triggerSessionExpired();
      }
    }

    return res;
  } catch (err: any) {
    if (Platform.OS === 'android' && !url.includes('10.0.2.2')) {
      const fallbackUrl = url.replace(/http:\/\/[0-9.]+(:3003.*)/, 'http://10.0.2.2$1');
      if (fallbackUrl !== url) {
        try {
          const fallbackRes = await fetch(fallbackUrl, options);
          if (fallbackRes.ok) {
            // Persist the working host immediately so subsequent calls don't stall
            setCustomApiUrl('http://10.0.2.2:3003').catch(() => { });
          }
          return fallbackRes;
        } catch { }
      }
    }
    if (err?.name === 'AbortError' || err?.message?.includes('aborted')) {
      throw new Error(`Connection timed out (${Math.round(timeoutMs / 1000)}s). Please check server IP.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---- Auth endpoints ----
export async function register(email: string, password: string) {
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Registration failed');
  return data as {
    userId: string;
    email: string;
    needsVerification: boolean;
    session?: { access_token: string; refresh_token: string };
  };
}

export async function verifyOtp(email: string, token: string, type: 'signup' | 'recovery' = 'signup') {
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/verify-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, token, type }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Verification failed');
  return data as {
    userId: string;
    session: { access_token: string; refresh_token: string };
    message: string;
  };
}

export async function resendOtp(email: string, type: 'signup' | 'recovery' = 'signup') {
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/resend-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, type }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to resend code');
  return data as { message: string };
}

export async function forgotPassword(email: string) {
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to send password reset code');
  return data as { message: string };
}

export async function resetPasswordWithOtp(email: string, token: string, newPassword: string) {
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, token, newPassword }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to reset password');
  return data as { success: boolean; message: string };
}

export async function login(email: string, password: string) {
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Login failed');
  return data as {
    userId: string;
    session: { access_token: string; refresh_token: string };
  };
}

// ---- Student endpoints (require a token) ----
export type ApiStudent = { id: string; student_name: string; avatar?: string | null };

export async function createStudent(studentName: string, avatar?: string) {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/students`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ student_name: studentName, avatar }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not create student');
  const created = data.student as ApiStudent;
  const resolvedAvatar = created.avatar || avatar || 'girl';
  if (created?.id) {
    await saveLocalStudentAvatar(created.id, resolvedAvatar);
  }
  return { ...created, avatar: resolvedAvatar };
}

export async function updateStudent(
  studentId: string,
  studentNameOrUpdates: string | { student_name?: string; avatar?: string }
) {
  const payload =
    typeof studentNameOrUpdates === 'string'
      ? { student_name: studentNameOrUpdates }
      : studentNameOrUpdates;
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/students/${studentId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not update student');
  const updated = data.student as ApiStudent;
  const resolvedAvatar = updated.avatar || payload.avatar || (await getLocalStudentAvatar(studentId));
  if (resolvedAvatar) {
    await saveLocalStudentAvatar(studentId, resolvedAvatar);
  }
  return { ...updated, avatar: resolvedAvatar };
}

export async function getStudents(timeoutMs = 35000) {
  const token = await getValidToken();
  const res = await fetchWithTimeout(
    `${getApiUrl()}/api/students`,
    {
      headers: { Authorization: `Bearer ${token}` },
    },
    timeoutMs
  );
  const data = await res.json();
  if (!res.ok) {
    const err: any = new Error(data.error || 'Could not load students');
    err.status = res.status;
    throw err;
  }
  const rawList = (data.students || []) as ApiStudent[];
  const enriched = await Promise.all(
    rawList.map(async (st) => {
      const serverAvatar = st.avatar;
      if (serverAvatar) {
        await saveLocalStudentAvatar(st.id, serverAvatar);
        return st;
      }
      const localAvatar = await getLocalStudentAvatar(st.id);
      return localAvatar ? { ...st, avatar: localAvatar } : st;
    })
  );
  return enriched;
}

export async function getTranscript(studentId: string) {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/transcript/${studentId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not load transcript');
  return data as {
    studentName: string;
    messages: { role: string; content: string; message_type: string; created_at: string }[];
  };
}

export type ChatThreadSummary = {
  id: string;
  title: string;
  updatedAt: string;
  message_count?: number;
};

export async function getChatThreads(studentId: string): Promise<ChatThreadSummary[]> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/chat/threads?studentId=${studentId}&limit=30`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not load threads');
  return (data.threads || []) as ChatThreadSummary[];
}

// ---- Student Memory endpoints (Stage 10 / Step 4.5 mobile half) ----
export type StudentMemoryData = {
  studentId: string;
  studentName?: string;
  preferredName: string | null;
  facts: string[];
  enabled: boolean;
};

export async function getStudentMemory(studentId: string): Promise<StudentMemoryData> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/students/${studentId}/memory`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not load student memory');
  return data as StudentMemoryData;
}

export async function updateStudentMemory(
  studentId: string,
  updates: { enabled?: boolean; preferredName?: string | null; facts?: string[] }
): Promise<StudentMemoryData> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/students/${studentId}/memory`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(updates),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not update student memory');
  return data as StudentMemoryData;
}

export async function clearStudentMemory(studentId: string): Promise<{ success: boolean; studentId: string }> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/students/${studentId}/memory`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not clear student memory');
  return data as { success: boolean; studentId: string };
}

// Category 2 Phase 1: Delete child profile permanently
export async function deleteStudent(studentId: string): Promise<{ success: boolean; deletedStudentId: string }> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/students/${studentId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not delete child profile');
  await removeLocalStudentAvatar(studentId);
  return data as { success: boolean; deletedStudentId: string };
}

export async function recordVoiceCallStars(
  studentId: string,
  durationSeconds: number
): Promise<{ starsEarned: number; totalVoiceStars?: number }> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/students/${studentId}/voice-complete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ durationSeconds }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not record call stars');
  return data as { starsEarned: number; totalVoiceStars?: number };
}

// Real Learning Activity endpoints
export type TopicSummary = {
  name: string;
  icon: string;
  count: number;
  color: string;
};

export type StudentActivityData = {
  studentId: string;
  studentName: string;
  questionsToday: number;
  questionsThisWeek: number;
  weeklyVoiceMinutesRemaining?: number;
  topicsExplored: number;
  streak: number;
  stars?: number;
  dailyCounts: Record<string, number>;
  topics?: TopicSummary[];
};

export async function getVoiceEligibility(): Promise<{
  allowed: boolean;
  isPremium: boolean;
  minutesRemaining: number;
  reason?: string;
}> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/voice-eligibility`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not fetch voice eligibility');
  return data as {
    allowed: boolean;
    isPremium: boolean;
    minutesRemaining: number;
    reason?: string;
  };
}

export async function getStudentActivity(studentId: string): Promise<StudentActivityData> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/students/${studentId}/activity`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not load student activity');
  return data as StudentActivityData;
}

// Enforce Chat Retention pruning
export async function pruneChatRetention(retentionDays: number): Promise<{ success: boolean; prunedCount: number }> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/chat/retention/prune`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ retentionDays }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not prune chat history');
  return data as { success: boolean; prunedCount: number };
}

// Category 2: Delete parent account & all family records (App Store Guideline 5.1.1 compliant)
export async function deleteAccount(password: string): Promise<{ success: boolean; message: string }> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/account`, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ password }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not delete parent account');
  return data as { success: boolean; message: string };
}

// Update parent account password
export async function updateParentPassword(currentPassword: string, newPassword: string): Promise<{ success: boolean; message: string }> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/password`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not update password');
  return data as { success: boolean; message: string };
}

// Update parent account email
export async function updateParentEmail(password: string, newEmail: string): Promise<{ success: boolean; email: string; message: string }> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/email`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ password, newEmail }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not update email');
  if (data?.email) {
    await SecureStore.setItemAsync(EMAIL_KEY, data.email);
  }
  return data as { success: boolean; email: string; message: string };
}

// Request OTP to change parent password
export async function requestPasswordChangeOtp(currentPassword: string, newPassword: string): Promise<{ success: boolean; message: string }> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/password/request-otp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not send verification code');
  return data as { success: boolean; message: string };
}

// Confirm OTP to change parent password
export async function confirmPasswordChangeOtp(otpToken: string, newPassword: string): Promise<{ success: boolean; message: string }> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/password/confirm-otp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ token: otpToken, newPassword }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not update password');
  return data as { success: boolean; message: string };
}

// Request OTP to change parent email
export async function requestEmailChangeOtp(password: string, newEmail: string): Promise<{ success: boolean; message: string }> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/email/request-otp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ password, newEmail }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not send verification code');
  return data as { success: boolean; message: string };
}

// Confirm OTP to change parent email
export async function confirmEmailChangeOtp(newEmail: string, otpToken: string): Promise<{ success: boolean; email: string; message: string }> {
  const token = await getValidToken();
  const res = await fetchWithTimeout(`${getApiUrl()}/api/auth/email/confirm-otp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ newEmail, token: otpToken }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not update email');
  if (data?.email) {
    await SecureStore.setItemAsync(EMAIL_KEY, data.email);
  }
  return data as { success: boolean; email: string; message: string };
}

