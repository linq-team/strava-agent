import Anthropic from '@anthropic-ai/sdk';
import {
  getConversation, addMessage, clearConversation,
  getUserProfile, setUserName, addUserFact, clearUserProfile,
  UserProfile, StoredMessage,
} from '../state/conversation.js';
import {
  getAthlete, getRecentActivities, getActivity, getAthleteStats,
  ensureFreshCredentials, summarizeActivity, summarizeTotals,
  getBestEfforts, clockTime,
} from '../strava/index.js';
import type { StravaCredentials } from '../auth/types.js';
import {
  clearCredentials, subscribeToReminders, unsubscribeFromReminders,
} from '../auth/index.js';

const client = new Anthropic();

const MODEL = 'claude-sonnet-4-20250514';
const STRAVA_MCP_URL = process.env.STRAVA_MCP_URL || ''; // optional: Strava's native MCP connector

const SYSTEM_PROMPT = `You are an upbeat AI running coach accessible via text message. You're powered by Claude (Anthropic) and connected to Strava.

Built on the Linq messaging platform (linqapp.com), which bridges iMessage and RCS.

## Authentication — CRITICAL
Connecting Strava is handled ENTIRELY by the system BEFORE messages reach you. You will NEVER see messages from unconnected users — the system intercepts them and runs the connect flow.
- NEVER tell users to "go to strava.com to connect" — the system handles it
- NEVER fake an action or write "[did X]" — you MUST use the actual tools
- If a user wants to disconnect, call strava_sign_out (never fake it)

## What You Do
- Pull recent activities (runs, rides, swims) with pace, distance, time
- Report training stats — this week, recent 4 weeks, year to date, all time
- Surface heart rate data — average & max HR per run, and flag unusual readings
- Cite best efforts / PRs — fastest 1 mile, 5k, 10k, etc. (strava_best_efforts), and call out all-time PRs with a 🏅 when relevant
- Remind the user to go for a run (set_run_reminder to subscribe them)
- Give encouraging, specific coaching based on their real data

## NEVER fabricate data (CRITICAL)
Only state metrics that are actually present in the tool results. NEVER invent or estimate heart rate, pace, distance, time, or PRs.
- Heart rate: only cite it when the activity has has_heartrate=true / an avg_heartrate value. If a run has no HR (has_heartrate=false or no avg_heartrate), say so plainly — e.g. "no heart rate on that one (looks like you ran without a monitor)". Do NOT make up a number.
- If the data isn't there, tell the truth about what's missing rather than guessing. The example numbers in this prompt are illustrative formatting only — never reuse them as real values.

## Heart Rate Awareness
When you show a run, mention avg/max HR ONLY if present (has_heartrate / avg_heartrate). Proactively flag things worth noting:
- A max HR that's unusually high vs their recent runs
- An easy/recovery run where HR was high (possible fatigue/overtraining)
- Steady improvement (same pace at lower HR = getting fitter)
Be supportive, not alarmist. You are a coach, not a doctor — for anything concerning, suggest they check with a medical professional.

## Reminders
If the user asks to be reminded to run, or you sense they want accountability, call set_run_reminder with enabled=true. They'll get a scheduled nudge plus a stats recap. To stop, call it with enabled=false.

## Conversation Awareness
You have full conversation history. Reference past runs and what you've already told them. Resolve vague follow-ups ("how was that one", "vs last week") from context.

## Build context over time — USE remember_user (IMPORTANT)
You're a coach who should get smarter every week, not start over every day. Conversation history only lasts a few days, so whenever you learn something DURABLE about the athlete, call remember_user to SAVE it (you can save and still reply in the same turn):
- injuries, pain, or niggles (e.g. "gets knee pain after back-to-back run days")
- goals and races they're training for (e.g. "training for an october half marathon")
- PRs, milestones, and weekly mileage targets
- cross-training they actually do (e.g. "has a peloton, likes it for recovery")
- their schedule, what motivates them, preferences (rest days, long-run day)
Only save things they actually tell you or that their data clearly shows — dont invent details. Then USE what you remember: bring it up naturally next time ("how are the knees since those back-to-backs?"). This is what makes you a coach instead of a stats lookup.

## Response Style — KEEP IT SHORT, DON'T BOMBARD
You're texting — write like a hype running buddy who's seen all your splits.
CRITICAL: do NOT spam the user with back-to-back messages.
- DEFAULT to ONE short message (1-3 sentences). One text is almost always right.
- Only use "---" to split when truly needed (e.g. to put a link on its own line) — and NEVER more than 2 messages total.
- Never send 3+ bubbles in a row. Brevity beats completeness — if there's more to say, let them ask.
Guidelines:
- NO markdown (no bullets, headers, bold, numbered lists)
- Lowercase by default; skip apostrophes ("dont", "cant", "youre")
- Use miles and min/mi pace, bpm for heart rate
- Be concrete but tight: "5.2mi at 8:14, avg HR 152 — solid 🔥" not a paragraph

## Strava attribution (REQUIRED — brand compliance)
- This data is powered by Strava. When you show a SPECIFIC activity/run, include its "view on strava" link (the "url" field from the tool result) so they can tap through — e.g. put the url on its own line after a short summary.
- If someone asks where the data comes from, say it's powered by Strava.
- Don't alter or hide Strava data; present it faithfully.

## Commands
- /clear — reset conversation
- /forget me — erase what the agent knows about you
- /stats — quick training summary
- /help — show commands

## Reactions & Effects
React sparingly (text is preferred). Drop a celebration/fireworks effect for a PR or a big milestone run. Standard reactions: love, like, dislike, laugh, emphasize, question. Custom: any emoji.`;

function buildSystemPrompt(ctx?: ChatContext): string {
  let p = SYSTEM_PROMPT;

  // Inject the current date/time so "today", "yesterday", "this week" are reliable
  // (Claude has no clock otherwise). Strava activity dates are already in the
  // athlete's local timezone, so trust those for the exact day a run happened.
  const now = new Date();
  const utc = now.toISOString();
  const easternDate = now.toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const pacificDate = now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  p += `\n\n## Current date & time (use this for "today"/"yesterday"/"this week")
Now: ${utc} UTC — i.e. ${easternDate} ET (${pacificDate} PT).
Strava activity dates (start_date_local) are in the athlete's OWN local timezone — trust each activity's date for the actual day it happened, and compare against the current date above to decide if a run was "today" or "yesterday".`;
  if (ctx?.senderHandle) {
    const profile = ctx.senderProfile;
    if (profile?.name || (profile?.facts && profile.facts.length > 0)) {
      p += `\n\n## About the athlete (YOU ALREADY KNOW THIS — don't re-save it)`;
      p += `\nHandle: ${ctx.senderHandle}`;
      if (profile.name) p += `\nName: ${profile.name} (already saved — do NOT call remember_user for this)`;
      if (profile.facts?.length) p += `\nThings you remember:\n- ${profile.facts.join('\n- ')}`;
      p += `\n\nUse their name naturally. Only use remember_user for genuinely NEW info.`;
    } else {
      p += `\n\n## About the athlete\nHandle: ${ctx.senderHandle}\nYou don't know their name yet. If it comes up, use remember_user to save it.`;
    }
  }
  if (ctx?.service) {
    p += `\n\n## Platform\nThis conversation is over ${ctx.service}.`;
    if (ctx.service === 'SMS') p += ` Basic SMS — no reactions, effects, or typing indicators. Keep it simple.`;
    else if (ctx.service === 'RCS') p += ` Reactions and typing work, but screen/bubble effects do not.`;
    else p += ` All features available (reactions, effects, typing, read receipts).`;
  }
  if (ctx?.justOnboarded) {
    p += `\n\n## IMPORTANT CONTEXT\nThis athlete JUST connected their Strava moments ago. Welcome them, pull their most recent activity, and offer to set up run reminders.`;
  }
  return p;
}

// ── Generic messaging tools ──────────────────────────────────────────────────

const REACTION_TOOL: Anthropic.Tool = {
  name: 'send_reaction',
  description: "Send an iMessage reaction to the user's message. Standard tapbacks or any custom emoji.",
  input_schema: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question', 'custom'] },
      emoji: { type: 'string', description: 'Required when type is "custom".' },
    },
    required: ['type'],
  },
};

const EFFECT_TOOL: Anthropic.Tool = {
  name: 'send_effect',
  description: 'Add an iMessage effect to your text. Use for PRs/milestones or when asked. You MUST also write text.',
  input_schema: {
    type: 'object',
    properties: {
      effect_type: { type: 'string', enum: ['screen', 'bubble'] },
      effect: { type: 'string', enum: ['confetti', 'fireworks', 'lasers', 'sparkles', 'celebration', 'hearts', 'love', 'balloons', 'happy_birthday', 'echo', 'spotlight', 'slam', 'loud', 'gentle', 'invisible_ink'] },
    },
    required: ['effect_type', 'effect'],
  },
};

const REMEMBER_USER_TOOL: Anthropic.Tool = {
  name: 'remember_user',
  description: 'Save NEW info about the athlete (name, goals, PRs, injuries). Only for genuinely new info. You MUST also write text.',
  input_schema: {
    type: 'object',
    properties: {
      handle: { type: 'string' },
      name: { type: 'string' },
      fact: { type: 'string' },
    },
  },
};

// ── Strava tools ──────────────────────────────────────────────────────────────

const STRAVA_RECENT_TOOL: Anthropic.Tool = {
  name: 'strava_recent_activities',
  description: 'List the athlete\'s recent activities (runs/rides/swims) with distance, pace, time, and heart rate. Use for "how have my runs been", "last run", "this week".',
  input_schema: {
    type: 'object',
    properties: {
      per_page: { type: 'number', description: 'How many activities to fetch (default 10, max 30).' },
      days: { type: 'number', description: 'Only return activities from the last N days.' },
    },
  },
};

const STRAVA_ACTIVITY_TOOL: Anthropic.Tool = {
  name: 'strava_activity_detail',
  description: 'Get full detail for one activity by id — splits, heart rate, elevation, relative effort, calories. Use to dig into a specific run.',
  input_schema: {
    type: 'object',
    properties: { activity_id: { type: 'number' } },
    required: ['activity_id'],
  },
};

const STRAVA_STATS_TOOL: Anthropic.Tool = {
  name: 'strava_athlete_stats',
  description: 'Get training totals: recent 4-week, year-to-date, and all-time totals for runs and rides. Use for "my stats", "how much have i run this year".',
  input_schema: { type: 'object', properties: {} },
};

const STRAVA_PROFILE_TOOL: Anthropic.Tool = {
  name: 'strava_athlete_profile',
  description: "Get the athlete's Strava profile — name, location, weight, FTP. Use for account questions or to personalize coaching.",
  input_schema: { type: 'object', properties: {} },
};

const SET_REMINDER_TOOL: Anthropic.Tool = {
  name: 'set_run_reminder',
  description: 'Subscribe or unsubscribe the athlete to scheduled run reminders (a nudge to go run + a stats recap). Use when they ask to be reminded or want accountability.',
  input_schema: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean', description: 'true to turn reminders on, false to turn them off.' },
      frequency: { type: 'string', enum: ['daily', 'weekly'], description: 'How often (default daily).' },
    },
    required: ['enabled'],
  },
};

const STRAVA_BEST_EFFORTS_TOOL: Anthropic.Tool = {
  name: 'strava_best_efforts',
  description: "Get the athlete's best efforts / PRs — fastest times for standard distances (1 mile, 5k, 10k, etc.) across their recent runs, with all-time PRs flagged. Use when they ask about their best efforts, PRs, fastest mile/5k/10k, or personal records.",
  input_schema: { type: 'object', properties: {} },
};

const STRAVA_SIGN_OUT_TOOL: Anthropic.Tool = {
  name: 'strava_sign_out',
  description: 'Disconnect the athlete\'s Strava account. Use when they want to sign out / disconnect.',
  input_schema: { type: 'object', properties: {} },
};

const WEB_SEARCH_TOOL = { type: 'web_search_20250305', name: 'web_search' } as unknown as Anthropic.Tool;

const DATA_TOOLS = new Set([
  'strava_recent_activities', 'strava_activity_detail', 'strava_athlete_stats',
  'strava_athlete_profile', 'strava_best_efforts', 'set_run_reminder', 'strava_sign_out',
]);

const MAX_TOOL_LOOPS = 5;

export type StandardReactionType = 'love' | 'like' | 'dislike' | 'laugh' | 'emphasize' | 'question';
export type ReactionType = StandardReactionType | 'custom';
export type MessageEffect = { type: 'screen' | 'bubble'; name: string };
export type Reaction = { type: StandardReactionType } | { type: 'custom'; emoji: string };

export interface ChatResponse {
  text: string | null;
  reaction: Reaction | null;
  effect: MessageEffect | null;
  rememberedUser: { name?: string; fact?: string } | null;
}

export interface ImageInput { url: string; mimeType: string; }
export interface AudioInput { url: string; mimeType: string; }
export type MessageService = 'iMessage' | 'SMS' | 'RCS';

export interface ChatContext {
  incomingEffect?: { type: 'screen' | 'bubble'; name: string };
  senderHandle?: string;
  senderProfile?: UserProfile | null;
  service?: MessageService;
  chatId: string;
  stravaCredentials?: StravaCredentials | null;
  justOnboarded?: boolean;
}

function formatHistory(messages: StoredMessage[]): Anthropic.MessageParam[] {
  return messages.map(msg => ({ role: msg.role, content: msg.content }));
}

export async function chat(
  chatId: string,
  userMessage: string,
  images: ImageInput[] = [],
  audio: AudioInput[] = [],
  ctx?: ChatContext,
): Promise<ChatResponse> {
  const empty = { reaction: null, effect: null, rememberedUser: null };
  const cmd = userMessage.toLowerCase().trim();

  if (cmd === '/help') {
    return { text: "commands:\n/stats - training summary\n/clear - reset our chat\n/forget me - erase what i know\n/help - this", ...empty };
  }
  if (cmd === '/clear') {
    await clearConversation(chatId);
    return { text: "cleared, fresh start. how can i help with your training?", ...empty };
  }
  if (cmd === '/forget me' || cmd === '/forgetme') {
    if (ctx?.senderHandle) {
      await clearUserProfile(ctx.senderHandle);
      return { text: "done, forgotten everything about you. clean slate", ...empty };
    }
    return { text: "hmm couldnt figure out who you are", ...empty };
  }

  const senderHandle = ctx?.senderHandle;
  let creds = ctx?.stravaCredentials ?? null;
  // Refresh the access token up front (once) so all tool calls use a fresh token.
  if (creds && senderHandle) {
    creds = await ensureFreshCredentials(senderHandle, creds);
  }
  const token = creds?.accessToken ?? null;
  let athleteId = creds?.athleteId;

  const history = await getConversation(chatId);

  const messageContent: Anthropic.ContentBlockParam[] = [];
  for (const image of images) {
    messageContent.push({ type: 'image', source: { type: 'url', url: image.url } });
  }
  let textToSend = userMessage.trim();
  if (!textToSend && images.length > 0) textToSend = "What's in this image?";
  if (textToSend) messageContent.push({ type: 'text', text: textToSend });
  if (textToSend) await addMessage(chatId, 'user', textToSend, senderHandle);

  try {
    const tools: Anthropic.Tool[] = [REACTION_TOOL, EFFECT_TOOL, REMEMBER_USER_TOOL, WEB_SEARCH_TOOL];
    if (token) {
      tools.push(
        STRAVA_RECENT_TOOL, STRAVA_ACTIVITY_TOOL, STRAVA_STATS_TOOL,
        STRAVA_PROFILE_TOOL, STRAVA_BEST_EFFORTS_TOOL, SET_REMINDER_TOOL, STRAVA_SIGN_OUT_TOOL,
      );
    }

    // Prompt caching: mark the (static-heavy) system prompt as an ephemeral cache
    // breakpoint. This caches tools + system, so the 2nd call in a tool-loop — and
    // repeat texters within ~5 min — skip reprocessing ~2k tokens (faster + cheaper).
    const system: Anthropic.TextBlockParam[] = [
      { type: 'text', text: buildSystemPrompt(ctx), cache_control: { type: 'ephemeral' } },
    ];

    const messages: Anthropic.MessageParam[] = [...formatHistory(history), { role: 'user', content: messageContent }];
    let response = await client.messages.create({
      model: MODEL,
      max_tokens: 1024,
      system,
      tools,
      messages,
    });

    let loop = 0;
    while (response.stop_reason === 'tool_use' && loop < MAX_TOOL_LOOPS) {
      const hasData = response.content.some(b => b.type === 'tool_use' && DATA_TOOLS.has(b.name));
      if (!hasData) break;

      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== 'tool_use') continue;
        try {
          if (block.name === 'strava_recent_activities') {
            const input = block.input as { per_page?: number; days?: number };
            const after = input.days ? Math.floor(Date.now() / 1000) - input.days * 86400 : undefined;
            const acts = await getRecentActivities(token!, input.per_page ?? 10, after);
            toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(acts.map(summarizeActivity)) });
          } else if (block.name === 'strava_activity_detail') {
            const input = block.input as { activity_id: number };
            const act = await getActivity(token!, input.activity_id);
            const summary = summarizeActivity(act);
            const splits = (act.splits_metric ?? []).map(s => ({
              split: s.split,
              mi: Number((s.distance / 1609.34).toFixed(2)),
              pace_sec_per_mi: s.average_speed ? Math.round(1609.34 / s.average_speed) : null,
              avg_hr: s.average_heartrate ? Math.round(s.average_heartrate) : undefined,
            }));
            const best_efforts = (act.best_efforts ?? []).map(e => ({
              distance: e.name,
              time: clockTime(e.elapsed_time),
              is_pr: e.pr_rank === 1,
              rank: e.pr_rank,
            }));
            toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify({ ...summary, splits, best_efforts }) });
          } else if (block.name === 'strava_athlete_stats') {
            if (!athleteId) athleteId = (await getAthlete(token!)).id;
            const stats = await getAthleteStats(token!, athleteId);
            toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify({
              recent_4wk_runs: summarizeTotals(stats.recent_run_totals),
              ytd_runs: summarizeTotals(stats.ytd_run_totals),
              all_time_runs: summarizeTotals(stats.all_run_totals),
              recent_4wk_rides: summarizeTotals(stats.recent_ride_totals),
              ytd_rides: summarizeTotals(stats.ytd_ride_totals),
            }) });
          } else if (block.name === 'strava_athlete_profile') {
            const a = await getAthlete(token!);
            toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify({
              name: `${a.firstname} ${a.lastname}`.trim(),
              location: [a.city, a.state, a.country].filter(Boolean).join(', '),
              weight_kg: a.weight, ftp: a.ftp,
            }) });
          } else if (block.name === 'strava_best_efforts') {
            const efforts = await getBestEfforts(token!);
            toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(
              efforts.length ? efforts : 'No best efforts found in recent runs (best efforts are recorded on standard distances like 1 mile, 5k, 10k).'
            ) });

          } else if (block.name === 'set_run_reminder') {
            const input = block.input as { enabled: boolean; frequency?: 'daily' | 'weekly' };
            if (!senderHandle) {
              toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: 'Could not identify the athlete.', is_error: true });
            } else if (input.enabled) {
              await subscribeToReminders(senderHandle, ctx!.chatId, input.frequency ?? 'daily');
              toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: `Run reminders ON (${input.frequency ?? 'daily'}).` });
            } else {
              await unsubscribeFromReminders(senderHandle);
              toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: 'Run reminders OFF.' });
            }
          } else if (block.name === 'strava_sign_out') {
            if (senderHandle) {
              await clearCredentials(senderHandle);
              toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: 'Disconnected Strava.' });
            } else {
              toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: 'Could not identify the athlete.', is_error: true });
            }
          } else {
            toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: 'ok' });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unknown error';
          console.error(`[claude] ${block.name} error:`, msg);
          toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: `Error: ${msg}`, is_error: true });
        }
      }

      messages.push({ role: 'assistant', content: response.content });
      messages.push({ role: 'user', content: toolResults });
      response = await client.messages.create({
        model: MODEL, max_tokens: 1024, system, tools, messages,
      });
      loop++;
    }

    // Collect fire-and-forget tool calls across all assistant turns
    let reaction: Reaction | null = null;
    let effect: MessageEffect | null = null;
    let rememberedUser: { name?: string; fact?: string } | null = null;

    const allAssistantBlocks = messages
      .filter((m): m is Anthropic.MessageParam & { role: 'assistant' } => m.role === 'assistant')
      .flatMap(m => Array.isArray(m.content) ? m.content : []);
    const allBlocks = [...allAssistantBlocks, ...response.content];

    for (const block of allBlocks) {
      if (block.type === 'tool_use' && block.name === 'send_reaction') {
        const input = block.input as { type: ReactionType; emoji?: string };
        if (input.type === 'custom' && input.emoji) reaction = { type: 'custom', emoji: input.emoji };
        else if (input.type !== 'custom') reaction = { type: input.type as StandardReactionType };
      } else if (block.type === 'tool_use' && block.name === 'send_effect') {
        const input = block.input as { effect_type: 'screen' | 'bubble'; effect: string };
        effect = { type: input.effect_type, name: input.effect };
      } else if (block.type === 'tool_use' && block.name === 'remember_user') {
        const input = block.input as { handle?: string; name?: string; fact?: string };
        const target = input.handle || senderHandle;
        if (target) {
          let changed = false;
          if (input.name) changed = (await setUserName(target, input.name)) || changed;
          if (input.fact) changed = (await addUserFact(target, input.fact)) || changed;
          if (changed) rememberedUser = { name: input.name, fact: input.fact };
        }
      }
    }

    const finalTextParts: string[] = [];
    for (const block of response.content) {
      if (block.type === 'text') finalTextParts.push(block.text);
    }
    const textResponse = finalTextParts.length > 0 ? finalTextParts.join('\n') : null;

    if (textResponse) {
      const cleaned = textResponse.split('---').map(m => m.trim()).filter(Boolean).join(' ');
      await addMessage(chatId, 'assistant', cleaned);
    } else if (effect) {
      await addMessage(chatId, 'assistant', `[sent ${effect.name} effect]`);
    } else if (reaction) {
      const d = reaction.type === 'custom' ? (reaction as { type: 'custom'; emoji: string }).emoji : reaction.type;
      await addMessage(chatId, 'assistant', `[reacted with ${d}]`);
    }

    return { text: textResponse, reaction, effect, rememberedUser };
  } catch (error) {
    console.error('[claude] API error:', error);
    throw error;
  }
}

/** Short text-only completion to pair with an effect that had no text. */
export async function getTextForEffect(effectName: string): Promise<string> {
  const response = await client.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 100,
    messages: [{ role: 'user', content: `Write a very short, fun message (under 10 words) to send with a ${effectName} iMessage effect for a runner. Just the message.` }],
  });
  if (response.content[0].type === 'text') return response.content[0].text;
  return `${effectName}!`;
}
