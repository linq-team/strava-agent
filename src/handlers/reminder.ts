/**
 * Lambda #3 — "Reminder" (scheduled via EventBridge)
 *
 * Runs on a cron. For every athlete subscribed to run reminders:
 *   - pulls their recent activities from Strava
 *   - if they haven't run in a while, sends a nudge to go run
 *   - includes a quick recap (this-week miles + last run + heart rate)
 *
 * Heart-rate aware: calls out if the last run's HR looked high for the effort.
 */
import {
  getReminderSubscribers, getCredentials, type ReminderSubscriber,
  getConnectedAthleteCount, getWaitlist, removeFromWaitlist, generateMagicLink,
} from '../auth/index.js';

const STRAVA_ATHLETE_QUOTA = Number(process.env.STRAVA_ATHLETE_QUOTA || '10');
import {
  ensureFreshCredentials, getRecentActivities, summarizeActivity, metersToMiles,
} from '../strava/index.js';
import { getUserProfile } from '../state/conversation.js';
import { sendMessage } from '../linq/client.js';
import { redactPhone } from '../utils/redact.js';
import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic();
const REST_DAYS_BEFORE_NUDGE = 2;

export const handler = async (): Promise<void> => {
  // First: if Strava capacity has opened up (quota raised or someone disconnected),
  // notify waitlisted users with a fresh connect link.
  await drainWaitlist();

  const subscribers = await getReminderSubscribers();
  console.log(`[reminder] ${subscribers.length} subscriber(s)`);

  for (const sub of subscribers) {
    try {
      await remindOne(sub);
    } catch (err) {
      console.error(`[reminder] failed for ${redactPhone(sub.phoneNumber)}:`, err);
    }
  }
};

/**
 * Notify waitlisted athletes when slots free up (quota raised after Strava approval,
 * or someone disconnected). Sends the next N a fresh connect link, N = open slots.
 */
async function drainWaitlist(): Promise<void> {
  const connected = await getConnectedAthleteCount();
  const slots = STRAVA_ATHLETE_QUOTA - connected;
  if (slots <= 0) return;

  const waiting = await getWaitlist();
  if (waiting.length === 0) return;

  const toNotify = waiting.slice(0, slots);
  console.log(`[reminder] ${slots} slot(s) open, ${waiting.length} waiting — notifying ${toNotify.length}`);

  for (const w of toNotify) {
    try {
      const link = await generateMagicLink(w.phoneNumber, w.chatId);
      await sendMessage(w.chatId, `good news — a spot just opened! 🎉 tap to connect your strava and ill start tracking your runs:`);
      await new Promise(r => setTimeout(r, 500));
      await sendMessage(w.chatId, link.url);
      await removeFromWaitlist(w.phoneNumber);
      console.log(`[reminder] notified waitlisted ${redactPhone(w.phoneNumber)}`);
    } catch (err) {
      console.error(`[reminder] failed to notify waitlisted ${redactPhone(w.phoneNumber)}:`, err);
    }
  }
}

async function remindOne(sub: ReminderSubscriber): Promise<void> {
  let creds = await getCredentials(sub.phoneNumber);
  if (!creds) {
    // fall back to env single-operator token if present
    const envToken = process.env.STRAVA_ACCESS_TOKEN;
    if (!envToken) {
      // Waitlisted / not-yet-connected subscriber — send a generic nudge (no data).
      const generic = [
        `morning! no excuses today — get out there and run 🏃`,
        `time to lace up — even a short one counts 🏃`,
        `your run is calling. go get it 🏃`,
        `quick reminder to move today — go for a run 🏃`,
      ];
      // Vary by day-of-month so it's not identical every day (no Math.random in Lambda determinism concerns).
      const pick = generic[new Date().getUTCDate() % generic.length];
      await sendMessage(sub.chatId, pick);
      console.log(`[reminder] sent generic nudge to ${redactPhone(sub.phoneNumber)} (no strava yet)`);
      return;
    }
    creds = { accessToken: envToken, refreshToken: process.env.STRAVA_REFRESH_TOKEN || undefined };
  }
  creds = await ensureFreshCredentials(sub.phoneNumber, creds);

  // Gather data + what we remember about them, then have Claude write ONE natural,
  // personalized check-in (proactive — they didn't text first). This is what makes
  // it follow up on remembered context, e.g. "how are the knees feeling?".
  const [activities, profile] = await Promise.all([
    getRecentActivities(creds.accessToken, 15),
    getUserProfile(sub.phoneNumber),
  ]);
  const runs = activities.filter(a => a.type === 'Run');

  const now = Date.now();
  const weekAgo = now - 7 * 86400 * 1000;
  const weekRuns = runs.filter(r => new Date(r.start_date_local).getTime() >= weekAgo);
  const weekMiles = weekRuns.reduce((sum, r) => sum + metersToMiles(r.distance), 0);

  const lastRun = runs[0];
  const daysSinceLastRun = lastRun
    ? Math.floor((now - new Date(lastRun.start_date_local).getTime()) / (86400 * 1000))
    : 99;

  // HR flag: last run's max notably above recent average max
  let hrFlag = '';
  if (lastRun?.max_heartrate) {
    const recentMaxes = runs.slice(1, 6).map(r => r.max_heartrate).filter((h): h is number => !!h);
    if (recentMaxes.length >= 2) {
      const avgMax = recentMaxes.reduce((a, b) => a + b, 0) / recentMaxes.length;
      if (lastRun.max_heartrate > avgMax + 12) {
        hrFlag = `Their last run's max HR (${Math.round(lastRun.max_heartrate)}) was notably higher than usual — possible fatigue.`;
      }
    }
  }

  const lastRunStr = lastRun
    ? (() => { const s = summarizeActivity(lastRun); return `${s.miles}mi${s.pace ? ` at ${s.pace}` : ''}${s.avg_heartrate ? `, avg HR ${s.avg_heartrate}` : ''} (${s.date})`; })()
    : 'no runs recorded yet';

  const remembered = profile?.facts?.length
    ? profile.facts.join('; ')
    : 'nothing specific yet';
  const name = profile?.name ? profile.name : 'the athlete';

  const message = await generateCheckin({
    name, remembered, weekRuns: weekRuns.length, weekMiles: Number(weekMiles.toFixed(1)),
    lastRunStr, daysSinceLastRun, hrFlag,
  });

  await sendMessage(sub.chatId, message);
  console.log(`[reminder] sent personalized check-in to ${redactPhone(sub.phoneNumber)}${profile?.facts?.length ? ` (using ${profile.facts.length} remembered fact(s))` : ''}`);
}

/** Have Claude (Haiku) write one short, natural, proactive coach check-in using remembered context. */
async function generateCheckin(d: {
  name: string; remembered: string; weekRuns: number; weekMiles: number;
  lastRunStr: string; daysSinceLastRun: number; hrFlag: string;
}): Promise<string> {
  const fallback = d.daysSinceLastRun >= REST_DAYS_BEFORE_NUDGE
    ? `hey! its been ${d.daysSinceLastRun >= 99 ? 'a bit' : `${d.daysSinceLastRun} days`} — time to get a run in today 🏃`
    : `nice work this week — ${d.weekRuns} run${d.weekRuns === 1 ? '' : 's'}, ${d.weekMiles}mi 🔥 keep it rolling`;

  try {
    const res = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 120,
      messages: [{
        role: 'user',
        content: `You are ${d.name}'s personal running coach, sending a SHORT proactive check-in text (they did NOT message you first — you're reaching out).

What you remember about them: ${d.remembered}.
Recent training: ${d.weekRuns} run(s) this week (${d.weekMiles}mi). Last run: ${d.lastRunStr}. Days since last run: ${d.daysSinceLastRun}.
${d.hrFlag}

Write ONE short, warm, natural text message (1-2 sentences MAX, lowercase, no markdown, at most one emoji). Rules:
- If you remember an injury/niggle (e.g. knee pain), FOLLOW UP on how it's feeling — that's the priority.
- Else if it's been 2+ days since a run, nudge them to get out today.
- Else if they're consistent, hype them up.
- If their HR looked high, gently suggest taking it easy.
- Sound like a coach who genuinely knows them, texting to check in. Don't be robotic or generic.
Output ONLY the message text, nothing else.`,
      }],
    });
    const text = res.content[0]?.type === 'text' ? res.content[0].text.trim() : '';
    return text || fallback;
  } catch (err) {
    console.error('[reminder] checkin generation failed, using fallback:', err);
    return fallback;
  }
}
