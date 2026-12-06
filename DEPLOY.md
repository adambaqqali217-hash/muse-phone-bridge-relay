# Deploying the Phone Bridge relay

The relay is a dumb pipe: the phone app and the Muse CLI both connect to it
over WebSocket, because the phone is behind NAT and the Muse VM is not
publicly reachable. It needs a public HTTPS/WSS endpoint, so it runs on a
hosting service. The relay itself is stateless (one phone + one CLI at a
time, in memory only) — redeploying it just drops the current connections,
and both sides auto-reconnect.

> **The token is the whole security model.** Anyone who has BOTH the relay
> URL and the 32-hex token can drive the phone. The relay reads the token
> from the `BRIDGE_TOKEN` environment variable only. Set the same token in
> three places: the relay env var, `cli/config.json`, and
> `app/bridge-config.json` (baked into the APK at build time). To rotate it,
> change it in all three and rebuild the APK. Never post the token in chat,
> screenshots, or a public repo.

## Primary host: Render (free tier)

1. **Create an account** at https://render.com (GitHub sign-up works).
2. **Push this repo to GitHub** (or GitLab) if it isn't there yet. The
   service root is `phone-bridge/relay`.
3. **Dashboard -> New -> Web Service -> Build and deploy from a Git
   repository** -> pick the repo.
   - Name: `muse-phone-bridge` (the URL becomes
     `https://muse-phone-bridge.onrender.com`; the CLI and the app use
     `wss://muse-phone-bridge.onrender.com`).
   - Region: pick the closest (Frankfurt is fine for Morocco/Europe).
   - Branch: `main`.
   - Root Directory: `phone-bridge/relay`.
   - Runtime: `Node`.
   - Build Command: `npm ci --omit=dev`
   - Start Command: `npm start`
   - Instance Type: **Free**.
4. **Set the secret:** Environment -> Add Environment Variable:
   - Key: `BRIDGE_TOKEN`
   - Value: the 32-hex token from `cli/config.json` (copy it, don't type it).
5. **Create Web Service.** First deploy takes ~2 minutes.
6. **Verify:** open `https://muse-phone-bridge.onrender.com/health` in a
   browser — it must return `{"ok":true}`. Then set `relay_url` in
   `cli/config.json` to `wss://muse-phone-bridge.onrender.com` and run
   `python3 cli/bridge.py status`.

   Alternative: use the Blueprint in `render.yaml` (Dashboard -> New ->
   Blueprint -> connect the repo). You still set `BRIDGE_TOKEN` by hand in
   the dashboard afterwards — `render.yaml` deliberately leaves it empty
   (`sync: false`) so the secret never lands in git.

### Free-tier limits — be honest about them

- **Sleeps after 15 minutes of inactivity.** The first request after a
  sleep takes ~30–60 s to wake the service (cold start). The phone app
  reconnects automatically with exponential backoff, and the CLI retries on
  demand, so a wake-up just looks like a slow first command — but if the
  user opens the app after hours idle, allow up to a minute before judging
  it broken.
- **750 free instance-hours/month** — one always-on free service fits
  comfortably inside that.
- **No persistent disk / no guaranteed uptime.** Fine here: the relay keeps
  no state worth saving.
- **Spins down on deploy** — a redeploy drops both connections for a few
  seconds; both sides reconnect on their own.

If the sleep delay becomes annoying, the paid Starter instance (~$7/month)
never sleeps — that is the only upgrade worth paying for, and only once the
books start earning (the user's rule: free tools until real income).

## Alternative host: Fly.io

1. Install `flyctl`: https://fly.io/docs/flyctl/install/ and
   `fly auth login`.
2. From `phone-bridge/relay/`: `flyctl launch --no-deploy`
   - App name: `muse-phone-bridge` (URL: `muse-phone-bridge.fly.dev`).
   - Region: `cdg` (Paris) or `fra` (Frankfurt).
   - Do **not** add a Postgres/Redis — the relay needs neither.
3. `flyctl secrets set BRIDGE_TOKEN=<the 32-hex token>`
4. `flyctl deploy`
5. Verify: `curl https://muse-phone-bridge.fly.dev/health` must return
   `{"ok":true}`. The CLI/app use `wss://muse-phone-bridge.fly.dev`.

   Fly.io's free allowance changes often; check the current free-tier page
   before relying on it. Render is the primary host because its free tier is
   simpler to reason about.

## Local test (no deploy)

```bash
cd phone-bridge/relay
npm ci --omit=dev
BRIDGE_TOKEN=<token> PORT=8080 npm start
curl http://localhost:8080/health   # -> {"ok":true}
```

The automated suite (`test_bridge.py`) does exactly this on a test port with
a throwaway test token — never the real one.
