import type { User, StravaCredentials, AuthToken } from './types.js';
import { encrypt, decrypt } from './encryption.js';
import { redactPhone } from '../utils/redact.js';
import { getItem, putItem, deleteItem, updateItem } from '../db/dynamodb.js';

// DynamoDB key prefixes (single-table design)
const USER_PK = (phone: string) => `USER#${phone}`;

// ── Users ──────────────────────────────────────────────────────────────────

interface UserRecord {
  phoneNumber: string;
  createdAt: string;
  lastActive: string;
  onboardingComplete: boolean;
}

function toUser(record: UserRecord): User {
  return {
    phoneNumber: record.phoneNumber,
    createdAt: new Date(record.createdAt),
    lastActive: new Date(record.lastActive),
    onboardingComplete: record.onboardingComplete,
  };
}

export async function getUser(phoneNumber: string): Promise<User | null> {
  const record = await getItem<UserRecord>(USER_PK(phoneNumber), 'PROFILE');
  return record ? toUser(record) : null;
}

export async function createUser(phoneNumber: string): Promise<User> {
  const now = new Date().toISOString();
  const record: UserRecord = {
    phoneNumber,
    createdAt: now,
    lastActive: now,
    onboardingComplete: false,
  };
  await putItem(USER_PK(phoneNumber), 'PROFILE', record as unknown as Record<string, unknown>);
  console.log(`[auth] Created user: ${redactPhone(phoneNumber)}`);
  return toUser(record);
}

export async function updateLastActive(phoneNumber: string): Promise<void> {
  await updateItem(USER_PK(phoneNumber), 'PROFILE', {
    lastActive: new Date().toISOString(),
  });
}

// ── Credentials ────────────────────────────────────────────────────────────

export async function getCredentials(phoneNumber: string): Promise<StravaCredentials | null> {
  const record = await getItem<{ encrypted: string }>(USER_PK(phoneNumber), 'CREDENTIALS');
  if (!record) return null;
  try {
    return decrypt(record.encrypted) as StravaCredentials;
  } catch (err) {
    console.error(`[auth] Failed to decrypt credentials for ${redactPhone(phoneNumber)}:`, err);
    return null;
  }
}

export async function setCredentials(phoneNumber: string, creds: StravaCredentials): Promise<void> {
  const encrypted = encrypt(creds);
  await putItem(USER_PK(phoneNumber), 'CREDENTIALS', { encrypted });
  await updateItem(USER_PK(phoneNumber), 'PROFILE', { onboardingComplete: true });
  // Mark as recently onboarded (10 minute TTL) so the first reply can welcome them
  await putItem(USER_PK(phoneNumber), 'JUST_ONBOARDED', {}, 10 * 60);
  await deleteItem(USER_PK(phoneNumber), 'CONNECT_PROMPT'); // clear connect cooldown
  await addConnectedAthlete(phoneNumber); // count against Strava quota
  await removeFromWaitlist(phoneNumber);  // they're in now, not waiting
  console.log(`[auth] Stored encrypted credentials for ${redactPhone(phoneNumber)}`);
}

export async function clearCredentials(phoneNumber: string): Promise<void> {
  await deleteItem(USER_PK(phoneNumber), 'CREDENTIALS');
  await putItem(USER_PK(phoneNumber), 'SIGNED_OUT', {});
  await updateItem(USER_PK(phoneNumber), 'PROFILE', { onboardingComplete: false });
  await removeConnectedAthlete(phoneNumber); // free up a Strava quota slot
  console.log(`[auth] Cleared credentials for ${redactPhone(phoneNumber)}`);
}

export async function isSignedOut(phoneNumber: string): Promise<boolean> {
  const record = await getItem(USER_PK(phoneNumber), 'SIGNED_OUT');
  return record !== null;
}

export async function clearSignedOut(phoneNumber: string): Promise<void> {
  await deleteItem(USER_PK(phoneNumber), 'SIGNED_OUT');
}

/**
 * Connect-prompt cooldown: avoids spamming the full "connect your strava" sequence
 * on every message from an un-connected user. Returns true if we already sent the
 * connect link within the cooldown window.
 */
export async function wasConnectPromptedRecently(phoneNumber: string): Promise<boolean> {
  return (await getItem(USER_PK(phoneNumber), 'CONNECT_PROMPT')) !== null;
}

export async function markConnectPrompted(phoneNumber: string): Promise<void> {
  await putItem(USER_PK(phoneNumber), 'CONNECT_PROMPT', {}, 15 * 60); // 15 min cooldown
}

export async function clearConnectPrompted(phoneNumber: string): Promise<void> {
  await deleteItem(USER_PK(phoneNumber), 'CONNECT_PROMPT');
}

// Contact-card sharing: share the bot's contact card once per chat (so the user can
// save it as a named contact with an avatar instead of a raw phone number).
export async function wasContactShared(chatId: string): Promise<boolean> {
  return (await getItem(`CHAT#${chatId}`, 'CONTACT_SHARED')) !== null;
}

export async function markContactShared(chatId: string): Promise<void> {
  await putItem(`CHAT#${chatId}`, 'CONTACT_SHARED', {}, 30 * 24 * 60 * 60); // 30-day TTL
}

/** One-shot: returns true once after onboarding, then clears. */
export async function consumeJustOnboarded(phoneNumber: string): Promise<boolean> {
  const record = await getItem(USER_PK(phoneNumber), 'JUST_ONBOARDED');
  if (record) {
    await deleteItem(USER_PK(phoneNumber), 'JUST_ONBOARDED');
    return true;
  }
  return false;
}

// ── Auth Tokens (magic links) ──────────────────────────────────────────────

export async function createAuthToken(phoneNumber: string, chatId: string, token: string, ttlMinutes: number = 15): Promise<AuthToken> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000);
  const authToken: AuthToken = { token, phoneNumber, chatId, createdAt: now, expiresAt, used: false };

  await putItem(`AUTHTOKEN#${token}`, 'AUTHTOKEN', {
    token,
    phoneNumber,
    chatId,
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    used: false,
  }, ttlMinutes * 60 + 60);

  console.log(`[auth] Created auth token for ${redactPhone(phoneNumber)} (expires in ${ttlMinutes}m)`);
  return authToken;
}

export async function verifyAuthToken(token: string): Promise<string | null> {
  const record = await getItem<{ phoneNumber: string; expiresAt: string; used: boolean }>(`AUTHTOKEN#${token}`, 'AUTHTOKEN');
  if (!record) return null;
  if (record.used) return null;
  if (new Date() > new Date(record.expiresAt)) return null;
  return record.phoneNumber;
}

export async function getAuthTokenChatId(token: string): Promise<string | null> {
  const record = await getItem<{ chatId: string }>(`AUTHTOKEN#${token}`, 'AUTHTOKEN');
  return record?.chatId ?? null;
}

export async function markAuthTokenUsed(token: string): Promise<void> {
  await updateItem(`AUTHTOKEN#${token}`, 'AUTHTOKEN', { used: true });
}

// ── Reminder subscribers registry ──────────────────────────────────────────
// A single registry item lists everyone who opted into run reminders so the
// scheduled Lambda can iterate without a full-table scan.

const REGISTRY_PK = 'AGENT';
const REGISTRY_SK = 'SUBSCRIBERS';

export interface ReminderSubscriber {
  phoneNumber: string;
  chatId: string;
  frequency: 'daily' | 'weekly';
  subscribedAt: string;
}

export async function getReminderSubscribers(): Promise<ReminderSubscriber[]> {
  const record = await getItem<{ entries: ReminderSubscriber[] }>(REGISTRY_PK, REGISTRY_SK);
  return record?.entries ?? [];
}

export async function subscribeToReminders(phoneNumber: string, chatId: string, frequency: 'daily' | 'weekly' = 'daily'): Promise<void> {
  const entries = await getReminderSubscribers();
  const filtered = entries.filter(e => e.phoneNumber !== phoneNumber);
  filtered.push({ phoneNumber, chatId, frequency, subscribedAt: new Date().toISOString() });
  await putItem(REGISTRY_PK, REGISTRY_SK, { entries: filtered });
  console.log(`[auth] ${redactPhone(phoneNumber)} subscribed to ${frequency} run reminders`);
}

export async function unsubscribeFromReminders(phoneNumber: string): Promise<void> {
  const entries = await getReminderSubscribers();
  const filtered = entries.filter(e => e.phoneNumber !== phoneNumber);
  await putItem(REGISTRY_PK, REGISTRY_SK, { entries: filtered });
  console.log(`[auth] ${redactPhone(phoneNumber)} unsubscribed from run reminders`);
}

export async function isSubscribedToReminders(phoneNumber: string): Promise<boolean> {
  const entries = await getReminderSubscribers();
  return entries.some(e => e.phoneNumber === phoneNumber);
}

// ── Connected-athlete count (vs Strava app quota) ──────────────────────────
// We track our own connected count because Strava enforces the connected-athlete
// quota on THEIR authorize page (before our OAuth callback runs) — so we can't
// catch it server-side. Tracking it lets us waitlist users before sending them out.

const CONNECTED_SK = 'CONNECTED_ATHLETES';

export async function getConnectedAthletes(): Promise<string[]> {
  const record = await getItem<{ phones: string[] }>(REGISTRY_PK, CONNECTED_SK);
  return record?.phones ?? [];
}

export async function addConnectedAthlete(phoneNumber: string): Promise<void> {
  const phones = await getConnectedAthletes();
  if (phones.includes(phoneNumber)) return; // idempotent (token refresh re-calls setCredentials)
  phones.push(phoneNumber);
  await putItem(REGISTRY_PK, CONNECTED_SK, { phones });
}

export async function removeConnectedAthlete(phoneNumber: string): Promise<void> {
  const phones = (await getConnectedAthletes()).filter(p => p !== phoneNumber);
  await putItem(REGISTRY_PK, CONNECTED_SK, { phones });
}

export async function getConnectedAthleteCount(): Promise<number> {
  return (await getConnectedAthletes()).length;
}

// ── Waitlist (when at Strava capacity) ─────────────────────────────────────

const WAITLIST_SK = 'WAITLIST';

export interface WaitlistEntry {
  phoneNumber: string;
  chatId: string;
  joinedAt: string;
}

export async function getWaitlist(): Promise<WaitlistEntry[]> {
  const record = await getItem<{ entries: WaitlistEntry[] }>(REGISTRY_PK, WAITLIST_SK);
  return record?.entries ?? [];
}

export async function isWaitlisted(phoneNumber: string): Promise<boolean> {
  return (await getWaitlist()).some(e => e.phoneNumber === phoneNumber);
}

export async function addToWaitlist(phoneNumber: string, chatId: string): Promise<void> {
  const entries = await getWaitlist();
  if (entries.some(e => e.phoneNumber === phoneNumber)) return;
  entries.push({ phoneNumber, chatId, joinedAt: new Date().toISOString() });
  await putItem(REGISTRY_PK, WAITLIST_SK, { entries });
  console.log(`[auth] ${redactPhone(phoneNumber)} added to waitlist (#${entries.length})`);
}

export async function removeFromWaitlist(phoneNumber: string): Promise<void> {
  const entries = (await getWaitlist()).filter(e => e.phoneNumber !== phoneNumber);
  await putItem(REGISTRY_PK, WAITLIST_SK, { entries });
}
