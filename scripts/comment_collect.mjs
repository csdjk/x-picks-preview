/** Read-only curated collection. Draft generation and queue timing belong to the worker. */
import path from "node:path";
import {validateConfig,loadBindings,acquireCommentSpace,platformPage,rememberBinding,writeJson,saveWorkspace,handoffCommentSpace,fail,now} from "./comment_space.mjs";
import {inspectX,verifyXAccount,verifyXSnapshot,guardXNavigation,openXSource,normalizeXPost,xIdentity} from "./comment_x.mjs";
import {inspectXhs,verifyXhsAccount,verifyXhsSnapshot,guardXhsNavigation,xhsSearch,openXhsSource,normalizeXhsPost,xhsIdentity} from "./comment_xhs.mjs";

const TOPIC=/\b(?:AI|LLM|GPT|Claude|Codex|ComfyUI|Midjourney|SDXL|Blender|Unity|Unreal|Godot|Houdini|GitHub|WebGL|three\.?js|shader|game(?:dev|play)?|render(?:ing)?|animation|procedural|pixel|indie|3D|2D|open.source|prompt|generative|VFX)\b|游戏|开发|渲染|着色|动画|像素|建模|模型|材质|开源|生成|提示词|绘画|美术|特效|交互|关卡|水彩|粒子/i;
const SPAM=/互关|互粉|回关|抽奖|私信.{0,8}(领取|进群|咨询)|加[微薇vV].{0,6}群|评论.{0,8}(领|送)|返佣|空投|币圈|涨粉秘籍|露点|裸照|未成年|小学生|中学生|萝莉|幼女|色情/i;
export function visibleAgeDays(label,observedAt=now()) {
  const value=String(label||"").trim(),observed=new Date(observedAt);
  if(!Number.isFinite(observed.getTime()))return null;
  if(/刚刚|秒前|分钟前|小时前|今天/.test(value))return 0;
  if(/前天/.test(value))return 2;
  if(/昨天/.test(value))return 1;
  const relative=/(\d+)天前/.exec(value);if(relative)return Number(relative[1]);
  const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(observed);
  const part=name=>Number(parts.find(p=>p.type===name).value),today=Date.UTC(part("year"),part("month")-1,part("day"));
  let match=/(20\d{2})[年/-](\d{1,2})[月/-](\d{1,2})/.exec(value),date;
  if(match)date=Date.UTC(Number(match[1]),Number(match[2])-1,Number(match[3]));
  else {
    match=/(?:^|\D)(\d{1,2})[月/-](\d{1,2})(?:日|\D|$)/.exec(value);
    if(!match)return null;
    date=Date.UTC(part("year"),Number(match[1])-1,Number(match[2]));
    if(date>today+86400000)date=Date.UTC(part("year")-1,Number(match[1])-1,Number(match[2]));
  }
  return Math.max(0,Math.floor((today-date)/86400000));
}
const DAILY_CHANNELS=new Set(["游戏","游戏开发","AI","艺术"]);
export function candidateReason(post,account,channel="") {
  if(!post)return "原帖未加载";
  const text=String(post.text||post.title||post.card_text||"").trim();
  if(post.promoted)return "推广内容";
  if(post.author_handle&&post.author_handle.toLowerCase()===account.handle?.toLowerCase())return "自己的帖子";
  if(post.author_id&&post.author_id===account.account_id)return "自己的帖子";
  const daily=DAILY_CHANNELS.has(channel);
  if(Array.from(text.replace(/\s/g,"")).length<(daily?4:22))return "正文信息不足";
  if(!daily&&!TOPIC.test(text))return "主题不相关";
  if(SPAM.test(text))return "引流或不适合互动的内容";
  if(post.published_at&&Date.parse(post.published_at)<Date.now()-7*86400000)return "帖子超过 7 天";
  const age=visibleAgeDays(post.published_label,post.observed_at);
  if(age!==null&&age>7)return "帖子超过 7 天";
  return null;
}
function distinct(posts) {
  const seen=new Set();return posts.filter(p=>{const k=p.platform+":"+p.source_id;if(seen.has(k))return false;seen.add(k);return true;});
}
function balanced(posts) {
  const groups=new Map();
  for(const post of posts){const key=post.discovery_channel||"来源";if(!groups.has(key))groups.set(key,[]);groups.get(key).push(post);}
  const out=[],lists=[...groups.values()];
  for(let i=0;i<Math.max(0,...lists.map(a=>a.length));i++)for(const list of lists)if(list[i])out.push(list[i]);
  return distinct(out);
}
function emit(stage,data={}) {console.log("COMMENT_EVENT "+JSON.stringify({stage,...data}));}
async function discoverX(page,config,account,coverage) {
  const before=await inspectX(page);guardXNavigation(before);
  await page.goto("https://x.com/home",{timeout:45000});
  account=await verifyXAccount(page,account);
  const requested=(config.channels||["游戏开发","AI","艺术"]).map(c=>c==="游戏开发"?"游戏":c).filter(c=>["游戏","AI","艺术"].includes(c));
  const excluded=new Set((Array.isArray(config.excluded_sources)?config.excluded_sources:[]).map(v=>xIdentity(v)?.source_id).filter(Boolean));
  const discovered=[],perChannel=Math.max(3,Math.ceil(config.limit_per_platform/Math.max(1,requested.length)));
  const rounds=Math.min(12,Math.max(3,Math.ceil(perChannel/4)+2));
  for(const channel of [...new Set(requested)]) {
    const tab=await page.evaluate(name=>[...document.querySelectorAll('[role="tab"]')].filter(e=>e.innerText?.trim()===name).map(e=>({selected:e.getAttribute("aria-selected")==="true"})),channel);
    if(tab.length!==1){coverage.push({platform:"x",channel,state:"unavailable",discovered:0});continue;}
    const previous=(await inspectX(page)).posts.map(p=>p.source_id).join(",");
    if(!tab[0].selected) {
      await page.click('loc=role:tab[name="'+channel+'"]',{label:"读取"+channel+"频道"});
      await page.waitForFunction(({name,previous})=>{
        const tab=[...document.querySelectorAll('[role="tab"]')].find(e=>e.innerText?.trim()===name);
        const ids=[...document.querySelectorAll('article[data-testid="tweet"] a[href*="/status/"] time')].map(t=>/\/status\/(\d+)/.exec(t.closest("a")?.getAttribute("href")||"")?.[1]||"").join(",");
        return tab?.getAttribute("aria-selected")==="true"&&ids&&ids!==previous;
      },{name:channel,previous},{timeout:16000}).catch(()=>{});
    }
    const found=new Map();
    let stalled=0;
    for(let round=0;round<rounds;round++) {
      const view=await inspectX(page);verifyXSnapshot(view,account);
      const previousSize=found.size;
      for(const post of view.posts)if(!excluded.has(post.source_id)&&!candidateReason(post,account,channel))found.set(post.source_id,{...post,platform:"x",discovery_channel:channel});
      stalled=found.size===previousSize?stalled+1:0;
      if(found.size>=perChannel+2||stalled>=2)break;
      const rect=await page.evaluate(()=>{const e=document.querySelector("main");const r=e?.getBoundingClientRect();return r?{x:r.x+Math.min(r.width/2,400),y:Math.min(r.y+500,innerHeight-100)}:null;});
      if(!rect)break;
      await page.mouse.move(rect.x,rect.y,{label:"浏览频道讨论"});
      await page.mouse.wheel(0,750,{label:"浏览频道讨论"});
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    }
    coverage.push({platform:"x",channel,state:"read",discovered:found.size});
    discovered.push(...[...found.values()].slice(0,perChannel+2));
  }
  const seeds=Array.isArray(config.seeds)?config.seeds:[];
  for(const seed of seeds.slice(0,12)) {
    const id=xIdentity(typeof seed==="string"?seed:seed.source_url||seed.url||"");
    if(id&&!excluded.has(id.source_id))discovered.push({...id,platform:"x",discovery_channel:"选题来源",seed:true});
  }
  return {account,discovered:balanced(discovered).slice(0,config.limit_per_platform*2)};
}
async function collectX(ctx,config,account,coverage,warnings) {
  const page=await platformPage(ctx,"x"),found=await discoverX(page,config,account,coverage),posts=[];
  account=found.account;
  for(const candidate of found.discovered) {
    if(posts.length>=config.limit_per_platform)break;
    emit("reading",{platform:"x",completed:posts.length,target:config.limit_per_platform});
    try {
      const view=await openXSource(page,candidate.source_url);
      account=verifyXSnapshot(view,account);
      const original=view.posts.find(p=>p.source_id===candidate.source_id);
      const reason=candidateReason(original,account,candidate.discovery_channel);
      if(reason)continue;
      const context=view.posts.filter(p=>p.source_id!==original.source_id&&!p.promoted).slice(0,config.max_context)
        .map(p=>({author:p.author,author_handle:p.author_handle,text:p.text,source_url:p.source_url,published_at:p.published_at,relation:"visible_conversation"}));
      const post=normalizeXPost(original,account,context);post.discovery_channel=candidate.discovery_channel;
      posts.push(post);
      await writeJson(path.join(config.output_dir,"evidence-x-"+candidate.source_id+".json"),view);
    }catch(e) {
      if(e.needs_user_action||/ACCOUNT|LOGIN|VERIFICATION|USER|SPACE/.test(e.code||"")){
        warnings.push("X："+e.message);
        coverage.push({platform:"x",state:"blocked",reason:e.message});
        return {account,posts,blocked:true};
      }
      warnings.push("X "+candidate.source_id+"："+e.message);
    }
  }
  await rememberBinding(config,account);
  return {account,posts};
}
async function collectXhs(ctx,config,account,coverage,warnings) {
  const page=await platformPage(ctx,"xhs"),before=await inspectXhs(page);guardXhsNavigation(before);
  await page.goto("https://www.xiaohongshu.com/explore",{timeout:45000});
  account=await verifyXhsAccount(page,account);
  const queries=(config.channels||["游戏开发","AI","艺术"]).map(c=>({"游戏开发":"独立游戏开发","游戏":"独立游戏开发","AI":"AI 工具","艺术":"AI 绘画 提示词"}[c])).filter(Boolean);
  const discovered=[],perChannel=Math.max(4,Math.ceil(config.limit_per_platform/Math.max(1,queries.length)));
  for(const query of [...new Set(queries)]) {
    emit("searching",{platform:"xhs",channel:query});
    const cards=await xhsSearch(page,query);
    account=verifyXhsSnapshot(await inspectXhs(page),account);
    const filtered=cards.filter(p=>!SPAM.test(p.title+" "+p.card_text)&&TOPIC.test(p.title+" "+p.card_text)).slice(0,perChannel+2);
    coverage.push({platform:"xhs",channel:query,state:"read",discovered:filtered.length});
    discovered.push(...filtered.map(p=>({...p,platform:"xhs",discovery_channel:query})));
  }
  const posts=[];
  for(const candidate of balanced(discovered)) {
    if(posts.length>=config.limit_per_platform)break;
    emit("reading",{platform:"xhs",completed:posts.length,target:config.limit_per_platform});
    try {
      const identity=xhsIdentity(candidate.source_url);if(!identity)continue;
      const view=await openXhsSource(page,identity.source_url);account=verifyXhsSnapshot(view,account);
      const reason=candidateReason(view.post,account);if(reason)continue;
      const post=normalizeXhsPost(view.post,account,view.comments.slice(0,config.max_context));post.discovery_channel=candidate.discovery_channel;
      posts.push(post);
      await writeJson(path.join(config.output_dir,"evidence-xhs-"+candidate.source_id+".json"),view);
    }catch(e) {
      if(e.needs_user_action)throw e;
      warnings.push("小红书 "+candidate.source_id+"："+e.message);
    }
  }
  await rememberBinding(config,account);
  return {account,posts};
}
export async function collectComments(request={}) {
  if(request.action&&request.action!=="collect")throw fail("COMMENT_ACTION_INVALID","Collection is read-only.");
  const config=validateConfig(request);
  const platforms=request.platforms||["x"];
  if(!Array.isArray(platforms)||platforms.length!==1||platforms[0]!=="x")
    throw fail("COMMENT_ACTION_INVALID","Only X supports automatic interaction discovery.");
  const bindings=await loadBindings(config,platforms);
  if(!Object.keys(bindings).length)throw fail("COMMENT_ACCOUNT_NOT_BOUND","尚未验证评论账户。");
  const ctx=await acquireCommentSpace(config,bindings);
  const output={version:1,accounts:{},posts:[],coverage:[],warnings:[],blocked_platforms:[],collection:{job_id:config.job_id,workspace_owner_id:config.workspace_owner_id,space_id:ctx.workspace.space_id,started_at:now()}};
  for(const platform of platforms) {
    if(!bindings[platform]){output.blocked_platforms.push(platform);output.warnings.push(platform+" 尚未绑定已验证账户。");continue;}
    try {
      const value=await (platform==="x"?collectX:collectXhs)(ctx,config,bindings[platform],output.coverage,output.warnings);
      output.accounts[platform]=value.account;output.posts.push(...value.posts);
      if(value.blocked)output.blocked_platforms.push(platform);
    }catch(e) {
      output.warnings.push(platform+"："+e.message);
      output.coverage.push({platform,state:"blocked",reason:e.message});
      if(e.needs_user_action||/ACCOUNT|LOGIN|VERIFICATION|USER|SPACE/.test(e.code||""))output.blocked_platforms.push(platform);
      else output.warnings.push(platform+" 读取未完成，已有草稿候选保留。");
    }
  }
  output.posts=distinct(output.posts);output.collection.completed_at=now();
  output.needs_user_action=output.blocked_platforms.length>0;
  await writeJson(path.join(config.output_dir,"collection-raw.json"),output);
  await saveWorkspace(ctx,{state:output.needs_user_action?"blocked":"collected",needs_user_action:output.needs_user_action,collection_output:path.join(config.output_dir,"collection-raw.json")});
  if(output.needs_user_action)await handoffCommentSpace(ctx,new Error(output.warnings.join("\n")));
  emit("collected",{posts:output.posts.length,blocked_platforms:output.blocked_platforms});
  return output;
}
