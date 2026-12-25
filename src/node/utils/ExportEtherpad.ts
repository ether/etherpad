'use strict';
/**
 * 2014 John McLear (Etherpad Foundation / McLear Ltd)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS-IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const Stream = require('./Stream');
const assert = require('assert').strict;
const authorManager = require('../db/AuthorManager');
const hooks = require('../../static/js/pluginfw/hooks');
const padManager = require('../db/PadManager');

exports.getPadRaw = async (padId:string, readOnlyId:string, revNum?: number) => {
  const dstPfx = `pad:${readOnlyId || padId}`;
  const [pad, customPrefixes] = await Promise.all([
    padManager.getPad(padId),
    hooks.aCallAll('exportEtherpadAdditionalContent'),
  ]);
  // If a rev limit was supplied, clamp to it and also clamp chat to the
  // timestamp-ordered window that ended at that rev. Without this, a rev=5
  // export on a pad with head=100 would still ship all 95 later revisions
  // (and leak their content via the exported .etherpad file) — which is
  // precisely what issue #5071 reported.
  const padHead: number = pad.head;
  const effectiveHead: number = (revNum == null || revNum > padHead) ? padHead : revNum;
  const isRevBound = revNum != null && revNum < padHead;
  const boundAtext = isRevBound ? await pad.getInternalRevisionAText(effectiveHead) : null;
  // Any rev-specific export (including rev == head) only carries chat posted
  // no later than that revision. Chat timestamps can be supplied through the
  // API, so filter on the timestamp rather than stopping at the first later
  // message, and renumber the kept messages so the export stays contiguous.
  let boundChat: any[] | null = null;
  if (revNum != null && revNum <= padHead) {
    const revTime = await pad.getRevisionDate(effectiveHead);
    const msgs = await Promise.all(
        Array.from({length: pad.chatHead + 1}, (_, i) => pad.getChatMessage(i)));
    boundChat = revTime == null ? [] : msgs.filter((m: any) => m != null && m.time <= revTime);
  }
  const pluginRecords = await Promise.all(customPrefixes.map(async (customPrefix:string) => {
    const srcPfx = `${customPrefix}:${padId}`;
    const dstPfx = `${customPrefix}:${readOnlyId || padId}`;
    assert(!srcPfx.includes('*'));
    const srcKeys = await pad.db.findKeys(`${srcPfx}:*`, null);
    return (function* () {
      yield [dstPfx, pad.db.get(srcPfx)];
      for (const k of srcKeys) {
        assert(k.startsWith(`${srcPfx}:`));
        yield [`${dstPfx}${k.slice(srcPfx.length)}`, pad.db.get(k)];
      }
    })();
  }));
  const records = (function* () {
    for (const authorId of pad.getAllAuthors()) {
      yield [`globalAuthor:${authorId}`, (async () => {
        const authorEntry = await authorManager.getAuthor(authorId);
        if (!authorEntry) return undefined; // Becomes unset when converted to JSON.
        if (authorEntry.padIDs) authorEntry.padIDs = readOnlyId || padId;
        return authorEntry;
      })()];
    }
    for (let i = 0; i <= effectiveHead; ++i) yield [`${dstPfx}:revs:${i}`, pad.getRevision(i)];
    if (boundChat) {
      for (let i = 0; i < boundChat.length; ++i) yield [`${dstPfx}:chat:${i}`, boundChat[i]];
    } else {
      for (let i = 0; i <= pad.chatHead; ++i) yield [`${dstPfx}:chat:${i}`, pad.getChatMessage(i)];
    }
    for (const gen of pluginRecords) yield* gen;
  })();
  // When rev-bound, serialize a shallow-cloned pad object with head/atext
  // rewritten so the import side reconstructs the pad at the requested rev.
  // toJSON() returns a plain object suitable for spreading; the live Pad
  // instance is kept for the exportEtherpad hook below.
  // Tolerate corrupt stored data: savedRevisions can be missing/null or hold
  // non-object entries in hand-written or partially cleaned pad records.
  const rawSavedRevisions: any = pad.getSavedRevisions();
  const boundSavedRevisions: any[] = (Array.isArray(rawSavedRevisions) ? rawSavedRevisions : [])
      .filter((r: any) => r != null && typeof r === 'object' && r.revNum <= effectiveHead);
  const serializedPad = (isRevBound || boundChat)
      ? {
        ...(pad.toJSON()),
        ...(isRevBound ? {
          head: effectiveHead,
          atext: boundAtext,
          // The import rejects saved revisions above head. A stored pad record
          // may carry a broken savedRevisions value (null, or an array with
          // null holes), so tolerate it instead of throwing on export.
          savedRevisions: boundSavedRevisions,
        } : {}),
        ...(boundChat ? {chatHead: boundChat.length - 1} : {}),
      }
      : pad;
  const data = {[dstPfx]: serializedPad};
  for (const [dstKey, p] of new Stream(records).batch(100).buffer(99)) data[dstKey] = await p;
  await hooks.aCallAll('exportEtherpad', {
    pad,
    data,
    dstPadId: readOnlyId || padId,
  });
  return data;
};
