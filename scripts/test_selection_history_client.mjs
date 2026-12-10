import assert from 'node:assert/strict';
import test from 'node:test';
import {historyURL, normalizeHistory, mergeHistory, safeHistoryManifest, safeHistoryMediaBase, historicalBatch} from '../site/selection-history.js';
import {originalPrompt} from '../site/generation-prompt.js';

const page = 'https://csdjk.github.io/x-picks-preview/?scope=ai';
const hash = 'a'.repeat(64);
const entry = (id,date,time='06:00:00',extra={}) => ({id,date,edition:date+'T'+time+'+08:00',
  updated_at:date+'T'+time+'+08:00',status:'ready',count:50,source:'scheduled',
  manifest_url:'data/history/'+id+'.json',
  media_base:'https://github.com/csdjk/x-picks-preview/releases/download/batch-20261210/',...extra});
const normalize = (entries,now='2026-12-10T12:00:00+08:00') => normalizeHistory({version:1,entries},page,Date.parse(now));
test('five Beijing calendar days retain all batches and exclude future/expired dates',()=>{
  const rows = [
    entry('old','2026-12-05'),entry('first','2026-12-06'),entry('middle','2026-12-08'),
    entry('early','2026-12-10','06:00:00'),entry('noon','2026-12-10','12:00:00'),entry('future','2026-12-11'),
  ];
  assert.deepEqual(normalize(rows).entries.map(row=>row.id),['noon','early','middle','first']);
  assert.deepEqual(normalize(rows,'2026-12-10T16:00:00Z').entries.map(row=>row.id),['future','noon','early','middle']);
});
test('history routes preserve filters but discard old item and sent collection',()=>{
  const result=new URL(historyURL(hash,page+'&pick=old&view=sent#regenerate'));
  assert.equal(result.searchParams.get('scope'),'ai');
  assert.equal(result.searchParams.get('batch'),hash);
  assert.equal(result.searchParams.has('pick'),false);
  assert.equal(result.searchParams.has('view'),false);
  assert.equal(result.hash,'');
  assert.equal(new URL(historyURL('',result.href)).searchParams.has('batch'),false);
});
test('only project history manifests and loopback batch endpoints are accepted',()=>{
  assert.equal(safeHistoryManifest('data/history/'+hash+'.json',page),new URL('data/history/'+hash+'.json',page).href);
  assert.equal(safeHistoryManifest('http://127.0.0.1:18741/api/selection/batch?id='+hash,page),'http://127.0.0.1:18741/api/selection/batch?id='+hash);
  for (const url of ['https://evil.example/data/history/test.json','javascript:alert(1)','data/history/../latest.json','data/history/%2e%2e/latest.json','/api/selection/batch?id=../secret','http://192.168.1.2/api/selection/batch?id=test'])
    assert.equal(safeHistoryManifest(url,page),'',url);
});
test('history media reject unrelated release repositories and path escapes',()=>{
  assert.ok(safeHistoryMediaBase('https://github.com/csdjk/x-picks-preview/releases/download/batch-20261210/'));
  assert.ok(safeHistoryMediaBase('http://127.0.0.1:18741/api/selection/media/'));
  for (const value of ['https://github.com/other/project/releases/download/foo/','https://evil.example/','http://127.0.0.1/private/','https://github.com/csdjk/x-picks-preview/releases/download/%2fprivate/'])
    assert.equal(safeHistoryMediaBase(value),'');
});
test('v7 historical media map to immutable storage without altering source or prompt',()=>{
  const record=entry(hash,'2026-12-10');
  const prompt=' \tOriginal <style>\r\n\nPrompt  ';
  const batch={version:7,updated_at:record.edition,items:[{id:'item',generation_prompt:{text:prompt},media:{
    path:'media/'+hash+'.png',preview_video:'media/'+hash+'.mp4'}},{id:'removed',media:null}]};
  const copy=JSON.stringify(batch);
  const result=historicalBatch(batch,record,['removed']);
  assert.equal(result.items.length,1);
  assert.equal(result.items[0].media.path,record.media_base+hash+'.png');
  assert.equal(result.items[0].generation_prompt.text,prompt);
  assert.equal(JSON.stringify(batch),copy);
  assert.throws(()=>historicalBatch({...batch,updated_at:'wrong'},record),/不一致/);
  assert.throws(()=>historicalBatch({...batch,version:999},record),/不一致/);
  assert.throws(()=>historicalBatch({...batch,items:[{media:{path:'media/../../other.png'}}]},record),/路径/);
});
test('failed attempts remain distinct from complete selectable batches',()=>{
  const payload=normalize([entry(hash,'2026-12-10'),entry('attempt-one','2026-12-10','12:00:00',{
    status:'failed',count:17,manifest_url:'',media_base:'',message:'页面恢复失败'})]);
  assert.equal(payload.entries.length,2);
  assert.equal(payload.entries[0].status,'failed');
  assert.equal(payload.entries[0].manifest_url,'');
  const local={entries:[{...payload.entries[1],media_base:'http://127.0.0.1:18741/api/selection/media/'}]};
  assert.equal(mergeHistory(payload,local).entries.length,2);
});
test('raw author prompt preserves every character and rejects unsafe source links',()=>{
  const prompt={text:' \r\nEnglish\n中文 <script>alert(1)</script>\t  ',author:'Artist_A',language:'en',
    source_url:'https://x.com/Artist_A/status/2123456789123456789',sha256:hash};
  assert.equal(originalPrompt({generation_prompt:prompt}).text,prompt.text);
  assert.equal(originalPrompt({}),null);
  assert.equal(originalPrompt({generation_prompt:{...prompt,source_url:'javascript:alert(1)'}}),null);
  assert.equal(originalPrompt({generation_prompt:{...prompt,source_url:'https://evil.example/status/2123456789123456789'}}),null);
});

test('local index relative API routes resolve against local origin',()=>{
  const result=normalizeHistory({version:1,entries:[entry(hash,'2026-12-10','06:00:00',{
    manifest_url:'/api/selection/batch?id='+hash,
    media_base:'http://127.0.0.1:18741/api/selection/media/'})]},
    'http://127.0.0.1:18741/',Date.parse('2026-12-10T12:00:00+08:00'));
  assert.equal(result.entries[0].manifest_url,'http://127.0.0.1:18741/api/selection/batch?id='+hash);
});
