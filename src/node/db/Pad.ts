'use strict';
import type {Database} from "ueberdb2";
import {AChangeSet, APool, AText} from "../types/PadType";
import {MapArrayType} from "../types/MapType";

/**
 * The pad object, defined with joose
 */

import AttributeMap from '../../static/js/AttributeMap';
import {applyToAText, checkRep, copyAText, deserializeOps, makeAText, makeSplice, opsFromAText, pack, unpack} from '../../static/js/Changeset';
import ChatMessage from '../../static/js/ChatMessage';
import AttributePool from '../../static/js/AttributePool';
const Stream = require('../utils/Stream');
const assert = require('assert').strict;
const db = require('./DB');
import settings from '../utils/Settings';
const authorManager = require('./AuthorManager');
const padDeletionManager = require('./PadDeletionManager');
const padManager = require('./PadManager');
const padMessageHandler = require('../handler/PadMessageHandler');
const groupManager = require('./GroupManager');
const CustomError = require('../utils/customError');
import readOnlyManager from './ReadOnlyManager';
import randomString from '../utils/randomstring';
import {SYSTEM_AUTHOR_ID} from '../utils/SystemAuthor';
const hooks = require('../../static/js/pluginfw/hooks');
import pad_utils from "../../static/js/pad_utils";
import {SmartOpAssembler} from "../../static/js/SmartOpAssembler";
import Op from "../../static/js/Op";
import {timesLimit} from "async";
import log4js from 'log4js';

const logger = log4js.getLogger('pad');

type PadViewSettings = {
  showAuthorColors: boolean;
  showLineNumbers: boolean;
  rtlIsTrue: boolean;
  padFontFamily: string;
  fadeInactiveAuthorColors: boolean;
  // Pad-wide dark mode. Absent means the pad has no dark-mode opinion and
  // each viewer gets their own browser/OS preference, exactly as before this
  // option existed. Only real booleans are ever stored.
  darkMode?: boolean;
};

type PadSettings = {
  enforceSettings: boolean;
  showChat: boolean;
  alwaysShowChat: boolean;
  chatAndUsers: boolean;
  lang: string | null;
  view: PadViewSettings;
  // Plugin-namespaced pad-wide options ride alongside the core keys.
  // Anything matching /^ep_[a-z0-9_]+$/ is preserved verbatim by
  // normalizePadSettings so plugins can use the existing padoptions
  // broadcast/persist rail without forking their own transport.
  [pluginKey: string]: any;
};

// Prefixes an error's message with context, keeping `err.stack` in sync.
//
// `err.stack` is rendered from the message when the error is constructed, so
// assigning to `err.message` alone leaves the stack showing the original,
// context-free text. Everything that reports a failed `pad.check()` logs
// `err.stack` (Cleanup.checkTodos and the admin `cleanupPadRevisions`
// handler both do), so without this the pad/revision that actually failed
// never reaches the log and admins have to bisect the database by hand.
// See #8134.
const addErrorContext = (err: Error, context: string): Error => {
  const oldMessage = err.message;
  err.message = `${context} ${oldMessage}`;
  // Only the first occurrence is replaced, which is the message in the
  // stack's header line. Guard against an empty message: `''` matches at
  // offset 0 and would corrupt the stack.
  if (oldMessage && typeof err.stack === 'string' && err.stack.includes(oldMessage)) {
    err.stack = err.stack.replace(oldMessage, err.message);
  }
  return err;
};

const PLUGIN_KEY_RE = /^ep_[a-z0-9_]+$/;
// Per-key serialized JSON size cap: ~64 KB. Pad-wide settings are persisted
// with the pad and broadcast to every connected client on every change, so
// plugins must keep their values small. A misbehaving plugin shouldn't bloat
// the pad payload or the broadcast.
const PLUGIN_KEY_MAX_BYTES = 64 * 1024;
// Combined ep_* size cap: ~256 KB. Same rationale, aggregated.
const PLUGIN_TOTAL_MAX_BYTES = 256 * 1024;

// Returns true iff `v` round-trips through JSON.stringify cleanly (no
// functions, symbols, BigInt, or circular references) and serializes to at
// most `maxBytes` UTF-8 bytes. Returns the serialized length on success so
// callers can enforce a cumulative cap without serializing twice.
const validatePluginValue = (
    key: string, value: unknown, maxBytes: number): {ok: true, bytes: number} | {ok: false, reason: string} => {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (e: any) {
    return {ok: false, reason: `JSON.stringify failed: ${e && e.message || e}`};
  }
  if (serialized === undefined) {
    // JSON.stringify returns undefined for top-level functions/undefined.
    return {ok: false, reason: 'value is not JSON-serializable (function/undefined)'};
  }
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > maxBytes) {
    return {ok: false, reason: `serialized size ${bytes}B exceeds per-key cap ${maxBytes}B`};
  }
  return {ok: true, bytes};
};

/**
 * Copied from the Etherpad source code. It converts Windows line breaks to Unix
 * line breaks and convert Tabs to spaces
 * @param {String} txt The text to clean
 * @returns {String} The cleaned text
 */
exports.cleanText = (txt:string): string => txt.replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\t/g, '        ');

class Pad {
  /**
   * Stable author id used to attribute inserts coming from internal callers
   * (HTTP API setText/appendText with no authorId, plugins like ep_post_data,
   * server-side import flows). Without ANY author attribute, pad.atext.text
   * and pad.atext.attribs drift out of sync — clients then fail
   * setDocAText reconciliation in ace2_inner.ts when loading the pad. Using
   * a fixed system author keeps the AText well-formed without requiring
   * every plugin to allocate its own author up-front.
   *
   * Kept as a static for plugin compatibility; the canonical definition (and
   * the one modules with a circular dependency on Pad must use) lives in
   * ../utils/SystemAuthor.
   */
  static readonly SYSTEM_AUTHOR_ID = SYSTEM_AUTHOR_ID;

  /**
   * Validate that every `+` (insert) op in `aChangeset` carries an
   * `author` attribute that resolves through `pool`. Callers that have
   * already rebased onto pad.pool pass the post-rebase changeset, so
   * we accept the pad's own pool here.
   *
   * Throws an Error if any insert op is missing an author attribute,
   * carries an empty author, or references an attribute number that
   * is not present in the pool.
   *
   * Tolerates `=` and `-` ops with empty attribs (those are the
   * canonical form for keeps/deletes that don't change attribution).
   * Also tolerates pure-newline `+` ops: the client's line assembler
   * handles those regardless of attribs, and the API restoreRevision
   * path emits them at line boundaries.
   */
  private static _assertInsertOpsCarryAuthor(aChangeset: string, pool: AttributePool) {
    let unpacked;
    try {
      unpacked = unpack(aChangeset);
    } catch (e: any) {
      // unpack already throws a descriptive error; rethrow as-is so the
      // caller's failure mode stays the same.
      throw e;
    }
    for (const op of deserializeOps(unpacked.ops)) {
      if (op.opcode !== '+') continue;
      // Pure-newline inserts (e.g. `|1+1` for a single line break) are
      // tolerated — the client's line assembler handles them regardless
      // of attribs, and the API restoreRevision path emits them at
      // line boundaries.
      if (op.lines > 0 && op.chars === op.lines) continue;
      if (!op.attribs) {
        throw new Error(
            'insert op without an author attribute ' +
            `(empty attribs): ${aChangeset}`);
      }
      let authorIdSeen: string | undefined;
      try {
        authorIdSeen = AttributeMap.fromString(op.attribs, pool).get('author');
      } catch (e: any) {
        throw new Error(
            'insert op references an attribute number ' +
            `not present in the pool: ${aChangeset} (${e && e.message || e})`);
      }
      if (!authorIdSeen) {
        throw new Error(
            'insert op without an author attribute: ' + aChangeset);
      }
    }
  }

  private db: Database;
  private atext: AText;
  private pool: AttributePool;
  private head: number;
    private chatHead: number;
    private publicStatus: boolean;
    private id: string;
    private savedRevisions: any[];
    private padSettings: PadSettings;
  /**
   * @param id
   * @param [database] - Database object to access this pad's records (and only this pad's records;
   *     the shared global Etherpad database object is still used for all other pad accesses, such
   *     as copying the pad). Defaults to the shared global Etherpad database object. This parameter
   *     can be used to shard pad storage across multiple database backends, to put each pad in its
   *     own database table, or to validate imported pad data before it is written to the database.
   */
  constructor(id:string, database = db) {
    this.db = database;
    this.atext = makeAText('\n');
    this.pool = new AttributePool();
    this.head = -1;
    this.chatHead = -1;
    this.publicStatus = false;
    this.id = id;
    this.savedRevisions = [];
    this.padSettings = Pad.normalizePadSettings();
  }

  static normalizePadSettings(rawPadSettings: any = {}): PadSettings {
    const rawView = rawPadSettings.view ?? {};
    const result: PadSettings = {
      enforceSettings: !!rawPadSettings.enforceSettings,
      showChat: rawPadSettings.showChat == null ? settings.padOptions.showChat !== false :
        !!rawPadSettings.showChat,
      alwaysShowChat: !!rawPadSettings.alwaysShowChat,
      chatAndUsers: !!rawPadSettings.chatAndUsers,
      // Default to null (not 'en') so the client's l10n auto-detect chain
      // (cookie -> navigator.language -> 'en' fallback) runs. Hardcoding 'en'
      // forces English on every pad regardless of the browser's Accept-Language
      // and broke #7586 (German system saw English pad UI in v2.7.0).
      lang: typeof rawPadSettings.lang === 'string' ? rawPadSettings.lang : null,
      view: {
        showAuthorColors: rawView.showAuthorColors == null ? true : !!rawView.showAuthorColors,
        showLineNumbers: rawView.showLineNumbers == null ?
          settings.padOptions.showLineNumbers !== false : !!rawView.showLineNumbers,
        rtlIsTrue: !!rawView.rtlIsTrue,
        padFontFamily: typeof rawView.padFontFamily === 'string' ? rawView.padFontFamily : '',
        fadeInactiveAuthorColors: rawView.fadeInactiveAuthorColors == null ?
          settings.padOptions.fadeInactiveAuthorColors !== false :
          !!rawView.fadeInactiveAuthorColors,
      },
    };
    if (typeof rawView.darkMode === 'boolean') result.view.darkMode = rawView.darkMode;
    if (settings.enablePluginPadOptions) {
      let totalBytes = 0;
      for (const [k, v] of Object.entries(rawPadSettings)) {
        if (!PLUGIN_KEY_RE.test(k)) continue;
        const check = validatePluginValue(k, v, PLUGIN_KEY_MAX_BYTES);
        if (!check.ok) {
          // Drop and log. Persistence/broadcast still rejects the value, but
          // the rest of the settings round-trip cleanly.
          console.warn(`[normalizePadSettings] dropping ${k}: ${check.reason}`);
          continue;
        }
        if (totalBytes + check.bytes > PLUGIN_TOTAL_MAX_BYTES) {
          console.warn(
              `[normalizePadSettings] dropping ${k}: combined ep_* size ` +
              `would exceed cap ${PLUGIN_TOTAL_MAX_BYTES}B`);
          continue;
        }
        totalBytes += check.bytes;
        result[k] = v;
      }
    }
    return result;
  }

  apool() {
    return this.pool;
  }

  getHeadRevisionNumber() {
    return this.head;
  }

  getSavedRevisionsNumber() {
    return this.savedRevisions.length;
  }

  getSavedRevisionsList() {
    const savedRev = this.savedRevisions.map((rev) => rev.revNum);
    savedRev.sort((a, b) => a - b);
    return savedRev;
  }

  getPublicStatus() {
    return this.publicStatus;
  }

  getPadSettings() {
    return Pad.normalizePadSettings(this.padSettings);
  }

  setPadSettings(rawPadSettings: any) {
    const rawView = {...(rawPadSettings?.view ?? {})};
    // A non-boolean darkMode is ignored rather than allowed to wipe the value
    // already stored for the pad.
    if ('darkMode' in rawView && typeof rawView.darkMode !== 'boolean') delete rawView.darkMode;
    const nextPadSettings = {
      ...this.getPadSettings(),
      ...rawPadSettings,
      view: {
        ...this.getPadSettings().view,
        ...rawView,
      },
    };
    this.padSettings = Pad.normalizePadSettings(nextPadSettings);
  }

  /**
   * Appends a new revision
   * @param {Object} aChangeset The changeset to append to the pad
   * @param {String} authorId The id of the author
   * @return {Promise<number|string>}
   */
  async appendRevision(aChangeset:string, authorId = '') {
    // Centralised "every insert op carries an author attribute"
    // invariant. The socket handler enforces the same rule at the wire
    // boundary; checking here covers the non-wire callers (HTTP API
    // setHTML/setText/restoreRevision, plugin paths that call
    // appendRevision directly).
    Pad._assertInsertOpsCarryAuthor(aChangeset, this.pool);

    const newAText = applyToAText(aChangeset, this.atext, this.pool);
    if (newAText.text === this.atext.text && newAText.attribs === this.atext.attribs &&
        this.head !== -1) {
      return this.head;
    }
    // Snapshot for the rollback below, taken before this.atext is mutated.
    const prevHead = this.head;
    const prevAText: AText = {text: this.atext.text, attribs: this.atext.attribs};
    copyAText(newAText, this.atext);

    const newRev = ++this.head;

    // ex. getNumForAuthor
    if (authorId !== '') this.pool.putAttrib(['author', authorId]);

    const hook = this.head === 0 ? 'padCreate' : 'padUpdate';

    // The revision record and the pad record (which carries `head`) are two
    // independent writes. If the revision write fails while the pad record
    // lands, the pad claims a revision that was never stored -- and because
    // the next successful append writes head+1 straight over it, the gap is
    // permanent. Any later pad.check() then trips on the missing revision,
    // which blocks cleanup/compaction forever. See #8134.
    //
    // They stay concurrent (sequencing them would add a write round-trip to
    // every commit on the editing hot path); instead a failure rolls the
    // in-memory state back and re-persists the pad record, so the pad never
    // ends up pointing past its own history.
    const storageWrites = Promise.all([
      // @ts-ignore
      this.db.set(`pad:${this.id}:revs:${newRev}`, {
        changeset: aChangeset,
        meta: {
          author: authorId,
          timestamp: Date.now(),
          ...newRev === this.getKeyRevisionNumber(newRev) ? {
            pool: this.pool,
            atext: this.atext,
          } : {},
        },
      }),
      this.saveToDatabase(),
    ]);

    // Kept separate from the storage writes: a throwing padUpdate hook (or a
    // failed author-index update) must not roll back a revision that was
    // stored successfully. Started here so it still runs concurrently.
    const sideEffects = Promise.all([
      authorId && authorManager.addPad(authorId, this.id),
      hooks.aCallAll(hook, {
        pad: this,
        padId: this.id,
        authorId,
        get author() {
          pad_utils.warnDeprecated(`${hook} hook author context is deprecated; use authorId instead`);
          return this.authorId;
        },
        set author(authorId) {
          pad_utils.warnDeprecated(`${hook} hook author context is deprecated; use authorId instead`);
          this.authorId = authorId;
        },
        ...this.head === 0 ? {} : {
          revs: newRev,
          changeset: aChangeset,
        },
      }),
    ]);
    // Awaited below. Attach a no-op handler so a rejection while we're
    // awaiting the storage writes isn't reported as unhandled.
    sideEffects.catch(() => {});

    try {
      await storageWrites;
    } catch (err) {
      await this._rollbackFailedRevision(newRev, prevHead, prevAText);
      throw err;
    }

    await sideEffects;
    return newRev;
  }

  /**
   * Undoes the in-memory effects of a failed appendRevision and re-persists
   * the pad record, so `head` never points at a revision that isn't stored.
   *
   * The attribute pool is deliberately not rolled back: pool entries are
   * addressed by position, so removing one would invalidate the attribute
   * numbers in every changeset already written. A pool author with no
   * revisions is harmless -- pad.check() derives both sides of its author
   * comparison from the pool, so they still agree.
   */
  private async _rollbackFailedRevision(newRev: number, prevHead: number, prevAText: AText) {
    this.head = prevHead;
    copyAText(prevAText, this.atext);
    try {
      await this.saveToDatabase();
    } catch (rollbackErr: any) {
      // Both writes failed. The pad record may still claim `newRev`, which
      // is the pre-#8134 behaviour; say so loudly rather than silently
      // leaving a hole for an admin to find months later via a failed
      // cleanup run.
      logger.error(
          `pad ${this.id}: revision ${newRev} failed to store AND the ` +
          `rollback of head to ${prevHead} failed. The pad record may claim ` +
          `a revision that does not exist; run a consistency check on it. ` +
          `Rollback error: ${rollbackErr.stack || rollbackErr}`);
    }
  }

  toJSON() {
    const o:Pad = {...this, pool: this.pool.toJsonable()};
    // @ts-ignore
    delete o.db;
    // @ts-ignore
    delete o.id;
    return o;
  }

  // save all attributes to the database
  async saveToDatabase() {
    // @ts-ignore
    await this.db.set(`pad:${this.id}`, this);
  }

  // get time of last edit (changeset application)
  async getLastEdit() {
    const revNum = this.getHeadRevisionNumber();
    // @ts-ignore
    return await this.db.getSub(`pad:${this.id}:revs:${revNum}`, ['meta', 'timestamp']);
  }

  async getRevisionChangeset(revNum: number) {
    // @ts-ignore
    return await this.db.getSub(`pad:${this.id}:revs:${revNum}`, ['changeset']);
  }

  async getRevisionAuthor(revNum: number) {
    // @ts-ignore
    return await this.db.getSub(`pad:${this.id}:revs:${revNum}`, ['meta', 'author']) ?? '';
  }

  async getRevisionDate(revNum: number) {
    // @ts-ignore
    return await this.db.getSub(`pad:${this.id}:revs:${revNum}`, ['meta', 'timestamp']);
  }

  /**
   * @param {number} revNum - Must be a key revision number (see `getKeyRevisionNumber`).
   * @returns The attribute text stored at `revNum`.
   */
  async _getKeyRevisionAText(revNum: number) {
    // @ts-ignore
    return await this.db.getSub(`pad:${this.id}:revs:${revNum}`, ['meta', 'atext']);
  }

  /**
   * Returns all authors that worked on this pad
   * @return {[String]} The id of authors who contributed to this pad
   */
  getAllAuthors() {
    const authorIds = [];

    for (const key in this.pool.numToAttrib) {
      if (this.pool.numToAttrib[key][0] === 'author' && this.pool.numToAttrib[key][1] !== '') {
        authorIds.push(this.pool.numToAttrib[key][1]);
      }
    }

    return authorIds;
  }

  async getInternalRevisionAText(targetRev: number) {
    const headRev = this.getHeadRevisionNumber();
    if (targetRev > headRev) targetRev = headRev;
    const keyRev = this.getKeyRevisionNumber(targetRev);
    const [keyAText, changesets] = await Promise.all([
      this._getKeyRevisionAText(keyRev),
      Promise.all(
          Stream.range(keyRev + 1, targetRev + 1).map(this.getRevisionChangeset.bind(this))),
    ]);
    const apool = this.apool();
    let atext = keyAText as AText;
    for (const cs of changesets) atext = applyToAText(cs as string, atext, apool);
    return atext;
  }

  async getRevision(revNum: number) {
    return await this.db.get(`pad:${this.id}:revs:${revNum}`);
  }

  async getAllAuthorColors() {
    const authorIds = this.getAllAuthors();
    const returnTable:MapArrayType<string> = {};
    const colorPalette = authorManager.getColorPalette();

    await Promise.all(
        authorIds.map((authorId) => authorManager.getAuthorColorId(authorId).then((colorId:string) => {
          // colorId might be a hex color or an number out of the palette
          returnTable[authorId] = colorPalette[colorId] || colorId;
        })));

    return returnTable;
  }

  getValidRevisionRange(startRev: any, endRev:any) {
    startRev = parseInt(startRev, 10);
    const head = this.getHeadRevisionNumber();
    endRev = endRev || endRev === 0 ? parseInt(endRev, 10) : head;

    if (isNaN(startRev) || startRev < 0 || startRev > head) {
      startRev = null;
    }

    if (isNaN(endRev) || endRev < startRev) {
      endRev = null;
    } else if (endRev > head) {
      endRev = head;
    }

    if (startRev != null && endRev != null) {
      return {startRev, endRev};
    }
    return null;
  }

  getKeyRevisionNumber(revNum: number) {
    return Math.floor(revNum / 100) * 100;
  }

  /**
   * @returns {string} The pad's text.
   */
  text(): string {
    return this.atext.text;
  }

  /**
   * Splices text into the pad. If the result of the splice does not end with a newline, one will be
   * automatically appended.
   *
   * @param {number} start - Location in pad text to start removing and inserting characters. Must
   *     be a non-negative integer less than or equal to `this.text().length`.
   * @param {number} ndel - Number of characters to remove starting at `start`. Must be a
   *     non-negative integer less than or equal to `this.text().length - start`.
   * @param {string} ins - New text to insert at `start` (after the `ndel` characters are deleted).
   * @param {string} [authorId] - Author ID of the user making the change (if applicable).
   */
  async spliceText(start:number, ndel:number, ins: string, authorId: string = '') {
    if (start < 0) throw new RangeError(`start index must be non-negative (is ${start})`);
    if (ndel < 0) throw new RangeError(`characters to delete must be non-negative (is ${ndel})`);
    const orig = this.text();
    assert(orig.endsWith('\n'));
    if (start + ndel > orig.length) throw new RangeError('start/delete past the end of the text');
    ins = exports.cleanText(ins);
    const willEndWithNewline =
        start + ndel < orig.length || // Keeping last char (which is guaranteed to be a newline).
        ins.endsWith('\n') ||
        (!ins && start > 0 && orig[start - 1] === '\n');
    if (!willEndWithNewline) ins += '\n';
    if (ndel === 0 && ins.length === 0) return;
    // An unattributed insert (empty authorId + non-empty ins) would produce
    // an AText where `text` and `attribs` disagree on length — clients fail
    // setDocAText reconciliation on load. Backward-compat fix: if the caller
    // didn't provide an authorId, attribute the insert to a stable system
    // author. ep_post_data and other plugins that want named attribution
    // should still pass an explicit authorId.
    const effectiveAuthorId =
        (ins.length > 0 && !authorId) ? Pad.SYSTEM_AUTHOR_ID : authorId;
    const attribs = effectiveAuthorId
        ? [['author', effectiveAuthorId] as [string, string]]
        : undefined;
    const changeset = makeSplice(orig, start, ndel, ins, attribs, this.pool);
    await this.appendRevision(changeset, effectiveAuthorId);
  }

  /**
   * Replaces the pad's text with new text.
   *
   * @param {string} newText - The pad's new text. If this string does not end with a newline, one
   *     will be automatically appended.
   * @param {string} [authorId] - The author ID of the user that initiated the change, if
   *     applicable.
   */
  async setText(newText: string, authorId = '') {
    await this.spliceText(0, this.text().length, newText, authorId);
  }

  /**
   * Appends text to the pad.
   *
   * @param {string} newText - Text to insert just BEFORE the pad's existing terminating newline.
   * @param {string} [authorId] - The author ID of the user that initiated the change, if
   *     applicable.
   */
  async appendText(newText:string, authorId = '') {
    await this.spliceText(this.text().length - 1, 0, newText, authorId);
  }

  /**
   * Adds a chat message to the pad, including saving it to the database.
   *
   * @param {(ChatMessage|string)} msgOrText - Either a chat message object (recommended) or a
   *     string containing the raw text of the user's chat message (deprecated).
   * @param {?string} [authorId] - The user's author ID. Deprecated; use `msgOrText.authorId`
   *     instead.
   * @param {?number} [time] - Message timestamp (milliseconds since epoch). Deprecated; use
   *     `msgOrText.time` instead.
   */
  async appendChatMessage(msgOrText: string| ChatMessage, authorId = null, time = null) {
    const msg =
          msgOrText instanceof ChatMessage ? msgOrText : new ChatMessage(msgOrText, authorId, time);
    this.chatHead++;
    await Promise.all([
      // Don't save the display name in the database because the user can change it at any time. The
      // `displayName` property will be populated with the current value when the message is read
      // from the database.
      this.db.set(`pad:${this.id}:chat:${this.chatHead}`, {...msg, displayName: undefined}),
      this.saveToDatabase(),
    ]);
  }

  /**
   * @param {number} entryNum - ID of the desired chat message.
   * @returns {?ChatMessage}
   */
  async getChatMessage(entryNum: number) {
    const entry = await this.db.get(`pad:${this.id}:chat:${entryNum}`);
    if (entry == null) return null;
    const message = ChatMessage.fromObject(entry as ChatMessage);
    // The stored text is returned verbatim: HTTP history and native pad exports read through this
    // getter and write the result back on import, so nothing here may rewrite saved data. Bounds are
    // applied where a record is prepared for a client (see handleGetChatMessages()).
    message.displayName = await authorManager.getAuthorName(message.authorId);
    return message;
  }

  /**
   * @param {number} start - ID of the first desired chat message.
   * @param {number} end - ID of the last desired chat message.
   * @returns {ChatMessage[]} Any existing messages with IDs between `start` (inclusive) and `end`
   *     (inclusive), in order. Note: `start` and `end` form a closed interval, not a half-open
   *     interval as is typical in code.
   */
  async getChatMessages(start: number, end: number) {
    const entries =
        await Promise.all(Stream.range(start, end + 1).map(this.getChatMessage.bind(this)));

    // sort out broken chat entries
    // it looks like in happened in the past that the chat head was
    // incremented, but the chat message wasn't added
    return entries.filter((entry) => {
      const pass = (entry != null);
      if (!pass) {
        console.warn(`WARNING: Found broken chat entry in pad ${this.id}`);
      }
      return pass;
    });
  }

  async init(text:string, authorId = '') {
    // try to load the pad
    const value = await this.db.get(`pad:${this.id}`) as Record<string, any> | null;

    // if this pad exists, load it
    if (value != null) {
      Object.assign(this, value);
      if ('pool' in value) this.pool = new AttributePool().fromJsonable(value.pool);
    } else {
      // Auto-generated default content (settings.defaultPadText or whatever a
      // padDefaultContent hook substitutes) is not written by the user who
      // happens to open the pad first, so the text must not carry their author
      // attribute — otherwise the welcome text shows up in the creator's
      // authorship colour (issue #7885). Track whether the text came from the
      // default-content path so its insert op can be attributed to the system
      // author.
      const usedDefaultContent = (text == null);
      if (usedDefaultContent) {
        const context = {pad: this, authorId, type: 'text', content: settings.defaultPadText};
        await hooks.aCallAll('padDefaultContent', context);
        if (context.type !== 'text') throw new Error(`unsupported content type: ${context.type}`);
        text = context.content;
      }
      text = exports.cleanText(text);
      // The author *attribute* applied to the initial text — i.e. what colours
      // it in the editor — is the stable system author when the content is
      // auto-generated default text (#7885), or when non-empty text was
      // supplied without an authorId (internal getPad calls during HTTP API
      // setup, plugin-driven pad creation). The latter keeps the insert op
      // carrying an `author` attribute, mirroring the substitution
      // setText/appendText already do via spliceText.
      const attribAuthorId =
          ((usedDefaultContent || !authorId) && text.length > 0)
            ? Pad.SYSTEM_AUTHOR_ID : authorId;
      const firstAttribs = attribAuthorId
          ? [['author', attribAuthorId] as [string, string]]
          : undefined;
      // The *revision* author (revs:0 meta.author) stays the real creator so
      // pad ownership is preserved: isPadCreator() / the pad-wide settings gate
      // and the deletion token all key off getRevisionAuthor(0). Only when no
      // author was supplied at all do we fall back to the system author, so the
      // initial revision still records a stable, non-empty author.
      const revisionAuthorId =
          authorId || (text.length > 0 ? Pad.SYSTEM_AUTHOR_ID : '');
      const firstChangeset = makeSplice('\n', 0, 0, text, firstAttribs, this.pool);
      await this.appendRevision(firstChangeset, revisionAuthorId);
    }
    this.padSettings = Pad.normalizePadSettings(this.padSettings);
    await hooks.aCallAll('padLoad', {pad: this});
  }

  async copy(destinationID: string, force: boolean) {
    // Reject a destinationID that isn't a valid pad id BEFORE any db write. The
    // copy path writes `pad:${destinationID}...` records directly (bypassing
    // getPad), so a destinationID carrying the ueberdb delimiter `:` would
    // otherwise clobber another pad's internal sub-records and slip past the
    // force=false existence guard. (GHSA-wg58-mhwv-35pq.)
    if (!padManager.isValidPadId(destinationID)) {
      throw new CustomError('destinationID is not a valid padId', 'apierror');
    }

    // Kick everyone from this pad.
    // This was commented due to https://github.com/ether/etherpad-lite/issues/3183.
    // Do we really need to kick everyone out?
    // padMessageHandler.kickSessionsFromPad(sourceID);

    // flush the source pad:
    await this.saveToDatabase();

    // if it's a group pad, let's make sure the group exists.
    const destGroupID = await this.checkIfGroupExistAndReturnIt(destinationID);

    // A pad can't replace itself: forcing would remove its records before they are copied.
    if (destinationID === this.id) {
      throw new CustomError('destinationID is the same as sourceID', 'apierror');
    }

    // if force is true and already exists a Pad with the same id, remove that Pad
    await this.removePadIfForceIsTrueAndAlreadyExist(destinationID, force);

    const copyRecord = async (keySuffix: string) => {
      const val = await this.db.get(`pad:${this.id}${keySuffix}`);
      await db.set(`pad:${destinationID}${keySuffix}`, val);
    };

    const promises = (function* () {
      yield copyRecord('');
      // @ts-ignore
      yield* Stream.range(0, this.head + 1).map((i) => copyRecord(`:revs:${i}`));
      // @ts-ignore
      yield* Stream.range(0, this.chatHead + 1).map((i) => copyRecord(`:chat:${i}`));
      // @ts-ignore
      yield this.copyAuthorInfoToDestinationPad(destinationID);
      if (destGroupID) yield db.setSub(`group:${destGroupID}`, ['pads', destinationID], 1);
    }).call(this);
    for (const p of new Stream(promises).batch(100).buffer(99)) await p;

    // Initialize the new pad (will update the listAllPads cache)
    const dstPad = await padManager.getPad(destinationID, null);

    // let the plugins know the pad was copied
    await hooks.aCallAll('padCopy', {
      get originalPad() {
        pad_utils.warnDeprecated('padCopy originalPad context property is deprecated; use srcPad instead');
        return this.srcPad;
      },
      get destinationID() {
        pad_utils.warnDeprecated(
            'padCopy destinationID context property is deprecated; use dstPad.id instead');
        return this.dstPad.id;
      },
      srcPad: this,
      dstPad,
    });

    return {padID: destinationID};
  }

  async checkIfGroupExistAndReturnIt(destinationID: string) {
    let destGroupID:false|string = false;

    if (destinationID.indexOf('$') >= 0) {
      destGroupID = destinationID.split('$')[0];
      const groupExists = await groupManager.doesGroupExist(destGroupID);

      // group does not exist
      if (!groupExists) {
        throw new CustomError('groupID does not exist for destinationID', 'apierror');
      }
    }
    return destGroupID;
  }

  async removePadIfForceIsTrueAndAlreadyExist(destinationID: string, force: boolean|string) {
    // if the pad exists, we should abort, unless forced.
    const exists = await padManager.doesPadExist(destinationID);

    // allow force to be a string
    if (typeof force === 'string') {
      force = (force.toLowerCase() === 'true');
    } else {
      force = !!force;
    }

    if (exists) {
      if (!force) {
        console.error('erroring out without force');
        throw new CustomError('destinationID already exists', 'apierror');
      }

      // exists and forcing
      const pad = await padManager.getPad(destinationID);
      await pad.remove();
    }
  }

  async copyAuthorInfoToDestinationPad(destinationID: string) {
    // add the new sourcePad to all authors who contributed to the old one
    await Promise.all(this.getAllAuthors().map(
        (authorID) => authorManager.addPad(authorID, destinationID)));
  }

  async copyPadWithoutHistory(destinationID: string, force: string|boolean, authorId = '') {
    // See copy(): reject an invalid destinationID (notably one containing the
    // ueberdb delimiter `:`) before any db write. (GHSA-wg58-mhwv-35pq.)
    if (!padManager.isValidPadId(destinationID)) {
      throw new CustomError('destinationID is not a valid padId', 'apierror');
    }

    // flush the source pad
    await this.saveToDatabase();

    // if it's a group pad, let's make sure the group exists.
    const destGroupID = await this.checkIfGroupExistAndReturnIt(destinationID);

    // See copy(): forcing would remove this pad, with its chat and history, before it is copied.
    if (destinationID === this.id) {
      throw new CustomError('destinationID is the same as sourceID', 'apierror');
    }

    // if force is true and already exists a Pad with the same id, remove that Pad
    await this.removePadIfForceIsTrueAndAlreadyExist(destinationID, force);

    await this.copyAuthorInfoToDestinationPad(destinationID);

    // Group pad? Add it to the group's list
    if (destGroupID) {
      await db.setSub(`group:${destGroupID}`, ['pads', destinationID], 1);
    }

    // initialize the pad with a new line to avoid getting the defaultText
    const dstPad = await padManager.getPad(destinationID, '\n', authorId);
    // Revision 0, which getPad() has just written, refers to attributes by their
    // number in dstPad's pool. So add the source's attributes to that pool rather
    // than replacing it: in the source's pool the same number can be another
    // attribute, and the system author, who writes revision 0 by default, can be
    // missing. Then the copy fails check(), and its .etherpad export can't be
    // imported.
    this.pool.eachAttrib((k: string, v: string) => { dstPad.pool.putAttrib([k, v]); });

    const oldAText = this.atext;

    // The author to attribute inserts to when the historical op lacks
    // one (legacy server-internal flows / .etherpad imports). Caller-
    // supplied authorId wins; otherwise the stable system author.
    // appendRevision now requires every insert to carry an author, so
    // unattributed ops in the source pad would otherwise throw here.
    const replayAuthorId = authorId || Pad.SYSTEM_AUTHOR_ID;

    // based on Changeset.makeSplice
    const assem = new SmartOpAssembler();
    for (const op of opsFromAText(oldAText)) {
      if (op.opcode === '+') {
        // From the source's numbering to the copy's.
        const map = new AttributeMap(dstPad.pool)
            .update(AttributeMap.fromString(op.attribs, this.pool));
        if (!map.get('author')) map.set('author', replayAuthorId);
        op.attribs = map.toString();
      }
      assem.append(op);
    }
    // although we have instantiated the dstPad with '\n', an additional '\n' is
    // added internally, so the pad text on the revision 0 is "\n\n"
    const oldLength = 2;

    // opsFromAText() intentionally omits the source document's final newline,
    // so the ops appended above insert oldAText.text minus its last character.
    // Both of the destination pad's existing newlines would then survive and
    // the copy would come out one newline longer than the source -- growing
    // again on every subsequent copy. Delete one of them so the copy's text
    // matches the source exactly.
    const dropExtraNewline = new Op('-');
    dropExtraNewline.chars = 1;
    dropExtraNewline.lines = 1;
    assem.append(dropExtraNewline);
    assem.endDocument();

    // pack() takes the TOTAL length of the new document, not the delta.
    // Passing the delta (assem.getLengthChange()) produced a changeset whose
    // header disagreed with its own ops, so every pad produced by this
    // function failed checkRep() -- and therefore pad.check(), which is what
    // `cleanup.keepRevisions` runs before it will touch a pad.
    const newLength = oldLength + assem.getLengthChange();
    // The char bank holds only the inserted characters, which is the source
    // text without the final newline that opsFromAText() skipped.
    const newText = oldAText.text.slice(0, -1);

    // create a changeset that removes the previous text and add the newText with
    // all atributes present on the source pad
    const changeset = pack(oldLength, newLength, assem.toString(), newText);
    // Must be awaited: an un-awaited rejection here (an invalid changeset,
    // a failed write) surfaces as an unhandled rejection instead of failing
    // the copy, which is how the length bug above went unnoticed.
    await dstPad.appendRevision(changeset, authorId);

    await hooks.aCallAll('padCopy', {
      get originalPad() {
        pad_utils.warnDeprecated('padCopy originalPad context property is deprecated; use srcPad instead');
        return this.srcPad;
      },
      get destinationID() {
        pad_utils.warnDeprecated(
            'padCopy destinationID context property is deprecated; use dstPad.id instead');
        return this.dstPad.id;
      },
      srcPad: this,
      dstPad,
    });

    return {padID: destinationID};
  }

  async remove() {
    const padID = this.id;
    const p = [];

    // kick everyone from this pad
    padMessageHandler.kickSessionsFromPad(padID);

    // delete all relations - the original code used async.parallel but
    // none of the operations except getting the group depended on callbacks
    // so the database operations here are just started and then left to
    // run to completion

    // is it a group pad? -> delete the entry of this pad in the group
    if (padID.indexOf('$') >= 0) {
      // it is a group pad
      const groupID = padID.substring(0, padID.indexOf('$'));
      const group = await db.get(`group:${groupID}`);

      // remove the pad entry
      delete group.pads[padID];

      // set the new value
      p.push(db.set(`group:${groupID}`, group));
    }

    // remove the readonly entries
    p.push(readOnlyManager.getReadOnlyId(padID).then(async (readonlyID: string) => {
      await db.remove(`readonly2pad:${readonlyID}`);
    }));
    p.push(db.remove(`pad2readonly:${padID}`));

    // Drop any pad retention deletion record for this pad, so an explicit
    // deletion doesn't leave one behind. (The key is written by
    // src/node/utils/PadRetention.ts after the pad is removed.)
    p.push(db.remove(`padRetentionDeleted:${padID}`));

    // delete all chat messages
    // @ts-ignore
    p.push(timesLimit(this.chatHead + 1, 500, async (i: string) => {
      await this.db.remove(`pad:${this.id}:chat:${i}`);
    }));

    // delete all revisions
    // @ts-ignore
    p.push(timesLimit(this.head + 1, 500, async (i: string) => {
      await this.db.remove(`pad:${this.id}:revs:${i}`);
    }));

    // remove pad from all authors who contributed
    this.getAllAuthors().forEach((authorId) => {
      p.push(authorManager.removePad(authorId, padID));
    });

    // delete the pad entry and delete pad from padManager
    p.push(padManager.removePad(padID));
    p.push(padDeletionManager.removeDeletionToken(padID));
    p.push(hooks.aCallAll('padRemove', {
      get padID() {
        pad_utils.warnDeprecated('padRemove padID context property is deprecated; use pad.id instead');
        return this.pad.id;
      },
      pad: this,
    }));
    await Promise.all(p);
  }

  // set in db
  async setPublicStatus(publicStatus: boolean) {
    this.publicStatus = publicStatus;
    await this.saveToDatabase();
  }

  // Returns the newly created saved revision, or undefined if this revision
  // was already saved (so callers can broadcast only genuine additions).
  async addSavedRevision(revNum: string, savedById: string, label: string) {
    // if this revision is already saved, return silently
    for (const i in this.savedRevisions) {
      if (this.savedRevisions[i] && this.savedRevisions[i].revNum === revNum) {
        return;
      }
    }

    // build the saved revision object
    const savedRevision:MapArrayType<any> = {};
    savedRevision.revNum = revNum;
    savedRevision.savedById = savedById;
    savedRevision.label = label || `Revision ${revNum}`;
    savedRevision.timestamp = Date.now();
    savedRevision.id = randomString(10);

    // save this new saved revision
    this.savedRevisions.push(savedRevision);
    await this.saveToDatabase();
    return savedRevision;
  }

  getSavedRevisions() {
    return this.savedRevisions;
  }

  /**
   * Scans `0..head` for revisions that are absent or unusable.
   *
   * `check()` already trips over these, but only as
   * `assert(timestamp != null)` part-way through replaying the history --
   * an assertion about a null timestamp, when what the operator needs to
   * hear is "revision 600 is missing". This reports the gaps directly so
   * callers can say something actionable instead. See #8134.
   *
   * Cheap relative to check(): it reads one sub-field per revision and
   * replays nothing.
   *
   * @param limit Stop after this many gaps. A pad damaged by a failed
   *     cleanup can be missing hundreds of revisions and the operator does
   *     not need them all enumerated.
   * @returns Ascending revision numbers with no usable stored record.
   */
  async findMissingRevisions(limit = 20): Promise<number[]> {
    const missing: number[] = [];
    const revs = Stream.range(0, this.getHeadRevisionNumber() + 1)
        .map(async (r: number) => [r, await this.getRevisionDate(r)])
        .batch(100).buffer(99);
    for await (const [r, timestamp] of revs) {
      // A record that exists but carries no meta.timestamp is just as
      // unreplayable as one that is absent, and fails check() identically.
      if (timestamp == null) {
        missing.push(r);
        if (missing.length >= limit) break;
      }
    }
    return missing;
  }

  /**
   * Asserts that all pad data is consistent. Throws if inconsistent.
   */
  async check() {
    assert(this.id != null);
    assert.equal(typeof this.id, 'string');

    const head = this.getHeadRevisionNumber();
    assert(head != null);
    assert(Number.isInteger(head));
    assert(head >= -1);

    const savedRevisionsList = this.getSavedRevisionsList();
    assert(Array.isArray(savedRevisionsList));
    assert.equal(this.getSavedRevisionsNumber(), savedRevisionsList.length);
    let prevSavedRev = null;
    for (const rev of savedRevisionsList) {
      assert(rev != null);
      assert(Number.isInteger(rev));
      assert(rev >= 0);
      assert(rev <= head);
      assert(prevSavedRev == null || rev > prevSavedRev);
      prevSavedRev = rev;
    }
    const savedRevisions = this.getSavedRevisions();
    assert(Array.isArray(savedRevisions));
    assert.equal(savedRevisions.length, savedRevisionsList.length);
    const savedRevisionsIds = new Set();
    for (const savedRev of savedRevisions) {
      assert(savedRev != null);
      assert.equal(typeof savedRev, 'object');
      assert(savedRevisionsList.includes(savedRev.revNum));
      assert(savedRev.id != null);
      assert.equal(typeof savedRev.id, 'string');
      assert(!savedRevisionsIds.has(savedRev.id));
      savedRevisionsIds.add(savedRev.id);
    }

    const pool = this.apool();
    assert(pool instanceof AttributePool);
    await pool.check();

    const authorIds = new Set();
    pool.eachAttrib((k, v) => {
      if (k === 'author' && v) authorIds.add(v);
    });
    const revs = Stream.range(0, head + 1)
        .map(async (r: number) => {
          const isKeyRev = r === this.getKeyRevisionNumber(r);
          try {
            return await Promise.all([
              r,
              this.getRevisionChangeset(r),
              this.getRevisionAuthor(r),
              this.getRevisionDate(r),
              isKeyRev,
              isKeyRev ? this._getKeyRevisionAText(r) : null,
            ]);
          } catch (err:any) {
            throw addErrorContext(err, `(pad ${this.id} revision ${r})`);
          }
        })
        .batch(100).buffer(99);
    let atext = makeAText('\n');
    for await (const [r, changeset, authorId, timestamp, isKeyRev, keyAText] of revs) {
      try {
        assert(authorId != null);
        assert.equal(typeof authorId, 'string');
        if (authorId) authorIds.add(authorId);
        assert(timestamp != null);
        assert.equal(typeof timestamp, 'number');
        assert(timestamp > 0);
        assert(changeset != null);
        assert.equal(typeof changeset, 'string');
        checkRep(changeset);
        // NOTE: pad.check() intentionally does not invoke
        // _assertInsertOpsCarryAuthor — it runs against historical
        // stored data (including legacy .etherpad files) where some
        // server-internal flows did not previously substitute the
        // system author. The write-time guard in appendRevision is
        // where the invariant is enforced for new content.
        const unpacked = unpack(changeset);
        let text = atext.text;
        for (const op of deserializeOps(unpacked.ops)) {
          if (['=', '-'].includes(op.opcode)) {
            assert(text.length >= op.chars);
            const consumed = text.slice(0, op.chars);
            const nlines = (consumed.match(/\n/g) || []).length;
            assert.equal(op.lines, nlines);
            if (op.lines > 0) assert(consumed.endsWith('\n'));
            text = text.slice(op.chars);
          }
          assert.equal(op.attribs, AttributeMap.fromString(op.attribs, pool).toString());
        }
        atext = applyToAText(changeset, atext, pool);
        if (isKeyRev) assert.deepEqual(keyAText, atext);
      } catch (err:any) {
        throw addErrorContext(err, `(pad ${this.id} revision ${r})`);
      }
    }
    assert.equal(this.text(), atext.text);
    assert.deepEqual(this.atext, atext);
    assert.deepEqual(this.getAllAuthors().sort(), [...authorIds].sort());

    assert(this.chatHead != null);
    assert(Number.isInteger(this.chatHead));
    assert(this.chatHead >= -1);
    const chats = Stream.range(0, this.chatHead + 1)
        .map(async (c: number) => {
          try {
            const msg = await this.getChatMessage(c);
            assert(msg != null);
            assert(msg instanceof ChatMessage);
          } catch (err:any) {
            throw addErrorContext(err, `(pad ${this.id} chat message ${c})`);
          }
        })
        .batch(100).buffer(99);
    for (const p of chats) await p;

    await hooks.aCallAll('padCheck', {pad: this});
  }
}
exports.Pad = Pad;
