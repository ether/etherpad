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
// This is what an install written before the setting existed looks like. It has
// to cope with a pretty-printed settings.json (comment block above the key) and
// with a minified single-line one (key first, in the middle or last).
const WS = /\s/;

// Index just past the JSON string starting at `i` (an opening quote).
const readString = (text: string, i: number): number => {
  let j = i + 1;
  while (j < text.length) {
    if (text[j] === '\\') j += 2;
    else if (text[j] === '"') return j + 1;
    else j++;
  }
  return text.length;
};

// Index just past the whitespace and comments starting at `i`.
const skipTrivia = (text: string, i: number): number => {
  for (;;) {
    while (i < text.length && WS.test(text[i])) i++;
    if (text.startsWith('/*', i)) {
      const close = text.indexOf('*/', i + 2);
      i = close === -1 ? text.length : close + 2;
      continue;
    }
    if (text.startsWith('//', i)) {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl;
      continue;
    }
    return i;
  }
};

// Index just past the value (string, container or bare token) starting at `i`.
const readValue = (text: string, i: number): number => {
  const c = text[i];
  if (c === '"') return readString(text, i);
  if (c === '{' || c === '[') {
    const closer = c === '{' ? '}' : ']';
    let j = i + 1;
    let depth = 1;
    while (j < text.length && depth > 0) {
      if (text[j] === '"') { j = readString(text, j); continue; }
      if (text.startsWith('/*', j)) {
        const cl = text.indexOf('*/', j + 2);
        j = cl === -1 ? text.length : cl + 2;
        continue;
      }
      if (text.startsWith('//', j)) {
        const nl = text.indexOf('\n', j);
        j = nl === -1 ? text.length : nl;
        continue;
      }
      if (text[j] === c) depth++;
      else if (text[j] === closer) depth--;
      j++;
    }
    return j;
  }
  let j = i;
  while (j < text.length && !WS.test(text[j]) && text[j] !== ',' &&
      text[j] !== '}' && text[j] !== ']') j++;
  return j;
};

// Cut out [from, to), swallowing the documentation comment directly above the
// member's line and — when it was the last member — the comma before it.
const cutMember = (text: string, from: number, to: number, lastMember: boolean): string => {
  let start = from;
  // Only swallow the whole line when nothing but indentation precedes the key.
  const lineStart = text.lastIndexOf('\n', from - 1) + 1;
  if (/^[ \t]*$/.test(text.slice(lineStart, from))) start = lineStart;
  let back = start;
  while (back > 0 && /[ \t]/.test(text[back - 1])) back--;
  if (back > 0 && text[back - 1] === '\n') {
    const prevEnd = back - 1;
    const prevStart = text.lastIndexOf('\n', prevEnd - 1) + 1;
    const prevLine = text.slice(prevStart, prevEnd);
    if (/^[ \t]*\/\//.test(prevLine)) start = prevStart;
    else if (prevLine.trimEnd().endsWith('*/')) {
      const open = text.lastIndexOf('/*', prevStart);
      if (open !== -1) start = open;
    }
  }
  if (lastMember) {
    let c = start;
    while (c > 0 && WS.test(text[c - 1])) c--;
    if (c > 0 && text[c - 1] === ',') start = c - 1;
  }
  return text.slice(0, start) + text.slice(to);
};

const dropSecurityContact = (text: string): string => {
  let i = skipTrivia(text, 0);
  if (text[i] !== '{') return text;
  i = skipTrivia(text, i + 1);
  for (;;) {
    if (i >= text.length || text[i] === '}') break;
    if (text[i] !== '"') return text;
    const keyEnd = readString(text, i);
    let key: string;
    try {
      key = JSON.parse(text.slice(i, keyEnd));
    } catch {
      return text;
    }
    let j = skipTrivia(text, keyEnd);
    if (text[j] !== ':') return text;
    j = skipTrivia(text, j + 1);
    const sep = skipTrivia(text, readValue(text, j));
    const target = key === 'securityContact';
    if (text[sep] === ',') {
      if (target) return cutMember(text, i, sep + 1, false);
      i = skipTrivia(text, sep + 1);
      continue;
    }
    if (text[sep] === '}') {
      if (target) return cutMember(text, i, sep, true);
      break;
    }
    return text;
  }
  return text;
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
        .toHaveValue(/"securityContact"\s*:\s*"security@example\.org"/);
  });
});
