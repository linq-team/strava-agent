/**
 * Lambda #1 — "Receiver"
 * Handles API Gateway HTTP events:
 *   POST /linq-webhook         → validate + enqueue to SQS → 200 fast
 *   GET  /auth/setup           → Strava connect page (OAuth button or token paste)
 *   GET  /auth/strava          → redirect to Strava OAuth authorize
 *   GET  /auth/strava/callback → exchange code, store creds, welcome the athlete
 *   POST /auth/setup/submit    → store a pasted access token
 *   GET  /health               → health check
 */
import crypto from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { isMessageReceivedEvent, extractTextContent, extractImageUrls, extractAudioUrls } from '../webhook/types.js';
import type { WebhookEvent, MessagePart } from '../webhook/types.js';
import {
  verifyAuthToken, verifyMagicLinkToken, getAuthTokenChatId,
  setCredentials, createUser, getUser, clearSignedOut,
} from '../auth/index.js';
import { isOAuthConfigured, buildAuthorizeUrl, exchangeCode, getRecentActivities, summarizeActivity } from '../strava/index.js';
import { sendMessage, markAsRead, startTyping } from '../linq/client.js';
import { redactPhone } from '../utils/redact.js';

const sqs = new SQSClient({});
const QUEUE_URL = process.env.SQS_QUEUE_URL!;
const WEBHOOK_SIGNING_SECRET = process.env.LINQ_WEBHOOK_SIGNING_SECRET || '';

/**
 * Verify Linq's webhook HMAC. Signature = hex HMAC-SHA256 over `${timestamp}.${rawBody}`
 * in header X-Webhook-Signature (timestamp in X-Webhook-Timestamp). Fails closed when a
 * secret is configured; allows through (dev) only when no secret is set.
 */
function verifyLinqSignature(event: APIGatewayProxyEventV2, rawBody: string): boolean {
  if (!WEBHOOK_SIGNING_SECRET) return true; // not configured (dev)
  const headers = event.headers || {};
  const sig = headers['x-webhook-signature'];
  const ts = headers['x-webhook-timestamp'];
  if (!sig || !ts) return false;
  const expected = crypto.createHmac('sha256', WEBHOOK_SIGNING_SECRET).update(`${ts}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Derive the public base URL from the incoming API Gateway request (avoids a template cycle). */
function baseUrlFromEvent(event: APIGatewayProxyEventV2): string {
  return process.env.BASE_URL || `https://${event.requestContext.domainName}`;
}

const botNumbers = process.env.LINQ_AGENT_BOT_NUMBERS?.split(',').map(p => p.trim()).filter(Boolean) || [];
const ignoredSenders = process.env.IGNORED_SENDERS?.split(',').map(p => p.trim()).filter(Boolean) || [];
const allowedSenders = process.env.ALLOWED_SENDERS?.split(',').map(p => p.trim()).filter(Boolean) || [];

/** Normalize a phone to its last 10 digits so "+14155551234", "14155551234", "(415) 555-1234" all match. */
const phoneDigits = (p: string): string => (p || '').replace(/\D/g, '').slice(-10);
const botDigits = botNumbers.map(phoneDigits);

/** Linq Blue's actual message.received payload (handle-based). */
interface LinqHandle { handle: string; is_me?: boolean; service?: string; }
interface LinqMessageData {
  id: string;
  direction?: 'inbound' | 'outbound';
  service?: 'iMessage' | 'SMS' | 'RCS';
  effect?: { type: 'screen' | 'bubble'; name: string } | null;
  reply_to?: { message_id: string; part_index?: number } | null;
  parts?: MessagePart[];
  sender_handle?: LinqHandle;
  chat?: { id: string; is_group?: boolean; owner_handle?: LinqHandle };
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const method = event.requestContext.http.method;
  const path = event.rawPath;
  console.log(`[receiver] ${method} ${path}`);

  if (path === '/health' && method === 'GET') return json(200, { status: 'ok', timestamp: new Date().toISOString() });
  if (path === '/og.svg' && method === 'GET') return ogImage();
  if (path === '/auth/setup' && method === 'GET') return handleSetupPage(event);
  if (path === '/auth/strava' && method === 'GET') return handleStravaRedirect(event);
  if (path === '/auth/strava/callback' && method === 'GET') return handleStravaCallback(event);
  if (path === '/auth/setup/submit' && method === 'POST') return handleTokenSubmit(event);
  if (path === '/linq-webhook' && method === 'POST') return handleWebhook(event);
  return json(404, { error: 'Not found' });
}

// ── Webhook (validate + SQS enqueue) ────────────────────────────────────────

async function handleWebhook(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  if (!event.body) return json(400, { error: 'Missing body' });
  const rawBody = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;

  const sigValid = verifyLinqSignature(event, rawBody);
  const enforce = process.env.WEBHOOK_ENFORCE_SIGNATURE === 'true';
  console.log(`[webhook] sigcheck valid=${sigValid} enforce=${enforce} headers=${JSON.stringify(Object.keys(event.headers || {}))}`);
  if (!sigValid && enforce) {
    console.warn('[webhook] REJECTED: invalid or missing HMAC signature');
    return json(401, { error: 'invalid signature' });
  }

  let webhookEvent: WebhookEvent;
  try {
    webhookEvent = JSON.parse(rawBody);
  } catch {
    return json(400, { error: 'Invalid JSON' });
  }

  if (webhookEvent.event_type !== 'message.received') {
    console.log(`[webhook] ignoring event_type=${webhookEvent.event_type}`);
    return json(200, { received: true });
  }

  // Linq's real message.received payload shape (handle-based, not flat phone fields).
  const d = webhookEvent.data as unknown as LinqMessageData;
  const chat_id = d.chat?.id;
  const from = d.sender_handle?.handle;
  const recipient_phone = d.chat?.owner_handle?.handle;
  const is_from_me = d.sender_handle?.is_me === true || d.direction === 'outbound';
  const service = d.service;
  const parts = d.parts ?? [];

  console.log(`[webhook] message.received from=${redactPhone(from)} to=${recipient_phone} fromMe=${is_from_me} group=${d.chat?.is_group}`);

  if (!chat_id || !from) {
    console.log(`[webhook] skip: missing chat_id or sender`);
    return json(200, { received: true });
  }
  if (botDigits.length > 0 && !botDigits.includes(phoneDigits(recipient_phone || ''))) {
    console.log(`[webhook] skip: recipient ${recipient_phone} not one of this bot's numbers`);
    return json(200, { received: true });
  }
  if (is_from_me) {
    console.log(`[webhook] skip: message is from me`);
    return json(200, { received: true });
  }
  if (allowedSenders.length > 0 && !allowedSenders.includes(from)) {
    console.log(`[webhook] skip: sender not in allowed list`);
    return json(200, { received: true });
  }
  if (ignoredSenders.includes(from)) {
    console.log(`[webhook] skip: ignored sender`);
    return json(200, { received: true });
  }

  const text = extractTextContent(parts);
  const images = extractImageUrls(parts);
  const audio = extractAudioUrls(parts);
  if (!text.trim() && images.length === 0 && audio.length === 0) {
    console.log(`[webhook] skip: empty message`);
    return json(200, { received: true });
  }

  // Normalize into the shape the processor expects, then enqueue.
  const normalized = {
    event_type: 'message.received',
    event_id: webhookEvent.event_id || d.id,
    data: {
      chat_id,
      from,
      recipient_phone,
      service,
      message: { id: d.id, parts, effect: d.effect ?? undefined, reply_to: d.reply_to ?? undefined },
    },
  };

  // Fire read-receipt + typing indicator IMMEDIATELY (the receiver is fast/warm),
  // so the user sees "Read" + "…" within ~150ms instead of waiting for the
  // cold-start-prone processor. The processor re-asserts typing for long Claude calls.
  await Promise.all([
    sqs.send(new SendMessageCommand({
      QueueUrl: QUEUE_URL,
      MessageBody: JSON.stringify(normalized),
      MessageGroupId: chat_id,
      MessageDeduplicationId: d.id,
    })),
    markAsRead(chat_id).catch(e => console.error('[webhook] markAsRead failed:', e)),
    startTyping(chat_id).catch(e => console.error('[webhook] startTyping failed:', e)),
  ]);
  console.log(`[webhook] Enqueued + read/typing fired for ${redactPhone(from)}`);
  return json(200, { received: true });
}

// ── Strava OAuth ────────────────────────────────────────────────────────────

async function handleStravaRedirect(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const token = event.queryStringParameters?.token;
  if (!token || !(await verifyAuthToken(token))) {
    return html(400, errorPage('Link expired', 'This link is invalid or expired. Text the agent for a new one.'));
  }
  const redirectUri = `${baseUrlFromEvent(event)}/auth/strava/callback`;
  return { statusCode: 302, headers: { Location: buildAuthorizeUrl(redirectUri, token) }, body: '' };
}

async function handleStravaCallback(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const code = event.queryStringParameters?.code;
  const state = event.queryStringParameters?.state; // our magic-link token
  if (!code || !state) return html(400, errorPage('Missing authorization', 'Strava did not return an authorization code. Try again.'));

  const chatId = await getAuthTokenChatId(state);
  const phoneNumber = await verifyMagicLinkToken(state);
  if (!phoneNumber) return html(400, errorPage('Link expired', 'This connection link expired. Text the agent for a new one.'));

  try {
    const tok = await exchangeCode(code);
    if (!(await getUser(phoneNumber))) await createUser(phoneNumber);
    await setCredentials(phoneNumber, {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: tok.expires_at,
      athleteId: tok.athlete?.id,
    });
    await clearSignedOut(phoneNumber);
    console.log(`[auth] Strava connected for ${redactPhone(phoneNumber)}`);

    if (chatId) {
      // Proactive first value: greet + immediately show their actual last run (templated, fast).
      // Awaited so it reliably sends before the Lambda freezes.
      try {
        await sendMessage(chatId, `youre connected 🏃 powered by strava`);
        let secondLine = `text me for your stats, last run, or heart rate anytime — or say "remind me to run" 🏃`;
        try {
          const acts = await getRecentActivities(tok.access_token, 5);
          const lastRun = acts.find(a => a.type === 'Run') ?? acts[0];
          if (lastRun) {
            const s = summarizeActivity(lastRun);
            let r = `your last ${lastRun.type === 'Run' ? 'run' : lastRun.type.toLowerCase()}: ${s.miles}mi`;
            if (s.pace) r += ` at ${s.pace}`;
            if (s.avg_heartrate) r += `, avg HR ${s.avg_heartrate}`;
            r += ` 🔥 ask me for your week, stats, or heart rate anytime`;
            secondLine = r;
          }
        } catch (e) {
          console.error('[auth] last-run fetch failed (non-fatal):', e);
        }
        await new Promise(r => setTimeout(r, 700));
        await sendMessage(chatId, secondLine);
      } catch (err) {
        console.error('[auth] welcome send failed:', err);
      }
    }
    return html(200, successPage());
  } catch (err) {
    console.error('[auth] code exchange failed:', err);
    const msg = err instanceof Error ? err.message : '';
    // Strava app connected-athlete quota hit — show a friendly capacity message.
    if (/limit of connected athletes|403/i.test(msg)) {
      if (chatId) {
        sendMessage(chatId, `youre on the list! were at capacity right now but i just added you — ill text you the moment a spot opens 🏃`).catch(() => {});
      }
      return html(200, errorPage('Almost there', "We're at capacity right now — you've been added to the waitlist. We'll text you the moment a spot opens."));
    }
    return html(500, errorPage('Connection failed', 'Could not connect your Strava. Text the agent to try again.'));
  }
}

// ── Token paste (fallback when OAuth not configured) ────────────────────────

async function handleSetupPage(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const token = event.queryStringParameters?.token;
  if (!token || !(await verifyAuthToken(token))) {
    return html(400, errorPage('Link expired', 'This link is invalid or already used. Text the agent for a new one.'));
  }
  const safe = token.replace(/[&<>"'`/\\]/g, '');
  const base = baseUrlFromEvent(event);
  return html(200, isOAuthConfigured() ? oauthPage(safe, base) : tokenPastePage(safe, base));
}

async function handleTokenSubmit(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  if (!event.body) return json(400, { error: 'Missing body' });
  let body: { token?: string; accessToken?: string };
  try {
    body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString() : event.body);
  } catch {
    return json(400, { error: 'Invalid JSON' });
  }
  const { token, accessToken } = body;
  if (!token || !accessToken) return json(400, { error: 'Missing fields' });
  const trimmed = accessToken.trim();
  if (trimmed.length < 20 || trimmed.length > 200) return json(400, { error: 'That does not look like a valid access token.' });

  const chatId = await getAuthTokenChatId(token);
  const phoneNumber = await verifyMagicLinkToken(token);
  if (!phoneNumber) return json(400, { error: 'Invalid or expired link. Text the agent for a new one.' });

  if (!(await getUser(phoneNumber))) await createUser(phoneNumber);
  await setCredentials(phoneNumber, { accessToken: trimmed });
  await clearSignedOut(phoneNumber);

  if (chatId) {
    sendMessage(chatId, `nice, your strava is connected 🏃`)
      .then(() => new Promise(r => setTimeout(r, 700)))
      .then(() => sendMessage(chatId, `text me for your stats, last run, or heart rate anytime`))
      .catch(err => console.error('[auth] welcome send failed:', err));
  }
  return json(200, { success: true });
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function json(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return { statusCode, headers: { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' }, body: JSON.stringify(body) };
}
function html(statusCode: number, body: string): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Cache-Control': 'no-store',
    },
    body,
  };
}

const BRAND = '#fc4c02'; // Strava orange

function baseStyles(): string {
  return `
    * { margin:0; padding:0; box-sizing:border-box; }
    body { font-family:system-ui,-apple-system,sans-serif; background:#0a0a0a; color:#fff; min-height:100vh; display:flex; justify-content:center; align-items:flex-start; padding:0 20px; -webkit-font-smoothing:antialiased; }
    .container { max-width:520px; width:100%; }
    .header-bar { display:flex; align-items:center; justify-content:center; gap:10px; padding:28px 0; border-bottom:1px solid #1d1d1d; margin-bottom:36px; }
    .mark { font-size:22px; font-weight:800; letter-spacing:-0.5px; color:${BRAND}; }
    .sub { font-size:13px; color:#8a8a8a; }
    .card { background:#111; border:1px solid #1d1d1d; border-radius:16px; padding:36px 32px; }
    h1 { font-size:24px; font-weight:600; margin-bottom:8px; letter-spacing:-0.3px; }
    .muted { color:#a1a1a1; font-size:15px; line-height:1.5; }
    .btn { display:block; text-align:center; padding:16px; background:${BRAND}; color:#fff; border:none; border-radius:100px; font-size:16px; font-weight:700; cursor:pointer; text-decoration:none; margin-top:24px; }
    .btn:active { transform:scale(.98); }
    input { width:100%; padding:14px 16px; background:#0a0a0a; border:1px solid #262626; border-radius:10px; color:#fff; font-family:'SF Mono',monospace; font-size:13px; outline:none; margin-top:18px; }
    input:focus { border-color:${BRAND}; }
    .footer-text { text-align:center; color:#6b6b6b; font-size:13px; padding:24px 0 40px; }
    .accent { color:${BRAND}; text-decoration:none; }
    .err { color:#ff5252; font-size:13px; margin-top:12px; display:none; }
    .success-wrap { text-align:center; padding:48px 0; }
  `;
}

function shell(inner: string, baseUrl?: string): string {
  const title = 'Strava Coach — your AI running coach';
  const desc = "Connect Strava to get your runs, stats & heart rate by text — plus a nudge when it's time to lace up. Built on Linq + Claude.";
  const og = baseUrl ? `
<meta property="og:type" content="website">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:image" content="${baseUrl}/og.svg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${desc}">
<meta name="twitter:image" content="${baseUrl}/og.svg">` : '';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Strava Coach — Connect</title>${og}<style>${baseStyles()}</style></head>
<body><div class="container">
<div class="header-bar"><span class="mark">STRAVA</span><span class="sub">coach · on Linq</span></div>
<div class="card">${inner}</div>
<p class="footer-text">Powered by <a href="https://www.strava.com" class="accent">Strava</a> · Built on <a href="https://linqapp.com" class="accent">Linq</a> + Claude</p>
</div></body></html>`;
}

function oauthPage(token: string, baseUrl?: string): string {
  return shell(`
    <h1>Connect Strava</h1>
    <p class="muted">Link your Strava so your coach can pull your runs, stats, and heart rate.</p>
    <a class="btn" href="/auth/strava?token=${token}">Connect with Strava</a>
  `, baseUrl);
}

function tokenPastePage(token: string, baseUrl?: string): string {
  return shell(`
    <h1>Connect Strava</h1>
    <p class="muted">Paste your Strava access token (from developers.strava.com — needs <code style="color:${BRAND}">activity:read_all</code>).</p>
    <form id="f" onsubmit="return go(event)">
      <input id="t" placeholder="strava access token" required>
      <p class="err" id="e"></p>
      <button class="btn" type="submit" id="b">Connect</button>
    </form>
    <div class="success-wrap" id="ok" style="display:none"><h1>You're all set ✓</h1><p class="muted">Head back to iMessage and text your coach.</p></div>
    <script>
      async function go(ev){ev.preventDefault();var b=document.getElementById('b'),e=document.getElementById('e');e.style.display='none';
      var t=document.getElementById('t').value.trim();if(!t){e.textContent='enter your token';e.style.display='block';return false;}
      b.disabled=true;b.textContent='Connecting...';
      try{var r=await fetch('/auth/setup/submit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:'${token}',accessToken:t})});
      var d=await r.json();if(!r.ok)throw new Error(d.error||'failed');
      document.getElementById('f').style.display='none';document.getElementById('ok').style.display='block';}
      catch(err){e.textContent=err.message;e.style.display='block';b.disabled=false;b.textContent='Connect';}return false;}
    </script>
  `, baseUrl);
}

function successPage(): string {
  return shell(`<div class="success-wrap"><h1>You're connected ✓</h1><p class="muted">Head back to iMessage and text your coach for your stats, last run, or heart rate.</p></div>`);
}

function errorPage(title: string, message: string): string {
  return shell(`<div class="success-wrap"><h1>${title}</h1><p class="muted">${message}</p></div>`);
}

/** Branded 1200×630 social/link-preview card. */
function ogImage(): APIGatewayProxyResultV2 {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#fc4c02"/><stop offset="1" stop-color="#d63e00"/></linearGradient></defs>
  <rect width="1200" height="630" fill="#0a0a0a"/>
  <rect width="1200" height="12" fill="url(#g)"/>
  <text x="80" y="180" font-family="Helvetica,Arial,sans-serif" font-size="34" font-weight="700" fill="#fc4c02" letter-spacing="2">STRAVA · ON LINQ</text>
  <text x="80" y="300" font-family="Helvetica,Arial,sans-serif" font-size="92" font-weight="800" fill="#ffffff">Your AI</text>
  <text x="80" y="400" font-family="Helvetica,Arial,sans-serif" font-size="92" font-weight="800" fill="#ffffff">running coach</text>
  <text x="80" y="500" font-family="Helvetica,Arial,sans-serif" font-size="36" fill="#a1a1a1">Runs, stats &amp; heart rate — by text. Powered by Claude.</text>
  <circle cx="1050" cy="150" r="46" fill="url(#g)"/>
  <text x="1050" y="166" font-family="Helvetica,Arial,sans-serif" font-size="52" text-anchor="middle">🏃</text>
</svg>`;
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' },
    body: svg,
  };
}
