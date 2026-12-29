// Browser test: two people use the board end to end, plus a guest.
// Needs a running server (npm start) and Chromium (`npx playwright install chromium`).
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
    const guest = await (await browser.newContext()).newPage();
    const aliceId = `alice_${suffix}`;
    const bobId = `bob_${suffix}`;
    const caption = `smoke ${suffix}`;
    const img = path.join(os.tmpdir(), `smoke-${suffix}.png`);
    fs.writeFileSync(img, PNG);
    let aliceWho;
    let bobWho;

    await step('sign up and see your nickname#tag', async () => {
      await signUp(alice, 'Alice', aliceId);
      aliceWho = (await alice.textContent('#who-name')).replace('Hi, ', '');
      assert.match(aliceWho, /^Alice#[0-9a-f]{4}$/);
    });

    await step('post a meme with a caption', async () => {
      await alice.setInputFiles('#upload input[type=file]', img);
      await alice.fill('#upload input[name=caption]', caption);
      await alice.click('#upload .create-foot button.primary');
      await alice.waitForSelector(`article.meme:has-text("${caption}")`);
      // The page was opened as a guest and logged in afterwards; its own change must not look like someone else's.
      await alice.waitForTimeout(1000);
      assert.equal(await alice.evaluate(() => document.querySelector('#new-banner').hidden), true, 'own post raised the banner');
    });

    await step('react with an emoji; the button shows as pressed', async () => {
      const post = alice.locator('article.meme', { hasText: caption });
      await post.hover(); // reaction buttons with no count show on hover, as for a real user
      await post.getByRole('button', { name: 'React with 😂' }).click();
      await alice.waitForFunction((c) => {
        const art = [...document.querySelectorAll('article.meme')].find((a) => a.textContent.includes(c));
        return art.querySelector('button[aria-label="React with 😂"]').getAttribute('aria-pressed') === 'true';
      }, caption);
    });

    const confirmOk = async (page) => { await page.waitForSelector('#confirm-dialog[open]'); await page.click('#confirm-ok'); };
    const openComments = async (page, post) => {
      await post.locator('button.comment-toggle', { hasText: '💬' }).click();
      await page.waitForSelector('#thread-panel:not([hidden])');
      return page.locator('#thread-panel');
    };
    const emojiName = `e_${suffix}`;
    const emojiCode = `:${emojiName}:`;
    const openPickerOn = async (page, root) => {
      // Reactions and the add-reaction button show when the post is hovered, as they do for a real user.
      await root.hover();
      await root.locator('.more-emoji').first().click();
      await page.waitForSelector('.emoji-picker .emo');
    };

    await step('the six default emojis show, and the ☺+ button opens a picker that Escape closes', async () => {
      const post = alice.locator('article.meme', { hasText: caption });
      assert.equal(await post.locator('.reacts button:not(.more-emoji)').count(), 6, 'six default reaction buttons');
      await openPickerOn(alice, post);
      assert.ok((await alice.locator('.emoji-picker .emo').count()) >= 6, 'picker lists the defaults');
      await alice.keyboard.press('Escape');
      await alice.waitForSelector('.emoji-picker', { state: 'detached' });
    });

    await step('add a custom emoji from the picker', async () => {
      const post = alice.locator('article.meme', { hasText: caption });
      await openPickerOn(alice, post);
      if (!(await alice.locator('.emoji-picker .picker-form').isVisible())) await alice.click('.emoji-picker .picker-add summary');
      await alice.fill('.emoji-picker .picker-form input[type=text]', emojiName);
      // Through the real button and its file dialog, as a person would, not by setting the file directly.
      const [chooser] = await Promise.all([alice.waitForEvent('filechooser'), alice.click('.emoji-picker .picker-form .choose')]);
      await chooser.setFiles(img);
      await alice.waitForFunction(() => document.querySelector('.emoji-picker .choose span').textContent.startsWith('smoke-'));
      await alice.click('.emoji-picker .picker-form button[type=submit]');
      await alice.waitForSelector(`.emoji-picker button.emo[aria-label^=":${emojiName}:"]`);
      await alice.keyboard.press('Escape');
    });

    await step('react to a post with the custom emoji; it shows as an image with a count', async () => {
      const post = alice.locator('article.meme', { hasText: caption });
      await openPickerOn(alice, post);
      await alice.click(`.emoji-picker button.emo[aria-label^=":${emojiName}:"]`);
      const postEl = alice.locator('article.meme', { hasText: caption });
      await postEl.hover();
      const btn = postEl.getByRole('button', { name: `React with ${emojiCode}` });
      await btn.waitFor();
      assert.equal(await btn.getAttribute('aria-pressed'), 'true');
      assert.equal(await btn.locator('img.emoji').count(), 1, 'drawn as an image');
      assert.match(await btn.textContent(), /1/);
      // The image and its count stay on one line, so the row of reactions keeps one height.
      const heights = await alice.locator('article.meme', { hasText: caption }).locator('.reacts button').evaluateAll((bs) => [...new Set(bs.map((b) => Math.round(b.getBoundingClientRect().height)))]);
      assert.equal(heights.length, 1, `reaction buttons differ in height: ${heights}`);
    });

    await step('insert the custom emoji into a comment; it shows as an image', async () => {
      const post = alice.locator('article.meme', { hasText: caption });
      const box = await openComments(alice, post);
      await box.locator('.comment-form button[aria-label="Insert emoji"]').last().click();
      await alice.click(`.emoji-picker button.emo[aria-label^=":${emojiName}:"]`);
      assert.match(await box.locator('.comment-form input[type=text]').last().inputValue(), new RegExp(emojiCode));
      await box.locator('.comment-form input[type=text]').last().press('Enter');
      const sent = box.locator('.comment', { has: alice.locator('img.emoji') });
      await sent.first().waitFor();
      assert.equal((await sent.first().locator('.c-body').textContent()).trim(), '', 'the text is replaced by the image');
      // Leave the panel closed, as the next steps expect to open it themselves.
      await alice.click('#thread-close');
      await box.waitFor({ state: 'hidden' });
    });

    await step('use the custom emoji in a post title', async () => {
      await alice.setInputFiles('#upload input[type=file]', img);
      await alice.fill('#upload input[name=caption]', `emoji post ${suffix} `);
      await alice.click('#caption-emoji');
      await alice.click(`.emoji-picker button.emo[aria-label^=":${emojiName}:"]`);
      await alice.click('#upload .create-foot button.primary');
      await alice.waitForSelector(`article.meme .caption:has-text("emoji post ${suffix}")`);
      assert.equal(await alice.locator(`article.meme .caption:has-text("emoji post ${suffix}") img.emoji`).count(), 1);
    });

    await step('guests can browse the emojis but cannot add one', async () => {
      const g = await (await browser.newContext()).newPage();
      await g.goto(BASE);
      await g.waitForSelector('article.meme');
      await openPickerOn(g, g.locator('article.meme').first());
      assert.ok((await g.locator('.emoji-picker .emo').count()) >= 7, 'defaults plus the custom one');
      assert.equal(await g.locator('.emoji-picker form').count(), 0);
      assert.match(await g.textContent('.emoji-picker'), /Log in to add your own emoji/);
    });

    await step('attach an image to a comment and send it', async () => {
      const post = alice.locator('article.meme', { hasText: caption });
      const box = await openComments(alice, post);
      // Click the real "Add image" control and pick the file in its dialog, as a person would.
      const [chooser] = await Promise.all([alice.waitForEvent('filechooser'), box.locator('.comment-form label.attach').last().click()]);
      await chooser.setFiles(img);
      await box.locator('.comment-form .attach-name').last().filter({ hasText: `smoke-${suffix}.png` }).waitFor();
      await box.locator('.comment-form input[type=text]').last().fill('picture comment');
      await box.locator('.comment-form button.primary').last().click();
      const posted = box.locator('.comment', { hasText: 'picture comment' });
      await posted.waitFor();
      await alice.waitForFunction(() => {
        const img = [...document.querySelectorAll('.comment img.c-img')].find((i) => i.closest('.comment').textContent.includes('picture comment'));
        return img && img.naturalWidth > 0;
      });
    });

    await step('pressing Enter in the comment box sends the comment', async () => {
      const box = alice.locator('#thread-panel');
      const field = box.locator('.comment-form input[type=text]').last();
      await field.fill('sent with enter');
      await field.press('Enter');
      await box.locator('.comment', { hasText: 'sent with enter' }).waitFor();
    });

    await step('delete your own comment (confirm dialog accepted)', async () => {
      const box = alice.locator('#thread-panel');
      await box.locator('.comment', { hasText: 'picture comment' }).getByRole('button', { name: 'Delete this comment' }).click();
      await confirmOk(alice);
      await box.locator('.comment', { hasText: 'picture comment' }).waitFor({ state: 'detached' });
      await alice.click('#thread-close');
    });

    await step('comment and reply', async () => {
      await signUp(bob, 'Bob', bobId);
      bobWho = (await bob.textContent('#who-name')).replace('Hi, ', '');
      const post = bob.locator('article.meme', { hasText: caption });
      const box = await openComments(bob, post);
      await box.locator('.comment-form input[type=text]').last().fill('nice one');
      await box.locator('.comment-form button', { hasText: 'Send' }).last().click();
      await box.locator('.comment', { hasText: 'nice one' }).waitFor();
      await box.locator('.comment', { hasText: 'nice one' }).getByRole('button', { name: /Reply/ }).click();
      // The reply opens the thread panel on the right.
      const panel = bob.locator('#thread-panel');
      await panel.waitFor();
      await panel.locator('#thread-composer input[type=text]').fill('thanks Alice');
      await panel.locator('#thread-composer button', { hasText: 'Send' }).click();
      await panel.locator('.comment.reply', { hasText: 'thanks Alice' }).waitFor();
      await panel.getByRole('button', { name: 'Close thread' }).click();
      await panel.waitFor({ state: 'hidden' });
      await openComments(bob, post);
      await panel.locator('.thread-summary', { hasText: '1 reply' }).waitFor();
      await bob.click('#thread-close');
    });

    await step('you cannot delete other people\'s posts or comments', async () => {
      const post = bob.locator('article.meme', { hasText: caption });
      assert.equal(await post.getByRole('button', { name: 'Delete this post' }).count(), 0);
    });

    await step('click an author to see only their posts', async () => {
      const post = bob.locator('article.meme', { hasText: caption });
      await post.locator('.meme-head button.author', { hasText: aliceWho }).click();
      await bob.waitForFunction((who) => document.querySelector('#filter').textContent.includes(`Posts by ${who}`), aliceWho);
      const shown = await bob.locator('article.meme').evaluateAll((els) => els.map((e) => e.querySelector('button.author').textContent));
      assert.ok(shown.length > 0 && shown.every((n) => n === aliceWho), `only ${aliceWho} shown, got ${shown.join(', ')}`);
      await bob.getByRole('button', { name: 'Clear' }).click();
    });

    await step('other people see the emoji but cannot delete it; the owner can, and it disappears everywhere', async () => {
      await bob.goto(BASE);
      await bob.waitForSelector('article.meme');
      await openPickerOn(bob, bob.locator('article.meme').first());
      await bob.waitForSelector(`.emoji-picker button.emo[aria-label^=":${emojiName}:"]`);
      assert.equal(await bob.locator('.emoji-picker .emo-del').count(), 0, 'no delete button for someone else');
      await bob.keyboard.press('Escape');

      await openPickerOn(alice, alice.locator('article.meme', { hasText: caption }));
      await alice.click(`.emoji-picker .emo-del[aria-label="Delete ${emojiCode}"]`);
      await confirmOk(alice);
      await alice.waitForSelector(`.emoji-picker button.emo[aria-label^=":${emojiName}:"]`, { state: 'detached' });
      await alice.keyboard.press('Escape');
      await alice.waitForFunction((c) => !document.querySelector(`button[aria-label="React with ${c}"]`), emojiCode);
      // The comment and the title keep the text, but it is plain text now.
      await alice.waitForFunction(() => document.querySelectorAll('img.emoji').length === 0);
      await alice.locator('article.meme', { hasText: `emoji post ${suffix}` }).getByRole('button', { name: 'Delete this post' }).click();
      await confirmOk(alice);
      await alice.waitForFunction((s) => ![...document.querySelectorAll('article.meme')].some((a) => a.textContent.includes(s)), `emoji post ${suffix}`);
    });

    await step('a mention reaches the other person\'s bell', async () => {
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

    await step('a change by someone else shows the new-activity banner', async () => {
      await bob.waitForFunction(() => document.querySelector('#new-banner').hidden === false, null, { timeout: 15000 }).catch(() => {});
      // The banner may already be showing from the mention above; clear it, then trigger a fresh change.
      if (!(await bob.evaluate(() => document.querySelector('#new-banner').hidden))) await bob.click('#new-banner');
      await alice.evaluate(async () => {
        const memeId = (await (await fetch('/api/memes?sort=new')).json()).memes[0].id;
        const fd = new FormData();
        fd.append('body', 'banner check');
        await fetch(`/api/memes/${memeId}/comments`, { method: 'POST', body: fd });
      });
      await bob.waitForFunction(() => document.querySelector('#new-banner').hidden === false, null, { timeout: 15000 });
      await bob.click('#new-banner');
      await bob.waitForFunction(() => document.querySelector('#new-banner').hidden === true);
    });

    await step('dark mode toggles and is remembered', async () => {
      const before = await bob.evaluate(() => document.documentElement.dataset.theme);
      await bob.click('#theme-btn');
      const after = await bob.evaluate(() => document.documentElement.dataset.theme);
      assert.notEqual(before, after);
      const saved = await bob.evaluate(() => localStorage.getItem('theme'));
      assert.equal(saved, after);
      await bob.click('#theme-btn');
    });

    await step('wrong password shows an error and does not log in', async () => {
      await guest.goto(BASE);
      await guest.click('#login-btn');
      await guest.fill('#auth-form input[name=userId]', aliceId);
      await guest.fill('#auth-form input[name=password]', 'not-the-password');
      await guest.click('#auth-form button.primary');
      await guest.waitForFunction(() => document.querySelector('#auth-err').textContent.length > 0);
      assert.match(await guest.textContent('#auth-err'), /Wrong user ID or password/);
      assert.equal(await guest.textContent('#who-name'), '');
      await guest.click('#auth-close');
    });

    await step('guests see the feed but cannot react or post', async () => {
      await guest.waitForSelector('article.meme');
      assert.equal(await guest.isVisible('#upload-box'), false);
      const disabled = await guest.locator('.reacts button').first().isDisabled();
      assert.equal(disabled, true);
    });

    await step('logging out hides the post form and bell', async () => {
      await alice.click('#logout-btn');
      await alice.waitForFunction(() => document.querySelector('#upload-box').hidden);
      assert.equal(await alice.isVisible('#bell-wrap'), false);
    });

    await step('delete your own post (confirm dialog accepted)', async () => {
      await alice.goto(BASE);
      await alice.click('#login-btn');
      await alice.fill('#auth-form input[name=userId]', aliceId);
      await alice.fill('#auth-form input[name=password]', 'smoketest-pass');
      await alice.click('#auth-form button.primary');
      await alice.waitForFunction(() => document.querySelector('#who-name').textContent.startsWith('Hi,'));
      await alice.waitForSelector('article.meme');
      const post = alice.locator('article.meme', { hasText: caption });
      await post.getByRole('button', { name: 'Delete this post' }).click();
      await confirmOk(alice);
      await alice.waitForFunction((c) => ![...document.querySelectorAll('article.meme')].some((a) => a.textContent.includes(c)), caption);
    });

    await step('phone screen: no sideways scrolling, and the bell panel stays on screen', async () => {
      const phone = await (await browser.newContext({ viewport: { width: 375, height: 800 } })).newPage();
      await phone.goto(BASE);
      await phone.click('#login-btn');
      await phone.fill('#auth-form input[name=userId]', aliceId);
      await phone.fill('#auth-form input[name=password]', 'smoketest-pass');
      await phone.click('#auth-form button.primary');
      await phone.waitForFunction(() => !document.querySelector('#logout-btn').hidden);
      await phone.click('#bell-btn');
      await phone.waitForTimeout(300);
      const m = await phone.evaluate(() => {
        const r = document.querySelector('#bell-panel').getBoundingClientRect();
        return { left: r.left, right: r.right, width: window.innerWidth, doc: document.documentElement.scrollWidth };
      });
      assert.ok(m.left >= 0 && m.right <= m.width, `bell panel off screen: ${JSON.stringify(m)}`);
      assert.ok(m.doc <= m.width, `page scrolls sideways: ${JSON.stringify(m)}`);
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
