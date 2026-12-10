/** X DOM adapter. No internal platform API, hidden application state or batch waits. */
import {fail,plain,now} from "./comment_space.mjs";

export const X_EDITOR='main [data-testid="tweetTextarea_0"][contenteditable="true"]';
export const X_SEND='main [data-testid="tweetButtonInline"]';
export function xIdentity(value) {
  try {
    const u=new URL(value);
    if(!["x.com","www.x.com","twitter.com","www.twitter.com"].includes(u.hostname)||u.protocol!=="https:"||u.username||u.password)return null;
    const m=/^\/([A-Za-z0-9_]{1,15})\/status\/(\d{10,25})(?:\/(?:photo|video)\/\d+)?\/?$/.exec(u.pathname);
    if(!m)return null;
    return {source_id:m[2],author_handle:m[1].toLowerCase(),source_url:"https://x.com/"+m[1]+"/status/"+m[2]};
  }catch{return null;}
}
export function xDomSnapshot() {
  const clean=t=>String(t||"").replace(/\r\n?/g,"\n").replace(/\u00a0/g," ").replace(/[\u200b\ufeff]/g,"").trim();
  const visible=e=>{if(!e||e.closest('[aria-hidden="true"]'))return false;const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.visibility!=="hidden"&&s.display!=="none"&&Number(s.opacity)>.01;};
  const idFrom=h=>/\/([A-Za-z0-9_]{1,15})\/status\/(\d{10,25})(?:\/|$)/.exec(h||"");
  const rich=e=>{
    if(!e)return "";
    const walk=n=>{if(n.nodeType===3)return n.nodeValue||"";if(n.nodeType!==1)return "";if(n.tagName==="IMG")return n.alt||"";if(n.tagName==="BR")return "\n";return [...n.childNodes].map(walk).join("");};
    const blocks=[...e.querySelectorAll('[data-block="true"]')];
    return clean(blocks.length?blocks.map(walk).join("\n"):walk(e));
  };
  const posts=[...document.querySelectorAll('article[data-testid="tweet"]')].filter(visible).map(article=>{
    const time=article.querySelector("a[href*='/status/'] time"),a=time?.closest("a"),id=idFrom(a?.getAttribute("href"));
    if(!id)return null;
    const names=article.querySelector('[data-testid="User-Name"]');
    const textNode=article.querySelector('[data-testid="tweetText"]');
    const metric=testid=>{const b=article.querySelector('[data-testid="'+testid+'"]');return b?.getAttribute("aria-label")||b?.innerText||null;};
    const links=[...article.querySelectorAll('a[href]')].map(a=>({url:a.href,text:clean(a.innerText)})).filter(a=>a.text);
    const views=[...article.querySelectorAll('a[href]')].find(a=>a.getAttribute("href")?.endsWith("/"+id[2]+"/analytics"));
    return {source_id:id[2],source_url:"https://x.com/"+id[1]+"/status/"+id[2],
      author:clean(names?.innerText).split("\n").filter(t=>t&&!t.startsWith("@")&&t!=="·")[0]||id[1],author_handle:id[1].toLowerCase(),author_id:id[1].toLowerCase(),
      text:rich(textNode),published_at:time?.getAttribute("datetime")||null,published_label:time?.textContent||null,
      metrics_raw:{replies:metric("reply"),reposts:metric("retweet"),likes:metric("like")||metric("unlike"),bookmarks:metric("bookmark")||metric("removeBookmark"),views:views?.innerText||null},
      media:[...article.querySelectorAll('[data-testid="tweetPhoto"] img,video')].slice(0,6).map(e=>e.tagName==="VIDEO"?{type:"video",poster:e.poster||null}:{type:"image",url:e.currentSrc||e.src,alt:e.alt||""}),
      links:links.slice(0,12),promoted:/(?:^|\n)(?:广告|Promoted|Ad)(?:\n|$)/.test(article.innerText||""),
      truncated:Boolean(article.querySelector('[data-testid="tweet-text-show-more-link"]')),
      observed_at:new Date().toISOString()};
  }).filter(Boolean);
  const editors=[...document.querySelectorAll('main [data-testid="tweetTextarea_0"][contenteditable="true"]')].filter(visible);
  const editor=editors.length===1?editors[0]:null;
  const cell=editor?.closest('[data-testid="cellInnerDiv"]'),parentTime=cell?.querySelector('article[data-testid="tweet"] a[href*="/status/"] time');
  const parent=idFrom(parentTime?.closest("a")?.getAttribute("href"));
  const send=[...document.querySelectorAll('main [data-testid="tweetButtonInline"]')].filter(visible);
  const alerts=[...document.querySelectorAll('[role="alert"]')].filter(visible).map(e=>clean(e.innerText)).filter(Boolean);
  const profile=document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
  const menu=document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
  const pathId=idFrom(location.pathname)?.[2]||null;
  return {url:location.href,source_id:pathId,posts,alerts,
    account:{profile_href:profile?.getAttribute("href")||null,account_text:clean(menu?.innerText),login:/\/(?:i\/flow\/login|i\/jf\/onboarding\/web|login|account\/access)(?:\/|\?|$)/.test(location.pathname),observed_at:new Date().toISOString()},
    composer:{present:Boolean(editor),count:editors.length,text:rich(editor),token:editor?.getAttribute("data-xpicks-comment-token")||null,
      source_id:parent?.[2]||null,submit_token:send[0]?.getAttribute("data-xpicks-comment-submit")||null,can_send:send.length===1&&!send[0].disabled&&send[0].getAttribute("aria-disabled")!=="true",
      attachments:Boolean(cell?.querySelector('[data-testid="attachments"],[data-testid="mediaAttachments"]')),
      dialog:Boolean(document.querySelector('[role="dialog"] [contenteditable="true"]'))}};
}
export async function inspectX(page){return page.evaluate(xDomSnapshot);}
export function verifyXSnapshot(view,expected) {
  const href=/^\/([A-Za-z0-9_]{1,15})\/?$/.exec(view.account?.profile_href||"")?.[1]?.toLowerCase();
  const handles=(view.account?.account_text||"").match(/@[A-Za-z0-9_]{1,15}\b/g)||[];
  if(!href||view.account?.login)throw fail("COMMENT_X_LOGIN_REQUIRED","X 需要登录或验证；任务保留在当前 Space。",{platform:"x",needs_user_action:true});
  if(href!==expected.handle?.toLowerCase()||!handles.some(h=>h.slice(1).toLowerCase()===href))throw fail("COMMENT_X_ACCOUNT_MISMATCH","X 当前账户和已绑定的发评账户不一致。",{platform:"x",needs_user_action:true});
  return {...expected,display_name:(view.account.account_text||"").split("\n")[0]||expected.display_name,verified_at:view.account.observed_at||now()};
}
export async function verifyXAccount(page,expected) {
  await page.waitForFunction(()=>document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')||/\/(?:login|account\/access)/.test(location.pathname),undefined,{timeout:20000}).catch(()=>{});
  return verifyXSnapshot(await inspectX(page),expected);
}
export function numericMetric(raw) {
  if(!raw)return null;
  const m=String(raw).replace(/,/g,"").match(/(\d+(?:\.\d+)?)\s*([万亿kKmMbB]?)/);
  if(!m)return null;
  return Number(m[1])*({"万":10000,"亿":1e8,k:1e3,m:1e6,b:1e9}[m[2].toLowerCase()]||1);
}
export function normalizeXPost(post,account,context=[]) {
  return {...post,platform:"x",account,context,metrics:Object.fromEntries(Object.entries(post.metrics_raw||{}).map(([k,v])=>[k,numericMetric(v)])),
    evidence:{kind:"rendered_post",observed_at:post.observed_at,source_url:post.source_url}};
}
export function guardXNavigation(view,approval=null) {
  const c=view.composer;
  if(c?.dialog||c?.attachments)throw fail("COMMENT_USER_EDITING","X 页面有其他草稿或附件，已保留。",{needs_user_action:true});
  if(c?.text&&!(approval&&c.token===approval.digest&&c.source_id===approval.source_id&&plain(c.text)===plain(approval.text)))throw fail("COMMENT_USER_EDITING","X 回复框已有内容，已保留，请先处理草稿。",{needs_user_action:true});
}
export async function openXSource(page,source,approval=null) {
  const identity=xIdentity(source);
  if(!identity)throw fail("COMMENT_TARGET_INVALID","无效的 X 原帖地址。");
  const before=await inspectX(page);guardXNavigation(before,approval);
  if(before.source_id!==identity.source_id)await page.goto(identity.source_url,{timeout:45000});
  await page.waitForFunction(id=>[...document.querySelectorAll('article[data-testid="tweet"] a[href*="/status/"] time')].some(t=>new RegExp("/status/"+id+"(?:/|$)").test(t.closest("a")?.getAttribute("href")||"")),identity.source_id,{timeout:20000}).catch(()=>{});
  await page.waitForFunction(()=>document.querySelector('main [data-testid="tweetTextarea_0"]')||document.querySelector('main [data-testid="tweetButtonInline"]'),undefined,{timeout:8000}).catch(()=>{});
  let view=await inspectX(page);
  const target=view.posts.find(p=>p.source_id===identity.source_id);
  if(view.posts.length===1&&numericMetric(target?.metrics_raw?.replies)>0) {
    await page.waitForFunction(()=>document.querySelectorAll('article[data-testid="tweet"]').length>1,undefined,{timeout:8000}).catch(()=>{});
    view=await inspectX(page);
  }
  if(approval?.account)verifyXSnapshot(view,approval.account);
  else if(view.account?.login||!view.account?.profile_href)throw fail("COMMENT_X_LOGIN_REQUIRED","X 需要登录或验证；任务保留在当前 Space。",{platform:"x",needs_user_action:true});
  if(view.source_id!==identity.source_id||!view.posts.some(p=>p.source_id===identity.source_id))throw fail("COMMENT_X_POST_UNAVAILABLE","原帖没有完整加载或已不可见。");
  return view;
}
export async function prepareXComment(page,approval) {
  let view=await inspectX(page);verifyXSnapshot(view,approval.account);guardXNavigation(view,approval);
  const c=view.composer;
  if(view.source_id!==approval.source_id||c.source_id!==approval.source_id||!c.present||c.count!==1)throw fail("COMMENT_X_REPLY_UNAVAILABLE","无法确认原帖对应的回复框；没有发送。");
  if(c.text&&!(c.token===approval.digest&&plain(c.text)===plain(approval.text)))throw fail("COMMENT_USER_EDITING","X 回复草稿有修改，已保留。",{needs_user_action:true});
  if(!c.text) {
    const bound=await page.evaluate(({token,source})=>{
      const editors=[...document.querySelectorAll('main [data-testid="tweetTextarea_0"][contenteditable="true"]')].filter(e=>e.getBoundingClientRect().width>0);
      if(editors.length!==1||editors[0].innerText.trim()||!location.pathname.includes("/status/"+source))return false;
      editors[0].setAttribute("data-xpicks-comment-token",token);return true;
    },{token:approval.digest,source:approval.source_id});
    if(!bound)throw fail("COMMENT_USER_EDITING","回复框已变化，已停止填写。",{needs_user_action:true});
    await page.fill(X_EDITOR,approval.text);
  }
  view=await inspectX(page);verifyXSnapshot(view,approval.account);
  if(view.source_id!==approval.source_id||view.composer.source_id!==approval.source_id||view.composer.token!==approval.digest||plain(view.composer.text)!==plain(approval.text)||!view.composer.can_send)throw fail("COMMENT_X_DRAFT_NOT_READY","回复文本、原帖或发送状态未能核对一致；没有发送。");
  const marked=await page.evaluate(token=>{
    const e=document.querySelector('main [data-testid="tweetTextarea_0"][contenteditable="true"]'),b=document.querySelector('main [data-testid="tweetButtonInline"]');
    if(!e||e.getAttribute("data-xpicks-comment-token")!==token||!b||b.disabled)return false;
    b.setAttribute("data-xpicks-comment-submit",token);
    const invalidate=()=>b.removeAttribute("data-xpicks-comment-submit");
    e.addEventListener("input",invalidate,true);
    const observer=new MutationObserver(invalidate);
    observer.observe(e,{childList:true,characterData:true,subtree:true});
    return true;
  },approval.digest);
  if(!marked)throw fail("COMMENT_DRAFT_CHANGED","回复按钮发生变化，没有发送。");
  return view;
}
export async function clearOwnXDraft(page,approval) {
  const v=await inspectX(page);
  if(v.composer.token!==approval.digest||plain(v.composer.text)!==plain(approval.text)||v.source_id!==approval.source_id)throw fail("COMMENT_USER_EDITING","Only an unchanged draft owned by this action may be cleared.");
  await page.fill(X_EDITOR,"");
  return inspectX(page);
}
export function selectXReceipt(view,approval,marker) {
  if(view.source_id!==approval.source_id||!view.posts?.some(p=>p.source_id===approval.source_id))return null;
  const before=new Set(marker.baseline_ids||[]),start=Date.parse(marker.created_at);
  const matches=view.posts.filter(p=>p.source_id!==approval.source_id&&!before.has(p.source_id)&&p.author_handle?.toLowerCase()===approval.account.handle.toLowerCase()&&plain(p.text)===plain(approval.text)&&
    Number.isFinite(Date.parse(p.published_at))&&Date.parse(p.published_at)>=start-2000&&Date.parse(p.published_at)<=Date.now()+10000);
  if(matches.length!==1)return null;
  const p=matches[0];
  return {platform:"x",source_url:approval.source_url,comment_url:p.source_url,text:approval.text,account:approval.account,observed_at:now(),
    evidence:{kind:"visible_own_reply",parent_source_id:approval.source_id,comment_id:p.source_id,author_handle:p.author_handle,text:p.text,posted_at:p.published_at,observed_at:p.observed_at}};
}
export async function submitXComment(page,approval,authorization) {
  if(authorization?.allowed!==true||authorization.approval_digest!==approval.digest)throw fail("COMMENT_PERMIT_REQUIRED","No atomic local submission permit.");
  const v=await inspectX(page);verifyXSnapshot(v,approval.account);
  if(v.source_id!==approval.source_id||v.composer.source_id!==approval.source_id||v.composer.token!==approval.digest||v.composer.submit_token!==approval.digest||plain(v.composer.text)!==plain(approval.text)||!v.composer.can_send)throw fail("COMMENT_DRAFT_CHANGED","回复草稿在发送前发生变化，已保留；没有点击。",{needs_user_action:true});
  return page.click(X_SEND+'[data-xpicks-comment-submit="'+approval.digest+'"]',{label:"发布已确认的评论"});
}
export function confirmXParent(view,receipt,approval,marker) {
  const commentId=receipt?.evidence?.comment_id;
  if(!commentId||view.source_id!==commentId)return null;
  const rows=(view.posts||[]).filter(p=>!p.promoted),index=rows.findIndex(p=>p.source_id===commentId);
  const own=rows[index],parent=rows[index-1],expected=xIdentity(approval.source_url);
  if(index<1||parent?.source_id!==approval.source_id||parent.author_handle?.toLowerCase()!==expected?.author_handle||
    own.author_handle?.toLowerCase()!==approval.account.handle.toLowerCase()||plain(own.text)!==plain(approval.text)||
    !Number.isFinite(Date.parse(own.published_at))||Date.parse(own.published_at)<Date.parse(marker.created_at)-2000)return null;
  return {...receipt,observed_at:now(),evidence:{...receipt.evidence,direct_parent_source_id:parent.source_id,verification_url:receipt.comment_url,direct_parent_verified_at:now()}};
}
export async function reconcileXComment(page,approval,marker,{wait=true}={}) {
  if(wait)await page.waitForFunction(({text,handle,ids})=>[...document.querySelectorAll('article[data-testid="tweet"]')].some(a=>{
    const t=a.querySelector('[data-testid="tweetText"]'),time=a.querySelector('a[href*="/status/"] time'),link=time?.closest("a")?.getAttribute("href")||"";
    return t?.innerText?.trim()===text.trim()&&link.toLowerCase().includes("/"+handle.toLowerCase()+"/status/")&&!ids.some(id=>link.includes("/status/"+id));
  }),{text:approval.text,handle:approval.account.handle,ids:marker.baseline_ids||[]},{timeout:18000}).catch(()=>{});
  const view=await inspectX(page);verifyXSnapshot(view,approval.account);
  const candidate=selectXReceipt(view,approval,marker);
  if(!candidate||view.composer?.text)return {view,receipt:null};
  // Reading the new reply's own page exposes its direct parent as the preceding
  // conversation article; an unrelated/new nested reply cannot satisfy this proof.
  await page.goto(candidate.comment_url,{timeout:45000});
  await page.waitForFunction(({parent,comment})=>{
    const ids=[...document.querySelectorAll('article[data-testid="tweet"] a[href*="/status/"] time')].map(t=>/\/status\/(\d+)/.exec(t.closest("a")?.getAttribute("href")||"")?.[1]);
    return ids.includes(parent)&&ids.includes(comment);
  },{parent:approval.source_id,comment:candidate.evidence.comment_id},{timeout:15000}).catch(()=>{});
  const proof=await inspectX(page);verifyXSnapshot(proof,approval.account);
  return {view:proof,receipt:confirmXParent(proof,candidate,approval,marker)};
}
