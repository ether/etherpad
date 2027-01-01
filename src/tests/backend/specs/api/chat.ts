'use strict';

import {generateJWTToken} from "../../common";

const common = require('../../common');

import {strict as assert} from "assert";

let agent:any;
let apiVersion = 1;
let authorID = '';
const padID = makeid();
const timestamp = Date.now();

const endPoint = (point:string) => `/api/${apiVersion}/${point}`;

describe(__filename, function () {
  before(async function () { agent = await common.init(); });

  describe('API Versioning', function () {
    it('errors if can not connect', async function () {
      await agent.get('/api/')
          .expect((res:any) => {
            apiVersion = res.body.currentVersion;
            if (!res.body.currentVersion) throw new Error('No version set in API');
            return;
          })
          .expect(200);
    });
  });

  // BEGIN GROUP AND AUTHOR TESTS
  // ///////////////////////////////////
  // ///////////////////////////////////

  /* Tests performed
  -> createPad(padID)
   -> createAuthor([name]) -- should return an authorID
    -> appendChatMessage(padID, text, authorID, time)
     -> getChatHead(padID)
      -> getChatHistory(padID)
  */

  describe('Chat functionality', function () {
    it('creates a new Pad', async function () {
      await agent.get(`${endPoint('createPad')}?padID=${padID}`)
          .set("authorization", await generateJWTToken())
          .expect(200)
          .expect((res:any) => {
            if (res.body.code !== 0) throw new Error('Unable to create new Pad');
          })
          .expect('Content-Type', /json/);
    });

    it('Creates an author with a name set', async function () {
      await agent.get(endPoint('createAuthor'))
          .set("authorization", await generateJWTToken())
          .expect((res:any) => {
            if (res.body.code !== 0 || !res.body.data.authorID) {
              throw new Error('Unable to create author');
            }
            authorID = res.body.data.authorID; // we will be this author for the rest of the tests
          })
          .expect('Content-Type', /json/)
          .expect(200);
    });

    it('Gets the head of chat before the first chat msg', async function () {
      await agent.get(`${endPoint('getChatHead')}?padID=${padID}`)
          .set("authorization", await generateJWTToken())
          .expect((res:any) => {
            if (res.body.data.chatHead !== -1) throw new Error('Chat Head Length is wrong');
            if (res.body.code !== 0) throw new Error('Unable to get chat head');
          })
          .expect('Content-Type', /json/)
          .expect(200);
    });

    it('Gets an empty chat history before the first chat msg', async function () {
      await agent.get(`${endPoint('getChatHistory')}?padID=${padID}`)
          .set("authorization", await generateJWTToken())
          .expect('Content-Type', /json/)
          .expect(200)
          .expect((res:any) => {
            assert.equal(res.body.code, 0, res.body.message);
            assert.deepEqual(res.body.data.messages, []);
          });
      // An explicit range is still out of bounds on an empty pad.
      await agent.get(`${endPoint('getChatHistory')}?padID=${padID}&start=0&end=0`)
          .set("authorization", await generateJWTToken())
          .expect(200)
          .expect((res:any) => assert.equal(res.body.code, 1, res.body.message));
    });

    it('Adds a chat message to the pad', async function () {
      await agent.get(`${endPoint('appendChatMessage')}?padID=${padID}&text=blalblalbha` +
                `&authorID=${authorID}&time=${timestamp}`)
          .set("authorization", await generateJWTToken())
          .expect((res:any) => {
            if (res.body.code !== 0) throw new Error('Unable to create chat message');
          })
          .expect('Content-Type', /json/)
          .expect(200);
    });

    it('Gets the head of chat', async function () {
      await agent.get(`${endPoint('getChatHead')}?padID=${padID}`)
          .set("authorization", await generateJWTToken())
          .expect((res:any) => {
            if (res.body.data.chatHead !== 0) throw new Error('Chat Head Length is wrong');

            if (res.body.code !== 0) throw new Error('Unable to get chat head');
          })
          .expect('Content-Type', /json/)
          .expect(200);
    });

    it('Gets Chat History of a Pad', async function () {
      await agent.get(`${endPoint('getChatHistory')}?padID=${padID}`)
          .set("authorization", await generateJWTToken())
          .expect('Content-Type', /json/)
          .expect(200)
          .expect((res:any) => {
            assert.equal(res.body.code, 0, 'Unable to get chat history');
            assert.equal(res.body.data.messages.length, 1, 'Chat History Length is wrong');
            assert.equal(res.body.data.messages[0].text, 'blalblalbha', 'Chat text does not match');
            assert.equal(res.body.data.messages[0].userId, authorID, 'Message author does not match');
            assert.equal(res.body.data.messages[0].time, timestamp.toString(), 'Message time does not match');
          });
    });

    describe('getChatHistory with start and end', function () {
      before(async function () {
        // Message 0 is the one added above, so the texts match their positions.
        for (let i = 1; i <= 12; i++) {
          await agent.get(`${endPoint('appendChatMessage')}?padID=${padID}&text=msg${i}` +
                    `&authorID=${authorID}&time=${timestamp + i}`)
              .set("authorization", await generateJWTToken())
              .expect(200)
              .expect((res:any) => assert.equal(res.body.code, 0, res.body.message));
        }
      });

      const texts = (res:any) => {
        assert.equal(res.body.code, 0, res.body.message);
        return res.body.data.messages.map((m:any) => m.text);
      };

      const getRange = async (start:number|string, end:number|string) =>
        await agent.get(`${endPoint('getChatHistory')}?padID=${padID}&start=${start}&end=${end}`)
            .set("authorization", await generateJWTToken())
            .expect(200);

      it('stops at end', async function () {
        assert.deepEqual(texts(await getRange(1, 3)), ['msg1', 'msg2', 'msg3']);
      });

      it('compares start and end as numbers', async function () {
        assert.deepEqual(texts(await getRange(9, 11)), ['msg9', 'msg10', 'msg11']);
      });

      it('accepts 0 as start and end in a JSON body', async function () {
        const post = async (start:number, end:number) =>
          await agent.post(endPoint('getChatHistory'))
              .set("authorization", await generateJWTToken())
              .send({padID, start, end})
              .expect(200);
        assert.deepEqual(texts(await post(0, 1)), ['blalblalbha', 'msg1']);
        assert.deepEqual(texts(await post(0, 0)), ['blalblalbha']);
      });

      it('rejects a range that is reversed, out of bounds or not a number', async function () {
        for (const [start, end] of [[10, 9], [0, 13], [-1, 3], ['x', 3], ['%20', 3]]) {
          const res = await getRange(start, end);
          assert.equal(res.body.code, 1, `start=${start} end=${end}`);
        }
      });
    });
  });
});

function makeid() {
  let text = '';
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

  for (let i = 0; i < 5; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}
