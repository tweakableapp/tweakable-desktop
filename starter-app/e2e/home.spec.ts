import { expect, test } from '@playwright/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Example END-TO-END test - a real browser driving the running app (front-end +
// its own Node backend + SQLite database), i.e. the whole stack. Copy this
// shape for your own screens and flows. Run with `npm run test:e2e` (after a
// one-time `npx playwright install chromium`).
//
// The tests share ONE server + database (a fresh one per run), and the first
// one checks the first-launch welcome dialog - so they run in order, one after
// the other.
test.describe.configure({ mode: 'serial' });

test('greets the first launch with the welcome dialog, only once', async ({ page }) => {
  await page.goto('/');
  const dialog = page.getByRole('dialog', { name: 'Welcome to your new app' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Explore first' }).click();
  await expect(dialog).toHaveCount(0);

  // Dismissing it is remembered in the database: it does not come back.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'My notes' })).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

test('shows the starter layout with the sample notes', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'My notes' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Notes overview' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByRole('tab', { name: 'App help', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Tweakable help', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Board' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Welcome!' }).first()).toBeVisible();
});

test('adds, edits and deletes a note (browser -> backend -> SQLite -> back)', async ({ page }) => {
  await page.goto('/');
  const title = `e2e note ${Date.now()}`;

  const editor = page.getByRole('dialog', { name: 'Edit note' });
  const inList = page
    .getByRole('list', { name: 'Notes list' })
    .getByRole('button', { name: title });

  // Add it through the UI, exactly as a user would: it opens in the editor, a
  // dialog over the page.
  await page.getByPlaceholder('New note title…').fill(title);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel('Title')).toHaveValue(title);

  // Edit its text (the cursor is already in it): it saves on its own, and
  // survives a reload (it is in the database).
  await expect(editor.getByLabel('Text')).toBeFocused();
  await page.keyboard.type('Written by the e2e test');
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.reload();
  await expect(editor).toHaveCount(0);
  await inList.dblclick();
  await expect(editor.getByLabel('Text')).toHaveValue('Written by the e2e test');

  // Close and Escape both close the editor; the pencil on the note reopens it.
  await editor.getByText('Close', { exact: true }).click();
  await expect(editor).toHaveCount(0);
  await inList.hover();
  await page
    .getByRole('list', { name: 'Notes list' })
    .getByRole('listitem')
    .filter({ hasText: title })
    .getByRole('button', { name: 'Edit the note' })
    .click();
  await expect(editor).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  await inList.dblclick();

  // Delete it and confirm it left the list.
  await editor.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(inList).toHaveCount(0);
});

test('a clicked "Try asking the Assistant" idea stays listed', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('tab', { name: 'Try asking the Assistant' }).click();
  const idea = page.getByRole('button', { name: 'Use a dark green theme with rounded corners.' });
  await idea.click(); // opens the Assistant with the request (a no-op in a plain browser)
  await expect(idea).toBeVisible();

  // Still there after a reload, with the tab itself.
  await page.reload();
  await page.getByRole('tab', { name: 'Try asking the Assistant' }).click();
  await expect(idea).toBeVisible();
});

test('a card on the board is resized with its corner grip, and keeps its size', async ({
  page,
}) => {
  await page.goto('/');
  const card = page.locator('.card', { hasText: 'Drag me around' });
  const before = await card.boundingBox();
  const grip = await card.locator('.grip').boundingBox();
  if (!before || !grip) throw new Error('card not on screen');

  // Drag the grip 80px right and 40px down (the board is at 100% zoom).
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 88, grip.y + 48, { steps: 5 });
  await page.mouse.up();

  // Saved in the database: the new size survives a reload.
  await expect
    .poll(async () => {
      const notes = await (await page.request.get('/api/notes?lang=en')).json();
      return notes.find((n: { title: string }) => n.title === 'Drag me around')?.board_w;
    })
    .toBe(Math.round(before.width) + 80);
  await page.reload();
  const after = await page.locator('.card', { hasText: 'Drag me around' }).boundingBox();
  expect(Math.round(after?.width ?? 0)).toBe(Math.round(before.width) + 80);
});

test('notes have a right-click menu, in the list and on the board', async ({ page }) => {
  await page.goto('/');
  const copy = page.getByRole('button', { name: 'Drag me around (copy)' });

  // On the board: right-click a card > Duplicate.
  await page.locator('[role="button"][aria-label="Drag me around"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(copy.first()).toBeVisible();

  // In the left list: right-click the copy > Delete note.
  await copy.first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete note' }).click();
  await expect(copy).toHaveCount(0);
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('a note is dragged to a new place in the list, and keeps it', async ({ page }) => {
  await page.goto('/');
  const list = page.getByRole('list', { name: 'Notes list' });
  const titles = () => list.getByRole('listitem').allInnerTexts();
  const zoom = await list.getByRole('button', { name: 'Zoom in and out' }).boundingBox();
  const welcome = await list.getByRole('button', { name: 'Welcome!' }).boundingBox();
  if (!zoom || !welcome) throw new Error('notes not in the list');

  // Drag "Zoom in and out" above "Welcome!" (the top of the list).
  await page.mouse.move(zoom.x + 20, zoom.y + zoom.height / 2);
  await page.mouse.down();
  await page.mouse.move(welcome.x + 20, welcome.y + 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await titles())[0]).toContain('Zoom in and out');
  // A drag is not a click: the note was not highlighted.
  await expect(list.getByRole('button', { name: 'Zoom in and out' })).not.toHaveAttribute(
    'aria-current',
    'true',
  );

  // Saved in the database: the order survives a reload.
  await page.reload();
  expect((await titles())[0]).toContain('Zoom in and out');
  expect((await titles())[1]).toContain('Welcome!');
});

test('a click highlights a note in the list and on the board; a double-click or the pencil opens it', async ({
  page,
}) => {
  await page.goto('/');
  const editor = page.getByRole('dialog', { name: 'Edit note' });
  const inList = page
    .getByRole('list', { name: 'Notes list' })
    .getByRole('button', { name: 'Drag me around' });
  const card = page.locator('[role="button"][aria-label="Drag me around"]');

  // One click in the list: highlighted in both places, not opened.
  await inList.click();
  await expect(inList).toHaveAttribute('aria-current', 'true');
  await expect(card).toHaveAttribute('aria-pressed', 'true');
  await expect(editor).toHaveCount(0);

  // One click on another card moves the highlight, still without opening.
  const welcome = page.locator('[role="button"][aria-label="Welcome!"]');
  await welcome.click();
  await expect(welcome).toHaveAttribute('aria-pressed', 'true');
  await expect(card).toHaveAttribute('aria-pressed', 'false');
  await expect(editor).toHaveCount(0);

  // The pencil that shows on the card under the pointer opens the editor.
  await card.hover();
  await card.getByRole('button', { name: 'Edit the note' }).click();
  await expect(editor.getByLabel('Title')).toHaveValue('Drag me around');
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);

  // So does a double-click on a card.
  await welcome.dblclick();
  await expect(editor.getByLabel('Title')).toHaveValue('Welcome!');
  await editor.getByRole('button', { name: 'Close the note' }).first().click();
  await expect(editor).toHaveCount(0);
});

test('the magnifier above the list opens the search, Escape closes it', async ({ page }) => {
  await page.goto('/');
  const items = page.getByRole('list', { name: 'Notes list' }).getByRole('listitem');
  const search = page.getByRole('searchbox', { name: 'Search notes' });
  const all = await items.count();
  await expect(search).toHaveCount(0);

  // The search looks in the titles and the texts.
  await page.getByRole('button', { name: 'Search notes' }).click();
  await expect(search).toBeFocused();
  await search.fill('drag me around');
  await expect(items).toHaveCount(1);
  await expect(items).toContainText('Drag me around');

  // Escape closes the box and brings the full list back.
  await search.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(items).toHaveCount(all);
});

test('the notes API answers over HTTP', async ({ request }) => {
  const res = await request.get('/api/notes?lang=en');
  expect(res.ok()).toBeTruthy();
  expect(Array.isArray(await res.json())).toBe(true);
});

// Files opened WITH this app (the file manager's "Open with"): the page gets
// their paths from window.tweakable.onOpenFiles (the app's preload,
// electron/preload.cjs) and the backend turns each `.txt` / `.md` file into a
// note. A plain browser has no preload, so this test stands in for it with a
// tiny window.tweakable that hands the page two files - the rest of the flow is
// the real one.
test('turns a .txt file opened with the app into a note, and names a file it cannot open', async ({
  page,
}) => {
  const dir = mkdtempSync(join(tmpdir(), 'tweakable-app-e2e-open-'));
  try {
    const title = `Opened note ${Date.now()}`;
    const txt = join(dir, `${title}.txt`);
    const png = join(dir, 'picture.png');
    writeFileSync(txt, 'Text from a file on disk');
    writeFileSync(png, 'not text');

    await page.addInitScript(
      (paths: string[]) => {
        (window as any).tweakable = {
          onOpenFiles: (cb: (p: string[]) => void) => {
            setTimeout(() => cb(paths), 0);
            return () => {};
          },
        };
      },
      [txt, png],
    );
    await page.goto('/');

    // The new note opens in the editor, with the file's text.
    const editor = page.getByRole('dialog', { name: 'Edit note' });
    await expect(editor.getByLabel('Title')).toHaveValue(title);
    await expect(editor.getByLabel('Text')).toHaveValue('Text from a file on disk');
    // The other file is named, with why it did not become a note.
    await expect(page.getByRole('alert')).toContainText(
      'Only .txt and .md files become notes: picture.png.',
    );

    // Another site's page cannot make the app read a file: a non-JSON body is
    // refused.
    const forged = await page.request.post('/api/notes/import?lang=en', {
      headers: { 'content-type': 'text/plain' },
      data: JSON.stringify({ paths: [txt] }),
    });
    // (SvelteKit's own origin check answers 403 first; the route itself would
    // answer 415.)
    expect([403, 415]).toContain(forged.status());

    // Leave the shared database as it was.
    await editor.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(editor).toHaveCount(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Settings > Open with: the file types the app declares (its manifest, through
// the main process's window.tweakable.info) and a request pre-filled in the
// Assistant. Again a stub stands in for the preload.
test('Settings > Open with lists the declared file types and pre-fills a request', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any;
    w.__summoned = [];
    w.tweakable = {
      platform: 'linux',
      info: async () => ({ name: 'Tweakable starter app', fileExtensions: ['txt', 'md'] }),
      assistant: { summon: async (text?: string) => w.__summoned.push(text ?? '') },
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await dialog.getByRole('button', { name: 'Open with', exact: true }).click();
  await expect(dialog.getByRole('listitem')).toHaveText(['.txt', '.md']);
  // The OS's own wording (here Linux), for any file and for making the app the
  // default.
  await expect(dialog).toContainText('Open With > Other Application > this app.');
  await expect(dialog).toContainText('Remember application association');

  await dialog.getByRole('button', { name: 'Ask the Assistant for a new file type' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__summoned)).toEqual([
    'Make this app open these files from my file manager: ',
  ]);
});
