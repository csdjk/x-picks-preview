const BUSY = new Set(['queued', 'running']);
const JOB_LABELS = {queued:'等待分析', running:'分析中', ready:'复盘完成', failed:'本次未完成', blocked:'需要处理'};
const REPORT_LABELS = {complete:'已分析', baseline:'建立基线', partial:'部分数据', blocked:'数据待补充', failed:'未完成'};
const PHASE_LABELS = {collect:'读取发布数据', analyze:'分析内容表现', report:'整理报告'};
const numeric = new Intl.NumberFormat('zh-CN', {maximumFractionDigits:2});
const timestamp = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23'});
const calendarDate = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit'});
const localHost = hostname => /^(127\.0\.0\.1|localhost|\[::1\])$/.test(hostname);
export const validReportId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
export function analyticsEndpoint(href, route='status', id='') {
  const page = new URL(href);
  if (!['status','reports','report',''].includes(route)) throw new Error('分析地址无效。');
  if (id && !validReportId(id)) throw new Error('报告编号无效。');
  const origin = localHost(page.hostname) && page.protocol === 'http:' ? page.origin : 'http://127.0.0.1:18741';
  const url = new URL('/api/analytics' + (route ? '/' + route : ''), origin);
  if (id) url.searchParams.set('id',id);
  return url;
}
export function safeAnalyticsSource(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    if (!['x.com','twitter.com','xiaohongshu.com','bilibili.com','douyin.com','kuaishou.com','channels.weixin.qq.com']
      .some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return '';
    return url.href;
  } catch { return ''; }
}
export function formatMetric(value, unit='', precision='exact') {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const prefix = ['rounded','approximate'].includes(precision) ? '≈ ' : '';
  return prefix + numeric.format(value) + (unit === 'percent' ? '%' : unit && !['count','posts','views','impressions','number'].includes(unit) ? ' ' + unit : '');
}
export function formatReportDate(value, precision='') {
  if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))return '时间未记录';
  if(/^\d{4}-\d{2}-\d{2}$/.test(value))return value.replaceAll('-','/');
  return (precision==='day'?calendarDate:timestamp).format(new Date(value));
}
const dateText=formatReportDate;
export function formatPostAge(post, original={}) {
  const precision=post.age_precision||post.published_precision||original.age_precision||original.published_precision||'unknown';
  const low=Number.isFinite(post.age_hours)?post.age_hours:original.age_hours;
  const high=Number.isFinite(post.age_hours_upper)?post.age_hours_upper:original.age_hours_upper;
  if(['second','minute'].includes(precision)&&Number.isFinite(low))return '发布 '+formatMetric(low)+' 小时';
  if(['day','date','range','bounded'].includes(precision)){
    if(Number.isFinite(low)&&Number.isFinite(high)&&high>low)
      return '发布约 '+Math.floor(Math.max(0,low))+'–'+Math.ceil(high)+' 小时（日期精度）';
    if(Number.isFinite(low)&&low>=1)return '发布至少 '+Math.floor(low)+' 小时（日期精度）';
  }
  const day=post.published_date||original.published_date;
  if(typeof day==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(day))return '发布于 '+formatReportDate(day)+'（仅日期）';
  return ['day','date','range','bounded'].includes(precision)?'仅记录发布日期':'发布时间未完整记录';
}
const array = value => Array.isArray(value) ? value : [];
const string = value => typeof value === 'string' ? value : '';
export function normalizeAnalyticsStatus(value) {
  if (value?.version !== 1 || typeof value.settings?.enabled !== 'boolean'
      || !Number.isInteger(value.settings.interval_days) || value.settings.interval_days < 1 || value.settings.interval_days > 30)
    throw new Error('本机分析服务的数据格式不匹配，请更新本机工作台。');
  if (value.job && (!validReportId(value.job.id) || !Object.hasOwn(JOB_LABELS,value.job.state)))
    throw new Error('分析任务状态无效。');
  return value;
}
export function normalizeReportList(value) {
  if (value?.version !== 1 || !Array.isArray(value.items)) throw new Error('报告列表暂时无法读取。');
  return value.items.filter(item => validReportId(item?.id) && Number.isFinite(Date.parse(item.created_at)))
    .sort((a,b) => Date.parse(b.created_at)-Date.parse(a.created_at));
}
export function normalizeAnalyticsReport(value, expectedId) {
  if (value?.version !== 1 || !validReportId(value.id) || value.id !== expectedId
      || !Number.isFinite(Date.parse(value.created_at)) || typeof value.summary !== 'string')
    throw new Error('报告内容与记录不一致。');
  return value;
}
function element(tag, className='', text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function sourceLinks(values) {
  const links = element('div','analytics-sources');
  [...new Set(array(values).map(item=>typeof item==='string'?item:item?.url))].forEach((value,index)=>{
    const href = safeAnalyticsSource(value);
    if (!href) return;
    const link=element('a','',index ? '依据 '+(index+1)+' ↗' : '查看依据 ↗');
    link.href=href;link.target='_blank';link.rel='noopener noreferrer';links.append(link);
  });
  return links;
}
function section(title) {
  const node = element('section','analytics-section');
  node.append(element('h3','',title));
  return node;
}
function metricCards(metrics) {
  const grid=element('div','analytics-metrics');
  for (const metric of array(metrics)) {
    if (!metric || !string(metric.label)) continue;
    const card=element('div','analytics-metric');
    const label=element('span','',metric.label);
    const value=element('strong','',formatMetric(metric.value,metric.unit,metric.precision));
    const note=element('small','',typeof metric.value!=='number' || !Number.isFinite(metric.value) ? '未读取' : Number.isInteger(metric.measured_posts) ? metric.measured_posts+' 条已测帖子' : '');
    if (metric.definition) card.title=metric.definition;
    card.append(label,value,note);grid.append(card);
  }
  return grid;
}
function coverageSection(coverage) {
  const value=coverage || {}, node=section('本次覆盖');
  const counts=element('div','analytics-coverage');
  for (const [key,label] of [['observed_posts','读取帖子'],['matched_tool_posts','工具已发'],['mature_posts','已满观察期'],['comparable_posts','可比较样本']]) {
    const row=element('p');row.append(element('strong','',formatMetric(value[key])),document.createTextNode(label));counts.append(row);
  }
  node.append(counts);
  const notes = [...array(value.notes)];
  if (Number.isInteger(value.requested_posts) && value.requested_posts > (value.observed_posts||0))
    notes.push('计划读取 '+value.requested_posts+' 条，实际读取 '+(value.observed_posts||0)+' 条。');
  if (notes.length) {
    const list=element('ul','analytics-notes');
    for(const text of notes)list.append(element('li','',string(text)));
    node.append(list);
  }
  if (array(value.unavailable).length) {
    const details=element('details','analytics-detail');
    details.append(element('summary','','未读取的数据'));
    const list=element('ul','analytics-notes');
    for(const item of value.unavailable)list.append(element('li','',typeof item==='string'?item:string(item?.label||item?.reason||item?.metric)));
    details.append(list);node.append(details);
  }
  return node;
}
function aiAnalysisSection(report) {
  const analysis=report.ai_analysis;
  if(!analysis||!['ready','unavailable','insufficient_data'].includes(analysis.status))return null;
  const block=section('AI 解读');block.classList.add('analytics-ai');
  if(analysis.status!=='ready'){
    block.append(element('p','analytics-definition',string(analysis.warning)||'AI 解读暂未完成，已保留数据报告。'));
    return block;
  }
  block.querySelector('h3').append(element('span','analytics-tag','待验证'));
  block.append(element('p','',string(analysis.summary)));
  if(string(analysis.warning))block.append(element('p','analytics-definition analytics-ai-warning',analysis.warning));
  const posts=new Map(array(report.posts).filter(post=>post&&typeof post.id==='string'&&post.topic_verified===true
    &&['post','quote'].includes(post.kind)&&!post.analysis_exclusion&&safeAnalyticsSource(post.url)).map(post=>[post.id,post]));
  const references=ids=>array(ids).length&&array(ids).every(id=>posts.has(id))?ids.map(id=>posts.get(id).url):[];
  const observations=array(analysis.observations).slice(0,5);
  if(observations.length){
    const group=element('div','analytics-ai-group');group.append(element('h4','','内容观察'));
    for(const item of observations){
      const urls=references(item?.post_ids);if(!urls.length)continue;
      const card=element('div','analytics-finding');card.append(element('p','',string(item.text)),sourceLinks(urls));group.append(card);
    }
    if(group.childElementCount>1)block.append(group);
  }
  const hypotheses=array(analysis.hypotheses).slice(0,4);
  if(hypotheses.length){
    const group=element('div','analytics-ai-group');group.append(element('h4','','可以验证的方向'));
    for(const item of hypotheses){
      const urls=references(item?.post_ids);if(!urls.length)continue;
      const card=element('div','analytics-finding');card.append(element('p','',string(item.text)));
      if(item.next_step)card.append(element('p','analytics-next-step',string(item.next_step)));
      card.append(sourceLinks(urls));group.append(card);
    }
    if(group.childElementCount>1)block.append(group);
  }
  const copies=array(analysis.copy_suggestions).slice(0,3);
  if(copies.length){
    const group=element('details','analytics-detail analytics-ai-copies');group.append(element('summary','','文案对照建议'));
    for(const item of copies){
      const urls=references([item?.post_id]);if(!urls.length)continue;
      const card=element('div','analytics-finding');
      card.append(element('blockquote','analytics-copy',string(item.copy)),element('p','analytics-definition',string(item.rationale)),sourceLinks(urls));group.append(card);
    }
    if(group.childElementCount>1)block.append(group);
  }
  return block;
}
export function renderAnalyticsReport(report,{activeStrategy=null,onRollback,downloadURL}={}) {
  const article=element('article','analytics-report');
  article.dataset.reportId=report.id;
  const heading=element('header','analytics-report-heading');
  const badge=element('span','analytics-badge',REPORT_LABELS[report.status]||'分析报告');
  const meta=element('p','analytics-report-meta',dateText(report.created_at)+' · 北京时间'+(report.account?.handle?' · @'+report.account.handle:''));
  heading.append(badge,element('h2','',report.title||'发布效果复盘'),meta);
  if(report.period?.start&&report.period?.end)heading.append(element('p','analytics-report-meta',dateText(report.period.start,report.period.precision)+' — '+dateText(report.period.end,report.period.precision)));
  if(downloadURL) {
    const link=element('a','secondary analytics-download','下载报告 ↓');link.href=downloadURL;link.setAttribute('download','');heading.append(link);
  }
  article.append(heading,element('p','analytics-summary',report.summary),metricCards(report.metrics),coverageSection(report.coverage));
  if(array(report.highlights).length){
    const block=section('表现与发现');
    for(const item of report.highlights){
      const card=element('div','analytics-finding');
      const title=element('h4','',string(item.title));
      const confidence={observed:'数据事实',limited:'待验证',consistent:'稳定信号'}[item.confidence];
      if(confidence)title.append(element('span','analytics-tag',confidence));
      card.append(title,element('p','',string(item.detail)),sourceLinks(item.evidence));block.append(card);
    }
    article.append(block);
  }
  const originalPosts=new Map(array(report.posts).filter(post=>post?.id).map(post=>[post.id,post]));
  for(const ranking of array(report.rankings)) {
    if(!array(ranking.posts).length)continue;
    const block=section(ranking.label||'帖子表现');
    if(ranking.definition)block.append(element('p','analytics-definition',ranking.definition));
    const list=element('ol','analytics-ranking');
    for(const [index,post] of ranking.posts.entries()){
      const row=element('li'),number=element('span','analytics-rank-number',String(index+1));
      const body=element('div','analytics-rank-content'),href=safeAnalyticsSource(post.url);
      const title=element(href?'a':'span','analytics-post-title',post.title||'帖子 '+post.id);
      if(href){title.href=href;title.target='_blank';title.rel='noopener noreferrer'}
      const meta=[];
      meta.push(formatPostAge(post,originalPosts.get(post.id)||{}));
      if(post.observed_at)meta.push(dateText(post.observed_at)+' 读取');
      body.append(title,element('small','',meta.join(' · ')));
      row.append(number,body,element('strong','analytics-rank-value',formatMetric(post.value,ranking.unit,post.precision)));list.append(row);
    }
    block.append(list);article.append(block);
  }
  if(array(report.hypotheses).length){
    const block=section('下一轮验证');
    for(const item of report.hypotheses){
      const card=element('div','analytics-finding');
      card.append(element('h4','',string(item.title)),element('p','',string(item.detail)));
      if(item.next_step)card.append(element('p','analytics-next-step',item.next_step));
      if(Number.isInteger(item.sample_size))card.append(element('small','analytics-definition','依据 '+item.sample_size+' 条样本'));
      card.append(sourceLinks(item.evidence));block.append(card);
    }
    article.append(block);
  }
  const ai=aiAnalysisSection(report);if(ai)article.append(ai);
  const strategy=section('选题策略');
  if(!array(report.strategy_changes).length)strategy.append(element('p','analytics-definition','本轮保留当前策略，继续积累可比较样本。'));
  else {
    for(const change of report.strategy_changes){
      const card=element('div','analytics-finding');
      const title=element('h4','',change.label||[change.dimension,change.value].filter(Boolean).join(' · '));
      const stateLabel=change.applied===false?'未应用':change.active===true?'当前生效':change.applied===true&&change.active===false?'当前未生效':'';
      if(stateLabel)title.append(element('span','analytics-tag',stateLabel));
      card.append(title,element('p','',string(change.reason)));
      if(Number.isFinite(change.previous_weight)&&Number.isFinite(change.new_weight))
        card.append(element('small','analytics-definition','优先级 '+numeric.format(change.previous_weight)+' → '+numeric.format(change.new_weight)));
      card.append(sourceLinks(change.evidence));strategy.append(card);
    }
    const revision=activeStrategy?.revision;
    const ownsRevision=activeStrategy?.report_id===report.id || Boolean(report.strategy_revision&&report.strategy_revision===revision);
    if(typeof revision==='string'&&revision&&ownsRevision&&onRollback){
      const button=element('button','secondary analytics-rollback','撤回这次调整');button.type='button';
      button.addEventListener('click',()=>onRollback(revision,button));strategy.append(button);
    }
  }
  article.append(strategy);
  const validation=array(report.validation);
  if(validation.length){
    const block=section('后续效果核验'),list=element('ul','analytics-notes');
    for(const item of validation)list.append(element('li','',typeof item==='string'?item:string(item?.detail)));
    block.append(list);article.append(block);
  }
  const limitations=array(report.limitations);
  if(limitations.length){
    const block=section('分析边界'),list=element('ul','analytics-notes');
    for(const item of limitations)list.append(element('li','',string(item)));
    block.append(list);article.append(block);
  }
  if(array(report.sources).length){
    const details=element('details','analytics-detail analytics-evidence');details.append(element('summary','','数据来源与读取时间'));
    const list=element('ul','analytics-notes');
    for(const source of report.sources){
      const href=safeAnalyticsSource(source.url);if(!href)continue;
      const row=element('li'),link=element('a','',source.label||new URL(href).hostname);
      link.href=href;link.target='_blank';link.rel='noopener noreferrer';row.append(link,document.createTextNode(' · '+dateText(source.observed_at)));list.append(row);
    }
    details.append(list);article.append(details);
  }
  return article;
}
export function mountAnalytics({button,inform=()=>{},href=()=>location.href,fetcher=(...args)=>fetch(...args),pollMs=4000}={}) {
  if(!button)return {open:()=>{},refresh:async()=>{},destroy:()=>{}};
  let panel,ui={},state,items=[],report,connected=false,connecting=false,open=false,destroyed=false,pending=false,settingsDirty=false,settingsPending=false;
  let actionError='',connectionError='',renderedSignature='';
  let timer,refreshTask,requestRevision=0,reportAbort,selectedId='',followRun='',lastBusyJob='',lastAnnounced='';
  const endpoint=(route='',id='')=>analyticsEndpoint(href(),route,id);
  const aborters=new Set();
  const busy=()=>pending||BUSY.has(state?.job?.state);
  async function request(route,{id='',body}={}) {
    const controller=new AbortController();aborters.add(controller);
    try{
      const response=await fetcher(endpoint(route,id),{
        method:body?'POST':'GET',cache:'no-store',credentials:'omit',redirect:'error',
        headers:body?{'Content-Type':'application/json','X-X-Picks-Action':'analytics'}:undefined,
        body:body?JSON.stringify(body):undefined,
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(25000)]),
      });
      let value;try{value=await response.json()}catch{throw new Error(response.status===404?'本机工作台需要更新后才能使用复盘。':'本机分析服务暂时不可用。')}
      if(!response.ok)throw new Error(value.message||'本次操作未完成，请重试。');
      return value;
    } finally {aborters.delete(controller)}
  }
  function ensurePanel(){
    if(panel)return;
    panel=element('section','analytics-panel');panel.id='analytics-panel';panel.hidden=true;panel.tabIndex=-1;
    panel.setAttribute('role','dialog');panel.setAttribute('aria-label','发布效果复盘');
    panel.innerHTML='<header class="analytics-heading"><div><h2>发布效果复盘</h2><p data-analytics-schedule></p></div><div class="analytics-heading-actions"><button type="button" class="primary" data-analytics-run>立即分析</button><button type="button" class="secondary analytics-close" data-analytics-close aria-label="关闭发布效果复盘">×</button></div></header><div class="analytics-state-row"><p data-analytics-state role="status" aria-live="polite"></p><button type="button" class="secondary" data-analytics-reconnect hidden>重新连接</button></div><details class="analytics-settings"><summary>自动复盘设置</summary><form><label class="analytics-toggle"><input type="checkbox" name="enabled">自动复盘</label><label class="analytics-interval">每 <input type="number" name="interval_days" min="1" max="30" step="1" inputmode="numeric" required> 天</label><button type="submit" class="secondary">保存</button><p data-analytics-settings-state role="status"></p></form></details><div class="analytics-main"><aside class="analytics-report-nav"><h3>分析报告 <span data-analytics-count></span></h3><div class="analytics-report-list" role="group" aria-label="历次分析报告"></div></aside><div class="analytics-reading"><p data-analytics-report-state role="status" aria-live="polite"></p><div class="analytics-report-content"></div></div></div>';
    document.body.append(panel);
    for(const name of ['schedule','run','close','state','reconnect','settings-state','count','report-state'])
      ui[name]=panel.querySelector('[data-analytics-'+name+']');
    ui.list=panel.querySelector('.analytics-report-list');ui.content=panel.querySelector('.analytics-report-content');ui.reading=panel.querySelector('.analytics-reading');ui.form=panel.querySelector('form');
    ui.enabled=ui.form.querySelector('[name=enabled]');ui.interval=ui.form.querySelector('[name=interval_days]');ui.save=ui.form.querySelector('button');
    ui.close.addEventListener('click',()=>setOpen(false,true));ui.run.addEventListener('click',analyze);
    ui.reconnect.addEventListener('click',()=>refresh());ui.form.addEventListener('submit',saveSettings);
    ui.form.addEventListener('input',()=>{settingsDirty=true;ui['settings-state'].textContent=''});
    drawStatus();drawList();showEmpty();
  }
  function showEmpty(){
    if(report||!ui.content)return;
    const blank=element('div','analytics-empty');
    const loading=(!connected&&(connecting||!connectionError))||ui.content.getAttribute('aria-busy')==='true';
    if(loading)blank.append(element('h3','','正在读取复盘…'));
    else if(items.length)blank.append(element('h3','','选择一份报告'));
    else {
      blank.append(element('h3','',connected?'第一份复盘，从已发帖子开始':'连接本机工作台'),
        element('p','',connected?'点击“立即分析”，读取数据并生成报告。':'分析数据与报告保存在本机。'));
      if(!connected){
        const local=element('a','secondary','打开本机工作台 ↗');local.href=new URL('/#analytics',endpoint()).href;local.target='_blank';local.rel='noopener noreferrer';blank.append(local);
      }
    }
    ui.content.replaceChildren(blank);
  }
  function drawStatus(){
    if(!panel)return;
    const job=state?.job;
    ui.run.disabled=!connected||busy();ui.run.textContent=pending?'正在启动…':BUSY.has(job?.state)?'分析中…':['failed','blocked'].includes(job?.state)?'重新分析':'立即分析';
    button.dataset.state=busy()?'running':job?.state==='ready'?'ready':'';
    ui.state.dataset.state=pending?'running':job?.state||'idle';
    ui.state.textContent=actionError||(!connected?((connecting||!connectionError)?'正在连接本机分析服务…':connectionError||'暂时无法连接本机分析服务。'):pending?'正在创建复盘任务…':job?.message || (BUSY.has(job?.state)?PHASE_LABELS[job.phase]||JOB_LABELS[job.state]:['failed','blocked'].includes(job?.state)?JOB_LABELS[job.state]:''));
    const progress=job?.progress;
    if(!actionError&&connected&&BUSY.has(job?.state)&&progress&&Number.isInteger(progress.completed)&&Number.isInteger(progress.total)&&progress.total>0)
      ui.state.textContent+=' · '+Math.min(progress.completed,progress.total)+' / '+progress.total;
    ui.state.hidden=!ui.state.textContent;ui.reconnect.hidden=connected||connecting||!connectionError;
    if(connected){
      ui.schedule.textContent=state.settings.enabled&&job?.state==='blocked'?'自动复盘等待处理，完成后点击“重新分析”':state.settings.enabled?'每 '+state.settings.interval_days+' 天自动复盘'+(state.settings.next_run_at?' · 下次 '+dateText(state.settings.next_run_at):''):'自动复盘已暂停';
      if(!settingsDirty){ui.enabled.checked=state.settings.enabled;ui.interval.value=String(state.settings.interval_days)}
    }else ui.schedule.textContent='报告保存在本机';
    ui.save.disabled=!connected||settingsPending;ui.enabled.disabled=!connected||settingsPending;ui.interval.disabled=!connected||settingsPending;
  }
  function drawList(){
    if(!panel)return;
    const focused=ui.list.contains(document.activeElement)?document.activeElement?.dataset.reportId:'';
    const scroll=ui.list.scrollTop,left=ui.list.scrollLeft,fragment=document.createDocumentFragment();
    ui.count.textContent=items.length?String(items.length):'';
    for(const item of items){
      const row=element('button','analytics-report-item');row.type='button';row.dataset.reportId=item.id;
      row.setAttribute('aria-current',String(item.id===selectedId));
      row.append(element('strong','',dateText(item.created_at)),element('span','',REPORT_LABELS[item.status]||'分析报告'));
      const count=Number.isInteger(item.post_count)?item.post_count:item.coverage?.observed_posts;
      if(Number.isInteger(count))row.append(element('small','',count+' 条帖子'));
      row.title=item.title||'发布效果复盘';
      row.addEventListener('click',()=>{followRun='';selectReport(item.id)});fragment.append(row);
    }
    if(!items.length)fragment.append(element('p','analytics-no-reports',!connected&&(connecting||!connectionError)?'正在读取…':'暂无报告'));
    ui.list.replaceChildren(fragment);ui.list.scrollTop=scroll;ui.list.scrollLeft=left;
    if(focused)ui.list.querySelector('[data-report-id="'+focused+'"]')?.focus({preventScroll:true});
  }
  function drawReport(){
    if(!report)return showEmpty();
    const signature=report.id+'|'+(state?.active_strategy?.revision||'');
    if(renderedSignature===signature)return;
    renderedSignature=signature;
    const url=endpoint('report',report.id);url.searchParams.set('format','md');
    ui.content.replaceChildren(renderAnalyticsReport(report,{downloadURL:url.href,activeStrategy:state?.active_strategy,onRollback:rollback}));
  }
  async function selectReport(id,{quiet=false,force=false}={}){
    if(!validReportId(id)||destroyed)return false;
    if(report?.id===id&&!force){selectedId=id;drawList();return true}
    const revision=++requestRevision;reportAbort?.abort();reportAbort=new AbortController();
    ui['report-state'].textContent='正在读取报告…';ui.content.setAttribute('aria-busy','true');if(!report)showEmpty();
    try{
      const response=await fetcher(endpoint('report',id),{cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.any([reportAbort.signal,AbortSignal.timeout(25000)])});
      const value=await response.json();if(!response.ok)throw new Error(value.message||'暂时无法读取报告。');
      const next=normalizeAnalyticsReport(value,id);
      if(destroyed||revision!==requestRevision)return false;
      report=next;selectedId=id;ui['report-state'].textContent='';drawList();drawReport();if(!quiet)ui.reading.scrollTop=0;return true;
    }catch(error){
      if(!destroyed&&revision===requestRevision){ui['report-state'].textContent=error.message||'暂时无法读取报告。';if(!report)showEmpty()}
      return false;
    }finally{if(revision===requestRevision){ui.content.removeAttribute('aria-busy');if(!report)showEmpty()}}
  }
  function schedule(){
    clearTimeout(timer);timer=undefined;
    if(destroyed||document.hidden||(!open&&!busy()))return;
    timer=setTimeout(()=>refresh(),busy()?pollMs:Math.max(pollMs,30000));
  }
  async function refresh(){
    ensurePanel();if(destroyed)return;if(refreshTask)return refreshTask;
    connecting=true;drawStatus();if(!report)showEmpty();
    refreshTask=(async()=>{
      const [current,reports]=await Promise.allSettled([request('status'),request('reports')]);
      if(destroyed)return;
      const wasBusy=lastBusyJob;
      if(current.status==='fulfilled'){
        try{state=normalizeAnalyticsStatus(current.value);connected=true;connectionError=''}catch(error){connected=false;connectionError=error.message}
      }else {connected=false;connectionError='暂时无法连接本机分析服务。'}
      connecting=false;
      if(reports.status==='fulfilled'){
        try{items=normalizeReportList(reports.value)}catch{}
      }
      const job=state?.job;
      if(BUSY.has(job?.state))lastBusyJob=job.id;
      drawStatus();drawList();
      if(!report)showEmpty();
      if(connected&&job?.state==='ready'&&job.id!==lastAnnounced&&wasBusy===job.id){
        lastAnnounced=job.id;lastBusyJob='';inform('复盘完成，报告已保存。');
      }
      const latest=job?.state==='ready'&&validReportId(job.report_id)?job.report_id:state?.latest_report_id||items[0]?.id;
      if(connected&&validReportId(latest)&&(!report||(followRun&&followRun===job?.id&&job?.state==='ready')))
        await selectReport(latest,{quiet:!open});
      else if(report)drawReport();
    })().finally(()=>{refreshTask=null;connecting=false;drawStatus();schedule()});
    return refreshTask;
  }
  async function analyze(){
    if(!connected||busy()||destroyed)return;
    pending=true;actionError='';drawStatus();
    try{
      state=normalizeAnalyticsStatus(await request('',{body:{action:'analyze'}}));connected=true;
      followRun=state.job?.id||'';if(BUSY.has(state.job?.state))lastBusyJob=state.job.id;
      inform(BUSY.has(state.job?.state)?'已开始分析，完成后会保存报告。':state.job?.message||'本次未能开始分析，请重试。');
    }catch(error){actionError=error.message||'暂时无法开始分析。';return}
    finally{pending=false;drawStatus();schedule()}
    await refresh();
  }
  async function saveSettings(event){
    event.preventDefault();if(!connected||settingsPending||destroyed)return;
    const interval=Number(ui.interval.value),enabled=ui.enabled.checked;
    if(!Number.isInteger(interval)||interval<1||interval>30){ui['settings-state'].textContent='请输入 1 至 30 天。';return}
    settingsPending=true;drawStatus();ui['settings-state'].textContent='正在保存…';
    try{
      state=normalizeAnalyticsStatus(await request('',{body:{action:'settings',enabled,interval_days:interval}}));settingsDirty=false;
      ui['settings-state'].textContent='已保存';inform('自动复盘设置已保存。');
    }catch(error){ui['settings-state'].textContent=error.message||'设置未保存，请重试。'}
    finally{settingsPending=false;drawStatus();schedule()}
  }
  async function rollback(revision,control){
    if(control.disabled||destroyed)return;control.disabled=true;control.textContent='正在撤回…';ui['report-state'].textContent='';
    try{
      state=normalizeAnalyticsStatus(await request('',{body:{action:'rollback',revision}}));
      if(report)report={...report,strategy_changes:array(report.strategy_changes).map(change=>change.revision===revision?{...change,active:false}:change)};
      drawStatus();drawReport();
      if(report)await selectReport(report.id,{quiet:true,force:true});
      inform('已撤回这次策略调整。');
    }catch(error){control.disabled=false;control.textContent='重试撤回';ui['report-state'].textContent=error.message||'未能撤回，请重试。'}
  }
  function setOpen(value,restore=false){
    ensurePanel();open=value;panel.hidden=!open;button.setAttribute('aria-expanded',String(open));
    if(open){panel.focus({preventScroll:true});refresh()}
    else {if(restore)button.focus({preventScroll:true});schedule()}
  }
  const toggle=()=>setOpen(!open,true);
  const outside=event=>{if(open&&!panel.contains(event.target)&&!button.contains(event.target))setOpen(false)};
  const escape=event=>{if(event.defaultPrevented||event.isComposing||event.keyCode===229||document.fullscreenElement)return;const dialog=event.target?.closest?.('[role="dialog"]');if(dialog&&dialog!==panel)return;if(open&&event.key==='Escape'){event.preventDefault();setOpen(false,true)}};
  const visibility=()=>{if(!document.hidden&&(open||busy()))refresh();else clearTimeout(timer)};
  button.setAttribute('aria-controls','analytics-panel');button.setAttribute('aria-expanded','false');button.classList.add('analytics-open');
  button.addEventListener('click',toggle);document.addEventListener('pointerdown',outside);document.addEventListener('click',outside);document.addEventListener('keydown',escape);document.addEventListener('visibilitychange',visibility);
  if(new URL(href()).hash==='#analytics')setOpen(true);
  return {open:()=>setOpen(true),close:()=>setOpen(false,true),refresh,selectReport,
    destroy(){destroyed=true;clearTimeout(timer);requestRevision++;reportAbort?.abort();for(const controller of aborters)controller.abort();button.removeEventListener('click',toggle);document.removeEventListener('pointerdown',outside);document.removeEventListener('click',outside);document.removeEventListener('keydown',escape);document.removeEventListener('visibilitychange',visibility);panel?.remove();button.setAttribute('aria-expanded','false')}};
}
