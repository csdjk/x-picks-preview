/** Bounded, read-only X homepage channel acquisition.
 * This fixed host-side module is not a command bridge for the research agent.
 * Only ordinary rendered posts are exported; no cookies, private messages,
 * account credentials, editor content, or internal network API are read.
 */
import * as fs from "node:fs/promises";
import path from "node:path";
import {inspectX,guardXNavigation,xIdentity} from "./comment_x.mjs";
const OWNER="x-picks-research/v1";
export const CHANNELS=["艺术","AI","游戏"];
const HOME="https://x.com/home";
const now=()=>new Date().toISOString();
const error=(code,message)=>Object.assign(new Error(message),{code});
async function read(file){
  try{return JSON.parse(await fs.readFile(file,"utf8"))}
  catch(e){if(e.code==="ENOENT")return null;throw e}
}
async function write(file,value){
  const tmp=file+"."+process.pid+"."+Date.now()+".tmp";
  await fs.writeFile(tmp,JSON.stringify(value,null,2)+"\n",{encoding:"utf8",flag:"wx"});
  await fs.rename(tmp,file);
}
function owned(entry,record){
  return entry&&Number(entry.id)===Number(record.space_id)&&entry.name===record.name
    &&entry.profileId===record.profile_id&&entry.createdBy==="agent"&&!entry.pinned;
}
function userBlock(view){
  if(view.account?.login||!view.account?.profile_href)return "X 需要登录或完成账号验证";
  try{guardXNavigation(view)}catch{return "研究空间中存在用户草稿，已保留"}
  if((view.alerts||[]).some(t=>/verify your identity|captcha|人机验证|身份验证|确认您的身份/i.test(t)))return "X 需要人工验证";
  return "";
}
function publicPost(post,channel){
  const id=xIdentity(post.source_url);
  if(!id||id.source_id!==post.source_id||post.promoted||!post.published_at)return null;
  return {source_id:id.source_id,source_url:id.source_url,author:post.author,author_handle:post.author_handle,
    text:String(post.text||"").slice(0,25000),published_at:post.published_at,published_label:post.published_label,
    observed_at:post.observed_at,channel,truncated:!!post.truncated,metrics_raw:post.metrics_raw,
    media:(post.media||[]).filter(m=>m.type==="image"||m.type==="video"),
    links:(post.links||[]).filter(l=>/^https:\/\//i.test(l.url)).slice(0,12),
    evidence:"rendered_feed_observation",original_media_verified:false};
}
export function mergeChannelPosts(rows,posts,channel,max=30){
  const map=new Map(rows.map(p=>[p.source_id,p]));
  for(const post of posts){
    const item=publicPost(post,channel);
    if(item&&!map.has(item.source_id)&&map.size<max)map.set(item.source_id,item);
  }
  return [...map.values()];
}
async function selected(page){
  return page.evaluate(()=>[...document.querySelectorAll('[role=tab][aria-selected=true]')].map(e=>e.innerText.trim()));
}
async function readyView(page){
  await page.waitForFunction(()=>document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')||/\/(?:login|account\/access|i\/flow\/login|i\/jf\/onboarding\/web)/.test(location.pathname),undefined,{timeout:18000}).catch(()=>{});
  return inspectX(page);
}
export async function collectResearchChannels(folder,jobId){
  if(!path.isAbsolute(folder)||!(/^[a-f0-9]{32}$/).test(jobId)||path.basename(folder)!==jobId)
    throw error("RESEARCH_PATH_INVALID","研究工作目录无效");
  if(typeof globalThis.taskSpace!=="function"||typeof globalThis.listTaskSpaces!=="function")
    throw error("RESEARCH_EGO_UNAVAILABLE","Ego 浏览器运行环境不可用");
  const file=path.join(folder,"host-space.json"),output=path.join(folder,"host-observations.json");
  const name="选题研究 "+jobId;
  let record=await read(file),task,page,channels=[];
  const checkpoint=async(state,extra={})=>{
    record={...record,...extra,state,updated_at:now()};await write(file,record);
  };
  const save=async(state,reason="")=>write(output,{version:1,owner:OWNER,job_id:jobId,space_id:record?.space_id||null,
    state,reason,observed_at:now(),channels});
  async function currentEntry(){
    const entry=(await globalThis.listTaskSpaces()).find(s=>Number(s.id)===Number(record?.space_id));
    if(!owned(entry,record))throw error("RESEARCH_SPACE_CHANGED","研究空间已关闭、固定或归属变化，请检查原空间");
    return entry;
  }
  async function finish(){
    const e=await currentEntry();
    if(e.ownership!=="agent")throw error("RESEARCH_USER_CONTROL","研究空间由用户控制，已保留");
    const tabs=await task.tabs();
    if(tabs.length!==1||tabs[0].openedBy!=="agent"||tabs[0].label!==record.page_label)
      throw error("RESEARCH_USER_PAGES","研究空间有额外页面，已保留");
    const v=await inspectX(page);
    if(userBlock(v))throw error("RESEARCH_USER_CONTROL",userBlock(v));
    await checkpoint("closing");
    await task.finish({keep:[]});
    const end=Date.now()+2500;
    let still;
    do{
      still=(await globalThis.listTaskSpaces()).find(s=>Number(s.id)===Number(record.space_id));
      if(!still||Date.now()>=end)break;
      await new Promise(r=>setTimeout(r,150));
    }while(true);
    if(still)throw error("RESEARCH_CLOSE_PENDING","采集结果已保存，原空间关闭尚待确认");
    await checkpoint("closed");
  }
  if(record){
    if(record.owner!==OWNER||record.job_id!==jobId||record.name!==name)
      throw error("RESEARCH_SPACE_MISMATCH","研究空间记录与任务不一致");
    const previous=await read(output);
    if(previous?.state==="ready"&&previous.job_id===jobId&&record.state==="closed")return previous;
    const entry=(await globalThis.listTaskSpaces()).find(s=>Number(s.id)===Number(record.space_id));
    if(!entry){
      if(record.state==="closing"&&previous?.state==="ready"){
        await checkpoint("closed");return previous;
      }
      if(record.state!=="closed")throw error("RESEARCH_SPACE_MISSING","原研究空间不存在，需核对任务状态后继续");
      record=null;
    }else{
      if(!owned(entry,record)||entry.ownership!=="agent")
        throw error("RESEARCH_USER_CONTROL","请在原研究空间完成登录或验证；不会自动接管或创建替代空间");
      task=await globalThis.taskSpace(record.space_id);
      const pages=await task.pages();
      page=pages.find(p=>p.label===record.page_label&&p.openedBy==="agent");
      if(!page)throw error("RESEARCH_PAGE_MISSING","原研究页面不可用，已保留空间");
      if(previous?.state==="ready"&&previous.job_id===jobId){
        channels=previous.channels;await finish();return previous;
      }
    }
  }
  if(!record){
    const existing=(await globalThis.listTaskSpaces()).filter(s=>s.name===name);
    if(existing.length)throw error("RESEARCH_SPACE_UNRECORDED","已有同名研究空间，不能自动接管");
    task=await globalThis.taskSpace(name);
    const entry=(await globalThis.listTaskSpaces()).find(s=>Number(s.id)===Number(task.spaceId));
    if(!entry||entry.ownership!=="agent"||entry.createdBy!=="agent")
      throw error("RESEARCH_SPACE_OWNER","无法确认新研究空间归属");
    page=(await task.pages()).find(p=>p.label==="p1"&&p.openedBy==="agent");
    if(!page)throw error("RESEARCH_PAGE_MISSING","新研究空间缺少默认页面");
    record={version:1,owner:OWNER,job_id:jobId,name,space_id:Number(task.spaceId),profile_id:entry.profileId,page_label:page.label};
    await checkpoint("opening");
  }
  try{
    await checkpoint("collecting");
    const url=await page.url();
    if(url!==HOME){
      if(!["about:blank","chrome://newtab/","chrome://newtab"].includes(url)){
        const tabs=await task.tabs();
        if(tabs.length!==1||!["about:blank","chrome://newtab/","chrome://newtab"].includes(tabs[0].url)){
          const before=await inspectX(page);
          if(userBlock(before))throw error("RESEARCH_USER_CONTROL",userBlock(before));
          if(new URL(before.url).hostname!=="x.com")throw error("RESEARCH_PAGE_CHANGED","研究空间页面已变化，已保留");
        }
      }
      await page.goto(HOME,{timeout:30000});
    }
    let view=await readyView(page);
    if(userBlock(view))throw error("RESEARCH_USER_CONTROL",userBlock(view));
    for(const channel of CHANNELS){
      const entry=await currentEntry();
      if(entry.ownership!=="agent")throw error("RESEARCH_USER_CONTROL","用户已接管研究空间");
      view=await inspectX(page);
      if(userBlock(view))throw error("RESEARCH_USER_CONTROL",userBlock(view));
      const active=await selected(page);
      if(!active.includes(channel)){
        const old=view.posts.map(p=>p.source_id);
        await page.click("loc=role:tab[name='"+channel+"']");
        await page.waitForFunction(({channel,old})=>
          [...document.querySelectorAll('[role=tab][aria-selected=true]')].some(e=>e.innerText.trim()===channel)&&
          [...document.querySelectorAll('article[data-testid=tweet] a[href*="/status/"] time')].some(t=>!old.includes(t.closest("a")?.getAttribute("href")?.match(/\/status\/(\d+)/)?.[1])),
          {channel,old},{timeout:25000});
      }
      await page.waitForFunction(()=>document.querySelector('article[data-testid=tweet] a[href*="/status/"] time'),undefined,{timeout:18000});
      let posts=[];
      const rounds=channel==='艺术'?7:4;
      for(let round=0;round<rounds;round++){
        if(!(await selected(page)).includes(channel))throw error("RESEARCH_CHANNEL_CHANGED","频道状态变化，未混入其他频道内容");
        view=await inspectX(page);
        if(userBlock(view))throw error("RESEARCH_USER_CONTROL",userBlock(view));
        posts=mergeChannelPosts(posts,view.posts,channel);
        if(posts.length>=30||round===rounds-1)break;
        const seen=view.posts.map(p=>p.source_id);
        // Native wheel input only, on the feed; no background API.
        await page.mouse.move(650,530);
        await page.mouse.wheel(0,850);
        await page.waitForFunction(old=>[...document.querySelectorAll('article[data-testid=tweet] a[href*="/status/"] time')].some(t=>!old.includes(t.closest("a")?.getAttribute("href")?.match(/\/status\/(\d+)/)?.[1])),seen,{timeout:6000}).catch(()=>{});
      }
      if(!posts.length)throw error("RESEARCH_CHANNEL_EMPTY",channel+" 频道暂未读到可核实原帖");
      channels.push({name:channel,url:HOME,observed_at:now(),status:"observed",posts});
      await save("collecting");
    }
    await save("ready");
    await checkpoint("collected");
    await finish();
    return await read(output);
  }catch(e){
    const entry=(await globalThis.listTaskSpaces().catch(()=>[])).find(s=>Number(s.id)===Number(record?.space_id));
    // Preserve evidence from every completed channel, and distinguish
    // browser connection/timeout from an actual human-action blocker.
    const needsUser=["RESEARCH_USER_CONTROL","RESEARCH_PAGE_CHANGED","RESEARCH_USER_PAGES"].includes(e.code);
    const previous=await read(output);
    if(previous?.state!=="ready")await save(needsUser?"blocked":"failed",String(e.message||e).slice(0,240));
    if(entry&&owned(entry,record)&&entry.ownership==="agent"){
      if(needsUser){await checkpoint("blocked");await task.handOff().catch(()=>{})}
      else if(record.state!=="closing"){await checkpoint("retryable");}
    }
    throw e;
  }
}
