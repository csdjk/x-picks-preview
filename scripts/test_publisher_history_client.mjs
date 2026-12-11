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
    .replace(/from '\.\/floating-window\.js\?v=\d+'/g, 'from ' + JSON.stringify(new URL('../site/floating-window.js', import.meta.url).href))
    + '\nexport {makeModel, selectedWork, platformReport, workspaceNotice, active, applyReport, draw, submit, platformAction, beginSelection, choosePlatforms, firstTab, changeCopy, invalidCopy, synchronizeField};\n';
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


test('synchronized body reaches all editable platforms, including unselected ones, without source URLs', async t => {
  const {publisher:p}=await harness(t);
  const model=p.makeModel(entry,'new');
  model.copy={x:{body:'原文'},...Object.fromEntries(['xhs','douyin','kuaishou','bilibili','channels'].map(key=>[key,{title:'原有标题文字',body:'平台旧稿',tags:['AI']}]))};
  assert.equal(model.sync,true);
  model.selected=['xhs'];
  const body='两项核心事实：120 位动画师，3 万张手绘帧。\n\n原作者：@riotgames\n\nhttps://x.com/riotgames/status/2130724162570523110';
  p.changeCopy(model,'xhs','body',body);
  for(const value of Object.values(model.copy)){
    assert.equal(value.body,'两项核心事实：120 位动画师，3 万张手绘帧。');
  }
  p.changeCopy(model,'bilibili','title','一个很长的标题，这里包含标点和足够多的字供各个平台适配。');
  assert.ok(model.copy.xhs.title.length<=20);
  assert.ok(model.copy.douyin.title.length<=30);
  assert.ok(model.copy.channels.title.length<=16);
  assert.match(model.copy.channels.title,/^[\p{L}\p{N}]+$/u);
  assert.equal('title' in model.copy.x,false);
  p.changeCopy(model,'bilibili','tags',['一','二','三','四','五','六','七','八']);
  assert.equal(model.copy.xhs.tags.length,5);
  assert.equal(model.copy.bilibili.tags.length,8);
  assert.equal('tags' in model.copy.x,false);
});
test('sync respects immutable history, unresolved submissions, and switch off', async t => {
  const {publisher:p}=await harness(t);
  const model=p.makeModel(entry,'same');
  const original={...structuredClone(copy),douyin:{title:'旧标题',body:'实际发布正文\n\nhttps://x.com/artist/status/123',tags:['AI']},
    kuaishou:{title:'待核实标题',body:'待核实正文',tags:['AI']},channels:{title:'旧平台内容分享',body:'原稿',tags:['AI']}};
  model.copy=structuredClone(original);
  model.job={id:'job',event:entry.id,edition:'same',state:'partial',platforms:{douyin:{state:'published'},kuaishou:{state:'uncertain'}}};
  p.changeCopy(model,'xhs','body','同步后新文案');
  assert.deepEqual(model.copy.douyin,original.douyin);
  assert.deepEqual(model.copy.kuaishou,original.kuaishou);
  assert.equal(model.copy.x.body,'同步后新文案');
  assert.equal(model.copy.channels.body,'同步后新文案');
  model.sync=false;
  p.changeCopy(model,'xhs','body','独立文案');
  assert.equal(model.copy.xhs.body,'独立文案');
  assert.equal(model.copy.x.body,'同步后新文案');
  model.sync=true;model.selected=['channels'];
  p.changeCopy(model,'xhs','body','关键事实'.repeat(300));
  assert.equal(model.copy.channels.body.length,1200);
  assert.match(p.invalidCopy(model),/视频号正文/);
});
test('link cleanup keeps verified prompts, author names, GitHub and lookalike hosts intact',async t=>{
  const {publisher:p}=await harness(t);
  const text='原文正文\n素材来源：https://twitter.com/a/status/12?s=20\n原作者：@a\n\nhttps://github.com/a/project';
  assert.equal(p.withoutSourceLinks(text), '原文正文\n\nhttps://github.com/a/project');
  assert.equal(p.withoutSourceLinks('作品 https://x.com.evil.test/path'),'作品 https://x.com.evil.test/path');
  const literal='  原始提示词  https://x.com/a/status/1\n  preserve  ';
  assert.equal(p.withoutSourceLinks('介绍\n\n'+literal+'\n\nhttps://x.com/a/status/2',{generation_prompt:{text:literal}}),'介绍\n\n'+literal);
  assert.equal(p.withoutSourceLinks('新稿\n原帖：https://t.co/example'),'新稿');
});


test('compact publication label counts distinct targeted and recorded platforms',async t=>{
  const {publisher:p}=await harness(t);
  const record={publish_targets:['x','xhs','douyin','kuaishou','bilibili','channels'],platforms:{xhs:{state:'published'}}};
  const reports={x:{state:'uncertain'},xhs:{state:'published'},douyin:{state:'error'},kuaishou:{state:'uncertain'},bilibili:{state:'user_editing'},channels:{state:'user_editing'}};
  assert.equal(p.publicationSummaryLabel(record,reports),'部分发送 · 1/6');
  assert.equal(p.publicationSummaryLabel(record,{...reports,douyin:{state:'published'}}),'部分发送 · 2/6');
  assert.equal(p.publicationSummaryLabel(record,reports,true),'处理中 · 1/6');
  assert.equal(p.publicationSummaryLabel({publish_targets:['x']},{x:{state:'uncertain'}}),'待核对 · 0/1');
  assert.equal(p.publicationSummaryLabel({publish_targets:['x']},{x:{state:'published'}}),'已发送 · 1/1');
  assert.equal(p.publicationSummaryLabel({manual:true}), '手动标记已发');
  assert.equal(p.publicationSummaryLabel(null),'发布');
});


test('floating publisher geometry preserves opposite edges, minimum sizes and viewport bounds',async t=>{
  const {publisher:p}=await harness(t);
  const v={width:1440,height:900},rect={x:220,y:120,width:900,height:640};
  const bounded=p.constrainPublisherRect({x:-100,y:2000,width:3000,height:2000},v);
  assert.deepEqual(bounded,{x:8,y:8,width:1424,height:884});
  assert.deepEqual(p.resizePublisherRect(rect,'move',-500,2000,v),{...rect,x:8,y:252});
  for(const direction of ['n','s','e','w','ne','nw','se','sw']){
    const next=p.resizePublisherRect(rect,direction,70,50,v);
    assert(next.x>=8&&next.y>=8&&next.x+next.width<=1432&&next.y+next.height<=892);
    assert.equal(next.x+(direction.includes('w')?next.width:0),direction.includes('w')?rect.x+rect.width:rect.x);
    assert.equal(next.y+(direction.includes('n')?next.height:0),direction.includes('n')?rect.y+rect.height:rect.y);
    assert.equal(next.width,rect.width+(direction.includes('e')?70:direction.includes('w')?-70:0));
    assert.equal(next.height,rect.height+(direction.includes('s')?50:direction.includes('n')?-50:0));
  }
  const minimum=p.resizePublisherRect(rect,'se',-3000,-3000,v);
  assert.equal(minimum.width,340);assert.equal(minimum.height,320);
  assert.deepEqual(p.constrainPublisherRect(rect,{width:320,height:260}),{x:8,y:8,width:304,height:244});
  const zoom={x:90,y:65,width:500,height:360};
  const fit=p.constrainPublisherRect(rect,zoom);
  assert(fit.x>=98&&fit.y>=73&&fit.x+fit.width<=582&&fit.y+fit.height<=417);
  const initial=p.defaultPublisherRect(v);assert(initial.width<=920&&initial.height<=700);
});


test('topic recommendations cover real names and protect edited and locked defaults', async t => {
  const {publisher:p} = await harness(t);
  const entry={id:'topic-tags-test',scope:'game',title:'GPT 制作 GTA 游戏',topic:'AI编程与游戏开发',body:'GPT 制作 GTA 风格开放世界游戏'};
  const sample={title:'GPT 与 GTA',body:entry.body,tags:['明星','gpt','AI']};
  const tags=p.recommendedTags(entry,sample,'bilibili');
  for(const tag of ['AI','游戏','GPT','GTA'])assert.ok(tags.includes(tag),tag);
  assert.ok(!tags.includes('明星'));
  assert.ok(!tags.includes('Unity'));
  const model=p.makeModel(entry,'topic-test');
  const copy={x:{body:'GPT 开发游戏\n\n#GPT #游戏'},xhs:structuredClone(sample),bilibili:structuredClone(sample)};
  p.applyReport(model,{copy,job:null,available_platforms:['x','xhs','bilibili']});
  assert.equal(model.copy.x.body,'GPT 开发游戏');
  assert.ok(model.copy.xhs.tags.includes('GTA'));
  model.copy.xhs.tags=['我自定义'];
  model.edited=true;
  p.applyReport(model,{copy,job:null});
  assert.deepEqual(model.copy.xhs.tags,['我自定义']);
  const locked=p.makeModel({...entry,id:'locked-topic'},'topic-test');
  const job={id:'topic-job',event:'locked-topic',edition:'topic-test',state:'ready',platforms:{xhs:{state:'ready'}}};
  p.applyReport(locked,{copy,job});
  assert.deepEqual(locked.copy.xhs.tags,sample.tags);
});
