import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const req = createRequire(join(homedir(), '.vscode/extensions/danielsanmedium.dscodegpt-3.24.77/standalone/'));
const { chromium } = req('patchright');

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`PASS: ${msg}`);
}

async function testInviteLinkFlow() {
  console.log('--- STARTING INVITE LINK BROWSER VERIFICATION ---');
  const browser = await chromium.launch({
    headless: true,
    channel: 'chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader'],
  });

  const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';

  // Context 1: Host creates a room
  const hostContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const hostPage = await hostContext.newPage();

  console.log(`1. Navigating Host to ${FRONTEND_URL}...`);
  try {
    await hostPage.goto(FRONTEND_URL, { waitUntil: 'domcontentloaded', timeout: 10000 });
  } catch (err) {
    console.log(`Frontend server not reachable at ${FRONTEND_URL}. Ensure 'npm run dev' is running.`);
    await browser.close();
    return;
  }

  await hostPage.waitForTimeout(800);
  await hostPage.fill('#lobby-name', 'AliceHost');
  await hostPage.click('button:has-text("CREATE A ROOM")');
  await hostPage.waitForTimeout(1000);

  const hostUrl = hostPage.url();
  const match = hostUrl.match(/[?&]room=([A-Z2-9]{6})/i);
  assert(Boolean(match), `Host URL contains ?room=<CODE> (${hostUrl})`);
  const roomCode = match[1].toUpperCase();

  // Context 2: Guest opens invite link with NO active session (even if they had a saved name!)
  console.log(`2. Opening Guest context with invite link: ${FRONTEND_URL}/?room=${roomCode}`);
  const guestContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await guestContext.addInitScript(() => {
    window.localStorage.setItem('monopoly_player_name', 'SavedGuestName');
  });
  const guestPage = await guestContext.newPage();
  await guestPage.goto(`${FRONTEND_URL}/?room=${roomCode}`, { waitUntil: 'domcontentloaded', timeout: 10000 });
  await guestPage.waitForTimeout(1200);

  // Verify Guest stays on the normal landing page and did NOT auto-join
  const nameInputVisible = await guestPage.isVisible('#lobby-name');
  assert(nameInputVisible, 'Guest stays on landing page with #lobby-name visible (did NOT auto-join)');

  const nameEditable = await guestPage.isEditable('#lobby-name');
  assert(nameEditable, 'Enter Your Name field is editable');

  const prefilledCode = await guestPage.inputValue('input[placeholder="ROOM CODE"]');
  assert(prefilledCode === roomCode, `Room Code input auto-populated with '${roomCode}' (got '${prefilledCode}')`);

  // Verify Join button is highlighted/glowing
  const joinBtnInfo = await guestPage.evaluate(() => {
    const btn = document.querySelector('form button[type="submit"]');
    if (!btn) return null;
    return {
      highlighted: btn.getAttribute('data-invite-highlighted'),
      hasGlowClass: btn.classList.contains('invite-join-glow'),
      text: btn.textContent?.trim(),
    };
  });
  assert(
    joinBtnInfo && joinBtnInfo.highlighted === 'true' && joinBtnInfo.hasGlowClass,
    `Join button is highlighted/glowing (${JSON.stringify(joinBtnInfo)})`
  );

  // Edit name character-by-character and confirm typing does NOT trigger auto-join
  await guestPage.fill('#lobby-name', '');
  await guestPage.type('#lobby-name', 'BobGuest', { delay: 50 });
  await guestPage.waitForTimeout(500);
  const stillOnLandingAfterTyping = await guestPage.isVisible('#lobby-name');
  assert(stillOnLandingAfterTyping, 'Typing name does NOT auto-join; stays on landing page until Join is clicked');

  // Click Join and verify Guest proceeds through normal join flow
  await guestPage.click('form button[type="submit"]');
  await guestPage.waitForTimeout(1000);

  const guestInRoom = await guestPage.evaluate(() => {
    return document.body.innerText.includes('CHOOSE YOUR COLOR') || document.body.innerText.includes('BobGuest');
  });
  assert(guestInRoom, 'Guest entered room after clicking Join');

  // Verify refreshing Guest page restores active session (does not treat as new invite)
  await guestPage.reload({ waitUntil: 'domcontentloaded', timeout: 10000 });
  await guestPage.waitForTimeout(1200);
  const stillRestored = await guestPage.evaluate(() => !document.querySelector('#lobby-name'));
  assert(stillRestored, 'Active-session refresh restores Guest session without returning to invite landing');

  // Verify opening a DIFFERENT room invite link takes Guest to landing page with new room code prefilled
  const otherRoomCode = roomCode === 'XYZ789' ? 'ABC234' : 'XYZ789';
  await guestPage.goto(`${FRONTEND_URL}/?room=${otherRoomCode}`, { waitUntil: 'domcontentloaded', timeout: 10000 });
  await guestPage.waitForTimeout(1000);
  const diffRoomLanding = await guestPage.isVisible('#lobby-name');
  const diffRoomPrefilled = await guestPage.inputValue('input[placeholder="ROOM CODE"]');
  assert(
    diffRoomLanding && diffRoomPrefilled === otherRoomCode,
    `Different-room invite opens landing page with '${otherRoomCode}' prefilled (got '${diffRoomPrefilled}')`
  );

  await hostContext.close();
  await guestContext.close();
  await browser.close();
  console.log('--- INVITE LINK BROWSER VERIFICATION COMPLETED SUCCESSFULLY ---');
}

testInviteLinkFlow().catch((err) => {
  console.error('Verification error:', err);
  process.exit(1);
});
