#!/usr/bin/env node
// Verify/force the Linq "Name & Photo Sharing" for the Strava contact card.
//
// The processor shares the card only ONCE per chat (wasContactShared dedup), so
// a thread that existed BEFORE the card was configured never gets the new card.
// This script force-shares to a specific chat to verify it renders e2e.
//
// Usage:
//   LINQ_API_TOKEN=... node scripts/share-contact-card.mjs                 # list chats
//   LINQ_API_TOKEN=... node scripts/share-contact-card.mjs --share <chatId>  # force re-share

import { argv, env, exit } from 'node:process';

const BASE_URL = env.LINQ_API_BASE_URL || env.BASE_URL_LINQ || 'https://api.linqapp.com/api/partner/v3';
const TOKEN = env.LINQ_API_TOKEN;

if (!TOKEN) {
  console.error('✗ LINQ_API_TOKEN is required.');
  exit(1);
}

const auth = { Authorization: `Bearer ${TOKEN}` };

async function ensureOk(res, label) {
  if (res.ok) return;
  let body = '';
  try { body = await res.text(); } catch { /* ignore */ }
  if (body.includes('<!DOCTYPE') || body.includes('<html')) body = '[HTML error page]';
  throw new Error(`${label} failed: ${res.status} ${body.slice(0, 200)}`);
}

async function listChats() {
  const url = new URL(`${BASE_URL}/chats`);
  url.searchParams.set('limit', '25');
  const res = await fetch(url, { headers: auth });
  await ensureOk(res, 'list chats');
  const data = await res.json();
  const chats = data.chats || data.data || data.items || [];
  if (!chats.length) {
    console.log('(no chats found — text the bot first, then re-run)');
    return;
  }
  console.log(`Found ${chats.length} chat(s):\n`);
  for (const c of chats) {
    const handles = (c.handles || c.participants || [])
      .map((h) => h.handle || h)
      .join(', ');
    console.log(`  ${c.id}  group=${c.is_group ?? '?'}  [${handles}]`);
  }
  console.log('\nTo push the Strava card to one of these:');
  console.log('  node scripts/share-contact-card.mjs --share <chatId>');
}

async function shareTo(chatId) {
  const res = await fetch(`${BASE_URL}/chats/${chatId}/share_contact_card`, {
    method: 'POST',
    headers: auth,
  });
  await ensureOk(res, 'share contact card');
  console.log(`✓ Shared Strava contact card with chat ${chatId} (HTTP ${res.status}).`);
  console.log('  On the recipient device: open the thread → tap the name at top →');
  console.log('  accept the "Name & Photo" share. iMessage propagation can lag a minute or two.');
}

const shareIdx = argv.indexOf('--share');
if (shareIdx !== -1 && argv[shareIdx + 1]) {
  shareTo(argv[shareIdx + 1]).catch((e) => { console.error(`✗ ${e.message}`); exit(1); });
} else {
  listChats().catch((e) => { console.error(`✗ ${e.message}`); exit(1); });
}
