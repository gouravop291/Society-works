# Stock Market Simulator (India) — Production Scaffold

This archive contains:
- `web/index.html` — The complete, responsive Stock Market Simulator web UI (ready for Vercel / Firebase Hosting / Capacitor).
- `firestore.rules` — Strict security rules preventing client-side balance/holding tampering.
- `firestore.indexes.json` — Composite indexes for ledger & order history queries.
- `functions/src/index.ts` — Server-side atomic Firestore transaction Cloud Functions (`placeVirtualOrder`, `resetVirtualAccount`) with idempotency protection.
- `capacitor.config.ts` — Android packaging configuration.

**Important:** This is a 100% virtual-money educational simulator. Replace the demo snapshot with a licensed Indian market data provider (server-side ingestion into `marketPrices/{symbol}`) before displaying live exchange prices.
