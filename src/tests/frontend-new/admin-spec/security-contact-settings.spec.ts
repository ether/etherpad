import {expect, Page, test} from "@playwright/test";
import {loginToAdmin} from "../helper/adminhelper";

// The home-page notice links to /settings?focus=securityContact so an admin can
// fill the setting in without hand-editing JSON. Two things have to work for
// that: the Settings page must land on the form with that field focused, and
// the field must exist even when settings.json predates the setting (an install
// written before `securityContact` existed has no such key).

const NS = '/settings';
const PREFIX = `42${NS},`;

const parseFrame = (msg: string | Buffer) => {
  if (typeof msg !== 'string' || !msg.startsWith(PREFIX)) return null;
  const m = /^(\d*)(\[[\s\S]*)$/.exec(msg.slice(PREFIX.length));
  if (!m) return null;
  return {ack: m[1], payload: JSON.parse(m[2]) as unknown[]};
};

const rebuild = (frame: {ack: string, payload: unknown[]}) =>
    `${PREFIX}${frame.ack}${JSON.stringify(frame.payload)}`;

// Remove `"securityContact": <value>` — plus the documentation comment above it
// — from the JSONC text the server sent, leaving every other byte untouched.
// This is what an install written before the setting existed looks like.
const dropSecurityContact = (text: string): string => {
  const prop = /^[ \t]*"securityContact"[ \t]*:/m.exec(text);
  if (!prop) return text;

  // Where the value ends: just past the comma that terminates the entry, or
  // just past the value when it is the last one (then the newline stays).
  // Strings, nesting and comments inside the value are skipped.
  let end = prop.index + prop[0].length;
  let depth = 0;
  let inString = false;
  for (; end < text.length; end++) {
    const c = text[end];
    if (inString) {
      if (c === '\\') end++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; continue; }
    if (c === '/' && text[end + 1] === '*') {
      const close = text.indexOf('*/', end + 2);
      end = close === -1 ? text.length : close + 1;
      continue;
    }
    if (c === '/' && text[end + 1] === '/') {
      const nl = text.indexOf('\n', end);
      end = nl === -1 ? text.length : nl - 1;
      continue;
    }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
    else if (depth === 0 && c === ',') { end++; break; }
    else if (depth === 0 && c === '\n') break;
  }

  // Start of the property's own line, plus the documentation comment directly
  // above it (block or whole-line `//`), which documents nothing else.
  let start = text.lastIndexOf('\n', prop.index) + 1;
  let back = start;
  while (back > 0 && /\s/.test(text[back - 1])) back--;
  if (back < start) {
    if (text[back - 1] === '/' && text[back - 2] === '*') {
      const open = text.lastIndexOf('/*', back - 2);
      if (open !== -1) start = open;
    } else {
      const lineStart = text.lastIndexOf('\n', Math.max(0, back - 1)) + 1;
      if (/^[ \t]*\/\//.test(text.slice(lineStart, back))) start = lineStart;
    }
  }
  return text.slice(0, start) + text.slice(end);
};

// Rewrite the /settings socket payloads: the notice flag off, and optionally a
// settings.json that does not mention securityContact at all. The rest of the
// real file is kept verbatim — replacing the whole payload with `{}` would not
// exercise "key absent" but a settings file the admin UI rejects outright (its
// JSON check treats a brace-only file as invalid), which is a different thing.
const stubSettings = async (page: Page, opts: {dropKey: boolean}) => {
  await page.routeWebSocket(/\/socket\.io\//, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      const frame = parseFrame(msg);
      if (frame && frame.payload[0] === 'settings') {
        const data = frame.payload[1] as {results?: string, flags?: Record<string, unknown>};
        data.flags = {...(data.flags ?? {}), securityContactConfigured: false};
        if (opts.dropKey && typeof data.results === 'string') {
          data.results = dropSecurityContact(data.results);
        }
        ws.send(rebuild({...frame, payload: [frame.payload[0], data]}));
        return;
      }
      ws.send(msg);
    });
  });
};

// The shared login helper owns the server URL, so derive the origin from where
// it landed us instead of spelling the port out again here.
const adminUrl = async (page: Page, path: string) =>
    `${new URL(page.url()).origin}/admin${path}`;

const focusedId = (page: Page) =>
    page.evaluate(() => document.activeElement?.id ?? '');

test.describe('security contact setting from the admin notice', () => {
  test.beforeEach(async ({page}) => {
    await loginToAdmin(page, 'admin', 'changeme1');
  });

  test('the notice links to the settings field, which gets focused', async ({page}) => {
    await stubSettings(page, {dropKey: false});
    await page.goto(await adminUrl(page, '/'));
    const notice = page.getByTestId('security-contact-notice').first();
    await expect(notice).toBeVisible({timeout: 30000});
    await expect(notice).toContainText('No security contact is configured.');
    await expect(notice).toContainText('The Etherpad project uses it only');

    // The action is a button (shared .pm-btn styling), not an underlined text
    // link; it is still an anchor, so keyboard focus and middle-click work.
    const action = notice.getByTestId('security-contact-action');
    await expect(action).toBeVisible();
    await expect(action).toHaveClass(/\bpm-btn\b/);
    await expect(action).toHaveClass(/\bpm-btn-primary\b/);
    await action.click();
    await expect(page).toHaveURL(/\/admin\/settings\?focus=securityContact$/);
    await expect(page.getByTestId('settings-form-view')).toBeVisible({timeout: 30000});
    await expect.poll(() => focusedId(page)).toBe('field-securityContact');
    await expect(page.locator('#settings-row-securityContact'))
        .toHaveClass(/settings-row--highlight/);
  });

  test('a settings.json without the key still gets an editable field', async ({page}) => {
    await stubSettings(page, {dropKey: true});
    await page.goto(await adminUrl(page, '/settings?focus=securityContact'));
    await expect(page.getByTestId('settings-form-view')).toBeVisible({timeout: 30000});
    const field = page.locator('#field-securityContact');
    await expect(field).toBeVisible({timeout: 30000});
    await expect.poll(() => focusedId(page)).toBe('field-securityContact');

    await field.fill('security@example.org');
    // Nothing is written until Save; the editor buffer carries the new key.
    await page.getByTestId('mode-toggle-raw').click();
    await expect(page.getByTestId('settings-raw-textarea'))
        .toHaveValue(/"securityContact": "security@example\.org"/);
  });
});
