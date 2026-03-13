# NFT Sales Twitter Bot

A bot that tweets NFT sales from one or more OpenSea collections. It polls OpenSea, posts new sales to Twitter, and stores tweeted sale IDs in a GitHub repo so the same sales are never posted twice.

## How it works

- Watches the collections you set in `COLLECTION_SLUGS`
- When a new sale appears, the bot tweets it (with image when available)
- Tweeted sale IDs are saved in JSON files in a GitHub repository (one file per collection, e.g. `tweeted_sales_<slug>.json`), so after a restart or redeploy it does not repost old sales

## Prerequisites

- **Node.js** >= 16
- **Twitter Developer** account (for API keys)
- **OpenSea API key** (optional but recommended for higher rate limits)
- **GitHub** account (to store which sales were already tweeted)
- **Railway** (recommended) or another Node host

## Hosting: Railway (recommended)

This project is designed to run on [Railway](https://railway.app/). A **paid plan** is recommended so the service does not get paused when idle (free tiers can sleep after inactivity). You can also run it on Render or any host that runs Node.js.

## GitHub configuration (saving tweeted sales)

The bot needs a GitHub repo to persist which sales it has already tweeted. Without this, every restart would repost the same sales.

1. Create a repository (can be private) where the bot will store one JSON file per collection, e.g. `tweeted_sales_my-collection.json`.
2. Create a [GitHub Personal Access Token](https://github.com/settings/tokens) with **repo** scope (read/write to that repository).
3. Set these environment variables:
   - `GITHUB_TOKEN` – your token
   - `GITHUB_REPO` – `username/repo-name`
   - `GITHUB_BRANCH` – e.g. `main` (default)

The token must have write access to the repo. Using a dedicated (possibly private) repo for these files is recommended.

## Setup

1. **Clone and install**

```bash
git clone <repo-url>
cd <repo-name>
npm install
```

2. **Environment variables**

Copy `env.example` to `.env` and fill in the values:

```bash
cp env.example .env
```

| Variable | Description |
|----------|-------------|
| `TWITTER_APP_KEY`, `TWITTER_APP_SECRET`, `TWITTER_ACCESS_TOKEN`, `TWITTER_ACCESS_SECRET` | Twitter API credentials |
| `OPENSEA_API_KEY` | OpenSea API key (optional but recommended) |
| `COLLECTION_SLUGS` | Comma-separated collection slugs to watch |
| `CHECK_INTERVAL` | Poll interval in ms (e.g. 30000 for 30s) |
| `GITHUB_TOKEN` | GitHub token with repo access |
| `GITHUB_REPO` | `owner/repo` for storing tweeted sales |
| `GITHUB_BRANCH` | Branch name (default `main`) |
| `PORT` | HTTP server port (used by Railway/Render, default 3000) |

## Deploy on Railway

1. Create a new project on [Railway](https://railway.app/) and connect your GitHub repo.
2. Add all environment variables from your `.env` in the Railway dashboard.
3. Set the start command to: `node index.js`
4. (Optional) Add a health check on path `/` — the bot serves a simple "NFT Sales Bot is running" response there.
5. Deploy. Railway will install dependencies and run the bot.

## Optional: keep free-tier host awake

If you use a free tier (e.g. Render) that sleeps when idle, you can ping it periodically:

- **GitHub Actions**: add a workflow that runs on a schedule (e.g. every 10 minutes) and `curl` your app URL.
- **UptimeRobot**: create an HTTP(s) monitor pointing at your app URL (e.g. every 5 minutes).

This is not needed if you use a paid Railway plan.

## FAQ

**The bot does not tweet anything.**  
Check your Twitter API keys, `COLLECTION_SLUGS`, and that the GitHub token can read/write the repo. Check your host logs for errors.

**How do I add another collection?**  
Add its slug to `COLLECTION_SLUGS` (comma-separated) and restart the service.

## License

MIT
