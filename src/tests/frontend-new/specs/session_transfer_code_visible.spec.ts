import {type Page, type Route, expect, test} from '@playwright/test';

// The transfer code used to be copied to the clipboard without ever being
// shown, so a user on plain http (where navigator.clipboard is undefined) or
// with a rejected writeText ended up with nothing to type on the other
// device. These assertions check that the code is rendered in a read-only
// field, that the whole value stays readable at phone widths, and that the
// copy button falls back to selecting it when the clipboard cannot be used.
const validCode = '550e8400-e29b-41d4-a716-446655440000';

// English text of index.copyLinkManualHint.
const manualHintText =
    'Copying is not available in this browser. Select the code above and copy it manually.';

const fulfillTransfer = async (route: Route) => route.fulfill({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify({id: validCode}),
});

// Navigates itself so that an init script registered by a test is installed
// before the page is loaded.
const openDialogAndCreateCode = async (page: Page) => {
  await page.route('**/tokenTransfer', fulfillTransfer);
  await page.goto('http://localhost:9001/?lang=en');
  await page.locator('.settings-button').click();
  await expect(page.locator('#settings-dialog')).toBeVisible();
  await page.locator('[data-l10n-id="index.transferSessionNow"]').click();
  const section = page.locator('#copy-link-section');
  await expect(section).toBeVisible();
  return section;
};

const selectionState = (page: Page) => page.evaluate(() => {
  const el = document.getElementById('transferCodeOutput') as HTMLInputElement;
  return {
    focused: document.activeElement === el,
    start: el.selectionStart,
    end: el.selectionEnd,
    value: el.value,
  };
});

test.describe('session transfer code visibility', () => {
  test('shows the created code in a labelled read-only field', async ({page}) => {
    const section = await openDialogAndCreateCode(page);
    const field = section.locator('#transferCodeOutput');

    await expect(field).toBeVisible();
    await expect(field).toHaveValue(validCode);
    await expect(field).toHaveAccessibleName('Code');
    expect(await field.evaluate((el: HTMLInputElement) => el.readOnly)).toBe(true);
    await expect(section.locator('[data-l10n-id="index.copyLinkButton"]'))
        .toHaveText('Copy code to clipboard');
  });

  test('copies the code with a working clipboard', async ({page, context, browserName}) => {
    test.skip(browserName !== 'chromium', 'clipboard permissions are only granted here');
    await context.grantPermissions(['clipboard-read', 'clipboard-write'],
        {origin: 'http://localhost:9001'});
    const section = await openDialogAndCreateCode(page);
    const copyButton = section.locator('.btn-secondary');

    await copyButton.click();
    await expect(copyButton).toBeDisabled();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(validCode);
    await expect(section.locator('#transfer-code-hint')).toBeHidden();
  });

  for (const [name, init] of [
    ['navigator.clipboard is undefined', () => {
      Object.defineProperty(navigator, 'clipboard', {get: () => undefined, configurable: true});
    }],
    ['writeText rejects', () => {
      Object.defineProperty(navigator, 'clipboard', {
        get: () => ({writeText: () => Promise.reject(new Error('denied'))}),
        configurable: true,
      });
    }],
  ] as const) {
    test(`falls back to a selected code when ${name}`, async ({page}) => {
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(String(err)));
      // Registered before the navigation done by openDialogAndCreateCode.
      await page.addInitScript(init);
      const section = await openDialogAndCreateCode(page);
      const copyButton = section.locator('.btn-secondary');

      await copyButton.click();

      const hint = section.locator('#transfer-code-hint');
      await expect(hint).toBeVisible();
      await expect(hint).toHaveText(manualHintText);
      await expect(hint).toHaveAttribute('role', 'status');
      await expect(section.locator('#transferCodeOutput')).toBeVisible();
      await expect(section.locator('#transferCodeOutput')).toHaveValue(validCode);
      // Checked once the fallback has run: the field keeps its whole value
      // selected so the user can copy it by hand.
      expect(await selectionState(page))
          .toEqual({focused: true, start: 0, end: validCode.length, value: validCode});
      // The button must stay usable rather than stuck as a disabled checkmark.
      await expect(copyButton).toBeEnabled();
      await expect(copyButton.locator('svg')).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }

  test('keeps the code inside the dialog at phone width', async ({page}) => {
    await page.setViewportSize({width: 390, height: 844});
    const section = await openDialogAndCreateCode(page);
    const field = await section.locator('#transferCodeOutput').boundingBox();
    const dialog = await page.locator('#settings-dialog').boundingBox();
    expect(field).not.toBeNull();
    expect(dialog).not.toBeNull();
    expect(field!.x).toBeGreaterThanOrEqual(dialog!.x);
    expect(field!.x + field!.width).toBeLessThanOrEqual(dialog!.x + dialog!.width);
  });

  // The user has to read the code off the screen to type it into the other
  // device, so it may neither be clipped nor require scrolling inside the
  // field.
  for (const width of [390, 320]) {
    test(`shows the whole code without scrolling at ${width}px`, async ({page}) => {
      await page.setViewportSize({width, height: 844});
      const section = await openDialogAndCreateCode(page);
      const field = section.locator('#transferCodeOutput');
      await expect(field).toHaveValue(validCode);
      const sizes = await field.evaluate((el: HTMLInputElement) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        fontSize: parseFloat(getComputedStyle(el).fontSize),
      }));
      expect(sizes.fontSize).toBeGreaterThanOrEqual(11);
      expect(sizes.scrollWidth).toBeLessThanOrEqual(sizes.clientWidth);
      const dialog = await page.locator('#settings-dialog').boundingBox();
      const box = await field.boundingBox();
      expect(box).not.toBeNull();
      expect(dialog).not.toBeNull();
      expect(box!.x + box!.width).toBeLessThanOrEqual(dialog!.x + dialog!.width);
    });
  }

  test('does not keep the code after the dialog is closed and reopened', async ({page}) => {
    const section = await openDialogAndCreateCode(page);
    await expect(section.locator('#transferCodeOutput')).toHaveValue(validCode);

    await page.locator('#settings-dialog').evaluate((el) => (el as HTMLElement).click());
    await expect(page.locator('#settings-dialog')).not.toBeVisible();

    await page.locator('.settings-button').click();
    await expect(page.locator('#copy-link-section')).toBeHidden();
    await expect(page.locator('#transferCodeOutput')).toHaveValue('');
  });

  test('never puts the code in the URL', async ({page}) => {
    const section = await openDialogAndCreateCode(page);
    await section.locator('.btn-secondary').click();
    expect(page.url()).not.toContain(validCode);
  });
});
