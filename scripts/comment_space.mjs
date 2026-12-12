/** Private, durable Space and account boundaries for comment workflows. */
import * as fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import {fileURLToPath} from "node:url";

export const OWNER = "x-picks-comments/v1";
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PRIVATE_ROOT = path.resolve(PROJECT_ROOT, "..", "Temp", "x-picks-comments");
export const now = () => new Date().toISOString();
export const fail = (code, message, extra={}) => Object.assign(new Error(message), {code,...extra});
export const plain = value => String(value ?? "").replace(/\r\n?/g,"\n").replace(/\u00a0/g," ").replace(/[\u200b\ufeff]/g,"").trim();
export function stableJson(value) {
  if(Array.isArray(value)) return "["+value.map(stableJson).join(",")+"]";
  if(value && typeof value==="object") return "{"+Object.keys(value).sort().map(k=>JSON.stringify(k)+":"+stableJson(value[k])).join(",")+"}";
  return JSON.stringify(value);
}
export const sha256 = value => crypto.createHash("sha256").update(String(value),"utf8").digest("hex");
export function approvalDigest(approval) { const {digest,...body}=approval; return sha256(stableJson(body)); }
export function inside(parent, value) {
  const r=path.relative(path.resolve(parent),path.resolve(value));
  return r==="" || (r!==".."&&!r.startsWith(".."+path.sep)&&!path.isAbsolute(r));
}
export function safePrivatePath(root,value,label) {
  if(typeof value!=="string" || !path.isAbsolute(value) || !inside(root,value) || inside(PROJECT_ROOT,value)) {
    throw fail("COMMENT_PRIVATE_PATH_REQUIRED",label+" must be inside the private comment root, outside the public repository.");
  }
  return path.resolve(value);
}
export function validateConfig(request={}) {
  const root=path.resolve(request.private_root || PRIVATE_ROOT);
  if(!path.isAbsolute(request.private_root || PRIVATE_ROOT)||inside(PROJECT_ROOT,root))throw fail("COMMENT_PRIVATE_ROOT_INVALID","Comment data must remain outside the public repository.");
  const job_id=String(request.job_id||""), owner_id=String(request.workspace_owner_id||job_id);
  if(!/^[a-zA-Z0-9_.-]{1,160}$/.test(job_id)||!/^[a-zA-Z0-9_.-]{1,160}$/.test(owner_id))throw fail("COMMENT_JOB_INVALID","Invalid private comment job identity.");
  const output_dir=safePrivatePath(root,request.output_dir||path.dirname(request.workspace_file||""),"output_dir");
  const workspace_file=safePrivatePath(root,request.workspace_file,"workspace_file");
  return {...request,private_root:root,job_id,workspace_owner_id:owner_id,output_dir,workspace_file,
    limit_per_platform:Math.max(1,Math.min(100,Math.floor(Number(request.limit_per_platform)||12))),
    max_context:Math.max(0,Math.min(6,Math.floor(Number(request.max_context)||3)))};
}
export async function readJson(filename) {
  try{return JSON.parse((await fs.readFile(filename,"utf8")).replace(/^\uFEFF/,""));}
  catch(e){if(e.code==="ENOENT")return null;throw e;}
}
export async function writeJson(filename,value) {
  await fs.mkdir(path.dirname(filename),{recursive:true});
  const tmp=filename+"."+process.pid+"."+Date.now()+".tmp";
  const handle=await fs.open(tmp,"wx");
  try{await handle.writeFile(JSON.stringify(value,null,2)+"\n","utf8");await handle.sync();}
  finally{await handle.close();}
  await fs.rename(tmp,filename);
}
export async function createMarker(filename,value) {
  await fs.mkdir(path.dirname(filename),{recursive:true});
  const h=await fs.open(filename,"wx");
  try{await h.writeFile(JSON.stringify(value,null,2)+"\n","utf8");await h.sync();}
  finally{await h.close();}
}
export function accountIdentity(account) {
  return [account?.platform||"",account?.account_id||"",account?.handle||"",account?.profile_id||""].map(String);
}
export function sameAccount(a,b) { return stableJson(accountIdentity(a))===stableJson(accountIdentity(b)); }
export async function loadBindings(config,platforms=["x","xhs"]) {
  const accounts={};
  for(const platform of platforms) {
    const record=await readJson(path.join(config.private_root,"account-bindings",platform+".json"));
    if(!record)continue;
    if(record.owner!==OWNER||record.platform!==platform||!record.account_id||!record.profile_id||!record.verified_at)throw fail("COMMENT_ACCOUNT_BINDING_INVALID","Private "+platform+" account binding is invalid.");
    const expected=config.expected_accounts?.[platform];
    if(expected&&!sameAccount(record,expected))throw fail("COMMENT_ACCOUNT_MISMATCH","The expected "+platform+" account differs from its verified private binding.",{platform,needs_user_action:true});
    accounts[platform]=record;
  }
  return accounts;
}
export async function rememberBinding(config,account) {
  const p=path.join(config.private_root,"account-bindings",account.platform+".json");
  const old=await readJson(p);
  if(!old||!sameAccount(old,account))throw fail("COMMENT_ACCOUNT_MISMATCH","Cannot replace a private comment account binding automatically.");
  await writeJson(p,{...old,...account,owner:OWNER});
}
export function assertWorkspace(workspace,config) {
  if(!workspace||workspace.owner!==OWNER||workspace.workspace_owner_id!==config.workspace_owner_id||!Number.isInteger(Number(workspace.space_id))) {
    throw fail("COMMENT_SPACE_OWNER_MISMATCH","This saved Space belongs to a different task.");
  }
}
// Chromium/Ego may open its configured New Tab page rather than about:blank.
export function isStartupTab(tab) {
  return tab?.openedBy === "agent" && tab.label === "p1" &&
    ["about:blank","chrome://newtab/","chrome://newtab"].includes(tab.url);
}
export async function acquireCommentSpace(config,bindings) {
  if(typeof globalThis.taskSpace!=="function"||typeof globalThis.listTaskSpaces!=="function")throw fail("COMMENT_EGO_REQUIRED","Use ego-browser nodejs for comment browser work.");
  const ids=[...new Set(Object.values(bindings).map(a=>a.profile_id))];
  if(ids.length!==1)throw fail("COMMENT_ACCOUNT_PROFILE_REQUIRED","Verified comment accounts must share one explicitly bound browser profile.");
  const profile_id=ids[0];
  let workspace=await readJson(config.workspace_file),task;
  if(workspace) {
    assertWorkspace(workspace,config);
    const entry=(await globalThis.listTaskSpaces()).find(s=>Number(s.id)===Number(workspace.space_id));
    if(!entry)throw fail("COMMENT_SPACE_MISSING","The saved comment Space is unavailable; this attempt was preserved.",{space_id:workspace.space_id});
    if(entry.profileId!==profile_id||workspace.profile_id!==profile_id)throw fail("COMMENT_ACCOUNT_PROFILE_MISMATCH","The saved Space does not use the bound comment profile.");
    if((workspace.name&&entry.name!==workspace.name)||entry.pinned===true||(entry.createdBy&&entry.createdBy!=="agent"))
      throw fail("COMMENT_SPACE_OWNER_MISMATCH","The saved Space identity has changed. It was left untouched.",{space_id:workspace.space_id,needs_user_action:true});
    if(entry.ownership==="agentDelegatedToUser") {
      if(!config.resume_user_confirmed)throw fail("COMMENT_USER_ACTION_REQUIRED","Complete the requested account step in the same Space and resume.",{space_id:workspace.space_id,needs_user_action:true});
      task=await globalThis.takeOverTaskSpace(Number(workspace.space_id));
    } else if(entry.ownership!=="agent")throw fail("COMMENT_SPACE_USER_OWNED","The user controls this Space. It was left untouched.",{space_id:workspace.space_id,needs_user_action:true});
    else task=await globalThis.taskSpace(Number(workspace.space_id));
  } else {
    const name="评论工作台 "+config.workspace_owner_id.slice(-26);
    task=await globalThis.taskSpace(name,{profileId:profile_id});
    workspace={version:1,owner:OWNER,workspace_owner_id:config.workspace_owner_id,space_id:Number(task.spaceId),profile_id,name:task.name||name,page_labels:{},managed_pages:[],initial_blank_labels:[],created_at:now(),state:"open",operations:{}};
    for(const initial of await task.tabs())if(isStartupTab(initial)) {
      workspace.initial_blank_labels.push(initial.label);workspace.managed_pages.push(initial.label);
    }
    await writeJson(config.workspace_file,workspace);
  }
  workspace.operations||={};workspace.page_labels||={};
  workspace.state="open";workspace.updated_at=now();
  await writeJson(config.workspace_file,workspace);
  return {task,workspace,config};
}
export async function platformPage(ctx,platform) {
  const pages=await ctx.task.pages(),saved=ctx.workspace.page_labels[platform];
  if(saved) {
    const page=pages.find(p=>p.label===saved);
    if(!page||page.openedBy!=="agent")throw fail("COMMENT_MANAGED_PAGE_MISSING","The saved comment tab is missing or user-owned; user tabs were not adopted.");
    return page;
  }
  const used=new Set(Object.values(ctx.workspace.page_labels));
  let page=null;
  // tabs() reports the browser's actual New Tab URL; page.url() can expose
  // the extension's internal URL for the same tab. Use native tab metadata.
  const tabs=await ctx.task.tabs();
  for(const candidate of pages) {
    if(used.has(candidate.label)||candidate.openedBy!=="agent"||!(ctx.workspace.initial_blank_labels||[]).includes(candidate.label))continue;
    const tab=tabs.find(t=>t.label===candidate.label);
    if(!isStartupTab(tab))continue;
    // Do not inspect or interact with the extension dashboard itself.
    if(tab.url!=="about:blank")await candidate.goto("about:blank");
    page=candidate;break;
  }
  if(!page)page=await ctx.task.newPage();
  ctx.workspace.page_labels[platform]=page.label;
  ctx.workspace.managed_pages=[...new Set([...(ctx.workspace.managed_pages||[]),page.label])];
  await writeJson(ctx.config.workspace_file,ctx.workspace);
  return page;
}
export async function saveWorkspace(ctx,patch={}) {
  Object.assign(ctx.workspace,patch,{updated_at:now()});
  await writeJson(ctx.config.workspace_file,ctx.workspace);
}
export async function handoffCommentSpace(ctx,error) {
  await saveWorkspace(ctx,{state:"blocked",needs_user_action:true,blocked_reason:error?.message||String(error)});
  const entry=(await globalThis.listTaskSpaces()).find(s=>Number(s.id)===Number(ctx.workspace.space_id));
  if(entry?.ownership==="agent")await ctx.task.handOff();
}
export async function finishCommentSpace(request={}) {
  const config=validateConfig(request),workspace=await readJson(config.workspace_file);
  assertWorkspace(workspace,config);
  if(workspace.state==="closed") {
    const present=(await globalThis.listTaskSpaces()).some(s=>Number(s.id)===Number(workspace.space_id));
    return {closed:!present,space_id:workspace.space_id,...(present?{reason:"工作区记录与浏览器状态不一致，已保留。"}:{})};
  }
  let unresolved=Object.values(workspace.operations||{}).some(o=>["uncertain","submitting"].includes(o.state));
  for(const operation of Object.values(workspace.operations||{}))if(operation.marker_file&&operation.state!=="sent") {
    const marker=await readJson(safePrivatePath(config.private_root,operation.marker_file,"marker_file"));
    if(marker&&marker.state!=="sent")unresolved=true;
  }
  if(unresolved)return {closed:false,reason:"评论结果仍待核验",space_id:workspace.space_id};
  if(!["completed","cancelled","collection_complete","collected"].includes(request.reason))return {closed:false,reason:"缺少已完成或取消的任务状态",space_id:workspace.space_id};
  const entry=(await globalThis.listTaskSpaces()).find(s=>Number(s.id)===Number(workspace.space_id));
  if(!entry) {
    await writeJson(config.workspace_file,{...workspace,state:"closed",needs_user_action:false,blocked_reason:null,closed_at:now()});
    return {closed:true,space_id:workspace.space_id};
  }
  if(workspace.state==="blocked"||workspace.needs_user_action)return {closed:false,reason:"任务仍需用户处理",space_id:workspace.space_id};
  if(entry.ownership!=="agent"||entry.profileId!==workspace.profile_id||
     (workspace.name&&entry.name!==workspace.name)||entry.pinned===true||
     (entry.createdBy&&entry.createdBy!=="agent"))return {closed:false,reason:"Space 由用户控制、已固定或归属不一致",space_id:workspace.space_id};
  const task=await globalThis.taskSpace(Number(workspace.space_id));
  const allowed=new Set([...Object.values(workspace.page_labels||{}),...(workspace.managed_pages||[]),...(workspace.initial_blank_labels||[]),...(workspace.auxiliary_pages||[])]);
  const tabs=await task.tabs();
  const platformLabels=new Set(Object.values(workspace.page_labels||{}));
  let preserve=tabs.some(t=>!t.label||!allowed.has(t.label)||t.openedBy!=="agent"||
    ((workspace.initial_blank_labels||[]).includes(t.label)&&!platformLabels.has(t.label)&&!isStartupTab(t)))
    ?"Space 中有用户新增或已导航的页面，已保留。":null;
  if(!preserve) {
    const pages=await task.pages();
    for(const [platform,label] of Object.entries(workspace.page_labels||{})) {
      const page=pages.find(p=>p.label===label);if(!page)continue;
      const url=await page.url(),host=new URL(url).hostname;
      if(!((platform==="x"&&host==="x.com")||(platform==="xhs"&&["www.xiaohongshu.com","xiaohongshu.com"].includes(host)))) {preserve="任务页已由用户导航到其他位置，已保留。";break;}
      const module=await import(platform==="x"?"./comment_x.mjs":"./comment_xhs.mjs");
      const view=await (platform==="x"?module.inspectX:module.inspectXhs)(page);
      if(view.composer?.text||view.composer?.attachments||view.composer?.dialog||view.composer?.reply_context) {preserve="页面有未发送或修改过的草稿，已保留。";break;}
    }
  }
  if(preserve) {
    await writeJson(config.workspace_file,{...workspace,state:"blocked",needs_user_action:true,blocked_reason:preserve,updated_at:now()});
    await task.handOff();
    return {closed:false,reason:preserve,space_id:workspace.space_id};
  }
  await task.finish({keep:[]});
  // Only persist "closed" after the browser index confirms the Space is gone.
  // Do not reclaim a remaining user-owned window or retry destructive operations.
  const deadline=Date.now()+2500;
  let remaining;
  do {
    remaining=(await globalThis.listTaskSpaces()).find(s=>Number(s.id)===Number(workspace.space_id));
    if(!remaining||Date.now()>=deadline)break;
    await new Promise(resolve=>setTimeout(resolve,150));
  }while(true);
  if(remaining) {
    const reason="任务结果已保存，但尚未确认 Space 已关闭。";
    await writeJson(config.workspace_file,{...workspace,state:"cleanup_pending",needs_user_action:false,blocked_reason:reason,updated_at:now()});
    return {closed:false,reason,space_id:workspace.space_id};
  }
  await writeJson(config.workspace_file,{...workspace,state:"closed",needs_user_action:false,blocked_reason:null,closed_at:now()});
  return {closed:true,space_id:workspace.space_id};
}
