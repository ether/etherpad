'use strict';

/**
 * Coverage for how a session transfer code may be redeemed.
 *
 * A code is redeemed by Etherpad's own welcome page: POST plus the
 * x-etherpad-session-transfer header. Every other request is refused with 403
 * before the record is read, so the handler sets no cookie and leaves the code
 * usable. (Cookies written by middleware that runs earlier, such as the rolling
 * express_sid, are outside this handler.)
 */

const common = require('../common');
import settings from '../../../node/utils/Settings';

const db = require('../../../node/db/DB');
const authorManager = require('../../../node/db/AuthorManager');
import {SESSION_TRANSFER_HEADER} from '../../../node/hooks/express/tokenTransfer';

let agent: any;

describe(__filename, function () {
  before(async function () { agent = await common.init(); });

  const cookiePrefix = (): string => settings.cookie.prefix || '';

  // Creates a transfer record holding `tokenValue` and returns its id. The
  // handler only accepts a token the author database already knows about, so
  // the token is registered as an existing author first.
  // POST /tokenTransfer only accepts an author token in the canonical format
  // ('t.' followed by base64url whose length is a multiple of 4). Pad the
  // labels used below so they stay readable and are still valid tokens.
  const validToken = (label: string): string => {
    const body = label.replace(/[^A-Za-z0-9]/g, '');
    return `t.${body.padEnd(Math.ceil(body.length / 4) * 4, 'x')}`;
  };

  const createCode = async (tokenValue: string): Promise<string> => {
    await authorManager.getAuthorId(tokenValue, {});
    const res = await agent.post('/tokenTransfer')
        .set('Cookie', `${cookiePrefix()}token=${tokenValue}`)
        .send({})
        .expect(200);
    if (typeof res.body.id !== 'string' || !res.body.id) {
      throw new Error(`expected {id: string}, got ${JSON.stringify(res.body)}`);
    }
    return res.body.id;
  };

  const setCookiesOf = (res: any): string[] =>
      ((res.headers['set-cookie'] || []) as string[]).filter((c) => c.trim() !== '');

  // Redeems with whatever headers the test supplies.
  const redeem = (id: string, headers: Record<string, string> = {}) =>
      agent.post(`/tokenTransfer/${id}`).set(headers);

  describe('refused requests', function () {
    const refused = [
      ['no headers at all', {}],
      ['the header alone with a wrong value', {[SESSION_TRANSFER_HEADER]: 'yes'}],
      ['a top-level navigation', {[SESSION_TRANSFER_HEADER]: '1', 'Sec-Fetch-Mode': 'navigate'}],
      ['another origin', {[SESSION_TRANSFER_HEADER]: '1', 'Sec-Fetch-Site': 'cross-site'}],
      ['a sibling subdomain', {[SESSION_TRANSFER_HEADER]: '1', 'Sec-Fetch-Site': 'same-site'}],
    ] as Array<[string, Record<string, string>]>;

    for (const [name, headers] of refused) {
      it(`rejects ${name} without touching cookies or the code`, async function () {
        const id = await createCode(validToken('refused'));
        const res = await redeem(id, headers).expect(403);

        // The visitor's cookies must be left exactly as they were.
        const cookies = setCookiesOf(res);
        if (cookies.length !== 0) {
          throw new Error(`refused request must not set cookies, got ${JSON.stringify(cookies)}`);
        }

        // The code must still be usable by the legitimate flow afterwards.
        const ok = await redeem(id, {[SESSION_TRANSFER_HEADER]: '1'}).expect(200);
        if (ok.body.ok !== true) {
          throw new Error(`code was consumed by a refused request: ${JSON.stringify(ok.body)}`);
        }
      });
    }

    it('does not redeem over GET, even with the header', async function () {
      const id = await createCode(validToken('get'));
      const res = await agent.get(`/tokenTransfer/${id}`)
          .set(SESSION_TRANSFER_HEADER, '1')
          .expect(404);
      const cookies = setCookiesOf(res);
      if (cookies.length !== 0) {
        throw new Error(`GET must not set cookies, got ${JSON.stringify(cookies)}`);
      }
      // Still redeemable by the legitimate flow.
      await redeem(id, {[SESSION_TRANSFER_HEADER]: '1'}).expect(200);
    });

    it('reports an unknown id only after the request is accepted', async function () {
      // A refused request must not reveal whether an id exists either.
      await redeem('unknown-id-' + Date.now()).expect(403);
    });
  });

  describe('accepted requests', function () {
    it('redeems a same-origin fetch with no Fetch Metadata (plain http)', async function () {
      const id = await createCode(validToken('http'));
      const res = await redeem(id, {[SESSION_TRANSFER_HEADER]: '1'}).expect(200);
      if (res.body.ok !== true) {
        throw new Error(`expected {ok:true}, got ${JSON.stringify(res.body)}`);
      }
      const tokenCookie = setCookiesOf(res)
          .find((c) => c.startsWith(`${cookiePrefix()}token=`));
      if (!tokenCookie || !/HttpOnly/i.test(tokenCookie)) {
        throw new Error(`expected an HttpOnly author cookie, got ${JSON.stringify(res.headers['set-cookie'])}`);
      }
      // Single use is unchanged.
      await redeem(id, {[SESSION_TRANSFER_HEADER]: '1'}).expect(404);
    });

    it('redeems when the browser reports Sec-Fetch-Site: same-origin', async function () {
      const id = await createCode(validToken('sameOrigin'));
      const res = await redeem(id, {
        [SESSION_TRANSFER_HEADER]: '1',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
      }).expect(200);
      if (res.body.ok !== true) {
        throw new Error(`expected {ok:true}, got ${JSON.stringify(res.body)}`);
      }
    });

    it('still enforces the TTL and single-use rules', async function () {
      const id = await createCode(validToken('ttl'));
      const key = `tokenTransfer::${id}`;
      const record = await db.get(key);
      record.createdAt = Date.now() - (5 * 60 * 1000 + 1000);
      await db.set(key, record);
      await redeem(id, {[SESSION_TRANSFER_HEADER]: '1'}).expect(410);
    });
  });
});
