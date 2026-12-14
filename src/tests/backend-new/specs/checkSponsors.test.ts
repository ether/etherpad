'use strict';

import {describe, it, expect} from 'vitest';
import {
  parseSponsorsSection, removeEntries, checkSponsors, BLOCK_START, BLOCK_END, EMPTY_TEXT,
} from '../../../../bin/checkSponsors';

const readme = (listings: string[]) => `# Etherpad

## Sponsors

This section lists paid adverts.

There are no listings yet.

${BLOCK_START}
${listings.join('\n')}
${BLOCK_END}

## Get in touch

Join us.
`;

const entry = (login: string) => `- [Acme](https://acme.example) hosts Etherpad. <!-- sponsor: ${login} -->`;

// A fake fetch that answers with the given isSponsoredBy values per login.
const fakeFetch = (answers: Record<string, boolean | 'notfound' | 'error'>): typeof fetch =>
  (async (_url: string, init?: RequestInit) => {
    const {login} = JSON.parse(String(init?.body)).variables;
    const a = answers[login];
    if (a === undefined) throw new Error(`unexpected login ${login}`);
    if (a === 'notfound') {
      return {
        ok: true,
        json: async () => ({data: {organization: null}, errors: [{type: 'NOT_FOUND'}]}),
      } as unknown as Response;
    }
    if (a === 'error') {
      return {
        ok: true,
        json: async () => ({errors: [{type: 'SERVER_ERROR', message: 'boom'}]}),
      } as unknown as Response;
    }
    return {ok: true, json: async () => ({data: {organization: {isSponsoredBy: a}}})} as unknown as Response;
  }) as typeof fetch;

describe('parseSponsorsSection', () => {
  it('reads the entries of the block', () => {
    const r = parseSponsorsSection(readme([entry('acme'), entry('globex')]));
    expect(r.entries.map((e) => e.login)).toEqual(['acme', 'globex']);
    expect(r.problems).toEqual([]);
  });

  it('accepts an empty block', () => {
    const r = parseSponsorsSection(readme([]));
    expect(r.entries).toEqual([]);
    expect(r.problems).toEqual([]);
  });

  it('throws when the section or the block is missing', () => {
    expect(() => parseSponsorsSection('# Etherpad\n')).toThrow(/no "## Sponsors" section/);
    expect(() => parseSponsorsSection('## Sponsors\n\ntext\n')).toThrow(/no sponsors block/);
  });

  // Case 1: listing shapes that are not a bullet with a marker.
  it('reports an HTML badge instead of skipping it', () => {
    const r = parseSponsorsSection(readme([
      '<a href="https://b.example"><picture><img alt="B" src="https://b.example/b.svg"></picture></a>',
    ]));
    expect(r.entries).toEqual([]);
    expect(r.problems).toHaveLength(1);
  });

  it('reports a plain sentence with a link instead of skipping it', () => {
    const r = parseSponsorsSection(readme(['[B](https://b.example) runs Etherpad for you.']));
    expect(r.problems).toHaveLength(1);
  });

  it('reports raw HTML outside the block', () => {
    const text = readme([entry('acme')]).replace(
        'There are no listings yet.',
        '![Badge](https://b.example/b.svg)');
    expect(parseSponsorsSection(text).problems).toHaveLength(1);
  });

  it('reports a correct entry standing outside the block', async () => {
    const text = readme([]).replace(
        'There are no listings yet.',
        '- [B](https://b.example) hosts Etherpad. <!-- sponsor: bexample -->');
    const r = parseSponsorsSection(text);
    expect(r.entries).toEqual([]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/outside the sponsors block/);
    // The run fails instead of saying "nothing to remove".
    await expect(checkSponsors({
      readme: text, token: 't', dryRun: true, fetchImpl: fakeFetch({}),
    })).rejects.toThrow(/outside the sponsors block/);
  });

  it('reports a bullet with a link outside the block', () => {
    const text = readme([]).replace(
        'There are no listings yet.', '- [B](https://b.example) hosts Etherpad.');
    expect(parseSponsorsSection(text).problems).toHaveLength(1);
  });

  it('reports a badge inside the block instead of accepting it', () => {
    const r = parseSponsorsSection(readme([
      '- <img src="https://b.example/b.svg"> <!-- sponsor: acme -->',
    ]));
    expect(r.entries).toEqual([]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/no badge or image/);
  });

  it('reports a plus bullet with a link outside the block', () => {
    const text = readme([]).replace(
        'There are no listings yet.', '+ [B](https://b.example) hosts Etherpad.');
    expect(parseSponsorsSection(text).problems).toHaveLength(1);
  });

  it('reports raw HTML outside the block that is not a bullet', () => {
    const text = readme([]).replace(
        'There are no listings yet.', '<a href="https://b.example">B</a>');
    expect(parseSponsorsSection(text).problems).toHaveLength(1);
  });

  // Case 2: one entry per line only.
  it('reports two entries sharing a line', () => {
    const r = parseSponsorsSection(readme([
      `${entry('acme')} and ${entry('globex')}`,
    ]));
    expect(r.entries).toEqual([]);
    expect(r.problems).toHaveLength(1);
  });

  // Case 7: no wrapping, so a marker on a second line is reported.
  it('reports an entry wrapped over a second line', () => {
    const r = parseSponsorsSection(readme([
      '- [Acme](https://acme.example) hosts',
      '  Etherpad. <!-- sponsor: acme -->',
    ]));
    expect(r.entries).toEqual([]);
    expect(r.problems).toHaveLength(2);
  });

  it('reports a marker with no readable account', () => {
    const r = parseSponsorsSection(readme(['- [Acme](https://acme.example) <!-- sponsor: not a login! -->']));
    expect(r.problems).toHaveLength(1);
  });
});

describe('removeEntries', () => {
  it('removes whole lines and keeps everything else byte for byte', () => {
    const text = readme([entry('acme'), entry('globex')]);
    const parsed = parseSponsorsSection(text);
    const stale = parsed.entries.filter((e) => e.login === 'acme');
    expect(removeEntries(text, stale)).toBe(readme([entry('globex')]));
  });

  it('puts the empty-state line back when the last listing goes', async () => {
    const text = readme([entry('acme')]).replace('There are no listings yet.\n\n', '');
    const res = await checkSponsors({
      token: 't', dryRun: false, log: () => {},
      readme: text, fetchImpl: fakeFetch({acme: false}),
    });
    // The empty-state line is back and nothing else moved.
    expect(res.newReadme).toBe([
      '# Etherpad', '', '## Sponsors', '', 'This section lists paid adverts.', '',
      EMPTY_TEXT, '', BLOCK_START, BLOCK_END, '', '## Get in touch', '', 'Join us.', '',
    ].join('\n'));
    expect(parseSponsorsSection(res.newReadme).problems).toEqual([]);
  });

  it('leaves the rest of a line untouched when only one entry stood on it', () => {
    // Not possible any more: such a line is reported, never removed.
    const text = readme([`${entry('acme')} and ${entry('globex')}`]);
    expect(parseSponsorsSection(text).problems).toHaveLength(1);
  });
});

describe('checkSponsors', () => {
  const base = {token: 't', dryRun: false, log: () => {}};

  it('removes the entries of accounts that stopped sponsoring', async () => {
    const res = await checkSponsors({
      ...base,
      readme: readme([entry('acme'), entry('globex')]),
      fetchImpl: fakeFetch({acme: false, globex: true}),
    });
    expect(res.removed.map((e) => e.login)).toEqual(['acme']);
    expect(res.newReadme).toBe(readme([entry('globex')]));
  });

  it('changes nothing when everyone still sponsors', async () => {
    const text = readme([entry('acme')]);
    const res = await checkSponsors({...base, readme: text, fetchImpl: fakeFetch({acme: true})});
    expect(res.newReadme).toBe(text);
  });

  it('still reads the kept entry on the next run', async () => {
    // Case 2 regression: after a removal the surviving entry must be found again.
    const first = await checkSponsors({
      ...base,
      readme: readme([entry('acme'), entry('globex')]),
      fetchImpl: fakeFetch({acme: false, globex: true}),
    });
    const parsed = parseSponsorsSection(first.newReadme);
    expect(parsed.entries.map((e) => e.login)).toEqual(['globex']);
    expect(parsed.problems).toEqual([]);
    const second = await checkSponsors({
      ...base,
      readme: first.newReadme,
      fetchImpl: fakeFetch({globex: false}),
    });
    expect(second.removed.map((e) => e.login)).toEqual(['globex']);
  });

  it('fails and removes nothing when GitHub cannot be reached', async () => {
    await expect(checkSponsors({
      ...base,
      readme: readme([entry('acme')]),
      fetchImpl: (async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch,
    })).rejects.toThrow(/network down/);
  });

  it('fails on an HTTP error', async () => {
    await expect(checkSponsors({
      ...base,
      readme: readme([entry('acme')]),
      fetchImpl: (async () => ({ok: false, status: 503}) as unknown as Response) as typeof fetch,
    })).rejects.toThrow(/HTTP 503/);
  });

  it('names the account that no longer exists', async () => {
    await expect(checkSponsors({
      ...base,
      readme: readme([entry('gone')]),
      fetchImpl: fakeFetch({gone: 'notfound'}),
    })).rejects.toThrow(/@gone does not exist/);
  });

  it('fails on an error answer and on an unexpected answer', async () => {
    await expect(checkSponsors({
      ...base,
      readme: readme([entry('acme')]),
      fetchImpl: fakeFetch({acme: 'error'}),
    })).rejects.toThrow(/boom/);
    await expect(checkSponsors({
      ...base,
      readme: readme([entry('acme')]),
      fetchImpl: (async () => ({
        ok: true, json: async () => ({data: {organization: {isSponsoredBy: 'yes'}}}),
      }) as unknown as Response) as typeof fetch,
    })).rejects.toThrow(/Unexpected GitHub answer/);
  });

  it('refuses to run when a listing has no readable account', async () => {
    let called = false;
    await expect(checkSponsors({
      ...base,
      readme: readme(['- [Acme](https://acme.example)']),
      fetchImpl: (async () => {
        called = true;
        return {ok: true, json: async () => ({data: {organization: {isSponsoredBy: false}}})} as unknown as Response;
      }) as typeof fetch,
    })).rejects.toThrow(/cannot read/);
    expect(called).toBe(false);
  });

  it('passes the login as a variable, never into the query', async () => {
    let body = '';
    await checkSponsors({
      ...base,
      readme: readme([entry('acme')]),
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        body = String(init?.body);
        return {ok: true, json: async () => ({data: {organization: {isSponsoredBy: true}}})} as unknown as Response;
      }) as typeof fetch,
    });
    const sent = JSON.parse(body);
    expect(sent.variables.login).toBe('acme');
    expect(sent.query).not.toContain('acme');
  });
});
