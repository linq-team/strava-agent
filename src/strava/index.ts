// High-level Strava helpers: credential freshness + human-friendly formatting.

import type { StravaCredentials } from '../auth/types.js';
import { setCredentials } from '../auth/db.js';
import {
  getAthlete, getRecentActivities, getActivity, getAthleteStats, getActivityZones,
  refreshAccessToken, isOAuthConfigured,
} from './client.js';
import type { StravaActivity, StravaTotals } from './types.js';

export * from './client.js';
export type { StravaActivity, StravaStats, StravaAthlete } from './types.js';

/**
 * Ensure the access token is fresh. If it's expired (or about to be) and we have
 * a refresh token + OAuth app configured, refresh it and persist the new creds.
 * Returns the credentials to use for this request.
 */
export async function ensureFreshCredentials(phoneNumber: string, creds: StravaCredentials): Promise<StravaCredentials> {
  const now = Math.floor(Date.now() / 1000);
  const expiringSoon = creds.expiresAt ? creds.expiresAt - 60 <= now : false;

  if (expiringSoon && creds.refreshToken && isOAuthConfigured()) {
    try {
      const refreshed = await refreshAccessToken(creds.refreshToken);
      const updated: StravaCredentials = {
        accessToken: refreshed.access_token,
        refreshToken: refreshed.refresh_token,
        expiresAt: refreshed.expires_at,
        athleteId: creds.athleteId,
      };
      await setCredentials(phoneNumber, updated);
      console.log('[strava] Refreshed access token');
      return updated;
    } catch (err) {
      console.error('[strava] Token refresh failed, using existing token:', err);
    }
  }
  return creds;
}

// ── Formatting helpers (Strava uses metric; we present miles + min/mi) ───────

const M_PER_MILE = 1609.34;

export function metersToMiles(m: number): number {
  return m / M_PER_MILE;
}

/** m/s → "8:30/mi" pace string. */
export function paceFromSpeed(metersPerSec: number): string {
  if (!metersPerSec || metersPerSec <= 0) return 'n/a';
  const secPerMile = M_PER_MILE / metersPerSec;
  const min = Math.floor(secPerMile / 60);
  const sec = Math.round(secPerMile % 60);
  return `${min}:${sec.toString().padStart(2, '0')}/mi`;
}

export function secondsToDuration(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.round(s % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

/** Compact, Claude-friendly view of one activity. */
export function summarizeActivity(a: StravaActivity) {
  return {
    id: a.id,
    url: `https://www.strava.com/activities/${a.id}`, // "View on Strava" deep-link (brand compliance)
    name: a.name,
    type: a.type,
    date: a.start_date_local?.slice(0, 10),
    miles: Number(metersToMiles(a.distance).toFixed(2)),
    duration: secondsToDuration(a.moving_time),
    pace: a.type === 'Run' ? paceFromSpeed(a.average_speed) : undefined,
    speed_mph: a.type !== 'Run' ? Number((a.average_speed * 2.23694).toFixed(1)) : undefined,
    elevation_gain_ft: Number((a.total_elevation_gain * 3.28084).toFixed(0)),
    has_heartrate: a.has_heartrate ?? (a.average_heartrate != null),
    avg_heartrate: a.average_heartrate ? Math.round(a.average_heartrate) : undefined,
    max_heartrate: a.max_heartrate ? Math.round(a.max_heartrate) : undefined,
    relative_effort: a.suffer_score,
    calories: a.calories,
  };
}

/** Seconds → clock string: "6:32", "20:15", "1:02:30". */
export function clockTime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.round(seconds % 60);
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/**
 * Aggregate the athlete's best efforts (per-run PRs for standard distances) across
 * their recent runs. Strava returns best_efforts only on the DETAILED activity, so
 * we detail-fetch the most recent runs (bounded to respect rate limits) and keep the
 * fastest time per distance, noting whether it's an all-time PR (pr_rank === 1).
 */
export async function getBestEfforts(token: string, maxRuns = 6): Promise<Array<{ distance: string; time: string; seconds: number; is_pr: boolean; date?: string }>> {
  const recent = await getRecentActivities(token, 20);
  const runs = recent.filter(a => a.type === 'Run').slice(0, maxRuns);

  const best = new Map<string, { seconds: number; is_pr: boolean; date?: string }>();
  for (const r of runs) {
    let detail: StravaActivity;
    try {
      detail = await getActivity(token, r.id);
    } catch {
      continue;
    }
    for (const e of detail.best_efforts ?? []) {
      const cur = best.get(e.name);
      if (!cur || e.elapsed_time < cur.seconds) {
        best.set(e.name, { seconds: e.elapsed_time, is_pr: e.pr_rank === 1, date: detail.start_date_local?.slice(0, 10) });
      }
    }
  }

  // Order standard distances sensibly
  const order = ['400m', '1/2 mile', '1K', '1k', '1 mile', '2 mile', '5K', '5k', '10K', '10k', '15K', '15k', '10 mile', 'Half-Marathon', 'Marathon'];
  return [...best.entries()]
    .sort((a, b) => {
      const ia = order.indexOf(a[0]); const ib = order.indexOf(b[0]);
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    })
    .map(([distance, v]) => ({ distance, time: clockTime(v.seconds), seconds: v.seconds, is_pr: v.is_pr, date: v.date }));
}

export function summarizeTotals(t: StravaTotals) {
  return {
    count: t.count,
    miles: Number(metersToMiles(t.distance).toFixed(1)),
    time: secondsToDuration(t.moving_time),
    elevation_gain_ft: Number((t.elevation_gain * 3.28084).toFixed(0)),
  };
}

// Re-export raw fetchers used by the Claude tool layer
export { getAthlete, getRecentActivities, getActivity, getAthleteStats, getActivityZones };
