import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {OWNER,stableJson,sha256,approvalDigest,createMarker,readJson,validateConfig,sameAccount,finishCommentSpace,writeJson,isStartupTab,acquireCommentSpace,platformPage} from "./comment_space.mjs";
import {validateApproval,invokeSubmissionPermit,executeComment} from "./comment_browser.mjs";
import {xIdentity,openXSource,verifyXSnapshot,guardXNavigation,selectXReceipt,confirmXParent,submitXComment,numericMetric} from "./comment_x.mjs";
import {xhsIdentity,openXhsSource,verifyXhsSnapshot,guardXhsNavigation,selectXhsReceipt,xhsRecentLabel,submitXhsComment} from "./comment_xhs.mjs";
import {candidateReason,visibleAgeDays} from "./comment_collect.mjs";

const account={platform:"x",account_id:"fixture_owner",handle:"fixture_owner",display_name:"测试",profile_id:"FixtureProfile",verified_at:"2026-12-10T00:00:00Z"};
const hx={platform:"xhs",account_id:"0123456789abcdef01234567",handle:"123456789",display_name:"测试",profile_id:"FixtureProfile",verified_at:"2026-12-10T00:00:00Z"};
const source="1234567890123456789",comment="2234567890123456789",xhsSource="abcdef0123456789abcdef01";
function approval(platform="x",changes={}) {
  const a={id:"approval-1",candidate_id:"candidate-1",revision:1,platform,source_id:platform==="x"?source:xhsSource,
    source_url:platform==="x"?"https://x.com/artist/status/"+source:"https://www.xiaohongshu.com/explore/"+xhsSource,
    text:"转场停顿的节奏很自然！",account:platform==="x"?account:hx,approved_at:new Date().toISOString(),...changes};
  a.digest=approvalDigest(a);return a;
}
function xView(a) {return {source_id:a.source_id,posts:[{source_id:a.source_id},{source_id:comment,source_url:"https://x.com/fixture_owner/status/"+comment,author_handle:a.account.handle,text:a.text,published_at:new Date().toISOString(),observed_at:new Date().toISOString()}]};}
function hView(a) {return {source_id:a.source_id,post:{source_id:a.source_id},comments:[{source_id:a.source_id,comment_id:"0123456789abcdefabcdef01",author_id:a.account.account_id,text:a.text,top_level:true,published_label:"刚刚",observed_at:new Date().toISOString()}]};}
const marker=()=>({created_at:new Date(Date.now()-1000).toISOString(),baseline_ids:[]});

test("canonical X identity accepts only exact HTTPS platform post URLs",()=>{
  assert.deepEqual(xIdentity("https://x.com/Artist/status/"+source+"?s=20"),{source_id:source,author_handle:"artist",source_url:"https://x.com/Artist/status/"+source});
  for(const u of ["https://x.com.evil.test/a/status/"+source,"http://x.com/a/status/"+source,"https://u:p@x.com/a/status/"+source,"https://x.com/i/flow/login"])assert.equal(xIdentity(u),null);
});
test("XHS canonical identity keeps only private access query and exact note id",()=>{
  const id=xhsIdentity("https://www.xiaohongshu.com/search_result/"+xhsSource+"?xsec_token=a%2Bb&xsec_source=pc_search&tracking=private");
  assert.equal(id.source_id,xhsSource);assert.match(id.source_url,/xsec_token=a%2Bb/);assert.doesNotMatch(id.source_url,/tracking=/);
  assert.equal(xhsIdentity("https://xiaohongshu.com.evil.test/explore/"+xhsSource),null);
});
test("recursive digest is key-order independent with literal Unicode",()=>{
  assert.equal(stableJson({b:"惊喜",a:{y:2,x:1}}),'{"a":{"x":1,"y":2},"b":"惊喜"}');
  assert.equal(sha256(stableJson({b:"惊喜",a:{y:2,x:1}})),"0e1cbdf4fdcaa2bc3cc597f7983deeb8e7ce69955fcf2ced2c57785f64d4baa6"); // Python canonical JSON golden
  const a=approval(),b=Object.fromEntries(Object.entries(a).reverse());
  assert.equal(approvalDigest(a),approvalDigest(b));
});
test("approval accepts exact immutable snapshot and refuses any changed field",()=>{
  const a=approval();assert.equal(validateApproval(a),a);
  for(const patch of [{text:a.text+"！"},{source_id:comment},{revision:2},{account:{...account,handle:"other"}},{source_url:"https://x.com/other/status/"+comment}])assert.throws(()=>validateApproval({...a,...patch}));
  assert.throws(()=>validateApproval({...a,digest:undefined}));
});
test("approval rejects unknown platform, missing revision and unsupported extra payload",()=>{
  for(const patch of [{platform:"weibo"},{revision:0},{extra:"unapproved"}])assert.throws(()=>validateApproval(approval("x",patch)));
});
test("account comparison binds platform, immutable id, handle and browser profile",()=>{
  assert.equal(sameAccount(account,{...account,verified_at:"later"}),true);
  for(const patch of [{profile_id:"OtherProfile"},{handle:"other"},{account_id:"other"},{platform:"xhs"}])assert.equal(sameAccount(account,{...account,...patch}),false);
});
test("X account requires both current menu and profile href",()=>{
  const view={account:{profile_href:"/fixture_owner",account_text:"测试\n@fixture_owner",observed_at:new Date().toISOString()}};
  assert.equal(verifyXSnapshot(view,account).account_id,account.account_id);
  assert.throws(()=>verifyXSnapshot({account:{...view.account,account_text:"@someone_else"}},account));
  assert.throws(()=>verifyXSnapshot({account:{login:true}},account));
});
test("XHS account requires one visible owner id and a matching visible red-id when present",()=>{
  assert.equal(verifyXhsSnapshot({account:{account_ids:[hx.account_id]}},hx).account_id,hx.account_id);
  assert.throws(()=>verifyXhsSnapshot({account:{account_ids:[hx.account_id,"other"]}},hx));
  assert.throws(()=>verifyXhsSnapshot({account:{account_ids:[hx.account_id],red_id:"other"}},hx));
  assert.throws(()=>verifyXhsSnapshot({account:{account_ids:[],security:true}},hx));
});
test("foreign and user-edited drafts are never overwritten",()=>{
  const a=approval(),v={source_id:a.source_id,composer:{text:a.text,source_id:a.source_id,token:null}};
  assert.throws(()=>guardXNavigation(v,a));
  v.composer.token=a.digest;assert.doesNotThrow(()=>guardXNavigation(v,a));
  v.composer.text+="修改";assert.throws(()=>guardXNavigation(v,a));
  const h=approval("xhs");assert.throws(()=>guardXhsNavigation({source_id:h.source_id,composer:{text:h.text,token:null}},h));
  assert.throws(()=>guardXhsNavigation({composer:{reply_context:true,text:""}},h));
});
test("visible metrics retain magnitude without manufacturing missing zeros",()=>{
  assert.equal(numericMetric("1.2万 次浏览"),12000);assert.equal(numericMetric("3,120 replies"),3120);
  assert.equal(numericMetric(null),null);assert.equal(numericMetric("赞"),null);
});
test("X sent receipt requires exact own author/text/time and parent",()=>{
  const a=approval(),v=xView(a),m=marker();assert.equal(selectXReceipt(v,a,m).evidence.comment_id,comment);
  for(const patch of [{author_handle:"another"},{text:"不同评论"},{published_at:"2025-01-01T00:00:00Z"}])assert.equal(selectXReceipt({...v,posts:[v.posts[0],{...v.posts[1],...patch}]},a,m),null);
  assert.equal(selectXReceipt({...v,source_id:comment},a,m),null);
  assert.equal(selectXReceipt({...v,posts:[v.posts[1]]},a,m),null);
});
test("X receipt cannot reuse existing comment or accept two ambiguous matches",()=>{
  const a=approval(),v=xView(a),m=marker();
  assert.equal(selectXReceipt(v,a,{...m,baseline_ids:[comment]}),null);
  assert.equal(selectXReceipt({...v,posts:[...v.posts,{...v.posts[1],source_id:"3234567890123456789"}]},a,m),null);
});
test("XHS receipt requires matching owner, exact text, recent label and top-level parent",()=>{
  const a=approval("xhs"),v=hView(a),m=marker();assert.ok(selectXhsReceipt(v,a,m));
  for(const patch of [{author_id:"wrong"},{text:"不同评论"},{published_label:"昨天"},{top_level:false},{source_id:"wrong"}])assert.equal(selectXhsReceipt({...v,comments:[{...v.comments[0],...patch}]},a,m),null);
  assert.equal(selectXhsReceipt(v,a,{...m,baseline_ids:[v.comments[0].comment_id]}),null);
});
test("XHS time matching never converts old dates to a new send",()=>{
  const t="2026-12-10T05:00:00Z";
  assert.equal(xhsRecentLabel("刚刚",t,"2026-12-10T05:00:20Z"),true);
  assert.equal(xhsRecentLabel("刚刚",t,"2026-12-10T05:05:00Z"),false);
  assert.equal(xhsRecentLabel("2分钟前",t,"2026-12-10T05:02:10Z"),true);
  assert.equal(xhsRecentLabel("12-09",t,"2026-12-10T05:02:10Z"),false);
});
test("both native click adapters refuse a missing or mismatched permit",async()=>{
  let clicks=0;const page={click:async()=>{clicks++;}};
  for(const [fn,a] of [[submitXComment,approval()],[submitXhsComment,approval("xhs")]]) {
    await assert.rejects(fn(page,a));await assert.rejects(fn(page,a,{allowed:true,approval_digest:"wrong"}));
  }assert.equal(clicks,0);
});
test("authorized native adapter rechecks and dispatches one exact bound selector, with no retry",async()=>{
  const calls=[],a=approval();const page={
    evaluate:async()=>({source_id:a.source_id,account:{profile_href:"/"+a.account.handle,account_text:"@"+a.account.handle},composer:{source_id:a.source_id,text:a.text,token:a.digest,submit_token:a.digest,can_send:true}}),
    click:async(...args)=>{calls.push(args);throw Error("lost result");}
  };
  await assert.rejects(submitXComment(page,a,{allowed:true,approval_digest:a.digest}));
  assert.equal(calls.length,1);assert.match(calls[0][0],new RegExp(a.digest));
});
test("local metadata permit cannot run an arbitrary executable, script or private root",async()=>{
  const a=approval(),config={job_id:"fixture",private_root:os.tmpdir()};
  await assert.rejects(invokeSubmissionPermit(config,a));
  await assert.rejects(invokeSubmissionPermit({...config,authorize_submission:{python:process.execPath,script:"other.py",root:os.tmpdir(),job_id:"fixture",token:"a".repeat(32)}},a));
});
test("private config rejects public-repository writes and sibling path traversal",()=>{
  const here=path.resolve("scripts/comment_space.mjs");
  assert.throws(()=>validateConfig({job_id:"fixture",private_root:path.dirname(here),output_dir:path.dirname(here),workspace_file:here}));
  assert.throws(()=>validateConfig({job_id:"fixture",private_root:path.join(os.tmpdir(),"private"),output_dir:path.join(os.tmpdir(),"private-other"),workspace_file:path.join(os.tmpdir(),"private-other","state.json")}));
});
test("durable markers are exclusive under concurrent submit attempts",async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"comment-marker-test-")),file=path.join(dir,"submit.json");
  try {
    const results=await Promise.allSettled([createMarker(file,{first:true}),createMarker(file,{second:true})]);
    assert.equal(results.filter(r=>r.status==="fulfilled").length,1);assert.equal(results.filter(r=>r.status==="rejected"&&r.reason.code==="EEXIST").length,1);
    assert.ok(await readJson(file));
  }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test("existing submission marker returns uncertain without opening or clicking a browser",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"comment-replay-test-")),a=approval(),file=path.join(root,"submit.json");
  try {
    await createMarker(file,{version:1,owner:OWNER,job_id:"fixture",approval_digest:a.digest,approval:a,baseline_ids:[],created_at:new Date().toISOString(),state:"submitting"});
    const result=await executeComment({action:"submit",private_root:root,output_dir:root,workspace_file:path.join(root,"workspace.json"),job_id:"fixture",approval:a,submission_marker:file});
    assert.equal(result.state,"uncertain");assert.match(result.message,/停止重复/);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});
test("reconcile without marker cannot classify a pre-existing comment as this send",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"comment-reconcile-test-"));
  try {
    const result=await executeComment({action:"reconcile",private_root:root,output_dir:root,workspace_file:path.join(root,"workspace.json"),job_id:"fixture",approval:approval(),submission_marker:path.join(root,"none.json")});
    assert.equal(result.state,"failed");
  }finally{await fs.rm(root,{recursive:true,force:true});}
});
test("visible Chinese dates are filtered by Shanghai calendar without inventing publication timestamps",()=>{
  const t="2026-12-10T05:00:00Z";
  assert.equal(visibleAgeDays("6小时前",t),0);assert.equal(visibleAgeDays("编辑于 12-09",t),1);
  assert.equal(visibleAgeDays("2026-11-09",t),31);assert.equal(visibleAgeDays("昨天 广东",t),1);
  assert.equal(visibleAgeDays("未知",t),null);
});
test("collection excludes own posts, irrelevant/promotional text and old visible dates",()=>{
  const p={text:"用 Blender 和 AI 制作程序化游戏材质，分享这次实际调试的制作过程。",author_handle:"artist",published_label:"35分钟前",observed_at:new Date().toISOString()};
  assert.equal(candidateReason(p,account),null);
  assert.match(candidateReason({...p,author_handle:"fixture_owner"},account),/自己/);
  assert.match(candidateReason({...p,published_label:"2025-01-01"},account),/7 天/);
  assert.match(candidateReason({...p,text:"AI 游戏课程，私信领取，免费进群拿资料，持续更新项目。"},account),/引流/);
});

test("everyday channel accepts ordinary short posts without technical keywords, not promotions or own posts",()=>{
  const p={text:"今天画完啦",author_handle:"artist",published_label:"35分钟前",observed_at:new Date().toISOString()};
  for(const channel of ["游戏","游戏开发","AI","艺术"])assert.equal(candidateReason(p,account,channel),null);
  assert.match(candidateReason(p,account,"选题来源"),/信息不足/);
  assert.match(candidateReason({...p,text:"好了"},account,"艺术"),/信息不足/);
  assert.match(candidateReason({...p,promoted:true},account,"艺术"),/推广/);
  assert.match(candidateReason({...p,text:"私信领取，进群"},account,"AI"),/引流/);
  assert.match(candidateReason({...p,author_handle:"fixture_owner"},account,"游戏"),/自己/);
  assert.match(candidateReason({...p,published_label:"2025-01-01"},account,"艺术"),/7 天/);
  assert.match(candidateReason(null,account,"艺术"),/未加载/);
});

test("native final check rejects post-permit text/account/parent changes before any click",async()=>{
  for(const platform of ["x","xhs"]) {
    const a=approval(platform),valid=platform==="x"?{
      source_id:a.source_id,account:{profile_href:"/"+a.account.handle,account_text:"@"+a.account.handle},
      composer:{source_id:a.source_id,text:a.text,token:a.digest,submit_token:a.digest,can_send:true}
    }:{
      source_id:a.source_id,account:{account_ids:[a.account.account_id]},
      composer:{text:a.text,token:a.digest,submit_token:a.digest,can_send:true,reply_context:false}
    };
    const fn=platform==="x"?submitXComment:submitXhsComment;
    for(const patch of [{composer:{...valid.composer,text:a.text+"改了"}},{composer:{...valid.composer,submit_token:null}},{source_id:"different"}]) {
      let clicks=0;const page={evaluate:async()=>({...valid,...patch}),click:async()=>{clicks++;}};
      await assert.rejects(fn(page,a,{allowed:true,approval_digest:a.digest}));assert.equal(clicks,0);
    }
  }
});
test("X adapter uses the same official weighted length as UI and backend",()=>{
  assert.throws(()=>validateApproval(approval("x",{text:"中".repeat(141)})));
  assert.doesNotThrow(()=>validateApproval(approval("x",{text:"这个项目很有意思！https://example.com/"+"a".repeat(310)})));
});

test("X receipt additionally requires its directly preceding parent on its own reply page",()=>{
  const a=approval(),m=marker(),v=xView(a),receipt=selectXReceipt(v,a,m);
  const direct={source_id:comment,posts:[{source_id:a.source_id,author_handle:"artist"},v.posts[1]]};
  assert.ok(confirmXParent(direct,receipt,a,m));
  assert.equal(confirmXParent({...direct,posts:[direct.posts[0],{source_id:"3333333333333333333",author_handle:"other"},direct.posts[1]]},receipt,a,m),null);
  assert.equal(confirmXParent({...direct,source_id:a.source_id},receipt,a,m),null);
});

test("Space cleanup preserves an extra user tab and does not finish or adopt it",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"comment-space-test-")),file=path.join(root,"space.json");
  const oldList=globalThis.listTaskSpaces,oldSpace=globalThis.taskSpace;let finished=0,handedOff=0;
  try {
    await writeJson(file,{version:1,owner:OWNER,workspace_owner_id:"fixture",space_id:15,profile_id:"FixtureProfile",state:"open",page_labels:{x:"p1"},managed_pages:["p1"],operations:{}});
    globalThis.listTaskSpaces=async()=>[{id:15,profileId:"FixtureProfile",ownership:"agent"}];
    globalThis.taskSpace=async()=>({tabs:async()=>[{label:"p1",openedBy:"agent"},{label:"p2",openedBy:"unknown"}],finish:async()=>finished++,handOff:async()=>handedOff++});
    const result=await finishCommentSpace({private_root:root,output_dir:root,workspace_file:file,job_id:"fixture",reason:"completed"});
    assert.equal(result.closed,false);assert.equal(finished,0);assert.equal(handedOff,1);
  }finally{globalThis.listTaskSpaces=oldList;globalThis.taskSpace=oldSpace;await fs.rm(root,{recursive:true,force:true});}
});

test("login-hidden targets preserve the current task instead of reporting a generic missing post",async()=>{
  for(const platform of ["x","xhs"]) {
    const a=approval(platform),view=platform==="x"?{source_id:null,account:{login:true},posts:[],composer:{}}:{source_id:null,account:{login:true,account_ids:[]},post:null,composer:{}};
    const page={evaluate:async()=>view,goto:async()=>{},waitForFunction:async()=>{}};
    await assert.rejects((platform==="x"?openXSource:openXhsSource)(page,a.source_url,a),e=>e.needs_user_action===true&&e.code.includes("LOGIN"));
  }
});


test("Ego startup New Tab is a known blank page; user/unknown pages are not",()=>{
  for(const url of ["about:blank","chrome://newtab/","chrome://newtab"])
    assert.equal(isStartupTab({label:"p1",openedBy:"agent",url}),true);
  for(const tab of [
    {label:"p1",openedBy:"user",url:"chrome://newtab/"},
    {label:"p1",openedBy:"unknown",url:"about:blank"},
    {label:"p2",openedBy:"agent",url:"chrome://newtab/"},
    {label:"p1",openedBy:"agent",url:"https://wetab.example/"},
    {label:"p1",openedBy:"agent",url:"chrome://newtab/?user=1"},
  ])assert.equal(isStartupTab(tab),false);
});
test("initial agent New Tab is reused, and completed Space is actually removed",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"comment-startup-test-")),file=path.join(root,"space.json");
  const oldList=globalThis.listTaskSpaces,oldSpace=globalThis.taskSpace;
  let startupURL="chrome://newtab/";
  const initial={label:"p1",openedBy:"agent",url:async()=>startupURL==="chrome://newtab/"?"chrome-extension://fixture/index.html":startupURL,
    goto:async url=>{assert.equal(url,"about:blank");startupURL=url}};
  let removed=false,newPages=0,finished=0;
  const task={spaceId:15,name:"评论工作台 fixture",pages:async()=>[initial],
    tabs:async()=>[{label:"p1",openedBy:"agent",url:startupURL}],
    newPage:async()=>{newPages++;throw Error("unnecessary new tab")},
    finish:async()=>{finished++;removed=true},handOff:async()=>assert.fail("unexpected handoff")};
  try {
    globalThis.listTaskSpaces=async()=>removed?[]:[{id:15,name:task.name,createdBy:"agent",pinned:false,profileId:"FixtureProfile",ownership:"agent"}];
    globalThis.taskSpace=async()=>task;
    const config=validateConfig({private_root:root,output_dir:root,workspace_file:file,job_id:"fixture"});
    const ctx=await acquireCommentSpace(config,{x:account});
    assert.deepEqual(ctx.workspace.initial_blank_labels,["p1"]);
    assert.equal((await platformPage(ctx,"x")).label,"p1");
    assert.equal(newPages,0);
    // An unused default tab is also safe at completion.
    ctx.workspace.page_labels={};await writeJson(file,ctx.workspace);
    assert.equal((await finishCommentSpace({...config,reason:"collection_complete"})).closed,true);
    assert.equal(finished,1);assert.equal((await readJson(file)).state,"closed");
  } finally {globalThis.listTaskSpaces=oldList;globalThis.taskSpace=oldSpace;await fs.rm(root,{recursive:true,force:true})}
});
test("a recorded initial tab that has been navigated is protected",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"comment-navigation-test-")),file=path.join(root,"space.json");
  const oldList=globalThis.listTaskSpaces,oldSpace=globalThis.taskSpace;
  let handedOff=0;
  try {
    await writeJson(file,{version:1,owner:OWNER,workspace_owner_id:"fixture",space_id:15,profile_id:"FixtureProfile",
      state:"open",page_labels:{},initial_blank_labels:["p1"],managed_pages:["p1"],operations:{}});
    globalThis.listTaskSpaces=async()=>[{id:15,profileId:"FixtureProfile",ownership:"agent"}];
    globalThis.taskSpace=async()=>({tabs:async()=>[{label:"p1",openedBy:"agent",url:"https://example.org/user-page"}],
      finish:async()=>assert.fail("must preserve navigated tab"),handOff:async()=>handedOff++});
    const result=await finishCommentSpace({private_root:root,output_dir:root,workspace_file:file,job_id:"fixture",reason:"completed"});
    assert.equal(result.closed,false);assert.equal(handedOff,1);
  }finally{globalThis.listTaskSpaces=oldList;globalThis.taskSpace=oldSpace;await fs.rm(root,{recursive:true,force:true})}
});
test("native finish that retains the Space is not reported as closed",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"comment-retained-test-")),file=path.join(root,"space.json");
  const oldList=globalThis.listTaskSpaces,oldSpace=globalThis.taskSpace;
  let finished=0;
  try{
    await writeJson(file,{version:1,owner:OWNER,workspace_owner_id:"fixture",space_id:15,profile_id:"FixtureProfile",
      state:"open",page_labels:{},initial_blank_labels:["p1"],managed_pages:["p1"],operations:{}});
    globalThis.listTaskSpaces=async()=>[{id:15,profileId:"FixtureProfile",ownership:finished?"user":"agent"}];
    globalThis.taskSpace=async()=>({tabs:async()=>[{label:"p1",openedBy:"agent",url:"chrome://newtab/"}],pages:async()=>[],finish:async()=>finished++});
    const result=await finishCommentSpace({private_root:root,output_dir:root,workspace_file:file,job_id:"fixture",reason:"completed"});
    assert.equal(result.closed,false);assert.equal(finished,1);assert.equal((await readJson(file)).state,"cleanup_pending");
  }finally{globalThis.listTaskSpaces=oldList;globalThis.taskSpace=oldSpace;await fs.rm(root,{recursive:true,force:true})}
});


test("completed cleanup may observe a manually closed blocked Space without reclaiming it",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"comment-manual-close-test-")),file=path.join(root,"space.json");
  const oldList=globalThis.listTaskSpaces,oldSpace=globalThis.taskSpace;
  try{
    await writeJson(file,{version:1,owner:OWNER,workspace_owner_id:"fixture",space_id:15,profile_id:"FixtureProfile",
      state:"blocked",needs_user_action:true,operations:{}});
    globalThis.listTaskSpaces=async()=>[];
    globalThis.taskSpace=async()=>assert.fail("no browser acquisition for absent Space");
    const result=await finishCommentSpace({private_root:root,output_dir:root,workspace_file:file,job_id:"fixture",reason:"completed"});
    assert.equal(result.closed,true);
    assert.equal((await readJson(file)).state,"closed");
  }finally{globalThis.listTaskSpaces=oldList;globalThis.taskSpace=oldSpace;await fs.rm(root,{recursive:true,force:true})}
});
