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

## Fix: "A request to the Cloudflare API (/accounts/.../containers/me) failed"

This error comes from the Cloudflare account, not from the app code. The Docker image
builds and the Worker uploads, then the deploy stops at the Container check.
No code change can fix this error. Check these three things in the Cloudflare dashboard.

### 1. Turn on Containers

1. Open **Workers & Pages > Containers**.
2. If the page asks you to buy **Workers Paid** or to enable Containers, Containers is not active yet.
   Containers need the Workers Paid plan. Buy the plan, then open the Containers page and turn it on.
3. If you paid but the page still asks for payment, open a Cloudflare support ticket and ask them to enable Containers on your account.

### 2. Give the build token the Containers permission

The API token that Workers Builds makes for you has these permissions: Account Settings (read),
Workers Scripts (edit), Workers KV Storage (edit), Workers R2 Storage (edit), Workers Routes (edit)
and User Details. It has **no Containers permission**. Without **Containers: Edit**, the call to
`/containers/me` fails.

1. Go to **My Profile > API Tokens > Create Token > Create Custom Token**.
2. Add these permissions (Account resources: your account):
   - Account > Workers Scripts > Edit
   - Account > Containers > Edit
   - Account > Account Settings > Read
   - Account > Workers KV Storage > Edit
   - Account > Workers R2 Storage > Edit
   - User > User Details > Read
   - User > Memberships > Read
   - Zone > Workers Routes > Edit (only if you use a custom domain)
3. Save the token and copy it.
4. Open **Workers & Pages > stakearena > Settings > Builds**. Under **API token**, select the token you made (or paste it). Save.
5. Run the deploy again: click **Retry** on the build, or push a new commit.

### 2b. Or deploy from GitHub Actions with your own token

If Workers Builds still fails with the same `/containers/me` error, deploy from GitHub Actions instead.
That path uses your own API token, not the token that Workers Builds makes for you.

1. Do steps 1 and 2 above (Containers on, custom token with **Containers: Edit**).
2. Open the GitHub repo: **Settings > Secrets and variables > Actions > New repository secret**.
3. Add `CLOUDFLARE_API_TOKEN` = your custom token.
4. Add `CLOUDFLARE_ACCOUNT_ID` = your Cloudflare account ID (it is in the dashboard URL).
5. Open **Actions > Deploy to Cloudflare > Run workflow**. Type `deploy` and run it.
   The workflow first runs `npx wrangler containers list`. If that step fails, the account
   still does not have Containers active. No app change can pass this check.
6. Add the Worker secrets from step 3 before you open the site.

### 3. Add the app secrets to the Worker

`.env` is not in Git, so the cloud build does not have the app settings. The Container gets
its settings from the Worker. Open **Workers & Pages > stakearena > Settings > Variables and Secrets**
and add these as secrets:

- `JWT_SECRET` (at least 32 random characters)
- `ADMIN_KEY`
- `CLIENT_URL` (the Worker URL, for example `https://stakearena.<your-subdomain>.workers.dev`)
- `FIREBASE_PROJECT_ID`
- Payment and mail keys if you use them: `FLW_SECRET_KEY`, `FLW_SECRET_HASH`, `MAVA_API_KEY`, `MAVA_WEBHOOK_SECRET`, `RESEND_API_KEY`, and the other limits from `.env`.

You can also run `npx wrangler secret put NAME` from a computer with Wrangler and Cloudflare login.

## Important limits

- **SQLite data is temporary.** The Container disk is cleared when the Container restarts or sleeps. User accounts, balances and transactions stored in `stakearena.db` can be lost. For real money, move the data to a hosted database before you take real deposits. For a persistent file, mount an R2 bucket or move the data to Cloudflare D1.
- **One container only.** All traffic goes to the single Durable Object "main". This is required for Socket.IO and in-memory games. It does not spread load over many machines.
- **Container sleep.** The Container stays warm for 30 minutes after the last request. The first request after sleep is slower because the Container must start.
- **Outbound Internet is on.** The app needs it for Firebase and payment APIs.
