// Optional end-to-end smoke test. Uses a disposable database and no cloud services.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright');

test('journal load, drafts, albums, recording, undo, shared link and revocation', { timeout: 120000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'musafir-browser-'));
  const server = spawn(process.execPath, ['server.mjs'], {
    env: {
      PATH: process.env.PATH, NODE_ENV: 'test', PORT: '0', ENABLE_LOCAL_DB: 'true',
      LOCAL_DB_PATH: join(dir, 'journal.db'), LOCAL_UPLOADS_DIR: join(dir, 'uploads'),
      SUPABASE_URL: '', SUPABASE_ANON_KEY: '', VITE_SUPABASE_URL: '', VITE_SUPABASE_ANON_KEY: '',
      RESEND_API_KEY: '', UPSTASH_REDIS_REST_URL: '', ALLOW_SIGNUPS: 'true',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (server.exitCode == null) {
      server.kill();
      await once(server, 'exit');
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const [message] = await once(server.stdout, 'data');
  const base = String(message).match(/http:\/\/localhost:\d+/)[0].replace('localhost', '127.0.0.1');
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  t.after(() => browser.close());
  const errors = [];
  async function pageAt(path = '/') {
    const page = await browser.newPage();
    page.setDefaultTimeout(12000);
    await page.route('**/*', (route) => route.request().url().startsWith(base) ? route.continue() : route.abort());
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('dialog', (dialog) => dialog.accept());
    await page.addInitScript(() => {
      window.webkitSpeechRecognition = undefined;
      window.SpeechRecognition = undefined;
      const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      window.micCalls = 0;
      navigator.mediaDevices.getUserMedia = (args) => {
        window.micCalls++;
        return getMedia(args);
      };
    });
    await page.goto(base + path);
    await page.waitForSelector('header .mk-sync-pill');
    return page;
  }
  async function signup(page, email) {
    await page.click('[data-tab="signup"]');
    await page.fill('.mk-auth-form [name=email]', email);
    await page.fill('.mk-auth-form [name=password]', 'TestJournal2026!');
    await page.click('.mk-auth-submit');
    await page.waitForSelector('.mk-sync-pill.synced');
  }

  const owner = await pageAt();
  await owner.route('https://nominatim.openstreetmap.org/**', (route) =>
    route.fulfill({ json: [{ display_name: 'Leh, India', lat: '34.15', lon: '77.57' }] }));
  await owner.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await owner.context().setOffline(true);
  await owner.reload();
  await owner.waitForSelector('header .mk-sync-pill.offline');
  await owner.context().setOffline(false);
  await owner.reload();
  await owner.waitForSelector('header .mk-sync-pill.local');
  await owner.click('[data-a="Map"]');
  await owner.waitForSelector('.mk-photo-pin');
  const pins = await owner.locator('.mk-photo-pin').evaluateAll((nodes) =>
    nodes.map((node) => ({ title: node.title, image: node.style.backgroundImage })));
  const memories = await owner.evaluate(() => window.__MUSAFIR_MEMORIES__().items);
  for (const pin of pins) {
    assert.ok(pin.image.includes(memories.find((m) => m.title === pin.title).media));
  }
  await owner.click('[data-a="Gallery"]');
  await owner.keyboard.press('n');
  assert.equal(await owner.isVisible('.mk-recorder-live'), false);
  assert.equal(await owner.isVisible('.mk-geocode-list'), false);
  await owner.fill('#field-title', 'Home');
  await owner.click('#save');
  await owner.waitForSelector('dialog .mk-toast');
  await owner.keyboard.press('Escape');
  await owner.keyboard.press('n');
  await owner.click('#mkRestoreDraft');
  assert.equal(await owner.inputValue('#field-title'), 'Home');
  await owner.fill('#field-place', 'Leh');
  await owner.click('.mk-geocode-item');
  assert.equal(await owner.inputValue('#field-lat'), '34.15000');
  assert.equal(await owner.inputValue('#field-lng'), '77.57000');
  await owner.fill('[name=note]', 'My story');
  await owner.setInputFiles('#mkAlbumInput', 'site/lake.jpg');
  await owner.waitForSelector('.mk-album-thumb');
  await owner.click('#record');
  await owner.waitForSelector('.mk-recorder-live:not([hidden])');
  await owner.waitForTimeout(450);
  await owner.click('#record');
  await owner.waitForSelector('form audio:not([hidden])');
  assert.equal(await owner.evaluate(() => window.micCalls), 1);
  await owner.click('#save');
  await owner.waitForSelector('dialog', { state: 'hidden' });
  await owner.waitForTimeout(500);
  assert.equal(await owner.evaluate(() => localStorage.getItem('mkMemoryDraft:device')), null);
  await owner.locator('[data-a^="open:"]').first().click();
  await owner.waitForSelector('.mk-reader-gallery img');
  await owner.click('[data-a^="delete:"]');
  await owner.getByText('Undo', { exact: true }).click();
  await owner.waitForSelector('[data-a^="open:"]');

  await owner.locator('[data-a="settings"]').first().click();
  await signup(owner, 'owner@example.test');
  await owner.keyboard.press('n');
  await owner.fill('#field-title', 'Hills');
  await owner.setInputFiles('#field-file', 'site/hills.jpg');
  await owner.click('#save');
  await owner.waitForSelector('dialog', { state: 'hidden' });
  await owner.locator('[data-a^="open:"]').first().click();
  await owner.click('[data-a^="delete:"]');
  await owner.getByText('Undo', { exact: true }).click();
  await owner.waitForSelector('[data-a^="open:"]');
  await owner.click('[data-a="friends"]');
  await owner.fill('#mkIacForm [name=email]', 'friend@example.test');
  await owner.click('#mkIacForm button[type=submit]');
  const card = owner.locator('[data-invite-id]');
  const id = await card.getAttribute('data-invite-id');
  const friend = await pageAt('/?shared=' + id);
  await signup(friend, 'friend@example.test');
  await friend.waitForSelector('.mk-preview-item');
  assert.equal(await friend.locator('.mk-preview-item strong').innerText(), 'Hills');
  await friend.waitForFunction(() => document.querySelector('.mk-preview-item img')?.naturalWidth > 0);
  const src = await friend.getAttribute('.mk-preview-item img', 'src');
  assert.ok(src.startsWith('/api/media/local/'));
  await owner.reload();
  await owner.click('[data-a="friends"]');
  await owner.route('**/api/invites/' + id, (route) =>
    route.fulfill({ status: 503, json: { error: { message: 'Service unavailable' } } }));
  await owner.click('[data-iac-revoke]');
  await owner.getByText(/Could not revoke access/).waitFor();
  assert.equal(await card.count(), 1);
  await owner.unroute('**/api/invites/' + id);
  await owner.click('[data-iac-revoke]');
  await owner.waitForSelector('.mk-iac-empty');
  assert.equal((await friend.request.get(base + src)).status(), 403);
  await friend.reload();
  await friend.getByText('Access unavailable', { exact: true }).waitFor();
  await friend.route('**/api/auth/update-password', (route) => route.fulfill({ json: { ok: true } }));
  await friend.goto(base + '/?reset=1&code=simulated-code');
  assert.equal(friend.url(), base + '/');
  await friend.fill('#mkRecovery [name=password]', 'NewPassword77');
  await friend.fill('#mkRecovery [name=confirmPassword]', 'Mismatch88');
  await friend.click('#mkRecovery button');
  await friend.getByText('Passwords do not match.').waitFor();
  await friend.fill('#mkRecovery [name=confirmPassword]', 'NewPassword77');
  const update = friend.waitForRequest('**/api/auth/update-password');
  await friend.click('#mkRecovery button');
  assert.equal((await update).postDataJSON().recoveryCode, 'simulated-code');
  await friend.getByText(/Password updated/).waitFor();
  assert.deepEqual(errors, []);
});
