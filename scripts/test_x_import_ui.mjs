import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {readFile} from 'node:fs/promises';
import {postLink, importJob, mountXImport} from '../site/x-import.js';

const require = createRequire(import.meta.url);
const {parseHTML} = require(process.env.X_PICKS_DOM_TEST_MODULE ||
  fileURLToPath(new URL('../../Temp/x-picks-ui-dom-test/node_modules/linkedom',import.meta.url)));
const html = await readFile(new URL('../site/index.html', import.meta.url), 'utf8');
const origin = 'http://127.0.0.1:18741';
const id = '2140627330310000001';
const link = 'https://x.com/Artist/status/' + id;
const image = hash => ({path:'/api/x-import/media/' + hash.repeat(64) + '.jpg',
  filename:'img.jpg', source:link, type:'image'});
const job = {id, url:link, state:'ready', edition:'2026-12-10T18:20:00+08:00', updated_at:1780000000,
  entry:{id:'work', title:'手动转稿', topic:'游戏开发', body:'导入正文\n\n'+link, url:link,
    scope:'game', showcase:{post:link}, media:image('a'), attachments:[image('a'),image('b')]}};
const tick = async () => { for (let i=0;i<6;i++) await new Promise(resolve=>setImmediate(resolve)); };
const json = value => ({ok:true, json:async()=>structuredClone(value)});
const get = id => document.getElementById('x-import-' + id);
function setup(t, start = '') {
  const {window} = parseHTML(html);
  let url = new URL(origin + '/' + start);
  const history = {state:null,replaceState(state,unused,next){this.state=state;if(next)url=new URL(next,url)}};
  const values = {window, document:window.document, Event:window.Event, CustomEvent:window.CustomEvent,
    history, localStorage:{getItem:()=>null,setItem(){}}, navigator:{platform:'Win32'},
    matchMedia:query=>({matches:query.includes('reduced-motion'), addEventListener(){}}),
    IntersectionObserver:class{observe(){}unobserve(){}disconnect(){}}, ResizeObserver:class{observe(){}disconnect(){}},
    requestAnimationFrame:callback=>setTimeout(callback,0), cancelAnimationFrame:clearTimeout, fetch:undefined};
  for (const key of [...Object.keys(values),'location']) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,key==='location' ? {get:()=>url,configurable:true} :
      {value:values[key],writable:true,configurable:true});
    t.after(()=>{if (descriptor) Object.defineProperty(globalThis,key,descriptor); else delete globalThis[key];});
  }
  Object.defineProperty(document,'hidden',{value:true,configurable:true});
  Object.defineProperty(window.HTMLSelectElement.prototype,'value',{get(){return this._value??this.options[0]?.value},
    set(value){this._value=value},configurable:true});
  window.HTMLElement.prototype.getBoundingClientRect=()=>({top:0,bottom:0,left:0,right:0,height:0,width:0});
  window.HTMLElement.prototype.scrollIntoView=()=>{};
  const dialog = get('dialog');
  dialog.showModal=()=>{dialog.open=true};
  dialog.close=()=>{dialog.open=false;dialog.dispatchEvent(new Event('close'))};
  return {go(next){url=new URL(next,origin);window.dispatchEvent(new Event('popstate'));}};
}

test('post link keeps snowflakes intact and rejects unrelated hosts',()=>{
  assert.equal(postLink('  '+link+'?s=19  '),link);
  assert.equal(postLink('twitter.com/i/web/status/'+id+'/photo/1'),'https://x.com/i/status/'+id);
  for (const bad of ['https://x.com.evil.com/A/status/11','https://user@x.com/A/status/11',
    'https://x.com/Artist',link+'00',link+'/photo/7','file:///C:/fake','javascript:alert(1)']) assert.throws(()=>postLink(bad));
});

test('media resolves only to the preview service and does not mutate the server record',()=>{
  const result=importJob(job,origin);
  assert.equal(result.entry.media.path,origin+image('a').path);
  assert.equal(result.entry.attachments[1].path,origin+image('b').path);
  assert.equal(job.entry.media.path,image('a').path);
  for (const path of ['//bad.invalid/abc.jpg','/api/x-import/media/../file.jpg','/api/x-import/media/bad.jpg']) {
    assert.throws(()=>importJob({...job,entry:{...job.entry,media:{path}}},origin));
  }
  assert.throws(()=>importJob({...job,entry:{...job.entry,url:'javascript:alert()'}},origin));
});

test('deep link opens imported edition and publisher without submitting, even with the same ID in daily picks',async t=>{
  const browser=setup(t,'?import='+id);
  const calls=[];
  const latest={version:7,date:'2026-12-10',updated_at:'2026-12-10T18:00:00+08:00',
    items:[{...job.entry,title:'每日精选原稿',body:'每日正文',media:null,attachments:[]}]};
  globalThis.fetch=async (request,options={})=>{
    const url=new URL(request,origin);
    calls.push({url,method:options.method || 'GET'});
    if(url.pathname==='/data/latest.json')return json(latest);
    if(url.pathname==='/data/publication.json')return json({removed:[]});
    if(url.pathname==='/api/x-import')return json(url.searchParams.get('id') === id ? job : {items:[job]});
    if(url.pathname==='/api/publish')return json({copy:{x:{body:'X 版本'},xhs:{title:'中文标题',body:'正文',tags:[]}},
      available_platforms:['x','xhs'],job:null});
    return json({version:1,items:[]});
  };
  const query=s=>document.querySelector(s);
  await import('../site/app.js?x-import-dom');
  await tick();
  assert.equal(query('.detail-title')?.textContent,job.entry.title);
  assert.equal(query('.publish-panel').hidden,false);
  assert.equal(query('[data-copy="xhs-body"]').value,'正文');
  assert.equal(query('.detail-source').href,link);
  assert.equal(query('.x-import-strip a').href,origin+image('b').path);
  assert.match(query('.publish-panel .x-import-note').textContent,/仅附主素材/);
  assert.equal(query('#workspace').dataset.edition,latest.updated_at);
  const publisher=calls.find(({url})=>url.pathname==='/api/publish').url;
  assert.equal(publisher.searchParams.get('edition'),job.edition);
  assert.equal(publisher.searchParams.get('event'),job.entry.id);
  query('[data-collection=pending]').click();
  assert.equal(query('.detail-title').textContent,'每日精选原稿');
  assert.equal(location.searchParams.has('import'),false);
  browser.go('/?import='+id);
  await tick();
  assert.equal(query('.detail-title').textContent,job.entry.title);
  assert.equal(query('.publish-panel').hidden,false);
  assert(calls.every(call=>call.method==='GET'));
});

test('one submit starts one import and success opens the result without duplicate clicks',async t=>{
  setup(t);
  let resolveJob;
  const calls=[], selected=[];
  const importer=mountXImport({select:record=>selected.push(record.id),changed(){},inform(){},dismiss(){},
    fetcher:async (url,options)=>{
      if(options.method==='POST') {
        calls.push(options);
        return new Promise(resolve=>{resolveJob=resolve});
      }
      return json({items:[]});
    }});
  importer.open();
  await tick();
  get('url').value=link;
  get('form').dispatchEvent(new Event('submit'));
  get('form').dispatchEvent(new Event('submit'));
  assert.equal(calls.length,1);
  assert.deepEqual(JSON.parse(calls[0].body),{url:link});
  assert.equal(calls[0].headers['X-X-Picks-Action'],'x-import');
  resolveJob(json(job));
  await tick();
  assert.deepEqual(selected,[id]);
  assert.equal(get('dialog').open,false);
  assert.equal(importer.jobFor(importer.entries()[0]).edition,job.edition);
});

test('failed import retries its own URL, closing the dialog keeps results without changing selection',async t=>{
  setup(t);
  let item={id,url:link,state:'error',message:'暂时无法读取'};
  const posts=[],selected=[];
  const controller=mountXImport({select:record=>selected.push(record.id),changed(){},inform(){},dismiss(){},
    fetcher:async (url,options)=>{
      if(options.method==='POST'){
        posts.push(JSON.parse(options.body).url);
        item={...item,state:'running',message:'正在提取素材'};
        return json(item);
      }
      return json({items:[item]});
    }});
  controller.open(); await tick();
  get('items').querySelector('button').click(); await tick();
  assert.deepEqual(posts,[link]);
  assert.match(get('status').textContent,/正在提取素材/);
  get('close').click();
  item=job;
  await controller.refresh();
  assert.equal(controller.entries().length,1);
  assert.deepEqual(selected,[]);
  controller.open(); await tick();
  get('items').querySelector('button').click(); await tick();
  assert.deepEqual(selected,[id]);
  assert.equal(posts.length,1);
});

test('reconvert is explicit, sends only import action, then opens a distinct edition',async t=>{
  setup(t);
  const newer={...job,edition:'2026-12-10T19:20:00+08:00',entry:{...job.entry,body:'新版文案',publish_url:''}};
  const posts=[],selected=[];
  const importer=mountXImport({select:record=>selected.push(record.edition),changed(){},inform(){},dismiss(){},
    fetcher:async (url,options)=>{
      if(options.method==='POST'){
        posts.push(JSON.parse(options.body));
        assert.equal(options.headers['X-X-Picks-Action'],'x-import');
        return json(newer);
      }
      return json({items:[job]});
    }});
  importer.open();await tick();
  const button=get('items').querySelector('[data-regenerate]');
  assert.equal(button.textContent,'重新转稿');
  button.click();await tick();
  assert.deepEqual(posts,[{url:link,regenerate:true}]);
  assert.deepEqual(selected,[newer.edition]);
});
