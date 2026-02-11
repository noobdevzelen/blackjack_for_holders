# Memecoin Multiplayer Blackjack (8-seat rooms) + Public Wins Leaderboard

This is a complete, runnable multiplayer blackjack web app:
- **Up to 8 seats per table**
- **Multiple rooms** (auto-created as needed)
- **"Verified holder" gate** via a simple allowlist (MVP)
- **Server-authoritative** dealing + outcomes
- **Global leaderboard** (wins tracked + shown on homepage)
- **Rolling window leaderboard** (resets every 5 hours by default) with winner display (payout handled manually by you)

> No reward distribution code is included.

---

## 1) Install + Run (Local)

1. Install Node.js (v18+ recommended)
2. In this folder:

```bash
npm install
npm start
```

Open:
- Homepage: http://localhost:3000
- Tables: join from homepage

---

## 2) "Verified Holder" Gate

For an MVP, this project uses an allowlist file:

- `data/holders_allowlist.json`

If `.env` has:

- `REQUIRE_ALLOWLIST=true` → users must enter a wallet that exists in the allowlist
- `REQUIRE_ALLOWLIST=false` → any wallet-like string can join (useful for testing)

Create a `.env` by copying `.env.example`:

```bash
cp .env.example .env
```

Then edit values as needed.

---

## 3) Leaderboard Windows (every 5 hours)

By default `WINDOW_HOURS=5`.

The app tracks:
- `allTimeWins` (never resets)
- `windowWins` (resets every window)

The homepage shows:
- Time remaining in current window
- Top players in current window
- Top players all-time
- The last window winner

---

## 4) Deploy

This is a simple Node server. You can deploy to:
- Render
- Fly.io
- Railway
- Any VPS

Make sure you keep `data/` writable if you want leaderboard persistence across restarts.

---

## 5) Notes / Next Up Ideas

- Replace allowlist with real on-chain token holder checks (Solana/SPL, EVM/ERC-20).
- Add proof-of-fairness (seed commit/reveal).
- Add spectator mode (already supported: anyone can watch a table page).
- Add username display (currently wallet is the display name).



---

## Solana holder verification (real)

This version supports **real Solana SPL holder verification**.

1) Copy `.env.example` to `.env`
2) Set:
- `SOLANA_HOLDER_CHECK=true`
- `TOKEN_MINT=<your SPL token mint address>`
- `MIN_TOKEN_AMOUNT=<minimum tokens required>`
- `SOLANA_RPC_URL=<your preferred RPC (mainnet)>`

The UI includes **Connect Phantom**. Verification requires a wallet signature (prevents someone from typing another wallet).

Frontend note: it loads a tiny `bs58` helper from a CDN for encoding the signature.
If you prefer fully offline hosting, download `bs58.min.js` and serve it from `public/` instead.
