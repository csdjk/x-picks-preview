import {captureLayout,animateLayout,motionText,syncTabMotion,motionEnter} from './floating-window.js?v=2';
import {mountFloatingWindow} from './floating-window.js?v=2';
import {countXText} from './x-text.js?v=1';

const PLATFORMS={x:'X',xhs:'小红书'};
const LIMITS={x:280,xhs:500};
const QUANTITIES={x:100,xhs:50};
const quantity=(settings,platform)=>Number.isInteger(settings?.limits?.[platform])&&settings.limits[platform]>=1&&settings.limits[platform]<=QUANTITIES[platform]?settings.limits[platform]:12;
const VIEWS=['pending','queue','sent','candidates'];
const readingLimit=settings=>Number.isInteger(settings?.reading_limit)&&settings.reading_limit>=1&&settings.reading_limit<=100?settings.reading_limit:100;
const LIVE=new Set(['queued','waiting','running','sending','reconciling']);
const EDITABLE=new Set(['ready','failed','blocked']);
const STATES=new Set(['ready','drafting','queued','sending','sent','failed','uncertain','skipped','blocked','cancelled','reconciling','manual_review','manual_uncertain']);
const LABELS={ready:'待评论',drafting:'准备草稿',queued:'排队中',sending:'正在发送',sent:'已评论',failed:'未发出',uncertain:'结果待核实',blocked:'等待处理',reconciling:'正在核实',manual_review:'待人工确认',manual_uncertain:'结果待核实'};
const localHost=host=>/^(127\.0\.0\.1|localhost|\[::1\])$/.test(host);
const str=value=>typeof value==='string'?value:'';
const arr=value=>Array.isArray(value)?value:[];
const time=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const compact=new Intl.NumberFormat('zh-CN',{notation:'compact',maximumFractionDigits:1});
export const validCommentId=value=>typeof value==='string'&&/^[a-zA-Z0-9_:-]{1,120}$/.test(value);
export const commentLength=(value,platform='x')=>platform==='x'?countXText(str(value).trim()).weightedLength:Array.from(str(value).trim()).length;
const validRevision=value=>(Number.isInteger(value)&&value>=1)||(typeof value==='string'&&/^[a-zA-Z0-9_-]{1,120}$/.test(value));
export function commentsEndpoint(href,route='status',{view='pending',platform=''}={}){
  const page=new URL(href);
  if(!['','status','items'].includes(route)||(!VIEWS.includes(view)&&view!=='review')||(platform&&!Object.hasOwn(PLATFORMS,platform))||(view==='candidates'&&platform!=='x'))throw new Error('评论地址无效。');
  const origin=localHost(page.hostname)&&page.protocol==='http:'?page.origin:'http://127.0.0.1:18741';
  const url=new URL('/api/comments'+(route?'/'+route:''),origin);
  if(route==='items'){url.searchParams.set('view',view==='review'?'pending':view);if(platform)url.searchParams.set('platform',platform)}
  return url;
}
export function safeCommentSource(value,platform=''){
  try{
    const url=new URL(value);
    if(url.protocol!=='https:'||url.username||url.password||url.port)return '';
    const isX=['x.com','www.x.com','twitter.com','www.twitter.com'].includes(url.hostname)&&/^\/(?:[A-Za-z0-9_]+\/status|i\/web\/status)\/\d{8,25}(?:\/|$)/.test(url.pathname);
    const isXhs=['xiaohongshu.com','www.xiaohongshu.com'].includes(url.hostname)&&/^\/(?:explore|discovery\/item)\/[a-zA-Z0-9_-]{8,100}(?:\/|$)/.test(url.pathname);
    return (platform==='x'?isX:platform==='xhs'?isXhs:isX||isXhs)?url.href:'';
  }catch{return ''}
}
export function normalizeCommentsStatus(value){
  if(value?.version!==1||typeof value.settings?.enabled!=='boolean'||typeof value.queue?.paused!=='boolean')
    throw new Error('本机评论服务需要更新。');
  return value;
}
export function normalizeCommentItems(value){
  if(!Array.isArray(value?.items))throw new Error('评论列表暂时无法读取。');
  return value.items.filter(item=>validCommentId(item?.id)&&Object.hasOwn(PLATFORMS,item.platform)
    &&safeCommentSource(item.source_url,item.platform)&&validRevision(item.revision)&&STATES.has(item.state)
    &&typeof item.draft==='string');
}
export function normalizeReadingCandidates(value){
  if(!Array.isArray(value?.items))throw new Error('候选列表暂时无法读取。');
  const seen=new Set();
  return value.items.filter(item=>{
    if(!validCommentId(item?.id)||item.platform!=='x'||!safeCommentSource(item.source_url,'x')||!str(item.text)||seen.has(item.id))return false;
    seen.add(item.id);return true;
  }).slice(0,100).map(item=>({id:item.id,platform:'x',source_url:item.source_url,
    author:str(item.author),text:item.text,published_at:str(item.published_at),observed_at:str(item.observed_at)}));
}
export function sameCommentAccount(first,second){
  return Boolean(first&&second&&str(first.account_id)&&first.account_id===second.account_id
    &&str(first.profile_id)&&first.profile_id===second.profile_id);
}
export function commentTextProblem(text,platform){
  const length=commentLength(text,platform),limit=LIMITS[platform];
  if(!length)return '写一句具体的评论再发布。';
  if(length>limit)return platform==='x'?'超出 X 长度限制，请精简后再发布。':'请精简到 '+limit+' 字以内。';
  if(platform==='x'&&!countXText(str(text).trim()).valid)return '含 X 不支持的字符，请调整后再发布。';
  return '';
}
export function commentSendProblem(item,text,accounts={}){
  if(!EDITABLE.has(item?.state))return '这条评论当前不能发送。';
  if(item.platform==='xhs')return '小红书请手动评论。';
  const problem=commentTextProblem(text,item.platform);
  if(problem)return problem;
  if(!sameCommentAccount(item.account,accounts[item.platform]))return '评论账号尚未核实，请重新准备。';
  return '';
}
export function commentCountdown(nextSendAt,now=Date.now()){
  const at=Date.parse(nextSendAt);
  return Number.isFinite(at)?Math.max(0,Math.ceil((at-now)/1000)):null;
}
function node(tag,cls='',text){
  const result=document.createElement(tag);if(cls)result.className=cls;if(text!==undefined)result.textContent=text;return result;
}
function control(text,cls,action){
  const result=node('button',cls,text);result.type='button';result.addEventListener('click',action);return result;
}
function link(text,value,platform){
  const result=node('a','',text);result.href=safeCommentSource(value,platform);result.target='_blank';result.rel='noopener noreferrer';return result;
}
function accountLabel(account){
  if(account?.platform==='xhs'&&str(account.display_name))return account.display_name;
  return str(account?.handle)?'@'+account.handle.replace(/^@/,''):str(account?.display_name)||str(account?.account_id)||'账号待核实';
}
function stamp(value){return Number.isFinite(Date.parse(value))?time.format(new Date(value)):''}
function sourceExcerpt(item){return str(item.title)||str(item.text)||'查看原帖内容'}
function metricText(metrics={}){
  for(const [key,label] of [['views','浏览'],['likes','赞'],['replies','评论']]){
    const value=metrics[key];const number=typeof value==='number'?value:value?.value;
    if(Number.isFinite(number)&&number>0)return compact.format(number)+' '+label;
  }
  return '';
}
export function mountComments({button,inform=()=>{},href=()=>location.href,fetcher=(...args)=>fetch(...args),pollMs=4000}={}){
  if(!button)return {open:()=>{},close:()=>{},refresh:async()=>{},destroy:()=>{}};
  let panel,float,ui={},opened=false,destroyed=false,connected=false,connecting=false,state,view='pending',items=[];
  const platform='x';
  let requestError='',actionError='',loading=true,actionPending='',settingsPending=false,limitPending=false,refreshTask,timer,ticker,refreshSerial=0,viewSerial=0;
  let lastSent=0,hasLoaded=false,itemsError='',followCollection='',lastSkipped=null,composing=false;
  const cards=new Map(),edits=new Map(),pending=new Set(),aborters=new Set(),cache=new Map();
  const selectionOverrides=new Map();
  let defaultSelected=true,selectedOnly=false,reviewing=false,reviewId='',previousFilter=false;
  let batchPending=false,batchArmed=false,batchTimer;
  const selectable=item=>item?.platform==='x'&&EDITABLE.has(item.state);
  const selected=item=>selectable(item)&&(selectionOverrides.get(item.id)??defaultSelected);
  const selectionRows=()=>items.filter(selectable);
  const reviewRows=()=>selectionRows().filter(selected);
  function focusReview(id){
    if(!reviewView()||!reviewRows().some(item=>item.id===id))return;
    reviewId=id;drawSelection();drawList();
    const article=cards.get(id)?.article;
    if(article){article.scrollIntoView?.({block:'nearest'});article.focus?.({preventScroll:true})}
  }
  function toggleReview(){
    if(!reviewView())return;
    if(reviewing){
      reviewing=false;reviewId='';selectedOnly=previousFilter;drawStatus();drawList();return;
    }
    const rows=reviewRows();if(!rows.length)return;
    previousFilter=selectedOnly;selectedOnly=true;reviewing=true;
    drawStatus();focusReview(rows[0].id);
  }
  function navigateReview(direction){
    if(!reviewing||!reviewView())return;
    const rows=reviewRows(),index=rows.findIndex(item=>item.id===reviewId);
    const next=index<0?(direction>0?0:rows.length-1):index+direction;
    if(rows[next])focusReview(rows[next].id);
  }
  function drawSelection(){
    if(!panel)return;
    const rows=reviewView()?selectionRows():[];
    const n=rows.filter(selected).length;
    ui.selection.hidden=!reviewView()||!rows.length;
    ui['select-all'].checked=rows.length>0&&n===rows.length;
    ui['select-all'].indeterminate=n>0&&n<rows.length;
    ui['select-all'].disabled=!rows.length;
    ui['selection-count'].textContent=n+' / '+rows.length+' 已选';
    ui['selected-only'].setAttribute('aria-pressed',String(selectedOnly));
    ui['selected-only'].textContent=selectedOnly?'显示全部':'仅看已选';
    ui['selected-only'].disabled=!rows.length;
    const chosen=reviewView()?reviewRows():[],index=chosen.findIndex(item=>item.id===reviewId);
    if(!chosen.length){reviewing=false;reviewId=''}
    ui['review-start'].textContent=reviewing?'结束审核':'审核已选';
    ui['review-start'].setAttribute('aria-pressed',String(reviewing));
    ui['review-start'].disabled=!chosen.length;
    const sendable=chosen.filter(item=>{
      const edit=edits.get(item.id),text=edit?edit.value:item.draft;
      return !(edit&&edit.conflict)&&!commentSendProblem(item,text,state?.accounts);
    });
    ui['enqueue-all'].hidden=!reviewView()||!chosen.length;
    ui['enqueue-all'].disabled=!connected||batchPending||!sendable.length;
    ui['enqueue-all'].textContent=batchPending?'加入中…':batchArmed?'确认加入 '+sendable.length+' 条':'全部入队';
    ui['enqueue-all'].setAttribute('aria-label',sendable.length?'把已选 '+sendable.length+' 条待评论加入发送队列':'把已选待评论加入发送队列');
    ui['review-nav'].hidden=!reviewing||!reviewView();
    ui['review-position'].textContent=index>=0?(index+1)+' / '+chosen.length:'未定位 / '+chosen.length;
    ui['review-prev'].disabled=!chosen.length||index===0;
    ui['review-next'].disabled=!chosen.length||index===chosen.length-1;
  }
  const endpoint=route=>commentsEndpoint(href(),route,{view,platform});
  const collectionBusy=()=>LIVE.has(state?.collection?.state);
  const queueBusy=()=>LIVE.has(state?.queue?.state)||arr(state?.queue?.items).some(item=>LIVE.has(item.state));
  const platformCounts=()=>state?.counts_by_platform?.x||state?.counts||{};
  const activeQueue=()=>state?.queue||{};
  const platformJobs=()=>arr(activeQueue().items).filter(job=>(job.platform||'x')===platform);
  const queueCount=()=>Number.isInteger(platformCounts()?.queued)?platformCounts().queued:platformJobs().filter(item=>LIVE.has(item.state)||['manual_review','manual_uncertain','uncertain'].includes(item.state)).length;
  const reviewView=()=>view==='pending';
  const cacheKey=()=>view+'|x';
  // Previously staged drafts remain visible in the unified pending list.
  const currentItems=()=>reviewView()&&selectedOnly?items.filter(selected):items;
  const working=()=>collectionBusy()||queueBusy();
  async function request(route,body){
    const controller=new AbortController();aborters.add(controller);
    try{
      const response=await fetcher(endpoint(route),{method:body?'POST':'GET',cache:'no-store',credentials:'omit',redirect:'error',
        headers:body?{'Content-Type':'application/json','X-X-Picks-Action':'comments'}:undefined,
        body:body?JSON.stringify(body):undefined,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(25000)])});
      let data;try{data=await response.json()}catch{throw new Error(response.status===404?'请先更新本机工作台。':'评论服务暂时不可用。')}
      if(!response.ok){const error=new Error(data.message||data.error||'本次操作未完成，请重试。');error.status=response.status;throw error}
      return data;
    }finally{aborters.delete(controller)}
  }
  function ensurePanel(){
    if(panel)return;
    panel=node('section','comments-panel');panel.id='comments-panel';panel.hidden=true;panel.tabIndex=-1;
    panel.setAttribute('role','dialog');panel.setAttribute('aria-label','评论工作台');
    panel.innerHTML='<header class="comments-heading"><div><h2>X 评论</h2><p data-comments-schedule></p></div><div class="comments-heading-actions"><button class="secondary" type="button" data-comments-collect>刷新</button><button class="secondary comments-close" type="button" data-comments-close aria-label="关闭评论工作台">×</button></div></header><div class="comments-platform-row"><div class="comments-inventory" data-comments-inventory>待审目标</div><label class="comments-limit"><span data-comments-limit-label>待审目标</span><input type="number" min="1" max="100" step="1" value="12" data-comments-limit aria-label="数量"><span>条</span></label></div><div class="comments-tools"><div class="comments-tabs" role="tablist" aria-label="评论记录"><button type="button" role="tab" data-view="pending" aria-selected="true" tabindex="0">待评论 <span data-count="pending"></span></button><button type="button" role="tab" data-view="queue" aria-selected="false" tabindex="-1">发送队列 <span data-count="queued"></span></button><button type="button" role="tab" data-view="sent" aria-selected="false" tabindex="-1">已评论 <span data-count="sent"></span></button><button type="button" role="tab" data-view="candidates" aria-selected="false" tabindex="-1">候选原帖</button></div></div><div class="comments-selection" data-comments-selection hidden><label class="comments-select-all"><input type="checkbox" data-comments-select-all aria-label="选择全部待评论草稿"><span>全选</span></label><span data-comments-selection-count aria-live="polite"></span><button type="button" class="secondary" data-comments-selected-only aria-pressed="false" title="仅筛选显示，不提交任何评论">仅看已选</button><button type="button" class="primary comments-review-start" data-comments-review-start aria-pressed="false" title="定位已选草稿，逐条审核">审核已选</button><button type="button" class="primary comments-enqueue-all" data-comments-enqueue-all title="把已选待评论一次性加入发送队列，仍受队列节奏控制">全部入队</button><div class="comments-review-nav" data-comments-review-nav hidden><button type="button" class="secondary" data-comments-review-prev aria-label="定位上一条已选草稿" title="上一条">‹</button><span data-comments-review-position aria-live="polite"></span><button type="button" class="secondary" data-comments-review-next aria-label="定位下一条已选草稿" title="下一条">›</button></div></div><div class="comments-funnel" data-comments-funnel></div><div class="comments-state-row"><p data-comments-state role="status" aria-live="polite"></p><button type="button" class="secondary" data-comments-reconnect hidden>重新连接</button></div><details class="comments-coverage" hidden><summary data-comments-coverage-title>本次准备情况</summary><ul data-comments-coverage></ul></details><div class="comments-queue-bar" hidden><button type="button" data-comments-queue-link><span class="comments-queue-dot" aria-hidden="true"></span><span data-comments-queue-state></span></button><button type="button" class="secondary" data-comments-pause>暂停</button><p data-comments-queue-message hidden></p></div><div class="comments-list" role="tabpanel" aria-label="待评论" tabindex="0"></div><div class="comments-undo" hidden><span>已跳过这条评论</span><button type="button" data-comments-undo>撤销</button></div><footer class="comments-footer"><label><input type="checkbox" data-comments-enabled>定时准备</label><p data-comments-note>点击发布后，逐条发送</p></footer>';
    document.body.append(panel);
    const heading=panel.querySelector('.comments-heading'),footer=panel.querySelector('.comments-footer');
    const body=node('div','comments-window-body');
    // Keep the title/actions and footer visible while the middle can scroll.
    for(let child=heading.nextElementSibling;child&&child!==footer;){
      const next=child.nextElementSibling;body.append(child);child=next;
    }
    footer.before(body);
    float=mountFloatingWindow(panel,button,{
      heading,closeButton:panel.querySelector('[data-comments-close]'),
      storageKey:'x-picks-comments-window-v1',
      min:{width:360,height:300},
      defaultRect:v=>({x:Math.max(8,(v.x||0)+v.width-Math.min(860,v.width-16)-64),
        y:(v.y||0)+Math.max(8,Math.min(65,v.height-780-8)),width:Math.min(860,v.width-16),height:Math.min(780,v.height-40)})
    });
    for(const name of ['schedule','collect','close','state','reconnect','queue-link','queue-state','queue-message','pause','enabled','note','undo','coverage','coverage-title','limit','limit-label','inventory','funnel','selection','select-all','selection-count','selected-only','review-start','enqueue-all','review-nav','review-position','review-prev','review-next'])ui[name]=panel.querySelector('[data-comments-'+name+']');
    ui.list=panel.querySelector('.comments-list');ui.queue=panel.querySelector('.comments-queue-bar');ui.tabs=[...panel.querySelectorAll('[data-view]')];
    panel.addEventListener('compositionstart',()=>{composing=true});
    panel.addEventListener('compositionend',()=>{composing=false});
    panel.addEventListener('keydown',event=>{
      const composingNow=composing||event.isComposing||event.keyCode===229;
      if(event.key==='Escape'){
        if(composingNow){event.stopPropagation();return}
        if(event.defaultPrevented||document.fullscreenElement)return;
        event.preventDefault();event.stopPropagation();setOpen(false,true);return;
      }
      if(!event.defaultPrevented&&!composingNow&&(event.ctrlKey||event.metaKey)&&!event.altKey&&str(event.key).toLowerCase()==='s'){
        const editor=event.target?.closest?.('textarea.comment-input');if(!editor)return;
        event.preventDefault();event.stopPropagation();
        const item=items.find(item=>item.id===editor.closest('.comment-card')?.dataset.commentId);if(!item)return;
        const edit=currentEdit(item);
        if(!connected){edit.error='暂时无法连接本机工作台，修改已保留。';cards.get(item.id)?.update(item);return}
        if(edit.dirty)actItem('save',item);
      }
    });
    ui.close.addEventListener('click',()=>setOpen(false,true));ui.collect.addEventListener('click',collect);ui.reconnect.addEventListener('click',()=>refresh());
    ui.limit.addEventListener('change',saveLimit);
    ui['select-all'].addEventListener('change',()=>{
      defaultSelected=ui['select-all'].checked;selectionOverrides.clear();
      if(defaultSelected===false){selectedOnly=false;reviewing=false;reviewId=''}
      drawStatus();drawList();
    });
    ui['selected-only'].addEventListener('click',()=>{
      selectedOnly=!selectedOnly;drawStatus();drawList();ui.list.scrollTop=0;
    });
    ui['review-start'].addEventListener('click',toggleReview);
    ui['enqueue-all'].addEventListener('click',enqueueAll);
    ui['review-prev'].addEventListener('click',()=>navigateReview(-1));
    ui['review-next'].addEventListener('click',()=>navigateReview(1));
    ui['queue-link'].addEventListener('click',()=>selectView('queue'));
    ui.pause.addEventListener('click',()=>changeQueue());ui.enabled.addEventListener('change',saveSettings);ui.undo.addEventListener('click',restoreSkipped);
    for(const tab of ui.tabs){tab.addEventListener('click',()=>selectView(tab.dataset.view));tab.addEventListener('keydown',event=>{
      const tabs=ui.tabs.filter(t=>!t.hidden),index=tabs.indexOf(tab),n=tabs.length;
      const next=event.key==='ArrowRight'?(index+1)%n:event.key==='ArrowLeft'?(index+n-1)%n:event.key==='Home'?0:event.key==='End'?n-1:-1;
      if(next>=0){event.preventDefault();selectView(tabs[next].dataset.view);tabs[next].focus({preventScroll:true})}
    })}
    drawStatus();drawList();
  }
  function currentEdit(item){
    let edit=edits.get(item.id);
    if(!edit){edit={value:item.draft,revision:item.revision,dirty:false,error:'',backup:null};edits.set(item.id,edit)}
    if(!edit.dirty&&!pending.has(item.id)){edit.value=item.draft;edit.revision=item.revision}
    edit.conflict=edit.dirty&&edit.revision!==item.revision;
    return edit;
  }
  function drawStatus(){
    if(!panel)return;
    const isX=platform==='x',collection=isX?state?.collection||{}:{},count=queueCount();
    const reading=view==='candidates';
    ui.collect.disabled=!connected||(isX&&!reading&&collectionBusy())||actionPending==='collect'||limitPending;
    ui.collect.textContent=actionPending==='collect'?'刷新中…':isX&&!reading&&collectionBusy()?'准备中…':'刷新';
    ui['limit-label'].textContent=reading?'浏览上限':'草稿目标';
    ui.limit.max=String(reading?100:QUANTITIES[platform]);
    ui.limit.disabled=!connected||limitPending;
    if(!limitPending&&document.activeElement!==ui.limit)ui.limit.value=String(reading?readingLimit(state?.settings):quantity(state?.settings,platform));
    ui.state.dataset.state=actionError||requestError?'error':collection.state||'idle';
    ui.state.textContent=actionError||requestError||itemsError||(!connected?(connecting||!hasLoaded?'正在连接本机工作台…':'无法连接本机工作台。'):
      isX&&collectionBusy()?(collection.message||({collect:'读取合适的帖子',draft:'准备评论草稿',drafting:'准备评论草稿'}[collection.phase])||'正在准备评论…'):
      ['blocked','failed','partial'].includes(collection.state)?collection.message||'部分帖子尚未准备完成。':'');
    ui.state.hidden=!ui.state.textContent;ui.reconnect.hidden=(connected&&!itemsError)||connecting;ui.reconnect.textContent=connected&&itemsError?'刷新列表':'重新连接';
    ui.enabled.closest('label').hidden=!isX;ui.enabled.disabled=!isX||!connected||settingsPending;if(!settingsPending)ui.enabled.checked=state?.settings?.enabled===true;
    const times=arr(state?.settings?.collection_times);
    ui.schedule.textContent=connected&&isX?(state.settings.enabled?(times.length?times.join(' · ')+' 自动准备':'每天定时准备'):'定时准备已暂停'):'';
    ui.note.textContent=reading?'已采集的未处理原帖 · 仅浏览':view==='sent'?'已确认发送的评论':'逐条确认发送';
    const total=Number(platformCounts()?.pending)||0,target=quantity(state?.settings,'x');
    ui.inventory.textContent=connected?'待评论 '+total+' / '+target+' 条':'X 评论草稿';
    const stats=collection.stats||{},channels=arr(collection.coverage).filter(row=>row&&typeof row==='object');
    const observed=Number.isInteger(stats.collected)?stats.collected:channels.length&&channels.every(row=>Number.isInteger(row.discovered))?channels.reduce((n,row)=>n+row.discovered,0):null;
    const funnel=[];
    if(collectionBusy())funnel.push('本轮目标 '+(Number.isInteger(collection.limit)?collection.limit:Math.max(0,target-total))+' 条');
    else if(Number.isInteger(collection.count))funnel.push('上轮新增 '+collection.count+' 条');
    if(Number.isInteger(observed))funnel.push((Number.isInteger(stats.collected)?'读取原帖 ':'频道发现合计 ')+observed+' 条');
    if(Number.isInteger(collection.count)&&collectionBusy())funnel.push('已保存 '+collection.count+' 条');
    ui.funnel.textContent=connected?funnel.join(' · '):'';
    ui.funnel.hidden=!connected||!funnel.length;
    for(const countNode of panel.querySelectorAll('[data-count]')){
      const key=countNode.dataset.count,number=key==='pending'?total:platformCounts()?.[key];
      motionText(countNode,Number.isInteger(number)&&number>0?String(number):'');
    }
    const q=activeQueue();
    ui.queue.hidden=!count&&!q.paused&&!LIVE.has(q.state)&&q.state!=='review';
    ui.pause.textContent=q.paused?'继续':'暂停';
    ui.pause.hidden=false;ui.pause.disabled=!connected||actionPending==='queue';
    ui['queue-message'].textContent=str(q.message);ui['queue-message'].hidden=!ui['queue-message'].textContent||ui['queue-message'].textContent==='队列已暂停';
    ui.undo.closest('.comments-undo').hidden=!lastSkipped;ui.undo.disabled=!connected||actionPending==='restore';
    drawSelection();drawCountdown();drawCoverage();
    button.dataset.state=working()?'running':'';
    button.setAttribute('aria-label','X 评论'+(total?'，'+total+' 条待审':''));
    for(const tab of ui.tabs){const selected=tab.dataset.view===view;tab.hidden=false;tab.setAttribute('aria-selected',String(selected));tab.tabIndex=selected?0:-1}
    syncTabMotion(panel.querySelector('.comments-tabs'));
    ui.list.setAttribute('aria-label',{pending:'待评论',queue:'发送队列',sent:'已评论记录',candidates:'候选原帖'}[view]);
  }
  function drawCountdown(){
    if(!panel)return;
    const jobs=platformJobs(),count=jobs.filter(item=>LIVE.has(item.state)).length,
      uncertain=jobs.filter(item=>item.state==='uncertain').length,remaining=commentCountdown(state?.queue?.next_send_at);
    const sending=jobs.some(item=>item.state==='sending')||(platform==='x'&&state?.queue?.state==='sending'&&!state?.counts_by_platform);
    if(platform==='xhs'){
      const q=activeQueue(),waiting=jobs.filter(j=>j.state==='queued').length,active=jobs.find(j=>['manual_review','manual_uncertain','uncertain'].includes(j.state));
      ui['queue-state'].textContent=(q.paused?'队列已暂停':active?(active.state==='manual_review'?'等待人工发布':'结果待核实'):waiting?'等待逐条发布':'队列空闲')+(waiting?' · '+waiting+' 条排队':'');
      ui.queue.dataset.state=q.paused?'paused':active?'sending':'waiting';return;
    }
    ui['queue-state'].textContent=state?.queue?.paused?'队列已暂停'+(count?' · '+count+' 条待发送':''):
      sending?'正在发送'+(count>1?' · 还有 '+(count-1)+' 条':''):
      remaining>0&&count?'约 '+remaining+' 秒后继续 · '+count+' 条排队':
      count?count+' 条排队中':uncertain?uncertain+' 条结果待核实':'等待核实结果';
    ui.queue.dataset.state=state?.queue?.paused?'paused':sending?'sending':'waiting';
  }
  function drawCoverage(){
    const collection=platform==='x'?state?.collection||{}:{},warnings=arr(collection.warnings).map(value=>typeof value==='string'?value:str(value?.message||value?.reason)).filter(Boolean);
    const coverage=arr(collection.coverage).map(value=>{
      if(typeof value==='string')return value;
      if(!value||typeof value!=='object')return '';
      const platform=PLATFORMS[value.platform]||str(value.platform);
      const count=value.discovered??value.posts??value.count??value.collected;
      return [platform,str(value.channel),str(value.message||value.reason||value.note),Number.isInteger(count)?count+(Number.isInteger(value.discovered)?' 条候选':' 条已读取'):''].filter(Boolean).join(' · ');
    }).filter(Boolean);
    const stats=collection.stats||{},reasonNames={duplicate_or_excluded:'历史去重或排除',invalid_source:'来源无效',unverified_account:'账号未核实',own_post:'自己的帖子',excluded_author:'排除作者',insufficient_text:'原文不充分',redline:'内容安全筛选',unreviewed_portrait:'人物画面尚未核验',promotion:'推广内容筛选',instruction_in_source:'原帖包含指令性文本',irrelevant:'题材不相关',duplicate_draft:'草稿重复',author_concentration:'同作者草稿过多'};
    for(const [kind,label] of [['filtered','预筛'],['rejected','草稿校验']]){
      for(const [reason,count] of Object.entries(stats[kind]||{}))if(Number.isInteger(count)&&count>0)coverage.push(label+' · '+(reasonNames[reason]||reason)+' '+count+' 条');
    }
    if(Number.isInteger(stats.included)&&Number.isInteger(stats.drafted)&&stats.included>stats.drafted)
      coverage.push('通过预筛但未生成合格草稿 '+(stats.included-stats.drafted)+' 条（不强行凑数）');
    const measured=[['collected','读取原帖'],['eligible','通过预筛'],['included','提交核验'],['drafted','合格草稿'],['model_skipped','模型跳过']].filter(([k])=>Number.isInteger(stats[k])).map(([k,label])=>label+' '+stats[k]+' 条');
    if(measured.length)coverage.unshift(measured.join(' · '));
    const detail=ui.coverage.closest('details');detail.hidden=!warnings.length&&!coverage.length;
    ui['coverage-title'].textContent=warnings.length?'详情 · '+warnings.length+' 项提示':'准备详情';
    const signature=JSON.stringify([warnings,coverage]);
    if(ui.coverage.dataset.signature===signature)return;
    ui.coverage.dataset.signature=signature;ui.coverage.replaceChildren();
    for(const text of [...warnings,...coverage])ui.coverage.append(node('li','',text));
  }
  function emptyContent(){
    const blank=node('div','comments-empty');
    if(reviewView()&&selectedOnly&&selectionRows().length&&!selectionRows().some(selected)){
      blank.append(node('h3','','没有已选草稿'),control('显示全部','secondary',()=>{selectedOnly=false;drawStatus();drawList()}));
      return blank;
    }
    if(loading&&!hasLoaded){blank.append(node('h3','','正在读取评论…'));return blank}
    if(!connected){blank.append(node('h3','','连接本机工作台'),node('p','','草稿与记录保存在本机。'));const local=node('a','secondary','打开本机工作台 ↗');local.href=new URL('/#comments',endpoint('')).href;local.target='_blank';local.rel='noopener noreferrer';blank.append(local);return blank}
    const labels={pending:['暂时没有待评论的帖子',collectionBusy()?'正在准备，完成后会出现在这里。':'点击「刷新」，读取合适的帖子。'],queue:['队列是空的','确认一条评论，它就会在这里等待发送。'],sent:['还没有已评论记录','发送成功后自动归档到这里。']};
    if(platform==='xhs'&&view==='pending'){blank.append(node('h3','','暂无待处理笔记'),node('p','','点击「添加笔记」，保存你选择的笔记和草稿。'));return blank}
    if(view==='candidates'){blank.append(node('h3','','暂无可浏览的新原帖'),node('p','','已采集记录中暂无满足筛选且尚未处理的内容。'));return blank}
    const [title,description]=labels[view];blank.append(node('h3','',title),node('p','',platform==='xhs'&&view==='queue'?'在待评论列表加入队列，再逐条打开原笔记发布。':description));return blank;
  }
  function createCard(initial){
    let item=initial;
    const article=node('article','comment-card');article.dataset.commentId=item.id;article.tabIndex=-1;
    const heading=node('div','comment-heading'),identity=node('div','comment-identity');
    const platformNode=node('span','comment-platform'),author=node('strong'),metric=node('span','comment-metric'),original=link('原帖 ↗',item.source_url,item.platform);
    const choose=node('input','comment-select');choose.type='checkbox';choose.setAttribute('aria-label','选择此评论草稿');
    choose.addEventListener('change',()=>{
      if(!reviewView()||!selectable(item))return;
      selectionOverrides.set(item.id,choose.checked);
      drawSelection();
      if(selectedOnly||reviewing)drawList();
    });
    identity.append(choose,platformNode,author,metric);heading.append(identity,original);
    const excerpt=node('p','comment-excerpt'),details=node('details','comment-context'),summary=node('summary','','原帖与讨论'),originalText=node('blockquote'),context=node('div','comment-replies'),reason=node('p','comment-reason');
    details.append(summary,originalText,context,reason);
    const editorWrap=node('div','comment-editor'),account=node('p','comment-account'),label=node('label','sr-only','评论草稿'),textarea=node('textarea','comment-input');
    textarea.rows=2;textarea.id='comment-draft-'+item.id;label.htmlFor=textarea.id;textarea.setAttribute('spellcheck','false');textarea.setAttribute('aria-describedby','comment-feedback-'+item.id);
    const count=node('span','comment-length'),feedback=node('p','comment-feedback');feedback.id='comment-feedback-'+item.id;feedback.setAttribute('role','status');feedback.setAttribute('aria-live','polite');
    const actions=node('div','comment-actions');
    const send=control('发布评论','primary',()=>actItem('enqueue',item));
    const save=control('保存草稿','secondary',()=>actItem('save',item));
    const skip=control('跳过','comment-quiet',()=>actItem('skip',item));
    const cancel=control('取消发送','secondary',()=>actItem('cancel',item));
    const reconcile=control('核实结果','secondary',()=>actItem('reconcile',item));
    const adopt=control('载入新草稿','secondary',()=>{
      const edit=currentEdit(item);edit.backup=edit.value;edit.value=item.draft;edit.revision=item.revision;edit.dirty=false;edit.error='';update(item);textarea.focus({preventScroll:true});
    });
    const restore=control('恢复我的修改','comment-quiet',()=>{
      const edit=currentEdit(item);if(edit.backup===null)return;edit.value=edit.backup;edit.backup=null;edit.dirty=edit.value!==item.draft;edit.error='';update(item);
    });
    actions.append(send,save,skip,cancel,reconcile,adopt,restore,count);
    const sentCopy=node('blockquote','comment-sent-copy'),receipt=node('div','comment-receipt');
    editorWrap.append(account,label,textarea,sentCopy,actions,feedback,receipt);article.append(heading,excerpt,details,editorWrap);
    textarea.addEventListener('input',()=>{const edit=currentEdit(item);edit.value=textarea.value;edit.dirty=edit.value!==item.draft;edit.error='';update(item,{typing:true})});
    function update(next,{typing=false}={}){
      item=next;const edit=currentEdit(item),isPending=reviewView()&&EDITABLE.has(item.state),inFlight=pending.has(item.id);
      choose.hidden=!isPending||!selectable(item);choose.checked=selected(item);choose.disabled=inFlight;
      const focused=reviewView()&&reviewing&&selected(item)&&item.id===reviewId;
      article.classList.toggle('comment-review-current',focused);
      if(focused)article.setAttribute('aria-current','true');else article.removeAttribute('aria-current');
      article.dataset.state=item.state;article.setAttribute('aria-busy',String(inFlight||item.state==='sending'));
      platformNode.textContent=PLATFORMS[item.platform];platformNode.dataset.platform=item.platform;platformNode.hidden=item.platform==='x';
      author.textContent=str(item.author)||str(item.author_handle)||'原帖作者';metric.textContent=[stamp(item.published_at||item.observed_at),metricText(item.metrics)].filter(Boolean).join(' · ');
      original.href=safeCommentSource(item.source_url,item.platform);excerpt.textContent=sourceExcerpt(item);
      originalText.textContent=str(item.text)||str(item.title);reason.textContent=str(item.reason);reason.hidden=!reason.textContent;
      const contextSignature=JSON.stringify(item.context||[]);
      if(context.dataset.signature!==contextSignature){
        context.dataset.signature=contextSignature;context.replaceChildren();
        for(const reply of arr(item.context).slice(0,8)){
          const paragraph=node('p');paragraph.textContent=typeof reply==='string'?reply:[str(reply?.author||reply?.author_handle),str(reply?.text)].filter(Boolean).join('：');
          if(paragraph.textContent)context.append(paragraph);
        }
      }
      details.hidden=!originalText.textContent&&!context.childElementCount&&!reason.textContent;
      account.textContent=(item.state==='sent'?'已用 ':'以 ')+accountLabel(item.job?.receipt?.account||item.job?.approval?.account||item.account)+' 评论';
      account.dataset.verified=sameCommentAccount(item.account,state?.accounts?.[item.platform])?'true':'false';
      label.hidden=!isPending;textarea.hidden=!isPending;textarea.disabled=inFlight;
      if(!typing&&textarea.value!==edit.value)textarea.value=edit.value;
      const approvalText=item.job?.receipt?.text||item.job?.approval?.text||item.job?.text;
      sentCopy.hidden=isPending;sentCopy.textContent=str(approvalText)||item.draft;
      const problem=commentSendProblem(item,edit.value,state?.accounts),over=commentLength(edit.value,item.platform)>LIMITS[item.platform];
      count.textContent=isPending?commentLength(edit.value,item.platform)+' / '+LIMITS[item.platform]:LABELS[item.state]||'';
      count.dataset.over=String(over);
      send.hidden=!isPending;send.disabled=inFlight||!connected||Boolean(problem)||edit.conflict;
      send.textContent=inFlight?'正在处理…':'发布评论';send.title=edit.conflict?'先处理已更新的草稿':problem;
      save.hidden=!isPending||!edit.dirty||edit.conflict;save.disabled=inFlight||!connected||Boolean(commentTextProblem(edit.value,item.platform));
      skip.hidden=!isPending;skip.disabled=inFlight||!connected;
      cancel.hidden=!(item.job?.can_cancel===true||(item.state==='queued'&&item.job?.can_cancel!==false))||!item.job?.id;cancel.disabled=inFlight||!connected;
      cancel.textContent='取消发送';
      reconcile.hidden=item.state!=='uncertain'||!item.job?.id;reconcile.disabled=inFlight||!connected;
      adopt.hidden=!edit.conflict||!isPending;adopt.disabled=inFlight;
      restore.hidden=edit.backup===null||!isPending;restore.disabled=inFlight;
      feedback.textContent=edit.error||(edit.conflict?'草稿已在另一处更新。当前修改已保留，请先载入新草稿。':
        item.state==='uncertain'?str(item.job?.message)||'还未确认是否发出，先核实结果。':
        ['failed','blocked'].includes(item.state)?str(item.job?.message)||'本次未发出，可以修改后再发布。':
        item.state==='sending'?'正在核实发送结果…':
        isPending&&!sameCommentAccount(item.account,state?.accounts?.[item.platform])?'账号尚未核实，请重新准备。':'');
      feedback.hidden=!feedback.textContent;
      const receiptSignature=JSON.stringify([item.job?.receipt,item.job?.sent_at,item.updated_at,item.state]);
      if(receipt.dataset.signature!==receiptSignature){
        receipt.dataset.signature=receiptSignature;receipt.replaceChildren();receipt.hidden=item.state!=='sent';
        if(item.state==='sent'){
          const sentAt=item.job?.sent_at||item.job?.receipt?.observed_at||item.updated_at;
          const when=stamp(sentAt);if(when)receipt.append(node('span','',when+' · 北京时间'));
          const url=safeCommentSource(item.job?.receipt?.comment_url,item.platform);
          if(url)receipt.append(link('查看评论 ↗',url,item.platform));
        }
      }
    }
    update(item);return {article,update};
  }
  function createReadingCard(item){
    const article=node('article','comment-card');article.dataset.readingId=item.id;
    function update(next){
      const heading=node('div','comment-heading'),identity=node('div','comment-identity');
      identity.append(node('strong','',next.author||'X 原帖'),node('span','comment-metric',stamp(next.published_at||next.observed_at)));
      heading.append(identity,link('查看原帖 ↗',next.source_url,'x'));
      const body=node('p','comment-excerpt',next.text);
      article.replaceChildren(heading,body);
    }
    update(item);return {article,update};
  }
  function drawList(){
    if(!panel)return;
    const shown=view==='candidates'?items.slice(0,readingLimit(state?.settings)):currentItems();
    const prior=captureLayout(ui.list);
    const scroll=ui.list.scrollTop,visible=new Set(shown.map(item=>item.id));
    for(const [id,card] of cards)if(!visible.has(id)){card.article.remove();cards.delete(id)}
    if(!shown.length){
      for(const card of cards.values())card.article.remove();cards.clear();ui.list.replaceChildren(emptyContent());return;
    }
    ui.list.querySelector('.comments-empty')?.remove();
    for(const item of shown){
      let card=cards.get(item.id);if(!card){card=view==='candidates'?createReadingCard(item):createCard(item);cards.set(item.id,card);ui.list.append(card.article)}else card.update(item);
    }
    // Keep an existing editor in place while polling; append newly discovered posts.
    ui.list.scrollTop=scroll;
    animateLayout(ui.list,prior);
  }
  function selectView(next,nextPlatform=platform){
    if(next==='review')next='pending';
    if(!VIEWS.includes(next)||nextPlatform!=='x')return;
    if(next===view&&nextPlatform===platform)return;
    if(reviewing){reviewing=false;reviewId='';selectedOnly=previousFilter}
    if(view==='candidates'||next==='candidates'){for(const card of cards.values())card.article.remove();cards.clear()}
    view=next;viewSerial++;items=cache.get(cacheKey())||[];itemsError='';loading=true;
    ui.limit.value=String(view==='candidates'?readingLimit(state?.settings):quantity(state?.settings,platform));
    drawStatus();drawList();ui.list.scrollTop=0;
    if(refreshTask)refreshTask.finally(()=>{if(!destroyed)refresh()});else refresh();
  }
  function schedule(){
    clearTimeout(timer);timer=undefined;clearInterval(ticker);ticker=undefined;
    if(destroyed||document.hidden||(!opened&&!working()))return;
    timer=setTimeout(()=>refresh(),working()?pollMs:Math.max(15000,pollMs));
    if(opened&&queueCount())ticker=setInterval(drawCountdown,1000);
  }
  async function refresh(){
    ensurePanel();if(destroyed)return;if(refreshTask)return refreshTask;
    const serial=++refreshSerial,selection=viewSerial,currentKey=cacheKey();
    connecting=true;drawStatus();
    refreshTask=(async()=>{
      const [statusResult,listResult]=await Promise.allSettled([request('status'),request('items')]);
      if(destroyed||serial!==refreshSerial)return;
      if(statusResult.status==='fulfilled'){
        try{
          state=normalizeCommentsStatus(statusResult.value);connected=true;requestError='';
          const sent=Number(state.counts_by_platform?.x?.sent??state.counts?.sent)||0;
          if(hasLoaded&&sent>lastSent)inform(sent-lastSent===1?'评论已发送，已移入“已评论”。':(sent-lastSent)+' 条评论已发送，已归档。');
          lastSent=sent;
          if(followCollection&&state.collection?.id===followCollection&&!collectionBusy()&&['ready','complete','partial'].includes(state.collection?.state)){followCollection='';inform('评论草稿已准备好。')}
        }catch(error){connected=false;requestError=error.message}
      }else{connected=false;requestError='暂时无法连接本机工作台。'}
      if(selection===viewSerial){
        if(listResult.status==='fulfilled'){
          try{items=view==='candidates'?normalizeReadingCandidates(listResult.value):normalizeCommentItems(listResult.value).filter(item=>item.platform==='x');cache.set(currentKey,items);itemsError='';
            if(view==='pending'){
              const ids=new Set(items.filter(selectable).map(item=>item.id));
              for(const id of selectionOverrides.keys())if(!ids.has(id)&&!pending.has(id))selectionOverrides.delete(id);
            }}catch(error){itemsError=error.message}
        }else if(connected)itemsError='评论列表暂时无法读取，请重新连接。';
      }
      hasLoaded=true;loading=false;drawStatus();drawList();
    })().finally(()=>{refreshTask=null;connecting=false;drawStatus();schedule()});
    return refreshTask;
  }
  function patchItem(item){
    if(!item||!validCommentId(item.id))return;
    items=items.map(old=>old.id===item.id?item:old);
    for(const [key,values] of cache)cache.set(key,values.map(old=>old.id===item.id?item:old));
  }
  async function actItem(action,item){
    if(destroyed||!connected||pending.has(item.id)||actionPending==='stage')return;
    const edit=currentEdit(item);
    if(['enqueue','save'].includes(action)){
      const problem=action==='enqueue'?commentSendProblem(item,edit.value,state?.accounts):commentTextProblem(edit.value,item.platform);
      if(problem||edit.conflict){edit.error=problem||'草稿已更新，请先载入新草稿。';cards.get(item.id)?.update(item);return}
    }
    const submittedText=edit.value.trim(),submittedRevision=edit.revision;
    const body=action==='cancel'||action==='reconcile'?{action,job_id:item.job?.id}:{action,id:item.id,revision:submittedRevision};
    if(['enqueue','save'].includes(action))body.draft=submittedText;
    if(action==='enqueue')body.account_id=item.account.account_id;
    pending.add(item.id);edit.error='';cards.get(item.id)?.update(item);
    try{
      const result=await request('',body);
      if(destroyed)return;
      if(result.item)patchItem(result.item);
      if(action==='save'){
        if(result.item&&validRevision(result.item.revision)){edit.revision=result.item.revision;edit.dirty=edit.value.trim()!==result.item.draft;if(!edit.dirty)edit.value=result.item.draft}
        else{edit.dirty=false;edit.value=submittedText}
        inform('草稿已保存。');
      }else if(action==='enqueue'){
        edits.delete(item.id);selectionOverrides.delete(item.id);items=items.filter(value=>value.id!==item.id);cache.delete('pending|x');
        inform('已加入发送队列。发送前可取消。');
      }else if(action==='skip'){
        lastSkipped=result.item?{item:result.item,edit:{...edit}}:null;edits.delete(item.id);items=items.filter(value=>value.id!==item.id);inform('已跳过，可撤销。');
      }else if(action==='cancel'){
        if(item.job?.manual)items=items.filter(value=>value.id!==item.id);
        inform('已取消发送，草稿已保留。');
      }
      else if(action==='reconcile')inform('正在核实结果。');
      actionError='';
    }catch(error){
      edit.error=error.message||'本次操作未完成。';
      if(error.status===409)await refresh();
    }finally{
      pending.delete(item.id);drawStatus();drawList();
    }
    await refresh();
  }
  async function enqueueAll(){
    if(destroyed||!connected||batchPending||!reviewView())return;
    const rows=reviewRows();
    if(!rows.length)return;
    // First press arms the action, second press submits every reviewed draft at once.
    if(!batchArmed){
      batchArmed=true;clearTimeout(batchTimer);
      batchTimer=setTimeout(()=>{batchArmed=false;drawStatus()},5000);
      drawStatus();return;
    }
    batchArmed=false;clearTimeout(batchTimer);batchTimer=undefined;
    const references=[];
    for(const item of rows){
      const edit=currentEdit(item);
      const problem=commentSendProblem(item,edit.value,state?.accounts);
      if(problem||edit.conflict){
        edit.error=problem||'草稿已更新，请先载入新草稿。';
        cards.get(item.id)?.update(item);
        continue;
      }
      references.push({id:item.id,revision:edit.revision,draft:edit.value.trim(),
        account_id:str(item.account?.account_id)});
    }
    if(!references.length){inform('已选的评论都需要先处理，暂未加入队列。');drawStatus();drawList();return}
    batchPending=true;actionError='';
    for(const ref of references)pending.add(ref.id);
    drawStatus();drawList();
    try{
      const result=await request('',{action:'enqueue_batch',items:references});
      if(destroyed)return;
      const done=new Set(arr(result.items).map(item=>str(item.id)).filter(validCommentId));
      const skipped=arr(result.skipped).filter(row=>row&&typeof row.id==='string');
      for(const id of done){edits.delete(id);selectionOverrides.delete(id)}
      items=items.filter(item=>!done.has(item.id));
      for(const [key,values] of cache)cache.set(key,values.filter(item=>!done.has(item.id)));
      const detail=skipped.length?str(skipped[0].message):'';
      if(done.size&&!skipped.length){actionError='';inform('已把 '+done.size+' 条评论加入发送队列，仍按原有节奏逐条发送。')}
      else if(done.size){actionError='';inform('已加入 '+done.size+' 条，'+skipped.length+' 条需要先处理'+(detail?'：'+detail:'。'))}
      else actionError=detail||'没有评论加入队列，请刷新后重试。';
    }catch(error){actionError=error.message||'批量加入队列未完成。'}
    finally{
      batchPending=false;for(const ref of references)pending.delete(ref.id);
      drawStatus();drawList();
    }
    await refresh();
  }
  async function restoreSkipped(){
    if(!lastSkipped||!connected||actionPending==='restore'||destroyed)return;
    const saved=lastSkipped;actionPending='restore';actionError='';drawStatus();
    try{
      const result=await request('',{action:'restore',id:saved.item.id,revision:saved.item.revision});
      if(saved.edit.dirty&&result.item)edits.set(result.item.id,{...saved.edit,revision:result.item.revision,error:'',conflict:false});
      lastSkipped=null;inform('已恢复到待评论。');
    }catch(error){actionError=error.message||'暂时无法撤销。'}
    finally{actionPending='';drawStatus()}
    await refresh();
  }
  async function collect(){
    if(!connected||(platform==='x'&&view!=='candidates'&&collectionBusy())||actionPending||limitPending||destroyed)return;
    if(platform==='xhs'||view==='candidates'){await refresh();return}
    actionPending='collect';actionError='';drawStatus();
    try{
      const result=await request('',{action:'collect',platform:'x'});const next=result.status||result;
      if(next.version===1&&next.settings&&next.queue)state=normalizeCommentsStatus(next);
      else if(result.collection)state={...state,collection:result.collection};
      followCollection=state?.collection?.id||'';
      inform(['failed','blocked'].includes(state?.collection?.state)?state.collection.message||'本次未能开始准备。':'已开始准备，完成后会出现在待评论里。');
    }catch(error){actionError=error.message||'暂时无法开始准备。'}
    finally{actionPending='';drawStatus();schedule()}
    await refresh();
  }
  async function changeQueue(){
    if(!connected||actionPending==='queue'||destroyed)return;
    const target=platform,action=activeQueue().paused?'resume':'pause';actionPending='queue';actionError='';drawStatus();
    try{
      const result=await request('',target==='xhs'?{action,platform:'xhs'}:{action});
      if(target==='xhs')state={...state,manual_queue:result.manual_queue||{...state.manual_queue,paused:action==='pause'}};
      else if(result.status)state=normalizeCommentsStatus(result.status);
      else if(result.version===1&&result.settings&&result.queue)state=normalizeCommentsStatus(result);
      else state={...state,queue:result.queue||{...state.queue,paused:action==='pause'}};
      inform(action==='pause'?'已暂停后续发送。':'队列已继续。');
    }catch(error){actionError=error.message||'队列状态未更新。'}
    finally{actionPending='';drawStatus();schedule()}
    await refresh();
  }
  async function saveLimit(){
    if(!connected||limitPending||destroyed)return;
    const target=platform,reading=view==='candidates',maximum=reading?100:QUANTITIES[target],value=Number(ui.limit.value);
    if(!Number.isInteger(value)||value<1||value>maximum){
      ui.limit.value=String(reading?readingLimit(state?.settings):quantity(state?.settings,target));inform('请输入 1–'+maximum+' 的整数。');return;
    }
    limitPending=true;drawStatus();
    try{
      const result=await request('',reading?{action:'reading_limit',limit:value}:{action:'limit',platform:target,limit:value});
      state={...state,settings:result.settings||{...state.settings,limits:{...state.settings?.limits,[target]:value}}};
      inform('数量已保存。');
    }catch(error){actionError=error.message||'数量未保存。'}
    finally{limitPending=false;ui.limit.value=String(view==='candidates'?readingLimit(state?.settings):quantity(state?.settings,platform));drawStatus();drawList()}
    if(reading)await refresh();
  }
  async function saveSettings(){
    if(!connected||settingsPending||destroyed)return;
    const enabled=ui.enabled.checked;settingsPending=true;actionError='';drawStatus();
    try{
      const result=await request('',{action:'settings',enabled});
      if(result.status)state=normalizeCommentsStatus(result.status);
      else if(result.version===1&&result.settings&&result.queue)state=normalizeCommentsStatus(result);
      else state={...state,settings:{...state.settings,enabled}};
      inform(enabled?'已开启定时准备。':'已暂停定时准备。');
    }catch(error){actionError=error.message||'设置未保存。'}
    finally{settingsPending=false;drawStatus();schedule()}
    await refresh();
  }
  function setOpen(value,restore=false){
    ensurePanel();opened=value;if(!value)composing=false;
    if(value){float.show(true);refresh()}else{float.close(restore);schedule()}
  }
  const toggle=()=>setOpen(!opened,true);
  const escape=event=>{
    if(!opened||event.key!=='Escape'||event.defaultPrevented||event.isComposing||composing||event.keyCode===229||document.fullscreenElement)return;
    const dialog=event.target?.closest?.('[role=dialog]');if(dialog&&dialog!==panel||!float?.isFront())return;
    event.preventDefault();setOpen(false,true);
  };
  const visibility=()=>{if(!document.hidden&&(opened||working()))refresh();else{clearTimeout(timer);clearInterval(ticker)}};
  const beforeUnload=event=>{if([...edits.values()].some(edit=>edit.dirty)){event.preventDefault();event.returnValue=''}};
  button.setAttribute('aria-controls','comments-panel');button.setAttribute('aria-expanded','false');button.classList.add('comments-open');
  button.addEventListener('click',toggle);document.addEventListener('keydown',escape);document.addEventListener('visibilitychange',visibility);
  window.addEventListener('beforeunload',beforeUnload);
  if(new URL(href()).hash==='#comments')setOpen(true);
  return {open:()=>setOpen(true),close:()=>setOpen(false,true),refresh,selectView,
    destroy(){destroyed=true;clearTimeout(timer);clearInterval(ticker);clearTimeout(batchTimer);refreshSerial++;for(const controller of aborters)controller.abort();
      button.removeEventListener('click',toggle);float?.close(false);document.removeEventListener('keydown',escape);document.removeEventListener('visibilitychange',visibility);window.removeEventListener('beforeunload',beforeUnload);
      panel?.remove();button.setAttribute('aria-expanded','false')}};
}
