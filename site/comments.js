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
  if(!['','status','items'].includes(route)||!VIEWS.includes(view)||(platform&&!Object.hasOwn(PLATFORMS,platform))||(view==='candidates'&&platform!=='x'))throw new Error('评论地址无效。');
  const origin=localHost(page.hostname)&&page.protocol==='http:'?page.origin:'http://127.0.0.1:18741';
  const url=new URL('/api/comments'+(route?'/'+route:''),origin);
  if(route==='items'){url.searchParams.set('view',view);if(platform)url.searchParams.set('platform',platform)}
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
  let panel,ui={},opened=false,destroyed=false,connected=false,connecting=false,state,view='pending',platform='x',items=[],pageIndex=0;
  let requestError='',actionError='',loading=true,actionPending='',settingsPending=false,limitPending=false,refreshTask,timer,ticker,refreshSerial=0,viewSerial=0;
  let lastSent=0,hasLoaded=false,itemsError='',followCollection='',lastSkipped=null,composing=false;
  const cards=new Map(),edits=new Map(),pending=new Set(),aborters=new Set(),cache=new Map();
  const endpoint=route=>commentsEndpoint(href(),route,{view,platform});
  const collectionBusy=()=>LIVE.has(state?.collection?.state);
  const queueBusy=()=>LIVE.has(state?.queue?.state)||arr(state?.queue?.items).some(item=>LIVE.has(item.state));
  const platformCounts=()=>state?.counts_by_platform?.[platform]||(platform==='x'?state?.counts:{});
  const activeQueue=()=>platform==='xhs'?(state?.manual_queue||{paused:false,state:'idle',items:[]}):state?.queue||{};
  const platformJobs=()=>arr(activeQueue().items).filter(job=>(job.platform||'x')===platform);
  const queueCount=()=>Number.isInteger(platformCounts()?.queued)?platformCounts().queued:platformJobs().filter(item=>LIVE.has(item.state)||['manual_review','manual_uncertain','uncertain'].includes(item.state)).length;
  const pageSize=()=>quantity(state?.settings,'xhs');
  const pageCount=()=>Math.max(1,Math.ceil(items.length/pageSize()));
  const currentItems=()=>platform==='xhs'?items.slice(pageIndex*pageSize(),(pageIndex+1)*pageSize()):items;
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
    panel.innerHTML='<header class="comments-heading"><div><h2>评论</h2><p data-comments-schedule></p></div><div class="comments-heading-actions"><button class="secondary" type="button" data-comments-collect>刷新</button><button class="secondary" type="button" data-comments-add-note hidden>添加笔记</button><button class="secondary comments-close" type="button" data-comments-close aria-label="关闭评论工作台">×</button></div></header><div class="comments-platform-row"><div class="comments-platform-switch" role="tablist" aria-label="评论平台"><button type="button" role="tab" data-comment-platform="x" aria-selected="true">X</button><button type="button" role="tab" data-comment-platform="xhs" aria-selected="false">小红书</button></div><label class="comments-limit"><span data-comments-limit-label>待审目标</span><input type="number" min="1" max="100" step="1" value="12" data-comments-limit aria-label="数量"><span>条</span></label></div><div class="comments-tools"><div class="comments-tabs" role="tablist" aria-label="评论记录"><button type="button" role="tab" data-view="pending" aria-selected="true" tabindex="0">待评论 <span data-count="pending"></span></button><button type="button" role="tab" data-view="queue" aria-selected="false" tabindex="-1">队列 <span data-count="queued"></span></button><button type="button" role="tab" data-view="sent" aria-selected="false" tabindex="-1">已评论 <span data-count="sent"></span></button><button type="button" role="tab" data-view="candidates" aria-selected="false" tabindex="-1">候选原帖</button></div></div><div class="comments-state-row"><p data-comments-state role="status" aria-live="polite"></p><button type="button" class="secondary" data-comments-reconnect hidden>重新连接</button></div><details class="comments-coverage" hidden><summary data-comments-coverage-title>本次准备情况</summary><ul data-comments-coverage></ul></details><div class="comments-queue-bar" hidden><button type="button" data-comments-queue-link><span class="comments-queue-dot" aria-hidden="true"></span><span data-comments-queue-state></span></button><button type="button" class="secondary" data-comments-pause>暂停</button><p data-comments-queue-message hidden></p></div><form class="comments-note-form" data-comments-note-form hidden><input data-comments-note-url type="url" required placeholder="小红书笔记链接" aria-label="笔记链接"><textarea data-comments-note-text required rows="2" maxlength="4000" placeholder="粘贴笔记内容" aria-label="笔记内容"></textarea><textarea data-comments-note-draft rows="2" maxlength="500" placeholder="评论草稿（可选）" aria-label="评论草稿"></textarea><p>游戏参考：墨箭、步步为墙、汪汪谜阵、再来一弹、螺丝溜了。推荐时如实说明关联。</p><div class="comments-note-actions"><button type="submit" class="primary" data-comments-note-save>添加</button><button type="button" class="secondary" data-comments-note-cancel>取消</button></div></form><div class="comments-list" role="tabpanel" aria-label="待评论" tabindex="0"></div><div class="comments-undo" hidden><span>已跳过这条评论</span><button type="button" data-comments-undo>撤销</button></div><div class="comments-pagination" data-comments-pagination hidden><button type="button" class="secondary" data-comments-prev>上一页</button><span data-comments-page></span><button type="button" class="secondary" data-comments-next>下一页</button></div><footer class="comments-footer"><label><input type="checkbox" data-comments-enabled>定时准备</label><p data-comments-note>点击发布后，逐条发送</p></footer>';
    document.body.append(panel);
    for(const name of ['schedule','collect','close','state','reconnect','queue-link','queue-state','queue-message','pause','enabled','note','undo','coverage','coverage-title','limit','limit-label','add-note','note-form','note-url','note-text','note-draft','note-save','note-cancel','pagination','prev','next','page'])ui[name]=panel.querySelector('[data-comments-'+name+']');
    ui.list=panel.querySelector('.comments-list');ui.queue=panel.querySelector('.comments-queue-bar');ui.tabs=[...panel.querySelectorAll('[data-view]')];ui.platforms=[...panel.querySelectorAll('[data-comment-platform]')];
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
    for(const tab of ui.platforms){
      tab.addEventListener('click',()=>selectView('pending',tab.dataset.commentPlatform));
      tab.addEventListener('keydown',event=>{
        if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
        event.preventDefault();
        const next=event.key==='Home'?0:event.key==='End'?1:1-ui.platforms.indexOf(tab);
        selectView('pending',ui.platforms[next].dataset.commentPlatform);ui.platforms[next].focus({preventScroll:true});
      });
    }
    ui.limit.addEventListener('change',saveLimit);
    ui['add-note'].addEventListener('click',()=>{ui['note-form'].hidden=false;ui['note-url'].focus()});
    ui['note-cancel'].addEventListener('click',()=>{ui['note-form'].hidden=true});
    ui['note-form'].addEventListener('submit',addNote);
    ui.prev.addEventListener('click',()=>{if(pageIndex>0){pageIndex--;drawList();ui.list.scrollTop=0}});
    ui.next.addEventListener('click',()=>{if(pageIndex+1<pageCount()){pageIndex++;drawList();ui.list.scrollTop=0}});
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
    ui['add-note'].hidden=isX||view!=='pending';ui['add-note'].disabled=!connected||actionPending==='add-note';
    ui['note-form'].hidden=ui['note-form'].hidden||isX||view!=='pending';
    ui['note-save'].disabled=!connected||actionPending==='add-note';
    ui['limit-label'].textContent=reading?'浏览上限':isX?'待审目标':'每页数量';
    ui.limit.max=String(reading?100:QUANTITIES[platform]);
    ui.limit.disabled=!connected||limitPending;
    if(!limitPending&&document.activeElement!==ui.limit)ui.limit.value=String(reading?readingLimit(state?.settings):quantity(state?.settings,platform));
    for(const tab of ui.platforms){
      const selected=tab.dataset.commentPlatform===platform;
      tab.setAttribute('aria-selected',String(selected));tab.tabIndex=selected?0:-1;
    }
    ui.state.dataset.state=actionError||requestError?'error':collection.state||'idle';
    ui.state.textContent=actionError||requestError||itemsError||(!connected?(connecting||!hasLoaded?'正在连接本机工作台…':'无法连接本机工作台。'):
      isX&&collectionBusy()?(collection.message||({collect:'读取合适的帖子',draft:'准备评论草稿',drafting:'准备评论草稿'}[collection.phase])||'正在准备评论…'):
      ['blocked','failed','partial'].includes(collection.state)?collection.message||'部分帖子尚未准备完成。':'');
    ui.state.hidden=!ui.state.textContent;ui.reconnect.hidden=(connected&&!itemsError)||connecting;ui.reconnect.textContent=connected&&itemsError?'刷新列表':'重新连接';
    ui.enabled.closest('label').hidden=!isX;ui.enabled.disabled=!isX||!connected||settingsPending;if(!settingsPending)ui.enabled.checked=state?.settings?.enabled===true;
    const times=arr(state?.settings?.collection_times);
    ui.schedule.textContent=connected&&isX?(state.settings.enabled?(times.length?times.join(' · ')+' 自动准备':'每天定时准备'):'定时准备已暂停'):'';
    ui.note.textContent=reading?'已采集的未处理原帖 · 仅浏览':isX?(view==='sent'?'已确认发送的评论':'点击发布后，逐条发送'):(view==='sent'?'历史记录（含手动记录）':'加入队列后逐条人工发布');
    for(const countNode of panel.querySelectorAll('[data-count]')){
      const number=platformCounts()?.[countNode.dataset.count];countNode.textContent=Number.isInteger(number)&&number>0?String(number):'';
    }
    const q=activeQueue();
    ui.queue.hidden=!count&&!q.paused&&!LIVE.has(q.state)&&q.state!=='review';
    ui.pause.textContent=q.paused?'继续':'暂停';
    ui.pause.hidden=!isX&&!state?.manual_queue;ui.pause.disabled=!connected||actionPending==='queue'||(!isX&&q.paused&&platformJobs().some(j=>j.state==='manual_uncertain'));
    ui['queue-message'].textContent=str(q.message);ui['queue-message'].hidden=!ui['queue-message'].textContent||ui['queue-message'].textContent==='队列已暂停';
    ui.undo.closest('.comments-undo').hidden=!lastSkipped;ui.undo.disabled=!connected||actionPending==='restore';
    drawCountdown();drawCoverage();
    button.dataset.state=working()?'running':'';
    button.setAttribute('aria-label','评论'+(state?.counts?.pending?'，'+state.counts.pending+' 条待评论':''));
    for(const tab of ui.tabs){const selected=tab.dataset.view===view;tab.hidden=tab.dataset.view==='candidates'&&!isX;tab.setAttribute('aria-selected',String(selected));tab.tabIndex=selected?0:-1}
    ui.list.setAttribute('aria-label',{pending:'待评论',queue:'评论队列',sent:'已评论记录',candidates:'候选原帖'}[view]);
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
      const count=value.posts??value.count??value.collected;
      return [platform,str(value.message||value.reason||value.note),Number.isInteger(count)?count+' 条已读取':''].filter(Boolean).join(' · ');
    }).filter(Boolean);
    const detail=ui.coverage.closest('details');detail.hidden=!warnings.length&&!coverage.length;
    ui['coverage-title'].textContent=warnings.length?'本次准备 · '+warnings.length+' 项提示':'本次准备情况';
    const signature=JSON.stringify([warnings,coverage]);
    if(ui.coverage.dataset.signature===signature)return;
    ui.coverage.dataset.signature=signature;ui.coverage.replaceChildren();
    for(const text of [...warnings,...coverage])ui.coverage.append(node('li','',text));
  }
  function emptyContent(){
    const blank=node('div','comments-empty');
    if(loading&&!hasLoaded){blank.append(node('h3','','正在读取评论…'));return blank}
    if(!connected){blank.append(node('h3','','连接本机工作台'),node('p','','草稿与记录保存在本机。'));const local=node('a','secondary','打开本机工作台 ↗');local.href=new URL('/#comments',endpoint('')).href;local.target='_blank';local.rel='noopener noreferrer';blank.append(local);return blank}
    const labels={pending:['暂时没有待评论的帖子',collectionBusy()?'正在准备，完成后会出现在这里。':'点击「刷新」，读取合适的帖子。'],queue:['队列是空的','确认一条评论，它就会在这里等待发送。'],sent:['还没有已评论记录','发送成功后自动归档到这里。']};
    if(platform==='xhs'&&view==='pending'){blank.append(node('h3','','暂无待处理笔记'),node('p','','点击「添加笔记」，保存你选择的笔记和草稿。'));return blank}
    if(view==='candidates'){blank.append(node('h3','','暂无可浏览的新原帖'),node('p','','已采集记录中暂无满足筛选且尚未处理的内容。'));return blank}
    const [title,description]=labels[view];blank.append(node('h3','',title),node('p','',platform==='xhs'&&view==='queue'?'在待评论列表加入队列，再逐条打开原笔记发布。':description));return blank;
  }
  function createCard(initial){
    let item=initial;
    const article=node('article','comment-card');article.dataset.commentId=item.id;
    const heading=node('div','comment-heading'),identity=node('div','comment-identity');
    const platformNode=node('span','comment-platform'),author=node('strong'),metric=node('span','comment-metric'),original=link('原帖 ↗',item.source_url,item.platform);
    identity.append(platformNode,author,metric);heading.append(identity,original);
    const excerpt=node('p','comment-excerpt'),details=node('details','comment-context'),summary=node('summary','','原帖与讨论'),originalText=node('blockquote'),context=node('div','comment-replies'),reason=node('p','comment-reason');
    details.append(summary,originalText,context,reason);
    const editorWrap=node('div','comment-editor'),account=node('p','comment-account'),label=node('label','sr-only','评论草稿'),textarea=node('textarea','comment-input');
    textarea.rows=3;textarea.id='comment-draft-'+item.id;label.htmlFor=textarea.id;textarea.setAttribute('spellcheck','false');textarea.setAttribute('aria-describedby','comment-feedback-'+item.id);
    const count=node('span','comment-length'),feedback=node('p','comment-feedback');feedback.id='comment-feedback-'+item.id;feedback.setAttribute('role','status');feedback.setAttribute('aria-live','polite');
    const actions=node('div','comment-actions');
    const send=control('发布评论','primary',()=>actItem(item.platform==='xhs'?'enqueue_note':'enqueue',item));
    const begin=control('去发布','primary',()=>actItem('begin_note',item));
    const openNote=link('打开笔记 ↗',item.source_url,'xhs');openNote.className='primary';
    const unsure=control('结果待核对','secondary',()=>actItem('finish_note',item,'uncertain'));
    const failed=control('确认未发送','secondary',()=>{
      if(!window.confirm('请确认你已检查原笔记，且这条评论确实未发送。确定退回草稿？'))return;
      actItem('finish_note',item,'failed');
    });
    const copy=control('复制文案','primary',async()=>{
      const edit=currentEdit(item),value=item.job?.manual&&item.state!=='ready'&&item.state!=='failed'?item.job.text:edit.value;
      const problem=commentTextProblem(value,item.platform);
      if(problem){edit.error=problem;update(item);return}
      try{
        await navigator.clipboard.writeText(value.trim());inform('文案已复制。');
      }catch{edit.error='无法访问剪贴板，请选中文案手动复制。';update(item)}
    });
    const done=control('记录已评论','secondary',()=>{
      if(typeof window.confirm!=='function'||!window.confirm('确认你已在原笔记发布当前文案，并看到自己的评论？'))return;
      if(item.job?.manual&&['manual_review','manual_uncertain'].includes(item.state))actItem('finish_note',item,'sent');
      else actItem('mark_note_done',item);
    });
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
    actions.append(send,begin,openNote,copy,done,unsure,failed,save,skip,cancel,reconcile,adopt,restore,count);
    const sentCopy=node('blockquote','comment-sent-copy'),receipt=node('div','comment-receipt');
    editorWrap.append(account,label,textarea,sentCopy,actions,feedback,receipt);article.append(heading,excerpt,details,editorWrap);
    textarea.addEventListener('input',()=>{const edit=currentEdit(item);edit.value=textarea.value;edit.dirty=edit.value!==item.draft;edit.error='';update(item,{typing:true})});
    function update(next,{typing=false}={}){
      item=next;const edit=currentEdit(item),isPending=view==='pending'&&EDITABLE.has(item.state),inFlight=pending.has(item.id);
      article.dataset.state=item.state;article.setAttribute('aria-busy',String(inFlight||item.state==='sending'));
      platformNode.textContent=PLATFORMS[item.platform];platformNode.dataset.platform=item.platform;
      author.textContent=str(item.author)||str(item.author_handle)||'原帖作者';metric.textContent=metricText(item.metrics);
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
      const manual=item.platform==='xhs',manualJob=manual&&item.job?.manual===true,manualQueue=view==='queue'&&manualJob;
      const review=manualQueue&&['manual_review','manual_uncertain'].includes(item.state),canStart=manualQueue&&item.state==='queued'&&state?.manual_queue?.next_job_id===item.job.id;
      openNote.href=safeCommentSource(item.source_url,'xhs');
      account.textContent=manual&&(!item.job?.receipt||isPending)?(item.manual_reported_at?'手动记录 · 未自动核验':'手动评论'):(item.state==='sent'?'已用 ':'以 ')+accountLabel(item.job?.receipt?.account||item.job?.approval?.account||item.account)+' 评论';
      account.dataset.verified=sameCommentAccount(item.account,state?.accounts?.[item.platform])?'true':'false';
      label.hidden=!isPending;textarea.hidden=!isPending;textarea.disabled=inFlight;
      if(!typing&&textarea.value!==edit.value)textarea.value=edit.value;
      const approvalText=item.job?.receipt?.text||item.job?.approval?.text||item.job?.text;
      sentCopy.hidden=isPending;sentCopy.textContent=str(approvalText)||item.draft;
      const problem=manual?commentTextProblem(edit.value,item.platform):commentSendProblem(item,edit.value,state?.accounts),over=commentLength(edit.value,item.platform)>LIMITS[item.platform];
      count.textContent=isPending?commentLength(edit.value,item.platform)+' / '+LIMITS[item.platform]:LABELS[item.state]||'';
      count.dataset.over=String(over);
      send.hidden=!isPending||(manual&&!state?.manual_queue);send.disabled=inFlight||!connected||Boolean(problem)||edit.conflict;
      send.textContent=inFlight&&pending.has(item.id)?'正在处理…':manual?'加入队列':'发布评论';send.title=edit.conflict?'先处理已更新的草稿':problem;
      begin.hidden=!manualQueue||item.state!=='queued';begin.disabled=inFlight||!connected||!canStart;
      begin.title=canStart?'打开此条任务的人工发布步骤':'请先完成队首任务或继续队列';
      openNote.hidden=!review;
      copy.hidden=!manual||(!isPending&&!(review&&item.state==='manual_review'));
      copy.disabled=inFlight||Boolean(commentTextProblem(review?item.job.text:edit.value,item.platform));
      done.hidden=!manual||(!review&&!isPending);
      done.disabled=inFlight||!connected||Boolean(commentTextProblem(review?item.job.text:edit.value,item.platform))||(!review&&edit.conflict);
      done.textContent=review?'已发布':'记录已评论';
      unsure.hidden=!review||item.state!=='manual_review';unsure.disabled=inFlight||!connected;
      failed.hidden=!review;failed.disabled=inFlight||!connected;
      save.hidden=!isPending||!edit.dirty||edit.conflict;save.disabled=inFlight||!connected||Boolean(commentTextProblem(edit.value,item.platform));
      skip.hidden=!isPending;skip.disabled=inFlight||!connected;
      cancel.hidden=!(item.job?.can_cancel===true||(item.state==='queued'&&item.job?.can_cancel!==false))||!item.job?.id;cancel.disabled=inFlight||!connected;
      cancel.textContent=manualJob?'取消排队':'取消发送';
      reconcile.hidden=item.state!=='uncertain'||!item.job?.id;reconcile.disabled=inFlight||!connected;
      adopt.hidden=!edit.conflict||!isPending;adopt.disabled=inFlight;
      restore.hidden=edit.backup===null||!isPending;restore.disabled=inFlight;
      feedback.textContent=edit.error||(edit.conflict?'草稿已在另一处更新。当前修改已保留，请先载入新草稿。':
        review?(item.state==='manual_uncertain'?'请先核对原笔记是否已有自己的评论，不要重复发送。':'文案已锁定。打开原笔记核对后，复制文案并在平台手动发表，再确认结果。'):
        manualQueue&&item.state==='queued'&&!canStart?'等待队首任务完成或队列继续。':
        item.state==='uncertain'?str(item.job?.message)||'还未确认是否发出，先核实结果。':
        ['failed','blocked'].includes(item.state)?str(item.job?.message)||'本次未发出，可以修改后再发布。':
        item.state==='sending'?'正在核实发送结果…':
        isPending&&!manual&&!sameCommentAccount(item.account,state?.accounts?.[item.platform])?'账号尚未核实，请重新准备。':'');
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
    pageIndex=Math.min(pageIndex,pageCount()-1);
    const shown=view==='candidates'?items.slice(0,readingLimit(state?.settings)):currentItems();
    ui.pagination.hidden=platform!=='xhs'||items.length<=pageSize();
    ui.page.textContent=(pageIndex+1)+' / '+pageCount();
    ui.prev.disabled=pageIndex===0;ui.next.disabled=pageIndex+1>=pageCount();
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
  }
  function selectView(next,nextPlatform=platform){
    if(!VIEWS.includes(next)||!Object.hasOwn(PLATFORMS,nextPlatform)||(next==='candidates'&&nextPlatform!=='x'))return;
    if(next===view&&nextPlatform===platform)return;
    if(view==='candidates'||next==='candidates'){for(const card of cards.values())card.article.remove();cards.clear()}
    view=next;platform=nextPlatform;pageIndex=0;viewSerial++;items=cache.get(view+'|'+platform)||[];itemsError='';loading=true;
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
    const serial=++refreshSerial,selection=viewSerial,currentKey=view+'|'+platform;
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
          try{items=view==='candidates'?normalizeReadingCandidates(listResult.value):normalizeCommentItems(listResult.value);cache.set(currentKey,items);itemsError=''}catch(error){itemsError=error.message}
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
  async function actItem(action,item,outcome){
    if(destroyed||!connected||pending.has(item.id))return;
    const edit=currentEdit(item);
    if(['enqueue','enqueue_note','save','mark_note_done'].includes(action)){
      const problem=action==='enqueue'?commentSendProblem(item,edit.value,state?.accounts):commentTextProblem(edit.value,item.platform);
      if(problem||edit.conflict){edit.error=problem||'草稿已更新，请先载入新草稿。';cards.get(item.id)?.update(item);return}
    }
    const submittedText=edit.value.trim(),submittedRevision=edit.revision;
    const body=action==='cancel'||action==='reconcile'?{action,job_id:item.job?.id}:
      ['begin_note','finish_note'].includes(action)?{action,job_id:item.job?.id,revision:item.revision}:{action,id:item.id,revision:submittedRevision};
    if(action==='finish_note')body.outcome=outcome;
    if(['enqueue','enqueue_note','save','mark_note_done'].includes(action))body.draft=submittedText;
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
      }else if(action==='enqueue'||action==='enqueue_note'){
        edits.delete(item.id);items=items.filter(value=>value.id!==item.id);cache.delete('pending|'+item.platform);
        inform(action==='enqueue_note'?'已加入小红书队列。请在队列逐条处理。':'已加入队列。发送前可在“队列”里取消。');
      }else if(action==='begin_note'){
        inform('文案已锁定，请打开原笔记手动发布。');
      }else if(action==='finish_note'){
        edits.delete(item.id);
        if(outcome!=='uncertain')items=items.filter(value=>value.id!==item.id);
        inform(outcome==='sent'?'已记录为手动评论。':outcome==='failed'?'确认未发送，草稿已保留。':'结果待核对，队列已暂停。');
      }else if(action==='mark_note_done'){
        edits.delete(item.id);items=items.filter(value=>value.id!==item.id);cache.delete('pending|'+platform);
        inform('已记录为手动评论。');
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
      if(target==='xhs')pageIndex=0;
      inform('数量已保存。');
    }catch(error){actionError=error.message||'数量未保存。'}
    finally{limitPending=false;ui.limit.value=String(view==='candidates'?readingLimit(state?.settings):quantity(state?.settings,platform));drawStatus();drawList()}
    if(reading)await refresh();
  }
  async function addNote(event){
    event.preventDefault();
    if(platform!=='xhs'||!connected||actionPending||destroyed)return;
    const url=ui['note-url'].value.trim(),text=ui['note-text'].value.trim(),draft=ui['note-draft'].value.trim();
    if(!safeCommentSource(url,'xhs')||!text||text.length>4000){actionError='请填写有效笔记链接和笔记内容。';drawStatus();return}
    actionPending='add-note';actionError='';drawStatus();
    try{
      const result=await request('',{action:'add_note',url,text,draft});
      if(result.item){
        ui['note-url'].value='';ui['note-text'].value='';ui['note-draft'].value='';ui['note-form'].hidden=true;
        pageIndex=0;inform('笔记已添加。');
      }
    }catch(error){actionError=error.message||'笔记未添加。'}
    finally{actionPending='';drawStatus()}
    await refresh();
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
    ensurePanel();opened=value;if(!value)composing=false;panel.hidden=!value;button.setAttribute('aria-expanded',String(value));
    if(value){panel.focus({preventScroll:true});refresh()}else{if(restore)button.focus({preventScroll:true});schedule()}
  }
  const toggle=()=>setOpen(!opened,true);
  const outside=event=>{if(opened&&!panel.contains(event.target)&&!button.contains(event.target))setOpen(false)};
  const escape=event=>{
    if(!opened||event.key!=='Escape'||event.defaultPrevented||event.isComposing||composing||event.keyCode===229||document.fullscreenElement)return;
    const dialog=event.target?.closest?.('[role=dialog]');if(dialog&&dialog!==panel)return;
    event.preventDefault();setOpen(false,true);
  };
  const visibility=()=>{if(!document.hidden&&(opened||working()))refresh();else{clearTimeout(timer);clearInterval(ticker)}};
  const beforeUnload=event=>{if([...edits.values()].some(edit=>edit.dirty)){event.preventDefault();event.returnValue=''}};
  button.setAttribute('aria-controls','comments-panel');button.setAttribute('aria-expanded','false');button.classList.add('comments-open');
  button.addEventListener('click',toggle);document.addEventListener('pointerdown',outside);document.addEventListener('click',outside);document.addEventListener('keydown',escape);document.addEventListener('visibilitychange',visibility);
  window.addEventListener('beforeunload',beforeUnload);
  if(new URL(href()).hash==='#comments')setOpen(true);
  return {open:()=>setOpen(true),close:()=>setOpen(false,true),refresh,selectView,
    destroy(){destroyed=true;clearTimeout(timer);clearInterval(ticker);refreshSerial++;for(const controller of aborters)controller.abort();
      button.removeEventListener('click',toggle);document.removeEventListener('pointerdown',outside);document.removeEventListener('click',outside);document.removeEventListener('keydown',escape);document.removeEventListener('visibilitychange',visibility);window.removeEventListener('beforeunload',beforeUnload);
      panel?.remove();button.setAttribute('aria-expanded','false')}};
}
