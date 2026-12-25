# Monopoly Online

A real-time multiplayer Monopoly web game built with **Next.js 16**, **React 19**, **TypeScript**, **Three.js**, **Node.js**, **Express**, and **Socket.IO**. Designed around a strictly **server-authoritative** game engine with 3D physics-driven dice, full Monopoly rules, synthesized Web Audio sound effects, resilient disk persistence, and adaptive desktop & mobile layouts.

**[🎮 Live Demo](https://monopoly-pied-seven.vercel.app/)** · **[📂 Source Code](https://github.com/Cykshi/monopoly-)** · **[🐛 Report an Issue](https://github.com/Cykshi/monopoly-/issues)**

---

## Gameplay

![Monopoly Online Gameplay](docs/images/gameplay.png)

---

## Key Features

### Multiplayer & Lobby Experience
- **Room Codes & Invite Links:** Create private 6-character rooms for 2–6 players or share direct invite links (`?room=CODE`) that prefill the room code, highlight Join, and let players enter their name and pick their token colour before entering.
- **Interactive Player Bar:** Live roster above the board highlights the active player, badges the **Host**, and lets you click any player to highlight all of their owned properties on the board.
- **Post-Game Rematch Flow:** After Game Over, players can choose **Back to Same Lobby** (resets all balances, properties, houses, cards, and turn state while preserving the room code and player identities for an instant rematch) or **Return to Main Screen** (leaves the room and clears session state).
- **Host Controls & Democratic Vote-Kick:** Host-managed room settings with automatic host promotion if the host leaves the lobby, plus unanimous server-verified vote-kicking (3+ active players).

### Server-Authoritative Game Engine
- **Authoritative Dice, Movement & Turn Order:** Dice rolls, starting-player selection, doubles extra rolls, 3-consecutive-doubles-to-jail, and turn rotation are computed exclusively on the server and broadcast identically to every client.
- **Strict Action Sequencing:** Landing effects, rent/tax settlement, and private Surprise/Treasure card resolutions complete before extra rolls or turn-end prompts appear.
- **Anti-Cheat & Replay Protection:** Per-seat UUID session tokens, turn-ownership gates, and `actionId` deduplication prevent spoofed, out-of-turn, or replayed actions.
- **Turn Clocks:** Configurable turn timer (120s default) with automatic timeout handling.

### Classic Monopoly Economy & Rules
- **Property & Building Rules:**
  - Full colour-group ownership (monopoly) is required before building houses or hotels.
  - Enforces **even building**, **even selling**, and official bank supply limits (**32 houses / 12 hotels**).
  - Unimproved monopolies collect double rent; utilities and airports scale by count owned.
  - **Sell-Houses-First Rule:** All houses in a colour group (including on the tile itself) must be sold before mortgaging, trading, or selling a property card back to the bank.
- **Mortgaging & Liquidation:** Mortgage unimproved properties for 50% value, unmortgage with 10% interest, and pay the 10% transfer fee on mortgaged properties received in trades. Players short on cash are prompted to sell houses or mortgage properties before declaring bankruptcy.
- **Live Auctions & Bilateral Trading:** Real-time timed auctions with anti-sniping and self-outbid protection, plus player-to-player cash & property trades.
- **Jail & Special Tiles:** Enter jail via tile, card, or three consecutive doubles; exit via bail, Get Out of Jail Free card, or rolling doubles (with 3rd-turn forced bail/bankruptcy). Includes Skill/Movement cards, Tax tiles, Club fees, and shared Rest House pot payouts.

### 3D Dice, Audio & Adaptive UI
- **3D Physics Dice:** Interactive Three.js dice (`@react-three/fiber` + `@react-three/cannon`) that settle seamlessly onto the server's authoritative roll values.
- **Web Audio Sound System:** 35 synthesized sound effects (dice, footsteps, purchases, rent, taxes, cards, auctions, builds, mortgages, trades, jail, bankruptcy, victory, turn cues) plus background music, with independent SFX/Music volume sliders, mute toggle, autoplay unlock, and socket-event deduplication.
- **Desktop & Mobile Layouts:** Full-screen desktop layout with side management panels; streamlined mobile layout with Board/Settings tabs, inline balance & property strip near the board, and floating chat.
- **Resilient Persistence & Reconnect:** Atomic per-room JSON persistence (`DATA_DIR`) restores active games across browser refreshes and server restarts while cleanly preventing finished games from being resurrected.

---

## Tech Stack

| Layer | Technologies |
|---|---|
| **Frontend** | Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS v4 |
| **3D Graphics & Physics** | Three.js, `@react-three/fiber`, `@react-three/cannon`, `@react-three/drei` |
| **Audio** | Web Audio API (procedural SFX synthesizer & ambient music) |
| **Backend** | Node.js (CommonJS), Express 5, Socket.IO 4 |
| **Persistence** | File-backed atomic JSON room store (`DATA_DIR`) |
| **Deployment** | Vercel (Frontend), Render (Backend) |

---

## Architecture

```text
┌──────────────────────────────────────────────────────────┐
│                    Next.js Frontend                      │
│  React 19 · Tailwind CSS · Three.js 3D Physics Dice      │
│  Turn State Machine · Web Audio SFX · Responsive Layouts │
└────────────────────────────▲─────────────────────────────┘
                             │
                WebSocket / Socket.IO Events
          (Authenticated via per-seat UUID tokens)
                             │
┌────────────────────────────▼─────────────────────────────┐
│                     Express Backend                      │
│  Authoritative Game Engine · Anti-Cheat & Action Gates   │
│  Turn Timers · Board & Economy Rules · Room Persistence  │
└────────────────────────────▲─────────────────────────────┘
                             │
               Atomic JSON Room Store (DATA_DIR)
```

---

## Project Structure

```text
monopoly-/
├── backend/
│   ├── game/
│   │   ├── board.js             # Authoritative board tiles, rents, costs & monopoly rules
│   │   ├── cards.js             # Surprise & Treasure card decks and effects
│   │   ├── turns.js             # Server turn order, doubles & rotation logic
│   │   └── validation.js        # Action payload & game-rule validators
│   ├── server.js                # Express + Socket.IO server, room lifecycle & game handlers
│   ├── persistence.js           # Atomic JSON disk persistence and boot restoration
│   ├── run-tests.js             # Isolated test server & regression suite runner
│   ├── test-*.js                # 36 automated backend, security & game-rule test suites
│   └── .env.example             # Backend environment configuration template
├── frontend/
│   ├── app/
│   │   ├── page.tsx             # Main game UI, board, modals, lobby & socket state
│   │   ├── dice.tsx             # Three.js 3D physics dice canvas
│   │   ├── layout.tsx           # Root Next.js layout
│   │   └── globals.css          # Theme styles and animations
│   └── lib/
│       ├── sound.ts             # Web Audio SFX & background music engine
│       ├── turn-state.ts        # Turn & action button eligibility helpers
│       ├── invite-session.ts    # Invite-link parsing & session handling
│       ├── restore-state.ts     # Reconnect & lobby restoration helpers
│       ├── card-privacy.ts      # Private card display guards
│       └── start-game.ts        # Game start synchronization helpers
├── docs/
│   └── images/                  # Gameplay screenshots
├── scripts/                     # Developer & Playwright layout verification scripts
└── README.md
```

---

## Run Locally

### Prerequisites
- **Node.js** `>= 18.0.0`
- **npm** `>= 9.0.0`
- **Git**

### 1. Clone the Repository

```bash
git clone https://github.com/Cykshi/monopoly-.git
cd monopoly-
```

### 2. Start the Backend Server

```bash
cd backend
npm install
cp .env.example .env
npm start
```

For development with auto-restart on file changes:

```bash
npm run dev
```

The backend listens on `http://localhost:3001` by default.

### 3. Start the Frontend Application

In a second terminal:

```bash
cd frontend
npm install
```

Create `frontend/.env.local`:

```env
NEXT_PUBLIC_SOCKET_URL=http://localhost:3001
```

Start the dev server:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

---

## Environment Variables

### Backend (`backend/.env`)

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3001` | HTTP & Socket.IO server port |
| `NODE_ENV` | `development` | Runtime environment (`development`, `production`, `test`) |
| `CLIENT_URL` | `http://localhost:3000` | Comma-separated allowed frontend CORS origins |
| `DATA_DIR` | `./data` | Directory for persisted room JSON files |
| `TURN_TIME_LIMIT_MS` | `120000` | Per-turn timeout in milliseconds (2 minutes) |
| `RESTORED_ROOM_TTL_MS` | `900000` | Grace period before reaping empty restored rooms (15 minutes) |

### Frontend (`frontend/.env.local`)

| Variable | Default | Description |
|---|---|---|
| `NEXT_PUBLIC_SOCKET_URL` | `http://localhost:3001` | Backend Socket.IO server URL |

---

## Testing & Verification

The repository includes **36 automated test suites** in `backend/test-*.js` covering dice & doubles authority, fair multiplayer turn rotation (2–6 players), jail entry/exit, building & monopoly rules, property selling, mortgaging, auctions, trading, card privacy, bankruptcy/vote-kick, Game Over & rematch flows, sound system wiring, reconnects, and anti-cheat security.

### Run All Backend Tests

```bash
cd backend

# Run the full regression suite against an isolated test server
npm test

# Run offline unit tests only (movement & persistence)
npm run test:offline
```

### Run Targeted Suites

```bash
node run-tests.js test-doubles-authority
node run-tests.js test-turn-fairness
node run-tests.js test-building-authority
node run-tests.js test-property-selling
node run-tests.js test-new-game-flow
node run-tests.js test-monopoly-rules-and-bugs
node test-sound-system.js
```

### Frontend Type Check & Production Build

```bash
cd frontend
npx tsc --noEmit
npm run build
```

---

## Developer Scripts

Additional layout audit and browser verification scripts live in [`scripts/`](scripts/). See [`scripts/README.md`](scripts/README.md) for usage details.

---

## Author

**Cykshi** · [GitHub Profile](https://github.com/Cykshi)
