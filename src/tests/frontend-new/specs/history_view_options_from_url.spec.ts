import {expect, Page, test} from '@playwright/test';
import {randomUUID} from 'node:crypto';

// Wait until the embedded slider is up and pad mode has had its chance to
// push the live view into it (it hooks in on the slider's next frame).
const waitForSlider = async (page: Page) => {
  await expect.poll(() => page.evaluate(() => {
    const f = document.getElementById('history-frame') as HTMLIFrameElement | null;
    const bs = (f?.contentWindow as any)?.BroadcastSlider;
    return !!bs && typeof bs.onSlider === 'function';
  })).toBe(true);
  await page.evaluate(() => new Promise<void>((resolve) => {
    const win = (document.getElementById('history-frame') as HTMLIFrameElement).contentWindow!;
    win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()));
  }));
};

// History mode used to take its view settings only from the prefs cookie, so
// a pad opened with ?showLineNumbers=false showed line numbers again (and the
// text moved sideways) on entering history mode.
test('history mode keeps line numbers hidden by the URL parameter', async ({page, context}) => {
  await page.setViewportSize({width: 1200, height: 800});
  await page.goto(`http://localhost:9001/p/FRONTEND_TESTS${randomUUID()}?showLineNumbers=false`);
  const liveLine = page.frameLocator('iframe[name="ace_outer"]')
      .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody > div').first();
  await expect(liveLine).toBeVisible();
  await expect(page.locator('#options-linenoscheck')).not.toBeChecked();
  const live = (await liveLine.boundingBox())!;

  await page.click('.buttonicon-history');
  await expect(page.locator('#history-banner .history-banner-label'))
      .toHaveText('Viewing history');
  const history = page.frameLocator('#history-frame');
  await expect(history.locator('body')).toHaveClass(/line-numbers-hidden/);
  const historyLine = history.locator('#innerdocbody > div').first();
  await expect.poll(async () => {
    const box = (await historyLine.boundingBox())!;
    return Math.round(box.x);
  }).toEqual(Math.round(live.x));

  // The URL parameter is for this visit only, so it must not be saved.
  const prefs = (await context.cookies()).find((c) => /prefs/.test(c.name));
  expect(prefs ? JSON.parse(decodeURIComponent(prefs.value)).showLineNumbers : undefined)
      .not.toBe(false);
});

// ?noColors=true turns colours off in the live editor but leaves the
// checkbox ticked, so history mode must follow the editor, not the checkbox.
test('history mode keeps author colours off for ?noColors=true', async ({page}) => {
  await page.goto(`http://localhost:9001/p/FRONTEND_TESTS${randomUUID()}?noColors=true`);
  const liveBody = page.frameLocator('iframe[name="ace_outer"]')
      .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody');
  await expect(liveBody).toBeVisible();
  await expect(liveBody).not.toHaveClass(/authorColors/);
  await expect(page.locator('#options-colorscheck')).toBeChecked();

  await page.click('.buttonicon-history');
  const history = page.frameLocator('#history-frame');
  await expect(history.locator('#innerdocbody')).toBeVisible();
  await waitForSlider(page);
  await expect(history.locator('#innerdocbody')).not.toHaveClass(/authorColors/);
});

// A direct #rev/N link can have the slider ready before the live pad has
// applied its URL view settings. Hold the live editor back so that happens
// every time; history mode must still pick up the settings once they land.
test('direct history link picks up view settings applied after the slider', async ({page}) => {
  const padUrl = `http://localhost:9001/p/FRONTEND_TESTS${randomUUID()}`;
  await page.goto(padUrl);
  await expect(page.locator('#editorcontainer.initialized')).toBeAttached();

  const sliderReady = {done: false};
  await page.route('**/static/empty.html*', async (route) => {
    // The live editor's iframe waits for this page; the slider does not.
    await expect.poll(() => sliderReady.done, {timeout: 20000}).toBe(true);
    await route.continue();
  });
  await page.goto(`${padUrl}?showLineNumbers=false#rev/0`);
  const history = page.frameLocator('#history-frame');
  await expect(history.locator('#innerdocbody')).toBeVisible();
  await waitForSlider(page);
  // Line numbers are on in the slider until the live pad says otherwise.
  await expect(history.locator('body')).not.toHaveClass(/line-numbers-hidden/);
  sliderReady.done = true;

  await expect(page.locator('#editorcontainer.initialized')).toBeAttached();
  await expect(page.locator('#options-linenoscheck')).not.toBeChecked();
  await expect(history.locator('body')).toHaveClass(/line-numbers-hidden/);
});

// A plugin can set line numbers or the font on the live editor directly,
// without touching the Settings controls. History mode follows the editor.
test('history mode follows view changes made on the live editor', {
  tag: '@feature:line-numbers',
}, async ({page}) => {
  await page.goto(`http://localhost:9001/p/FRONTEND_TESTS${randomUUID()}`);
  await expect(page.locator('#editorcontainer.initialized')).toBeAttached();
  await page.click('.buttonicon-history');
  const history = page.frameLocator('#history-frame');
  await expect(history.locator('#innerdocbody')).toBeVisible();
  await waitForSlider(page);
  await expect(history.locator('body')).not.toHaveClass(/line-numbers-hidden/);

  // What ace's showslinenumbers and textface setters do to the editor.
  await page.evaluate(() => {
    const outer = document.querySelector<HTMLIFrameElement>('iframe[name="ace_outer"]')!;
    outer.contentDocument!.body.classList.add('line-numbers-hidden');
    const inner = outer.contentDocument!
        .querySelector<HTMLIFrameElement>('iframe[name="ace_inner"]')!;
    inner.contentDocument!.body.style.fontFamily = 'monospace';
  });
  await expect(page.locator('#options-linenoscheck')).toBeChecked();
  await expect(history.locator('body')).toHaveClass(/line-numbers-hidden/);
  await expect(history.locator('#innerdocbody')).toHaveCSS('font-family', 'monospace');
});

// With ?noColors=true the live editor keeps colours off whatever the
// "Author colours" box says. Unticking and ticking it again in Settings while
// in history mode must not turn colours on in history mode.
test('history mode keeps colours off for ?noColors=true after the Settings box is toggled', async ({page}) => {
  await page.goto(`http://localhost:9001/p/FRONTEND_TESTS${randomUUID()}?noColors=true`);
  const liveBody = page.frameLocator('iframe[name="ace_outer"]')
      .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody');
  await expect(page.locator('#editorcontainer.initialized')).toBeAttached();
  await page.click('.buttonicon-history');
  const history = page.frameLocator('#history-frame');
  await expect(history.locator('#innerdocbody')).toBeVisible();
  await waitForSlider(page);
  await expect(history.locator('#innerdocbody')).not.toHaveClass(/authorColors/);

  await page.locator("button[data-l10n-id='pad.toolbar.settings.title']").click();
  await expect(page.locator('#settings')).toHaveClass(/popup-show/);
  const colours = page.locator('label[for="options-colorscheck"]');
  await colours.click();
  await expect(page.locator('#options-colorscheck')).not.toBeChecked();
  await colours.click();
  await expect(page.locator('#options-colorscheck')).toBeChecked();

  await expect(liveBody).not.toHaveClass(/authorColors/);
  await expect(history.locator('#innerdocbody')).not.toHaveClass(/authorColors/);
});

// The Settings controls still drive history mode when the live editor
// follows them.
test('Settings changes made in history mode show in history mode', {
  tag: '@feature:line-numbers',
}, async ({page}) => {
  await page.goto(`http://localhost:9001/p/FRONTEND_TESTS${randomUUID()}`);
  await expect(page.locator('#editorcontainer.initialized')).toBeAttached();
  await page.click('.buttonicon-history');
  const history = page.frameLocator('#history-frame');
  await expect(history.locator('#innerdocbody')).toBeVisible();
  await waitForSlider(page);
  await expect(history.locator('#innerdocbody')).toHaveClass(/authorColors/);
  await expect(history.locator('body')).not.toHaveClass(/line-numbers-hidden/);

  await page.locator("button[data-l10n-id='pad.toolbar.settings.title']").click();
  await expect(page.locator('#settings')).toHaveClass(/popup-show/);
  await page.locator('label[for="options-colorscheck"]').click();
  await expect(history.locator('#innerdocbody')).not.toHaveClass(/authorColors/);
  await page.locator('label[for="options-linenoscheck"]').click();
  await expect(history.locator('body')).toHaveClass(/line-numbers-hidden/);
  await page.locator('#viewfontmenu').selectOption('RobotoMono', {force: true});
  await expect(history.locator('#innerdocbody')).toHaveCSS('font-family', /RobotoMono/);
});
