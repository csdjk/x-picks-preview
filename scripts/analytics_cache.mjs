/** Private collection caches only retain observed timestamp/topic evidence. */
import { createHash } from "node:crypto";
import { xPostIdentity } from "./analytics_csv.mjs";

export function textFingerprint(value) {
  return createHash("sha256").update(String(value ?? "").replace(/\s+/g," ").trim(),"utf8").digest("hex");
}
export function verifiedClassifications(rows, requested = [], cache = {}) {
  const requestedById = new Map(requested.map(r=>[String(r.id),r]));
  const result=[];
  for(const row of rows){
    const id=String(row["Post id"]),digest=textFingerprint(row["Post text"]);
    const explicit=requestedById.get(id),remembered=cache.posts?.[id]?.classification;
    if(explicit?.scope_source==="verified_content" && explicit.reason) result.push({...explicit,post_text_sha256:digest});
    else if(remembered?.scope_source==="verified_content" && remembered.post_text_sha256===digest && remembered.reason) result.push({...remembered,id});
  }
  return result;
}
export function detailPlan(posts, cache = {}, budget = 24) {
  const cached=[],fresh=[];
  for(const post of posts){
    const time=cache.posts?.[post.id]?.time;
    const identity=xPostIdentity(time?.timestamp_url);
    if(time?.published_at_source==="platform" && identity?.id===post.id && identity.handle===post.author &&
       Number.isFinite(Date.parse(time.published_at))){
      cached.push({...time,id:post.id,from_cache:true});
    } else if(!post.analysis_exclusion && ["ai","game","github","art"].includes(post.scope)){
      fresh.push(post);
    }
  }
  fresh.sort((a,b)=>(a.published_date||"").localeCompare(b.published_date||"")||a.id.localeCompare(b.id));
  const count=Math.min(Math.max(0,Math.trunc(budget)),fresh.length);
  const selected=[];
  for(let i=0;i<count;i++){
    const index=count===1 ? Math.floor((fresh.length-1)/2) : Math.round(i*(fresh.length-1)/(count-1));
    selected.push(fresh[index].id);
  }
  return {cached,selected};
}
export function updateEvidenceCache(previous, collection, csvRows, labels) {
  const output={version:1,owner:"x-picks-analytics/v1",handle:collection.account.handle,updated_at:collection.collected_at,
    posts:{...(previous?.posts||{})}};
  const labelMap=new Map(labels.map(r=>[String(r.id),r]));
  const rowMap=new Map(csvRows.map(r=>[String(r["Post id"]),r]));
  for(const post of collection.posts){
    const saved={...(output.posts[post.id]||{})};
    const publicEvidence=post.evidence?.find(e=>e.url===post.url);
    if(post.published_at && post.published_at_source==="platform"){
      saved.time={id:post.id,author:post.author,published_at:post.published_at,published_at_source:"platform",
        timestamp_url:post.url,kind:post.kind,observed_at:publicEvidence?.observed_at||post.observed_at};
    }
    const label=labelMap.get(post.id),row=rowMap.get(post.id);
    if(label?.scope_source==="verified_content" && label.reason && row){
      saved.classification={...label,post_text_sha256:textFingerprint(row["Post text"])};
    }
    if(Object.keys(saved).length)output.posts[post.id]=saved;
  }
  return output;
}
