import type { User, StravaCredentials } from './types.js';
import { getUser, getCredentials, updateLastActive, createUser, isSignedOut } from './db.js';

export interface UserContext {
  user: User;
  stravaCredentials: StravaCredentials;
}

/** Env-level Strava token — when set, skips per-user onboarding (single-operator mode). */
const ENV_STRAVA_ACCESS_TOKEN = process.env.STRAVA_ACCESS_TOKEN || '';
const ENV_STRAVA_REFRESH_TOKEN = process.env.STRAVA_REFRESH_TOKEN || '';

/**
 * Load a user's context (user record + decrypted Strava credentials).
 *
 * Priority:
 * 1. Per-user encrypted credentials (from OAuth / token paste)
 * 2. Env-level STRAVA_ACCESS_TOKEN fallback (single-operator / demo mode)
 * 3. null → triggers the connect flow
 */
export async function loadUserContext(phoneNumber: string): Promise<UserContext | null> {
  let user = await getUser(phoneNumber);

  if (user) {
    const creds = await getCredentials(phoneNumber);
    if (creds) {
      await updateLastActive(phoneNumber);
      return { user, stravaCredentials: creds };
    }
  }

  if (ENV_STRAVA_ACCESS_TOKEN && !(await isSignedOut(phoneNumber))) {
    if (!user) user = await createUser(phoneNumber);
    await updateLastActive(phoneNumber);
    return {
      user,
      stravaCredentials: {
        accessToken: ENV_STRAVA_ACCESS_TOKEN,
        refreshToken: ENV_STRAVA_REFRESH_TOKEN || undefined,
      },
    };
  }

  return null;
}
