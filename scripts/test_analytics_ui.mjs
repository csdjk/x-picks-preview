import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {analyticsEndpoint, safeAnalyticsSource, formatMetric, normalizeAnalyticsStatus,
  normalizeReportList, renderAnalyticsReport, mountAnalytics, formatReportDate, formatPostAge, analyticsWindow, aggregateAnalyticsMetric, dashboardPosts, dashboardGroups, compareAnalyticsReports, renderAnalyticsWorkspace, previousAnalyticsInterval, publicationHeatmap} from '../site/analytics.js';

const require=createRequire(import.meta.url);
const {parseHTML}=require(process.env.X_PICKS_DOM_TEST_MODULE ||
  fileURLToPath(new URL('../../Temp/x-picks-ui-dom-test/node_modules/linkedom',import.meta.url)));
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const stamp='2026-12-10T10:00:00+08:00';
const pending=()=>{let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve}};
function environment(t){
  const {window}=parseHTML('<html><body><button id="open">复盘</button><main id="workspace" data-edition="unchanged"><video id="playing"></video></main></body></html>');
  const previous=Object.fromEntries(['document','window','Event'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const [key,value] of Object.entries({document:window.document,window,Event:window.Event}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  window.HTMLElement.prototype.focus=function(){window.document._focused=this};
  Object.defineProperty(document,'hidden',{value:false,configurable:true});
  t.after(()=>{window._disposeAnalytics?.();for(const [key,descriptor] of Object.entries(previous)){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key]}});
  return window;
}
function report(id='report-1',extra={}){
  return {version:1,id,created_at:stamp,title:'X 发布效果复盘',status:'baseline',
    period:{start:'2026-12-01T00:00:00+08:00',end:stamp},account:{platform:'x',handle:'fixture_author'},
    summary:'样本仍少，先记录现状。',
    coverage:{observed_posts:3,matched_tool_posts:2,mature_posts:1,comparable_posts:0,requested_posts:5,unavailable:['收藏数'],notes:['两条发布未满 48 小时。']},
    metrics:[{key:'views',label:'公开浏览',value:1200,unit:'count',precision:'rounded',measured_posts:3,definition:'公开浏览，不等于后台展示。'},
      {key:'likes',label:'点赞',value:0,unit:'count',measured_posts:3},{key:'impressions',label:'后台展示',value:null,unit:'count',measured_posts:0}],
    highlights:[{title:'尚不能确定偏好',detail:'样本需要更多观察时间。',confidence:'limited',evidence:['https://x.com/fixture_author/status/2123456789123456789']}],
    rankings:[{key:'views',label:'公开浏览表现',unit:'count',definition:'同口径观察',posts:[{id:'2123456789123456789',url:'https://x.com/fixture_author/status/2123456789123456789',title:'一个角色动画演示',value:1200,precision:'rounded',age_hours:2,observed_at:stamp}]}],
    hypotheses:[{title:'继续观察动画演示',detail:'当前仅有一条。',next_step:'积累同类样本后再比较。',sample_size:1,evidence:[]}],
    strategy_changes:[],validation:['至少满 48 小时后再比较。'],limitations:['不能把浏览量当作独立用户数。'],
    sources:[{url:'https://x.com/i/account_analytics',label:'X 后台',observed_at:stamp}],...extra};
}
function status(extra={}){
  return {version:1,settings:{enabled:true,interval_days:3,next_run_at:'2026-12-13T10:00:00+08:00'},
    job:null,latest_report_id:'report-1',active_strategy:null,...extra};
}
const reply=value=>({ok:true,status:200,json:async()=>structuredClone(value)});
function mount(t,handler){
  const window=environment(t);
  const notices=[],requests=[];
  const ui=mountAnalytics({button:document.getElementById('open'),href:()=> 'https://csdjk.github.io/x-picks-preview/',
    inform:text=>notices.push(text),fetcher:async(url,options={})=>{
      requests.push({url:new URL(url),options});
      if(handler)return handler(new URL(url),options);
      if(url.pathname.endsWith('/status'))return reply(status());
      if(url.pathname.endsWith('/reports'))return reply({version:1,items:[{id:'report-1',created_at:stamp,status:'baseline',post_count:3}]});
      return reply(report());
    }});
  window._disposeAnalytics=()=>ui.destroy();
  return {ui,notices,requests};
}
test('analytics data always uses the local API and report identifiers cannot escape paths',()=>{
  assert.equal(analyticsEndpoint('https://csdjk.github.io/x-picks-preview/').href,'http://127.0.0.1:18741/api/analytics/status');
  assert.equal(analyticsEndpoint('http://127.0.0.1:18749/','report','report-1').href,'http://127.0.0.1:18749/api/analytics/report?id=report-1');
  assert.throws(()=>analyticsEndpoint('https://csdjk.github.io/','report','../../secret'));
  assert.throws(()=>analyticsEndpoint('https://csdjk.github.io/','https://evil.invalid'));
  assert.equal(safeAnalyticsSource('javascript:alert(1)'),'');
  assert.equal(safeAnalyticsSource('https://x.com.evil.invalid/post'),'');
  assert.equal(safeAnalyticsSource('https://password:secret@x.com/i/account_analytics'),'');
  assert.equal(safeAnalyticsSource('https://x.com/i/account_analytics'),'https://x.com/i/account_analytics');
});
test('missing metrics remain different from zero, rounded views, and percentage values',()=>{
  assert.equal(formatMetric(null),'—');
  assert.equal(formatMetric(undefined),'—');
  assert.equal(formatMetric(0),'0');
  assert.equal(formatMetric(1200,'count','rounded'),'≈ 1,200');
  assert.equal(formatMetric(2.5,'percent'),'2.5%');
  assert.throws(()=>normalizeAnalyticsStatus(status({settings:{enabled:true,interval_days:0}})));
  assert.throws(()=>normalizeAnalyticsStatus(status({job:{id:'a',state:'madeup'}})));
  assert.deepEqual(normalizeReportList({version:1,items:[{id:'../oops',created_at:stamp}]}),[]);
});
test('rendering literal evidence is safe and does not mutate the original report',t=>{
  environment(t);
  const data=report('report-1',{summary:'<img src=x onerror="steal()">',strategy_changes:[]});
  const before=structuredClone(data);
  const first=renderAnalyticsReport(data),second=renderAnalyticsReport(data);
  assert.equal(first.querySelector('img'),null);
  assert.equal(first.querySelector('.analytics-summary').textContent,data.summary);
  assert.equal(first.querySelectorAll('.analytics-metric')[1].querySelector('strong').textContent,'0');
  assert.equal(first.querySelectorAll('.analytics-metric')[2].querySelector('strong').textContent,'—');
  assert.match(first.textContent,/保留当前策略/);
  assert.deepEqual(data,before);
  assert.equal(first.textContent,second.textContent);
});
test('opening and closing the panel preserves the active selection and media',async t=>{
  const {ui,requests}=mount(t);
  const media=document.getElementById('playing');
  let paused=0;media.pause=()=>{paused++};
  ui.open();await ui.refresh();await tick();
  assert.equal(document.querySelector('#analytics-panel').hidden,false);
  assert.equal(document.querySelector('.analytics-report').dataset.reportId,'report-1');
  assert.equal(document.querySelectorAll('.analytics-report-item').length,1);
  assert.equal(document.querySelector('.analytics-download').href,'http://127.0.0.1:18741/api/analytics/report?id=report-1&format=md');
  assert.equal(requests.every(row=>row.url.hostname==='127.0.0.1'&&row.options.cache==='no-store'&&row.options.credentials==='omit'),true);
  const escape=new Event('keydown');escape.key='Escape';document.dispatchEvent(escape);
  assert.equal(document.querySelector('#analytics-panel').hidden,true);
  assert.equal(document.getElementById('workspace').dataset.edition,'unchanged');
  assert.equal(document.getElementById('playing'),media);assert.equal(paused,0);
});
test('manual analyze is sent once, returns immediate feedback, and does not open a report by itself',async t=>{
  const hold=pending();let posts=0;
  const {ui,notices}=mount(t,async(url,options)=>{
    if(options.method==='POST'){posts++;return hold.promise}
    if(url.pathname.endsWith('/status'))return reply(status({latest_report_id:null}));
    if(url.pathname.endsWith('/reports'))return reply({version:1,items:[]});
    return reply(report());
  });
  ui.open();await ui.refresh();
  const button=document.querySelector('[data-analytics-run]');
  button.click();button.click();await tick();
  assert.equal(posts,1);assert.equal(button.disabled,true);assert.equal(button.textContent,'正在启动…');
  ui.close();
  hold.resolve(reply(status({job:{id:'job-1',state:'running',phase:'collect',source:'manual'},latest_report_id:null})));
  for(let i=0;i<5;i++)await tick();
  assert.equal(document.querySelector('#analytics-panel').hidden,true);
  assert.match(notices[0],/已开始分析/);
});
test('analyze errors remain visible after the request finishes',async t=>{
  const {ui}=mount(t,async(url,options)=>{
    if(options.method==='POST')return {ok:false,status:503,json:async()=>({message:'采集进程尚未就绪，请重试。'})};
    if(url.pathname.endsWith('/status'))return reply(status());
    if(url.pathname.endsWith('/reports'))return reply({version:1,items:[]});
    return reply(report());
  });
  ui.open();await ui.refresh();document.querySelector('[data-analytics-run]').click();
  for(let i=0;i<4;i++)await tick();
  assert.match(document.querySelector('[data-analytics-state]').textContent,/采集进程尚未就绪/);
  assert.equal(document.querySelector('[data-analytics-run]').disabled,false);
});
test('job progress and a blocked login remain explicit while old reports stay readable',async t=>{
  let current=status({job:{id:'job-1',state:'running',phase:'collect',progress:{completed:7,total:20}}});
  const {ui}=mount(t,async url=>{
    if(url.pathname.endsWith('/status'))return reply(current);
    if(url.pathname.endsWith('/reports'))return reply({version:1,items:[{id:'report-1',created_at:stamp,status:'baseline'}]});
    return reply(report());
  });
  ui.open();await ui.refresh();
  assert.match(document.querySelector('[data-analytics-state]').textContent,/7 \/ 20/);
  current=status({job:{id:'job-1',state:'blocked',phase:'collect',message:'请在任务 Space 完成 X 登录后重新分析。'}});
  await ui.refresh();
  assert.match(document.querySelector('[data-analytics-state]').textContent,/完成 X 登录/);
  assert.equal(document.querySelector('[data-analytics-run]').textContent,'重新分析');
  assert.equal(document.querySelector('.analytics-report').dataset.reportId,'report-1');
});
test('refresh leaves expanded report evidence and unsaved settings intact',async t=>{
  const {ui}=mount(t);ui.open();await ui.refresh();
  const detail=document.querySelector('.analytics-evidence');detail.open=true;
  const interval=document.querySelector('[name=interval_days]');interval.value='7';interval.dispatchEvent(new Event('input',{bubbles:true}));
  await ui.refresh();
  assert.equal(document.querySelector('.analytics-evidence'),detail);
  assert.equal(detail.open,true);
  assert.equal(interval.value,'7');
});
test('settings save the chosen interval and validate before sending',async t=>{
  let saved, current=status();
  const {ui}=mount(t,async(url,options)=>{
    if(options.method==='POST'){saved=JSON.parse(options.body);current=status({settings:{enabled:saved.enabled,interval_days:saved.interval_days,next_run_at:null}});return reply(current)}
    if(url.pathname.endsWith('/status'))return reply(current);
    if(url.pathname.endsWith('/reports'))return reply({version:1,items:[]});
    return reply(report());
  });
  ui.open();await ui.refresh();
  const input=document.querySelector('[name=interval_days]'),form=document.querySelector('.analytics-settings form');
  input.value='31';input.dispatchEvent(new Event('input',{bubbles:true}));form.dispatchEvent(new Event('submit',{cancelable:true}));await tick();
  assert.equal(saved,undefined);assert.match(document.querySelector('[data-analytics-settings-state]').textContent,/1 至 30/);
  input.value='7';input.dispatchEvent(new Event('input',{bubbles:true}));form.dispatchEvent(new Event('submit',{cancelable:true}));
  for(let i=0;i<4;i++)await tick();
  assert.deepEqual(saved,{action:'settings',enabled:true,interval_days:7});
  assert.match(document.querySelector('[data-analytics-schedule]').textContent,/每 7 天/);
});
test('a late report response cannot replace the report the user selected next',async t=>{
  const first=pending(),second=pending();
  const {ui}=mount(t,async url=>{
    if(url.pathname.endsWith('/status'))return reply(status({latest_report_id:null}));
    if(url.pathname.endsWith('/reports'))return reply({version:1,items:[]});
    return url.searchParams.get('id')==='report-1'?first.promise:second.promise;
  });
  ui.open();await ui.refresh();
  const a=ui.selectReport('report-1'),b=ui.selectReport('report-2');
  second.resolve(reply(report('report-2')));await b;
  first.resolve(reply(report('report-1')));await a;
  assert.equal(document.querySelector('.analytics-report').dataset.reportId,'report-2');
});
test('an unavailable service does not invent reports or expose a public data URL',async t=>{
  const {ui,requests}=mount(t,async()=>{throw new Error('offline')});
  ui.open();await ui.refresh();
  assert.equal(document.querySelector('[data-analytics-run]').disabled,true);
  assert.match(document.querySelector('[data-analytics-state]').textContent,/无法连接本机/);
  assert.equal(document.querySelectorAll('.analytics-report-item').length,0);
  assert.equal(document.querySelector('.analytics-empty a').href,'http://127.0.0.1:18741/#analytics');
  assert.equal(requests.every(item=>item.url.hostname==='127.0.0.1'),true);
});
test('strategy rollback only appears for the active report and sends the exact revision',async t=>{
  let current=status({active_strategy:{revision:'revision-1',report_id:'report-1'}}),sent;
  const data=report('report-1',{strategy_changes:[{dimension:'scope',value:'game',previous_weight:1,new_weight:1.1,reason:'同龄样本一致，适度提高。',evidence:[]}]});
  const {ui}=mount(t,async(url,options)=>{
    if(options.method==='POST'){sent=JSON.parse(options.body);current=status({active_strategy:null});return reply(current)}
    if(url.pathname.endsWith('/status'))return reply(current);
    if(url.pathname.endsWith('/reports'))return reply({version:1,items:[{id:'report-1',created_at:stamp,status:'complete'}]});
    return reply(data);
  });
  ui.open();await ui.refresh();
  document.querySelector('.analytics-rollback').click();
  for(let i=0;i<4;i++)await tick();
  assert.deepEqual(sent,{action:'rollback',revision:'revision-1'});
  assert.equal(document.querySelector('.analytics-rollback'),null);
  const stale=renderAnalyticsReport(data,{activeStrategy:{revision:'revision-2',report_id:'report-other'},onRollback:assert.fail});
  assert.equal(stale.querySelector('.analytics-rollback'),null);
});

test('AI interpretation is separate, cites only real report posts, and treats proposed copy as literal text',t=>{
  environment(t);
  const id='2123456789123456789',url='https://x.com/fixture_author/status/'+id;
  const data=report('report-1',{posts:[{id,url,topic_verified:true,kind:'post',analysis_exclusion:''}],
    ai_analysis:{status:'ready',summary:'样本少，建议仍待验证。',
      observations:[{text:'已核实的内容观察。',post_ids:[id]},{text:'未知引用不能显示',post_ids:['madeup']}],
      hypotheses:[{text:'假设待验证。',next_step:'同口径继续观察。',post_ids:[id]}],
      copy_suggestions:[{post_id:id,copy:'<img src=x onerror="bad()">\n\n原样文本',rationale:'对照更短的首句。'}]}});
  const before=structuredClone(data),node=renderAnalyticsReport(data),ai=node.querySelector('.analytics-ai');
  assert.ok(ai);
  assert.match(ai.textContent,/待验证/);
  assert.match(ai.textContent,/已核实的内容观察/);
  assert.doesNotMatch(ai.textContent,/未知引用不能显示/);
  assert.equal(ai.querySelector('img'),null);
  assert.equal(ai.querySelector('.analytics-copy').textContent,data.ai_analysis.copy_suggestions[0].copy);
  assert.equal(ai.querySelector('.analytics-ai-copies').hasAttribute('open'),false);
  assert.equal([...ai.querySelectorAll('a')].every(link=>link.href===url),true);
  assert.deepEqual(data,before);
  assert.equal(node.querySelectorAll('.analytics-metric')[0].querySelector('strong').textContent,'≈ 1,200');
});
test('an incomplete AI interpretation leaves the deterministic report readable',t=>{
  environment(t);
  const data=report('report-1',{ai_analysis:{status:'unavailable',warning:'本次超时，已保留数据报告。'}});
  const node=renderAnalyticsReport(data);
  assert.match(node.querySelector('.analytics-ai').textContent,/本次超时/);
  assert.ok(node.querySelector('.analytics-ranking'));
  assert.match(node.textContent,/本轮保留当前策略/);
  assert.equal(node.querySelector('.analytics-copy'),null);
});

test('first connection and report loading never flash the unavailable-workbench fallback',async t=>{
  const statusResponse=pending(),listResponse=pending(),reportResponse=pending();
  const {ui}=mount(t,url=>{
    if(url.pathname.endsWith('/status'))return statusResponse.promise;
    if(url.pathname.endsWith('/reports'))return listResponse.promise;
    return reportResponse.promise;
  });
  ui.open();
  const panel=document.querySelector('#analytics-panel');
  assert.match(panel.querySelector('.analytics-empty').textContent,/正在读取/);
  assert.doesNotMatch(panel.textContent,/打开本机工作台|暂无报告|暂时无法连接/);
  statusResponse.resolve(reply(status()));
  listResponse.resolve(reply({version:1,items:[{id:'report-1',created_at:stamp,status:'baseline'}]}));
  await tick();
  assert.match(panel.querySelector('.analytics-empty').textContent,/正在读取/);
  assert.doesNotMatch(panel.querySelector('.analytics-report-content').textContent,/第一份复盘|打开本机工作台/);
  reportResponse.resolve(reply(report()));
  await ui.refresh();await tick();
  assert.equal(panel.querySelector('.analytics-report').dataset.reportId,'report-1');
});
test('an immediate worker launch failure is reported as failed, not as a started analysis',async t=>{
  let state=status({latest_report_id:null}),items=[];
  const {ui,notices}=mount(t,(url,options)=>{
    if(options.method==='POST'){
      state=status({job:{id:'job-failed',state:'failed',phase:'report',report_id:'report-failed',message:'复盘进程未能启动。已保留记录，可重试。'},latest_report_id:'report-failed'});
      items=[{id:'report-failed',created_at:stamp,status:'failed'}];
      return reply(state);
    }
    if(url.pathname.endsWith('/status'))return reply(state);
    if(url.pathname.endsWith('/reports'))return reply({version:1,items});
    return reply(report('report-failed',{status:'failed',summary:'复盘进程未能启动。'}));
  });
  ui.open();await ui.refresh();await tick();
  document.querySelector('[data-analytics-run]').click();
  await tick();await ui.refresh();await tick();
  assert.equal(notices.some(text=>text.startsWith('已开始分析')),false);
  assert.ok(notices.some(text=>text.includes('未能启动')));
  assert.equal(document.querySelector('.analytics-badge').textContent,'未完成');
  assert.equal(document.querySelector('[data-analytics-run]').textContent,'重新分析');
});

test('strategy badges distinguish application state and refresh the report after rollback',async t=>{
  const revision='a'.repeat(32);
  let rolled=false,reportReads=0;
  const changes=()=>[
    {dimension:'scope',value:'ai',previous_weight:1,new_weight:1.05,reason:'合成证据',applied:true,active:!rolled,revision,evidence:[]},
    {dimension:'media_type',value:'video',previous_weight:1,new_weight:1.05,reason:'暂不应用',applied:false,active:false,evidence:[]},
    {dimension:'scope',value:'game',previous_weight:1,new_weight:1.05,reason:'历史调整',applied:true,active:false,evidence:[]}
  ];
  const {ui}=mount(t,(url,options)=>{
    const active=rolled?null:{revision,report_id:'report-1'};
    if(options.method==='POST'){rolled=true;return reply(status({active_strategy:null}))}
    if(url.pathname.endsWith('/status'))return reply(status({active_strategy:active}));
    if(url.pathname.endsWith('/reports'))return reply({version:1,items:[{id:'report-1',created_at:stamp}]});
    reportReads++;return reply(report('report-1',{strategy_changes:changes()}));
  });
  ui.open();await ui.refresh();await tick();
  let tags=[...document.querySelectorAll('.analytics-tag')].map(node=>node.textContent);
  assert.ok(tags.includes('当前生效'));assert.ok(tags.includes('未应用'));assert.ok(tags.includes('当前未生效'));
  const before=reportReads;
  document.querySelector('.analytics-rollback').click();await tick();await tick();
  assert.ok(reportReads>before);
  tags=[...document.querySelectorAll('.analytics-tag')].map(node=>node.textContent);
  assert.equal(tags.includes('当前生效'),false);
  assert.equal(document.querySelector('.analytics-rollback'),null);
  assert.equal(document.querySelector('[data-analytics-report-state]').textContent,'');
});

test('platform date-only report windows stay dates and never gain an 08:00 timestamp',t=>{
  environment(t);
  assert.equal(formatReportDate('2026-11-13'),'2026/11/13');
  assert.equal(formatReportDate('2026-12-10T00:00:00Z','day'),'2026/12/10');
  const node=renderAnalyticsReport(report('report-1',{period:{start:'2026-11-13',end:'2026-12-10',precision:'day'}}));
  const range=[...node.querySelectorAll('.analytics-report-meta')].find(item=>item.textContent.includes(' — '));
  assert.equal(range.textContent,'2026/11/13 — 2026/12/10');
  assert.doesNotMatch(range.textContent,/\d{2}:\d{2}/);
});
test('rankings distinguish conservative day-based ages from precise timestamps',t=>{
  environment(t);
  assert.equal(formatPostAge({age_hours:15.67,published_precision:'day'}),'发布至少 15 小时（日期精度）');
  assert.equal(formatPostAge({age_hours:159.67,published_precision:'day'},{age_hours_upper:209.67}),'发布约 159–210 小时（日期精度）');
  assert.equal(formatPostAge({age_hours:15.67,published_precision:'second'}),'发布 15.67 小时');
  assert.equal(formatPostAge({age_hours:15.67}),'发布时间未完整记录');
  assert.equal(formatPostAge({age_hours:0,published_precision:'day'},{published_date:'2026-12-10'}),'发布于 2026/12/10（仅日期）');
  const data=report();
  data.rankings[0].posts[0].published_precision='day';
  data.rankings[0].posts[0].age_hours=15.67;
  data.posts=[{id:data.rankings[0].posts[0].id,published_precision:'day',age_hours_upper:65.67,published_date:'2026-12-09'}];
  const meta=renderAnalyticsReport(data).querySelector('.analytics-rank-content small').textContent;
  assert.match(meta,/发布约 15–66 小时（日期精度）/);
  assert.doesNotMatch(meta,/发布 15\.67 小时/);
});

test('a partially verified AI report shows what was omitted while keeping useful observations',t=>{
  environment(t);
  const id='2123456789123456789',url='https://x.com/fixture_author/status/'+id;
  const node=renderAnalyticsReport(report('report-1',{posts:[{id,url,topic_verified:true,kind:'post'}],
    ai_analysis:{status:'ready',partial:true,summary:'保留有依据的观察。',
      warning:'已移除 2条文案建议（未通过核验），其余已核验内容保留。',
      observations:[{text:'这条观察已通过引用核验。',post_ids:[id]}],hypotheses:[],copy_suggestions:[]}}));
  assert.match(node.querySelector('.analytics-ai-warning').textContent,/2条文案建议/);
  assert.match(node.querySelector('.analytics-ai').textContent,/这条观察已通过引用核验/);
  assert.equal(node.querySelector('.analytics-copy'),null);
  assert.ok(node.querySelector('.analytics-metric'));
});


function dashboardReport(id='dash-1', extra={}){
 const rows=[
  {date:'2026-12-01',metrics:{impressions:100,engagements:20,follows:0,unfollows:2},metric_precision:{impressions:'exact',engagements:'exact',follows:'exact',unfollows:'exact'}},
  {date:'2026-12-03',metrics:{impressions:900,engagements:30,follows:5,unfollows:1},metric_precision:{impressions:'exact',engagements:'exact',follows:'exact',unfollows:'exact'}},
  {date:'2026-12-04',metrics:{impressions:0,engagements:0},metric_precision:{impressions:'exact',engagements:'exact'}},
 ];
 const post=(n,fields={})=>({id:String(100+n),kind:'post',in_window:true,topic_verified:true,scope:'game',media_type:'video',published_date:'2026-12-03',published_precision:'day',text:'动画渲染示例 '+n,metrics:{impressions:n,views:null,likes:0},metric_precision:{impressions:'exact',likes:'exact'},features:{copy_length:'short',time_window:'morning'},url:'https://x.com/fixture_author/status/'+(100+n),...fields});
 return report(id,{period:{start:'2026-12-01',end:'2026-12-04',precision:'day',date_basis:'platform_export_day',includes_partial_day:true},account_series:rows,posts:[
  post(1),post(2,{topic_verified:false,scope:'ai'}),post(3,{kind:'reply'}),post(4,{in_window:false}),post(1),post(5,{published_date:'2026-11-01',published_precision:'second',published_at:'2026-11-01T09:00:00+08:00'}),post(6,{published_date:'2026-12-03',published_precision:'second',published_at:'2026-12-03T09:00:00+08:00'})
 ],...extra});
}
test('dashboard date windows keep gaps, literal zeros, signed follows and weighted engagement rates',()=>{
 const r=dashboardReport(),w=analyticsWindow(r,'all');
 assert.deepEqual(w.rows.map(x=>x.date),['2026-12-01','2026-12-02','2026-12-03','2026-12-04']);
 assert.equal(w.observed,3);assert.equal(w.rows.at(-1).partial,true);
 const impressions=aggregateAnalyticsMetric(w.rows,'impressions');
 assert.equal(impressions.value,1000);assert.equal(impressions.measured,3);assert.equal(impressions.complete,false);
 assert.equal(aggregateAnalyticsMetric(w.rows,'engagement_rate').value,5);
 assert.equal(aggregateAnalyticsMetric(w.rows,'net_follows').value,2);
 assert.equal(aggregateAnalyticsMetric(w.rows,'views').value,null);
 assert.equal(aggregateAnalyticsMetric([w.rows.at(-1)],'impressions').value,0);
 const seven=analyticsWindow(r,'7');assert.equal(seven.start,'2026-11-28');assert.equal(seven.requested,7);assert.equal(seven.observed,3);
 const thirty=analyticsWindow(r,'30');assert.equal(thirty.requested,30);assert.equal(thirty.observed,3);
 assert.equal(aggregateAnalyticsMetric(thirty.rows,'impressions').value,1000);
});
test('dashboard cohorts dedupe, exclude replies and unknown classifications and do not invent posting times',()=>{
 const r=dashboardReport(),posts=dashboardPosts(r,analyticsWindow(r,'7'));
 assert.deepEqual(posts.map(x=>x.id),['101','102','106']);
 const topics=dashboardGroups(posts,'scope');
 assert.equal(topics.find(x=>x.value==='game').n,2);assert.equal(topics.find(x=>x.value==='unknown').n,1);
 assert.equal(topics.find(x=>x.value==='game').median,3.5);
 const times=dashboardGroups(posts,'time_window');
 assert.equal(times.find(x=>x.value==='morning').n,1);assert.equal(times.find(x=>x.value==='unknown').n,2);
 assert.equal(dashboardGroups(posts,'scope','views').every(x=>x.median===null),true);
});
test('report comparison never treats overlapping observations as growth or fills absent measures',()=>{
 const r=dashboardReport(),same=compareAnalyticsReports(r,dashboardReport('dash-2'));
 assert.equal(same.mode,'overlap');assert.equal(same.days,3);
 assert.equal(same.metrics.find(x=>x.key==='impressions').delta,null);
 const clean=dashboardReport('full',{period:{start:'2026-12-03',end:'2026-12-03',date_basis:'platform_export_day'},account_series:[r.account_series[1]]});
 const older=dashboardReport('older',{period:{start:'2026-12-01',end:'2026-12-01',date_basis:'platform_export_day'},account_series:[r.account_series[0]]});
 const compare=compareAnalyticsReports(clean,older);
 assert.equal(compare.mode,'disjoint');assert.equal(compare.metrics.find(x=>x.key==='impressions').delta,800);
 const changed=compareAnalyticsReports(clean,{...older,account:{handle:'other',platform:'x'}});
 assert.equal(changed.same,false);assert.equal(changed.metrics.find(x=>x.key==='impressions').delta,null);
 const basis=compareAnalyticsReports(clean,{...older,period:{...older.period,date_basis:'local_day'}});
 assert.equal(basis.mode,'unavailable');
});
test('dashboard uses real chart data, interactive filters, AI and report tabs without mutating the saved report',t=>{
 environment(t);const r=dashboardReport(),before=structuredClone(r),prefs={};
 const node=renderAnalyticsWorkspace(r,{preferences:prefs});document.body.append(node);
 assert.equal(node.querySelector('[data-dash-tab=overview]').getAttribute('aria-pressed'),'true');
 assert.equal(node.querySelector('[data-metric=impressions] strong').textContent,'1,000');
 assert.equal(node.querySelectorAll('.dash-chart svg circle').length,3);
 assert.equal(node.querySelectorAll('.dash-chart svg polyline').length,1); // one contiguous segment, no line over gap
 node.querySelector('[data-metric=net_follows]').click();assert.equal(prefs.metric,'net_follows');
 assert.equal(node.querySelectorAll('.dash-chart svg circle').length,2);
 node.querySelector('[data-period="7"]').click();assert.equal(prefs.range,'7');
 assert.match(node.querySelector('.dash-period-note').textContent,/3 \/ 7 天/);
 node.querySelector('[data-dash-tab=content]').click();
 const rows=()=>node.querySelectorAll('[data-dash-view=content] .dash-post').length;
 assert.equal(rows(),3);
 const search=node.querySelector('.dash-search');search.value='示例 6';search.dispatchEvent(new Event('input',{bubbles:true}));
 assert.equal(rows(),1);
 node.querySelector('[data-dash-tab=strategy]').click();assert.equal(node.querySelector('[data-dash-view=strategy]').hidden,false);
 node.querySelector('[data-dash-tab=report]').click();assert.equal(node.querySelector('[data-dash-view=report]').hidden,false);
 assert.deepEqual(r,before);
});
test('dashboard comparison reads the chosen saved report only on request',async t=>{
 environment(t);const current=dashboardReport(),old=dashboardReport('old',{correction_of:'old-source'});let calls=[];
 const node=renderAnalyticsWorkspace(current,{reports:[{id:'old',created_at:stamp,status:'complete'}],onCompare:async id=>{calls.push(id);return old}});
 document.body.append(node);node.querySelector('[data-dash-tab=compare]').click();
 assert.deepEqual(calls,[]);
 const select=node.querySelector('[aria-label="对比报告"]');select.querySelector('option[value=old]').selected=true;
 select.dispatchEvent(new Event('change',{bubbles:true}));await tick();
 assert.deepEqual(calls,['old']);assert.match(node.querySelector('.dash-compare-area').textContent,/不是增长/);
 assert.match(node.querySelector('.dash-compare-area').textContent,/不能当作新一轮独立样本/);
});

test('period changes use equal complete days from one export and never manufacture comparison values',()=>{
 const r=dashboardReport('interval',{period:{start:'2026-11-22',end:'2026-12-04',date_basis:'platform_export_day',includes_partial_day:true},
   account_series:Array.from({length:13},(_,i)=>({date:new Date(Date.UTC(2026,10,22+i)).toISOString().slice(0,10),metrics:{impressions:i<6?100:200},metric_precision:{impressions:'exact'}}))});
 const w=analyticsWindow(r,'7'),delta=previousAnalyticsInterval(r,w,'impressions');
 assert.equal(delta.days,6);assert.equal(delta.delta,600);assert.equal(delta.percent,100);
 assert.equal(previousAnalyticsInterval(r,w,'views'),null);
 assert.equal(previousAnalyticsInterval(r,analyticsWindow(r,'30'),'impressions'),null);
 assert.equal(previousAnalyticsInterval(r,analyticsWindow(r,'all'),'impressions'),null);
 assert.equal(previousAnalyticsInterval({...r,period:{...r.period,start:'2026-12-01'}},w,'impressions'),null);
});
test('posting heatmap uses exact timestamps in Beijing time, not date-only platform export dates',()=>{
 const rows=[{published_at:'2026-12-06T17:30:00Z',published_precision:'second',metrics:{impressions:100}},
  {published_at:'2026-12-07T01:00:00+08:00',published_precision:'minute',metrics:{impressions:300}},
  {published_date:'2026-12-07',published_precision:'day',metrics:{impressions:9999}}];
 const map=publicationHeatmap(rows);
 assert.equal(map[0][0].n,2);assert.equal(map[0][0].median,200);
 assert.equal(map.flat().reduce((n,c)=>n+c.n,0),2);
});
