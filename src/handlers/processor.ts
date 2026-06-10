/**
 * Lambda #2 — "Processor"
 * Triggered by SQS. Runs the message pipeline: load state, connect flow,
 * Claude tool-use loop, Strava API, reply via Linq, persist state.
 */
import type { SQSHandler, SQSRecord } from 'aws-lambda';
import type { MessageReceivedEvent } from '../webhook/types.js';
import { extractTextContent, extractImageUrls, extractAudioUrls } from '../webhook/types.js';
import { sendMessage, markAsRead, startTyping, sendReaction, getChat, shareContactCard } from '../linq/client.js';
import { chat, getTextForEffect } from '../claude/client.js';
import { getUserProfile, addMessage } from '../state/conversation.js';
import {
  getUser, createUser, loadUserContext, consumeJustOnboarded,
  setCredentials, clearSignedOut, generateMagicLink, buildConnectMessage,
  wasConnectPromptedRecently, markConnectPrompted,
  wasContactShared, markContactShared,
  getConnectedAthleteCount, isWaitlisted, addToWaitlist, subscribeToReminders,
} from '../auth/index.js';

const STRAVA_ATHLETE_QUOTA = Number(process.env.STRAVA_ATHLETE_QUOTA || '10');
import { isOAuthConfigured } from '../strava/index.js';
import { redactPhone } from '../utils/redact.js';

function cleanResponse(text: string): string {
  return text
    .replace(/\n\s*-\s*/g, ' - ')
    .replace(/(?<!\w)_([^_]+)_(?!\w)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(?<!\w)\*([^*]+)\*(?!\w)/g, '$1')
    .replace(/  +/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Strava access tokens are 40-char lowercase hex (when pasted directly).
const STRAVA_TOKEN_RE = /^[a-f0-9]{40}$/;

export const handler: SQSHandler = async (event) => {
  for (const record of event.Records) {
    try {
      await processRecord(record);
    } catch (error) {
      console.error('[processor] Error processing record:', error);
      throw error; // let it go to the DLQ
    }
  }
};

async function processRecord(record: SQSRecord): Promise<void> {
  const webhookEvent = JSON.parse(record.body) as MessageReceivedEvent;
  const { chat_id: chatId, from, message, service } = webhookEvent.data;
  const messageId = message.id;

  const text = extractTextContent(message.parts);
  const images = extractImageUrls(message.parts);
  const audio = extractAudioUrls(message.parts);
  const incomingEffect = message.effect;
  const incomingReplyTo = message.reply_to;

  const start = Date.now();
  console.log(`[processor] Processing message from ${redactPhone(from)}`);

  // Native Linq UX: mark read + show typing, fetch chat + profile — all in parallel
  const [, , chatInfo, senderProfile] = await Promise.all([
    markAsRead(chatId), startTyping(chatId), getChat(chatId), getUserProfile(from),
  ]);
  console.log(`[timing] parallel init: ${Date.now() - start}ms`);

  // Share the bot's contact card once per chat so the user can save it as a named contact.
  if (!(await wasContactShared(chatId))) {
    try {
      await shareContactCard(chatId);
      await markContactShared(chatId);
      console.log(`[processor] Shared contact card with ${redactPhone(from)}`);
    } catch (err) {
      console.error('[processor] shareContactCard failed:', err);
    }
  }

  // ── Direct token paste (40-char hex Strava access token) ────────────────
  const trimmedText = text.trim();
  if (STRAVA_TOKEN_RE.test(trimmedText)) {
    console.log(`[processor] ${redactPhone(from)} pasted a Strava token`);
    if (!(await getUser(from))) await createUser(from);
    await setCredentials(from, { accessToken: trimmedText });
    await clearSignedOut(from);
    await sendMessage(chatId, `nice, your strava is connected 🏃`);
    await new Promise(r => setTimeout(r, 700));
    await sendMessage(chatId, `text me anytime for your stats, last run, or heart rate — or say "remind me to run" and ill keep you honest`);
    return;
  }

  // ── Connect flow: no credentials yet ────────────────────────────────────
  const userCtx = await loadUserContext(from);
  if (!userCtx) {
    if (!(await getUser(from))) {
      await createUser(from);
      console.log(`[processor] New athlete: ${redactPhone(from)}`);
    }

    // ── Capacity gate: if we're at the Strava connected-athlete quota, waitlist
    //    the user (and auto-subscribe them to generic run nudges) instead of sending
    //    them to Strava — so they never hit Strava's 403 capacity page.
    const connectedCount = await getConnectedAthleteCount();
    if (connectedCount >= STRAVA_ATHLETE_QUOTA) {
      if (await isWaitlisted(from)) {
        await sendMessage(chatId, `youre still on the waitlist — ill text you the moment a spot opens 🏃 (and ill keep nudging you to run in the meantime)`);
        return;
      }
      await addToWaitlist(from, chatId);
      await subscribeToReminders(from, chatId, 'daily'); // generic nudges while they wait
      await sendMessage(chatId, `were at capacity right now, but youre on the waitlist — ill text you the moment strava lets us add more 🏃 in the meantime ill still nudge you to get out and run`);
      console.log(`[processor] Waitlisted ${redactPhone(from)} (${connectedCount}/${STRAVA_ATHLETE_QUOTA} full)`);
      return;
    }

    // Cooldown: if we already sent the connect link recently, just nudge — don't re-spam the whole sequence.
    if (await wasConnectPromptedRecently(from)) {
      console.log(`[processor] Connect already prompted recently for ${redactPhone(from)} — sending short nudge`);
      await sendMessage(chatId, `youre almost there — just tap the strava link i sent above to connect 👆`);
      return;
    }
    await markConnectPrompted(from);

    if (isOAuthConfigured()) {
      // Beautiful native path: magic link → "Connect with Strava" OAuth
      const link = await generateMagicLink(from, chatId);
      const parts = buildConnectMessage(link).split('---').map(s => s.trim()).filter(Boolean);
      for (let i = 0; i < parts.length; i++) {
        await sendMessage(chatId, parts[i]);
        if (i < parts.length - 1) await new Promise(r => setTimeout(r, 500));
      }
    } else {
      // Fallback: paste an access token
      await sendMessage(chatId, `hey! im your strava running coach — i track your runs, stats and heart rate, and nudge you to lace up`);
      await new Promise(r => setTimeout(r, 600));
      await sendMessage(chatId, `to connect, paste your strava access token here — grab it from your strava api settings (developers.strava.com), it needs activity:read_all`);
    }
    return;
  }

  // ── Main Claude response ────────────────────────────────────────────────
  const justOnboarded = await consumeJustOnboarded(from);
  const { text: responseText, reaction, effect, rememberedUser } = await chat(chatId, text, images, audio, {
    incomingEffect,
    senderHandle: from,
    senderProfile,
    service,
    chatId,
    stravaCredentials: userCtx.stravaCredentials,
    justOnboarded,
  });
  console.log(`[timing] claude: ${Date.now() - start}ms`);
  if (rememberedUser) console.log(`[processor] Saved user info for ${redactPhone(from)}`);

  if (reaction) await sendReaction(messageId, reaction);

  let finalText = responseText;
  if (!finalText && effect) finalText = await getTextForEffect(effect.name);

  if (finalText) {
    let messages = finalText.split('---').map(m => cleanResponse(m)).filter(m => m.length > 0);
    // Hard anti-spam cap: never send more than 2 bubbles. Merge any overflow into the second.
    if (messages.length > 2) {
      messages = [messages[0], messages.slice(1).join(' ')];
    }
    const replyTo = incomingReplyTo ? { message_id: messageId } : undefined;
    for (let i = 0; i < messages.length; i++) {
      const isLast = i === messages.length - 1;
      const messageEffect = isLast ? effect ?? undefined : undefined;
      const messageReplyTo = i === 0 ? replyTo : undefined;
      await sendMessage(chatId, messages[i], messageEffect, messageReplyTo);
      if (!isLast) await new Promise(r => setTimeout(r, 400 + Math.random() * 400));
    }
  } else if (reaction) {
    const d = reaction.type === 'custom' ? (reaction as { type: 'custom'; emoji: string }).emoji : reaction.type;
    await addMessage(chatId, 'assistant', `[reacted with ${d}]`);
  }

  console.log(`[processor] Done for ${redactPhone(from)} (${Date.now() - start}ms)`);
}
