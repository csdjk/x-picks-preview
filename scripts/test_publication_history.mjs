import assert from 'node:assert/strict';
import test from 'node:test';

let counter = 0;
async function harness(t, cache = {}) {
  const before = {storage: globalThis.localStorage, fetch: globalThis.fetch};
  const values = new Map(Object.entries(cache));
  globalThis.localStorage = {getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value)};
  t.after(() => { globalThis.localStorage = before.storage; globalThis.fetch = before.fetch; });
  const module = await import('../site/publication-history.js?test=' + ++counter);
  return {module, values};
}
const at = 1796815200;
const entry = {id: 'glass', title: '钢球撞出裂纹！', body: '代码也放出来了！', scope: 'github',
  media: {type: 'image', path: 'media/current.jpg', preview_video: 'media/current.mp4'}};
const receipt = (platform = 'x', time = at) => ({state: 'published',
  url: platform === 'x' ? 'https://x.com/artist/status/123' : 'https://www.xiaohongshu.com/explore/123',
  published_at: time, updated_at: time, copy: {body: '真正发出的文案'}});
const record = (patch = {}) => ({event: 'glass', edition: '2026-12-09T20:00:00+08:00',
  entry, context_available: true, copy: {x: {body: '待发文案'}}, job_id: 'original',
  publish_targets: ['x'], platforms: {x: receipt()}, updated_at: at, ...patch});

test('single explicitly selected platform completes only after its real success', async t => {
  const {module: m} = await harness(t);
  const pending = m.mergePublication(null, record({platforms: {x: {state: 'publishing'}}}));
  assert.equal(pending.completed, false);
  const done = m.mergePublication(pending, record());
  assert.equal(done.completed, true);
  assert.equal(done.has_success, true);
  assert.equal(done.published_at, at);
});

test('partial success stays pending, then all selected platforms archive', async t => {
  const {module: m} = await harness(t);
  const partial = m.mergePublication(null, record({publish_targets: ['x', 'xhs'],
    platforms: {x: receipt(), xhs: {state: 'error', intent: 'publish', updated_at: at}}}));
  assert.equal(partial.completed, false);
  assert.equal(partial.has_success, true);
  const complete = m.mergePublication(partial, record({publish_targets: ['x', 'xhs'],
    platforms: {xhs: receipt('xhs', at + 60)}, updated_at: at + 60}));
  assert.equal(complete.completed, true);
  assert.equal(complete.published_at, at);
  assert.equal(complete.last_published_at, at + 60);
});

test('prepared drafts and uncertainty do not count as publication', async t => {
  const {module: m} = await harness(t);
  for (const state of ['ready', 'preparing', 'uncertain', 'login', 'cancelled']) {
    const value = m.mergePublication(null, record({platforms: {x: {state}}}));
    assert.equal(value.completed, false, state);
    assert.equal(value.has_success, false, state);
  }
});

test('preparing another platform does not extend a completed publish plan', async t => {
  const {module: m} = await harness(t);
  const done = m.mergePublication(null, record({platforms: {x: receipt(), xhs: {state: 'ready', intent: 'prepare'}}}));
  assert.equal(done.completed, true);
  assert.deepEqual(done.publish_targets, ['x']);
});

test('a new explicit platform reopens pending work but preserves sent history', async t => {
  const {module: m} = await harness(t);
  const done = m.mergePublication(null, record());
  const pending = m.mergePublication(done, record({publish_targets: ['xhs'],
    platforms: {xhs: {state: 'publishing', updated_at: at + 10}}, updated_at: at + 10}));
  assert.equal(pending.completed, false);
  assert.equal(pending.has_success, true);
  assert.deepEqual(pending.publish_targets, ['x', 'xhs']);
  assert.equal(pending.platforms.x.url, receipt().url);
});

test('a stale history response cannot rearchive a newly extended pending plan', async t => {
  const {module: m} = await harness(t);
  const pending = m.mergePublication(null, record({publish_targets: ['x', 'xhs'],
    platforms: {x: receipt(), xhs: {state: 'error', updated_at: at + 10}}, updated_at: at + 10}));
  const stale = m.mergePublication(pending, record({completed: true}));
  assert.equal(stale.completed, false);
  assert.equal(stale.platforms.xhs.state, 'error');
});

test('published receipt, original copy and URL survive later client or job regressions', async t => {
  const {module: m} = await harness(t);
  const prior = m.mergePublication(null, record());
  const next = m.mergePublication(prior, record({platforms: {x: {state: 'error', url: 'https://x.com/other',
    copy: {body: '未发送的修改'}}}, updated_at: at + 10}));
  assert.equal(next.platforms.x.state, 'published');
  assert.equal(next.platforms.x.copy.body, '真正发出的文案');
  assert.equal(next.platforms.x.url, receipt().url);
});

test('out of order non-success reports retain the latest state', async t => {
  const {module: m} = await harness(t);
  const newer = m.mergePublication(null, record({platforms: {x: {state: 'uncertain', updated_at: at + 30}}, updated_at: at + 30}));
  const older = m.mergePublication(newer, record({platforms: {x: {state: 'publishing', updated_at: at}}, updated_at: at}));
  assert.equal(older.platforms.x.state, 'uncertain');
});

test('unknown historical success time stays unknown', async t => {
  const {module: m} = await harness(t);
  const value = m.mergePublication(null, record({platforms: {x: receipt('x', null)}, updated_at: at + 90}));
  assert.equal(value.published_at, null);
  assert.equal(value.last_published_at, null);
  assert.equal(value.platforms.x.published_at, null);
  assert.equal(value.completed, true);
});

test('manual sent mark is reversible without erasing actual receipts', async t => {
  const {module: m} = await harness(t);
  let value = m.rememberManualPublication(entry, 'edition-one', at);
  assert.equal(value.manual, true);
  assert.equal(value.completed, true);
  m.ingestPublication(record());
  value = m.forgetManualPublication('glass');
  assert.equal(value.manual, false);
  assert.equal(value.has_success, true);
  assert.equal(value.completed, true);
});

test('manual marking cannot hide an unfinished explicit multi-platform plan', async t => {
  const {module: m} = await harness(t);
  m.ingestPublication(record({publish_targets: ['x', 'xhs']}));
  const value = m.rememberManualPublication(entry, 'edition-one', at);
  assert.equal(value.manual, true);
  assert.equal(value.completed, false);
});

test('legacy manual marks migrate without an invented sending date', async t => {
  const {module: m} = await harness(t);
  const value = m.rememberManualPublication(entry, 'edition-one', null);
  assert.equal(value.manual_at, null);
  assert.equal(value.published_at, null);
});

test('manual removal persists as a tombstone across stale cache merges', async t => {
  const {module: m} = await harness(t);
  const old = {event: 'glass', manual: true, manual_at: at, manual_updated_at: at};
  m.ingestPublication(old);
  m.forgetManualPublication('glass');
  m.ingestPublication(old);
  assert.equal(m.publicationFor('glass').manual, false);
  assert.deepEqual(m.publications(), []);
});

test('actual history media uses only verified persistent URLs', async t => {
  const {module: m} = await harness(t);
  const image = '/api/publish/media/' + 'a'.repeat(64) + '.jpg';
  const video = '/api/publish/media/' + 'b'.repeat(64) + '.mp4';
  const value = m.ingestPublication(record({media_urls: {path: image, preview_video: video, poster: null}}));
  const historical = m.historyEntry(value);
  assert.equal(historical.media.path, 'http://127.0.0.1:18741' + image);
  assert.equal(historical.media.preview_video, 'http://127.0.0.1:18741' + video);
  assert.equal(historical.media.poster, undefined);
});

test('missing persistent media cannot silently fall back to latest-batch files', async t => {
  const {module: m} = await harness(t);
  const value = m.ingestPublication(record({media_urls: {path: null, preview_video: null}}));
  assert.equal(m.historyEntry(value).media, null);
});

test('unsafe media and post URL values are rejected', async t => {
  const {module: m} = await harness(t);
  for (const value of ['javascript:alert(1)', 'https://evil.example/file.mp4', '/api/publish/media/../../secret',
    '/api/publish/media/' + 'a'.repeat(64) + '.mp4?private=yes']) assert.equal(m.historyMediaURL(value), null);
  for (const value of ['javascript:alert(1)', 'https://x.com.evil.example/post', 'https://name:secret@x.com/post'])
    assert.equal(m.safePublicationURL(value), null);
});

test('history entries retain object identity when only platform progress changes', async t => {
  const {module: m} = await harness(t);
  const first = m.ingestPublication(record({publish_targets: ['x', 'xhs'], platforms: {x: receipt(), xhs: {state: 'publishing'}}}));
  const original = m.historyEntry(first);
  const second = m.ingestPublication(record({publish_targets: ['x', 'xhs'],
    platforms: {xhs: receipt('xhs', at + 30)}, updated_at: at + 30}));
  assert.equal(m.historyEntry(second), original);
});

test('missing source snapshot uses real receipt text without manufacturing sources', async t => {
  const {module: m} = await harness(t);
  const value = m.ingestPublication(record({entry: null, context_available: false, copy: {}}));
  const historical = m.historyEntry(value);
  assert.equal(historical.body, '真正发出的文案');
  assert.equal(historical.media, null);
  assert.equal(historical.url, undefined);
  assert.equal(value.context_available, false);
});

test('all older stored successes backfill even when not active', async t => {
  const legacy = {records: {}};
  for (let i = 0; i < 90; i++) {
    const event = 'old-' + i;
    legacy.records['old/' + event] = {event, edition: 'old', title: '旧选题 ' + i, copy: {x: {body: '旧文案'}},
      job: {id: 'job-' + i, event, edition: 'old', state: 'ready', intent: 'publish',
        platforms: {x: {state: 'published', intent: 'publish'}}}};
  }
  const {module: m} = await harness(t, {'x-picks-publisher-v1': JSON.stringify(legacy)});
  assert.equal(m.publications().length, 90);
  assert.equal(m.publicationFor('old-0').completed, true);
  assert.equal(m.publicationFor('old-0').published_at, null);
});

test('legacy preparation is excluded from completion targets', async t => {
  const {module: m} = await harness(t);
  const value = m.ingestPublicationReport({job: {id: 'old', event: 'glass', edition: 'old', intent: 'publish',
    platforms: {x: {state: 'published', intent: 'publish'}, xhs: {state: 'ready', intent: 'prepare'}}}},
  {entry, copy: {x: {body: '原文'}}});
  assert.deepEqual(value.publish_targets, ['x']);
  assert.equal(value.completed, true);
});

test('history survives refresh and cross-edition reports merge by event', async t => {
  const {module: m, values} = await harness(t);
  m.ingestPublication(record());
  m.ingestPublication(record({edition: '2026-12-10T20:00:00+08:00', editions: ['2026-12-10T20:00:00+08:00'],
    publish_targets: ['xhs'], platforms: {xhs: receipt('xhs', at + 30)}, updated_at: at + 30}));
  const saved = values.get('x-picks-publication-history-v1');
  const reloaded = await harness(t, {'x-picks-publication-history-v1': saved});
  assert.equal(reloaded.module.publications().length, 1);
  assert.equal(reloaded.module.publicationFor('glass').completed, true);
  assert.equal(reloaded.module.publicationFor('glass').editions.length, 2);
});

test('server refresh merges new targets and failed connection retains cached history', async t => {
  const {module: m} = await harness(t);
  m.ingestPublication(record());
  globalThis.fetch = async () => ({ok: true, json: async () => ({version: 1, items: [
    record({publish_targets: ['x', 'xhs'], platforms: {xhs: {state: 'error'}}, updated_at: at + 60})]})});
  await m.refreshPublications();
  assert.equal(m.publicationFor('glass').completed, false);
  assert.equal(m.historyConnection().disconnected, false);
  globalThis.fetch = async () => { throw new Error('offline'); };
  await m.refreshPublications();
  assert.equal(m.publicationFor('glass').platforms.x.state, 'published');
  assert.equal(m.historyConnection().disconnected, true);
});

test('subscriptions only mark actual changed events and distinguish connection updates', async t => {
  const {module: m} = await harness(t);
  const changes = [];
  const stop = m.subscribePublications(value => changes.push(value));
  m.ingestPublication(record());
  m.ingestPublication(record());
  stop();
  m.ingestPublication(record({updated_at: at + 10}));
  assert.deepEqual(changes.map(value => value.changed), [['glass']]);
});

test('records for different events cannot overwrite each other', async t => {
  const {module: m} = await harness(t);
  const first = m.mergePublication(null, record());
  const next = m.mergePublication(first, record({event: 'unrelated'}));
  assert.equal(next, first);
});

test('unattempted blocked platforms remain visible in history and cannot complete the plan', async t => {
  const {module: m} = await harness(t);
  const blocked = {state: 'blocked', can_retry: true, intent: 'publish', blocked_by: 'kuaishou',
    message: '任务 Space 需要你处理，视频号尚未执行。', job_id: 'remaining', edition: 'later', updated_at: at + 60};
  const value = m.mergePublication(null, record({publish_targets: ['x', 'channels'],
    platforms: {x: receipt(), channels: blocked}, updated_at: at + 60}));
  assert.equal(value.completed, false);
  assert.equal(value.has_success, true);
  assert.equal(value.platforms.channels.state, 'blocked');
  assert.equal(value.platforms.channels.can_retry, true);
  assert.equal(value.platforms.channels.blocked_by, 'kuaishou');
  assert.equal(value.platforms.channels.message, blocked.message);
  const resumed = m.mergePublication(value, record({platforms: {channels: {...blocked, state: 'preparing', updated_at: at + 61}},
    updated_at: at + 61}));
  assert.equal(resumed.platforms.channels.state, 'preparing');
  assert.equal(resumed.platforms.x.state, 'published');
});
