# Agent Bera

Describe what you want in plain language — the agent plans it, builds it,
checks it, and publishes it live on BeraHost.

## How it works
1. Sign up / log in.
2. Describe the website you want ("a landing page for my barbershop in Westlands").
3. Agent Bera generates the site, publishes the code to GitHub, and deploys it
   to BeraHost. You get the live link on your dashboard.

## Running it
`npm start` — listens on `process.env.PORT`. Configuration comes from env:
`GITHUB_TOKEN` (publishes generated projects), `BERAHOST_API_KEY` (deploys
them), `SESSION_SECRET` (optional; a random one is persisted otherwise).
