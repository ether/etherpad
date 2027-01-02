import {expect, it, vi} from 'vitest';
import AttributePool from '../../../static/js/AttributePool';
import {makeAText} from '../../../static/js/Changeset';
import {makeChangesetTracker} from '../../../static/js/changesettracker';

it('gives the editor base text with local attribute IDs', () => {
  const local = new AttributePool();
  local.putAttrib(['italic', 'true']);
  const wire = new AttributePool();
  wire.putAttrib(['bold', 'true']);
  const text = makeAText('x\n', '*0+1|1+1');
  const callbacks = {setDocumentAttributedText: vi.fn()};
  const tracker = makeChangesetTracker({}, local, {
    withCallbacks: (_name: string, run: (cb: typeof callbacks) => void) => run(callbacks),
  });

  tracker.setBaseAttributedText(text, wire.toJsonable());

  expect(callbacks.setDocumentAttributedText).toHaveBeenCalledWith(makeAText('x\n', '*1+1|1+1'));
  expect(local.getAttrib(1)).toEqual(['bold', 'true']);
  expect(text.attribs).toBe('*0+1|1+1');
});
