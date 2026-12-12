import {captureLayout,animateLayout,motionText,motionEnter} from './floating-window.js?v=2';
import {mountFloatingWindow,defaultWindowRect} from './floating-window.js?v=2';

const EVENT=/^[a-z0-9][a-z0-9._-]{0,139}$/;
const base='http://127.0.0.1:18741';
const node=(tag,cls,text)=>{const el=document.createElement(tag);if(cls)el.className=cls;if(text!==undefined)el.textContent=text;return el};
export function normalizeFavorites(raw,previous=new Map()){
 if(raw?.version!==1||!Array.isArray(raw.items)||!Array.isArray(raw.known))throw Error('收藏库响应格式无效');
 const rows=new Map();
 for(const record of raw.items){
  if(!record||!EVENT.test(record.id)||record.entry?.id!==record.id||typeof record.entry.title!=='string'||
     typeof record.entry.body!=='string'||!Number.isFinite(Date.parse(record.edition))||!Number.isFinite(Date.parse(record.saved_at))||rows.has(record.id))
    throw Error('收藏选题记录无效');
  for(const media of [record.entry.media,...(record.entry.attachments||[])]){
   if(!media)continue;
   for(const field of ['path','poster','preview_video'])if(media[field]){
    const url=new URL(media[field]);
    if(url.origin!==base||!/^\/api\/favorites\/media\/[a-f0-9]{64}\.(mp4|png|jpe?g|gif)$/.test(url.pathname)||url.search||url.hash)
     throw Error('收藏素材地址无效');
   }
  }
  const prior=previous.get(record.id);
  rows.set(record.id,prior&&JSON.stringify(prior)===JSON.stringify(record)?prior:record);
 }
 return {rows,known:new Set(raw.known.filter(id=>typeof id==='string'&&EVENT.test(id)))};
}
export function mountFavorites({button,panel,inform,changed,select,statusFor,legacyCandidates,fetcher=fetch}){
 const list=panel.querySelector('.favorites-list'),heading=panel.querySelector('.favorites-heading'),close=panel.querySelector('[data-favorites-close]');
 const query=panel.querySelector('[data-favorites-query]'),scope=panel.querySelector('[data-favorites-scope]'),status=panel.querySelector('[data-favorites-state]'),sort=panel.querySelector('[data-favorites-sort]');
 const message=panel.querySelector('[data-favorites-status]'),total=panel.querySelector('[data-favorites-count]'),migrate=panel.querySelector('[data-favorites-migrate]');
 const min={width:300,height:260};
 const float=mountFloatingWindow(panel,button,{heading,closeButton:close,storageKey:'x-picks-favorites-window-v1',min,
   defaultRect:v=>defaultWindowRect(v,{width:540,height:680,placement:'right',min})});
 const date=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
 let rows=new Map(),known=new Set(),connected=false,loading=false,pending=false,error='',serial=0;
 const request=async body=>{
  const response=await fetcher(base+'/api/favorites',{method:body?'POST':'GET',cache:'no-store',credentials:'omit',...(!body&&typeof AbortSignal.timeout==='function'?{signal:AbortSignal.timeout(6000)}:{}),
    ...(body?{headers:{'Content-Type':'application/json','X-X-Picks-Action':'favorites'},body:JSON.stringify(body)}:{})});
  const result=await response.json().catch(()=>null);
  if(!response.ok)throw Error(result?.message||'暂时无法连接本机收藏库');
  return result;
 };
 function apply(raw){
  ({rows,known}=normalizeFavorites(raw,rows));connected=true;error='';draw();changed?.();
 }
 let refreshPromise=null;
 function refresh(){
  if(pending)return Promise.resolve();
  if(refreshPromise)return refreshPromise;
  const revision=++serial;loading=true;draw();
  refreshPromise=(async()=>{
   try{const raw=await request();if(revision===serial)apply(raw)}
   catch(e){if(revision===serial){connected=false;error='本机收藏库未连接；已保存数据不会丢失。'}}
   finally{if(revision===serial){loading=false;draw();changed?.()}refreshPromise=null}
  })();
  return refreshPromise;
 }
 function visible(){
  const q=query.value.normalize('NFKC').trim().toLowerCase();
  return [...rows.values()].filter(r=>{
   const e=r.entry,s=statusFor(r.id);
   return (scope.value==='all'||e.scope===scope.value||(scope.value==='art'&&Boolean(e.generation_prompt))||(scope.value==='github'&&e.repository))
    &&(status.value==='all'||status.value==='posted'&&s==='posted'||status.value==='unposted'&&s!=='posted'&&s!=='partial'||status.value==='partial'&&s==='partial')
    &&(!q||[e.title,e.body,e.topic,e.url].filter(Boolean).join(' ').normalize('NFKC').toLowerCase().includes(q));
  }).sort((a,b)=>sort.value==='oldest'?Date.parse(a.saved_at)-Date.parse(b.saved_at):sort.value==='title'?a.entry.title.localeCompare(b.entry.title,'zh-CN'):Date.parse(b.saved_at)-Date.parse(a.saved_at));
 }
 function draw(){
  motionText(total,String(rows.size));
  button.setAttribute('aria-label','收藏夹'+(rows.size?'，'+rows.size+' 条':''));
  message.textContent=error|| (pending?'正在保存收藏…':loading?'正在读取收藏…':rows.size+' 条 · 本机长期保留');
  migrate.hidden=!legacyCandidates?.(known)?.length;
  migrate.disabled=loading||pending||!connected;
  if(panel.hidden)return;
  const prior=captureLayout(list,list.children,n=>n.dataset.motionKey);
  const scroll=list.scrollTop,items=visible();
  list.replaceChildren();
  if(!items.length){
   list.append(node('p','favorites-empty',loading?'正在读取收藏…':rows.size?'没有符合筛选条件的收藏。':connected?'还没有收藏。点击选题上的 ☆ 即可保存。':'连接本机服务后可以查看收藏。'));
   return;
  }
  for(const r of items){
   const e=r.entry,card=node('article','favorite-row'),opener=node('button','favorite-card'),thumbnail=node('span','favorite-thumb');
   card.dataset.motionKey=r.id;
   opener.type='button';opener.title='打开完整选题';
   const m=e.media,img=m?.poster||(m&&m.type!=='video'?m.path:'');
   if(img){const el=node('img');el.src=img;el.alt='';el.loading='lazy';el.addEventListener('error',()=>{thumbnail.replaceChildren(node('span','',m.type==='video'?'视频':'素材不可用'))},{once:true});thumbnail.append(el)}
   else thumbnail.textContent=m?.type==='video'?'视频':'文案';
   const copy=node('span','favorite-text'),title=node('strong','',e.title),meta=node('small'),flag=statusFor(r.id);
   meta.textContent=[{game:'游戏与开发',ai:'AI',art:'艺术',github:'GitHub'}[e.scope]||e.scope,flag==='posted'?'已发布':flag==='partial'?'部分发布':'未发布',date.format(new Date(r.saved_at))].filter(Boolean).join(' · ');
   copy.append(title,meta);opener.append(thumbnail,copy);
   opener.addEventListener('click',()=>{select(r);float.close(false)});
   const star=node('button','favorite-remove','★');star.type='button';star.setAttribute('aria-label','取消收藏 '+e.title);star.title='取消收藏';star.disabled=pending;
   star.addEventListener('click',()=>toggle(e,r.edition));
   card.append(opener,star);list.append(card);
  }
  list.scrollTop=scroll;
  animateLayout(list,prior,list.children,n=>n.dataset.motionKey);
 }
 async function mutate(body){
  if(pending)return false;
  pending=true;serial++;loading=false;error='';draw();changed?.();
  try{apply(await request(body));return true}
  catch(e){error=e?.message||'收藏操作失败';inform(error);return false}
  finally{pending=false;draw();changed?.()}
 }
 async function toggle(entry,edition){
  const saved=rows.has(entry.id);
  if(await mutate(saved?{action:'remove',event:entry.id}:{action:'add',event:entry.id,edition})){
   inform(saved?'已取消收藏':'已收藏，原素材已保存到本机');
   return !saved;
  }
  return undefined;
 }
 migrate.addEventListener('click',async()=>{
  if(pending||!connected)return;
  const candidates=legacyCandidates?.(known)||[];
  let done=0;
  for(const {entry,edition} of candidates){
   if(known.has(entry.id))continue;
   if(await mutate({action:'add',event:entry.id,edition}))done++;
  }
  inform('已迁移 '+done+' / '+candidates.length+' 条可定位的旧收藏');
 });
 button.addEventListener('click',()=>{if(float.open)float.close();else{float.show();draw();void refresh()}});
 close.addEventListener('click',()=>float.close());
 panel.addEventListener('keydown',e=>{if(e.key==='Escape'&&!e.isComposing&&float.isFront()){e.stopPropagation();e.preventDefault();float.close()}});
 for(const input of [query,scope,status,sort])input.addEventListener(input===query?'input':'change',draw);
 panel.querySelector('[data-favorites-refresh]').addEventListener('click',refresh);
 panel.querySelector('[data-favorites-all]').addEventListener('click',()=>{select(null);float.close(false)});
 return {has:id=>rows.has(id),knows:id=>known.has(id),record:entry=>rows.get(entry?.id)?.entry===entry?rows.get(entry.id):null,
   entries:()=>[...rows.values()].map(r=>r.entry),toggle,refresh,draw,get busy(){return pending},get connected(){return connected}};
}
