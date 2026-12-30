import {expect, Page, test} from "@playwright/test";
import {loginToAdmin} from "../helper/adminhelper";

// #8767: an admin who set a security contact that the server then rejected
// (for example "Security Team <security@example.org>" or an http:// URL) was
// told "No security contact is configured", with no hint why. The notice must
// say that a contact is set but was rejected, and give the reason.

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

// Make the server report the given contact status on both channels it uses:
// the `securityContactConfigured` event and the `settings` payload flags.
const stubStatus = async (page: Page, configured: boolean, rejected: string[]) => {
  await page.routeWebSocket(/\/socket\.io\//, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      const frame = parseFrame(msg);
      if (frame && frame.payload[0] === 'securityContactConfigured') {
        ws.send(rebuild({...frame, payload: [frame.payload[0], {configured, rejected}]}));
        return;
      }
      if (frame && frame.payload[0] === 'settings') {
        const data = frame.payload[1] as {flags?: Record<string, unknown>};
        data.flags = {
          ...(data.flags ?? {}),
          securityContactConfigured: configured,
          securityContactRejected: rejected,
        };
        ws.send(rebuild({...frame, payload: [frame.payload[0], data]}));
        return;
      }
      ws.send(msg);
    });
  });
};

const adminUrl = async (page: Page, path: string) =>
    `${new URL(page.url()).origin}/admin${path}`;

test.describe('security contact notice for a rejected contact', () => {
  test.beforeEach(async ({page}) => {
    await loginToAdmin(page, 'admin', 'changeme1');
  });

  test('says the contact was rejected and why', async ({page}) => {
    await stubStatus(page, false, ['http-not-allowed', 'display-name']);
    await page.goto(await adminUrl(page, '/'));
    const notice = page.getByTestId('security-contact-notice').first();
    await expect(notice).toBeVisible({timeout: 30000});
    await expect(notice).toContainText('A security contact is set, but Etherpad rejected it.');
    await expect(notice).not.toContainText('No security contact is configured');
    const reasons = notice.getByTestId('security-contact-reasons');
    await expect(reasons.locator('li')).toHaveText([
      'An entry uses http://. security.txt (RFC 9116) requires https://.',
      'An entry contains a name or angle brackets. ' +
          'Give only the address, for example security@example.org.',
    ]);
    const action = notice.getByTestId('security-contact-action');
    await expect(action).toHaveText('Fix the security contact');
    await action.click();
    await expect(page).toHaveURL(/\/admin\/settings\?focus=securityContact$/);
  });

  test('says which entries were left out when others are served', async ({page}) => {
    await stubStatus(page, true, ['whitespace']);
    await page.goto(await adminUrl(page, '/'));
    const notice = page.getByTestId('security-contact-notice').first();
    await expect(notice).toBeVisible({timeout: 30000});
    await expect(notice).toContainText('Some security contact entries were rejected.');
    await expect(notice.getByTestId('security-contact-reasons').locator('li'))
        .toHaveText(['An entry contains spaces.']);
  });

  test('shows nothing when the contact is set and valid', async ({page}) => {
    await stubStatus(page, true, []);
    await page.goto(await adminUrl(page, '/'));
    // Wait for the admin shell, then make sure the notice stayed away.
    await expect(page.getByTestId('security-contact-notice')).toHaveCount(0);
    await page.waitForTimeout(2000);
    await expect(page.getByTestId('security-contact-notice')).toHaveCount(0);
  });
});
