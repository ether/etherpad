// admin/src/components/settings/jsoncEdit.ts
import { applyEdits, findNodeAtLocation, modify, parseTree, type JSONPath } from 'jsonc-parser';

const FORMATTING = {
  formattingOptions: { tabSize: 2, insertSpaces: true, eol: '\n' as const },
};

/**
 * Write `value` at `path`, leaving comments and the rest of the file alone.
 *
 * A path that does not exist yet is *added* (jsonc-parser inserts the property
 * after the last one, reusing the file's indentation), which is what makes it
 * possible to fill in a setting an older settings.json never had — see
 * fillableSettings.ts. Passing null writes `"key": null`, i.e. clears it.
 */
export const editJsonc = (text: string, path: JSONPath, value: unknown): string => {
  const edits = modify(text, path, value, FORMATTING);
  return edits.length === 0 ? text : applyEdits(text, edits);
};

/** Whether the top-level object already has `key`. */
export const hasTopLevelKey = (text: string, key: string): boolean => {
  const tree = parseTree(text, [], { allowTrailingComma: true });
  if (!tree || tree.type !== 'object') return false;
  return (tree.children ?? []).some((prop) => {
    const k = prop.type === 'property' ? prop.children?.[0] : undefined;
    return k?.type === 'string' && String(k.value) === key;
  });
};

/** Whether `path` exists in the document (top-level or nested). */
export const hasJsoncPath = (text: string, path: JSONPath): boolean => {
  const tree = parseTree(text, [], { allowTrailingComma: true });
  if (!tree) return false;
  return findNodeAtLocation(tree, path) !== undefined;
};

/** The node at `path`, or undefined when it (or an ancestor) is absent. */
export const jsoncNodeAtPath = (text: string, path: JSONPath) => {
  const tree = parseTree(text, [], { allowTrailingComma: true });
  if (!tree) return undefined;
  return findNodeAtLocation(tree, path);
};
