import assert from "node:assert/strict";
import test from "node:test";
import {mergeChannelPosts} from "./research_channels.mjs";

const post=(n,extra={})=>({source_id:String(2123456789012345600n+BigInt(n)),
  source_url:"https://x.com/author/status/"+String(2123456789012345600n+BigInt(n)),
  author:"Author",author_handle:"author",text:"Visible text",
  published_at:"2026-12-11T06:00:00Z",observed_at:"2026-12-11T07:00:00Z",
  truncated:true,media:[{type:"video",poster:"https://pbs.twimg.com/example"}],metrics_raw:{views:"1200"},
  ...extra});
test("read-only channel evidence deduplicates and excludes invalid and promoted posts",()=>{
 const result=mergeChannelPosts([], [post(1),post(1),post(2,{promoted:true}),post(3,{source_url:"https://example.com/status/123"}),post(4,{published_at:null}),post(5)],"艺术");
 assert.equal(result.length,2);
 assert.equal(result[0].channel,"艺术");assert.equal(result[0].original_media_verified,false);
 assert.equal(result[0].truncated,true);assert.equal(result[0].evidence,"rendered_feed_observation");
 assert.equal(mergeChannelPosts(result,[post(6),post(7)],"艺术",3).length,3);
});
