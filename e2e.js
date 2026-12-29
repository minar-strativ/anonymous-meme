// Browser smoke test: two people sign up, post, react, comment, reply, and the bell tells the second one about a mention.
// Needs a running server (npm start) and the browser from `npx playwright install chromium`.
// Run with: npm run test:e2e   (set BASE_URL for a different server)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const suffix = Date.now().toString(36);
// A 1x1 PNG, small enough to upload in a test.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function signUp(page, nickname, userId) {
  await page.goto(BASE);
  await page.click('#register-btn');
  await page.fill('#auth-form input[name=nickname]', nickname);
  await page.fill('#auth-form input[name=userId]', userId);
  await page.fill('#auth-form input[name=password]', 'smoketest-pass');
  await page.click('#auth-form button.primary');
  await page.waitForFunction((n) => document.querySelector('#who-name').textContent.includes(n), nickname);
}

(async () => {
  const browser = await chromium.launch();
  const failures = [];
  const step = async (name, fn) => {
    try { await fn(); console.log(`ok   ${name}`); } catch (err) { failures.push(name); console.log(`FAIL ${name}\n     ${err.message}`); }
  };
  try {
    const alice = await (await browser.newContext()).newPage();
    const bob = await (await browser.newContext()).newPage();
    const aliceId = `alice_${suffix}`;
    const bobId = `bob_${suffix}`;
    const caption = `smoke ${suffix}`;
    const img = path.join(os.tmpdir(), `smoke-${suffix}.png`);
    fs.writeFileSync(img, PNG);

    await step('sign up and see your nickname#tag', async () => {
      await signUp(alice, 'Alice', aliceId);
      const text = await alice.textContent('#who-name');
      assert.match(text, /Hi, Alice#[0-9a-f]{4}/);
    });

    await step('post a meme with a caption', async () => {
      await alice.setInputFiles('#upload input[type=file]', img);
      await alice.fill('#upload input[name=caption]', caption);
      await alice.click('#upload .create-foot button');
      await alice.waitForSelector(`article.meme:has-text("${caption}")`);
    });

    await step('react with an emoji; the button shows as pressed', async () => {
      const post = alice.locator('article.meme', { hasText: caption });
      await post.getByRole('button', { name: 'React with 😂' }).click();
      await alice.waitForFunction((c) => {
        const art = [...document.querySelectorAll('article.meme')].find((a) => a.textContent.includes(c));
        return art.querySelector('button[aria-label="React with 😂"]').getAttribute('aria-pressed') === 'true';
      }, caption);
    });

    await step('comment and reply', async () => {
      await signUp(bob, 'Bob', bobId);
      const post = bob.locator('article.meme', { hasText: caption });
      await post.locator('button.comment-toggle', { hasText: '💬' }).click();
      const box = post.locator('.comments');
      await box.locator('.comment-form input[type=text]').last().fill('nice one');
      await box.locator('.comment-form button', { hasText: 'Send' }).last().click();
      await box.locator('.comment', { hasText: 'nice one' }).waitFor();
      await box.locator('.comment', { hasText: 'nice one' }).getByRole('button', { name: /Reply/ }).click();
      const reply = box.locator('.comment', { hasText: 'nice one' }).locator('.comment-form input[type=text]').first();
      await reply.fill('thanks Alice');
      await box.locator('.comment', { hasText: 'nice one' }).locator('.comment-form button', { hasText: 'Send' }).first().click();
      await box.locator('.comment.reply', { hasText: 'thanks Alice' }).waitFor();
    });

    await step('a mention reaches the other person\'s bell', async () => {
      // Alice mentions Bob by his nickname#tag, which Bob's page shows at the top.
      const bobWho = (await bob.textContent('#who-name')).replace('Hi, ', '');
      await alice.evaluate(async ({ body }) => {
        const memeId = (await (await fetch('/api/memes?sort=new')).json()).memes[0].id;
        const fd = new FormData();
        fd.append('body', body);
        await fetch(`/api/memes/${memeId}/comments`, { method: 'POST', body: fd });
      }, { body: `hey @${bobWho} look` });
      await bob.waitForFunction(() => !document.querySelector('#bell-count').hidden, null, { timeout: 15000 });
      await bob.click('#bell-btn');
      await bob.waitForFunction(() => document.querySelector('#bell-panel').textContent.includes('mentioned you'));
    });

    await browser.close();
  } catch (err) {
    failures.push('setup');
    console.log(`FAIL setup\n     ${err.message}`);
    await browser.close();
  }
  console.log(failures.length ? `\n${failures.length} failed` : '\nall browser checks passed');
  process.exit(failures.length ? 1 : 0);
})();
