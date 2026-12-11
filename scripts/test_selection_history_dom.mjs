import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {readFile} from 'node:fs/promises';
import {mountBatchHistory} from '../site/selection-history.js';
import {mountGenerationPrompt} from '../site/generation-prompt.js';

// Test-only DOM dependency; no runtime site package is required.
// npm install --prefix ../Temp/x-picks-ui-dom-test --no-save --no-package-lock linkedom@0.18.12
const require = createRequire(import.meta.url);
const {parseHTML} = require(process.env.X_PICKS_DOM_TEST_MODULE ||
  fileURLToPath(new URL('../../Temp/x-picks-ui-dom-test/node_modules/linkedom',import.meta.url)));
const tick = () => new Promise(resolve => setImmediate(resolve));
function dom(t, html='<html><body></body></html>') {
  const {window} = parseHTML(html);
  const values={window,document:window.document,Event:window.Event,CustomEvent:window.CustomEvent};
  const descriptors = Object.fromEntries(Object.keys(values).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for (const [key,value] of Object.entries(values)) Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  window.HTMLElement.prototype.focus=function(){window.document._focus=this};
  t.after(()=>{for(const [key,value] of Object.entries(descriptors)) {
    if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];
  }});
  return window;
}
const hash='a'.repeat(64);
const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const edition=today+'T06:00:00+08:00';
const record={id:hash,date:today,edition,updated_at:edition,count:50,status:'ready',source:'scheduled',
  manifest_url:'data/history/'+hash+'.json',media_base:'https://github.com/csdjk/x-picks-preview/releases/download/x-picks-history-media-v1/'};
test('actual DOM shows literal original text and copies its unmodified string', async t=>{
  dom(t);
  const container=document.createElement('section');document.body.append(container);
  const text='  Original <img onerror="x()">\r\n第二行\n\n\tKeep  spaces  ';
  let copied;
  mountGenerationPrompt(container,{generation_prompt:{text,author:'Artist',language:'en',source_url:'https://x.com/Artist/status/2123456789123456789'}},
    {copy:async value=>{copied=value;return true},inform:assert.fail});
  assert.equal(container.hidden,false);
  assert.equal(container.querySelector('pre').textContent,text);
  assert.equal(container.querySelector('img'),null);
  assert.equal(container.querySelector('details').hasAttribute('open'),false);
  container.querySelector('button').click();
  await tick();
  assert.equal(copied,text);
  assert.equal(container.querySelector('button').textContent,'已复制');
  assert.equal(container.querySelector('a').textContent,'@Artist ↗');
  mountGenerationPrompt(container,{},{copy:assert.fail,inform:assert.fail});
  assert.equal(container.hidden,true);
});
test('history DOM renders published batch immediately while local connection is pending',async t=>{
  dom(t,'<html><body><button id="open"></button><section id="panel" hidden><header class="batch-history-heading"><h2>选题历史</h2><button id="close"></button></header><a id="latest"></a><div id="list"></div><p id="status"></p><button data-history-retry></button></section></body></html>');
  let resolveLocal;
  const waiting=new Promise(resolve=>{resolveLocal=resolve});
  const byId=id=>document.getElementById(id);
  const selections=[];
  const ui=mountBatchHistory({button:byId('open'),panel:byId('panel'),list:byId('list'),status:byId('status'),
    latest:byId('latest'),close:byId('close'),href:()=> 'https://csdjk.github.io/x-picks-preview/',
    select:async id=>{selections.push(id);return true},inform:assert.fail,
    fetcher:async url=>{
      if(String(url).includes('/api/'))return waiting;
      return {ok:true,json:async()=>({version:1,current_edition:edition,entries:[record]})};
    }});
  ui.setCurrent('',edition);
  byId('open').click();
  assert.equal(byId('panel').hidden,false);
  const found=await Promise.race([ui.find(hash),new Promise((_,reject)=>setTimeout(()=>reject(new Error('blocked by local service')),250))]);
  assert.equal(found.id,hash);
  assert.equal(byId('list').querySelectorAll('a').length,1);
  assert.equal(byId('list').querySelector('a').getAttribute('aria-current'),'true');
  byId('list').querySelector('a').click();await tick();
  assert.deepEqual(selections,[hash]);assert.equal(byId('panel').hidden,true);
  resolveLocal({ok:true,json:async()=>({version:1,entries:[{...record,id:'attempt-job',status:'failed',manifest_url:'',media_base:'',message:'X 页面恢复失败'}]})});
  await ui.refresh();
  assert.equal(byId('list').querySelectorAll('details').length,1);
  assert.equal(byId('list').querySelector('details p').textContent,'X 页面恢复失败');
  assert.equal(byId('list').querySelector('details a'),null);
  byId('open').click();
  const escape=new Event('keydown');escape.key='Escape';document.dispatchEvent(escape);
  assert.equal(byId('panel').hidden,true);
  await ui.refresh();
});
test('full app loads v7 and old batch keeps sent state without overwriting latest view',async t=>{
  const html=await readFile(new URL('../site/index.html',import.meta.url),'utf8');
  const window=dom(t,html);
  let url=new URL('http://127.0.0.1:18741/');
  const memory=new Map([['x-picks-user-state-v1',JSON.stringify({sent:{status:'posted'}})]]);
  const stack=[];
  const history={state:null,pushState(state,unused,next){stack.push(url.href);this.state=state;if(next)url=new URL(next,url)},
    replaceState(state,unused,next){this.state=state;if(next)url=new URL(next,url)},back(){url=new URL(stack.pop());window.dispatchEvent(new Event('popstate'))}};
  const source='https://example.com/work';
  const item=id=>({id,title:id==='new'?'当前作品':'历史作品',scope:'ai',topic:'AI 艺术',body:'分享一个画面！\n\n'+source,url:source,
    sources:[{label:'作者',url:source}],media:null});
  const latest={version:7,date:today,updated_at:today+'T12:00:00+08:00',items:[item('new'),item('sent')]};
  const prior={version:7,date:today,updated_at:edition,items:[item('old'),item('sent')]};
  const values={history,localStorage:{getItem:key=>memory.get(key)||null,setItem:(key,value)=>memory.set(key,value)},
    matchMedia:()=>({matches:false,addEventListener(){}}),
    IntersectionObserver:class{observe(){}unobserve(){}disconnect(){}},
    ResizeObserver:class{observe(){}unobserve(){}disconnect(){}},
    requestAnimationFrame:callback=>setTimeout(callback,0),cancelAnimationFrame:clearTimeout,
    getComputedStyle:()=>({getPropertyValue:()=> '0'}),
    navigator:{platform:'Win32',clipboard:{writeText:async()=>{}}},
    fetch:async input=>{
      const name=String(input);
      let value;
      if(name==='data/latest.json')value=latest;
      else if(name==='data/publication.json')value={removed:[]};
      else if(name==='data/history.json'||name.includes('/api/selection/history'))value={version:1,current_edition:latest.updated_at,entries:[record]};
      else if(name.includes('/data/history/'))value=prior;
      else value={version:1,items:[]};
      return {ok:true,json:async()=>structuredClone(value)};
    }};
  const descriptors=Object.fromEntries([...Object.keys(values),'location'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const [key,value]of Object.entries(values))Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  Object.defineProperty(globalThis,'location',{get:()=>url,configurable:true});
  t.after(()=>{for(const [key,value]of Object.entries(descriptors)){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key]}});
  Object.defineProperty(document,'hidden',{value:true,configurable:true});
  Object.defineProperty(window.HTMLSelectElement.prototype,'value',{get(){return this._value??this.options[0]?.value},set(value){this._value=value},configurable:true});
  window.HTMLElement.prototype.getBoundingClientRect=()=>({top:0,bottom:0,left:0,right:0,height:0,width:0});
  window.HTMLElement.prototype.scrollIntoView=()=>{};
  window.scrollTo=()=>{};
  await import('../site/app.js?dom-test');
  for(let i=0;i<8;i++)await tick();
  assert.equal(document.getElementById('workspace').dataset.edition,latest.updated_at);
  assert.equal(document.querySelectorAll('#list .card').length,1);
  assert.equal(document.querySelector('#list .card').dataset.entry,'new');
  document.getElementById('batch-history-open').click();
  for(let i=0;i<5;i++)await tick();
  document.querySelector('#batch-history-list a').click();
  for(let i=0;i<8;i++)await tick();
  assert.equal(url.searchParams.get('batch'),hash);
  assert.equal(document.getElementById('title').textContent,'历史精选');
  assert.equal(document.getElementById('pending-label').textContent,'本批选题');
  assert.equal(document.querySelectorAll('#list .card').length,2);
  assert.equal(document.querySelector('#list [data-entry="sent"] .card-state').textContent,'已发送');
  assert.equal(document.getElementById('workspace').dataset.latestEdition,latest.updated_at);
  document.getElementById('return-latest').click();
  for(let i=0;i<8;i++)await tick();
  assert.equal(url.searchParams.has('batch'),false);
  assert.equal(document.querySelectorAll('#list .card').length,1);
  assert.equal(document.querySelector('#list .card').dataset.entry,'new');
  assert.equal(document.getElementById('pending-label').textContent,'待发送');
});

test('scheduled failure retry preserves slot and displays retained progress in one status line',async t=>{
  const html=await readFile(new URL('../site/index.html',import.meta.url),'utf8');
  const window=dom(t,html);
  const nowEdition=today+'T12:00:00+08:00';
  document.getElementById('workspace').dataset.edition=edition;
  document.getElementById('workspace').dataset.latestEdition=nowEdition;
  Object.defineProperty(document,'hidden',{value:true,configurable:true});
  const storage=new Map();
  const posts=[];
  const values={
    location:new URL('http://127.0.0.1:18741/'),
    navigator:{platform:'Win32'},
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
    fetch:async (url,options={})=>{
      if(options.method==='POST')posts.push(JSON.parse(options.body));
      return {ok:true,json:async()=>({state:options.method==='POST'?'running':'failed',job_id:'schedule-job',
        base_edition:edition,source:'scheduled',slot:edition,completed:17,target:50,
        phase:options.method==='POST'?'recover':'research',message:options.method==='POST'?'保留已有进度继续研究':'页面恢复失败'})};
    },
  };
  const descriptors=Object.fromEntries(Object.keys(values).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const [key,value]of Object.entries(values))Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  t.after(()=>{for(const [key,value]of Object.entries(descriptors)){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key]}});
  await import('../site/regenerate.js?dom-retry-test');
  for(let i=0;i<4;i++)await tick();
  assert.equal(document.querySelector('.regenerate-label').textContent,'重试');
  assert.match(document.getElementById('regenerate-status').textContent,/页面恢复失败.*17 \/ 50/);
  document.getElementById('regenerate').click();
  for(let i=0;i<4;i++)await tick();
  assert.deepEqual(posts,[{edition:nowEdition,source:'scheduled',slot:edition}]);
  assert.equal(document.querySelector('.regenerate-label').textContent,'生成中');
  assert.equal(document.getElementById('regenerate-status').textContent,'保留已有进度继续研究 · 已整理 17 / 50 条');
});
