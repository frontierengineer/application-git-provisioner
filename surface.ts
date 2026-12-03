import type { ActionContext, SurfaceRegistration } from '../application';
import { mountChanges } from './src/view/changes.ts';

const WIDE = 'changes';
const COMPACT = 'changes-compact';

// What Changes is opened on: one thing, so a target never holds it twice.
const KEY = 'changes';

// Opens Changes in a target of the deck shown: the wide panel, or the compact
// one where the surface cannot show the wide one. A target that already holds
// only the compact one brings that forward rather than gaining a wide one.
// Where nothing can open, such as a deck with no target, the answer says why.
async function reviewChanges(context: ActionContext) {
  const held = await context.panels.inDeck();
  const opened = held.ok ? held.value.filter(({ key, targetId }) => key === KEY && targetId !== '') : [];
  const compactOnly = opened.some(({ panelId }) => panelId === COMPACT) && !opened.some(({ panelId }) => panelId === WIDE);
  if (!compactOnly) {
    const wide = await context.panels.open(WIDE, { key: KEY });
    if (wide.ok) return undefined;
    if (!wide.unavailable) return wide;
  }
  const compact = await context.panels.open(COMPACT, { key: KEY });
  return compact.ok ? undefined : compact;
}

export const registration = {
  panels: {
    [WIDE]: { mount: (context) => mountChanges(context, 'wide') },
    [COMPACT]: { mount: (context) => mountChanges(context, 'compact') },
  },
  actions: { 'review-changes': { run: (context) => reviewChanges(context) } },
} satisfies SurfaceRegistration;
