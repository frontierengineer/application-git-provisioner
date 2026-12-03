import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ActionContext, DeckPanel, OpenRequest } from '../../application';
import { registration } from '../surface.ts';

type Answer =
  | { ok: true; value: { instanceId: string; targetId: string; created: boolean } }
  | { ok: false; unavailable: true; message: string }
  | { ok: false; retriable: boolean; message: string };

const done: Answer = { ok: true, value: { instanceId: 'i-opened', targetId: 't-1', created: true } };
const unavailable: Answer = { ok: false, unavailable: true, message: 'This Deck has no Target for Changes to open in.' };

function review(held: readonly DeckPanel[] | null, answers: Record<string, Answer>) {
  const opened: string[] = [];
  const context = {
    panels: {
      inDeck: async () => (held === null ? unavailable : { ok: true as const, value: held }),
      open: async (panelId: string, request: OpenRequest) => {
        assert.deepEqual(request, { key: 'changes' }, 'Changes opens on one key, with no values and no title');
        opened.push(panelId);
        return answers[panelId] ?? done;
      },
    },
  } as unknown as ActionContext;
  return { opened, run: () => registration.actions['review-changes'].run(context) };
}

const panel = (panelId: string, targetId = 't-1', key = 'changes'): DeckPanel => ({ instanceId: `i-${panelId}`, panelId, values: {}, front: false, key, title: 'Changes', targetId, targetMode: targetId === '' ? '' : 'multi' });

test('Review changes opens the wide panel on one key, so a target brings forward the one it holds rather than gaining another', async () => {
  const empty = review([], {});
  assert.equal(await empty.run(), undefined);
  assert.deepEqual(empty.opened, ['changes']);
  const both = review([panel('changes-compact'), panel('changes')], {});
  assert.equal(await both.run(), undefined);
  assert.deepEqual(both.opened, ['changes']);
});

test('a target that holds only the compact panel brings that forward, rather than gaining a wide one', async () => {
  const compact = review([panel('changes-compact')], {});
  assert.equal(await compact.run(), undefined);
  assert.deepEqual(compact.opened, ['changes-compact']);
  const placed = review([panel('changes-compact', '', '')], {});
  assert.equal(await placed.run(), undefined);
  assert.deepEqual(placed.opened, ['changes'], 'a compact panel a person placed outside every target is not what opens');
});

test('where the surface cannot show the wide panel it opens the compact one, and where nothing can open it answers why', async () => {
  const narrow = review([], { changes: unavailable });
  assert.equal(await narrow.run(), undefined);
  assert.deepEqual(narrow.opened, ['changes', 'changes-compact']);
  const nowhere = review(null, { changes: unavailable, 'changes-compact': unavailable });
  assert.deepEqual(await nowhere.run(), unavailable, 'a deck with no target says so');
  assert.deepEqual(nowhere.opened, ['changes', 'changes-compact']);
});

test('a failure to open is answered, and the compact panel is not tried after one', async () => {
  const failure: Answer = { ok: false, retriable: true, message: 'the deck could not be kept' };
  const failed = review([], { changes: failure });
  assert.deepEqual(await failed.run(), failure);
  assert.deepEqual(failed.opened, ['changes']);
  const compact = review([panel('changes-compact')], { 'changes-compact': failure });
  assert.deepEqual(await compact.run(), failure);
  assert.deepEqual(compact.opened, ['changes-compact']);
});
