// Strava API v3 type definitions (subset we use).
// Ref: https://developers.strava.com/docs/reference/

export interface StravaAthlete {
  id: number;
  firstname: string;
  lastname: string;
  city?: string;
  state?: string;
  country?: string;
  sex?: string;
  weight?: number; // kg
  ftp?: number;
  profile?: string;
}

export interface StravaActivity {
  id: number;
  name: string;
  type: string;        // "Run", "Ride", "Swim", ...
  sport_type: string;
  start_date_local: string;
  distance: number;            // meters
  moving_time: number;         // seconds
  elapsed_time: number;        // seconds
  total_elevation_gain: number; // meters
  average_speed: number;       // m/s
  max_speed: number;           // m/s
  average_heartrate?: number;  // bpm
  max_heartrate?: number;      // bpm
  has_heartrate?: boolean;
  average_cadence?: number;
  suffer_score?: number;
  calories?: number;
  kudos_count?: number;
  achievement_count?: number;
  splits_metric?: StravaSplit[];
  best_efforts?: StravaBestEffort[];
}

export interface StravaBestEffort {
  name: string;          // "400m", "1/2 mile", "1 mile", "5k", "10k", etc.
  elapsed_time: number;  // seconds
  moving_time: number;   // seconds
  distance: number;      // meters
  pr_rank: number | null; // 1 = all-time PR, 2/3 = 2nd/3rd best, null = not a top-3
  start_date_local?: string;
}

export interface StravaSplit {
  distance: number;       // meters
  moving_time: number;    // seconds
  elevation_difference: number;
  average_speed: number;  // m/s
  average_heartrate?: number;
  pace_zone?: number;
  split: number;
}

export interface StravaTotals {
  count: number;
  distance: number;       // meters
  moving_time: number;    // seconds
  elevation_gain: number; // meters
}

export interface StravaStats {
  biggest_ride_distance?: number;
  biggest_climb_elevation_gain?: number;
  recent_run_totals: StravaTotals;
  recent_ride_totals: StravaTotals;
  recent_swim_totals: StravaTotals;
  ytd_run_totals: StravaTotals;
  ytd_ride_totals: StravaTotals;
  all_run_totals: StravaTotals;
  all_ride_totals: StravaTotals;
}

export interface StravaHeartRateZone {
  min: number;
  max: number;
  time: number; // seconds spent in zone
}

export interface StravaActivityZones {
  type: string; // "heartrate" | "power"
  distribution_buckets: StravaHeartRateZone[];
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_at: number; // epoch seconds
  athlete?: StravaAthlete;
}
