/** Public entry point for private comment discovery, exact approved submissions and reconciliation. */
import path from "node:path";
import {countXText} from "../site/x-text.js";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {OWNER,PROJECT_ROOT,validateConfig,loadBindings,acquireCommentSpace,platformPage,readJson,writeJson,createMarker,safePrivatePath,
  sameAccount,approvalDigest,plain,fail,now,saveWorkspace,handoffCommentSpace} from "./comment_space.mjs";
import {inspectX,verifyXSnapshot,openXSource,prepareXComment,clearOwnXDraft,submitXComment,reconcileXComment,xIdentity} from "./comment_x.mjs";
import {inspectXhs,verifyXhsSnapshot,openXhsSource,prepareXhsComment,clearOwnXhsDraft,submitXhsComment,reconcileXhsComment,xhsIdentity} from "./comment_xhs.mjs";
export {collectComments} from "./comment_collect.mjs";
export {finishCommentSpace,approvalDigest} from "./comment_space.mjs";

const execFileAsync=promisify(execFile);
export function validateApproval(input) {
  if(!input||typeof input!=="object")throw fail("COMMENT_APPROVAL_REQUIRED","缺少已确认的评论快照。");
  const keys=["id","candidate_id","revision","platform","source_id","source_url","text","account","approved_at"];
  if(keys.some(k=>input[k]===undefined)||Object.keys(input).some(k=>!keys.includes(k)&&k!=="digest"))throw fail("COMMENT_APPROVAL_INVALID","评论审批快照字段不完整或出现未批准的字段。");
  if(!["x","xhs"].includes(input.platform)||!Number.isInteger(input.revision)||input.revision<1)throw fail("COMMENT_APPROVAL_INVALID","评论平台或修订号无效。");
  if(!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(input.id)||typeof input.candidate_id!=="string"||!input.candidate_id)throw fail("COMMENT_APPROVAL_INVALID","评论审批标识无效。");
  const target=(input.platform==="x"?xIdentity:xhsIdentity)(input.source_url);
  if(!target||target.source_id!==input.source_id)throw fail("COMMENT_TARGET_INVALID","评论原帖与已批准目标不一致。");
  if(typeof input.text!=="string"||!plain(input.text)||input.text.includes("\u0000")||(input.platform==="x"?!countXText(input.text).valid:[...input.text].length>500))throw fail("COMMENT_TEXT_INVALID","评论文本为空或超过平台长度范围。");
  if(!Number.isFinite(Date.parse(input.approved_at))||Date.parse(input.approved_at)>Date.now()+60000)throw fail("COMMENT_APPROVAL_INVALID","评论审批时间无效。");
  if(input.account?.platform!==input.platform||!input.account.account_id||!input.account.handle||!input.account.profile_id||!input.account.verified_at)throw fail("COMMENT_ACCOUNT_REQUIRED","评论缺少已核验的账户快照。");
  if(!/^[a-f0-9]{64}$/.test(input.digest||"")||input.digest!==approvalDigest(input))throw fail("COMMENT_APPROVAL_CHANGED","评论正文、目标或账户在批准后发生变化。");
  return input;
}
function samePath(a,b) {const left=path.resolve(a),right=path.resolve(b);return process.platform==="win32"?left.toLowerCase()===right.toLowerCase():left===right;}
export async function invokeSubmissionPermit(config,approval) {
  const permit=config.authorize_submission;
  if(!permit||!path.isAbsolute(permit.python||"")||!/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(path.basename(permit.python))||
      !samePath(permit.script||".",path.join(PROJECT_ROOT,"scripts","comment_control.py"))||
      !samePath(permit.root||".",config.private_root)||permit.job_id!==config.job_id||!/^[a-fA-F0-9]{32,128}$/.test(permit.token||"")) {
    throw fail("COMMENT_PERMIT_REQUIRED","缺少本机原子发送授权；没有点击发布。");
  }
  let stdout;
  try {
    ({stdout}=await execFileAsync(permit.python,["-B","-X","utf8",permit.script,"--root",permit.root,"--job",config.job_id,"--token",permit.token,"--digest",approval.digest],{encoding:"utf8",timeout:15000,maxBuffer:8192,windowsHide:true}));
  }catch{throw fail("COMMENT_PERMIT_UNAVAILABLE","本机发送授权未通过；没有点击发布。");}
  let value;try{value=JSON.parse(stdout);}catch{throw fail("COMMENT_PERMIT_INVALID","本机发送授权结果不可读；没有点击发布。");}
  if(value.allowed!==true)return {allowed:false,reason:String(value.reason||"任务已暂停或取消"),state:value.state||"cancelled"};
  if(value.approval_digest!==approval.digest)throw fail("COMMENT_PERMIT_MISMATCH","本机授权和已批准评论不一致；没有点击发布。");
  return {allowed:true,approval_digest:value.approval_digest};
}
function validateMarker(marker,config,approval) {
  if(!marker||marker.owner!==OWNER||marker.job_id!==config.job_id||marker.approval_digest!==approval.digest||marker.approval?.digest!==approval.digest||
    approvalDigest(marker.approval)!==approval.digest||!Array.isArray(marker.baseline_ids)||!marker.created_at)throw fail("COMMENT_MARKER_MISMATCH","现有发送凭据不属于这条已确认评论，已停止。");
}
function duplicateOwn(view,approval) {
  const rows=approval.platform==="x"?view.posts:view.comments;
  return (rows||[]).some(p=>(approval.platform==="x"?p.source_id!==approval.source_id&&p.author_handle?.toLowerCase()===approval.account.handle.toLowerCase():p.author_id===approval.account.account_id)&&plain(p.text)===plain(approval.text));
}
const stateFrom=e=>e.needs_user_action||/ACCOUNT|LOGIN|VERIFICATION|USER|SPACE|PROFILE/.test(e.code||"")?"blocked":"failed";
async function record(ctx,approval,result,markerFile=null) {
  ctx.workspace.operations[approval.id]={approval_digest:approval.digest,job_id:ctx.config.job_id,state:result.state,marker_file:markerFile,updated_at:now()};
  await saveWorkspace(ctx,{state:result.state==="uncertain"?"uncertain":result.state==="blocked"?"blocked":"open",needs_user_action:result.needs_user_action===true});
}
export async function executeComment(request={}) {
  let config,approval,ctx,page,marker,markerFile,markerCreated=false;
  try {
    config=validateConfig(request);
    if(!["submit","reconcile"].includes(config.action))throw fail("COMMENT_ACTION_INVALID","Only explicit submit or read-only reconcile actions are accepted.");
    approval=validateApproval(config.approval);
    markerFile=safePrivatePath(config.private_root,config.submission_marker,"submission_marker");
    marker=await readJson(markerFile);
    if(marker) {
      validateMarker(marker,config,approval);markerCreated=true;
      if(marker.state==="sent"&&marker.receipt)return {state:"sent",message:"评论已核验发布成功。",receipt:marker.receipt,account:approval.account,reused_receipt:true};
      if(config.action==="submit")return {state:"uncertain",message:"这条评论已有发送尝试，已停止重复点击；请核验原帖。",account:approval.account};
    } else if(config.action==="reconcile")return {state:"failed",message:"没有这条评论的发送记录，未执行任何发布。",account:approval.account};
    const bindings=await loadBindings(config,[approval.platform]);
    if(!bindings[approval.platform]||!sameAccount(bindings[approval.platform],approval.account))throw fail("COMMENT_ACCOUNT_MISMATCH","已批准的评论账户与当前绑定不一致。",{needs_user_action:true});
    ctx=await acquireCommentSpace(config,bindings);
    page=await platformPage(ctx,approval.platform);
    const adapter=approval.platform==="x"?{
      open:openXSource,verify:verifyXSnapshot,prepare:prepareXComment,clear:clearOwnXDraft,send:submitXComment,reconcile:reconcileXComment
    }:{open:openXhsSource,verify:verifyXhsSnapshot,prepare:prepareXhsComment,clear:clearOwnXhsDraft,send:submitXhsComment,reconcile:reconcileXhsComment};
    let view=await adapter.open(page,approval.source_url,approval);
    adapter.verify(view,approval.account);
    if(config.action==="reconcile") {
      const check=await adapter.reconcile(page,approval,marker,{wait:false});
      if(check.receipt) {
        const result={state:"sent",message:"已在原帖核验到这条评论。",receipt:check.receipt,account:approval.account};
        await writeJson(markerFile,{...marker,state:"sent",receipt:check.receipt,resolved_at:now()});await record(ctx,approval,result,markerFile);return result;
      }
      const result={state:"uncertain",message:"尚未找到账户、正文、时间和原帖均一致的评论，未重复发送。",account:approval.account};
      await record(ctx,approval,result,markerFile);return result;
    }
    if(duplicateOwn(view,approval))throw fail("COMMENT_DUPLICATE_VISIBLE","原帖已存在这个账户的相同评论，已停止重复发送。");
    view=await adapter.prepare(page,approval);
    const baseline_ids=(approval.platform==="x"?view.posts.map(p=>p.source_id):view.comments.map(p=>p.comment_id));
    ctx.workspace.operations[approval.id]={state:"preparing",approval_digest:approval.digest,job_id:config.job_id,marker_file:markerFile};
    await saveWorkspace(ctx);
    const permission=await invokeSubmissionPermit(config,approval);
    if(!permission.allowed) {
      let draft_preserved=false;
      try{await adapter.clear(page,approval);}catch{draft_preserved=true;}
      const result={state:"cancelled",message:draft_preserved?"任务已暂停或取消；已修改的草稿已保留。":"任务已暂停或取消，没有发送评论。",reason:permission.reason,queue_state:permission.state,account:approval.account,draft_preserved};
      await record(ctx,approval,result);return result;
    }
    // Atomic queue permit is granted. Save the exclusive marker, recheck rendered draft,
    // then dispatch one native click through the input-invalidated selector.
    marker={version:1,owner:OWNER,job_id:config.job_id,workspace_owner_id:config.workspace_owner_id,space_id:ctx.workspace.space_id,
      approval_digest:approval.digest,approval,baseline_ids,created_at:now(),state:"submitting"};
    await createMarker(markerFile,marker);markerCreated=true;
    await adapter.send(page,approval,permission);
    const check=await adapter.reconcile(page,approval,marker,{wait:true});
    if(check.receipt) {
      const result={state:"sent",message:"评论发布成功，已在原帖核验。",receipt:check.receipt,account:approval.account};
      await writeJson(markerFile,{...marker,state:"sent",receipt:check.receipt,resolved_at:now()});await record(ctx,approval,result,markerFile);return result;
    }
    const result={state:"uncertain",message:"已执行一次发送，但尚未核验到自己的评论；不会自动重发。",account:approval.account};
    await writeJson(markerFile,{...marker,state:"uncertain",checked_at:now()});await record(ctx,approval,result,markerFile);return result;
  }catch(e) {
    const state=markerCreated?"uncertain":stateFrom(e);
    const result={state,message:markerCreated?"发送结果待核验；已停止自动重试。":e.message,code:e.code||"COMMENT_BROWSER_FAILED",account:approval?.account,needs_user_action:e.needs_user_action===true};
    if(ctx&&approval) {
      try{await record(ctx,approval,result,markerCreated?markerFile:null);}catch{}
      if(e.needs_user_action)try{await handoffCommentSpace(ctx,e);}catch{}
    }
    return result;
  }
}
