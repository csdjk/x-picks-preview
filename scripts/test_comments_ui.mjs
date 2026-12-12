import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {commentsEndpoint,safeCommentSource,normalizeCommentsStatus,normalizeCommentItems,commentLength,
  commentSendProblem,commentCountdown,sameCommentAccount,mountComments} from '../site/comments.js';
const require=createRequire(import.meta.url);
const {parseHTML}=require(process.env.X_PICKS_DOM_TEST_MODULE||
  fileURLToPath(new URL('../../Temp/x-picks-ui-dom-test/node_modules/linkedom',import.meta.url)));
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const flush=async()=>{for(let i=0;i<8;i++)await tick()};
const stamp='2026-12-10T13:30:00+08:00';
const binding={platform:'x',account_id:'verified-x-owner',handle:'fixture_owner',display_name:'Fixture',profile_id:'Default',verified_at:stamp};
const xhsBinding={platform:'xhs',account_id:'verified-xhs-owner',display_name:'游戏创作',profile_id:'Default',verified_at:stamp};
const reply=value=>({ok:true,status:200,json:async()=>structuredClone(value)});
const hold=()=>{let resolve;const promise=new Promise(done=>{resolve=done});return {promise,resolve}};
function item(extra={}){
  return {id:'comment-1',platform:'x',source_id:'2123456789123456789',source_url:'https://x.com/fixture_author/status/2123456789123456789',
    author:'开发者',author_handle:'fixture_author',text:'新的角色动画演示，手掌会贴着障碍物移动。',context:[{author:'作者',text:'演示还在开发中。'}],
    media:[],metrics:{views:12000},draft:'手指碰到凸起时分开停住，这个细节好自然！',revision:1,state:'ready',account:binding,
    reason:'角色动画的接触细节适合具体讨论。',created_at:stamp,updated_at:stamp,...extra};
}
function status(extra={}){
  return {version:1,settings:{enabled:true,collection_times:['06:00','12:00','18:00'],timezone:'Asia/Shanghai',min_interval_seconds:30,max_interval_seconds:60},
    accounts:{x:binding,xhs:xhsBinding},collection:{state:'ready',phase:'draft',updated_at:stamp},
    queue:{paused:false,state:'idle',next_send_at:null,items:[]},counts:{pending:1,queued:0,sent:0},...extra};
}
function environment(t){
  const {window}=parseHTML('<html><body><button id="open">评论</button><main id="workspace" data-edition="untouched"><video id="playing"></video></main></body></html>');
  const previous=Object.fromEntries(['document','window','Event'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const [key,value] of Object.entries({document:window.document,window,Event:window.Event}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  window.HTMLElement.prototype.focus=function(){document._focused=this};
  Object.defineProperty(window.HTMLSelectElement.prototype,'value',{configurable:true,
    get(){return [...this.options].find(option=>option.hasAttribute('selected'))?.value||this.options[0]?.value||''},
    set(value){for(const option of this.options)if(option.value===value)option.setAttribute('selected','');else option.removeAttribute('selected')}});
  Object.defineProperty(document,'hidden',{value:false,configurable:true});
  t.after(()=>{window._disposeComments?.();for(const [key,descriptor] of Object.entries(previous)){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key]}});
  return window;
}
function mount(t,handler){
  const window=environment(t),requests=[],notices=[];
  const ui=mountComments({button:document.getElementById('open'),href:()=> 'https://csdjk.github.io/x-picks-preview/',
    inform:message=>notices.push(message),fetcher:async(url,options={})=>{
      requests.push({url:new URL(url),options});
      if(handler)return handler(new URL(url),options);
      return reply(url.pathname.endsWith('/status')?status():{items:[item()]});
    }});
  window._disposeComments=()=>ui.destroy();return {ui,notices,requests};
}
const card=()=>document.querySelector('.comment-card');
const byText=(text,root=document)=>[...root.querySelectorAll('button')].find(button=>button.textContent===text&&!button.hidden);

test('comment data only uses local service routes and native post links',()=>{
  assert.equal(commentsEndpoint('https://csdjk.github.io/x-picks-preview/').href,'http://127.0.0.1:18741/api/comments/status');
  assert.equal(commentsEndpoint('http://localhost:18742/','items',{view:'sent',platform:'xhs'}).href,'http://localhost:18742/api/comments/items?view=sent&platform=xhs');
  assert.throws(()=>commentsEndpoint('https://csdjk.github.io/','../status'));
  assert.throws(()=>commentsEndpoint('https://csdjk.github.io/','items',{view:'anything'}));
  assert.equal(safeCommentSource('javascript:alert(1)'),'');
  assert.equal(safeCommentSource('https://x.com.evil.invalid/u/status/123456789'),'');
  assert.equal(safeCommentSource('https://x.com/fixture_author/status/2123456789123456789','xhs'),'');
  assert.equal(safeCommentSource('https://u:secret@x.com/u/status/123456789'),'');
  assert.equal(safeCommentSource('https://x.com/settings/profile'),'');
  assert.equal(safeCommentSource('https://www.xiaohongshu.com/explore/69226fd8000000001a028c36?xsec_token=private','xhs'),
    'https://www.xiaohongshu.com/explore/69226fd8000000001a028c36?xsec_token=private');
});
test('draft validation uses platform length rules and rejects unverified or switched accounts',()=>{
  assert.equal(commentLength('  好🙂  '),4);
  assert.equal(commentLength('  好🙂  ','xhs'),2);
  assert.match(commentSendProblem(item(),'a'.repeat(281),{x:binding}),/超出 X 长度/);
  assert.equal(commentSendProblem(item(),'🙂'.repeat(140),{x:binding}),'');
  assert.match(commentSendProblem(item(),'🙂'.repeat(141),{x:binding}),/超出 X 长度/);
  assert.match(commentSendProblem(item(),'',{x:binding}),/写一句/);
  assert.match(commentSendProblem(item(),'具体观察',{x:{...binding,profile_id:'Another'}}),/账号/);
  assert.match(commentSendProblem(item(),'具体观察',{}),/账号/);
  assert.match(commentSendProblem(item({state:'uncertain'}),'具体观察',{x:binding}),/不能发送/);
  assert.equal(sameCommentAccount(binding,{...binding,display_name:'改名'}),true);
  assert.equal(sameCommentAccount(binding,{...binding,account_id:'someone-else'}),false);
  assert.equal(commentCountdown('2026-12-10T13:30:40+08:00',Date.parse(stamp)),40);
  assert.equal(commentCountdown('2026-12-10T13:29:00+08:00',Date.parse(stamp)),0);
  assert.equal(commentCountdown('invalid'),null);
});
test('invalid candidates cannot become sendable cards',()=>{
  assert.throws(()=>normalizeCommentsStatus(status({queue:{paused:'false'}})));
  assert.deepEqual(normalizeCommentItems({items:[item({id:'../secret'}),item({state:'invented'}),item({source_url:'https://evil.invalid'})]}),[]);
  assert.equal(normalizeCommentItems({items:[item()]}).length,1);
  assert.equal(normalizeCommentItems({items:[item({id:'x:2123456789123456789'})]}).length,1);
});
test('opening and closing preserves the selected topic and running video',async t=>{
  const {ui,requests}=mount(t),video=document.getElementById('playing');let paused=0;video.pause=()=>paused++;
  ui.open();await ui.refresh();
  assert.equal(document.querySelector('#comments-panel').hidden,false);
  assert.equal(card().querySelector('.comment-input').value,item().draft);
  assert.match(card().querySelector('.comment-account').textContent,/@fixture_owner/);
  assert.equal(card().querySelector('details').hasAttribute('open'),false);
  assert.equal(requests.every(request=>request.url.hostname==='127.0.0.1'&&request.options.cache==='no-store'&&request.options.credentials==='omit'),true);
  const escape=new Event('keydown');escape.key='Escape';document.dispatchEvent(escape);
  assert.equal(document.querySelector('#comments-panel').hidden,true);
  assert.equal(document.getElementById('workspace').dataset.edition,'untouched');
  assert.equal(document.getElementById('playing'),video);assert.equal(paused,0);
  assert.equal(requests.filter(request=>request.options.method==='POST').length,0);
});
test('source and draft HTML is rendered only as text',async t=>{
  const source=item({text:'<img src=x onerror="steal()">',draft:'<script>unsafe()</script>'});
  const {ui}=mount(t,url=>reply(url.pathname.endsWith('/status')?status():{items:[source]}));
  ui.open();await ui.refresh();
  assert.equal(card().querySelector('img'),null);assert.equal(card().querySelector('script'),null);
  assert.equal(card().querySelector('.comment-input').value,source.draft);
  assert.equal(card().querySelector('blockquote').textContent,source.text);
});
test('polling does not replace the editor, expanded source, or unsaved text',async t=>{
  const {ui}=mount(t);ui.open();await ui.refresh();
  const editor=card().querySelector('textarea'),details=card().querySelector('details');
  editor.value='我的具体观察';editor.dispatchEvent(new Event('input',{bubbles:true}));details.open=true;
  await ui.refresh();
  assert.equal(card().querySelector('textarea'),editor);
  assert.equal(editor.value,'我的具体观察');assert.equal(card().querySelector('details'),details);assert.equal(details.open,true);
  ui.close();ui.open();await ui.refresh();assert.equal(editor.value,'我的具体观察');
  const unload=new Event('beforeunload',{cancelable:true});window.dispatchEvent(unload);assert.equal(unload.defaultPrevented,true);
});
test('per-item publish sends exact visible text and revision once, then moves out of pending',async t=>{
  const response=hold();let posts=0,data=item(),current=status();
  const {ui,notices}=mount(t,async(url,options)=>{
    if(options.method==='POST'){
      posts++;const request=JSON.parse(options.body);
      assert.deepEqual(request,{action:'enqueue',id:'comment-1',revision:1,draft:'我改过的观察🙂',account_id:'verified-x-owner'});
      current=status({counts:{pending:0,queued:1,sent:0},queue:{paused:false,state:'waiting',items:[{id:'job-1',state:'queued'}]}});
      data={...data,state:'queued',job:{id:'job-1',state:'queued',approval:{text:request.draft}}};
      return response.promise;
    }
    return reply(url.pathname.endsWith('/status')?current:{items:url.searchParams.get('view')==='pending'&&data.state==='ready'?[data]:[]});
  });
  ui.open();await ui.refresh();
  const editor=card().querySelector('textarea');editor.value='  我改过的观察🙂  ';editor.dispatchEvent(new Event('input',{bubbles:true}));
  const publish=byText('发布评论',card());publish.click();publish.click();await tick();
  assert.equal(posts,1);assert.equal(publish.disabled,true);assert.equal(publish.textContent,'正在处理…');
  response.resolve(reply({ok:true,item:data}));await flush();
  assert.equal(document.querySelectorAll('.comment-card').length,0);
  assert.ok(notices.some(text=>text.includes('加入发送队列')));
  assert.equal(notices.some(text=>text.includes('已发送')),false);
});
test('one button queues every reviewed draft with a single batch request',async t=>{
  const rows=[item(),item({id:'comment-2'})];
  let posted=[],pendingRows=rows.slice(),current=status({counts:{pending:2,queued:0,sent:0}});
  const {ui,notices}=mount(t,(url,options)=>{
    if(options.method==='POST'){
      posted.push(JSON.parse(options.body));
      pendingRows=[];
      current=status({counts:{pending:0,queued:2,sent:0},
        queue:{paused:false,state:'waiting',items:[{id:'job-1',state:'queued'},{id:'job-2',state:'queued'}]}});
      return reply({ok:true,count:2,skipped:[],items:rows.map(row=>({...row,state:'queued',revision:row.revision+1}))});
    }
    return reply(url.pathname.endsWith('/status')?current:{items:pendingRows});
  });
  ui.open();await ui.refresh();
  const batch=document.querySelector('[data-comments-enqueue-all]');
  assert.equal(batch.hidden,false);assert.equal(batch.disabled,false);
  batch.click();await tick();
  assert.equal(posted.length,0);assert.equal(batch.textContent,'确认加入 2 条');
  batch.click();await flush();
  assert.equal(posted.length,1);
  assert.deepEqual(posted[0],{action:'enqueue_batch',items:[
    {id:'comment-1',revision:1,draft:item().draft,account_id:'verified-x-owner'},
    {id:'comment-2',revision:1,draft:item().draft,account_id:'verified-x-owner'}]});
  assert.equal(document.querySelectorAll('.comment-card').length,0);
  assert.ok(notices.some(text=>text.includes('加入发送队列')));
  assert.equal(notices.some(text=>text.includes('已发送')),false);
});
test('batch keeps unsaved text, excludes unverified rows and reports what was skipped',async t=>{
  const rows=[item(),item({id:'comment-2'})];
  let posted=[];
  const {ui,notices}=mount(t,(url,options)=>{
    if(options.method==='POST'){
      posted.push(JSON.parse(options.body));
      return reply({ok:true,count:1,items:[{...rows[0],state:'queued',revision:2}],
        skipped:[{id:'comment-2',message:'这条评论已变化，请刷新后查看'}]});
    }
    return reply(url.pathname.endsWith('/status')?status({counts:{pending:2,queued:0,sent:0},
      accounts:{x:{...binding,account_id:'someone-else'},xhs:xhsBinding}}):{items:rows});
  });
  ui.open();await ui.refresh();
  const batch=document.querySelector('[data-comments-enqueue-all]');
  const editors=[...document.querySelectorAll('.comment-input')];
  assert.equal(batch.disabled,true);
  assert.equal(editors.length,2);
  assert.match(document.querySelector('.comment-feedback').textContent,/账号尚未核实/);
  assert.equal(posted.length,0);
});
test('batch sends the edited text and surfaces per-row rejections',async t=>{
  const rows=[item(),item({id:'comment-2'})];
  let posted=[];
  const {ui,notices}=mount(t,(url,options)=>{
    if(options.method==='POST'){
      posted.push(JSON.parse(options.body));
      return reply({ok:true,count:1,items:[{...rows[0],state:'queued',revision:2}],
        skipped:[{id:'comment-2',message:'这条评论已变化，请刷新后查看'}]});
    }
    return reply(url.pathname.endsWith('/status')?status({counts:{pending:2,queued:0,sent:0}}):{items:rows});
  });
  ui.open();await ui.refresh();
  const editor=document.querySelector('.comment-input');
  editor.value='  我改过的观察🙂  ';editor.dispatchEvent(new Event('input',{bubbles:true}));
  const batch=document.querySelector('[data-comments-enqueue-all]');
  batch.click();await tick();batch.click();await flush();
  assert.equal(posted.length,1);
  assert.equal(posted[0].items[0].draft,'我改过的观察🙂');
  assert.ok(notices.some(text=>text.includes('1 条需要先处理')&&text.includes('已变化')));
});
test('a changed draft remains preserved and requires reloading before approval',async t=>{
  let data=item();const {ui,requests}=mount(t,url=>reply(url.pathname.endsWith('/status')?status():{items:[data]}));
  ui.open();await ui.refresh();
  const editor=card().querySelector('textarea');editor.value='本地修改';editor.dispatchEvent(new Event('input',{bubbles:true}));
  data=item({revision:2,draft:'服务器新草稿'});await ui.refresh();
  assert.equal(editor.value,'本地修改');assert.equal(byText('发布评论',card()).disabled,true);
  assert.match(card().querySelector('.comment-feedback').textContent,/另一处更新/);
  byText('载入新草稿',card()).click();assert.equal(editor.value,'服务器新草稿');
  byText('恢复我的修改',card()).click();assert.equal(editor.value,'本地修改');
  assert.equal(byText('发布评论',card()).disabled,false);
  assert.equal(requests.filter(request=>request.options.method==='POST').length,0);
});
test('save writes only the draft and uses the returned revision for a later publish',async t=>{
  let data=item(),posted=[];
  const {ui}=mount(t,(url,options)=>{
    if(options.method==='POST'){
      const body=JSON.parse(options.body);posted.push(body);
      data={...data,draft:body.draft,revision:data.revision+1,state:body.action==='enqueue'?'queued':'ready'};
      return reply({ok:true,item:data});
    }
    return reply(url.pathname.endsWith('/status')?status():{items:data.state==='ready'?[data]:[]});
  });
  ui.open();await ui.refresh();
  const editor=card().querySelector('textarea');editor.value='修改后的草稿';editor.dispatchEvent(new Event('input',{bubbles:true}));
  byText('保存草稿',card()).click();await flush();
  assert.equal(posted[0].action,'save');assert.equal(posted[0].revision,1);
  byText('发布评论',card()).click();await flush();
  assert.equal(posted[1].action,'enqueue');assert.equal(posted[1].revision,2);assert.equal(posted[1].draft,'修改后的草稿');
});
test('an account mismatch disables sending without changing the user text',async t=>{
  const {ui}=mount(t,url=>reply(url.pathname.endsWith('/status')?status({accounts:{x:{...binding,account_id:'other-account'}}}):{items:[item()]}));
  ui.open();await ui.refresh();
  assert.equal(byText('发布评论',card()).disabled,true);
  assert.match(card().querySelector('.comment-feedback').textContent,/账号尚未核实/);
  assert.equal(card().querySelector('textarea').value,item().draft);
});
test('uncertain delivery can only be reconciled and never offers resend',async t=>{
  let body;
  const data=item({state:'uncertain',job:{id:'job-uncertain',state:'uncertain',message:'页面提交后失去连接。',approval:{text:'已经确认的文本'}}});
  const {ui}=mount(t,(url,options)=>{
    if(options.method==='POST'){body=JSON.parse(options.body);return reply({ok:true})}
    return reply(url.pathname.endsWith('/status')?status():{items:[data]});
  });
  ui.open();await ui.refresh();
  assert.equal(byText('发布评论',card()),undefined);assert.equal(byText('取消发送',card()),undefined);
  assert.equal(card().querySelector('textarea').hidden,true);
  assert.equal(card().querySelector('.comment-sent-copy').textContent,'已经确认的文本');
  byText('核实结果',card()).click();await flush();
  assert.deepEqual(body,{action:'reconcile',job_id:'job-uncertain'});
});
test('queue pause and unsent cancellation only target the queue job',async t=>{
  let current=status({counts:{pending:0,queued:1,sent:0},queue:{paused:false,state:'waiting',next_send_at:new Date(Date.now()+45000).toISOString(),items:[{id:'job-1',state:'queued'}]}});
  const queued=item({state:'queued',job:{id:'job-1',state:'queued',approval:{text:'批准的评论',account:binding}}}),posts=[];
  const {ui}=mount(t,(url,options)=>{
    if(options.method==='POST'){
      const body=JSON.parse(options.body);posts.push(body);
      if(body.action==='pause')current={...current,queue:{...current.queue,paused:true}};
      if(body.action==='resume')current={...current,queue:{...current.queue,paused:false}};
      return reply({ok:true,status:current});
    }
    return reply(url.pathname.endsWith('/status')?current:{items:url.searchParams.get('view')==='queue'?[queued]:[]});
  });
  ui.open();await ui.refresh();ui.selectView('queue');await flush();
  assert.match(document.querySelector('[data-comments-queue-state]').textContent,/约 .* 秒后继续/);
  document.querySelector('[data-comments-pause]').click();await flush();
  assert.deepEqual(posts[0],{action:'pause'});
  assert.equal(document.querySelector('[data-comments-pause]').textContent,'继续');
  byText('取消发送',card()).click();await flush();
  assert.deepEqual(posts[1],{action:'cancel',job_id:'job-1'});
});
test('sent history shows the approved text, account, and verified receipt without an editor',async t=>{
  const data=item({state:'sent',draft:'后来更新的候选草稿',job:{id:'job-1',state:'sent',sent_at:stamp,
    approval:{text:'实际确认的评论',account:binding},receipt:{comment_url:'https://x.com/fixture_owner/status/2123456789123456790'}}});
  const {ui}=mount(t,url=>reply(url.pathname.endsWith('/status')?status({counts:{pending:0,queued:0,sent:1}}):{items:url.searchParams.get('view')==='sent'?[data]:[]}));
  ui.open();await ui.refresh();ui.selectView('sent');await flush();
  assert.equal(card().querySelector('textarea').hidden,true);
  assert.equal(card().querySelector('.comment-sent-copy').textContent,'实际确认的评论');
  assert.match(card().querySelector('.comment-account').textContent,/fixture_owner/);
  assert.equal(card().querySelector('.comment-receipt a').href,data.job.receipt.comment_url);
  assert.match(card().querySelector('.comment-receipt').textContent,/北京时间/);
});
test('collection starts once but never confirms any comment',async t=>{
  const pending=hold(),posts=[];let current=status();
  const {ui}=mount(t,(url,options)=>{
    if(options.method==='POST'){posts.push(JSON.parse(options.body));return pending.promise}
    return reply(url.pathname.endsWith('/status')?current:{items:[]});
  });
  ui.open();await ui.refresh();
  const run=document.querySelector('[data-comments-collect]');run.click();run.click();await tick();assert.equal(posts.length,1);
  current=status({collection:{id:'collect-1',state:'running',phase:'collect',message:'读取合适的帖子'}});
  pending.resolve(reply({ok:true,status:current}));await flush();
  assert.deepEqual(posts,[{action:'collect',platform:'x'}]);assert.equal(run.disabled,true);assert.equal(run.textContent,'准备中…');
});
test('service failures leave drafts visible, stop approval, and expose only a local reconnect route',async t=>{
  let failed=false;
  const {ui}=mount(t,url=>{if(failed)throw new Error('offline');return reply(url.pathname.endsWith('/status')?status():{items:[item()]})});
  ui.open();await ui.refresh();const editor=card().querySelector('textarea');
  editor.value='留住这段修改';editor.dispatchEvent(new Event('input',{bubbles:true}));
  failed=true;await ui.refresh();
  assert.equal(editor.value,'留住这段修改');assert.equal(byText('发布评论',card()).disabled,true);
  assert.match(document.querySelector('[data-comments-state]').textContent,/无法连接本机/);
  assert.equal(document.querySelector('[data-comments-reconnect]').hidden,false);
});
test('a first connection does not flash an empty or disconnected workbench',async t=>{
  const wait=hold();const {ui}=mount(t,async url=>{await wait.promise;return reply(url.pathname.endsWith('/status')?status():{items:[item()]})});
  ui.open();
  assert.match(document.querySelector('.comments-empty').textContent,/正在读取/);
  assert.doesNotMatch(document.querySelector('#comments-panel').textContent,/暂时没有|打开本机工作台/);
  wait.resolve();await ui.refresh();assert.ok(card());
});

test('skip can be undone with the exact returned revision and keeps an unsaved edit',async t=>{
  let data=item(),requests=[];
  const {ui}=mount(t,(url,options)=>{
    if(options.method==='POST'){
      const body=JSON.parse(options.body);requests.push(body);
      data={...data,state:body.action==='skip'?'skipped':'ready',revision:data.revision+1};
      return reply({ok:true,item:data});
    }
    return reply(url.pathname.endsWith('/status')?status():{items:data.state==='ready'?[data]:[]});
  });
  ui.open();await ui.refresh();
  const editor=card().querySelector('textarea');editor.value='这段修改不要丢';editor.dispatchEvent(new Event('input',{bubbles:true}));
  byText('跳过',card()).click();await flush();
  assert.equal(document.querySelectorAll('.comment-card').length,0);
  assert.equal(document.querySelector('.comments-undo').hidden,false);
  document.querySelector('[data-comments-undo]').click();await flush();
  assert.deepEqual(requests[1],{action:'restore',id:'comment-1',revision:2});
  assert.equal(card().querySelector('textarea').value,'这段修改不要丢');
  assert.equal(document.querySelector('.comments-undo').hidden,true);
});
test('partial collection warnings are compact and do not remove existing drafts',async t=>{
  const current=status({collection:{state:'ready',count:1,warnings:['小红书登录待处理'],coverage:[{platform:'x',posts:8,message:'已读取原帖'}]}});
  const {ui}=mount(t,url=>reply(url.pathname.endsWith('/status')?current:{items:[item()]}));
  ui.open();await ui.refresh();
  const detail=document.querySelector('.comments-coverage');
  assert.equal(detail.hidden,false);assert.equal(detail.hasAttribute('open'),false);
  assert.match(detail.querySelector('summary').textContent,/1 项提示/);
  assert.match(detail.textContent,/小红书登录待处理/);assert.match(detail.textContent,/8 条已读取/);
  assert.ok(card());assert.equal(byText('发布评论',card()).disabled,false);
});
test('a queue containing only uncertain results does not promise another send',async t=>{
  const current=status({counts:{pending:0,queued:1,sent:0},queue:{paused:false,state:'idle',next_send_at:new Date(Date.now()+45000).toISOString(),
    items:[{id:'job-unknown',state:'uncertain'}]}});
  const {ui}=mount(t,url=>reply(url.pathname.endsWith('/status')?current:{items:[]}));
  ui.open();await ui.refresh();
  assert.equal(document.querySelector('[data-comments-queue-state]').textContent,'1 条结果待核实');
  assert.doesNotMatch(document.querySelector('[data-comments-queue-state]').textContent,/下一条|排队/);
});

test('server ranking changes do not move an open editor while new posts append',async t=>{
  const first=item(),second=item({id:'comment-2',source_id:'2123456789123456791',source_url:'https://x.com/other/status/2123456789123456791'});
  let values=[first,second];
  const {ui}=mount(t,url=>reply(url.pathname.endsWith('/status')?status():{items:values}));
  ui.open();await ui.refresh();
  const editor=card().querySelector('textarea');editor.value='继续编辑中';editor.dispatchEvent(new Event('input',{bubbles:true}));
  values=[second,first,item({id:'comment-3',source_id:'2123456789123456792',source_url:'https://x.com/other/status/2123456789123456792'})];
  await ui.refresh();
  assert.deepEqual([...document.querySelectorAll('.comment-card')].map(node=>node.dataset.commentId),['comment-1','comment-2','comment-3']);
  assert.equal(card().querySelector('textarea'),editor);assert.equal(editor.value,'继续编辑中');
});

test('IME Escape stays inside composition while ordinary Escape closes only this panel',async t=>{
  const {ui}=mount(t);ui.open();await ui.refresh();const panel=document.querySelector('#comments-panel'),editor=card().querySelector('textarea');
  let outsideEscape=0;const listener=event=>{if(event.key==='Escape')outsideEscape++};
  document.addEventListener('keydown',listener);const doc=document;t.after(()=>doc.removeEventListener('keydown',listener));
  const composing=new Event('keydown',{bubbles:true,cancelable:true});composing.key='Escape';composing.isComposing=true;editor.dispatchEvent(composing);
  assert.equal(panel.hidden,false);assert.equal(composing.defaultPrevented,false);assert.equal(outsideEscape,0);
  const escape=new Event('keydown',{bubbles:true,cancelable:true});escape.key='Escape';editor.dispatchEvent(escape);
  assert.equal(panel.hidden,true);assert.equal(escape.defaultPrevented,true);assert.equal(outsideEscape,0);
  assert.equal(document._focused,document.getElementById('open'));
});
test('Ctrl/Cmd S in a comment editor saves without approving or triggering an outer shortcut',async t=>{
  let data=item(),posts=[];
  const {ui}=mount(t,(url,options)=>{
    if(options.method==='POST'){const body=JSON.parse(options.body);posts.push(body);data={...data,draft:body.draft,revision:data.revision+1};return reply({ok:true,item:data})}
    return reply(url.pathname.endsWith('/status')?status():{items:[data]});
  });
  ui.open();await ui.refresh();const editor=card().querySelector('textarea');
  editor.value='只保存这一句';editor.dispatchEvent(new Event('input',{bubbles:true}));
  let bubbled=0;const listener=event=>{if(event.key==='s')bubbled++};document.addEventListener('keydown',listener);const doc=document;t.after(()=>doc.removeEventListener('keydown',listener));
  const save=new Event('keydown',{bubbles:true,cancelable:true});save.key='s';save.ctrlKey=true;editor.dispatchEvent(save);await flush();
  assert.equal(save.defaultPrevented,true);assert.equal(bubbled,0);assert.equal(posts.length,1);
  assert.equal(posts[0].action,'save');assert.equal(posts[0].draft,'只保存这一句');
});
test('keyboard activation of an outside control leaves the non-modal panel open without taking focus',async t=>{
  const {ui}=mount(t);ui.open();await ui.refresh();
  const outside=document.createElement('button');outside.textContent='复盘';document.body.append(outside);outside.focus();
  outside.dispatchEvent(new Event('click',{bubbles:true}));
  assert.equal(document.querySelector('#comments-panel').hidden,false);
  assert.equal(document._focused,outside);
});

test('opening a native composer remains cancellable until the server grants submission',async t=>{
  let data=item({state:'sending',job:{id:'job-opening',state:'sending',can_cancel:true}}),sent;
  const {ui}=mount(t,(url,options)=>{
    if(options.method==='POST'){sent=JSON.parse(options.body);return reply({ok:true})}
    return reply(url.pathname.endsWith('/status')?status():{items:[data]});
  });
  ui.open();await ui.refresh();
  assert.ok(byText('取消发送',card()));
  byText('取消发送',card()).click();await flush();
  assert.deepEqual(sent,{action:'cancel',job_id:'job-opening'});
  data={...data,job:{...data.job,can_cancel:false}};await ui.refresh();
  assert.equal(byText('取消发送',card()),undefined);
  assert.equal(byText('发布评论',card()),undefined);
});


test('X-only workbench hides legacy notes while preserving its own quantity setting',async t=>{
  const limits={x:100,xhs:50},posts=[];
  const legacy=item({id:'xhs:legacy-note',platform:'xhs',source_url:'https://www.xiaohongshu.com/explore/69226fd8000000001a028c36',account:xhsBinding});
  const makeStatus=()=>status({review_queue_supported:true,review_count:0,settings:{...status().settings,limits:{...limits}},
    counts_by_platform:{x:{pending:1,queued:0,sent:43},xhs:{pending:17,queued:2,sent:0}},
    collection:{state:'ready',count:4,limit:24,stats:{collected:17,eligible:14,included:14,drafted:4,filtered:{promotion:1,unreviewed_portrait:1,instruction_in_source:1}},coverage:[{platform:'x',channel:'游戏',discovered:6}]}
  });
  const {ui,requests}=mount(t,(url,options)=>{
    if(options.method==='POST'){
      const body=JSON.parse(options.body);posts.push(body);assert.equal(body.action,'limit');limits[body.platform]=body.limit;
      return reply({ok:true,settings:makeStatus().settings});
    }
    return reply(url.pathname.endsWith('/status')?makeStatus():{items:[item(),legacy]});
  });
  ui.open();await ui.refresh();
  const panel=document.querySelector('#comments-panel');
  assert.equal(panel.querySelector('[data-comment-platform="xhs"]'),null);
  assert.equal(panel.querySelector('[data-comments-add-note]'),null);
  assert.equal(panel.querySelectorAll('.comment-card').length,1);
  assert.match(panel.querySelector('[data-comments-inventory]').textContent,/1 \/ 100/);
  assert.match(panel.querySelector('[data-comments-funnel]').textContent,/上轮新增 4 条.*读取原帖 17 条/);
  assert.match(panel.querySelector('.comments-coverage').textContent,/通过预筛 14 条.*合格草稿 4 条/);
  assert.match(panel.querySelector('.comments-coverage').textContent,/推广内容筛选 1 条/);
  assert.match(panel.querySelector('.comments-coverage').textContent,/未生成合格草稿 10 条/);
  const limit=panel.querySelector('[data-comments-limit]');
  assert.equal(limit.max,'100');limit.value='95';limit.dispatchEvent(new Event('change'));await flush();
  assert.deepEqual(posts,[{action:'limit',platform:'x',limit:95}]);
  ui.selectView('pending','xhs');await flush();
  assert.equal(panel.querySelectorAll('.comment-card').length,1);
  assert(requests.filter(r=>r.url.pathname.endsWith('/items')).every(r=>r.url.searchParams.get('platform')==='x'));
});

test('legacy staged drafts are visible in one pending list without implicit send or extra confirmation',async t=>{
  const rows=[item(),item({id:'comment-2',source_id:'2123456789123456790',source_url:'https://x.com/fixture_author/status/2123456789123456790',draft:'第二条真实草稿',review_staged:true})];
  const posts=[];
  const makeStatus=()=>status({review_queue_supported:true,review_count:1,
    counts_by_platform:{x:{pending:2,queued:0,sent:0}}});
  const {ui}=mount(t,(url,options)=>{
    if(options.method==='POST'){posts.push(JSON.parse(options.body));throw new Error('unexpected mutation')}
    return reply(url.pathname.endsWith('/status')?makeStatus():{items:rows});
  });
  ui.open();await ui.refresh();
  assert.equal(document.querySelector('[data-view="review"]'),null);
  assert.equal(document.querySelector('[data-comments-stage]'),null);
  assert.equal(document.querySelectorAll('.comment-card').length,2);
  assert.equal(document.querySelector('[data-count="pending"]').textContent,'2');
  const editor=card().querySelector('textarea');
  editor.value='保留这条尚未保存的具体观察';editor.dispatchEvent(new Event('input'));
  ui.selectView('review');await flush();
  assert.equal(document.querySelectorAll('.comment-card').length,2);
  assert.equal(card().querySelector('textarea').value,'保留这条尚未保存的具体观察');
  assert.ok(byText('发布评论',card()));
  assert.equal(posts.length,0);
});
test('draft selection defaults to all, preserves exclusions and editing through polling, and never posts',async t=>{
  const make=(n,extra={})=>item({id:'selection-'+n,source_id:String(2123456789123456700n+BigInt(n)),
    source_url:'https://x.com/fixture_author/status/'+String(2123456789123456700n+BigInt(n)),...extra});
  let rows=[make(1),make(2),make(3,{state:'sent'}),make(4,{state:'uncertain'})];
  const posts=[];
  const {ui}=mount(t,(url,options)=>{
    if(options.method==='POST'){posts.push(JSON.parse(options.body));throw new Error('selection must not mutate server')}
    return reply(url.pathname.endsWith('/status')?status({counts:{pending:rows.filter(r=>r.state==='ready').length,queued:0,sent:0}}):{items:rows});
  });
  ui.open();await ui.refresh();
  const get=n=>document.querySelector('[data-comments-'+n+']');
  const row=n=>document.querySelector('[data-comment-id="selection-'+n+'"]');
  const choose=n=>row(n).querySelector('.comment-select');
  const check=(node,value)=>{node.checked=value;node.dispatchEvent(new Event('change'))};
  assert.equal(get('select-all').checked,true);
  assert.equal(get('selection-count').textContent,'2 / 2 已选');
  assert.equal(choose(3).hidden,true);assert.equal(choose(4).hidden,true);
  check(choose(2),false);
  assert.equal(get('select-all').indeterminate,true);
  const editor=row(2).querySelector('textarea');
  editor.value='保留我的未保存修改';editor.dispatchEvent(new Event('input'));
  rows=[make(1),make(2),make(5)];
  await ui.refresh();
  assert.equal(choose(2).checked,false);
  assert.equal(choose(5).checked,true);
  assert.equal(get('selection-count').textContent,'2 / 3 已选');
  get('selected-only').click();
  assert.equal(row(2),null);
  assert.equal(row(1)!=null&&row(5)!=null,true);
  get('selected-only').click();
  assert.equal(row(2).querySelector('textarea').value,'保留我的未保存修改');
  check(get('select-all'),false);
  rows.push(make(6));await ui.refresh();
  assert.equal(get('selection-count').textContent,'0 / 4 已选');
  assert.equal(choose(6).checked,false);
  check(get('select-all'),true);
  assert.equal(get('selection-count').textContent,'4 / 4 已选');
  ui.selectView('sent');await flush();
  assert.equal(get('selection').hidden,true);
  ui.selectView('pending');await flush();
  assert.equal(get('selection-count').textContent,'4 / 4 已选');
  assert.equal(posts.length,0);
});

test('review selected locates only chosen drafts, retains edits and requires a separate send click',async t=>{
  const make=n=>item({id:'review-'+n,source_id:String(2123456789123456700n+BigInt(n)),
    source_url:'https://x.com/fixture_author/status/'+String(2123456789123456700n+BigInt(n))});
  let rows=[make(1),make(2),make(3)];
  const posts=[];
  const {ui}=mount(t,(url,options)=>{
    if(options.method==='POST'){posts.push(JSON.parse(options.body));throw new Error('review must not mutate server')}
    return reply(url.pathname.endsWith('/status')?status({counts:{pending:rows.length,queued:0,sent:0}}):{items:rows});
  });
  ui.open();await ui.refresh();
  const get=n=>document.querySelector('[data-comments-'+n+']');
  const row=n=>document.querySelector('[data-comment-id="review-'+n+'"]');
  const current=()=>document.querySelector('.comment-review-current');
  const check=row(2).querySelector('.comment-select');check.checked=false;check.dispatchEvent(new Event('change'));
  get('review-start').click();
  assert.equal(get('review-nav').hidden,false);
  assert.equal(current().dataset.commentId,'review-1');
  assert.equal(get('review-position').textContent,'1 / 2');
  assert.equal(row(2),null);
  const editor=row(1).querySelector('textarea');editor.value='保留审核中的修改';editor.dispatchEvent(new Event('input'));
  get('review-next').click();
  assert.equal(current().dataset.commentId,'review-3');
  assert.equal(get('review-position').textContent,'2 / 2');
  assert.equal(get('review-next').disabled,true);
  get('review-prev').click();
  assert.equal(row(1).querySelector('textarea').value,'保留审核中的修改');
  rows.push(make(4));await ui.refresh();
  assert.equal(current().dataset.commentId,'review-1');
  assert.equal(get('review-position').textContent,'1 / 3');
  rows=rows.filter(r=>r.id!=='review-1');await ui.refresh();
  assert.equal(current(),null);
  get('review-next').click();
  assert.equal(current().dataset.commentId,'review-3');
  get('review-start').click();
  assert.equal(get('review-nav').hidden,true);
  assert.equal(row(2)!=null,true);
  assert.equal(current(),null);
  assert.equal(posts.length,0);
});

test('X reading view supports 100 archived sources without drafting or enqueueing',async t=>{
  let limit=100,posts=[];
  const all=Array.from({length:120},(_,i)=>({id:'x:'+String(987654321000+i),platform:'x',
    source_url:'https://x.com/game_author/status/'+String(987654321000+i),
    author:'游戏作者',text:'关于游戏渲染的原帖正文 '+i,observed_at:stamp}));
  const makeStatus=()=>status({settings:{...status().settings,reading_limit:limit,limits:{x:12,xhs:12}}});
  const {ui,requests}=mount(t,(url,options)=>{
    if(options.method==='POST'){
      const body=JSON.parse(options.body);posts.push(body);
      assert.equal(body.action,'reading_limit');limit=body.limit;return reply({settings:makeStatus().settings});
    }
    if(url.pathname.endsWith('/status'))return reply(makeStatus());
    return reply({items:url.searchParams.get('view')==='candidates'?all.slice(0,limit):[item()]});
  });
  ui.open();await ui.refresh();
  document.querySelector('[data-view="candidates"]').click();await flush();
  assert.equal(document.querySelectorAll('[data-reading-id]').length,100);
  assert.equal(card().querySelector('textarea'),null);
  assert.equal(card().querySelector('button'),null);
  const count=document.querySelector('[data-comments-limit]');
  assert.equal(count.value,'100');
  assert.equal(count.max,'100');
  count.value='65';count.dispatchEvent(new Event('change'));await flush();
  assert.deepEqual(posts,[{action:'reading_limit',limit:65}]);
  assert.equal(document.querySelectorAll('[data-reading-id]').length,65);
  document.querySelector('[data-comments-collect]').click();await flush();
  assert.equal(posts.length,1);
  ui.selectView('pending','x');await flush();
  assert.equal(count.value,'12');
  assert.equal(count.max,'100');
  ui.selectView('pending','xhs');await flush();
  assert.equal(document.querySelector('[data-view="candidates"]').hidden,false);
});
