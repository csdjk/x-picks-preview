import {motionEnter,syncTabMotion} from './floating-window.js?v=2';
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

// Account interval metrics and cumulative post observations must not be added
// together. All display windows use the selected report's recorded end date.
const DASH_METRICS = [
 ['impressions','曝光量'],['engagements','互动次数'],['engagement_rate','互动率'],['profile_visits','主页访问'],
 ['net_follows','净增关注'],['follows','新增关注'],['unfollows','取消关注'],['bookmarks','收藏'],
 ['likes','点赞'],['replies','回复'],['reposts','转帖'],['video_views','视频播放'],['media_views','媒体浏览'],['link_clicks','链接点击'],['views','公开浏览'],
];
const DASH_LABEL = Object.fromEntries(DASH_METRICS);
const DASH_DIMENSIONS = {
 scope:{game:'游戏开发',ai:'AI',github:'GitHub',art:'艺术',other:'其他',unknown:'未核实'},
 media_type:{video:'视频',image:'图片',text:'纯文字',mixed:'混合素材',unknown:'未知'},
 copy_length:{short:'短文案 ≤60 字',medium:'中等 61–140 字',long:'长文案 >140 字',unknown:'未知'},
 hook_style:{exclamation:'首句感叹',question:'首句提问',plain:'首句陈述',unknown:'未知'},
 time_window:{morning:'06–12 时',afternoon:'12–18 时',evening:'18–24 时',overnight:'00–06 时',unknown:'未记录时间'},
};
const DIMENSION_LABELS={scope:'内容题材',media_type:'素材类型',copy_length:'文案长度',hook_style:'首句表达',time_window:'发布时间'};
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const validDay=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const dayOf=value=>validDay(value)?value:typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(Date.parse(value)+8*3600000).toISOString().slice(0,10):'';
const shiftDay=(day,n)=>new Date(Date.parse(day+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const dayDistance=(a,b)=>Math.round((Date.parse(b+'T00:00:00Z')-Date.parse(a+'T00:00:00Z'))/86400000);
const asCount=value=>finite(value)&&value>=0?value:null;
const precisionOf=values=>values.some(x=>!['exact','rounded','approximate'].includes(x))?'unknown':values.some(x=>x!=='exact')?'rounded':'exact';
function accountDays(report) {
 const rows=new Map();
 for(const row of array(report.account_series))if(validDay(row?.date)&&row.metrics&&typeof row.metrics==='object'&&!rows.has(row.date))rows.set(row.date,row);
 return rows;
}
export function analyticsWindow(report,range='all') {
 const series=accountDays(report),dates=[...series.keys()].sort();
 const end=dayOf(report.period?.end)||dates.at(-1)||dayOf(report.collection_at)||dayOf(report.created_at);
 const availableStart=dayOf(report.period?.start)||dates[0]||end;
 const span=end&&availableStart?dayDistance(availableStart,end)+1:0;
 const requested=['7','14','30'].includes(String(range))?Number(range):Math.min(366,Math.max(1,span));
 const start=end?shiftDay(end,1-requested):'';
 const rows=end?Array.from({length:requested},(_,i)=>{
  const date=shiftDay(start,i),item=series.get(date),inside=(!availableStart||date>=availableStart)&&date<=end;
  return {date,metrics:inside&&item?item.metrics:{},metric_precision:inside&&item?item.metric_precision||{}:{},observed:!!item&&inside,partial:date===end&&report.period?.includes_partial_day===true};
 }):[];
 return {start,end,requested,rows,observed:rows.filter(r=>r.observed).length,partial:rows.some(r=>r.partial),hasSeries:series.size>0,range:String(range),dateBasis:report.period?.date_basis||''};
}
function metricPoint(row,key) {
 const values=row.metrics||{},precision=row.metric_precision||{},get=k=>asCount(values[k]);
 if(key==='engagement_rate'||key==='net_follows'){
  const keys=key==='engagement_rate'?['engagements','impressions']:['follows','unfollows'],[a,b]=keys.map(get);
  if(a===null||b===null||key==='engagement_rate'&&b===0)return {value:null,precision:'unknown'};
  return {value:key==='engagement_rate'?100*a/b:a-b,precision:precisionOf(keys.map(k=>precision[k]||'unknown'))};
 }
 return {value:get(key),precision:precision[key]||'unknown'};
}
export function aggregateAnalyticsMetric(rows,key) {
 const known=rows.map(row=>({p:metricPoint(row,key),row})).filter(({p})=>p.value!==null);
 let value=known.length?known.reduce((n,{p})=>n+p.value,0):null;
 if(key==='engagement_rate'&&known.length)value=100*known.reduce((n,{row})=>n+row.metrics.engagements,0)/known.reduce((n,{row})=>n+row.metrics.impressions,0);
 return {value,measured:known.length,total:rows.length,precision:known.length?precisionOf(known.map(({p})=>p.precision)):'unknown',complete:known.length>0&&known.length===rows.length};
}
export function previousAnalyticsInterval(report,window,key) {
 // Compare only consecutive complete calendar days within this same export.
 // Exclude the report's incomplete final day from the comparison.
 if(!window.hasSeries||!window.rows.length||window.range==='all')return null;
 const current=window.rows.filter(row=>!row.partial),n=current.length;
 if(!n)return null;
 const series=accountDays(report),previous=Array.from({length:n},(_,i)=>{
  const date=shiftDay(window.start,i-n),row=date>=(dayOf(report.period?.start)||date)?series.get(date):null;
  return {date,metrics:row?.metrics||{},metric_precision:row?.metric_precision||{}};
 });
 const a=aggregateAnalyticsMetric(current,key),b=aggregateAnalyticsMetric(previous,key);
 if(!a.complete||!b.complete||a.precision!=='exact'||b.precision!=='exact')return null;
 const delta=a.value-b.value;
 return {days:n,delta,percent:key!=='engagement_rate'&&b.value>0?100*delta/b.value:null};
}
function reportMetric(report,window,key) {
 if(window.hasSeries)return aggregateAnalyticsMetric(window.rows,key);
 if(window.range!=='all')return {value:null,precision:'unknown',measured:0,total:window.rows.length,complete:false};
 const values=report.account_metrics?.metrics||Object.fromEntries(array(report.metrics).filter(m=>m?.key?.startsWith('account_')).map(m=>[m.key.slice(8),m.value]));
 const precisions=report.account_metrics?.metric_precision||Object.fromEntries(array(report.metrics).filter(m=>m?.key?.startsWith('account_')).map(m=>[m.key.slice(8),m.precision]));
 return {...metricPoint({metrics:values,metric_precision:precisions},key),measured:null,total:null,complete:false,intervalOnly:true};
}
function formattedDash(value,key,precision='exact'){return formatMetric(value,key==='engagement_rate'?'percent':'count',precision)}
function postDay(post){return validDay(post.published_date)?post.published_date:dayOf(post.published_at)}
export function dashboardPosts(report,window){
 const seen=new Set();
 return array(report.posts).filter(post=>{
  if(!post?.id||seen.has(post.id)||!['post','quote'].includes(post.kind)||post.in_window===false)return false;
  seen.add(post.id);const date=postDay(post);
  return window.range==='all'?true:!!date&&date>=window.start&&date<=window.end;
 });
}
function featureValue(post,dimension){
 const raw=dimension==='scope'?(post.topic_verified===true?post.scope:'unknown'):dimension==='media_type'?post.media_type:
  dimension==='time_window'?(['second','minute'].includes(post.published_precision)&&post.published_at?post.features?.time_window:null):post.features?.[dimension];
 return Object.hasOwn(DASH_DIMENSIONS[dimension],raw)?raw:'unknown';
}
function medianValue(values){
 if(!values.length)return null;values=[...values].sort((a,b)=>a-b);const middle=Math.floor(values.length/2);
 return values.length%2?values[middle]:(values[middle-1]+values[middle])/2;
}
export function dashboardGroups(posts,dimension,metric='impressions'){
 return Object.entries(DASH_DIMENSIONS[dimension]||{}).map(([value,label])=>{
  const selected=posts.filter(post=>featureValue(post,dimension)===value),measured=selected.filter(post=>asCount(post.metrics?.[metric])!==null);
  return {value,label,n:selected.length,measured:measured.length,median:medianValue(measured.map(post=>post.metrics[metric])),precision:measured.length?precisionOf(measured.map(post=>post.metric_precision?.[metric]||'unknown')):'unknown'};
 }).filter(group=>group.n);
}
export function compareAnalyticsReports(current,previous,range='all'){
 const a=analyticsWindow(current,range),b=analyticsWindow(previous,range);
 const same=!!current.account?.handle&&current.account.handle.toLowerCase()===previous.account?.handle?.toLowerCase()&&(current.account.platform||'x')===(previous.account.platform||'x');
 const sameBasis=!!a.dateBasis&&a.dateBasis===b.dateBasis;
 const left=a.rows.filter(r=>!r.partial),right=b.rows.filter(r=>!r.partial),map=new Map(right.map(r=>[r.date,r])),overlap=left.filter(r=>map.has(r.date));
 let pairs=null,mode='unavailable';
 if(same&&sameBasis&&a.hasSeries&&b.hasSeries&&overlap.length){pairs=[overlap,overlap.map(r=>map.get(r.date))];mode='overlap'}
 else if(same&&sameBasis&&a.hasSeries&&b.hasSeries&&left.length&&left.length===right.length){pairs=[left,right];mode='disjoint'}
 const metrics=DASH_METRICS.filter(([key])=>key!=='views').map(([key,label])=>{
  const cur=reportMetric(current,a,key),prev=reportMetric(previous,b,key),x=pairs&&aggregateAnalyticsMetric(pairs[0],key),y=pairs&&aggregateAnalyticsMetric(pairs[1],key);
  const delta=x?.complete&&y?.complete&&x.precision==='exact'&&y.precision==='exact'?x.value-y.value:null;
  return {key,label,current:cur,previous:prev,delta,percent:delta!==null&&y.value>0&&key!=='engagement_rate'?100*delta/y.value:null,days:pairs?.[0].length||0};
 });
 return {same,sameBasis,mode,current:a,previous:b,days:pairs?.[0].length||0,metrics};
}
function dashboardSelect(label,items,initial,change){
 const wrap=element('label','dash-select'),caption=element('span','',label),select=element('select');select.setAttribute('aria-label',label);
 for(const [value,name] of items){const option=element('option','',name);option.value=value;select.append(option);if(value===initial)option.selected=true}
 select.addEventListener('change',()=>change(select.value));wrap.append(caption,select);return wrap;
}
function dashBox(title,subtitle=''){
 const box=element('section','dash-card'),head=element('header','dash-card-head');head.append(element('h3','',title));if(subtitle)head.append(element('small','',subtitle));box.append(head);return box;
}
function dashTable(headers){
 const wrap=element('div','dash-table-scroll'),table=element('table','dash-table'),head=element('thead'),tr=element('tr'),body=element('tbody');
 for(const label of headers){const th=element('th','',label);th.scope='col';tr.append(th)}
 head.append(tr);table.append(head,body);wrap.append(table);return {wrap,body};
}
function svgNode(tag,attrs={},text){
 const e=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [key,value] of Object.entries(attrs))e.setAttribute(key,String(value));if(text!==undefined)e.textContent=text;return e;
}
function trendChart(rows,key){
 const host=element('div','dash-chart'),points=rows.map(row=>metricPoint(row,key)),present=points.filter(p=>p.value!==null);
 if(!present.length){host.append(element('p','dash-empty','该区间没有逐日'+DASH_LABEL[key]+'数据。'));return host}
 const W=720,H=224,L=62,R=18,T=17,B=34,dx=(W-L-R)/Math.max(1,rows.length-1),min=Math.min(0,...present.map(p=>p.value)),max=Math.max(0,...present.map(p=>p.value)),span=max-min||1;
 const scale=v=>T+(H-T-B)*(max===min?1:(max-v)/span),x=i=>L+dx*i,svg=svgNode('svg',{viewBox:'0 0 '+W+' '+H,role:'img','aria-label':DASH_LABEL[key]+'逐日趋势'});
 for(let j=0;j<=4;j++){const v=min+(max-min)*j/4,y=T+(H-T-B)*(1-j/4);svg.append(svgNode('line',{x1:L,y1:y,x2:W-R,y2:y,class:'dash-gridline'}),svgNode('text',{x:L-9,y:y+4,'text-anchor':'end',class:'dash-axis'},formattedDash(v,key)))}
 for(let i=0;i<rows.length;i++)if(i===0||i===rows.length-1||i%Math.max(1,Math.ceil(rows.length/6))===0)svg.append(svgNode('text',{x:x(i),y:H-9,'text-anchor':i===0?'start':i===rows.length-1?'end':'middle',class:'dash-axis'},rows[i].date.slice(5).replace('-','/')));
 let segment=[];
 function finish(){if(segment.length>1)svg.append(svgNode('polyline',{points:segment.join(' '),class:'dash-line',fill:'none'}));segment=[]}
 for(const [i,p] of points.entries()){if(p.value===null){finish();continue}segment.push(x(i)+','+scale(p.value))}finish();
 for(const [i,p] of points.entries()){if(p.value===null)continue;const dot=svgNode('circle',{cx:x(i),cy:scale(p.value),r:rows[i].partial?4:3,class:rows[i].partial?'dash-dot dash-partial':'dash-dot'});dot.append(svgNode('title',{},rows[i].date+' · '+formattedDash(p.value,key,p.precision)+(rows[i].partial?' · 未结束':'')));svg.append(dot)}
 host.append(svg);const details=element('details','dash-data');details.append(element('summary','','查看逐日数据'));const table=dashTable(['日期',DASH_LABEL[key],'状态']);
 rows.forEach((row,i)=>{const tr=element('tr');tr.append(element('td','',row.date),element('td','dash-num',formattedDash(points[i].value,key,points[i].precision)),element('td','',points[i].value===null?'未读取':row.partial?'未结束':'已记录'));table.body.append(tr)});
 details.append(table.wrap);host.append(details);return host;
}


function overviewView(report,window,preferences){
 const root=element('div','dash-overview'),note=element('div','dash-period-note');
 note.append(element('strong','',window.start&&window.end?window.start+' — '+window.end:'报告区间'),element('span','',window.hasSeries?('逐日覆盖 '+window.observed+' / '+window.requested+' 天'+(window.partial?' · 末日未结束':'')):'仅有报告汇总 · 无逐日数据'));root.append(note);
 let metric=Object.hasOwn(DASH_LABEL,preferences.metric)?preferences.metric:'impressions';
 const kpis=element('div','dash-kpis'),trend=dashBox('账户趋势','X 后台逐日记录'),chart=element('div');
 const selector=dashboardSelect('指标',DASH_METRICS,metric,changeMetric);
 function changeMetric(value){
  metric=value;preferences.metric=value;
  for(const button of kpis.children)button.setAttribute('aria-pressed',String(button.dataset.metric===metric));
  for(const option of selector.querySelectorAll('option'))option.selected=option.value===metric;
  chart.replaceChildren(trendChart(window.rows,metric));
 }
 for(const [key,label] of DASH_METRICS.slice(0,8)){
  const m=reportMetric(report,window,key),card=element('button','dash-kpi');card.type='button';card.dataset.metric=key;
  card.setAttribute('aria-pressed',String(metric===key));
  card.append(element('span','',label),element('strong','',formattedDash(m.value,key,m.precision)),element('small','',m.intervalOnly?'报告区间汇总':m.measured?m.measured+' / '+m.total+' 天可读':'未读取'));
  const change=previousAnalyticsInterval(report,window,key);
  if(change){
   const value=key==='engagement_rate'?(change.delta>0?'+':'')+numeric.format(change.delta)+' pp':
    change.percent===null?(change.delta>0?'+':'')+numeric.format(change.delta):(change.percent>0?'+':'')+numeric.format(change.percent)+'%';
   const delta=element('small','dash-kpi-delta',value+' · 对比前 '+change.days+' 个完整日');
   delta.dataset.direction=change.delta>0?'up':change.delta<0?'down':'flat';card.append(delta);
  }
  card.addEventListener('click',()=>changeMetric(key));kpis.append(card);
 }
 root.append(kpis);trend.querySelector('header').append(selector);
 trend.append(chart,element('p','dash-note','按平台导出日期统计。缺测断线，未结束日期单独标记。互动率使用同日互动次数 / 曝光量加权；不混用单帖累计值。'));chart.append(trendChart(window.rows,metric));root.append(trend);
 const coverage=dashBox('本轮复盘','全报告样本');coverage.append(element('p','dash-summary',report.summary));
 const counters=element('div','dash-counters');
 for(const [key,label] of [['confirmed_posts','确认主帖'],['matched_tool_posts','工具发布'],['mature_posts','满观察期'],['comparable_posts','可比样本']]){
  const cell=element('div');cell.append(element('small','',label),element('strong','',formatMetric(report.coverage?.[key])));counters.append(cell);
 }
 coverage.append(counters);root.append(coverage);
 const extra=dashBox('其他账户指标','同一筛选区间'),grid=element('div','dash-extra');
 for(const [key,label] of DASH_METRICS.slice(8)){
  const m=reportMetric(report,window,key),item=element('div');item.append(element('small','',label),element('strong','',formattedDash(m.value,key,m.precision)),element('span','',m.measured===null?'区间汇总':m.measured+' / '+m.total+' 天'));grid.append(item);
 }
 extra.append(grid,element('p','dash-note','净增关注 = 新增关注 − 取消关注；不是当前粉丝总数。未采集的其他平台数据不填补。'));root.append(extra);
 return root;
}
export function publicationHeatmap(posts,metric='impressions') {
 const cells=Array.from({length:7},()=>Array.from({length:4},()=>({n:0,values:[]})));
 for(const post of posts){
  if(!['second','minute'].includes(post.published_precision)||!post.published_at||!Number.isFinite(Date.parse(post.published_at)))continue;
  const local=new Date(Date.parse(post.published_at)+8*3600000),day=(local.getUTCDay()+6)%7,hour=Math.floor(local.getUTCHours()/6);
  const cell=cells[day][hour];cell.n++;
  const value=asCount(post.metrics?.[metric]);if(value!==null)cell.values.push(value);
 }
 return cells.map(row=>row.map(cell=>({n:cell.n,measured:cell.values.length,median:medianValue(cell.values)})));
}
function timingView(posts,metric){
 const box=dashBox('发布时段分布','北京时间 · 确切时间样本'),matrix=publicationHeatmap(posts,metric);
 const count=matrix.flat().reduce((n,c)=>n+c.n,0),max=Math.max(1,...matrix.flat().map(c=>c.n));
 if(!count){box.append(element('p','dash-empty','暂无确切发布时间，不能推断发布时段。'));return box;}
 const table=dashTable(['星期','00–06','06–12','12–18','18–24']);
 for(const [day,row] of matrix.entries()){
  const tr=element('tr');tr.append(element('td','','一二三四五六日'[day]));
  for(const cell of row){
   const td=element('td','dash-heat-cell'),label=element('strong','',cell.n?String(cell.n):'—');
   if(cell.n){td.style.setProperty('--heat',String(.12+.5*cell.n/max));td.dataset.hasPosts='true'}
   td.append(label,element('small','',cell.measured?formattedDash(cell.median,metric)+' 中位':''));
   td.title=cell.n+' 条帖子，'+cell.measured+' 条'+DASH_LABEL[metric]+'可读';tr.append(td);
  }table.body.append(tr);
 }
 box.append(table.wrap,element('p','dash-note','覆盖 '+count+' / '+posts.length+' 条。色深表示发布数量，小字为'+DASH_LABEL[metric]+'中位数。仅观察分布，不用累计表现直接确定最佳发帖时刻。'));return box;
}
function contentView(report,window,preferences){
 const root=element('div','dash-content'),posts=dashboardPosts(report,window),metricOptions=[['impressions','后台曝光'],['views','公开浏览']];
 let metric=preferences.contentMetric||'impressions';
 const overview=dashBox('内容表现','累计值 · 非按日新增'),grouping=element('div','dash-group-grid'),timing=element('div');
 function renderGroups(){
  grouping.replaceChildren();
  for(const dimension of Object.keys(DASH_DIMENSIONS)){
   const card=element('div','dash-group'),groups=dashboardGroups(posts,dimension,metric),max=Math.max(1,...groups.map(g=>g.n));
   card.append(element('h4','',DIMENSION_LABELS[dimension]));
   if(!groups.length)card.append(element('p','dash-empty','暂无样本'));
   for(const g of groups){
    const row=element('div','dash-group-row'),labels=element('div','dash-group-label');
    labels.append(element('span','',g.label),element('strong','',g.n+' 条'));row.append(labels);
    const track=element('div','dash-bar'),fill=element('span');fill.style.width=100*g.n/max+'%';track.append(fill);row.append(track);
    row.append(element('small','',DASH_LABEL[metric]+'中位 '+formattedDash(g.median,metric,g.precision)+' · '+g.measured+' 条可读'));card.append(row);
   }
   grouping.append(card);
  }
  timing.replaceChildren(timingView(posts,metric));
 }
 overview.querySelector('header').append(dashboardSelect('观察口径',metricOptions,metric,value=>{metric=value;preferences.contentMetric=value;renderGroups()}));
 overview.append(element('p','dash-note',posts.length+' 条主帖/引用帖。题材仅显示已核实分类；时间分组只使用明确发布时间。中位数描述所见累计数据，不代表最佳发布时间或因果结论。'),grouping);renderGroups();root.append(overview,timing);
 const explorer=dashBox('帖子明细','筛选 · 排序 · 查看原帖'),tools=element('div','dash-post-tools'),search=element('input','dash-search');
 search.type='search';search.placeholder='搜索帖子正文';search.setAttribute('aria-label','搜索复盘帖子');search.value=preferences.query||'';
 let scope=preferences.scope||'all',media=preferences.media||'all',sort=preferences.sort||'impressions',page=0;const pageSize=15;
 const table=dashTable(['发布 / 内容','题材 / 素材','曝光','浏览','赞','回复','转帖','收藏','后台互动率']);
 const foot=element('footer','dash-pager'),count=element('span',''),prev=element('button','secondary','上一页'),next=element('button','secondary','下一页');prev.type=next.type='button';foot.append(count,prev,next);
 function drawPosts(reset=false){
  if(reset)page=0;
  const q=search.value.trim().toLowerCase(),rows=posts.filter(p=>(scope==='all'||featureValue(p,'scope')===scope)&&(media==='all'||featureValue(p,'media_type')===media)&&(!q||String(p.text||'').toLowerCase().includes(q)));
  const val=p=>sort==='official_engagement_rate'?(finite(p.rates?.official_engagement_rate?.value)?p.rates.official_engagement_rate.value:null):sort==='date'?(Number.isFinite(Date.parse(p.published_at||p.published_date))?Date.parse(p.published_at||p.published_date):null):asCount(p.metrics?.[sort]);
  rows.sort((a,b)=>{const x=val(a),y=val(b);return x===null?y===null?0:1:y===null?-1:y-x});
  const pages=Math.max(1,Math.ceil(rows.length/pageSize));page=Math.min(page,pages-1);table.body.replaceChildren();
  for(const post of rows.slice(page*pageSize,(page+1)*pageSize)){
   const tr=element('tr'),first=element('td','dash-post'),href=safeAnalyticsSource(post.url),title=String(post.text||'无正文帖子').replace(/\s+/g,' ').slice(0,115),label=element(href?'a':'span','',title);
   if(href){label.href=href;label.target='_blank';label.rel='noopener noreferrer'}
   first.append(label,element('small','',postDay(post)||'日期未记录'),element('small','',post.mature?'已满观察期':formatPostAge(post)));
   const type=element('td','dash-type');type.append(element('span','',DASH_DIMENSIONS.scope[featureValue(post,'scope')]),element('small','',DASH_DIMENSIONS.media_type[featureValue(post,'media_type')]));
   tr.append(first,type);
   for(const key of ['impressions','views','likes','replies','reposts','bookmarks'])tr.append(element('td','dash-num',formatMetric(asCount(post.metrics?.[key]),'count',post.metric_precision?.[key])));
   const rate=post.rates?.official_engagement_rate;tr.append(element('td','dash-num',formatMetric(rate?.value,'percent',rate?.precision)));table.body.append(tr);
  }
  if(!rows.length){const tr=element('tr'),td=element('td','dash-empty','没有符合条件的已读主帖');td.colSpan=9;tr.append(td);table.body.append(tr)}
  count.textContent=rows.length+' 条 · '+(page+1)+' / '+pages;prev.disabled=page===0;next.disabled=page+1>=pages;
 }
 search.addEventListener('input',()=>{preferences.query=search.value;drawPosts(true)});
 tools.append(search,dashboardSelect('题材',[['all','全部题材'],...Object.entries(DASH_DIMENSIONS.scope)],scope,value=>{scope=value;preferences.scope=value;drawPosts(true)}),
  dashboardSelect('素材',[['all','全部素材'],...Object.entries(DASH_DIMENSIONS.media_type)],media,value=>{media=value;preferences.media=value;drawPosts(true)}),
  dashboardSelect('排序',[['impressions','曝光量'],['views','浏览量'],['official_engagement_rate','后台互动率'],['likes','点赞'],['replies','回复'],['reposts','转帖'],['bookmarks','收藏'],['date','发布时间']],sort,value=>{sort=value;preferences.sort=value;drawPosts(true)}));
 prev.addEventListener('click',()=>{if(page){page--;drawPosts()}});next.addEventListener('click',()=>{page++;drawPosts()});
 explorer.append(tools,table.wrap,foot);drawPosts();root.append(explorer);
 const comparison=dashBox('可比样本对照','全报告 · 原分析门槛'),comp=dashTable(['分析维度','分组 / 对照','组别中位','对照中位','平衡比值','结论']);
 for(const row of array(report.comparisons)){
  const tr=element('tr'),title=element('td','dash-comp-title',row.label||row.value);title.append(element('small','',DIMENSION_LABELS[row.dimension]||row.dimension));
  const valid=row.basis&&row.basis!=='mixed',ratio=valid?row.ratio:null;
  const verdict=!valid?'口径混合':!row.enough?'样本不足':row.direction==='increase'?'观察较高':row.direction==='decrease'?'观察较低':'继续观察';
  tr.append(title,element('td','dash-num',formatMetric(row.group_n)+' / '+formatMetric(row.control_n)),element('td','dash-num',valid?formatMetric(row.group_median,'percent'):'—'),element('td','dash-num',valid?formatMetric(row.control_median,'percent'):'—'),element('td','dash-num',finite(ratio)?numeric.format(ratio)+'×':'—'),element('td','',verdict));comp.body.append(tr);
 }
 if(array(report.comparisons).length)comparison.append(comp.wrap);else comparison.append(element('p','dash-empty','尚未获得符合分析条件的对照样本。'));
 comparison.append(element('p','dash-note','使用原报告按指标口径、帖龄与曝光量级分层的结果。不会用本页筛选结果直接改变选题权重。'));root.append(comparison);return root;
}


function comparisonView(report,range,items,onCompare){
 const box=dashBox('历史报告对比','同账号 · 同口径'),area=element('div','dash-compare-area');
 const candidates=items.filter(x=>x.id!==report.id&&validReportId(x.id));let generation=0;
 box.append(dashboardSelect('对比报告',[['','选择历史报告'],...candidates.map(x=>[x.id,dateText(x.created_at)+' · '+(REPORT_LABELS[x.status]||'复盘')])],'',async id=>{
  const token=++generation;area.replaceChildren(element('p','dash-empty',id?'正在读取对比报告…':'请选择一份历史报告。'));
  if(!id||!onCompare)return;
  try{
   const other=await onCompare(id);if(token!==generation)return;
   const data=compareAnalyticsReports(report,other,range),summary=element('div','dash-compare-summary');
   for(const [label,r,w] of [['当前报告',report,data.current],['对比报告',other,data.previous]]){
    const card=element('div');card.append(element('small','',label),element('strong','',w.start+' — '+w.end),element('span','',dateText(r.created_at)+' · '+w.observed+' / '+w.requested+' 天'));summary.append(card);
   }
   area.replaceChildren(summary);
   if(!data.same){area.append(element('p','dash-empty','账号不一致，不能比较账户变化。'));return}
   const caption=data.mode==='overlap'?'重合日期的复核差异（'+data.days+' 天），不是增长。':data.mode==='disjoint'?'同口径、等长、非重合完整日比较（'+data.days+' 天）。':'无法确认等长完整日或一致日期口径，仅展示各自汇总，不计算变化。';
   area.append(element('p','dash-note',caption+' 末日未结束的数据不参与差值；缺测或精度不明不计算。'));
   if(other.correction_of||report.correction_of||other.collection_at&&other.collection_at===report.collection_at)area.append(element('p','dash-note','至少一份报告为已采集数据的复核版本或共享同次采集，不能当作新一轮独立样本。'));
   const table=dashTable(['指标','当前筛选区间','对比筛选区间','同口径差值']);
   for(const m of data.metrics){
    if(m.current.value===null&&m.previous.value===null)continue;
    const row=element('tr'),fmt=v=>formattedDash(v.value,m.key,v.precision)+(v.measured===null?'（汇总）':' · '+v.measured+'/'+v.total+' 天');
    const delta=m.delta===null?'—':(m.delta>0?'+':'')+numeric.format(m.delta)+(m.key==='engagement_rate'?' pp':'')+(m.percent===null?'':' ('+(m.percent>0?'+':'')+numeric.format(m.percent)+'%)');
    row.append(element('td','',m.label),element('td','dash-num',fmt(m.current)),element('td','dash-num',fmt(m.previous)),element('td','dash-num',delta));table.body.append(row);
   }
   area.append(table.wrap);
  }catch(error){if(token===generation)area.replaceChildren(element('p','dash-empty',error?.message||'无法读取这份报告。'))}
 }),area);
 area.append(element('p','dash-empty',candidates.length?'请选择一份历史报告。':'至少两份报告后可以进行对比。'));return box;
}
function policyOverview(report,options){
 const block=dashBox('当前策略','自动反馈 · 有证据才调整'),active=options.activeStrategy;
 if(active){
  block.append(element('p','dash-summary','当前生效版本 '+String(active.revision||'').slice(0,10)+' · 来源报告 '+string(active.report_id)));
  for(const item of array(active.entries)){
   const row=element('div','dash-policy-row');row.append(element('strong','',item.label||[DIMENSION_LABELS[item.dimension]||item.dimension,item.value].join(' · ')),element('span','dash-num',formatMetric(item.new_weight)+'×'),element('small','',item.expires_at?'有效至 '+formatReportDate(item.expires_at):''));block.append(row);
  }
  if(!Array.isArray(active.entries))block.append(element('p','dash-note','详细生效权重请查看策略来源报告。'));
  if(active.report_id!==report.id&&options.onSelect&&validReportId(active.report_id)){
   const btn=element('button','secondary','查看生效策略来源');btn.type='button';btn.addEventListener('click',()=>options.onSelect(active.report_id));block.append(btn);
  }
 }else block.append(element('p','dash-summary','当前使用基线规则，没有生效的自动偏好调整。'));
 block.append(element('p','dash-note','真实反馈已接入下一轮题材与素材的选题优先级：至少两轮独立证据，同口径组内和对照各至少 5 条新样本；单次调整 ≤0.05，范围 0.85–1.15，有效期 14 天。文案写法与发布时段保留为待验证建议，不自动改写正文或发布时间。'));
 const history=array(options.strategyHistory);
 if(history.length){
  const list=element('div','dash-policy-history');list.append(element('h4','','版本记录'));
  for(const item of history.slice(0,60)){
   const row=element('div','dash-policy-row'),button=element('button','secondary',item.report_id||'策略报告');button.type='button';button.disabled=!validReportId(item.report_id);button.addEventListener('click',()=>options.onSelect?.(item.report_id));
   row.append(button,element('small','',item.rolled_back?'已撤回':item.revision===active?.revision?'当前版本':'历史版本'));list.append(row);
  }block.append(list);
 }
 return block;
}
export function renderAnalyticsWorkspace(report,options={}){
 const article=renderAnalyticsReport(report,options),head=article.querySelector('.analytics-report-heading'),preferences=options.preferences||{};
 const original=[...article.children].filter(node=>node!==head);
 const nav=element('nav','dash-tabs');nav.setAttribute('aria-label','复盘分析视图');
 const controls=element('div','dash-controls'),actions=element('div','dash-filter-bar'),body=element('div','dash-body'),views={overview:element('div'),content:element('div'),strategy:element('div'),compare:element('div'),report:element('div')};
 for(const [key,node] of Object.entries(views)){node.dataset.dashView=key;body.append(node)}
 const strategyTitles=new Set(['下一轮验证','AI 解读','选题策略','后续效果核验']);
 views.strategy.append(policyOverview(report,options));
 for(const node of original){
  const title=node.querySelector('h3')?.textContent||'';
  (node.classList.contains('analytics-ai')||strategyTitles.has(title)?views.strategy:views.report).append(node);
 }
 let range=['7','14','30','all'].includes(preferences.range)?preferences.range:'all';const tabs=[];
 function show(key){
  if(!Object.hasOwn(views,key))return;
  const changed=preferences.view!==key;
  preferences.view=key;
  for(const [k,view] of Object.entries(views))view.hidden=k!==key;
  for(const button of tabs)button.setAttribute('aria-pressed',String(button.dataset.dashTab===key));
  actions.hidden=key==='strategy'||key==='report';
  syncTabMotion(nav);if(changed)motionEnter(views[key],6,'view');
 }
 function redraw(){
  const window=analyticsWindow(report,range);
  views.overview.replaceChildren(overviewView(report,window,preferences));
  views.content.replaceChildren(contentView(report,window,preferences));
  views.compare.replaceChildren(comparisonView(report,range,array(options.reports),options.onCompare));
 }
 for(const [key,label] of [['overview','总览'],['content','内容分析'],['strategy','AI 与策略'],['compare','报告对比'],['report','数据报告']]){
  const button=element('button','',label);button.type='button';button.dataset.dashTab=key;button.addEventListener('click',()=>{show(key);const reading=article.closest('.analytics-reading');if(reading)reading.scrollTop=0});tabs.push(button);nav.append(button);
 }
 const periods=element('div','dash-periods');periods.setAttribute('aria-label','分析周期');
 for(const [key,label] of [['7','近 7 天'],['14','14 天'],['30','30 天'],['all','全部']]){
  const button=element('button','',label);button.type='button';button.dataset.period=key;button.setAttribute('aria-pressed',String(key===range));
  button.addEventListener('click',()=>{range=key;preferences.range=key;for(const child of periods.children)child.setAttribute('aria-pressed',String(child.dataset.period===range));syncTabMotion(periods);redraw();motionEnter(views[preferences.view],4,'fast')});periods.append(button);
 }
 actions.append(periods,element('small','','以当前报告截止日期为准'));
 controls.append(nav,actions);article.append(controls,body);syncTabMotion(periods);redraw();show(Object.hasOwn(views,preferences.view)?preferences.view:'overview');return article;
}
export function mountAnalytics({button,inform=()=>{},href=()=>location.href,fetcher=(...args)=>fetch(...args),pollMs=4000}={}) {
  if(!button)return {open:()=>{},refresh:async()=>{},destroy:()=>{}};
  let panel,ui={},state,items=[],report,connected=false,connecting=false,open=false,destroyed=false,pending=false,settingsDirty=false,settingsPending=false;
  let actionError='',connectionError='',renderedSignature='';
  const dashboardPreferences={view:'overview',range:'all',metric:'impressions'};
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
    panel.innerHTML='<header class="analytics-heading"><div><h2>运营复盘</h2><p data-analytics-schedule></p></div><div class="analytics-heading-actions"><button type="button" class="primary" data-analytics-run>立即分析</button><button type="button" class="secondary analytics-close" data-analytics-close aria-label="关闭发布效果复盘">×</button></div></header><div class="analytics-state-row"><p data-analytics-state role="status" aria-live="polite"></p><button type="button" class="secondary" data-analytics-reconnect hidden>重新连接</button></div><details class="analytics-settings"><summary>自动复盘设置</summary><form><label class="analytics-toggle"><input type="checkbox" name="enabled">自动复盘</label><label class="analytics-interval">每 <input type="number" name="interval_days" min="1" max="30" step="1" inputmode="numeric" required> 天</label><button type="submit" class="secondary">保存</button><p data-analytics-settings-state role="status"></p></form></details><div class="analytics-main"><aside class="analytics-report-nav"><h3>分析报告 <span data-analytics-count></span></h3><div class="analytics-report-list" role="group" aria-label="历次分析报告"></div></aside><div class="analytics-reading"><p data-analytics-report-state role="status" aria-live="polite"></p><div class="analytics-report-content"></div></div></div>';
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
    const signature=report.id+'|'+JSON.stringify([state?.active_strategy||null,state?.strategy_history||[],items.map(i=>i.id)]);
    if(renderedSignature===signature)return;
    renderedSignature=signature;
    const url=endpoint('report',report.id);url.searchParams.set('format','md');
    ui.content.replaceChildren(renderAnalyticsWorkspace(report,{downloadURL:url.href,activeStrategy:state?.active_strategy,
      strategyHistory:state?.strategy_history,onRollback:rollback,reports:items,preferences:dashboardPreferences,
      onCompare:async id=>normalizeAnalyticsReport(await request('report',{id}),id),onSelect:id=>selectReport(id)}));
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
      report=next;selectedId=id;renderedSignature='';ui['report-state'].textContent='';drawList();drawReport();if(!quiet)ui.reading.scrollTop=0;return true;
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
