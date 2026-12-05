import { fileURLToPath } from 'node:url';
import { expect, type Page, test } from '@playwright/test';

const englishFixture = fileURLToPath(new URL('./fixtures/english.epub', import.meta.url));

// The user's phone: 407×904 CSS px. Playwright's mobile emulation makes
// `(pointer: coarse)` match, which is what the touch rules key on.
test.use({ viewport: { width: 407, height: 904 }, isMobile: true, hasTouch: true });

const importBook = async (page: Page): Promise<void> => {
  await page.goto('/');
  await page.locator('input[type="file"]').setInputFiles([englishFixture]);
  await expect(page.locator('.book-card')).toHaveCount(1);
  await page.waitForTimeout(600);
};

const openFirstBook = async (page: Page): Promise<void> => {
  await page.locator('.book-card').first().getByRole('button').first().tap();
  await expect(page.locator('.reader-shell[data-ready="true"]')).toBeVisible();
  await page.waitForTimeout(1200);
};

/** Every visible interactive control in `selector`, with its rendered size. */
const controlSizes = (page: Page, selector: string) =>
  page.evaluate((scope) => {
    const root = document.querySelector(scope);
    if (!root) return [];
    return [...root.querySelectorAll('button, select, [role="button"]')]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden';
      })
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          label: (element.getAttribute('aria-label') || element.textContent || '')
            .trim()
            .slice(0, 24),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      });
  }, selector);

test('the pill wraps to two rows of 44 px targets and the page clears it', async ({ page }) => {
  await importBook(page);
  await openFirstBook(page);

  const pillBox = await page.locator('.reader-pill').boundingBox();
  expect(pillBox).not.toBeNull();
  expect(pillBox?.height ?? 0).toBeGreaterThan(90);

  const controls = await controlSizes(page, '.reader-pill');
  expect(controls.length).toBeGreaterThanOrEqual(8);
  for (const control of controls) {
    expect(control.width, control.label).toBeGreaterThanOrEqual(44);
    expect(control.height, control.label).toBeGreaterThanOrEqual(44);
  }

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  // The reading area reserves the taller pill's lane (7.75rem = 124 px).
  const padding = await page
    .locator('.reader-stage')
    .evaluate((element) => Number.parseFloat(getComputedStyle(element).paddingBlockEnd));
  expect(padding).toBeGreaterThanOrEqual(120);
});

test('an open reader sheet hides the pill and its last control still takes the tap', async ({
  page,
}) => {
  await importBook(page);
  await openFirstBook(page);

  const sheets = [
    { name: 'Settings', panel: '.settings-panel' },
    { name: 'Contents', panel: '.reader-panel' },
    { name: 'Notes', panel: '.notes-panel' },
  ] as const;

  for (const sheet of sheets) {
    await page
      .locator('.reader-shell')
      .getByRole('button', { name: sheet.name, exact: true })
      .tap();
    const panel = page.locator(sheet.panel).first();
    await expect(panel).toBeVisible();
    await expect(page.locator('.reader-pill')).toBeHidden();

    const hit = await panel.evaluate((element) => {
      const controls = [...element.querySelectorAll('button, select')].filter(
        (control) => control.getBoundingClientRect().height > 0,
      );
      const target = controls.at(-1);
      if (!target) return { ok: false, label: 'no controls' };
      const rect = target.getBoundingClientRect();
      const landed = document.elementFromPoint(
        rect.left + rect.width / 2,
        Math.min(rect.top + rect.height / 2, window.innerHeight - 1),
      );
      return {
        ok: Boolean(landed && (landed === target || target.contains(landed))),
        label: (target.textContent ?? '').trim().slice(0, 24),
      };
    });
    expect(hit.ok, `last control: ${hit.label}`).toBe(true);

    await panel.getByRole('button', { name: 'Close', exact: true }).tap();
    await expect(page.locator('.reader-pill')).toBeVisible();
  }
});

test('the selection popover hides the pill and every button is 44 px', async ({ page }) => {
  await importBook(page);
  await openFirstBook(page);

  const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
  expect(frame).toBeDefined();
  await frame?.evaluate(() => {
    const height = window.innerHeight;
    const paragraph = [...document.querySelectorAll('p')].find((element) => {
      const rect = element.getBoundingClientRect();
      return (
        (element.textContent ?? '').trim().length > 60 &&
        rect.top > height * 0.25 &&
        rect.bottom < height * 0.7
      );
    });
    if (!paragraph) throw new Error('no paragraph to select');
    const node = [...paragraph.childNodes].find(
      (child) => child.nodeType === 3 && (child.textContent ?? '').trim().length > 30,
    );
    if (!node) throw new Error('no text node to select');
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, Math.min(30, (node.textContent ?? '').length));
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    window.dispatchEvent(new Event('selectionchange'));
  });

  await expect(page.locator('.selection-popover')).toBeVisible();
  await expect(page.locator('.reader-pill')).toBeHidden();

  const controls = await controlSizes(page, '.selection-popover');
  expect(controls.length).toBeGreaterThanOrEqual(6);
  for (const control of controls) {
    expect(control.width, control.label).toBeGreaterThanOrEqual(44);
    expect(control.height, control.label).toBeGreaterThanOrEqual(44);
  }
});

test('RTL keeps the two-row pill, 44 px targets and no horizontal overflow', async ({ page }) => {
  await importBook(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).first().tap();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'فارسی' }).tap();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
  await openFirstBook(page);

  const pillBox = await page.locator('.reader-pill').boundingBox();
  expect(pillBox?.height ?? 0).toBeGreaterThan(90);
  const controls = await controlSizes(page, '.reader-pill');
  expect(controls.length).toBeGreaterThanOrEqual(8);
  for (const control of controls) {
    expect(control.width, control.label).toBeGreaterThanOrEqual(44);
    expect(control.height, control.label).toBeGreaterThanOrEqual(44);
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test.describe('short viewport', () => {
  test.use({ viewport: { width: 407, height: 560 } });

  test('a tall sheet scrolls so its last control can be reached', async ({ page }) => {
    await importBook(page);
    await openFirstBook(page);
    await page
      .locator('.reader-shell')
      .getByRole('button', { name: 'Settings', exact: true })
      .tap();
    const panel = page.locator('.settings-panel');
    await expect(panel).toBeVisible();

    const before = await panel.evaluate((element) => ({
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    }));
    expect(before.scrollHeight).toBeGreaterThan(before.clientHeight);

    const hit = await panel.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      const controls = [...element.querySelectorAll('button, select')].filter(
        (control) => control.getBoundingClientRect().height > 0,
      );
      const target = controls.at(-1);
      if (!target) return { ok: false, label: 'no controls' };
      const rect = target.getBoundingClientRect();
      const landed = document.elementFromPoint(
        rect.left + rect.width / 2,
        Math.min(rect.top + rect.height / 2, window.innerHeight - 1),
      );
      return {
        ok: Boolean(landed && (landed === target || target.contains(landed))),
        scrolledTo: element.scrollTop,
        label: (target.textContent ?? '').trim().slice(0, 24),
      };
    });
    expect(hit.ok, `last control: ${hit.label}`).toBe(true);
  });
});
