import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';

let serial = 0;
async function harness(t) {
  const original = Object.fromEntries(['window', 'document', 'location', 'matchMedia', 'localStorage', 'fetch']
    .map(key => [key, globalThis[key]]));
  const storage = new Map();
  globalThis.localStorage = {getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value)};
  delete globalThis.window;
  delete globalThis.document;
  const historyURL = new URL('../site/publication-history.js?publisher=' + ++serial, import.meta.url).href;
  const history = await import(historyURL);
  globalThis.window = {addEventListener() {}};
  globalThis.document = {hidden: true, addEventListener() {}};
  globalThis.location = {hostname: '127.0.0.1', origin: 'http://127.0.0.1:18741'};
  globalThis.matchMedia = () => ({matches: true});
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  const source = (await readFile(new URL('../site/publisher.js', import.meta.url), 'utf8'))
    .replace(/from '\.\/publication-history\.js\?v=\d+'/, 'from ' + JSON.stringify(historyURL))
    + '\nexport {makeModel, selectedWork, platformReport, workspaceNotice, active, applyReport, draw, submit, platformAction, beginSelection, choosePlatforms, firstTab};\n';
  const publisher = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  return {history, publisher};
}
const entry = {id: 'test-pick', title: '仿真效果', media: {type: 'video', path: 'video.mp4'}};
const copy = {x: {body: 'X draft'}, xhs: {title: '小红书草稿', body: '正文', tags: ['游戏']}};
const published = {state: 'published', published_at: 100, updated_at: 100,
  url: 'https://x.com/example/status/123', copy: {body: '实际已发的文案'}, edition: 'old', job_id: 'old-job'};

test('selection excludes a published platform from an older edition', async t => {
  const {history, publisher: p} = await harness(t);
  history.ingestPublication({event: entry.id, edition: 'old', platforms: {x: published}, publish_targets: ['x'], updated_at: 100});
  const model = p.makeModel(entry, 'new');
  model.selected = ['x', 'xhs'];
  assert.deepEqual(p.selectedWork(model), ['xhs']);
  assert.equal(p.platformReport(model, 'x').url, published.url);
});

const retryKeys = ['xhs', 'douyin', 'kuaishou', 'channels'];
function partialRecord() {
  const failed = {state: 'error', intent: 'publish', can_retry: true, edition: 'same', updated_at: 110};
  return {event: entry.id, edition: 'same', job_id: 'job', updated_at: 110, publish_targets: ['x', ...retryKeys],
    platforms: {x: published, ...Object.fromEntries(retryKeys.map(key => [key, {...failed}]))}};
}

test('reopening a partial post uses its unfinished plan, not stale checks or unrelated prepared drafts', async t => {
  const {publisher: p, history} = await harness(t);
  const record = partialRecord();
  record.platforms.bilibili = {state: 'ready', intent: 'prepare', edition: 'same'};
  history.ingestPublication(record);
  const model = p.makeModel(entry, 'same');
  model.selected = ['x', 'bilibili'];
  model.tab = 'x';
  p.beginSelection(model);
  assert.deepEqual(model.selected, retryKeys);
  assert.equal(p.firstTab(model), 'xhs');
  assert.deepEqual(p.selectedWork(model), retryKeys);
  assert.deepEqual(p.makeModel({...entry, id: 'fresh'}, 'same').selected, ['x', 'xhs']);
});

test('late receipts narrow the default selection without changing manual edits or global preferences', async t => {
  const {publisher: p, history} = await harness(t);
  const model = p.makeModel(entry, 'same');
  const record = partialRecord();
  p.beginSelection(model);
  assert.deepEqual(model.selected, ['x', 'xhs']);
  p.applyReport(model, {copy, record, job: null});
  assert.deepEqual(model.selected, retryKeys);
  p.choosePlatforms(model, ['douyin', 'bilibili']);
  p.applyReport(model, {copy, record, job: null});
  assert.deepEqual(model.selected, ['douyin', 'bilibili']);
  assert.deepEqual(p.makeModel({...entry, id: 'next'}, 'same').selected, ['x', 'xhs']);
  p.beginSelection(model);
  assert.deepEqual(model.selected, retryKeys);
  history.ingestPublication({...record, platforms: {...record.platforms,
    xhs: {...published, updated_at: 120}, douyin: {state: 'uncertain', updated_at: 120}}, updated_at: 120});
  assert.deepEqual(model.selected, ['kuaishou', 'channels']);
  assert.deepEqual(p.selectedWork(model), model.selected);
});

test('handoff summary follows late receipts without hiding separate workspace instructions', async t => {
  const {publisher: p, history} = await harness(t);
  const model = p.makeModel(entry, 'same');
  const workspace = {state:'waiting_user', message:'小红书：发布失败；快手：待核对；B 站：待核对'};
  const xhs = {state:'error', edition:'same', updated_at:110};
  const waiting = {state:'uncertain', edition:'same', updated_at:110};
  model.job = {id:'job', workspace, platforms:{xhs, kuaishou:waiting, bilibili:waiting}};
  assert.equal(p.workspaceNotice(model), '小红书 未完成、快手 需要核对、B 站 需要核对');
  const receipt = {...published, edition:'same', updated_at:120};
  history.ingestPublication({event:entry.id, edition:'same', updated_at:120, platforms:{kuaishou:receipt, bilibili:receipt}});
  assert.equal(p.workspaceNotice(model), '小红书 未完成');
  model.job.platforms.xhs = receipt;
  assert.equal(p.workspaceNotice(model), '');
  workspace.message = '原快手草稿已保留在任务 Space 中。';
  assert.equal(p.workspaceNotice(model), workspace.message);
});

test('partial history never falls back to completed or unrelated platforms when only verification remains', async t => {
  const {publisher: p} = await harness(t);
  const model = p.makeModel(entry, 'new');
  const record = partialRecord();
  record.platforms.channels.state = 'uncertain';
  p.applyReport(model, {copy, job: null, record, available_platforms: ['x', 'channels', 'bilibili']});
  p.beginSelection(model);
  assert.deepEqual(model.selected, []);
  assert.deepEqual(p.selectedWork(model), []);
  assert.equal(p.firstTab(model), undefined);
  p.applyReport(model, {copy, job: null, record, available_platforms: ['x', 'channels', 'bilibili']});
  assert.deepEqual(model.selected, []);
});

test('fresh choices remain preferences and a live partial result drops successes after a submission', async t => {
  const {publisher: p} = await harness(t);
  const model = p.makeModel(entry, 'same');
  p.beginSelection(model);
  p.choosePlatforms(model, ['x','douyin']);
  const record = partialRecord();
  record.publish_targets = ['x','douyin'];
  p.applyReport(model, {copy, record, job: {id: 'job', edition: 'same', event: entry.id,
    intent: 'publish', state: 'partial', platforms: {x: published, douyin: record.platforms.douyin}}}, true);
  assert.deepEqual(model.selected, ['douyin']);
  assert.deepEqual(p.makeModel({...entry, id: 'fresh'}, 'same').selected, ['x','douyin']);
  assert.deepEqual(JSON.parse(localStorage.getItem('x-picks-publisher-v1')).records[model.key].selected, ['douyin']);
});

test('published editor data comes from the immutable sent receipt', async t => {
  const {history, publisher: p} = await harness(t);
  const model = p.makeModel(entry, 'new');
  model.copy = structuredClone(copy);
  history.ingestPublication({event: entry.id, platforms: {x: published}, publish_targets: ['x'], updated_at: 100});
  p.draw(model);
  assert.equal(model.copy.x.body, '实际已发的文案');
});

test('a different tab starting a retry replaces the stale error and locks further work', async t => {
  const {history, publisher: p} = await harness(t);
  const model = p.makeModel(entry, 'same');
  model.job = {id: 'job', event: entry.id, edition: 'same', state: 'ready', updated_at: 90,
    platforms: {xhs: {state: 'error', updated_at: 90}}};
  history.ingestPublication({event: entry.id, edition: 'same', platforms: {xhs: {state: 'publishing', job_id: 'job',
    edition: 'same', updated_at: 110}}, publish_targets: ['xhs'], updated_at: 110});
  assert.equal(p.platformReport(model, 'xhs').state, 'publishing');
  assert.equal(p.active(model), true);
});

test('ready reports never archive; published reports update the shared source of truth', async t => {
  const {history, publisher: p} = await harness(t);
  const model = p.makeModel(entry, 'same');
  p.applyReport(model, {copy, job: {id: 'job', event: entry.id, edition: 'same', intent: 'prepare', state: 'ready',
    platforms: {x: {state: 'ready', intent: 'prepare'}}}});
  assert.equal(history.publicationFor(entry.id), null);
  p.applyReport(model, {copy, job: {id: 'job', event: entry.id, edition: 'same', intent: 'publish', state: 'ready',
    platforms: {x: {...published, edition: 'same', job_id: 'job', intent: 'publish'}}},
    record: {event: entry.id, edition: 'same', platforms: {x: published}, publish_targets: ['x'], updated_at: 100}});
  assert.equal(history.publicationFor(entry.id).completed, true);
});

test('normal publish sends only the platform that has not already succeeded', async t => {
  const {history, publisher: p} = await harness(t);
  history.ingestPublication({event: entry.id, edition: 'old', platforms: {x: published}, publish_targets: ['x'], updated_at: 100});
  const model = p.makeModel(entry, 'new');
  model.copy = structuredClone(copy);
  model.loaded = true;
  model.selected = ['x', 'xhs'];
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    const payload = JSON.parse(options.body);
    requests.push(payload);
    return {ok: true, json: async () => ({copy, job: {id: 'new-job', event: entry.id, edition: 'new', state: 'ready',
      platforms: {xhs: {state: 'ready', intent: 'prepare'}}},
      record: {event: entry.id, edition: 'new', platforms: {x: published, xhs: {state: 'ready'}},
        publish_targets: ['x', 'xhs'], updated_at: 110}})};
  };
  await p.submit(model, {markSource: () => 'source'}, 'publish');
  assert.deepEqual(requests[0].platforms, ['xhs']);
  assert.equal(requests[0].action, 'publish');
  assert.equal(history.publicationFor(entry.id).completed, false);
});

test('history continuation routes to the updated resume job with the user-visible copy', async t => {
  const {history, publisher: p} = await harness(t);
  const model = p.makeModel(entry, 'original');
  model.job = {id: 'original-job', event: entry.id, edition: 'original', state: 'ready', platforms: {x: published}};
  model.copy = structuredClone(copy);
  model.selected = ['xhs'];
  model.loaded = true;
  history.ingestPublication({event: entry.id, edition: 'original', job_id: 'original-job',
    resume_job_id: 'later-job', resume_edition: 'later',
    platforms: {x: published, xhs: {state: 'error', intent: 'publish', job_id: 'later-job', edition: 'later', updated_at: 110}},
    publish_targets: ['x', 'xhs'], updated_at: 110});
  const calls = [];
  globalThis.fetch = async (url, options) => {
    if (options.method === 'POST') calls.push(JSON.parse(options.body));
    else calls.push({query: new URL(url).searchParams});
    return {ok: true, json: async () => ({copy: {x: copy.x, xhs: {title: '服务端旧稿', body: '旧内容', tags: ['测试']}},
      job: {id: 'later-job', event: entry.id, edition: 'later', state: 'ready',
        platforms: {xhs: {state: 'error', intent: 'publish'}}}})};
  };
  await p.submit(model, {history: true, markSource: () => 'source'}, 'publish');
  assert.equal(calls[0].query.get('job_id'), 'later-job');
  assert.equal(calls[0].query.get('edition'), 'later');
  assert.equal(calls[1].job_id, 'later-job');
  assert.equal(calls[1].edition, 'later');
  assert.equal(calls[1].copy.xhs.body, copy.xhs.body);
});

test('a success arriving while a historical draft opens is excluded from that same click', async t => {
  const {publisher: p, history} = await harness(t);
  const record = partialRecord();
  history.ingestPublication({...record, resume_job_id: 'job', resume_edition: 'same'});
  const model = p.makeModel(entry, 'old');
  model.copy = {...structuredClone(copy), douyin: structuredClone(copy.xhs)};
  p.beginSelection(model);
  p.choosePlatforms(model, ['xhs', 'douyin']);
  const sent = [];
  const confirmed = {...record, updated_at: 130, platforms: {...record.platforms,
    xhs: {...published, edition: 'same', job_id: 'job', updated_at: 130}}};
  globalThis.fetch = async (_url, options) => {
    if (options.method === 'POST') sent.push(JSON.parse(options.body).platforms);
    return {ok: true, json: async () => ({copy: model.copy, record: confirmed, job: {
      id: 'job', event: entry.id, edition: 'same', state: 'partial', platforms: confirmed.platforms}})};
  };
  await p.submit(model, {history: true, markSource: () => 'source'}, 'publish');
  assert.deepEqual(sent, [['douyin']]);
});

test('a platform retry can resume a different job in the same edition without self-locking', async t => {
  const {history, publisher: p} = await harness(t);
  const model = p.makeModel(entry, 'same');
  model.job = {id: 'current-job', event: entry.id, edition: 'same', state: 'ready', updated_at: 90,
    platforms: {xhs: {state: 'error', updated_at: 90}}};
  model.copy = structuredClone(copy);
  model.selected = ['xhs'];
  model.loaded = true;
  history.ingestPublication({event: entry.id, edition: 'same',
    platforms: {xhs: {state: 'error', intent: 'publish', can_retry: true, job_id: 'failed-job', edition: 'same', updated_at: 110}},
    publish_targets: ['xhs'], updated_at: 110});
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(options.method === 'POST' ? JSON.parse(options.body) : {query: new URL(url).searchParams});
    return {ok: true, json: async () => ({copy, job: {id: 'failed-job', event: entry.id, edition: 'same', state: 'ready',
      platforms: {xhs: {state: 'error', intent: 'publish'}}}})};
  };
  await p.platformAction(model, {history: true, markSource: () => 'source'}, 'retry', 'xhs');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].query.get('job_id'), 'failed-job');
  assert.equal(calls[1].action, 'retry');
  assert.equal(calls[1].job_id, 'failed-job');
  assert.equal(model.pending, false);
  assert.equal(model.routing, false);
});

test('blocked platform resumes its own approved job without resending completed or uncertain platforms', async t => {
  const {history, publisher: p} = await harness(t);
  const model = p.makeModel(entry, 'same');
  const multiCopy = {...structuredClone(copy), bilibili: {title: 'B 站草稿', body: '视频说明', tags: ['游戏']}};
  const blocked = {state: 'blocked', can_retry: true, intent: 'publish', blocked_by: 'kuaishou',
    message: '任务 Space 的控制权已交给你，B 站尚未执行。', job_id: 'blocked-job', edition: 'same', updated_at: 110};
  model.job = {id: 'blocked-job', event: entry.id, edition: 'same', state: 'partial', updated_at: 110,
    platforms: {x: published, xhs: {state: 'uncertain', updated_at: 110}, bilibili: blocked}};
  model.copy = multiCopy; model.loaded = true; model.selected = ['x', 'xhs', 'bilibili'];
  history.ingestPublication({event: entry.id, edition: 'same', platforms: model.job.platforms,
    publish_targets: model.selected, updated_at: 110});
  assert.deepEqual(p.selectedWork(model), ['bilibili']);
  assert.equal(p.active(model), false);
  assert.equal(p.platformReport(model, 'bilibili').message, blocked.message);
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return {ok: true, json: async () => ({copy: multiCopy, job: model.job})};
  };
  await p.platformAction(model, {markSource: () => 'source'}, 'retry', 'bilibili');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'retry');
  assert.equal(calls[0].job_id, 'blocked-job');
  assert.deepEqual(calls[0].platforms, ['bilibili']);
});

test('a stale retry click cannot resubmit a published or uncertain platform', async t => {
  const {publisher: p} = await harness(t);
  const model = p.makeModel(entry, 'same');
  model.copy = structuredClone(copy); model.loaded = true;
  const calls = [];
  globalThis.fetch = async () => {calls.push('unexpected retry'); throw new Error('unexpected');};
  for (const state of ['published', 'uncertain']) {
    model.job = {id: 'job', event: entry.id, edition: 'same', state: 'partial',
      platforms: {xhs: {state, can_retry: true, intent: 'publish'}}};
    await p.platformAction(model, {markSource: () => 'source'}, 'retry', 'xhs');
  }
  model.job.platforms.xhs = {state: 'blocked', can_retry: false, intent: 'publish'};
  await p.platformAction(model, {markSource: () => 'source'}, 'retry', 'xhs');
  assert.deepEqual(calls, []);
});
