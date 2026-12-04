# Finora — Local Run & Free Long-Term Cloud Hosting Guide

## Architecture Built for Speed & Future AI
- **Frontend (`src/ui.html`)**: Optimistic local-first UI served directly from `src/app.js` on `/`. Every edit renders in **0ms** from local cache and batches changes in the background via delta sync (`/api/sync/push` & `/api/sync/pull?since=...`).
- **Backend (`src/app.js`, `src/local.js`)**: Ultra-lightweight **Hono** API (~14 KB) using Vercel's zero-config Hono integration (`export default app` in `src/app.js`) and `src/local.js` for local dev/LAN hosting.
- **Database (`src/db.js`)**: Uses **libSQL / SQLite** (`@libsql/client`):
  - **Locally**: Automatically creates `./data/finora.db` with zero setup.
  - **Production**: Connects to **Turso** (free cloud SQLite/libSQL with edge speed and native vector support for future AI RAG).
- **AI-Ready Layer (`src/ai.js`)**:
  - Includes `/api/ai/parse`, `/api/ai/chat`, and `/api/ai/history`, plus `ai_insights` and `ai_messages` database tables.
  - Works out-of-the-box with the built-in quantitative engine, and automatically upgrades to **Gemini LLM** when `GEMINI_API_KEY` is set on the server.

---

## 1. Run Locally (Desktop + Mobile on Same Wi-Fi)
```bash
cd /d G:\finora
npm start
```
The terminal prints both `http://localhost:3000` and your LAN IP (e.g. `http://192.168.x.x:3000`) so you can open it directly on your phone browser.

---

## 2. Free Long-Term Hosting: Vercel + Turso (Recommended)
Why **Vercel Hobby + Turso Starter**?
- **Both have permanent free tiers** (unlike Render's free tier, Vercel does **not** sleep for 30–50 seconds on inactivity, keeping your app fast).
- **HTTPS included automatically** (required for mobile secure context & Web Crypto `.finora` encrypted vaults).

### Step A — Create Free Cloud Database on Turso
1. Sign up at https://turso.tech (free Starter plan: up to 9 GB storage & 500M row reads/month).
2. Create a database named `finora`, then copy:
   - `TURSO_DATABASE_URL` (looks like `libsql://finora-yourname.turso.io`)
   - `TURSO_AUTH_TOKEN` (from Turso dashboard → Create Token)

### Step B — Deploy Free on Vercel
1. Push `G:\finora` to a free GitHub repository (or install Vercel CLI: `npm i -g vercel`).
2. Import the repository at https://vercel.com/new (or run `vercel` inside `G:\finora`).
3. In Vercel **Project Settings → Environment Variables**, add:
   - `TURSO_DATABASE_URL` = your Turso URL
   - `TURSO_AUTH_TOKEN` = your Turso token
   - `JWT_SECRET` = any long random 32+ character string
   - `GEMINI_API_KEY` = *(optional, for future/LLM AI features)*
4. Deploy! You will get a permanent `https://your-app.vercel.app` URL ready for mobile and desktop users.
