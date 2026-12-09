# Arkham: Revived Redux - Cloudflare Worker

The backend for **Arkham: Revived Redux**, running on Cloudflare Workers. It answers the game's requests
(auth, profiles, inventory, store, matchmaking helpers), stores profiles and inventories in Workers KV,
and notifies the [Discord bot](../arkham-revived-discord-bot) about player activity.

Check out the Arkham: Revived page on [my website](https://kiwifruitdev.com/arkhamrevived/) or join the [Discord](https://discord.gg/7BneAcgvZh)

> [!NOTE]
> Significant portions of this codebase were developed with AI assistance using
> [DeepSeek](https://www.deepseek.com/) and [GitHub Copilot](https://github.com/features/copilot).

## How it fits together

```
PS3 client ──► Worker ──► KV (PROFILES / INVENTORIES)
                 │
                 └──► POST $WEBHOOK_URL  (x-webhook-secret: $WEBHOOK_SECRET)
                          ├─ player_login    (after a successful /auth/token)
                          ├─ profile_write   (after each successful PS3 profile write)
                          └─ profile_update (after a profile write, with a before/after diff)
```

Webhook calls are queued with `ctx.waitUntil()`, so a slow or offline bot never delays the game.

## Routes

### `GET`

| Route | Description |
| --- | --- |
| `/` | Redirects to the Arkham: Revived page. |
| `/files/netvars.dat` | Base64 encoded `netvars.ini`; the event XP multiplier is applied to downloads while the event is active. |
| `/motd` | `public/motd.json`; the event prefix is applied to titles while the event is active. |
| `/store/catalog/general` | `public/catalog.json`. |
| `/store/offers` | `public/credits.json` when `vendor=4`, otherwise `public/store.json`. |
| `/users/me` | Echoes the bearer token back as `user_id`. |
| `/users/me/inventory` | The stored inventory, or the default inventory. |
| `/users/:id/wbnet` | `public/user-wbnet.json`. |
| `/users/:id/profile/private` | The stored profile, or the default profile. |

### `POST`

| Route | Description |
| --- | --- |
| `/auth/token` | Issues the deterministic player token and reports the login to the bot. Banned PSN usernames are refused with `403 {"error":"access_denied"}`. |
| `/store/vouchers/transactions` | Echoes the voucher id as `transaction_id`. |
| `/store/purchases/transactions` | Echoes the offer id as `transaction_id`. |
| `/actions/arbitrate` | Stub arbitration response. |

### `PUT`

| Route | Description |
| --- | --- |
| `/users/:id/profile/private` | Stores a profile, reports every successful PS3 write for KV usage tracking, and reports any profile diff. |

Any other method returns `405`.

## Tokens and profiles

Every player id is derived, never random:

```
ps3_<PSN username>_<uuid v4 shaped HMAC-SHA256(username, UUID_HASH)>
```

The PS3 ticket is decoded from the base64 `ticket` form field; the username sits at offset `0x54` and is
read up to the first null byte. The token is repeatable, so a player keeps the same profile forever.

If the decoded username is listed in `BANNED_PS3_USERS`, `/auth/token` stops before minting a token and
answers `403 {"error":"access_denied"}` instead. The refusal is logged to Cloudflare, and no webhook is sent
for it.

Every successful PS3 profile write emits a `profile_write` webhook so the bot can refresh account-wide KV usage. Profile changes are also diffed against the previous stored profile. The diff skips `LastModified` and the noisy
blocks (`CustomizationProfileData`, `RecentUnlocks`, `LoadoutData`, `WeaponScores`, `MatchmakingData`) and
is capped at 40 fields:

On each profile write, account, Joker and Bane XP progress is checked independently. If a type's level is
below 28, its XP and previous-upgrade values are reset to `0`, and its next-upgrade value is set to `1000`.
Profile GET responses set `LastModified` one year ahead; this response-only value is not saved to KV.

```json
{
  "type": "profile_update",
  "platform": "ps3",
  "username": "Another_Hermit",
  "uuid": "ps3_Another_Hermit_e929e446-b66e-4255-8ca4-c3f0bd3711aa",
  "timestamp": "2026-10-30T08:05:00.000Z",
  "changes": [{ "path": "data.AccountXP", "before": 1250, "after": 1480 }]
}
```

The first write of a profile has nothing to compare against, so it only emits `profile_write` and no diff. Xbox and PC tokens are still issued for compatibility, but no profile activity or usage webhook is reported for them.

## Configuration

| Variable | Description |
| --- | --- |
| `UUID_HASH` | Secret used to HMAC player ids into UUIDs. Changing it invalidates every existing profile. |
| `WEBHOOK_URL` | Full URL of the bot webhook, e.g. `https://bot.example.com/webhook`. Leave empty to disable webhooks. |
| `WEBHOOK_SECRET` | Shared secret, sent as the `x-webhook-secret` header. Must match the bot's `WEBHOOK_SECRET`. |
| `BANNED_PS3_USERS` | Comma-separated, case-insensitive list of PSN usernames that are denied a token. Empty or unset bans nobody. |
| `EVENT_PREFIX` | Prefix prepended to each MOTD title while the configured event is active. |
| `EVENT_START_TIMESTAMP` | Event start as a Unix timestamp in seconds; inclusive. |
| `EVENT_END_TIMESTAMP` | Event end as a Unix timestamp in seconds; exclusive. |
| `EVENT_XP_MULTIPLIER` | Multiplier applied to each `ExperienceRewards` value in downloaded netvars during the event. |
| `RECURRING_EVENT_ENABLED` | Enables the recurring event schedule. |
| `RECURRING_EVENT_XP_MULTIPLIER` | Multiplier applied to XP rewards while the recurring event is active. |
| `RECURRING_EVENT_PREFIX` | Prefix prepended to each MOTD title while the recurring event is active. |
| `RECURRING_EVENT_START_CRON` | Five-field weekly cron expression (UTC) for when each recurring event begins. |
| `RECURRING_EVENT_END_CRON` | Five-field weekly cron expression (UTC) for when each recurring event ends. The start is inclusive and the end is exclusive. |

Recurring-event cron expressions use UTC and do not adjust for daylight saving time. For example,
`0 8 * * 5` through `0 8 * * 1` runs Friday 08:00 UTC through Monday 08:00 UTC. When both event
types are active, the recurring event settings take precedence over the one-off `EVENT_*` settings.
Locally these values live in `.env`; in production configure them as Worker variables in
`wrangler.jsonc` or through the Cloudflare dashboard. Secret values can be added with:

```bash
npx wrangler secret put UUID_HASH
npx wrangler secret put WEBHOOK_URL
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put BANNED_PS3_USERS
```

KV bindings are declared in `wrangler.jsonc`: `INVENTORIES` and `PROFILES`.

## Development

```bash
npm install
npm run dev      # wrangler dev
npm test         # vitest (runs inside workerd, no network access)
npm run deploy   # wrangler deploy
```

`src/index.js` is the bundled worker source. Static files served by the worker live in `public/`.

### Tests

The Vitest suite uses `@cloudflare/vitest-pool-workers`, so it runs the real worker in workerd with local
KV. Outbound calls to the bot are intercepted with `cloudflare:test`'s `fetchMock`, which lets the tests
assert the exact webhook payloads:

- login flow: `/auth/token` returns a deterministic token and reports `player_login`
- banned PSN usernames are refused (case-insensitively) without a webhook
- no report for xbox logins
- first profile write is stored without a webhook call
- later profile writes report a `profile_update` diff, including the shared secret header
- `LastModified`-only writes, uninitialized payloads and oversized payloads never notify the bot
- static routes keep working (`/`, `/motd`)

Test bindings (`UUID_HASH`, `WEBHOOK_URL`, `WEBHOOK_SECRET`, `BANNED_PS3_USERS`) are defined in `vitest.config.js`.

## Licence

Licensed under the [MIT License](/LICENSE).