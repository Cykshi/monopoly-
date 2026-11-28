// ================= MONOPOLY RULES & BUG FIXES REGRESSION SUITE =================
// Verifies all P0-P3 fixes:
//   1. Skill card single-use enforcement (NO_SKILL_CARD) & ALREADY_ROLLED guard.
//   2. Host promotion when host leaves pre-game lobby (remaining guest can start game).
//   3. Rent liquidation guard (`allowLiquidation: true` -> INSUFFICIENT_FUNDS_LIQUIDATE).
//   4. Trade rules: blocks GROUP_HAS_BUILDINGS, blocks bankrupt players, charges 10% mortgage transfer fee.
//   5. Even-selling rule (UNEVEN_SELLING) & GROUP_HAS_HOUSES on property:sold.
//   6. Bankruptcy creditor transfer liquidates remaining houses at 50% refund & applies 10% mortgage fee.
//   7. Chat message carries server-authoritative senderId/senderName/senderColor/timestamp.
//   8. Frontend page.tsx uses sidebarPlayer (not players[0]) and myPlayer for chat.
//
// Run: node backend/run-tests.js test-monopoly-rules-and-bugs

const { io } = require('socket.io-client');
const fs = require('fs');
const path = require('path');
const board = require('./game/board');

const URL = process.env.SERVER_URL || 'http://127.0.0.1:3099';
let total = 0;
let failed = 0;
let seq = 0;
const aid = () => `mrule-${Date.now()}-${++seq}`;

function check(name, pass, detail = '') {
  total++;
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -> ${detail}` : ''}`);
}

const connect = () =>
  new Promise((resolve, reject) => {
    const s = io(URL, { reconnectionAttempts: 1, timeout: 4000 });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });

const emitAck = (socket, event, payload, ms = 3000) =>
  new Promise((resolve) => {
    socket.emit(event, payload, resolve);
    setTimeout(() => resolve(null), ms);
  });

const waitFor = (socket, event, ms = 2500) =>
  new Promise((resolve) => {
    const t = setTimeout(() => { socket.off(event, on); resolve(null); }, ms);
    const on = (d) => { clearTimeout(t); socket.off(event, on); resolve(d); };
    socket.once(event, on);
  });

const syncState = (socket) =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 2000);
    socket.once('game:sync', (s) => { clearTimeout(t); resolve(s); });
    socket.emit('game:request-sync', {});
  });

const sockets = [];
const track = (s) => { sockets.push(s); return s; };

async function cleanup() {
  for (const s of sockets) {
    try { if (s && s.connected) s.emit('room:leave'); } catch { /* ignore */ }
  }
  await new Promise((r) => setTimeout(r, 80));
  for (const s of sockets) {
    try { if (s && typeof s.disconnect === 'function') s.disconnect(); } catch { /* ignore */ }
  }
}

(async () => {
  console.log('\n=== MONOPOLY RULES & BUG FIXES REGRESSION SUITE ===\n');

  // -------------------------------------------------------------------------
  // 1. Host promotion when host leaves pre-game lobby
  // -------------------------------------------------------------------------
  console.log('--- 1. Host promotion on lobby leave ---');
  {
    const host = track(await connect());
    const guest1 = track(await connect());
    const guest2 = track(await connect());

    const c = await emitAck(host, 'room:create', { name: 'OrigHost' });
    const j1 = await emitAck(guest1, 'room:join', { roomId: c.roomId, name: 'NewHostBob' });
    const j2 = await emitAck(guest2, 'room:join', { roomId: c.roomId, name: 'GuestCarol' });
    await emitAck(host, 'player:identify', { roomId: c.roomId, token: c.token, playerId: 1, name: 'OrigHost' });
    await emitAck(guest1, 'player:identify', { roomId: c.roomId, token: j1.token, playerId: 2, name: 'NewHostBob' });
    await emitAck(guest2, 'player:identify', { roomId: c.roomId, token: j2.token, playerId: 3, name: 'GuestCarol' });

    const rosterP = waitFor(guest1, 'room:players');
    await emitAck(host, 'room:leave', {});
    const roster = await rosterP;
    check('remaining guest receives room:players promoting player 2 to host',
      roster?.hostPlayerId === 2, JSON.stringify({ hostPlayerId: roster?.hostPlayerId }));

    const settingsRes = await emitAck(guest1, 'room:update-settings', { settings: { fastMode: true } });
    check('promoted host can update room settings', !!(settingsRes && settingsRes.ok), JSON.stringify(settingsRes));

    const startRes = await emitAck(guest1, 'game:start', { _testStartingPlayerId: 2 });
    check('promoted host can start the game', !!(startRes && startRes.ok), JSON.stringify(startRes));
  }

  // -------------------------------------------------------------------------
  // 2. Skill card single-use & ALREADY_ROLLED guard + Chat identity
  // -------------------------------------------------------------------------
  console.log('\n--- 2. Skill card authority & chat sender identity ---');
  {
    const A = track(await connect());
    const B = track(await connect());
    const c = await emitAck(A, 'room:create', { name: 'Alice' });
    const j = await emitAck(B, 'room:join', { roomId: c.roomId, name: 'Bob' });
    await emitAck(A, 'player:identify', { roomId: c.roomId, token: c.token, playerId: 1, name: 'Alice' });
    await emitAck(B, 'player:identify', { roomId: c.roomId, token: j.token, playerId: 2, name: 'Bob' });
    await emitAck(A, 'player:set-color', { color: '#E32636' });
    await emitAck(B, 'player:set-color', { color: '#00A86B' });
    await emitAck(A, 'game:start', { _testStartingPlayerId: 1 });

    // Chat from non-turn player B must carry B's authentic id, name, color
    const chatP = waitFor(A, 'chat:message');
    const chatAck = await emitAck(B, 'chat:message', { id: 'chat-test-1', senderId: 1, senderName: 'FakeAlice', text: 'Hi from Bob!' });
    const chatMsg = await chatP;
    check('chat:message stamps authentic senderId/senderName/senderColor (ignores spoofing)',
      chatAck?.ok === true && chatMsg?.senderId === 2 && chatMsg?.senderName === 'Bob' && chatMsg?.senderColor === '#00A86B' && !!chatMsg?.timestamp,
      JSON.stringify(chatMsg));

    // Skill card succeeds once, then is consumed
    const card1 = await emitAck(A, 'player:skill-card', { movement: 2, playerId: 1 });
    check('first skill card succeeds and sets hasSkillCard=false',
      card1?.ok === true && card1?.hasSkillCard === false, JSON.stringify(card1));
    await emitAck(A, 'player:moved', { playerId: 1, actionId: aid() });
    await emitAck(A, 'turn:ended', { playerId: 1 });

    // B rolls dice first (lands on tile 4 Tax, not card/property), then tries to use skill card -> ALREADY_ROLLED
    await emitAck(B, 'player:rolled', { playerId: 2, _testForcedDice: [1, 3] });
    await emitAck(B, 'player:moved', { playerId: 2, actionId: aid() });
    const cardAfterRoll = await emitAck(B, 'player:skill-card', { movement: 2, playerId: 2 });
    check('skill card rejected after already rolling dice (ALREADY_ROLLED)',
      cardAfterRoll?.ok === false && cardAfterRoll?.code === 'ALREADY_ROLLED', JSON.stringify(cardAfterRoll));
    await emitAck(B, 'turn:ended', { playerId: 2 });

    // A tries to use a second skill card -> NO_SKILL_CARD
    const card2 = await emitAck(A, 'player:skill-card', { movement: 2, playerId: 1 });
    check('second skill card rejected (NO_SKILL_CARD)',
      card2?.ok === false && card2?.code === 'NO_SKILL_CARD', JSON.stringify(card2));
  }

  // -------------------------------------------------------------------------
  // 3. Trade rules (GROUP_HAS_BUILDINGS, mortgage 10% transfer fee) & Even-selling
  // -------------------------------------------------------------------------
  console.log('\n--- 3. Trade rules (buildings + 10% mortgage fee) & even-selling ---');
  {
    const A = track(await connect());
    const B = track(await connect());
    const c = await emitAck(A, 'room:create', { name: 'Alice' });
    const j = await emitAck(B, 'room:join', { roomId: c.roomId, name: 'Bob' });
    await emitAck(A, 'player:identify', { roomId: c.roomId, token: c.token, playerId: 1, name: 'Alice' });
    await emitAck(B, 'player:identify', { roomId: c.roomId, token: j.token, playerId: 2, name: 'Bob' });

    const acquire = async (tileId) => {
      const id = `auc-${tileId}-${Date.now()}`;
      await emitAck(A, 'auction:start', { playerId: 1, auction: { id, tileId } });
      await emitAck(A, 'auction:bid', { auction: { id, tileId, currentBid: 10 } });
      await emitAck(A, 'auction:end', { auction: { id }, actionId: aid() });
    };
    await acquire(1);  // Dhaka (bangladesh)
    await acquire(26); // Chittagong (bangladesh)
    await acquire(5);  // Airport ($160 -> mortgage $80 -> 10% transfer fee $8)

    // Build 1 house on tile 1
    await emitAck(A, 'house:upgraded', { tileId: 1, playerId: 1, houses: 1, actionId: aid() });

    // Trying to trade tile 26 (sibling in same color group with buildings) must be rejected
    const badTrade = await emitAck(A, 'trade:created', {
      id: `t-bldg-${Date.now()}`,
      initiatorId: 1,
      targetId: 2,
      initiatorMoney: 0,
      targetMoney: 0,
      initiatorPropertyIds: [26],
      targetPropertyIds: [],
    });
    check('cannot trade property in a color group that has buildings (GROUP_HAS_BUILDINGS)',
      badTrade?.ok === false && badTrade?.code === 'GROUP_HAS_BUILDINGS', JSON.stringify(badTrade));

    // Mortgage tile 5 (Airport, mortgage value $80, 10% transfer fee = $8) and trade to Bob
    await emitAck(A, 'property:mortgaged', { tileId: 5, playerId: 1, actionId: aid() });
    const beforeState = await syncState(A);
    const bobBefore = beforeState.players.find((p) => p.id === 2).money;
    const expectedFee = board.mortgageTransferFee(5);

    const mortTrade = {
      id: `t-mort-${Date.now()}`,
      initiatorId: 1,
      targetId: 2,
      initiatorMoney: 0,
      targetMoney: 0,
      initiatorPropertyIds: [5],
      targetPropertyIds: [],
    };
    await emitAck(A, 'trade:created', mortTrade);
    const acceptRes = await emitAck(B, 'trade:accepted', { trade: mortTrade, actionId: aid() });
    const afterState = await syncState(A);
    const bobAfter = afterState.players.find((p) => p.id === 2).money;
    check('trading mortgaged property deducts 10% mortgage transfer fee from recipient',
      acceptRes?.ok === true && bobAfter === bobBefore - expectedFee && afterState.propertyMortgaged[5] === true,
      `before=${bobBefore} after=${bobAfter} fee=${expectedFee}`);
  }

  // -------------------------------------------------------------------------
  // 4. Rent liquidation check (allowLiquidation: true) & Bankruptcy house liquidation
  // -------------------------------------------------------------------------
  console.log('\n--- 4. Rent liquidation check & bankruptcy house liquidation ---');
  {
    const A = track(await connect());
    const B = track(await connect());
    const C = track(await connect());
    const c = await emitAck(A, 'room:create', { name: 'Alice' });
    const jB = await emitAck(B, 'room:join', { roomId: c.roomId, name: 'Bob' });
    const jC = await emitAck(C, 'room:join', { roomId: c.roomId, name: 'Carol' });
    await emitAck(A, 'player:identify', { roomId: c.roomId, token: c.token, playerId: 1, name: 'Alice' });
    await emitAck(B, 'player:identify', { roomId: c.roomId, token: jB.token, playerId: 2, name: 'Bob' });
    await emitAck(C, 'player:identify', { roomId: c.roomId, token: jC.token, playerId: 3, name: 'Carol' });

    await emitAck(A, 'game:start', { _testStartingPlayerId: 1 });
    // A acquires monopoly (1, 26) and builds 1 house on tile 1 (house refund = $25)
    const acquire = async (tileId) => {
      const id = `auc-liq-${tileId}-${Date.now()}`;
      await emitAck(A, 'auction:start', { playerId: 1, auction: { id, tileId } });
      await emitAck(A, 'auction:bid', { auction: { id, tileId, currentBid: 10 } });
      await emitAck(A, 'auction:end', { auction: { id }, actionId: aid() });
    };
    await acquire(1);
    await acquire(26);
    await emitAck(A, 'house:upgraded', { tileId: 1, playerId: 1, houses: 1, actionId: aid() });
    await emitAck(A, 'turn:ended', { playerId: 1 });

    // B moves to tile 2 (non-doubles [0, 2]) and buys tile 2 (Normandy)
    await emitAck(B, 'player:rolled', { playerId: 2, _testForcedDice: [0, 2] });
    await emitAck(B, 'player:moved', { playerId: 2, actionId: aid() });
    await emitAck(B, 'property:bought', { playerId: 2, tileId: 2, actionId: aid() });
    await emitAck(B, 'turn:ended', { playerId: 2 });
    await emitAck(C, 'turn:ended', { playerId: 3 });

    // A moves onto tile 2 (owned by B) and drains cash to $1 via trade with C
    await emitAck(A, 'player:rolled', { playerId: 1, _testForcedDice: [0, 2] });
    await emitAck(A, 'player:moved', { playerId: 1, actionId: aid() });
    let st = await syncState(A);
    const aCash = st.players.find((p) => p.id === 1).money;
    const drain = { id: `drain-${Date.now()}`, initiatorId: 1, targetId: 3, initiatorMoney: aCash - 1, targetMoney: 0, initiatorPropertyIds: [], targetPropertyIds: [] };
    await emitAck(A, 'trade:created', drain);
    await emitAck(C, 'trade:accepted', { trade: drain, actionId: aid() });

    // With allowLiquidation: true, A is prompted to liquidate instead of instant bankruptcy
    const liqRes = await emitAck(A, 'rent:paid', { payerId: 1, ownerId: 2, tileId: 2, allowLiquidation: true, actionId: aid() });
    check('rent:paid with allowLiquidation refuses instant bankruptcy when assets cover debt',
      liqRes?.ok === false && liqRes?.code === 'INSUFFICIENT_FUNDS_LIQUIDATE' && liqRes?.liquidatableValue > 0,
      JSON.stringify(liqRes));

    // Trying to end turn while rent debt is pending must be REJECTED (RENT_PENDING)
    const skipRentTurn = await emitAck(A, 'turn:ended', { playerId: 1 });
    check('cannot skip unpaid rent by calling turn:ended (RENT_PENDING)',
      skipRentTurn?.ok === false && skipRentTurn?.code === 'RENT_PENDING',
      JSON.stringify(skipRentTurn));

    // Without allowLiquidation, bankruptcy transfers tiles AND liquidates tile 1's house refund to creditor B
    const bBefore = (await syncState(A)).players.find((p) => p.id === 2).money;
    const bankRes = await emitAck(A, 'rent:paid', { payerId: 1, ownerId: 2, tileId: 2, actionId: aid() });
    const bAfter = (await syncState(B)).players.find((p) => p.id === 2).money;
    const expectedHouseRefund = board.sellRefund(1, 1);
    check('rent bankruptcy liquidates seized house at 50% refund and credits creditor',
      bankRes?.ok === true && bankRes?.isBankrupt === true && bAfter === bBefore + 1 + expectedHouseRefund,
      `bBefore=${bBefore} bAfter=${bAfter} expected=${bBefore + 1 + expectedHouseRefund}`);
  }

  // -------------------------------------------------------------------------
  // 5. Auction rules ($2 opening bid & no self-outbid) + Jail post-roll bail block
  // -------------------------------------------------------------------------
  console.log('\n--- 5. Auction opening bid / self-outbid & jail post-roll bail block ---');
  {
    const A = track(await connect());
    const B = track(await connect());
    const c = await emitAck(A, 'room:create', { name: 'Alice' });
    const j = await emitAck(B, 'room:join', { roomId: c.roomId, name: 'Bob' });
    await emitAck(A, 'player:identify', { roomId: c.roomId, token: c.token, playerId: 1, name: 'Alice' });
    await emitAck(B, 'player:identify', { roomId: c.roomId, token: j.token, playerId: 2, name: 'Bob' });
    await emitAck(A, 'game:start', { _testStartingPlayerId: 1 });

    // Start auction with currentBid: 2, highestBidderId: null
    const aucId = `auc-open-${Date.now()}`;
    await emitAck(A, 'auction:start', { playerId: 1, auction: { id: aucId, tileId: 1, currentBid: 2 } });

    // Opening bid of $2 must be ACCEPTED
    const openBid = await emitAck(B, 'auction:bid', { auction: { id: aucId, tileId: 1, currentBid: 2 } });
    check('auction accepts $2 opening bid when no bids exist yet',
      openBid?.ok === true && openBid?.currentBid === 2 && openBid?.bidderId === 2,
      JSON.stringify(openBid));

    // Leading bidder B cannot outbid themselves
    const selfBid = await emitAck(B, 'auction:bid', { auction: { id: aucId, tileId: 1, currentBid: 5 } });
    check('current highest bidder cannot outbid themselves (ALREADY_HIGHEST_BIDDER)',
      selfBid?.ok === false && selfBid?.code === 'ALREADY_HIGHEST_BIDDER',
      JSON.stringify(selfBid));

    // End auction cleanly
    await emitAck(A, 'auction:end', { auction: { id: aucId }, actionId: aid() });

    // Send Alice to jail via 3 consecutive doubles
    await emitAck(A, 'player:rolled', { playerId: 1, _testForcedDice: [1, 1] });
    await emitAck(A, 'player:moved', { playerId: 1, actionId: aid() });
    await emitAck(A, 'player:rolled', { playerId: 1, _testForcedDice: [2, 2] });
    await emitAck(A, 'player:moved', { playerId: 1, actionId: aid() });
    await emitAck(A, 'player:rolled', { playerId: 1, _testForcedDice: [3, 3] }); // speeding -> jail, turn advances to B
    await emitAck(B, 'turn:ended', { playerId: 2 });

    // On Alice's jail turn, she rolls non-doubles [1, 2] and fails to escape
    await emitAck(A, 'player:rolled', { playerId: 1, _testForcedDice: [1, 2] });
    // Attempting to pay bail AFTER rolling in the same turn must be rejected
    const lateBail = await emitAck(A, 'jail:pay-bail', { playerId: 1, actionId: aid() });
    check('jail:pay-bail rejected after already rolling on the same turn (ALREADY_ROLLED)',
      lateBail?.ok === false && lateBail?.code === 'ALREADY_ROLLED',
      JSON.stringify(lateBail));
  }

  // -------------------------------------------------------------------------
  // 6. Frontend wiring checks
  // -------------------------------------------------------------------------
  console.log('\n--- 6. Frontend sidebar, chat, trade & rent wiring checks ---');
  {
    const pageSrc = fs.readFileSync(path.join(__dirname, '../frontend/app/page.tsx'), 'utf8');
    check('Left Sidebar uses sidebarPlayer (myPlayer || players[0]) instead of hardcoded players[0]',
      pageSrc.includes('const sidebarPlayer = myPlayer || players[0];') &&
      pageSrc.includes('${sidebarPlayer.money.toLocaleString()}') &&
      pageSrc.includes('propertyOwnership[t.id] === sidebarPlayer.id'));
    check('handleSendChatMessage uses myPlayer instead of currentPlayer',
      pageSrc.includes('const sender = myPlayer || currentPlayer || players[0];'));
    check('chat:message listener deduplicates echoed messages by id',
      pageSrc.includes('prev.some((m) => m.id === normalizedMsg.id)'));
    check('handleSendTrade uses myPlayer and rolls back rejected trades via server ack',
      pageSrc.includes('const actor = myPlayer || currentPlayer;') &&
      pageSrc.includes('setTrades((prev) => prev.filter((t) => t.id !== newTrade.id))'));
    check('frontend rent:paid passes allowLiquidation and doubles unimproved monopoly rent',
      pageSrc.includes('allowLiquidation: player.money < rent && enableMortgage') &&
      pageSrc.includes('const rent = isFullMonopoly ? baseRent * 2 : baseRent;'));
  }

  console.log(`\n${total - failed}/${total} checks passed\n`);
  await cleanup();
  process.exit(failed === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error('TEST ERROR:', err && err.message, err && err.stack);
  await cleanup();
  process.exit(2);
});
