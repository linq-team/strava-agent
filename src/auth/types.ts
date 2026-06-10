export interface User {
  phoneNumber: string;
  createdAt: Date;
  lastActive: Date;
  onboardingComplete: boolean;
}

/**
 * Strava OAuth credentials. `accessToken` is always present; the refresh fields
 * are populated when the user connects via OAuth (so we can auto-refresh the
 * 6-hour access token). A pasted token has only `accessToken`.
 */
export interface StravaCredentials {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number; // epoch seconds — when accessToken expires
  athleteId?: number;
}

export interface AuthToken {
  token: string;
  phoneNumber: string;
  chatId: string;
  createdAt: Date;
  expiresAt: Date;
  used: boolean;
}
