// Strava API v3 client.
// Ref: https://developers.strava.com/docs/reference/

import type {
  StravaAthlete, StravaActivity, StravaStats, StravaActivityZones, TokenResponse,
} from './types.js';

const API_BASE = 'https://www.strava.com/api/v3';
const OAUTH_TOKEN_URL = 'https://www.strava.com/oauth/token';

const CLIENT_ID = process.env.STRAVA_CLIENT_ID || '';
const CLIENT_SECRET = process.env.STRAVA_CLIENT_SECRET || '';

function truncateError(text: string, maxLen = 160): string {
  return text.length > maxLen ? text.slice(0, maxLen) + '...' : text;
}

async function stravaGet<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const body = await res.text();
    console.error(`[strava] GET ${path} -> ${res.status}: ${truncateError(body)}`);
    if (res.status === 401) throw new Error('Strava token expired or invalid (401). Reconnect needed.');
    throw new Error(`Strava API error ${res.status}: ${truncateError(body)}`);
  }
  return res.json() as Promise<T>;
}

// ── OAuth ────────────────────────────────────────────────────────────────────

export function isOAuthConfigured(): boolean {
  return Boolean(CLIENT_ID && CLIENT_SECRET);
}

export function buildAuthorizeUrl(redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    approval_prompt: 'auto',
    scope: 'read,activity:read_all,profile:read_all',
    state,
  });
  return `https://www.strava.com/oauth/authorize?${params.toString()}`;
}

/** Exchange an OAuth authorization code for tokens. */
export async function exchangeCode(code: string): Promise<TokenResponse> {
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
    }),
  });
  if (!res.ok) throw new Error(`Strava code exchange failed: ${res.status} ${truncateError(await res.text())}`);
  return res.json() as Promise<TokenResponse>;
}

/** Refresh an expired access token using a refresh token. */
export async function refreshAccessToken(refreshToken: string): Promise<TokenResponse> {
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) throw new Error(`Strava token refresh failed: ${res.status} ${truncateError(await res.text())}`);
  return res.json() as Promise<TokenResponse>;
}

// ── Data endpoints ─────────────────────────────────────────────────────────

export async function getAthlete(token: string): Promise<StravaAthlete> {
  return stravaGet<StravaAthlete>(token, '/athlete');
}

export async function getRecentActivities(token: string, perPage = 10, afterEpoch?: number): Promise<StravaActivity[]> {
  const params = new URLSearchParams({ per_page: String(Math.min(perPage, 30)), page: '1' });
  if (afterEpoch) params.set('after', String(afterEpoch));
  return stravaGet<StravaActivity[]>(token, `/athlete/activities?${params.toString()}`);
}

export async function getActivity(token: string, id: number): Promise<StravaActivity> {
  return stravaGet<StravaActivity>(token, `/activities/${id}`);
}

export async function getActivityZones(token: string, id: number): Promise<StravaActivityZones[]> {
  return stravaGet<StravaActivityZones[]>(token, `/activities/${id}/zones`);
}

export async function getAthleteStats(token: string, athleteId: number): Promise<StravaStats> {
  return stravaGet<StravaStats>(token, `/athletes/${athleteId}/stats`);
}
