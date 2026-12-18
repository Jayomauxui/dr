import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import fetch from 'node-fetch';

function loadLocalEnv() {
  const envPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadLocalEnv();

const {
  PORT = 8080,
  META_VERIFY_TOKEN,
  META_APP_SECRET,
  HIGHLEVEL_API_TOKEN,
  GHL_PRIVATE_INTEGRATION_TOKEN,
  GHL_LOCATION_ID,
  GHL_QUALIFIER_WORKFLOW_ID,
} = process.env;

const GHL_TOKEN = HIGHLEVEL_API_TOKEN || GHL_PRIVATE_INTEGRATION_TOKEN;

const GHL_BASE_URL = 'https://services.leadconnectorhq.com';
const GHL_API_VERSION = '2021-07-28';

const app = express();

// Keep the exact bytes Meta signed; the HMAC must be computed over the raw body.
app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

// Best-effort, per-process memory. Lost on restart (see README "Known limits").
const seenMessageIds = new Set(); // Meta retries deliveries; don't process a mid twice.
const contactIdBySender = new Map(); // IG sender ID -> GHL contact ID
const MAX_SEEN = 5000;

function remember(mid) {
  seenMessageIds.add(mid);
  if (seenMessageIds.size > MAX_SEEN) {
    seenMessageIds.delete(seenMessageIds.values().next().value);
  }
}

function isValidSignature(req) {
  const header = req.get('x-hub-signature-256');
  if (!header || !header.startsWith('sha256=') || !req.rawBody) return false;

  const expected = crypto
    .createHmac('sha256', META_APP_SECRET)
    .update(req.rawBody)
    .digest();
  const received = Buffer.from(header.slice('sha256='.length), 'hex');

  // timingSafeEqual throws on length mismatch, so check first.
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

async function ghl(path, body) {
  const res = await fetch(`${GHL_BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${GHL_TOKEN}`,
      Version: GHL_API_VERSION,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GHL POST ${path} failed: ${res.status} ${text.slice(0, 500)}`);
  }
  return text ? JSON.parse(text) : {};
}

// Non-critical follow-up calls: log and carry on so the lead itself is not lost.
async function ghlOptional(path, body) {
  try {
    await ghl(path, body);
  } catch (err) {
    console.error(err.message);
  }
}

async function captureLead({ senderId, text, mid }) {
  let contactId = contactIdBySender.get(senderId);
  const isNew = !contactId;

  if (isNew) {
    const data = await ghl('/contacts/', {
      locationId: GHL_LOCATION_ID,
      firstName: 'Instagram',
      lastName: String(senderId),
      source: 'Instagram DM',
      tags: ['instagram-dm', `ig-${senderId}`],
    });
    contactId = data?.contact?.id;
    if (!contactId) throw new Error('GHL upsert returned no contact id');
    contactIdBySender.set(senderId, contactId);
    console.log(`Created GHL contact ${contactId} for IG sender ${senderId}`);
  }

  if (text) {
    await ghlOptional(`/contacts/${contactId}/notes`, {
      body: `Instagram DM (${mid ?? 'no mid'}): ${text}`,
    });
  }

  if (isNew && GHL_QUALIFIER_WORKFLOW_ID) {
    await ghlOptional(`/contacts/${contactId}/workflow/${GHL_QUALIFIER_WORKFLOW_ID}`, {});
  }
}

// Pull inbound DMs out of a Meta webhook payload, dropping echoes and non-message events.
function extractMessages(payload) {
  const messages = [];
  for (const entry of payload?.entry ?? []) {
    for (const event of entry.messaging ?? []) {
      const message = event.message;
      if (!message || message.is_echo) continue; // echo = sent by our own account
      const senderId = event.sender?.id;
      if (!senderId || senderId === entry.id) continue;
      messages.push({ senderId, text: message.text ?? '', mid: message.mid });
    }
  }
  return messages;
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Meta webhook verification handshake.
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && META_VERIFY_TOKEN && token === META_VERIFY_TOKEN) {
    return res.status(200).type('text/plain').send(String(challenge ?? ''));
  }
  res.sendStatus(403);
});

app.post('/webhook', async (req, res) => {
  if (!META_APP_SECRET) {
    console.error('META_APP_SECRET is not set; rejecting webhook');
    return res.sendStatus(500);
  }
  if (!isValidSignature(req)) {
    return res.sendStatus(401);
  }
  if (req.body?.object !== 'instagram') {
    return res.sendStatus(200);
  }

  let failed = false;
  for (const msg of extractMessages(req.body)) {
    if (msg.mid && seenMessageIds.has(msg.mid)) continue;
    try {
      await captureLead(msg);
      if (msg.mid) remember(msg.mid);
    } catch (err) {
      failed = true;
      console.error(`Failed to capture lead for IG sender ${msg.senderId}: ${err.message}`);
    }
  }

  // Non-2xx makes Meta redeliver; already-processed messages are skipped by mid.
  res.sendStatus(failed ? 500 : 200);
});

app.use((err, _req, res, _next) => {
  // Malformed JSON etc.
  res.sendStatus(err?.status === 413 ? 413 : 400);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`dr-webhook listening on :${PORT}`);
  for (const name of [
    'META_VERIFY_TOKEN',
    'META_APP_SECRET',
    'GHL_LOCATION_ID',
  ]) {
    if (!process.env[name]) console.warn(`Warning: ${name} is not set`);
  }
  if (!GHL_TOKEN) console.warn('Warning: HIGHLEVEL_API_TOKEN (or GHL_PRIVATE_INTEGRATION_TOKEN) is not set');
});
