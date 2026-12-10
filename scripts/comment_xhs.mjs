/** Xiaohongshu note/comment adapter, based only on the visible web DOM. */
import {fail,plain,now} from "./comment_space.mjs";
import {numericMetric} from "./comment_x.mjs";

export const XHS_EDITOR='#noteContainer #content-textarea[contenteditable="true"]';
export const XHS_SEND="#noteContainer button.submit";
export function xhsIdentity(value) {
  try {
    const u=new URL(value);
    if(!["www.xiaohongshu.com","xiaohongshu.com"].includes(u.hostname)||u.protocol!=="https:"||u.username||u.password)return null;
    const m=/^\/(?:explore|search_result|discovery\/item)\/([a-f0-9]{24})\/?$/i.exec(u.pathname);
    if(!m)return null;
    const q=new URLSearchParams();
    for(const k of ["xsec_token","xsec_source"])if(u.searchParams.has(k))q.set(k,u.searchParams.get(k));
    return {source_id:m[1].toLowerCase(),source_url:"https://www.xiaohongshu.com/explore/"+m[1].toLowerCase()+(q.size?"?"+q:"")};
  }catch{return null;}
}
export function xhsDomSnapshot() {
  const clean=t=>String(t||"").replace(/\r\n?/g,"\n").replace(/\u00a0/g," ").replace(/[\u200b\ufeff]/g,"").trim();
  const visible=e=>{if(!e||e.closest('[aria-hidden="true"]'))return false;const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=="none"&&s.visibility!=="hidden"&&Number(s.opacity)>.01;};
  const profileId=h=>/\/user\/profile\/([a-f0-9]{24})(?:[/?#]|$)/i.exec(h||"")?.[1]?.toLowerCase()||null;
  const side=[...document.querySelectorAll('a[href*="/user/profile/"]')].filter(a=>visible(a)&&!a.closest("#noteContainer,.note-item")&&/^\/user\/profile\/[a-f0-9]{24}\/?$/i.test(a.getAttribute("href")||"")&&
    (clean(a.innerText)==="我"||a.querySelector(".reds-avatar")||a.closest(".user,.bottom-channel")));
  const ids=[...new Set(side.map(a=>profileId(a.getAttribute("href"))).filter(Boolean))];
  const root=document.querySelector("#noteContainer");
  const editor=root?.querySelector('#content-textarea[contenteditable="true"]');
  const send=root?.querySelector("button.submit");
  const editContext=clean(editor?.parentElement?.innerText).replace(clean(editor?.innerText),"").trim();
  const noteId=/\/(?:explore|search_result|discovery\/item)\/([a-f0-9]{24})(?:[/?#]|$)/i.exec(location.pathname)?.[1]?.toLowerCase()||null;
  const comments=[...(root?.querySelectorAll(".comment-item[id^='comment-']")||[])].filter(visible).slice(0,80).map(e=>{
    const a=e.querySelector(".author a.name"),date=e.querySelector(".date span");
    const txt=e.querySelector(".content .note-text");
    return {comment_id:e.id.slice(8),author:clean(a?.innerText),author_id:profileId(a?.getAttribute("href")),text:clean(txt?.innerText),
      published_label:clean(date?.innerText),top_level:e.parentElement?.classList.contains("parent-comment")===true,source_id:noteId,observed_at:new Date().toISOString()};
  });
  const author=root?.querySelector(".author .name");
  const title=clean(root?.querySelector("#detail-title")?.innerText),body=clean(root?.querySelector("#detail-desc")?.innerText);
  const buttons=root?.querySelector(".buttons.engage-bar-style");
  const media=[...(root?.querySelectorAll("video,img")||[])].filter(e=>e.tagName==="VIDEO"||(!e.closest(".author,.comments-el,.comment-item,.content-edit")&&e.getBoundingClientRect().width>160&&e.getBoundingClientRect().height>160)).slice(0,9).map(e=>e.tagName==="VIDEO"?{type:"video",poster:e.poster||null}:{type:"image",url:e.currentSrc||e.src,alt:e.alt||""});
  const post=root&&noteId?{source_id:noteId,source_url:location.href,title,text:[title,body].filter(Boolean).join("\n\n"),
    author:clean(author?.innerText),author_id:profileId(author?.getAttribute("href")),author_handle:profileId(author?.getAttribute("href")),
    published_label:clean(root.querySelector(".note-content .date")?.innerText),published_at:root.querySelector(".note-content time")?.getAttribute("datetime")||null,
    metrics_raw:{likes:clean(buttons?.querySelector(".like-wrapper .count")?.innerText),bookmarks:clean(buttons?.querySelector(".collect-wrapper .count")?.innerText),replies:clean(buttons?.querySelector(".chat-wrapper .count")?.innerText)},
    media,observed_at:new Date().toISOString()}:null;
  const alerts=[...document.querySelectorAll('[role="alert"],.reds-toast,.error-message')].filter(visible).map(e=>clean(e.innerText)).filter(Boolean);
  const visibleText=clean(document.body.innerText);
  return {url:location.href,source_id:noteId,post,comments,alerts,
    account:{account_ids:ids,profile_href:side[0]?.getAttribute("href")||null,display_name:clean(document.querySelector(".user-nickname")?.innerText),
      red_id:clean(document.querySelector(".user-redId")?.innerText).replace(/^小红书号[：:]\s*/,""),
      login:ids.length===0&&/扫码登录|验证码登录|手机号登录|登录后/.test(visibleText),security:!root&&/访问频繁|安全验证|异常访问|请完成验证/.test(visibleText),observed_at:new Date().toISOString()},
    composer:{present:Boolean(editor&&visible(editor)),text:clean(editor?.innerText),token:editor?.getAttribute("data-xpicks-comment-token")||null,
      reply_context:/^回复/.test(editContext),submit_token:send?.getAttribute("data-xpicks-comment-submit")||null,can_send:Boolean(send&&visible(send)&&!send.disabled&&send.getAttribute("aria-disabled")!=="true"),
      attachments:Boolean(root?.querySelector(".content-edit input[type=file]")?.files?.length)}};
}
export async function inspectXhs(page){return page.evaluate(xhsDomSnapshot);}
export function verifyXhsSnapshot(view,expected) {
  if(view.account?.security)throw fail("COMMENT_XHS_VERIFICATION_REQUIRED","小红书需要安全验证，当前 Space 已保留。",{platform:"xhs",needs_user_action:true});
  const ids=view.account?.account_ids||[];
  if(!ids.length||view.account?.login)throw fail("COMMENT_XHS_LOGIN_REQUIRED","小红书需要登录；任务保留在当前 Space。",{platform:"xhs",needs_user_action:true});
  if(ids.length!==1||ids[0]!==expected.account_id)throw fail("COMMENT_XHS_ACCOUNT_MISMATCH","小红书当前账户与已绑定账户不一致。",{platform:"xhs",needs_user_action:true});
  if(view.account.red_id&&view.account.red_id!==expected.handle)throw fail("COMMENT_XHS_ACCOUNT_MISMATCH","小红书号与已绑定账户不一致。",{platform:"xhs",needs_user_action:true});
  return {...expected,display_name:view.account.display_name||expected.display_name,verified_at:view.account.observed_at||now()};
}
export async function verifyXhsAccount(page,expected) {
  await page.waitForFunction(()=>[...document.querySelectorAll('a[href*="/user/profile/"]')].some(a=>/^\/user\/profile\/[a-f0-9]{24}\/?$/i.test(a.getAttribute("href")||""))||/扫码登录|验证码登录/.test(document.body.innerText||""),undefined,{timeout:20000}).catch(()=>{});
  return verifyXhsSnapshot(await inspectXhs(page),expected);
}
export function normalizeXhsPost(post,account,comments=[]) {
  const canonical=xhsIdentity(post.source_url);
  if(!canonical||canonical.source_id!==post.source_id)throw fail("COMMENT_XHS_SOURCE_INVALID","小红书原帖地址与页面不一致。");
  return {...post,...canonical,platform:"xhs",account,context:comments.slice(0,6),
    metrics:Object.fromEntries(Object.entries(post.metrics_raw||{}).map(([k,v])=>[k,numericMetric(v)])),
    evidence:{kind:"rendered_note",source_url:canonical.source_url,observed_at:post.observed_at}};
}
export function guardXhsNavigation(view,approval=null) {
  const c=view.composer;
  if(c?.attachments||c?.reply_context)throw fail("COMMENT_USER_EDITING","小红书页面有其他回复或附件，已保留。",{needs_user_action:true});
  if(c?.text&&!(approval&&c.token===approval.digest&&view.source_id===approval.source_id&&plain(c.text)===plain(approval.text)))throw fail("COMMENT_USER_EDITING","小红书评论框已有内容，已保留。",{needs_user_action:true});
}
export async function openXhsSource(page,source,approval=null) {
  const identity=xhsIdentity(source);
  if(!identity)throw fail("COMMENT_TARGET_INVALID","无效的小红书笔记地址。");
  const before=await inspectXhs(page);guardXhsNavigation(before,approval);
  if(before.source_id!==identity.source_id||!before.post)await page.goto(identity.source_url,{timeout:45000});
  await page.waitForFunction(()=>document.querySelector("#noteContainer #detail-desc")||/笔记不存在|无法展示|安全验证|异常访问/.test(document.body.innerText||""),undefined,{timeout:20000}).catch(()=>{});
  const view=await inspectXhs(page);
  if(approval?.account)verifyXhsSnapshot(view,approval.account);
  else if(view.account?.security||view.account?.login||!view.account?.account_ids?.length)throw fail(view.account?.security?"COMMENT_XHS_VERIFICATION_REQUIRED":"COMMENT_XHS_LOGIN_REQUIRED","小红书需要登录或安全验证；当前 Space 已保留。",{platform:"xhs",needs_user_action:true});
  if(view.source_id!==identity.source_id||!view.post)throw fail("COMMENT_XHS_POST_UNAVAILABLE","原笔记没有完整加载或已不可见。",{needs_user_action:view.account?.security===true,platform:"xhs"});
  return view;
}
export async function prepareXhsComment(page,approval) {
  let view=await inspectXhs(page);verifyXhsSnapshot(view,approval.account);guardXhsNavigation(view,approval);
  const c=view.composer;
  if(view.source_id!==approval.source_id||!view.post||!c.present||c.reply_context)throw fail("COMMENT_XHS_REPLY_UNAVAILABLE","无法确认原笔记的评论框；没有发送。");
  if(!c.text) {
    const bound=await page.evaluate(({token,source})=>{
      const e=document.querySelector('#noteContainer #content-textarea[contenteditable="true"]');
      if(!e||e.innerText.trim()||!location.pathname.endsWith("/"+source))return false;
      e.setAttribute("data-xpicks-comment-token",token);return true;
    },{token:approval.digest,source:approval.source_id});
    if(!bound)throw fail("COMMENT_USER_EDITING","评论框已经变化，已停止填写。",{needs_user_action:true});
    await page.fill(XHS_EDITOR,approval.text);
  }
  view=await inspectXhs(page);verifyXhsSnapshot(view,approval.account);
  if(view.source_id!==approval.source_id||view.composer.token!==approval.digest||plain(view.composer.text)!==plain(approval.text)||!view.composer.can_send||view.composer.reply_context)throw fail("COMMENT_XHS_DRAFT_NOT_READY","评论文本、原笔记或发送状态未能核对一致；没有发送。");
  const marked=await page.evaluate(token=>{
    const e=document.querySelector('#noteContainer #content-textarea'),b=document.querySelector('#noteContainer button.submit');
    if(!e||e.getAttribute("data-xpicks-comment-token")!==token||!b||b.disabled)return false;
    b.setAttribute("data-xpicks-comment-submit",token);
    const invalidate=()=>b.removeAttribute("data-xpicks-comment-submit");
    e.addEventListener("input",invalidate,true);
    const observer=new MutationObserver(invalidate);
    observer.observe(e,{childList:true,characterData:true,subtree:true});
    return true;
  },approval.digest);
  if(!marked)throw fail("COMMENT_DRAFT_CHANGED","评论按钮发生变化，没有发送。");
  return view;
}
export async function clearOwnXhsDraft(page,approval) {
  const v=await inspectXhs(page);
  if(v.composer.token!==approval.digest||plain(v.composer.text)!==plain(approval.text)||v.source_id!==approval.source_id)throw fail("COMMENT_USER_EDITING","Only an unchanged draft owned by this action may be cleared.");
  await page.fill(XHS_EDITOR,"");
  return inspectXhs(page);
}
export function xhsRecentLabel(label,createdAt,observedAt=now()) {
  const elapsedRaw=(Date.parse(observedAt)-Date.parse(createdAt))/1000;
  if(!Number.isFinite(elapsedRaw)||elapsedRaw < -2)return false;
  const elapsed=Math.max(0,elapsedRaw);
  if(/刚刚|现在|just now/i.test(label))return elapsed<=90;
  const seconds=/^(\d+)\s*秒前$/.exec(label);
  if(seconds)return Math.abs(Number(seconds[1])-elapsed)<=15;
  const minutes=/^(\d+)\s*分钟前$/.exec(label);
  if(minutes)return elapsed>=Number(minutes[1])*60-5&&elapsed<(Number(minutes[1])+1)*60+15;
  return false;
}
export function selectXhsReceipt(view,approval,marker) {
  if(view.source_id!==approval.source_id||!view.post)return null;
  const before=new Set(marker.baseline_ids||[]);
  const matches=(view.comments||[]).filter(c=>c.top_level&&!before.has(c.comment_id)&&c.author_id===approval.account.account_id&&plain(c.text)===plain(approval.text)&&c.source_id===approval.source_id&&xhsRecentLabel(c.published_label,marker.created_at,c.observed_at));
  if(matches.length!==1)return null;
  const c=matches[0];
  return {platform:"xhs",source_url:approval.source_url,text:approval.text,account:approval.account,observed_at:now(),
    evidence:{kind:"visible_own_comment",parent_source_id:approval.source_id,comment_id:c.comment_id,author_id:c.author_id,text:c.text,published_label:c.published_label,observed_at:c.observed_at}};
}
export async function submitXhsComment(page,approval,authorization) {
  if(authorization?.allowed!==true||authorization.approval_digest!==approval.digest)throw fail("COMMENT_PERMIT_REQUIRED","No atomic local submission permit.");
  const v=await inspectXhs(page);verifyXhsSnapshot(v,approval.account);
  if(v.source_id!==approval.source_id||v.composer.token!==approval.digest||v.composer.submit_token!==approval.digest||plain(v.composer.text)!==plain(approval.text)||!v.composer.can_send||v.composer.reply_context)throw fail("COMMENT_DRAFT_CHANGED","评论草稿在发送前发生变化，已保留；没有点击。",{needs_user_action:true});
  return page.click(XHS_SEND+'[data-xpicks-comment-submit="'+approval.digest+'"]',{label:"发布已确认的评论"});
}
export async function reconcileXhsComment(page,approval,marker,{wait=true}={}) {
  if(wait)await page.waitForFunction(({text,account,ids})=>[...document.querySelectorAll("#noteContainer .comment-item[id^='comment-']")].some(e=>{
    const href=e.querySelector(".author a.name")?.getAttribute("href")||"",body=e.querySelector(".content .note-text")?.innerText||"";
    return href.includes("/user/profile/"+account)&&body.trim()===text.trim()&&!ids.includes(e.id.slice(8));
  }),{text:approval.text,account:approval.account.account_id,ids:marker.baseline_ids||[]},{timeout:18000}).catch(()=>{});
  const view=await inspectXhs(page);verifyXhsSnapshot(view,approval.account);
  return {view,receipt:selectXhsReceipt(view,approval,marker)};
}
export async function applyXhsRecentFilters(page) {
  for(const [label,key] of [["最新","latest"],["一周内","week"]]) {
    await page.hover(".filter.ai-chat-filter",{label:"查看原生搜索筛选"});
    await page.waitForSelector(".filter-panel",{state:"visible",timeout:6000});
    const target=await page.evaluate(({label,key})=>{
      const nodes=[...document.querySelectorAll(".filter-panel .tags")].filter(e=>e.textContent.trim()===label&&e.getAttribute("aria-hidden")!=="true"&&Number(getComputedStyle(e).opacity)>.5&&e.getBoundingClientRect().width>0);
      if(nodes.length!==1)return null;
      nodes[0].setAttribute("data-xpicks-filter",key);
      return {active:nodes[0].classList.contains("active")};
    },{label,key});
    if(!target)throw fail("COMMENT_XHS_FILTER_UNAVAILABLE","无法核对小红书原生的近期筛选，已停止这次搜索。");
    if(!target.active) {
      await page.click('[data-xpicks-filter="'+key+'"]',{label:"应用近期讨论筛选"});
      await page.waitForSelector("section.note-item a.cover",{state:"visible",timeout:20000});
    }
  }
  await page.hover(".filter.ai-chat-filter",{label:"核对搜索筛选结果"});
  const selected=await page.evaluate(()=>[...document.querySelectorAll(".filter-panel .tags.active")].filter(e=>e.getAttribute("aria-hidden")!=="true").map(e=>e.textContent.trim()));
  if(!selected.includes("最新")||!selected.includes("一周内"))throw fail("COMMENT_XHS_FILTER_UNCONFIRMED","近期筛选没有确认生效。");
  const input=await page.evaluate(()=>["search-input-ai","search-input-in-feeds","search-input"].find(id=>document.getElementById(id)?.getBoundingClientRect().width>0));
  if(input)await page.hover("#"+input,{label:"读取近期搜索结果"});
}
export async function xhsSearch(page,query) {
  const view=await inspectXhs(page);guardXhsNavigation(view);
  if(view.post)await page.goto("https://www.xiaohongshu.com/explore",{timeout:45000});
  await page.waitForFunction(()=>["search-input-in-feeds","search-input-ai","search-input"].some(id=>{const e=document.getElementById(id);return e&&e.getBoundingClientRect().width>0;}),undefined,{timeout:20000});
  const selector=await page.evaluate(()=>{
    const ids=["search-input-in-feeds","search-input-ai","search-input"];
    return ids.find(id=>{const e=document.getElementById(id);return e&&e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0;});
  });
  if(!selector)throw fail("COMMENT_XHS_SEARCH_UNAVAILABLE","小红书搜索框不可用。");
  await page.fill("#"+selector,query);
  const previous=await page.evaluate(()=>({query:new URL(location.href).searchParams.get("keyword"),first:document.querySelector("section.note-item[data-note-id]")?.getAttribute("data-note-id")}));
  await page.press("#"+selector,"Enter");
  await page.waitForFunction(({query,previous})=>{
    let actual=new URL(location.href).searchParams.get("keyword")||"";try{actual=decodeURIComponent(actual);}catch{}
    let old=previous.query||"";try{old=decodeURIComponent(old);}catch{}
    const first=document.querySelector("section.note-item[data-note-id]")?.getAttribute("data-note-id");
    return location.pathname.includes("search_result")&&actual===query&&first&&(old===query||first!==previous.first);
  },{query,previous},{timeout:25000});
  await applyXhsRecentFilters(page);
  return page.evaluate(()=>[...document.querySelectorAll("section.note-item[data-note-id]")].map(e=>({
    source_id:e.getAttribute("data-note-id"),source_url:e.querySelector("a.cover")?.href,
    title:e.querySelector("a.title")?.innerText||"",card_text:e.innerText||"",
    author:e.querySelector("a.author")?.innerText||"",media:e.querySelector("a.cover img")?.src||null
  })).filter(p=>/^[a-f0-9]{24}$/i.test(p.source_id||"")&&p.source_url).slice(0,40));
}
