#!/usr/bin/env node
// One-shot: set the Linq agent's iMessage identity to "Strava" with the Strava
// logo as its profile photo (contact card). Idempotent — safe to re-run.
//
// What it does:
//   1. Uploads public/strava-avatar.png to Linq's CDN (presigned upload).
//   2. POST /v3/contact_card (first run) or PATCH /v3/contact_card (subsequent
//      runs) to set first_name="Strava" + the uploaded image as the avatar.
//
// Usage:
//   LINQ_API_TOKEN=... node scripts/setup-strava-identity.mjs [+1650...] [path/to/logo.png]
//
// Env:
//   LINQ_API_TOKEN       (required) partner bearer token
//   LINQ_LINE_NUMBER     agent's E.164 line (required unless passed as argv[2])
//   LINQ_API_BASE_URL    default https://api.linqapp.com/api/partner/v3

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const BASE_URL = process.env.LINQ_API_BASE_URL || 'https://api.linqapp.com/api/partner/v3';
const TOKEN = process.env.LINQ_API_TOKEN;
const PHONE = process.argv[2] || process.env.LINQ_LINE_NUMBER;
const LOGO_PATH = process.argv[3] || resolve(__dirname, '..', 'public', 'strava-avatar.png');
const FIRST_NAME = 'Strava';

function authHeaders(extra = {}) {
  return { Authorization: `Bearer ${TOKEN}`, ...extra };
}

async function ensureOk(res, label) {
  if (res.ok) return;
  let body = '';
  try { body = await res.text(); } catch { /* ignore */ }
  if (body.includes('<!DOCTYPE') || body.includes('<html')) body = '[HTML error page]';
  throw new Error(`${label} failed: ${res.status} ${body.slice(0, 200)}`);
}

async function uploadLogo() {
  const bytes = await readFile(LOGO_PATH);
  console.log(`→ Uploading ${LOGO_PATH} (${bytes.byteLength} bytes)`);

  // Step 1: request presigned upload URL
  const reqRes = await fetch(`${BASE_URL}/attachments`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      filename: 'strava-avatar.png',
      content_type: 'image/png',
      size_bytes: bytes.byteLength,
    }),
  });
  await ensureOk(reqRes, 'request upload');
  const { upload_url, download_url, http_method, required_headers } = await reqRes.json();

  // Step 2: PUT raw bytes to the presigned URL with the exact required headers
  const putRes = await fetch(upload_url, {
    method: http_method || 'PUT',
    headers: required_headers,
    body: bytes,
  });
  await ensureOk(putRes, 'upload PUT');

  console.log(`✓ Uploaded → ${download_url}`);
  return download_url;
}

async function getActiveCard() {
  const url = new URL(`${BASE_URL}/contact_card`);
  url.searchParams.set('phone_number', PHONE);
  const res = await fetch(url, { headers: authHeaders() });
  if (res.status === 404) return null;
  await ensureOk(res, 'get contact card');
  const data = await res.json();
  return (data.contact_cards || []).find((c) => c.is_active) || (data.contact_cards || [])[0] || null;
}

async function setupCard(imageUrl) {
  const res = await fetch(`${BASE_URL}/contact_card`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ phone_number: PHONE, first_name: FIRST_NAME, image_url: imageUrl }),
  });
  await ensureOk(res, 'setup contact card');
  return res.json();
}

async function updateCard(imageUrl) {
  const url = new URL(`${BASE_URL}/contact_card`);
  url.searchParams.set('phone_number', PHONE);
  const res = await fetch(url, {
    method: 'PATCH',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ first_name: FIRST_NAME, image_url: imageUrl }),
  });
  await ensureOk(res, 'update contact card');
  return res.json();
}

async function main() {
  if (!TOKEN) {
    console.error('✗ LINQ_API_TOKEN is required. Re-run: LINQ_API_TOKEN=... node scripts/setup-strava-identity.mjs');
    process.exit(1);
  }
  if (!PHONE) {
    console.error('✗ Agent line number is required. Pass it as the first argument or set LINQ_LINE_NUMBER (E.164, e.g. +14155551234).');
    process.exit(1);
  }

  console.log(`Configuring iMessage identity "${FIRST_NAME}" for line ${PHONE}`);
  const imageUrl = await uploadLogo();

  const existing = await getActiveCard();
  const card = existing
    ? (console.log('→ Existing card found — updating (PATCH)'), await updateCard(imageUrl))
    : (console.log('→ No card yet — creating (POST)'), await setupCard(imageUrl));

  console.log(`✓ Done. name="${card.first_name}" active=${card.is_active}`);
  console.log(`  image_url=${card.image_url}`);
}

main().catch((err) => {
  console.error(`✗ ${err.message}`);
  process.exit(1);
});
