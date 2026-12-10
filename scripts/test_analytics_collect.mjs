import test from "node:test";
import assert from "node:assert/strict";
import {
  parseCsv, exportDate, exactMetric, normalizeExports, xPostIdentity,
  mediaFromObservation, isOffTopic,
} from "./analytics_csv.mjs";

const overview="Date,Impressions,Likes,Engagements,New follows,Unfollows\n\"Wed, Dec 9, 2026\",30,0,2,1,0\n\"Thu, Dec 10, 2026\",10,1,1,0,0\n";
const posts='Post id,Date,Post text,Post Link,Impressions,Likes,Engagements,Bookmarks\n100,"Wed, Dec 9, 2026","Tech, ""hello""",https://x.com/example/status/100,30,0,2,\n101,"Thu, Dec 10, 2026",reply,https://x.com/example/status/101,10,1,1,0\n';
function sample(extra={}) {
  return normalizeExports({overviewCsv:overview,postsCsv:posts,visibleRows:[{id:"100",images:[]}],expectedHandle:"example",
    collectedAt:"2026-12-10T04:00:00Z",listComplete:true,...extra});
}
test("CSV keeps BOM, commas, escaped quotes and literal multiline body",()=>{
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n"x,\n""y""",z\r\n'),[{a:'x,\n"y"',b:"z"}]);
});
test("Malformed CSV is rejected instead of shifting sensitive account metrics",()=>{
  assert.throws(()=>parseCsv('a,b\n"x,z'),/quoted/);
  assert.throws(()=>parseCsv("a,b\nx,y,z"),/column count/);
  assert.throws(()=>parseCsv("a,a\nx,y"),/duplicate/);
});
test("Export day is parsed without inventing a publish time",()=>{
  assert.equal(exportDate("Wed, Dec 9, 2026"),"2026-12-09");
  assert.equal(exportDate("2026-12-09"),"2026-12-09");
  assert.throws(()=>exportDate("2026-02-31"),/Invalid/);
  const post=sample().posts[0];
  assert.equal(post.published_at,null);assert.equal(post.published_precision,"day");
  assert.equal(post.published_date_basis,"platform_export_day");
});
test("Zero remains exact while missing is unknown; abbreviated CSV numbers are rejected",()=>{
  assert.deepEqual(exactMetric("0"),{value:0,display:"0",precision:"exact"});
  assert.equal(exactMetric("").value,null);
  assert.equal(exactMetric("12,345").value,12345);
  assert.throws(()=>exactMetric("1.2K"),/exact/);
  const post=sample().posts[0];
  assert.equal(post.metrics.likes,0);assert.equal(post.metrics.bookmarks,null);
  assert.equal(post.metrics.views,null);assert.equal(post.metrics.impressions,30);
});
test("CSV replies cannot silently become main posts",()=>{
  const result=sample();
  assert.equal(result.posts.length,1);
  assert.equal(result.coverage.official_content_rows,2);
  assert.equal(result.coverage.unclassified_csv_rows,1);
  assert.equal(result.account_metrics.metrics.impressions,40);
});
test("All CSV authors and IDs must match the verified account",()=>{
  assert.throws(()=>sample({postsCsv:posts.replace("example/status/101","another/status/101")}),/author or ID/);
  assert.throws(()=>sample({postsCsv:posts.replace("status/100","status/109")}),/author or ID/);
  assert.equal(xPostIdentity("https://evil.example/example/status/100"),null);
  assert.equal(xPostIdentity("https://x.com/example/status/100/history"),null);
});
test("Quote time uses outer author link, never its quoted timestamp or edit history",()=>{
  const detail={id:"100",kind:"quote",text:"Visible copy",links:[
    {href:"https://x.com/someone/status/1",datetime:"2026-12-01T00:00:00Z"},
    {href:"https://x.com/example/status/100/history",datetime:"2026-12-09T19:00:00Z"},
    {href:"https://x.com/example/status/100",datetime:"2026-12-09T17:32:52Z"},
  ]};
  let post=sample({postDetails:[detail]}).posts[0];
  assert.equal(post.published_at,"2026-12-09T17:32:52.000Z");assert.equal(post.kind,"quote");
  detail.links=detail.links.slice(0,2);
  post=sample({postDetails:[detail]}).posts[0];assert.equal(post.published_at,null);
});
test("Receipt completion time does not become a claimed exact publish time",()=>{
  const post=sample({knownPosts:[{id:"100",url:"https://x.com/example/status/100",event_id:"event",scope:"ai",published_at:"2026-12-10T00:00:00Z"}]}).posts[0];
  assert.equal(post.event_id,"event");assert.equal(post.scope,"ai");
  assert.equal(post.published_at,null);assert.equal(post.scope_source,"publication_record");
});
test("Mutual-follow posts cannot acquire technical strategy authority through AI hashtags",()=>{
  assert.ok(isOffTopic("#AI #蓝V互关 真诚交友"));
  const post=sample({postsCsv:posts.replace('Tech, ""hello""',"#AI 蓝V互关"),
    knownPosts:[{id:"100",event_id:"event",scope:"ai"}]}).posts[0];
  assert.equal(post.analysis_exclusion,"off_topic");
});
test("Unverified scope and declared-but-unproven topic labels are not accepted",()=>{
  assert.equal(sample().posts[0].analysis_exclusion,"unverified_topic");
  assert.equal(sample({classification:[{id:"100",scope:"ai",scope_source:"verified_content"}]}).posts[0].scope,"unknown");
  const post=sample({classification:[{id:"100",scope:"ai",scope_source:"verified_content",reason:"Visible text describes a model demo."}]}).posts[0];
  assert.equal(post.scope,"ai");
});
test("Media classification only uses observed poster evidence, excluding avatars",()=>{
  assert.equal(mediaFromObservation({images:[{src:"https://pbs.twimg.com/profile_images/a.jpg"}]}),"text");
  assert.equal(mediaFromObservation({images:[{src:"https://pbs.twimg.com/amplify_video_thumb/a.jpg",alt:"Video thumbnail"}]}),"video");
  assert.equal(mediaFromObservation({images:[{src:"https://pbs.twimg.com/media/a.jpg"}]}),"image");
  assert.equal(mediaFromObservation({images:[{src:"https://pbs.twimg.com/amplify_video_thumb/a.jpg"},{src:"https://pbs.twimg.com/media/a.jpg"}]}),"mixed");
});
test("Absent observed post is recorded as a coverage gap, not filled from another ID",()=>{
  const result=sample({visibleRows:[{id:"999",images:[]}]});
  assert.equal(result.posts.length,0);assert.equal(result.coverage.unavailable.length,1);
});

import { detailPlan, verifiedClassifications, textFingerprint, updateEvidenceCache } from "./analytics_cache.mjs";
import { collectAnalytics } from "./analytics_collect.mjs";
import path from "node:path";

test("Manual and scheduled calls cannot write raw account data into the public repository",async()=>{
  const output=path.resolve("public-analytics-test");
  await assert.rejects(()=>collectAnalytics({expected_handle:"example",output_dir:output,
    output_file:path.join(output,"snapshot.json"),workspace_file:path.join(output,"workspace.json")}),/private analytics directory/);
});
test("Original prompt lock survives collection even when the copy has no prompt heading",()=>{
  const post=sample({knownPosts:[{id:"100",event_id:"event",scope:"art",prompt_locked:true}]}).posts[0];
  assert.equal(post.prompt_locked,true);
});
test("Twenty-four detail samples span chronology without using popularity rank",()=>{
  const candidates=Array.from({length:100},(_,i)=>({id:String(1000+i),author:"example",scope:"game",published_date:"2026-11-"+String(1+Math.floor(i/4)).padStart(2,"0"),metrics:{impressions:(i*233)%10000}}));
  const plan=detailPlan(candidates,{},24);
  assert.equal(plan.selected.length,24);assert.equal(plan.selected[0],"1000");assert.equal(plan.selected.at(-1),"1099");
  const reversed=candidates.map(p=>({...p,metrics:{impressions:1}})).reverse();
  assert.deepEqual(detailPlan(reversed,{},24).selected,plan.selected);
  assert.equal(new Set(plan.selected).size,24);
});
test("Cached canonical times free the detail budget for other posts",()=>{
  const candidates=[{id:"100",author:"example",scope:"ai",published_date:"2026-12-09"},{id:"101",author:"example",scope:"game",published_date:"2026-12-09"}];
  const cache={posts:{"100":{time:{published_at_source:"platform",published_at:"2026-12-09T10:00:00Z",timestamp_url:"https://x.com/example/status/100",observed_at:"2026-12-10T00:00:00Z"}}}};
  const plan=detailPlan(candidates,cache,24);
  assert.equal(plan.cached.length,1);assert.deepEqual(plan.selected,["101"]);
  cache.posts["100"].time.timestamp_url="https://x.com/another/status/100";
  assert.equal(detailPlan(candidates,cache,24).cached.length,0);
});
test("Verified topic cache is discarded when post text changed",()=>{
  const cache={posts:{"100":{classification:{scope:"ai",scope_source:"verified_content",reason:"Reviewed visible model demo",
    post_text_sha256:textFingerprint("Old text")}}}};
  assert.equal(verifiedClassifications([{"Post id":"100","Post text":"Old text"}],[],cache).length,1);
  assert.equal(verifiedClassifications([{"Post id":"100","Post text":"New text"}],[],cache).length,0);
});
