import assert from 'node:assert/strict';
import test from 'node:test';
import { state, attentionFirst, availableStatuses, editedDraftId, folderCounts, matchesStatus, groupSwarm, sideChatsBySource, threadOrders } from '../lib/status.ts';

test('only a changed, nonempty sent-message edit marks its thread as a draft', () => {
  const edit = { scope: { kind: 'thread', threadId: 't' }, key: 'sent-message:t:1', text: 'new', isEmpty: false };
  assert.equal(editedDraftId(edit, 'old'), 't');
  assert.equal(editedDraftId(edit, 'new'), null);
  assert.equal(editedDraftId({ ...edit, text: '', isEmpty: true }, 'old'), null);
  assert.equal(editedDraftId({ ...edit, key: 'thread:t' }, 'old'), null);
});

test('Swarm groups through hidden side forks and nested workers without losing orphans', () => {
  const main = { id: 'main' };
  const side = { id: 'side', sourceThreadId: 'main', originPluginId: 'side-chat', isHidden: true };
  const worker = { id: 'worker', originPluginId: 'swarm', parentThreadId: 'side' };
  const nested = { ...worker, id: 'nested', parentThreadId: 'worker' };
  const orphan = { ...worker, id: 'orphan', parentThreadId: 'missing' };
  const rows = [worker, nested, orphan, main];
  const other = { ...side, id: 'other' };
  const sibling = { ...worker, id: 'sibling', parentThreadId: other.id };
  const direct = { ...worker, id: 'direct', parentThreadId: main.id };
  const { roots, children } = groupSwarm([...rows, sibling, direct], [side, other], () => true, threadOrders.Manual);
  assert.deepEqual(roots, [orphan, main]);
  assert.deepEqual(children.get('main'), [direct]);
  assert.deepEqual(children.get('side'), [worker, nested]);
  assert.deepEqual(children.get('other'), [sibling]);
  const filtered = groupSwarm(rows, [side], t => t === nested, threadOrders.Manual);
  assert.deepEqual(filtered.children.get('side'), [nested]);
  assert.deepEqual([...filtered.ancestors], ['main']);
});

test('side chats follow their fork source, excluding workers and visible forks', () => {
  const side = { id: 'a', isHidden: true, originPluginId: 'side-chat', sourceThreadId: 'main', parentThreadId: null };
  const nested = { ...side, id: 'b', sourceThreadId: 'a' };
  const tree = sideChatsBySource([nested, side, { ...side, id: 'worker', originPluginId: 'nested-status' },
    { ...side, id: 'visible', isHidden: false }], threadOrders.Manual);
  assert.deepEqual(tree.get('main'), [side]);
  assert.deepEqual(tree.get('a'), [nested]);
  const older = { ...side, sourceThreadId: null, lifecycleOwnerThreadId: 'main' };
  assert.deepEqual(sideChatsBySource([older], threadOrders.Manual).get('main'), [older]);
});

test('activity includes child status changes, titles sort naturally and manual order survives', () => {
  const rows = [
    { displayTitle: 'Chat 10', createdAt: 1, parentThreadId: null, latestAttentionAt: 3, experimental_statusChangedAt: 9 },
    { displayTitle: 'Chat 2', createdAt: 2, parentThreadId: 'a', latestAttentionAt: 2, experimental_statusChangedAt: 4 },
  ];
  assert.deepEqual(rows.toReversed().sort(threadOrders['Last activity']), rows);
  const basic = { createdAt: 1, latestAttentionAt: 7, status: 'idle' };
  assert.equal(state(basic).label, 'Idle');
  assert.deepEqual([rows[1], basic].sort(threadOrders['Last activity']), [basic, rows[1]]);
  rows[0].experimental_statusChangedAt = 1;
  rows[0].updatedAt = 100;
  for (const name of ['Last activity', 'Title A–Z', 'Newest first']) {
    assert.deepEqual(rows.toSorted(threadOrders[name]), [rows[1], rows[0]]);
  }
  assert.deepEqual(rows.toSorted(threadOrders.Manual), rows);
  assert.deepEqual(rows.toReversed().sort(threadOrders['Oldest first']), rows);
});

test('empty and archived-only branches count zero, restored chats keep their ancestors visible', () => {
  const tree = [
    { folder: { id: 'root', projectIds: ['project'], threadIds: [] } },
    { folder: { id: 'empty', parentId: 'root', threadIds: [] } },
    { folder: { id: 'child', parentId: 'root', threadIds: ['archived'] } },
  ];
  const threads = new Map([['archived', { isArchived: true, runtimeStatus: 'idle', activity: {} }]]);
  assert.deepEqual([...folderCounts(tree, threads).values()].map(c => c.total), [0, 0, 0]);
  threads.get('archived').isArchived = false;
  assert.deepEqual([...folderCounts(tree, threads).values()].map(c => c.total), [1, 0, 1]);
});

test('empty statuses disappear without hiding other choices or leaving a stale filter', () => {
  const rows = [{ runtimeStatus: 'active' }, { runtimeStatus: 'error' },
    { isHidden: true, runtimeStatus: 'pending' }, { isArchived: true }];
  const { options, value } = availableStatuses(rows, 'Error');
  assert.deepEqual(options.map(s => s.label), ['Running', 'Error']);
  assert.equal(value, 'Error');
  assert.deepEqual(availableStatuses(rows.slice(2), value), { options: [], value: '' });
});

test('only the current status matches until reset', () => {
  const running = { runtimeStatus: 'active' };
  const waiting = { ...running, id: 'open', hasPendingInteraction: true };
  const failed = { runtimeStatus: 'error' };
  const archived = { ...failed, isArchived: true };
  const rows = [running, waiting, failed, archived];
  const drafts = new Set([rows[1].id]);
  const visible = (selected, activeId = null, hidden = []) => rows.filter(t => matchesStatus(t, selected, activeId, hidden, drafts));
  assert.deepEqual(visible('Drafts', rows[0].id), [rows[1]]);
  assert.deepEqual(visible('', 'open', ['Error', 'Awaiting input']), [running, waiting, archived]);
  assert.deepEqual(visible('', null, ['Awaiting input']), [running, failed, archived]);
  assert.deepEqual(visible('Error', 'open'), [waiting, failed]);
  assert.deepEqual(visible('Running'), [running]);
  assert.deepEqual(visible('Error'), [failed]);
  assert.deepEqual(visible(''), rows);
});

test('waiting beats running, equal ranks keep manual order, nested pins count once', () => {
  const idle = { runtimeStatus: 'idle', activity: {} };
  const running = { ...idle, runtimeStatus: 'active', isPinned: true };
  const waiting = { ...running, hasPendingInteraction: true };
  const rows = [idle, running, { ...idle, indicator: 'unread-success' }, { runtimeStatus: 'error' }, waiting];
  const tree = [{folder: { id: 'root', threadIds: [4] }}, {folder: { id: 'sub', parentId: 'root', threadIds: [0,1,2,3,5] }}];
  assert.deepEqual(folderCounts(tree, new Map(rows.entries())).get('root'), { running: 1, attention: 3, total: 5 });
  const onlyIdle = new Map([[0, idle]]);
  assert.equal(folderCounts(tree, onlyIdle).get('root').total, 1);
  const before = rows.toSorted(attentionFirst);
  assert.deepEqual(before.map(t => state(t).label), ['Awaiting input','Error','Idle','Running','Completed']);
  rows[2].indicator = null;
  assert.deepEqual(rows.toSorted(attentionFirst), before);
});
