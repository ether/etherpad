import { useEffect } from 'react';
import { useStore } from '../../store/store';
import { ensureFocusTargetExists } from './fillableSettings';

type Props = {
  /**
   * Settings key to scroll to, focus and briefly highlight. A dotted value
   * (`mail.host`) addresses a nested leaf under an object section.
   */
  target: string;
};

// Class added to the row while it is highlighted; see .settings-row--highlight
// in App.css. Removed again after a couple of seconds.
const HIGHLIGHT_CLASS = 'settings-row--highlight';
const HIGHLIGHT_MS = 2500;
// The row only exists once the settings text has been parsed and rendered, which
// can be a tick later than this component mounts (the settings arrive over a
// socket). Poll for it instead of guessing at a delay.
const POLL_MS = 50;
const POLL_TRIES = 100;

/**
 * Makes `/settings?focus=<key>` land on the right field.
 *
 * Two things stand in the way: the settings.json of an existing install may not
 * contain the key at all (it predates the setting), and the row may not be in
 * the DOM yet. The first is fixed by adding `"key": null` to the editor buffer —
 * unsaved until the admin presses Save — which makes the ordinary row render.
 */
export const FocusTarget = ({ target }: Props) => {
  const rawText = useStore((s) => s.settings);

  // Add a missing key (or nested leaf) so there is something to focus. Only
  // for settings the form knows how to fill in; anything else is left alone.
  useEffect(() => {
    const current = useStore.getState().settings;
    if (typeof current !== 'string' || current.trim() === '') return;
    const next = ensureFocusTargetExists(current, target);
    if (next !== current) useStore.getState().setSettings(next);
  }, [target, rawText]);

  useEffect(() => {
    let poll: ReturnType<typeof setTimeout> | undefined;
    let unhighlight: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const tryFocus = () => {
      const row = document.getElementById(`settings-row-${target}`);
      const input = row?.querySelector('input, textarea') as HTMLElement | null;
      if (row && input) {
        row.scrollIntoView({ block: 'center' });
        input.focus();
        row.classList.add(HIGHLIGHT_CLASS);
        unhighlight = setTimeout(
            () => row.classList.remove(HIGHLIGHT_CLASS), HIGHLIGHT_MS);
        return;
      }
      if (++tries < POLL_TRIES) poll = setTimeout(tryFocus, POLL_MS);
    };
    tryFocus();
    return () => {
      if (poll !== undefined) clearTimeout(poll);
      if (unhighlight !== undefined) clearTimeout(unhighlight);
    };
  }, [target, rawText]);

  return null;
};
