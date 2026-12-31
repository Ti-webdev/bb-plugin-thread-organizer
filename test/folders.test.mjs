import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../server.ts";
import { fileTopic } from '../lib/organizer.ts';
import { folderCounts } from '../lib/status.ts';

test('new subfolder keeps its branch visible until first filing, without counting a phantom thread', async () => {
  const rpc = await setup([{ id: 'root', name: 'Work', projectIds: [] }]);
  const child = await rpc.folder_create({ name: 'New', parentId: 'root' });
  const counts = async () => folderCounts((await rpc.folders_list()).folders.map(folder => ({ folder })), new Map());
  const empty = await counts();
  assert.equal(empty.get('root').awaitingFirstThread, true);
  assert.equal(empty.get(child.id).awaitingFirstThread, true);
  assert.equal(empty.get(child.id).total, 0);
  await rpc.thread_assign({ threadId: 'chat', folderId: child.id });
  await rpc.thread_assign({ threadId: 'chat', folderId: null });
  assert.ok(!(await counts()).get(child.id).awaitingFirstThread);
});

test('agent reuses topics, respects manual moves and can be restricted to existing folders', () => {
  const folders = [];
  assert.equal(fileTopic(folders, 'p', 'Work', 'a', 'Design', false), false);
  assert.deepEqual(folders, []);
  assert.ok(fileTopic(folders, 'p', 'Work', 'a', 'Design', true));
  assert.ok(fileTopic(folders, 'p', 'Work', 'b', 'design', false));
  assert.equal(fileTopic(folders, 'p', 'Work', 'a', 'Other', true), false);
  assert.deepEqual(folders.map(f => [f.name, f.threadIds]), [['Work', []], ['Design', ['a', 'b']]]);
  assert.equal(folders[1].parentId, folders[0].id);
});

test('only move a root link after a topic is available and preserve manual subfolder links', () => {
  const root = { id: 'root', name: 'Work', projectIds: ['p'], threadIds: ['a', 'b'], parentId: null };
  const child = { id: 'sub', name: 'BB', projectIds: [], threadIds: ['manual'], parentId: 'root' };
  const folders = [root, child];
  assert.equal(fileTopic(folders, 'p', 'Work', 'b', 'Missing', false), false);
  assert.equal(fileTopic(folders, 'p', 'Work', 'manual', 'Other', true), false);
  assert.ok(fileTopic(folders, 'p', 'Work', 'a', 'BB', false));
  assert.deepEqual(root.threadIds, ['b']);
  assert.deepEqual(child.threadIds, ['manual', 'a']);
});

test('filing uses the source or saved BB agent and removes hidden workers even for invalid replies', async () => {
  const chat = { id: 'chat', visibility: 'visible', title: 'SQL', projectId: 'p', environmentId: 'env' };
  const source = { providerId: 'custom-a', model: 'model A', reasoningLevel: 'high' };
  const saved = { providerId: 'custom-b', model: 'model B', reasoningLevel: '', serviceTier: 'fast' };
  for (const currentModel of [true, false]) {
    const store = new Map();
    const events = {}, removed = [], spawned = [];
    let rpc, dispatch, dispose;
    await plugin({
      settings: { define: () => ({ get: async () => ({ autoFile: true, currentModel, createTopics: true, naming: '' }), onChange() {} }) },
      experimental_hooks: { on(_, fn) { dispatch = fn; } },
      events: { on(name, fn) { events[name] = fn; } },
      onDispose(fn) { dispose = fn; },
      rpc: { register(_, handlers) { rpc = handlers; } },
      storage: { kv: { get: async key => store.get(key), set: async (key, data) => store.set(key, data) } },
      cli: { register() {} }, realtime: { publish() {} }, log: { warn() {} },
      sdk: {
        providers: { list: async () => [source, saved].map(p => ({ id: p.providerId, available: true, capabilities: { permissionModes: [] } })) },
        threads: {
          async spawn(args) { spawned.push(args); return { id: 'worker' }; },
          async stop() {}, async delete({ threadId }) { removed.push(threadId); return { ok: true }; },
        },
      },
    });
    await rpc.modelSet(saved);
    assert.deepEqual(await rpc.modelGet(), saved);
    for (const text of ['{"topic":"../bad"}', '{"topic":"Database"}']) {
      dispatch({ thread: chat, project: { name: 'Project' }, initiator: 'user', attempt: 'start-turn', requestedExecution: source });
      events['thread.idle']({ thread: chat });
      await new Promise(setImmediate);
      const worker = spawned.at(-1);
      assert.equal(worker.visibility, 'hidden');
      assert.equal(worker.providerId, (currentModel ? source : saved).providerId);
      assert.equal(worker.model, (currentModel ? source : saved).model);
      events['experimental_thread.settled']({ thread: { id: 'worker' }, outcome: 'completed', lastAssistantText: text });
      await new Promise(setImmediate);
    }
    const hidden = { ...chat, id: 'worker', visibility: 'hidden', originPluginId: 'nested-status' };
    const other = { ...chat, id: 'other' };
    for (const thread of [hidden, other]) {
      dispatch({ thread, project: { name: 'Project' }, initiator: 'user', attempt: 'start-turn', requestedExecution: source });
      events['thread.idle']({ thread });
    }
    await new Promise(setImmediate);
    await dispose();
    assert.deepEqual(spawned.map(job => job.lifecycleOwnerThreadId), ['chat', 'chat', 'other']);
    assert.deepEqual(removed, ['worker', 'worker', 'worker']);
    assert.deepEqual((await rpc.folders_list()).folders.map(f => [f.name, f.threadIds]), [['Project', []], ['Database', ['chat']]]);
  }
});

test('side titles use first turn context without a task, respect renames and support explicit regeneration', async () => {
  const branch = { id: 'side', sourceThreadId: 'parent', originPluginId: 'side-chat', visibility: 'hidden', title: null };
  let sent = false;
  const prompts = [];
  const publishedTitles = [];
  const { events, sideTitle } = await setup([], {
    providers: { list: async () => [{ id: 'provider', available: true, capabilities: { permissionModes: [] } }] },
    threads: {
      get: async ({ threadId }) => threadId === 'side' ? { ...branch } : { title: 'Parent context' },
      conversationOutline: async ({ role }) => ({ items: !sent ? [] : role === 'user' ? [
        { preview: 'First question', messageSeq: 1 }, { preview: 'Follow-up', messageSeq: 3 },
      ] : [{ preview: 'First answer', messageSeq: 2 }] }),
      spawn: async ({ prompt }) => {
        prompts.push(prompt);
        setImmediate(() => events['experimental_thread.settled']({ thread: { id: 'worker' }, outcome: 'completed', lastAssistantText: '{"title":"Contextual summary"}' }));
        return { id: 'worker' };
      },
      stop: async () => {}, delete: async () => ({ ok: true }),
      update: async ({ title }) => { branch.title = title; },
    },
  }, channel => {
    if (channel === 'side-title-changed') publishedTitles.push(branch.title);
  });
  await assert.rejects(sideTitle({ threadId: 'side', regenerate: true, draft: '  ' }), /enter a draft/);
  await assert.rejects(sideTitle({ threadId: 'side', regenerate: false, draft: 'Private draft' }), /enter a draft/);
  assert.equal(await sideTitle({ threadId: 'side', regenerate: true, draft: 'Private draft' }), 'Contextual summary');
  assert.match(prompts[0], /Private draft.*Parent context/);
  branch.title = null;
  sent = true;
  events['thread.active']({ thread: branch });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(branch.title, 'Contextual summary');
  assert.match(prompts[1], /First question.*Parent context/);
  assert.doesNotMatch(prompts[1], /First answer|Follow-up/);
  events['thread.idle']({ thread: branch });
  branch.title = 'Manual';
  assert.equal(await sideTitle({ threadId: 'side', regenerate: false }), 'Manual');
  assert.equal(await sideTitle({ threadId: 'side', regenerate: true, draft: 'Private draft' }), 'Contextual summary');
  assert.match(prompts[2], /First question.*First answer.*Parent context/);
  assert.doesNotMatch(prompts[2], /Private draft|Follow-up/);
  assert.equal(await sideTitle({ threadId: 'side', regenerate: true }), 'Contextual summary');
  assert.match(prompts[3], /First question.*First answer.*Parent context/);
  assert.deepEqual(publishedTitles, Array(4).fill('Contextual summary'));
});

async function setup(records = [], sdk = null, publish = () => {}) {
  let stored = structuredClone(records);
  let rpc;
  const events = {};
  await plugin({
    sdk,
    settings: { define: () => ({ get: async () => ({ autoFile: false, autoSideTitles: !!sdk }), onChange() {} }) },
    experimental_hooks: { on() {} },
    onDispose() {},
    events: { on(name, handler) { events[name] = handler; } },
    storage: {
      kv: {
        get: async key => key === 'organizerModel' ? { providerId: 'provider', model: 'model', reasoningLevel: '' } : structuredClone(stored),
        set: async (_key, value) => { stored = structuredClone(value); },
      },
    },
    realtime: { publish },
    rpc: { register(_contract, handlers) { rpc = handlers; } },
    cli: { register() {} },
  });
  return { ...rpc, events };
}

test('archiving remembers automatic subfolders and preserves manual placement after project moves', async () => {
  const rpc = await setup([{ id: 'root', name: 'Work', projectIds: ['p'], threadIds: ['manual'] },
    { id: 'sub', name: 'Tools', parentId: 'root', projectIds: [] }]);
  for (const id of ['manual', 'auto', 'auto']) {
    await rpc.events['thread.archived']({ thread: { id, projectId: 'p', title: 'Tools setup' } });
  }
  await rpc.project_assign({ projectId: 'p', folderId: null });
  assert.deepEqual((await rpc.folders_list()).folders.map(f => f.threadIds), [['manual'], ['auto']]);
});

test('moving a branch preserves its contents and rejects circular drops', async () => {
  const rpc = await setup();
  const a = await rpc.folder_create({ name: 'A' });
  const b = await rpc.folder_create({ name: 'B' });
  const child = await rpc.folder_create({ name: 'Child', parentId: a.id });
  await rpc.thread_assign({ threadId: 'chat', folderId: child.id });
  assert.ok((await rpc.folder_reparent({ id: a.id, parentId: b.id })).ok);
  for (const parentId of [b.id, child.id]) {
    assert.equal((await rpc.folder_reparent({ id: b.id, parentId })).ok, false);
  }
  const { folders } = await rpc.folders_list();
  assert.deepEqual(folders.map(f => [f.parentId, f.threadIds]), [[b.id, []], [null, []], [a.id, ['chat']]]);
});
test("existing folders retain their project assignments and accept nested folders", async () => {
  const rpc = await setup([{ id: "personal", name: "Personal", projectIds: ["hibe"] }]);
  const subfolder = await rpc.folder_create({ name: "Zashlo", parentId: "personal" });
  const nested = await rpc.folder_create({ name: "Infrastructure", parentId: subfolder.id });
  await rpc.thread_assign({ threadId: "thread-1", folderId: nested.id });
  const { folders } = await rpc.folders_list();
  assert.deepEqual(folders.map(({ parentId }) => parentId), [null, "personal", subfolder.id]);
  assert.deepEqual(folders[0].projectIds, ["hibe"]);
  assert.deepEqual(folders[2].threadIds, ["thread-1"]);
  assert.deepEqual(await rpc.folder_reparent({ id: "personal", parentId: nested.id }), { ok: false });
  assert.deepEqual(await rpc.folder_delete({ id: subfolder.id }), { ok: true });
  assert.equal((await rpc.folders_list()).folders[1].parentId, "personal");
});

test("concurrent writes preserve other changes and a thread has one folder link", async () => {
  const rpc = await setup();
  const [personal, work] = await Promise.all([
    rpc.folder_create({ name: "Personal" }),
    rpc.folder_create({ name: "Work" }),
  ]);
  await Promise.all([
    rpc.project_assign({ projectId: "hibe", folderId: personal.id }),
    rpc.thread_assign({ threadId: "thread-1", folderId: work.id }),
  ]);
  await rpc.thread_assign({ threadId: "thread-1", folderId: personal.id });
  const { folders } = await rpc.folders_list();
  assert.deepEqual(folders[0].projectIds, ["hibe"]);
  assert.deepEqual(folders[0].threadIds, ["thread-1"]);
  assert.deepEqual(folders[1].threadIds, []);
});

test('ordering around a project-derived chat keeps it automatic', async () => {
  const rpc = await setup([{ id: 'root', name: 'Root', projectIds: ['p'], threadIds: ['a'] }]);
  for (const side of ['after', 'before']) {
    const position = { anchorId: 'auto', side, order: ['auto', 'a'] };
    assert.ok((await rpc.thread_assign({ threadId: 'a', folderId: 'root', position })).ok);
    const [root] = (await rpc.folders_list()).folders;
    assert.deepEqual(root.manualOrder, side === 'after' ? ['auto', 'a'] : ['a', 'auto']);
    assert.deepEqual(root.threadIds, ['a']);
  }
});

test('project headers and shortcuts move above and below without losing a subtree', async () => {
  const rpc = await setup([
    { id: 'a', name: 'A', projectIds: ['p', 'q'], threadIds: [] },
    { id: 'b', name: 'B', projectIds: ['r'], threadIds: [] },
    { id: 'c', name: 'C', parentId: 'a', projectIds: [], threadIds: ['chat'] },
  ]);
  for (const side of ['after', 'before']) {
    assert.ok((await rpc.folder_reparent({ id: 'a', parentId: null, position: { anchorId: 'b', side } })).ok);
    assert.ok((await rpc.project_assign({ projectId: 'p', folderId: 'a', position: { anchorId: 'q', side } })).ok);
    const { folders } = await rpc.folders_list();
    assert.deepEqual(folders.filter(f => !f.parentId).map(f => f.id), side === 'after' ? ['b', 'a'] : ['a', 'b']);
    assert.deepEqual(folders.find(f => f.id === 'a').projectIds, side === 'after' ? ['q', 'p'] : ['p', 'q']);
    assert.equal(folders.find(f => f.threadIds.includes('chat')).parentId, 'a');
  }
});
test("thread placement reorders and moves links relative to a current destination row", async () => {
  const rpc = await setup([
    { id: "work", name: "Work", projectIds: [], threadIds: ["a", "b", "c"] },
    { id: "personal", name: "Personal", projectIds: [], threadIds: ["d"] },
  ]);

  assert.deepEqual(await rpc.thread_assign({
    threadId: "a", folderId: "work", position: { anchorId: "c", side: "after" },
  }), { ok: true });
  assert.deepEqual(await rpc.thread_assign({
    threadId: "d", folderId: "work", position: { anchorId: "a", side: "before" },
  }), { ok: true });
  assert.deepEqual(await rpc.thread_assign({
    threadId: "b", folderId: "personal", position: { anchorId: "d", side: "after" },
  }), { ok: false });

  const { folders } = await rpc.folders_list();
  assert.deepEqual(folders.map(({ threadIds }) => threadIds), [["b", "c", "d", "a"], []]);
});

test("creating a destination files the thread and preserves its assignment if the parent is gone", async () => {
  const rpc = await setup([
    { id: "work", name: "Work", projectIds: [], threadIds: ["thread", "other"] },
  ]);
  await assert.rejects(rpc.folder_create({ name: "Client", parentId: "missing", threadId: "thread" }));
  const before = await rpc.folders_list();
  assert.deepEqual(before.folders.map(({ threadIds }) => threadIds), [["thread", "other"]]);

  const destination = await rpc.folder_create({ name: "Client", parentId: "work", threadId: "thread" });
  const { folders } = await rpc.folders_list();
  assert.equal(folders[1].id, destination.id);
  assert.equal(folders[1].parentId, "work");
  assert.deepEqual(folders.map(({ threadIds }) => threadIds), [["other"], ["thread"]]);
});
