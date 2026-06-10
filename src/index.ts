/**
 * Local dev server (Express). In production the app runs as Lambda handlers
 * (see src/handlers/*). Run with: npm run dev
 */
import 'dotenv/config';
import express from 'express';
import { createWebhookHandler } from './webhook/handler.js';
import { sendMessage, markAsRead, startTyping, sendReaction, getChat } from './linq/client.js';
import { chat, getTextForEffect } from './claude/client.js';
import { getUserProfile, addMessage } from './state/conversation.js';
import {
  getUser, createUser, loadUserContext, consumeJustOnboarded,
  setCredentials, clearSignedOut,
} from './auth/index.js';

function cleanResponse(text: string): string {
  return text
    .replace(/\n\s*-\s*/g, ' - ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/  +/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const STRAVA_TOKEN_RE = /^[a-f0-9]{40}$/;
const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.json({ limit: '50kb' }));

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.post('/linq-webhook', createWebhookHandler(async (chatId, from, text, messageId, images, audio, incomingEffect, incomingReplyTo, service) => {
  await Promise.all([markAsRead(chatId), startTyping(chatId)]);
  const [chatInfo, senderProfile] = await Promise.all([getChat(chatId), getUserProfile(from)]);

  const trimmed = text.trim();
  if (STRAVA_TOKEN_RE.test(trimmed)) {
    if (!(await getUser(from))) await createUser(from);
    await setCredentials(from, { accessToken: trimmed });
    await clearSignedOut(from);
    await sendMessage(chatId, `nice, your strava is connected 🏃`);
    return;
  }

  const userCtx = await loadUserContext(from);
  if (!userCtx) {
    if (!(await getUser(from))) await createUser(from);
    await sendMessage(chatId, `hey! im your strava running coach — paste your strava access token (developers.strava.com, needs activity:read_all) to connect`);
    return;
  }

  const justOnboarded = await consumeJustOnboarded(from);
  const { text: responseText, reaction, effect } = await chat(chatId, text, images, audio, {
    incomingEffect, senderHandle: from, senderProfile, service: service as 'iMessage' | 'SMS' | 'RCS',
    chatId, stravaCredentials: userCtx.stravaCredentials, justOnboarded,
  });

  if (reaction) await sendReaction(messageId, reaction);
  let finalText = responseText;
  if (!finalText && effect) finalText = await getTextForEffect(effect.name);
  if (finalText) {
    const messages = finalText.split('---').map(m => cleanResponse(m)).filter(Boolean);
    const replyTo = incomingReplyTo ? { message_id: messageId } : undefined;
    for (let i = 0; i < messages.length; i++) {
      const isLast = i === messages.length - 1;
      await sendMessage(chatId, messages[i], isLast ? effect ?? undefined : undefined, i === 0 ? replyTo : undefined);
      if (!isLast) await new Promise(r => setTimeout(r, 500));
    }
  }
}));

if (!process.env.AWS_LAMBDA_FUNCTION_NAME) {
  app.listen(PORT, () => {
    console.log(`\n🏃 Linq Strava Agent — http://localhost:${PORT}`);
    console.log(`   POST /linq-webhook   GET /health`);
    console.log(`   1) ngrok http ${PORT}  2) set webhook in Linq Blue  3) text your number\n`);
  });
}

export { app };
