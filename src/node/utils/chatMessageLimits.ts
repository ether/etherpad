'use strict';

/**
 * A CHAT_MESSAGE is stored on the pad, rebroadcast to every connected client and replayed to every
 * later visitor through GET_CHAT_MESSAGES, so the shape of the record matters: clients read `text`
 * as a string and pass the whole history through string-only rendering code.
 *
 * These helpers describe the bounds applied to a client-supplied chat message so that stored data
 * stays consistent with what the client expects to read back. They deliberately do NOT trim or
 * otherwise rewrite ordinary text: a message within the limits is stored exactly as sent.
 */

/** Maximum length, in Unicode code points, of a chat message's text. */
const MAX_CHAT_MESSAGE_TEXT_LENGTH = 10_000;

/** Maximum serialized size, in bytes, of a client-supplied `customMetadata` value. */
const MAX_CHAT_MESSAGE_METADATA_BYTES = 4096;

/**
 * Returns the chat text to store for a client-supplied value: `null` when the value is not a string
 * (callers decide whether to reject it or substitute an empty string), and the value truncated to
 * MAX_CHAT_MESSAGE_TEXT_LENGTH code points otherwise. Safe to call on values read from the database,
 * which may predate these limits.
 *
 * Slicing by UTF-16 units first keeps Array.from() from walking a huge string, then cutting on code
 * points keeps a surrogate pair from being split (same approach as AuthorManager.sanitizeAuthorName).
 */
const sanitizeChatMessageText = (text: unknown): string|null => {
  if (typeof text !== 'string') return null;
  if (text.length <= MAX_CHAT_MESSAGE_TEXT_LENGTH) return text;
  // One extra UTF-16 unit so a code point straddling the cut is counted, then cut on code points.
  const cps = Array.from(text.slice(0, MAX_CHAT_MESSAGE_TEXT_LENGTH * 2 + 1));
  return cps.slice(0, MAX_CHAT_MESSAGE_TEXT_LENGTH).join('');
};

/**
 * Validates a client-supplied `customMetadata` value. Plugins set this property through the
 * chatNewMessage hook, so it is kept, but it is bounded so that a stored record stays small and
 * predictable. Returns the value unchanged when it serializes to no more than
 * MAX_CHAT_MESSAGE_METADATA_BYTES, and undefined otherwise (the caller drops the property).
 */
const sanitizeChatMessageCustomMetadata = (metadata: unknown): any => {
  if (metadata === undefined) return undefined;
  let json: string;
  try {
    json = JSON.stringify(metadata);
  } catch {
    // Not serializable (shouldn't happen for parsed JSON): treat it as unusable.
    return undefined;
  }
  if (json == null) return undefined; // e.g. undefined, a function or a symbol
  // Compare the cheap character count first so a megabyte-sized value is never measured twice.
  if (json.length > MAX_CHAT_MESSAGE_METADATA_BYTES) return undefined;
  if (Buffer.byteLength(json, 'utf8') > MAX_CHAT_MESSAGE_METADATA_BYTES) return undefined;
  return metadata;
};

exports.MAX_CHAT_MESSAGE_TEXT_LENGTH = MAX_CHAT_MESSAGE_TEXT_LENGTH;
exports.MAX_CHAT_MESSAGE_METADATA_BYTES = MAX_CHAT_MESSAGE_METADATA_BYTES;
exports.sanitizeChatMessageText = sanitizeChatMessageText;
exports.sanitizeChatMessageCustomMetadata = sanitizeChatMessageCustomMetadata;
