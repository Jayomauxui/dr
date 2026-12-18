# Instagram webhook security and reliability review

**Hold deployment.** The image cannot start as committed. Once running, the handler can silently lose DM text and repeat CRM actions. The core Meta signature check is sound for uncompressed JSON.

Scope covers [server.js at 26871a7](https://github.com/Jayomauxui/dr/blob/26871a726067a94ff7a54439221999bdd023dd74/server.js) against the same revision of the README, deployment files and provider contracts. Line numbers below refer to that snapshot.

## P0 · Deployment blocker

**The Docker image lacks runtime dependencies** (Dockerfile, lines 5–10 and server.js, lines 2–3). The image copies only the manifest and script. Node cannot resolve Express or node-fetch. The README flags the missing install step. Commit a reviewed lockfile, install with `npm ci --omit=dev` during build and smoke-test the resulting container with dummy configuration and GET /health.

## P1 · Fix before processing leads

1. **A successful acknowledgement can hide lost work** (73–80, 95–107, 153–166). Upsert errors cause 500, but note and workflow failures only produce logs. The handler remembers the message ID and returns 200 if no other message failed. Even a batch retry skips this message. The sender cache also suppresses future enrollment attempts. This contradicts the README's failure contract. A text DM can leave only a synthetic contact name. Persist each accepted message and its pending steps before acknowledging it. Return a retryable error if persistence fails. Track note and enrollment outcomes independently, check the workflow response's `succeeded` flag (legacy `succeded`) and alert on exhausted retries. Replaying the whole sequence risks repeating completed writes.

2. **Concurrent deliveries and restarts can duplicate CRM writes** (29–39, 82–106, 154–158). Two requests can pass both cache checks before either upsert resolves. The last 5,000 message IDs disappear on restart, including Fly idle stops. Missing IDs bypass deduplication entirely. The sender map grows without bound. A valid signature provides no replay protection. Use a durable unique key on account and message ID, atomically claim pending work with crash recovery, and quarantine missing IDs. Serialize contact resolution per account and sender, including distinct simultaneous DMs. Reconcile uncertain remote writes before retrying them.

   **A cache miss does not mean a new contact.** GHL matching depends on location settings and email or phone. Neither is sent. Name and tags provide no documented uniqueness guarantee. Persist the sender-to-contact mapping, verify name-only behavior in a test location and use the upsert response's `new` value for new-contact eligibility. Persist that decision with an enrollment record so a retry cannot lose it. Use a dedicated tag operation for existing contacts where replacing their tags would discard other labels.

3. **A slow GHL request stalls the whole batch** (55–70, 153–166). Every write runs serially before acknowledgement without an application deadline. A stalled response can provoke overlapping redeliveries. Bound the entire fetch and body read with an abort signal. In the durable worker, cap concurrency, respect Retry-After on 429 and back off with jitter for transient failures. Alert on authorization errors and isolate validation failures instead of retrying them indefinitely.

## P2 · Security and resilience

- **Signed payloads can still break request handling** (111–122, 141–172). Null entries or non-iterable messaging objects throw outside the per-message catch. Express 4 does not automatically forward rejected async route promises. This can terminate the Node process. Validate arrays, entries, IDs and message fields before use. Isolate invalid events, explicitly forward unexpected rejections and return 500 for internal faults. The current error middleware maps everything except 413 to 400.
- **Account routing is implicit** (111–120, 149–155). Instagram object filtering, ignoring non-messages, `is_echo` and the self-sender guard are appropriate. If multiple accounts subscribe to the app, any signed account's DMs can reach the same GHL location. Allowlist the intended entry ID and verify recipient consistency for inbound DMs, or route explicitly per account. Test with a second signed account.
- **Logs may expose private data** (66–78, 96, 161). Up to 500 characters of provider errors plus sender and contact IDs can reach logs. Provider errors may echo submitted content. Log operation, status, safe error code and an opaque correlation ID. Redact verification query strings at the proxy and keep authorization headers and DM text out of diagnostics.
- **Missing configuration still reports healthy** (125–145, 174–183). Missing Meta secrets fail closed, but missing GHL configuration can produce a Bearer value of `undefined` or omit the location. Validate required nonblank settings before listening or fail readiness separately from liveness. Keep workflow ID optional.

## P3 · Tighten signature parsing

**Require exactly 64 hex digits after the prefix** (19–27, 41–53). Node's hex decoder truncates malformed suffixes. A correct digest followed by a non-hex character passed locally. This still requires the correct MAC. Validate the full header before decoding and retain the equal-length check and constant-time comparison. Express parses JSON before route authentication and may inflate compressed bodies before the verify hook. Keep the 1 MB limit, reject unsupported encodings and consider verifying in the raw-body stage before JSON parsing.

## Checks that passed

- **Meta** (19–26, 41–52, 129–151). The handler uses the captured Buffer, HMAC-SHA256 and the app secret, preserving JSON whitespace. It checks the prefix and compares equal-length digests with `timingSafeEqual`. The separate GET handshake checks subscribe mode and the configured verification token before returning plain text. Require a single nonempty challenge as an extra validation step. See [Meta webhook validation and retries](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/).
- **Credentials and GHL v2** (5–15, 55–65, 87–106). Credentials come from the environment and the handler does not directly print them. Keep the secrets distinct and use a location-scoped private integration with `contacts.write`. The HTTPS host, Bearer auth, Version header `2021-07-28`, POST paths, contact ID extraction and note body match the pinned [upsert](https://marketplace.gohighlevel.com/docs/2021-07-28/ghl/contacts/upsert-contact/index.html), [note](https://marketplace.gohighlevel.com/docs/2021-07-28/ghl/contacts/create-note/index.html) and [workflow](https://marketplace.gohighlevel.com/docs/2021-07-28/ghl/contacts/add-contact-to-workflow/index.html) references.

## Verification evidence

An in-memory Node harness exercised the committed verify callback and POST handler with synthetic JSON, stubbed Express registration and mocked GHL responses. No live Meta, Fly or CRM calls were made.

| Case | Observed result |
| --- | --- |
| Wrong digest or signed echo | 401 and 200 respectively, zero CRM calls |
| Valid digest plus trailing non-hex character | Accepted and reached upsert |
| Upsert reports existing contact, note and workflow return 503 | Enrollment attempted, 200 returned, sequential replay skipped |
| Two simultaneous deliveries of the same new message | Two upserts, two note attempts and two enrollment attempts |

Before release, repeat over HTTP in a disposable environment. Include a one-byte payload change, missing signature, mixed valid and malformed events, 429, timeout after a successful remote write, and replay across a restart. Verify one contact per sender, one note per text message, and one enrollment per eligible new contact.
