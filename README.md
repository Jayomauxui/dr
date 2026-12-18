# dr-webhook

Instagram DM lead-capture webhook for Fly.io. Meta delivers Instagram messaging
events to this server, which verifies the signature and upserts the sender as a
contact in GoHighLevel (API v2).

## Endpoints

| Method | Path       | Purpose |
| ------ | ---------- | ------- |
| GET    | `/health`  | Liveness check, returns `{"status":"ok"}` |
| GET    | `/webhook` | Meta verification handshake: echoes `hub.challenge` when `hub.verify_token` matches `META_VERIFY_TOKEN` |
| POST   | `/webhook` | Receives Instagram DM events. Verifies `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with `META_APP_SECRET`), ignores echo events, then calls `POST https://services.leadconnectorhq.com/contacts/upsert` |

For each inbound DM the server:

1. Upserts a contact (`name: "Instagram <sender id>"`, `source: "Instagram DM"`, tags `instagram-dm` and `ig-<sender id>`).
2. Adds the message text to the contact as a note.
3. If `GHL_QUALIFIER_WORKFLOW_ID` is set, adds a newly captured contact to that workflow.

POST responses: `200` processed or ignored, `401` bad or missing signature,
`500` GoHighLevel call failed (Meta will redeliver).

## Environment variables

| Name | Required | Description |
| ---- | -------- | ----------- |
| `META_VERIFY_TOKEN` | yes | Any string you choose; enter the same value in the Meta webhook settings |
| `META_APP_SECRET` | yes | Meta app dashboard > App settings > Basic > App secret |
| `GHL_PRIVATE_INTEGRATION_TOKEN` | yes | GoHighLevel Private Integration token, with contacts write scope |
| `GHL_LOCATION_ID` | yes | GoHighLevel sub-account (location) ID |
| `GHL_QUALIFIER_WORKFLOW_ID` | no | Workflow to enrol new contacts in |
| `PORT` | no | Defaults to `8080` |

All values are placeholders until you set them. Never commit real values.

## Local test

Requires Node.js 18+.

```bash
npm install

META_VERIFY_TOKEN=test-verify \
META_APP_SECRET=test-secret \
GHL_PRIVATE_INTEGRATION_TOKEN=placeholder \
GHL_LOCATION_ID=placeholder \
npm start
```

In a second terminal:

```bash
# Health
curl http://localhost:8080/health

# Verification handshake -> prints 12345
curl "http://localhost:8080/webhook?hub.mode=subscribe&hub.verify_token=test-verify&hub.challenge=12345"

# Signed DM event
BODY='{"object":"instagram","entry":[{"id":"17841400000000000","time":1700000000,"messaging":[{"sender":{"id":"1234567890"},"recipient":{"id":"17841400000000000"},"timestamp":1700000000,"message":{"mid":"m_test_1","text":"Hi, I want more info"}}]}]}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "test-secret" | sed 's/^.* //')

curl -i -X POST http://localhost:8080/webhook \
  -H "Content-Type: application/json" \
  -H "X-Hub-Signature-256: sha256=$SIG" \
  -d "$BODY"
```

Expected results:

- With placeholder GoHighLevel credentials the signed request returns `500` and
  the server logs a `GHL POST /contacts/upsert failed: 401` line. That confirms
  the signature passed and the upsert was attempted. With real credentials it
  returns `200` and the contact appears in GoHighLevel.
- Change one character of `$SIG` and the request returns `401`.
- Add `"is_echo":true` inside `message` (and re-sign) and the request returns
  `200` without calling GoHighLevel.

## Fly.io setup

The app name (`dr-d`) and region are in `fly.toml`.

1. Install `flyctl` and sign in:

   ```bash
   fly auth login
   ```

2. Create the app (first time only):

   ```bash
   fly apps create dr-d
   ```

3. Set the secrets:

   ```bash
   fly secrets set \
     META_VERIFY_TOKEN=... \
     META_APP_SECRET=... \
     GHL_PRIVATE_INTEGRATION_TOKEN=... \
     GHL_LOCATION_ID=... \
     --app dr-d

   # Optional
   fly secrets set GHL_QUALIFIER_WORKFLOW_ID=... --app dr-d
   ```

4. Make sure the `Dockerfile` installs dependencies. It needs an install step
   before the `CMD`, for example:

   ```dockerfile
   COPY package.json ./
   RUN npm install --omit=dev
   COPY server.js ./
   ```

5. Deploy and check:

   ```bash
   fly deploy
   curl https://dr-d.fly.dev/health
   ```

6. In the Meta app dashboard, open the Instagram product's webhook settings:
   - Callback URL: `https://dr-d.fly.dev/webhook`
   - Verify token: the value of `META_VERIFY_TOKEN`
   - Subscribe to the `messages` field.

   The app needs the `instagram_manage_messages` permission and the Instagram
   professional account must be connected to it.

7. Send a DM to the Instagram account and watch the logs:

   ```bash
   fly logs --app dr-d
   ```

## Known limits

- **Duplicate contacts are possible.** GoHighLevel's upsert matches on email or
  phone, and an Instagram DM provides neither. The server remembers which
  sender IDs it has already captured, but only in memory, so the record is lost
  when the machine restarts (and `fly.toml` stops idle machines). After a
  restart, a returning sender creates a second contact. The `ig-<sender id>`
  tag makes these easy to find and merge. A durable fix needs a persistent
  store or a contact search before the upsert.
- Message de-duplication (by Meta message ID) is also in memory only.
- Contacts are named after the numeric Instagram sender ID. Looking up the
  username requires an Instagram access token and a Graph API call, which this
  server does not make.
