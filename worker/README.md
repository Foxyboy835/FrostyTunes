# Frosty Tunes stats Worker

Tiny Cloudflare Worker that sits between the bot and the website.
The bot POSTs a counts-only snapshot every 15 minutes; the homepage reads it with a public GET.
No server names, IDs, channels or users are ever sent or stored.

## Deploy (about 10 minutes, free plan is enough)

1. `npm install -g wrangler` and `wrangler login`
2. In this folder: `wrangler kv namespace create STATS` and paste the printed `id` into `wrangler.toml`
3. Make a long random key (e.g. `openssl rand -hex 32`), then: `wrangler secret put STATS_KEY` and paste it
4. `wrangler deploy` — it prints your URL, e.g. `https://frostytunes-stats.<you>.workers.dev`
5. Bot `.env` on Wispbyte:
   - `STATS_URL=https://frostytunes-stats.<you>.workers.dev/stats`
   - `STATS_KEY=<the same key>`
6. Put the same URL in `index.html` (`STATS_URL` near the top of the script), then restart the bot.

Check it: `curl https://frostytunes-stats.<you>.workers.dev/stats` should show the latest counts once the bot has sent one.

## Notes
- Writes happen every 15 minutes (about 96 a day), well under Cloudflare's free KV limit of 1,000 writes a day.
- Only `https://frostytunes.com` and `https://www.frostytunes.com` may read it from a browser.

## Optional switches

- `REMINDERS=on` (plain variable, not a secret): shows "Remind me to return" on the dashboard and lets the Worker queue the sign-up message. Set it in October, together with `REMINDERS=on` in the bot's `.env`. Leave it unset the rest of the year.
