# Deploy StakeArena on Cloudflare

StakeArena needs a long-running server (Socket.IO + in-memory game state + SQLite).
Cloudflare Workers alone cannot run it. This repo uses **Cloudflare Containers**: a
Docker image of the Node server runs on Cloudflare, and a Worker forwards every HTTP
and WebSocket request to it.

## Files

- `Dockerfile` — builds the Node.js server image on port 8080.
- `.dockerignore` — keeps secrets and local files out of the image.
- `wrangler.jsonc` — Worker + Container + Durable Object config.
- `cloudflare/worker.mjs` — one Durable Object ("main") starts one Container and forwards requests.

## Steps

1. Use a Cloudflare Workers Paid plan. Containers need a paid plan.
2. Install Docker and run it. `wrangler deploy` builds the image with Docker.
3. Install Wrangler 4.136.0 or later: `npm i -D wrangler` (or use `npx wrangler`).
4. Log in: `npx wrangler login`.
5. Set the secrets (run once for each name):
   - `npx wrangler secret put JWT_SECRET` (at least 32 random characters)
   - `npx wrangler secret put ADMIN_KEY`
   - `npx wrangler secret put CLIENT_URL` (your Worker URL, for example `https://stakearena.<your-subdomain>.workers.dev`)
   - `npx wrangler secret put FIREBASE_PROJECT_ID`
   - payment and mail keys if you use them: `FLW_SECRET_KEY`, `FLW_SECRET_HASH`, `MAVA_API_KEY`, `MAVA_WEBHOOK_SECRET`, `RESEND_API_KEY`, and others from `.env`
6. Deploy: `npx wrangler deploy`
7. Wait a few minutes. The first deploy takes time to provision the image and Container.
8. Open `https://stakearena.<your-subdomain>.workers.dev`.

Check the Container logs in the Cloudflare dashboard: **Workers & Pages > Containers**.

## Important limits

- **SQLite data is temporary.** The Container disk is cleared when the Container restarts or sleeps. User accounts, balances and transactions stored in `stakearena.db` can be lost. For real money, move the data to a hosted database before you take real deposits. For a persistent file, mount an R2 bucket or move the data to Cloudflare D1.
- **One container only.** All traffic goes to the single Durable Object "main". This is required for Socket.IO and in-memory games. It does not spread load over many machines.
- **Container sleep.** The Container stays warm for 30 minutes after the last request. The first request after sleep is slower because the Container must start.
- **Outbound Internet is on.** The app needs it for Firebase and payment APIs.
