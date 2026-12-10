/**
 * Read-only X analytics collector for the documented Ego browser runtime.
 *
 * The worker runs collectAnalytics(request) in an Ego nodejs launcher. After
 * validating the saved snapshot in a separate process, it runs
 * finishAnalyticsSpace(request) in a final launcher. Failed/handed-off Spaces
 * remain owned by this job and are reused; no new Space bypasses a blocker.
 */
import * as fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseCsv, normalizeHandle, normalizeExports, xPostIdentity,
  OVERVIEW_URL, CONTENT_URL,
} from "./analytics_csv.mjs";
import { verifiedClassifications, detailPlan, updateEvidenceCache } from "./analytics_cache.mjs";

const OWNER = "x-picks-analytics/v1";
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRIVATE_ROOT = path.resolve(PROJECT_ROOT, "..", "Temp", "x-picks-analytics");
const STAGES = {
  opening: "打开数据分析", account: "核对发布账号", overview: "读取账户汇总",
  content: "读取帖子指标", posts: "核对主帖范围", details: "核对发布时间",
  saving: "保存复盘数据", collected: "数据采集完成", blocked: "等待账号处理",
  failed: "采集未完成", closing: "关闭任务窗口", closed: "任务窗口已关闭",
};

function error(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}
function inside(parent, value) {
  const relative = path.relative(parent, value);
  return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative));
}
function configFor(request = {}) {
  const expected_handle = normalizeHandle(request.expected_handle);
  if (Number(request.window_days ?? 28) !== 28) throw error("ANALYTICS_RANGE_UNSUPPORTED", "The verified X export workflow currently supports 28 days.");
  for (const key of ["output_dir", "output_file", "workspace_file"]) {
    if (!request[key] || !path.isAbsolute(request[key]) || !inside(PRIVATE_ROOT, path.resolve(request[key]))) {
      throw error("ANALYTICS_PRIVATE_PATH_REQUIRED", key + " must be an absolute path in the private analytics directory outside the public repository.");
    }
  }
  const job_id = String(request.job_id || path.basename(request.output_dir));
  if (!/^[a-zA-Z0-9_.-]{1,120}$/.test(job_id)) throw error("ANALYTICS_JOB_ID_INVALID", "Invalid analytics job ID.");
  return {
    ...request, expected_handle, job_id, window_days: 28,
    max_posts: Math.max(1, Math.min(1000, Number(request.max_posts) || 300)),
    max_details: Math.max(0, Math.min(48, Number(request.max_details ?? 24))),
    timeout_ms: Math.max(60000, Math.min(15 * 60000, Number(request.timeout_ms) || 8 * 60000)),
    known_posts: Array.isArray(request.known_posts) ? request.known_posts : [],
    output_dir:path.resolve(request.output_dir),
    output_file:path.resolve(request.output_file),
    workspace_file:path.resolve(request.workspace_file),
  };
}
async function readJson(filename) {
  try { return JSON.parse(await fs.readFile(filename, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
}
async function writeJson(filename, value) {
  await fs.mkdir(path.dirname(filename), {recursive:true});
  const temporary = filename + "." + process.pid + "." + Date.now() + ".tmp";
  await fs.writeFile(temporary, JSON.stringify(value, null, 2) + "\n", "utf8");
  await fs.rename(temporary, filename);
}
function emit(stage, data = {}) {
  console.log("ANALYTICS_EVENT " + JSON.stringify({stage,message:STAGES[stage] || stage,...data}));
}
function runtimeRequired() {
  if (typeof globalThis.taskSpace !== "function" || typeof globalThis.listTaskSpaces !== "function") {
    throw error("ANALYTICS_EGO_REQUIRED", "Run this collector using ego-browser nodejs.");
  }
}
function assertOwned(workspace, config) {
  if (!workspace || workspace.owner !== OWNER || workspace.job_id !== config.job_id ||
      workspace.expected_handle !== config.expected_handle || !Number.isInteger(Number(workspace.space_id))) {
    throw error("ANALYTICS_SPACE_OWNER_MISMATCH", "The saved Space does not belong to this analytics job.");
  }
}
function bindingPath(config) { return path.join(PRIVATE_ROOT,"account-bindings",config.expected_handle+".json"); }
function cachePath(config) { return path.join(PRIVATE_ROOT,"evidence-cache",config.expected_handle+".json"); }
async function readBinding(config) {
  const binding=await readJson(bindingPath(config));
  if(binding && (binding.owner!==OWNER || binding.handle!==config.expected_handle || !binding.profile_id || !binding.verified_at)){
    throw error("ANALYTICS_PROFILE_BINDING_INVALID","The private account/profile binding is invalid.");
  }
  if(binding && config.profile_id && binding.profile_id!==config.profile_id){
    throw error("ANALYTICS_PROFILE_BINDING_MISMATCH","The requested browser profile conflicts with the verified account binding.");
  }
  return binding;
}
async function rememberVerifiedProfile(config,task) {
  const entry=(await globalThis.listTaskSpaces()).find(s=>Number(s.id)===Number(task.spaceId));
  if(!entry || entry.ownership!=="agent" || !entry.profileId)throw error("ANALYTICS_PROFILE_UNAVAILABLE","Cannot bind an unowned or unknown browser profile.");
  const existing=await readBinding(config);
  if(existing && existing.profile_id!==entry.profileId)throw error("ANALYTICS_PROFILE_BINDING_MISMATCH","The verified Space profile differs from the saved account binding.");
  const binding={version:1,owner:OWNER,handle:config.expected_handle,profile_id:entry.profileId,
    profile_name:entry.profileName||null,verified_space_id:Number(task.spaceId),verified_at:new Date().toISOString(),
    verification:"Visible X profile link and current account menu both matched the expected handle."};
  await writeJson(bindingPath(config),binding);
  return binding;
}
async function acquire(config) {
  runtimeRequired();
  const binding=await readBinding(config);
  let workspace = await readJson(config.workspace_file), task;
  if (workspace) {
    assertOwned(workspace,config);
    const entry = (await globalThis.listTaskSpaces()).find(s => Number(s.id) === Number(workspace.space_id));
    if (!entry) {
      if (!["closed","collected"].includes(workspace.state)) {
        throw error("ANALYTICS_SPACE_MISSING", "The existing analytics Space was closed before collection finished. Retry requires reviewing this saved job.", {space_id:workspace.space_id});
      }
      throw error("ANALYTICS_JOB_ALREADY_FINISHED", "This collection job has already finished. Start a new review.");
    }
    if(binding && entry.profileId!==binding.profile_id){
      throw error("ANALYTICS_PROFILE_BINDING_MISMATCH","This old attempt opened in a different browser profile. It was preserved and no account was switched.",{space_id:workspace.space_id});
    }
    if (entry.ownership === "agentDelegatedToUser") {
      if (!config.resume_user_confirmed) throw error("ANALYTICS_USER_ACTION_REQUIRED", "Finish the requested login/account step in the existing Space, then use Retry.", {space_id:workspace.space_id});
      task = await globalThis.takeOverTaskSpace(Number(workspace.space_id));
    } else if (entry.ownership === "user") {
      throw error("ANALYTICS_SPACE_USER_OWNED", "The analytics Space is now controlled by the user. It was not automatically reclaimed.", {space_id:workspace.space_id});
    } else task = await globalThis.taskSpace(Number(workspace.space_id));
  } else {
    if(!binding)throw error("ANALYTICS_PROFILE_NOT_BOUND","Bind the already verified publishing account before starting an automatic review. No arbitrary foreground browser profile was selected.");
    const name = "发布效果复盘 " + config.job_id.slice(-28);
    task = await globalThis.taskSpace(name,{profileId:binding.profile_id});
    workspace = {version:1,owner:OWNER,job_id:config.job_id,expected_handle:config.expected_handle,
      space_id:Number(task.spaceId),profile_id:binding.profile_id,name:task.name || name,created_at:new Date().toISOString(),state:"opening"};
    await writeJson(config.workspace_file,workspace);
  }
  const pages = await task.pages();
  let page = pages.find(p=>p.label === workspace.page_label) || pages[0];
  if (!page) {
    const tabs = await task.tabs();
    const delegated = tabs.find(t=>t.openedBy !== "unknown");
    if (!delegated) throw error("ANALYTICS_MANAGED_PAGE_MISSING", "The analytics job has no managed page; user tabs were left untouched.");
    page = await task.adopt(delegated.page);
  }
  workspace.page_label=page.label;
  workspace.state="collecting";workspace.updated_at=new Date().toISOString();
  await writeJson(config.workspace_file,workspace);
  return {task,page,workspace};
}
async function accountEvidence(page) {
  return page.evaluate(() => {
    const profile=document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    const account=document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
    const main=document.querySelector("main");
    return {url:location.href,profile_href:profile?.getAttribute("href") || null,
      account_text:account?.innerText || null,
      login_page:/\/(?:i\/flow\/login|i\/jf\/onboarding\/web|login|account\/access)(?:\/|\?|$)/.test(location.pathname),
      main_text:(main?.innerText || "").slice(0,1200),observed_at:new Date().toISOString()};
  });
}
function verifiedAccount(evidence, handle) {
  const profile = /^\/([a-zA-Z0-9_]{1,15})\/?$/.exec(evidence.profile_href || "")?.[1]?.toLowerCase();
  const handles = (evidence.account_text || "").match(/@[a-zA-Z0-9_]{1,15}\b/g) || [];
  return profile === handle && handles.some(x=>x.slice(1).toLowerCase() === handle);
}
async function confirmAccount(page, config, rawDir, suffix) {
  await page.waitForFunction(() =>
    document.querySelector('a[data-testid="AppTabBar_Profile_Link"]') ||
    /\/(?:i\/flow\/login|i\/jf\/onboarding\/web|login|account\/access)/.test(location.pathname), undefined,{timeout:20000}).catch(()=>{});
  const evidence=await accountEvidence(page);
  await writeJson(path.join(rawDir,"account-"+suffix+".json"),evidence);
  if (!verifiedAccount(evidence,config.expected_handle)) {
    throw error(evidence.login_page || !evidence.profile_href ? "ANALYTICS_LOGIN_REQUIRED" : "ANALYTICS_ACCOUNT_MISMATCH",
      evidence.profile_href ? "The active X account is not @"+config.expected_handle+". Switch to the intended account in this Space, then Retry." :
      "X requires sign-in or verification in this Space before the private analytics can be read.", {needs_user_action:true});
  }
}
async function saveSnapshot(page, filename) {
  const result=await page.snapshot();
  await fs.writeFile(filename,typeof result === "string" ? result : JSON.stringify(result,null,2),"utf8");
}
async function selectFourWeeks(page, isContent = false) {
  await page.waitForSelector('loc=css:button[aria-label="Download CSV"]',{state:"visible",timeout:25000});
  await page.click('loc=role:button[name="4W"]',{label:"查看近四周数据"});
  await page.waitForFunction(isContent => {
    const button=[...document.querySelectorAll("button")].find(b=>b.textContent?.trim()==="4W");
    const selected=button?.className?.split(/\s+/).includes("bg-btn-primary");
    return selected && (!isContent || new URL(location.href).searchParams.get("days")==="28");
  },isContent,{timeout:20000});
}
async function downloadCsv(page, filename) {
  const promise=page.waitForEvent("download",{timeout:30000});
  await page.click('loc=css:button[aria-label="Download CSV"]',{label:"保存官方分析数据"});
  const download=await promise;
  await download.saveAs(filename);
  return {file:filename,suggested_filename:download.suggestedFilename(),observed_at:new Date().toISOString()};
}
async function observeMainPosts(page, config, check) {
  const seen=new Map();
  let atEnd=0,unchanged=0,previous="",complete=false,scroll=null;
  const maximumRounds=Math.min(150,Math.ceil(config.max_posts/4)+30);
  for(let round=0;round<maximumRounds;round++){
    await check();
    const view=await page.evaluate(()=>{
      const links=[...document.querySelectorAll('a[href*="/i/account_analytics/content/"]')];
      const rows=links.map(a=>{
        const li=a.closest("li");
        return {id:/\/content\/(\d+)/.exec(a.href)?.[1],href:a.href,
          display:a.getAttribute("aria-label"),
          images:[...(li?.querySelectorAll("img") || [])].map(e=>({src:e.currentSrc||e.src,alt:e.alt}))};
      }).filter(r=>r.id);
      const box=links[0]?.closest("li")?.parentElement?.parentElement,rect=box?.getBoundingClientRect();
      return {rows,url:location.href,
        scroll:box ? {top:box.scrollTop,height:box.clientHeight,total:box.scrollHeight,x:rect.x+rect.width/2,y:rect.y+Math.min(rect.height/2,300)} : null};
    });
    for(const row of view.rows)seen.set(row.id,row);
    scroll=view.scroll;
    if(!scroll){
      if(seen.size===0)throw error("ANALYTICS_POSTS_LIST_UNAVAILABLE","The Posts list was not visible. Its unknown CSV rows were not treated as main posts.");
      break;
    }
    if(scroll.top+scroll.height>=scroll.total-4){if(++atEnd>=2){complete=true;break;}}else atEnd=0;
    if(seen.size>=config.max_posts)break;
    const signature=String(scroll.top)+":"+seen.size;
    unchanged=signature===previous ? unchanged+1 : 0;previous=signature;
    if(unchanged>=3)break;
    await page.mouse.move(scroll.x,scroll.y,{label:"浏览已发布主帖"});
    await page.mouse.wheel(0,Math.max(600,scroll.height*.8),{label:"浏览已发布主帖"});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  }
  return {rows:[...seen.values()].slice(0,config.max_posts),complete,scroll,source:await page.url(),observed_at:new Date().toISOString()};
}
async function observePostDetail(page, handle, id) {
  const url="https://x.com/"+handle+"/status/"+id;
  await page.goto(url,{timeout:25000});
  await page.waitForFunction(({handle,id})=>[...document.querySelectorAll("article")].some(article=>
    [...article.querySelectorAll('a[href*="/status/"]')].some(a=>{
      try {const p=new URL(a.href).pathname,c="/"+handle+"/status/"+id;return p===c || p===c+"/history";} catch {return false;}
    })),{handle,id},{timeout:15000});
  return page.evaluate(({handle,id})=>{
    const canonical="/"+handle+"/status/"+id;
    const articles=[...document.querySelectorAll("article")];
    const article=articles.find(a=>[...a.querySelectorAll('a[href*="/status/"]')].some(e=>{
      const p=new URL(e.href).pathname;return p===canonical || p===canonical+"/history";
    }));
    if(!article)return {id,url:location.href,error:"Expected author post was not visible",observed_at:new Date().toISOString()};
    const links=[...article.querySelectorAll('a[href*="/status/"]')].map(a=>({href:a.href,text:a.textContent,datetime:a.querySelector("time")?.dateTime||null}));
    const timestamp=links.find(a=>new URL(a.href).pathname===canonical && a.datetime);
    const visibleText=article.innerText;
    return {id,url:location.href,author:handle,observed_at:new Date().toISOString(),
      text:article.querySelector('[data-testid="tweetText"]')?.innerText || null,
      published_at:timestamp?.datetime || null,published_at_source:timestamp ? "platform":"unknown",
      timestamp_url:timestamp?.href || null,links,
      // "Quote"/"引用" is visible site text. A timestamp inside the quoted post is excluded above.
      kind:/(?:^|\n)(?:引用|Quote)(?:\n|$)/.test(visibleText) ? "quote" : "post",
      images:[...article.querySelectorAll("img")].map(e=>({src:e.currentSrc||e.src,alt:e.alt})),
      videos:[...article.querySelectorAll("video")].map(e=>({poster:e.poster})),
      visible_text:visibleText};
  },{handle,id});
}

export async function collectAnalytics(request) {
  const config=configFor(request);
  await fs.mkdir(config.output_dir,{recursive:true});
  const attempt=new Date().toISOString().replace(/[:.]/g,"-");
  const rawDir=path.join(config.output_dir,"raw-"+attempt);
  await fs.mkdir(rawDir,{recursive:true});
  let owned,stage="opening";
  const began=Date.now();
  const check=async()=>{
    if(Date.now()-began>config.timeout_ms)throw error("ANALYTICS_TIMEOUT","The bounded collection time was reached. Existing evidence and the same Space were preserved.");
    if(config.cancel_file){
      try {await fs.access(config.cancel_file);throw error("ANALYTICS_CANCELLED","Collection was cancelled.");}
      catch(e){if(e.code!=="ENOENT")throw e;}
    }
  };
  const step=async(value)=>{
    await check();stage=value;emit(stage);
    if(owned){
      owned.workspace.stage=stage;owned.workspace.updated_at=new Date().toISOString();
      await writeJson(config.workspace_file,owned.workspace);
    }
  };
  try {
    emit("opening");
    owned=await acquire(config);
    const {task,page,workspace}=owned;
    await step("account");
    await page.goto(OVERVIEW_URL,{timeout:30000});
    await confirmAccount(page,config,rawDir,"start");
    const profileBinding=await rememberVerifiedProfile(config,task);
    workspace.profile_id=profileBinding.profile_id;
    await writeJson(config.workspace_file,workspace);
    await saveSnapshot(page,path.join(rawDir,"overview-before.txt"));
    await step("overview");
    await selectFourWeeks(page);
    const verifiedOnly=await page.evaluate(()=>document.querySelector('button[aria-label="Verified only"]')?.getAttribute("aria-pressed"));
    if(verifiedOnly==="true"){
      await page.click('loc=css:button[aria-label="Verified only"]',{label:"查看全部账户数据"});
      await page.waitForFunction(()=>document.querySelector('button[aria-label="Verified only"]')?.getAttribute("aria-pressed")==="false",undefined,{timeout:15000});
    }
    const overview=await downloadCsv(page,path.join(rawDir,"overview.csv"));
    const overviewCsv=await fs.readFile(overview.file,"utf8");
    if(parseCsv(overviewCsv).length!==28)throw error("ANALYTICS_RANGE_MISMATCH","The official overview export did not contain 28 daily rows; a shorter range was not silently accepted.");
    await step("content");
    await page.goto(CONTENT_URL,{timeout:30000});
    await confirmAccount(page,config,rawDir,"content");
    await selectFourWeeks(page,true);
    await page.waitForFunction(()=>document.querySelector('a[href*="/i/account_analytics/content/"]'),undefined,{timeout:25000});
    await saveSnapshot(page,path.join(rawDir,"content-before.txt"));
    const posts=await downloadCsv(page,path.join(rawDir,"posts.csv"));
    const postsCsv=await fs.readFile(posts.file,"utf8");
    await step("posts");
    const observed=await observeMainPosts(page,config,check);
    await writeJson(path.join(rawDir,"posts-visible.json"),observed);
    await confirmAccount(page,config,rawDir,"after-list");
    await step("details");
    const previousCache=await readJson(cachePath(config));
    const cache=previousCache?.owner===OWNER && previousCache.handle===config.expected_handle ? previousCache : {posts:{}};
    const csvRows=parseCsv(postsCsv);
    const classification=verifiedClassifications(csvRows,Array.isArray(config.verified_classification)?config.verified_classification:[],cache);
    const base=normalizeExports({overviewCsv,postsCsv,visibleRows:observed.rows,expectedHandle:config.expected_handle,
      knownPosts:config.known_posts,classification,maxPosts:config.max_posts,listComplete:observed.complete,listSource:observed.source});
    const plan=detailPlan(base.posts,cache,config.max_details);
    const requestedIds=plan.selected;
    const details=[...plan.cached],unavailable=[];
    for(const id of requestedIds){
      await check();
      try {details.push(await observePostDetail(page,config.expected_handle,id));}
      catch(e){
        if(/USER|CONTROL|SPACE_INACTIVE|SPACE_UNASSIGNED/.test(String(e.code || e.message)))throw e;
        unavailable.push({url:"https://x.com/"+config.expected_handle+"/status/"+id,reason:"Exact public timestamp unavailable: "+String(e.message).slice(0,180)});
      }
    }
    await writeJson(path.join(rawDir,"post-details.json"),details);
    await step("saving");
    const collection=normalizeExports({
      overviewCsv,postsCsv,visibleRows:observed.rows,expectedHandle:config.expected_handle,collectedAt:new Date().toISOString(),
      knownPosts:config.known_posts,postDetails:details,
      classification,
      maxPosts:config.max_posts,listComplete:observed.complete,listSource:observed.source,
      observations:{overview:overview.observed_at,posts:posts.observed_at,list:observed.observed_at},unavailable,
    });
    collection.coverage.cached_exact_timestamps=plan.cached.length;
    collection.coverage.new_detail_requests=requestedIds.length;
    collection.coverage.detail_sampling="Uniform across chronological verified technical posts, independent of engagement metrics.";
    collection.collection={job_id:config.job_id,space_id:workspace.space_id,profile_id:workspace.profile_id,raw_directory:rawDir,
      artifacts:{overview:overview.file,posts:posts.file,main_posts:path.join(rawDir,"posts-visible.json"),details:path.join(rawDir,"post-details.json")},
      account_verified:true,account_observed_at:new Date().toISOString()};
    await writeJson(cachePath(config),updateEvidenceCache(cache,collection,csvRows,classification));
    await writeJson(path.join(rawDir,"snapshot.json"),collection);
    await writeJson(config.output_file,collection);
    workspace.state="collected";workspace.stage="collected";workspace.output_file=config.output_file;
    workspace.updated_at=new Date().toISOString();workspace.last_error=null;
    await writeJson(config.workspace_file,workspace);
    emit("collected",{output_file:config.output_file,posts:collection.posts.length,space_id:workspace.space_id,
      main_post_list_complete:collection.coverage.main_post_list_complete});
    return collection;
  } catch(e) {
    const blocked=Boolean(e.needs_user_action) || /(?:USER_ACTION|ACCOUNT_MISMATCH|LOGIN_REQUIRED|SPACE_USER_OWNED|CONTROL|SPACE_INACTIVE|SPACE_UNASSIGNED)/.test(String(e.code || ""));
    const failure={version:1,job_id:config.job_id,stage,state:blocked ? "blocked":"failed",code:e.code || "ANALYTICS_COLLECTION_FAILED",
      message:String(e.message).slice(0,600),observed_at:new Date().toISOString(),space_id:owned?.workspace.space_id ?? e.space_id ?? null};
    if(owned){
      try {await saveSnapshot(owned.page,path.join(rawDir,"failure-page.txt"));} catch {}
      if(e.needs_user_action){try {await owned.task.handOff();failure.handed_off=true;}catch(handoffError){failure.handoff_error=String(handoffError.message).slice(0,200);}}
      owned.workspace.state=failure.state;owned.workspace.stage=stage;owned.workspace.last_error=failure;owned.workspace.updated_at=failure.observed_at;
      await writeJson(config.workspace_file,owned.workspace);
    }
    await writeJson(path.join(rawDir,"failure.json"),failure);
    emit(failure.state,{...failure,failed_stage:stage,stage:failure.state});
    throw Object.assign(e,{analytics_failure:failure});
  }
}

export async function finishAnalyticsSpace(request) {
  const config=configFor(request);
  runtimeRequired();
  const workspace=await readJson(config.workspace_file);
  assertOwned(workspace,config);
  if(workspace.state==="closed")return {closed:true,space_id:workspace.space_id};
  if(workspace.state!=="collected")throw error("ANALYTICS_SPACE_NOT_COMPLETE","A failed or handed-off collection Space must be preserved.");
  const snapshot=await readJson(config.output_file);
  if(!snapshot || snapshot.version!==1 || normalizeHandle(snapshot.account?.handle)!==config.expected_handle ||
      snapshot.collection?.job_id!==config.job_id)throw error("ANALYTICS_SNAPSHOT_INVALID","The saved collection has not been verified for this job.");
  const entry=(await globalThis.listTaskSpaces()).find(s=>Number(s.id)===Number(workspace.space_id));
  if(entry){
    if(entry.ownership!=="agent")throw error("ANALYTICS_SPACE_NOT_AGENT_OWNED","The Space is currently controlled by the user and was left open.");
    const task=await globalThis.taskSpace(Number(workspace.space_id));
    emit("closing",{space_id:workspace.space_id});
    await task.finish({keep:[]});
  }
  workspace.state="closed";workspace.stage="closed";workspace.closed_at=new Date().toISOString();
  await writeJson(config.workspace_file,workspace);
  emit("closed",{space_id:workspace.space_id});
  return {closed:true,space_id:workspace.space_id};
}

/** Register an existing owned job Space only after visible account verification. */
export async function bindAnalyticsAccount(request) {
  const config=configFor(request);runtimeRequired();
  const workspace=await readJson(config.workspace_file);assertOwned(workspace,config);
  const entry=(await globalThis.listTaskSpaces()).find(s=>Number(s.id)===Number(workspace.space_id));
  if(!entry || entry.ownership!=="agent")throw error("ANALYTICS_SPACE_NOT_AGENT_OWNED","Only the current owned verification Space can register an account.");
  const task=await globalThis.taskSpace(Number(workspace.space_id)),page=task.page(workspace.page_label||"p1");
  const evidenceDir=path.join(config.output_dir,"profile-verification");
  await fs.mkdir(evidenceDir,{recursive:true});
  await confirmAccount(page,config,evidenceDir,"binding");
  const binding=await rememberVerifiedProfile(config,task);
  workspace.profile_id=binding.profile_id;await writeJson(config.workspace_file,workspace);
  return binding;
}
