# Deploy StakeArena on Render (free)

Cloudflare needs the paid Workers plan for Containers. Render has a free plan.
It runs the same `server.js` (Node, Express, Socket.IO, SQLite). No card is needed.

## Limits of the free plan

- The service sleeps after 15 minutes with no traffic. The next visit takes about one minute to wake it.
- The free plan has no persistent disk. The SQLite file (`stakearena.db`) is lost when the service sleeps, restarts or deploys.
- Use the free service for tests. Do not keep real money or real balances on it.

## Deploy in 3 steps

1. Open <https://dashboard.render.com/blueprint> and sign in with GitHub.
2. Pick the `titice664400-droid/stakearena` repo. Render reads `render.yaml` and shows one free web service named `stakearena`.
3. Fill the two empty values:
   - `CLIENT_URL`: leave it empty on the first deploy. Set it after the deploy to your new address. Render adds a suffix to the name if it is taken, for example `https://stakearena-go26.onrender.com`. Open **Environment**, change `CLIENT_URL` to that address, then click **Save, rebuild, and deploy**.
   - `ADMIN_KEY`: any secret of 8 or more characters.

Click **Apply**. Render builds with `npm ci` and starts with `npm start`.
The health check is `/api/health`. When the build is green, Render shows the public address.

## Add the payment keys later

In the Render dashboard open the `stakearena` service, then **Environment**, and add the same names you use in `.env`:

- `FLW_SECRET_KEY`, `FLW_SECRET_HASH` (mobile money)
- `MAVA_API_KEY`, `MAVA_WEBHOOK_SECRET`, `MAVA_TEST_MODE` (crypto)
- any limit keys you changed, for example `MIN_DEPOSIT_UGX`

Save. Render deploys again with the new values.

## Update the app

Push to the `main` branch on GitHub. Render deploys again by itself.

## Files

- `render.yaml`: the Blueprint for Render.
- `Dockerfile`: for hosts that build Docker images (for example Cloudflare Containers on a paid plan).
