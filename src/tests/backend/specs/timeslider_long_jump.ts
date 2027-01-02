'use strict';

import {strict as assert} from 'assert';
import {closeTimeslider, openTimeslider} from '../timeslider';

const pool = {numToAttrib: {}, nextNum: 0};
const b36 = (n: number) => n.toString(36);

// In these pads, revision N has the letter "a" N times.
const open = (head: number) => openTimeslider({
  rev: head,
  time: 0,
  apool: pool,
  initialAttributedText: {text: `${'a'.repeat(head)}\n`, attribs: `+${b36(head)}|1+1`},
  historicalAuthorData: {},
}, ({start, granularity}) => {
  // The same revisions as getChangesetInfo() in PadMessageHandler.ts.
  const end = Math.min(start + 100 * granularity, head + 1);
  const actualEndNum = Math.floor(end / granularity) * granularity;
  const forwardsChangesets: string[] = [];
  const backwardsChangesets: string[] = [];
  const timeDeltas: number[] = [];
  for (let r = start; r < actualEndNum; r += granularity) {
    const from = Math.max(r - 1, 0);
    const to = r + granularity - 1;
    const n = b36(to - from);
    forwardsChangesets.push(to > from ? `Z:${b36(from + 1)}>${n}+${n}$${'a'.repeat(to - from)}` : 'Z:1>0$');
    backwardsChangesets.push(to > from ? `Z:${b36(to + 1)}<${n}-${n}$` : 'Z:1>0$');
    timeDeltas.push(to - from);
  }
  return {start, granularity, actualEndNum, forwardsChangesets, backwardsChangesets, timeDeltas, apool: pool};
});

describe(__filename, function () {
  after(function () { closeTimeslider(); });

  for (const [from, to] of [[900, 5], [1900, 5], [3050, 500], [9999, 1], [35000, 5000]]) {
    it(`shows revision ${to} after a jump from ${from}, and back`, async function () {
      this.timeout(20000);
      const timeslider = open(from);
      const shown = () => timeslider.lines()[0].textContent!.length;
      assert.equal(shown(), from);
      await timeslider.goTo(to);
      assert.equal(shown(), to);
      await timeslider.goTo(from);
      assert.equal(shown(), from);
    });
  }
});
