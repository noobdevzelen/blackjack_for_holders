const fs = require("fs");
const path = require("path");
const http = require("http");
const express = require("express");
const helmet = require("helmet");
const { Server } = require("socket.io");
const { nanoid } = require("nanoid");
const BJ = require("./game/blackjack");
const { verifySignature, getSplTokenUiAmount } = require("./server/solana_verify");

const SOLANA_HOLDER_CHECK = String(process.env.SOLANA_HOLDER_CHECK || "true").toLowerCase() === "true";
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const TOKEN_MINT = process.env.TOKEN_MINT || "";
const MIN_TOKEN_AMOUNT = parseFloat(process.env.MIN_TOKEN_AMOUNT || "1");

const nonces = new Map(); // wallet -> { nonce, expiresMs }
function makeNonce() { return nanoid(20); }
function getNonce(wallet) {
  const now = Date.now();
  const existing = nonces.get(wallet);
  if (existing && existing.expiresMs > now) return existing.nonce;
  const nonce = makeNonce();
  nonces.set(wallet, { nonce, expiresMs: now + 5 * 60 * 1000 });
  return nonce;
}
function clearNonce(wallet) { nonces.delete(wallet); }



const PORT = parseInt(process.env.PORT || "3000", 10);
const REQUIRE_ALLOWLIST = String(process.env.REQUIRE_ALLOWLIST || "false").toLowerCase() === "true";
const WINDOW_HOURS = parseFloat(process.env.WINDOW_HOURS || "5");
const ACTION_TIMEOUT_MS = parseInt(process.env.ACTION_TIMEOUT_MS || "15000", 10);
const MIN_HANDS_FOR_LEADERBOARD = parseInt(process.env.MIN_HANDS_FOR_LEADERBOARD || "10", 10);

const DATA_DIR = path.join(__dirname, "data");
const STATE_PATH = path.join(DATA_DIR, "state.json");
const HOLDERS_PATH = path.join(DATA_DIR, "holders_allowlist.json");

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf-8")); } catch { return fallback; }
}
function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2));
}

let holders = readJson(HOLDERS_PATH, { holders: [] }).holders || [];
let state = readJson(STATE_PATH, { leaderboard: {}, window: { id: null, startMs: null, endMs: null, winner: null } });

// leaderboard: wallet -> { allTimeWins, allTimeHands, windowWins, windowHands, lastSeenMs }
function ensurePlayer(wallet) {
  if (!state.leaderboard[wallet]) {
    state.leaderboard[wallet] = {
      allTimeWins: 0,
      allTimeHands: 0,
      windowWins: 0,
      windowHands: 0,
      lastSeenMs: Date.now()
    };
  }
  state.leaderboard[wallet].lastSeenMs = Date.now();
}

function newWindow() {
  const startMs = Date.now();
  const endMs = startMs + WINDOW_HOURS * 60 * 60 * 1000;
  const id = nanoid(10);
  state.window = { id, startMs, endMs, winner: null };
  // reset window counters
  for (const w of Object.keys(state.leaderboard)) {
    state.leaderboard[w].windowWins = 0;
    state.leaderboard[w].windowHands = 0;
  }
  persist();
}
function persist() {
  try { writeJson(STATE_PATH, state); } catch (e) { console.error("Persist error:", e); }
}

if (!state.window || !state.window.startMs || !state.window.endMs) {
  newWindow();
}

function computeWindowWinner() {
  // Winner by: windowWins desc, then winRate desc (min hands), then windowHands desc, then lastSeen
  const players = Object.entries(state.leaderboard).map(([wallet, s]) => {
    const hands = s.windowHands || 0;
    const wins = s.windowWins || 0;
    const winRate = hands > 0 ? wins / hands : 0;
    return { wallet, wins, hands, winRate, lastSeenMs: s.lastSeenMs || 0 };
  }).filter(p => p.hands >= MIN_HANDS_FOR_LEADERBOARD);

  players.sort((a, b) => {
    if (b.wins !== a.wins) return b.wins - a.wins;
    if (b.winRate !== a.winRate) return b.winRate - a.winRate;
    if (b.hands !== a.hands) return b.hands - a.hands;
    return b.lastSeenMs - a.lastSeenMs;
  });

  return players[0] || null;
}

// ------------------- Rooms -------------------
const rooms = new Map(); // roomId -> roomState

function createRoom() {
  const id = nanoid(8);
  const room = {
    id,
    createdMs: Date.now(),
    seats: Array.from({ length: 8 }, () => null), // wallet or null
    shoe: BJ.newShoe(6),
    hand: null, // handState
    phase: "waiting", // waiting | playing | resolving
    turnWallet: null,
    actionDeadlineMs: null,
    lastActionAtMs: null,
    lastResults: null,
    nextHandAtMs: null
  };
  rooms.set(id, room);
  return room;
}

function findOrCreateRoomWithSeat() {
  for (const r of rooms.values()) {
    const open = r.seats.findIndex(s => !s);
    if (open !== -1) return r;
  }
  return createRoom();
}

function seatedWallets(room) {
  return room.seats.filter(Boolean);
}

function roomSnapshot(room) {
  // Hide dealer hole card until finished
  let dealer = null;
  if (room.hand) {
    dealer = room.hand.dealer.map((c, idx) => {
      if (!room.hand.finished && idx === 1) return { r: "?", s: "?" };
      return c;
    });
  }
  const players = {};
  if (room.hand) {
    for (const [w, ph] of Object.entries(room.hand.players)) {
      players[w] = {
        hands: ph.hands.map(h => ({ cards: h.cards, done: h.done, doubled: h.doubled })),
        activeHandIndex: ph.activeHandIndex
      };
    }
  }
  return {
    id: room.id,
    phase: room.phase,
    seats: room.seats,
    dealer,
    players,
    turnWallet: room.turnWallet,
    actionDeadlineMs: room.actionDeadlineMs,
    lastResults: room.lastResults,
    nextHandAtMs: room.nextHandAtMs
  };
}

function broadcastRoom(io, room) {
  io.to(`room:${room.id}`).emit("room_state", roomSnapshot(room));
}

function broadcastLeaderboards(io) {
  io.emit("leaderboard_state", getLeaderboardPayload());
}

function getLeaderboardPayload() {
  const now = Date.now();
  const remainingMs = Math.max(0, state.window.endMs - now);

  const entries = Object.entries(state.leaderboard).map(([wallet, s]) => {
    const wHands = s.windowHands || 0;
    const wWins = s.windowWins || 0;
    const aHands = s.allTimeHands || 0;
    const aWins = s.allTimeWins || 0;
    return {
      wallet,
      windowWins: wWins,
      windowHands: wHands,
      windowWinRate: wHands ? wWins / wHands : 0,
      allTimeWins: aWins,
      allTimeHands: aHands,
      allTimeWinRate: aHands ? aWins / aHands : 0,
      lastSeenMs: s.lastSeenMs || 0
    };
  });

  const topWindow = [...entries]
    .filter(e => e.windowHands >= MIN_HANDS_FOR_LEADERBOARD)
    .sort((a,b) => (b.windowWins - a.windowWins) || (b.windowWinRate - a.windowWinRate) || (b.windowHands - a.windowHands))
    .slice(0, 25);

  const topAll = [...entries]
    .sort((a,b) => (b.allTimeWins - a.allTimeWins) || (b.allTimeWinRate - a.allTimeWinRate) || (b.allTimeHands - a.allTimeHands))
    .slice(0, 25);

  return {
    requireAllowlist: REQUIRE_ALLOWLIST,
    window: {
      id: state.window.id,
      startMs: state.window.startMs,
      endMs: state.window.endMs,
      remainingMs,
      lastWinner: state.window.winner || null,
      minHands: MIN_HANDS_FOR_LEADERBOARD
    },
    topWindow,
    topAll,
    rooms: Array.from(rooms.values()).map(r => ({
      id: r.id,
      seated: seatedWallets(r).length,
      phase: r.phase
    }))
  };
}

function isWalletAllowed(wallet) {
  if (!REQUIRE_ALLOWLIST) return true;
  return holders.includes(wallet);
}

function normalizeWallet(w) {
  return String(w || "").trim();
}

function startHandIfReady(io, room) {
  if (room.phase !== "waiting") return;
  const wallets = seatedWallets(room);
  if (wallets.length === 0) return;

  room.hand = BJ.newHandState(room.shoe, wallets);
  room.phase = "playing";
  room.turnWallet = BJ.currentPlayerWallet(room.hand);
  room.actionDeadlineMs = Date.now() + ACTION_TIMEOUT_MS;
  room.lastResults = null;
  room.nextHandAtMs = null;

  broadcastRoom(io, room);
}

function resolveIfDone(io, room) {
  if (!room.hand) return;

  // If no one has moves left, finalize
  const anyMoves = room.turnOrderHasMoves = room.hand.turnOrder.some(w => BJ.playerHasMoves ? BJ.playerHasMoves(room.hand, w) : true);
  // We don't export playerHasMoves in BJ; use internal check by attempting to advance:
  // We'll detect done by checking each player's hands:
  let still = false;
  for (const w of room.hand.turnOrder) {
    const ph = room.hand.players[w];
    if (!ph) continue;
    if (ph.hands.some(h => !h.done)) { still = true; break; }
  }
  if (still) return;

  room.phase = "resolving";
  const results = BJ.finalize(room.hand); // wallet -> outcomes[]
  room.lastResults = results;
  // Reveal dealer hole card + show results immediately
  broadcastRoom(io, room);

  // Update leaderboard: 1 win per winning hand outcome
  for (const [wallet, outs] of Object.entries(results)) {
    ensurePlayer(wallet);
    for (const o of outs) {
      state.leaderboard[wallet].allTimeHands += 1;
      state.leaderboard[wallet].windowHands += 1;
      if (o === "win") {
        state.leaderboard[wallet].allTimeWins += 1;
        state.leaderboard[wallet].windowWins += 1;
      }
    }
  }
  persist();
  broadcastLeaderboards(io);

  // Keep the finished round visible for a bit (dealer hole card revealed), then countdown before next hand.
const revealMs = 2500;      // time to watch dealer resolve
const countdownMs = 5000;   // time to read results

setTimeout(() => {
  room.phase = "round_complete";
  room.nextHandAtMs = Date.now() + countdownMs;
  broadcastRoom(io, room);

  setTimeout(() => {
    room.hand = null;
    room.phase = "waiting";
    room.turnWallet = null;
    room.actionDeadlineMs = null;
    room.nextHandAtMs = null;
    broadcastRoom(io, room);
    startHandIfReady(io, room);
  }, countdownMs);
}, revealMs);
}

function enforceTurnTimer(io, room) {
  if (room.phase !== "playing") return;
  if (!room.turnWallet || !room.hand) return;

  const now = Date.now();
  if (now < room.actionDeadlineMs) return;

  // Timeout: auto-stand current hand
  try {
    BJ.stand(room.hand, room.turnWallet);
  } catch {}
  // advance turn
  const next = BJ.advanceTurn(room.hand);
  if (next) {
    room.turnWallet = next;
    room.actionDeadlineMs = Date.now() + ACTION_TIMEOUT_MS;
  } else {
    room.turnWallet = null;
    room.actionDeadlineMs = null;
  }

  broadcastRoom(io, room);
  resolveIfDone(io, room);
}

setInterval(() => {
  // window roll
  const now = Date.now();
  if (now >= state.window.endMs) {
    const winner = computeWindowWinner();
    state.window.winner = winner ? {
      wallet: winner.wallet,
      wins: winner.wins,
      hands: winner.hands,
      winRate: winner.winRate,
      endedMs: state.window.endMs
    } : { wallet: null, wins: 0, hands: 0, winRate: 0, endedMs: state.window.endMs };
    persist();
    newWindow();
  }
}, 2000);

// ------------------- App -------------------
const app = express();
app.use(helmet({ contentSecurityPolicy: false })); // allow socket.io client
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/leaderboard", (req, res) => {
  res.json(getLeaderboardPayload());
});

app.get("/api/nonce", (req, res) => {
  const wallet = normalizeWallet(req.query.wallet);
  if (!wallet) return res.status(400).json({ ok: false, error: "Missing wallet" });

  const nonce = getNonce(wallet);
  const msg = `Verify Holder Blackjack
Wallet: ${wallet}
Nonce: ${nonce}
Expires: ${new Date(Date.now() + 5*60*1000).toISOString()}`;
  return res.json({ ok: true, wallet, message: msg });
});

app.post("/api/verify", async (req, res) => {
  const wallet = normalizeWallet(req.body?.wallet);
  const signature = normalizeWallet(req.body?.signature);
  const message = String(req.body?.message || "");
  if (!wallet) return res.status(400).json({ ok: false, error: "Missing wallet" });

  // Optional allowlist gate (extra restriction)
  if (!isWalletAllowed(wallet)) return res.status(403).json({ ok: false, error: "Not a verified holder (allowlist)" });

  if (SOLANA_HOLDER_CHECK) {
    if (!TOKEN_MINT) return res.status(500).json({ ok: false, error: "Server missing TOKEN_MINT" });
    if (!signature || !message) return res.status(400).json({ ok: false, error: "Missing signature/message" });

    const expectedNonce = getNonce(wallet);
    if (!message.includes(`Wallet: ${wallet}`) || !message.includes(`Nonce: ${expectedNonce}`)) {
      return res.status(400).json({ ok: false, error: "Invalid or expired nonce" });
    }

    let sigOk = false;
    try {
      sigOk = verifySignature({ wallet, message, signatureBase58: signature });
    } catch {
      return res.status(400).json({ ok: false, error: "Bad signature format" });
    }
    if (!sigOk) return res.status(403).json({ ok: false, error: "Signature verification failed" });

    let amount = 0;
    try {
      amount = await getSplTokenUiAmount({ rpcUrl: SOLANA_RPC_URL, wallet, mint: TOKEN_MINT });
    } catch (e) {
      console.error("SPL check error:", e);
      return res.status(500).json({ ok: false, error: "Failed to check token holdings (RPC)" });
    }

    if (amount < MIN_TOKEN_AMOUNT) {
      return res.status(403).json({ ok: false, error: `Not a holder (need >= ${MIN_TOKEN_AMOUNT})`, amount });
    }

    clearNonce(wallet);
    ensurePlayer(wallet);
    persist();
    return res.json({ ok: true, wallet, amount });
  }

  // Testing mode: no Solana check
  ensurePlayer(wallet);
  persist();
  return res.json({ ok: true, wallet });
});

const server = http.createServer(app);
const io = new Server(server);

io.on("connection", (socket) => {
  socket.emit("leaderboard_state", getLeaderboardPayload());

  socket.on("leaderboard_subscribe", () => {
    socket.emit("leaderboard_state", getLeaderboardPayload());
  });

  socket.on("join_quick", ({ wallet }) => {
    wallet = normalizeWallet(wallet);
    if (!isWalletAllowed(wallet)) return socket.emit("error_msg", { error: "Not verified holder" });

    const room = findOrCreateRoomWithSeat();
    const seat = room.seats.findIndex(s => !s);
    if (seat === -1) return socket.emit("error_msg", { error: "No seats available" });

    // Ensure one seat per wallet across rooms
    for (const r of rooms.values()) {
      const idx = r.seats.findIndex(s => s === wallet);
      if (idx !== -1) return socket.emit("error_msg", { error: "Wallet already seated in another room" });
    }

    room.seats[seat] = wallet;
    ensurePlayer(wallet);
    persist();

    socket.join(`room:${room.id}`);
    socket.data.wallet = wallet;
    socket.data.roomId = room.id;

    socket.emit("joined_room", { roomId: room.id, seatIndex: seat });
    broadcastRoom(io, room);
    broadcastLeaderboards(io);
    startHandIfReady(io, room);
  });

  socket.on("join_room", ({ wallet, roomId }) => {
    wallet = normalizeWallet(wallet);
    roomId = normalizeWallet(roomId);
    if (!isWalletAllowed(wallet)) return socket.emit("error_msg", { error: "Not verified holder" });
    const room = rooms.get(roomId) || createRoom(); // if missing, create fresh (rare)
    if (!rooms.get(roomId)) rooms.set(room.id, room);

    const seat = room.seats.findIndex(s => !s);
    if (seat === -1) return socket.emit("error_msg", { error: "Room is full" });

    for (const r of rooms.values()) {
      const idx = r.seats.findIndex(s => s === wallet);
      if (idx !== -1) return socket.emit("error_msg", { error: "Wallet already seated in another room" });
    }

    room.seats[seat] = wallet;
    ensurePlayer(wallet);
    persist();

    socket.join(`room:${room.id}`);
    socket.data.wallet = wallet;
    socket.data.roomId = room.id;

    socket.emit("joined_room", { roomId: room.id, seatIndex: seat });
    broadcastRoom(io, room);
    broadcastLeaderboards(io);
    startHandIfReady(io, room);
  });

  socket.on("spectate_room", ({ roomId }) => {
    roomId = normalizeWallet(roomId);
    const room = rooms.get(roomId);
    if (!room) return socket.emit("error_msg", { error: "Room not found" });
    socket.join(`room:${room.id}`);
    socket.data.roomId = room.id;
    socket.emit("joined_room", { roomId: room.id, seatIndex: null, spectating: true });
    broadcastRoom(io, room);
  });

  socket.on("leave_room", () => {
    const wallet = socket.data.wallet;
    const roomId = socket.data.roomId;
    if (!roomId) return;

    const room = rooms.get(roomId);
    if (room && wallet) {
      const idx = room.seats.findIndex(s => s === wallet);
      if (idx !== -1) room.seats[idx] = null;
      // If the leaving player was in-hand, remove them for next hand (keep current hand stable)
    }

    socket.leave(`room:${roomId}`);
    socket.data.roomId = null;
    socket.data.wallet = null;

    if (room) {
      broadcastRoom(io, room);
      broadcastLeaderboards(io);
    }
  });

  socket.on("action", ({ type }) => {
    const wallet = socket.data.wallet;
    const roomId = socket.data.roomId;
    if (!wallet || !roomId) return socket.emit("error_msg", { error: "Not seated" });
    const room = rooms.get(roomId);
    if (!room || room.phase !== "playing" || !room.hand) return;

    if (room.turnWallet !== wallet) return socket.emit("error_msg", { error: "Not your turn" });

    try {
      if (type === "hit") BJ.hit(room.hand, wallet);
      else if (type === "stand") BJ.stand(room.hand, wallet);
      else if (type === "double") {
        const ok = BJ.doubleDown(room.hand, wallet);
        if (!ok) return socket.emit("error_msg", { error: "Double not allowed" });
      }
      else if (type === "split") {
        const ok = BJ.split(room.hand, wallet);
        if (!ok) return socket.emit("error_msg", { error: "Split not allowed" });
      }
      else return;

      // After action, if current hand done, advance turn
      const ph = room.hand.players[wallet];
      const stillHas = ph && ph.hands.some(h => !h.done);
      if (!stillHas) {
        const next = BJ.advanceTurn(room.hand);
        if (next) {
          room.turnWallet = next;
          room.actionDeadlineMs = Date.now() + ACTION_TIMEOUT_MS;
        } else {
          room.turnWallet = null;
          room.actionDeadlineMs = null;
        }
      } else {
        // still same player's turn (e.g., hit without bust)
        room.actionDeadlineMs = Date.now() + ACTION_TIMEOUT_MS;
      }

      broadcastRoom(io, room);
      resolveIfDone(io, room);
    } catch (e) {
      socket.emit("error_msg", { error: "Action failed" });
    }
  });

  socket.on("disconnect", () => {
    // Auto-leave seat on disconnect
    const wallet = socket.data.wallet;
    const roomId = socket.data.roomId;
    if (!roomId || !wallet) return;
    const room = rooms.get(roomId);
    if (!room) return;
    const idx = room.seats.findIndex(s => s === wallet);
    if (idx !== -1) room.seats[idx] = null;
    broadcastRoom(io, room);
    broadcastLeaderboards(io);
  });
});

// tick room timers
setInterval(() => {
  for (const room of rooms.values()) {
    enforceTurnTimer(io, room);
    // cleanup empty rooms occasionally
    if (seatedWallets(room).length === 0 && room.phase === "waiting") {
      // keep a few idle rooms; remove very old empties
      if (Date.now() - room.createdMs > 30 * 60 * 1000) rooms.delete(room.id);
    }
  }
}, 500);

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`REQUIRE_ALLOWLIST=${REQUIRE_ALLOWLIST}  WINDOW_HOURS=${WINDOW_HOURS}`);
});
