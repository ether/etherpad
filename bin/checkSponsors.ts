'use strict';
/*
 * Checks the Sponsors section of README.md against GitHub Sponsors and removes
 * entries for accounts that no longer sponsor the "ether" organisation.
 *
 * Usage: node --import tsx checkSponsors.ts [--dry-run] [path-to-README.md]
 *
 * Reads GITHUB_TOKEN (or GH_TOKEN) from the environment. Any problem talking to
 * GitHub, or any listing in an unexpected shape, fails the run and changes
 * nothing.
 */
import process from 'node:process';
import fs from 'node:fs/promises';
import path from 'node:path';

const ORG = 'ether';
// The block that holds the listings. Everything between these two lines must be
// one entry per line, so the check never has to guess what a listing looks like.
export const BLOCK_START = '<!-- sponsors:start -->';
export const BLOCK_END = '<!-- sponsors:end -->';
// One entry per line: a bullet whose last thing on the line is the marker with
// the sponsor's GitHub account. A GitHub login is at most 39 chars of letters,
// digits and single hyphens.
const ENTRY_RE =
    /^- .*<!--\s*sponsor:\s*([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\s*-->$/;
// A line may hold at most one marker, so two entries can never share a line.
const MARKER_RE = /<!--\s*sponsor:/;
const MARKER_FULL_RE = /<!--\s*sponsor:[^>]*-->/g;
// An entry is plain text and a link; a badge or an image is not one.
const BADGE_IN_ENTRY_RE = /!\[|<\/?[a-zA-Z!]/;
// A listing shape that may not stand outside the block: raw HTML (a badge, an
// image, a link wrapped around something), a standalone image, or a bullet with
// a link. Such a line anywhere in the section is reported.
const LISTING_OUTSIDE_RE = /<\/?[a-zA-Z!][^>]*>|!\[|^\s*[-*+]\s+.*\]\(/i;
// The line that stands in while the block is empty.
export const EMPTY_TEXT = 'There are no listings yet.';

export interface SponsorEntry {
  // The sponsor's GitHub account.
  login: string;
  // The line the entry stands on.
  line: number;
}

export interface ParseResult {
  entries: SponsorEntry[];
  // Lines that look wrong: a listing without a readable account, or raw HTML
  // where a listing may not stand. They are reported, never skipped quietly.
  problems: string[];
}

export const parseSponsorsSection = (readme: string): ParseResult => {
  const lines = readme.split('\n');
  const heading = lines.findIndex((l) => l.trim() === '## Sponsors');
  if (heading === -1) throw new Error('README.md has no "## Sponsors" section');
  let end = lines.length;
  for (let i = heading + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) {
      end = i;
      break;
    }
  }
  const start = lines.findIndex((l, i) => i > heading && i < end && l.trim() === BLOCK_START);
  const stop = lines.findIndex((l, i) => i > start && i < end && l.trim() === BLOCK_END);
  if (start === -1 || stop === -1) {
    throw new Error(`README.md has no sponsors block between "${BLOCK_START}" and "${BLOCK_END}"`);
  }
  const entries: SponsorEntry[] = [];
  const problems: string[] = [];
  for (let i = heading + 1; i < end; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === BLOCK_START || trimmed === BLOCK_END) continue;
    if (i >= start && i <= stop) {
      if (trimmed === '') continue;
      const markers = line.split(MARKER_RE).length - 1;
      const m = (markers === 1 ? ENTRY_RE.exec(line) : null);
      if (!m) {
        problems.push(`line ${i + 1}: not a sponsor entry "- ... <!-- sponsor: LOGIN -->": ${trimmed}`);
      } else if (BADGE_IN_ENTRY_RE.test(line.replace(MARKER_FULL_RE, ''))) {
        problems.push(`line ${i + 1}: a sponsor entry holds no badge or image: ${trimmed}`);
      } else {
        entries.push({login: m[1], line: i});
      }
      continue;
    }
    // A marker outside the block means the entry was put in the wrong place: it
    // would never be checked, so it fails the run instead.
    if (line.match(MARKER_RE)) {
      problems.push(
          `line ${i + 1}: sponsor marker outside the sponsors block, move the entry between ` +
          `"${BLOCK_START}" and "${BLOCK_END}": ${trimmed}`);
    } else if (LISTING_OUTSIDE_RE.test(line.trim())) {
      problems.push(`line ${i + 1}: a listing outside the sponsors block: ${trimmed}`);
    }
  }
  return {entries, problems};
};

// Removes exactly the given entries, whole lines. Everything else stays byte
// for byte the same.
export const removeEntries = (readme: string, stale: SponsorEntry[]): string => {
  const doomed = new Set(stale.map((e) => e.line));
  const lines = readme.split('\n').filter((_, i) => !doomed.has(i));
  // When the last listing goes, readers get the empty-state line back.
  const start = lines.findIndex((l) => l.trim() === BLOCK_START);
  const stop = lines.findIndex((l, i) => i > start && l.trim() === BLOCK_END);
  const left = lines.some((l, i) => i > start && i < stop && MARKER_RE.test(l));
  if (!left && start !== -1 && !lines.includes(EMPTY_TEXT)) {
    lines.splice(start, 0, EMPTY_TEXT, '');
  }
  return lines.join('\n');
};

interface GraphQLAnswer {
  data?: {organization: {isSponsoredBy: boolean} | null};
  errors?: Array<{type?: string; message?: string}>;
}

export interface CheckOptions {
  readme: string;
  token: string;
  dryRun: boolean;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

export interface CheckResult {
  removed: SponsorEntry[];
  kept: SponsorEntry[];
  newReadme: string;
}

export const checkSponsors = async (opts: CheckOptions): Promise<CheckResult> => {
  const doFetch = opts.fetchImpl ?? fetch;
  const log = opts.log ?? ((msg: string) => console.log(msg));
  const parsed = parseSponsorsSection(opts.readme);
  if (parsed.problems.length > 0) {
    throw new Error(
        `Sponsors section has ${parsed.problems.length} line(s) the check cannot read:\n` +
        `${parsed.problems.join('\n')}`);
  }

  const query = `query($login: String!) {
    organization(login: "${ORG}") {
      isSponsoredBy(accountLogin: $login)
    }
  }`;

  const stale: SponsorEntry[] = [];
  const kept: SponsorEntry[] = [];
  for (const entry of parsed.entries) {
    // The login goes in as a GraphQL variable, never interpolated into the query.
    const res = await doFetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: {
        'Authorization': `bearer ${opts.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({query, variables: {login: entry.login}}),
    });
    if (!res.ok) {
      throw new Error(`GitHub answered HTTP ${res.status} for @${entry.login}; nothing removed`);
    }
    const answer = (await res.json()) as GraphQLAnswer;
    if (answer.errors && answer.errors.length > 0) {
      const type = answer.errors[0].type;
      if (type === 'NOT_FOUND' && !answer.data?.organization) {
        throw new Error(
            `GitHub says the account @${entry.login} does not exist; it was not removed. ` +
            'Fix the entry by hand.');
      }
      throw new Error(
          `GitHub returned an error for @${entry.login}: ` +
          `${answer.errors.map((e) => e.message ?? e.type).join('; ')}; nothing removed`);
    }
    const sponsored = answer.data?.organization?.isSponsoredBy;
    if (typeof sponsored !== 'boolean') {
      throw new Error(`Unexpected GitHub answer for @${entry.login}; nothing removed`);
    }
    if (sponsored) kept.push(entry);
    else stale.push(entry);
  }

  const newReadme = stale.length === 0 ? opts.readme : removeEntries(opts.readme, stale);
  const readmeLines = opts.readme.split('\n');
  for (const e of stale) log(`Not sponsoring anymore: ${readmeLines[e.line].trim()}`);
  if (stale.length === 0) log('All listed sponsors still sponsor; nothing to remove.');
  else if (opts.dryRun) log(`Dry run: would remove ${stale.length} entr(y/ies).`);
  else log(`Removed ${stale.length} entr(y/ies).`);
  return {removed: stale, kept, newReadme};
};

const main = async () => {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const readmePath = path.resolve(args.find((a) => !a.startsWith('--')) ??
      path.join(__dirname, '..', 'README.md'));
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? '';
  if (!token) throw new Error('Set GITHUB_TOKEN (or GH_TOKEN) in the environment');
  const readme = await fs.readFile(readmePath, 'utf8');
  const result = await checkSponsors({readme, token, dryRun});
  if (!dryRun && result.removed.length > 0) {
    await fs.writeFile(readmePath, result.newReadme, 'utf8');
  }
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
