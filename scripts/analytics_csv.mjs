/**
 * X official-export normalization. Pure functions: no browser, network or writes.
 * Dates and missing values retain their original precision. CSV exports contain
 * replies, so only IDs observed in X's Posts filter become main-post records.
 */
export const POST_METRICS = Object.freeze({
  Impressions: "impressions", Likes: "likes", Engagements: "engagements",
  Bookmarks: "bookmarks", Shares: "shares", "New follows": "follows",
  Replies: "replies", Reposts: "reposts", "Profile visits": "profile_visits",
  "Detail Expands": "detail_expands", "URL Clicks": "link_clicks",
  "Hashtag Clicks": "hashtag_clicks", "Permalink Clicks": "permalink_clicks",
  "Media views": "media_views", "Video views": "video_views",
});
export const OVERVIEW_METRICS = Object.freeze({
  ...POST_METRICS, Unfollows: "unfollows", "Create Post": "posts_created",
});
const METRIC_KEYS = [...new Set(["views", ...Object.values(POST_METRICS)])];
const SCOPES = new Set(["game", "ai", "github", "art"]);
const MEDIA_TYPES = new Set(["video", "image", "text", "mixed", "unknown"]);
const MONTHS = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
export const OVERVIEW_URL = "https://x.com/i/account_analytics";
export const CONTENT_URL = "https://x.com/i/account_analytics/content?type=posts&sort=date&dir=desc&days=28";

export function parseCsv(input) {
  const text = String(input ?? "").replace(/^\uFEFF/, "");
  const matrix = [];
  let row = [], field = "", quoted = false, quoteClosed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; quoteClosed = true; }
      } else field += c;
    } else if (c === '"' && field === "" && !quoteClosed) quoted = true;
    else if (c === "," || c === "\n" || c === "\r") {
      row.push(field); field = ""; quoteClosed = false;
      if (c !== ",") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        if (row.some(v => v !== "")) matrix.push(row);
        row = [];
      }
    } else {
      if (quoteClosed && c.trim()) throw new Error("CSV contains data after a closing quote");
      if (!quoteClosed) field += c;
    }
  }
  if (quoted) throw new Error("CSV ends inside a quoted field");
  if (field !== "" || row.length) { row.push(field); matrix.push(row); }
  if (!matrix.length) throw new Error("CSV is empty");
  const headers = matrix.shift().map(h => h.trim());
  if (new Set(headers).size !== headers.length) throw new Error("CSV has duplicate columns");
  return matrix.map((values, index) => {
    if (values.length !== headers.length) throw new Error("CSV row " + (index + 2) + " has a different column count");
    return Object.fromEntries(headers.map((h, i) => [h, values[i]]));
  });
}

export function normalizeHandle(value) {
  const handle = String(value ?? "").trim().replace(/^@/, "");
  if (!/^[a-zA-Z0-9_]{1,15}$/.test(handle)) throw new Error("Expected X handle is invalid");
  return handle.toLowerCase();
}

export function xPostIdentity(value) {
  let url;
  try { url = new URL(String(value)); } catch { return null; }
  if (!["x.com", "www.x.com", "twitter.com", "www.twitter.com"].includes(url.hostname.toLowerCase())) return null;
  const m = /^\/([a-zA-Z0-9_]{1,15})\/status\/(\d+)\/?$/.exec(url.pathname);
  return m ? { handle: m[1].toLowerCase(), id: m[2], url: "https://x.com/" + m[1].toLowerCase() + "/status/" + m[2] } : null;
}

export function exportDate(value) {
  const raw = String(value ?? "").trim();
  let year, month, day;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  const english = /^(?:[A-Za-z]{3},\s*)?([A-Za-z]{3})\s+(\d{1,2}),?\s+(\d{4})$/.exec(raw);
  if (iso) [, year, month, day] = iso;
  else if (english) {
    year = english[3]; month = MONTHS.indexOf(english[1].toLowerCase()) + 1; day = english[2];
  } else throw new Error("Unrecognized platform export date: " + raw);
  const d = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (d.getUTCFullYear() !== Number(year) || d.getUTCMonth() + 1 !== Number(month) || d.getUTCDate() !== Number(day)) throw new Error("Invalid platform export date: " + raw);
  return d.toISOString().slice(0, 10);
}

export function exactMetric(value) {
  const display = String(value ?? "").trim();
  if (!display || /^(?:n\/a|na|null|--|—|-)$/i.test(display)) return { value: null, display, precision: "unknown" };
  const numeric = display.replace(/,/g, "");
  if (!/^\d+$/.test(numeric)) throw new Error("Official CSV metric is not an exact nonnegative integer: " + display);
  const result = Number(numeric);
  if (!Number.isSafeInteger(result)) throw new Error("Official CSV metric exceeds safe integer precision");
  return { value: result, display, precision: "exact" };
}

function readMetrics(row, mapping, includeViews = false) {
  const metrics = {}, precision = {}, display = {};
  if (includeViews) for (const key of METRIC_KEYS) { metrics[key] = null; precision[key] = "unknown"; display[key] = ""; }
  for (const [column, key] of Object.entries(mapping)) {
    if (!(column in row) && !includeViews) continue;
    const parsed = exactMetric(row[column]);
    metrics[key] = parsed.value; precision[key] = parsed.precision; display[key] = parsed.display;
  }
  return { metrics, metric_precision: precision, metric_display: display };
}

export function mediaFromObservation(row) {
  const images = (row?.images || []).filter(x => x && !/\/profile_images\//i.test(x.src || ""));
  const video = images.some(x => /video thumbnail/i.test(x.alt || "") || /\/(?:amplify_video_thumb|ext_tw_video_thumb)\//i.test(x.src || ""));
  const picture = images.some(x => /\/media\//i.test(x.src || ""));
  if (video && picture) return "mixed";
  if (video) return "video";
  if (picture) return "image";
  return images.length ? "unknown" : "text";
}

export function isOffTopic(text) {
  return /互关|互粉|回关|互fo|follow\s*(?:for|4)\s*follow|#?互赞/i.test(String(text ?? ""));
}

function precisePublishedAt(detail, identity) {
  if (!detail) return null;
  if (detail.published_at && detail.published_at_source === "platform" &&
      detail.timestamp_url && xPostIdentity(detail.timestamp_url)?.id === identity.id &&
      xPostIdentity(detail.timestamp_url)?.handle === identity.handle &&
      Number.isFinite(Date.parse(detail.published_at))) return new Date(detail.published_at).toISOString();
  // A quote's nested time, and a /history edit timestamp, are not creation time.
  for (const item of detail.links || []) {
    const match = xPostIdentity(item.href);
    if (match?.id === identity.id && match.handle === identity.handle &&
        item.datetime && Number.isFinite(Date.parse(item.datetime))) return new Date(item.datetime).toISOString();
  }
  return null;
}

export function normalizeExports({
  overviewCsv, postsCsv, visibleRows, expectedHandle, collectedAt,
  knownPosts = [], postDetails = [], classification = [], maxPosts = 300,
  listComplete = false, listSource = CONTENT_URL,
  observations = {}, unavailable = [],
}) {
  const handle = normalizeHandle(expectedHandle);
  const observedAt = collectedAt || new Date().toISOString();
  const overview = parseCsv(overviewCsv);
  const content = parseCsv(postsCsv);
  if (!overview.length || !("Impressions" in overview[0]) || !("Date" in overview[0])) throw new Error("Overview CSV schema changed");
  if (content.length && (!("Post id" in content[0]) || !("Post Link" in content[0]) || !("Impressions" in content[0]))) throw new Error("Content CSV schema changed");
  const series = overview.map(row => ({ date: exportDate(row.Date), ...readMetrics(row, OVERVIEW_METRICS) })).sort((a,b)=>a.date.localeCompare(b.date));
  if (new Set(series.map(r => r.date)).size !== series.length) throw new Error("Overview CSV repeats a day");
  const start = series[0].date, end = series.at(-1).date;
  const totalMetrics = {}, totalPrecision = {}, totalDisplay = {};
  for (const key of new Set(series.flatMap(r => Object.keys(r.metrics)))) {
    const values = series.map(r => r.metrics[key]);
    totalMetrics[key] = values.every(v => v !== null && v !== undefined) ? values.reduce((a,b)=>a+b,0) : null;
    totalPrecision[key] = totalMetrics[key] === null ? "unknown" : "exact";
    totalDisplay[key] = totalMetrics[key] === null ? "" : String(totalMetrics[key]);
  }
  const contentById = new Map();
  for (const row of content) {
    const identity = xPostIdentity(row["Post Link"]);
    if (!identity || identity.handle !== handle || identity.id !== String(row["Post id"]).trim()) throw new Error("Content export author or ID does not match the verified account");
    if (contentById.has(identity.id)) throw new Error("Content export repeats a post ID");
    contentById.set(identity.id, { row, identity });
  }
  const known = new Map(knownPosts.map(item => [String(item.id || xPostIdentity(item.url)?.id || ""), item]));
  const labels = new Map(classification.map(item => [String(item.id), item]));
  const details = new Map(postDetails.map(item => [String(item.id), item]));
  const uniqueRows = [...new Map((visibleRows || []).filter(r => /^\d+$/.test(String(r.id))).map(r=>[String(r.id),r])).values()];
  const mainPosts = uniqueRows.slice(0, Math.max(1, Math.min(1000, Number(maxPosts) || 300)));
  const missing = [...unavailable], posts = [];
  for (const observation of mainPosts) {
    const found = contentById.get(String(observation.id));
    if (!found) { missing.push({ url: "https://x.com/"+handle+"/status/"+observation.id, reason: "Observed in Posts filter but absent from the downloaded Content CSV" }); continue; }
    const { row, identity } = found;
    const day = exportDate(row.Date);
    if (day < start || day > end) { missing.push({url:identity.url,reason:"Post date falls outside the exported overview period"}); continue; }
    const detail = details.get(identity.id), match = known.get(identity.id), label = labels.get(identity.id);
    if (match?.url && xPostIdentity(match.url)?.handle !== handle) throw new Error("Publication record account conflicts with export account");
    const text = String(detail?.text || row["Post text"] || "");
    const published = precisePublishedAt(detail, identity);
    let scope = "unknown", scopeSource = null;
    if (match && SCOPES.has(match.scope) && (match.event_id || match.scope_source === "publication_record")) { scope = match.scope; scopeSource = "publication_record"; }
    else if (label && SCOPES.has(label.scope) && label.scope_source === "verified_content" && label.reason) { scope = label.scope; scopeSource = "verified_content"; }
    const offTopic = isOffTopic(text) || label?.analysis_exclusion === "off_topic";
    const exclusions = offTopic ? "off_topic" : scope === "unknown" ? "unverified_topic" : null;
    const media = MEDIA_TYPES.has(detail?.media_type) ? detail.media_type : mediaFromObservation(observation);
    const kind = ["post","quote","reply","unknown"].includes(detail?.kind) ? detail.kind : "post";
    posts.push({
      id: identity.id, url: identity.url, author: handle,
      published_at: published, published_date: day, published_precision: published ? "second" : "day",
      published_at_source: published ? "platform" : "unknown", published_date_basis: "platform_export_day",
      text, text_source: detail?.text ? "public_post" : "official_csv",
      text_format: detail?.text ? "visible_text" : "csv_whitespace_collapsed",
      media_type: media, scope, ...(scopeSource ? {scope_source:scopeSource} : {}),
      ...(match?.event_id ? {event_id:match.event_id} : {}),
      kind, kind_source: detail?.kind ? "public_post" : "analytics_posts_filter",
      prompt_locked:match?.prompt_locked===true || label?.prompt_locked===true,
      ...(exclusions ? {analysis_exclusion:exclusions} : {}),
      ...(label?.reason ? {classification_reason:label.reason} : {}),
      ...readMetrics(row,POST_METRICS,true),
      metrics_source:"post_analytics",
      observed_at:observations.posts || observedAt,
      evidence:[
        {url:listSource,observed_at:observations.list || observedAt,label:"Observed in the account analytics Posts filter; excludes unverified CSV rows"},
        {url:CONTENT_URL,observed_at:observations.posts || observedAt,label:"Official Content CSV export; exact integer metrics"},
        ...(detail ? [{url:identity.url,observed_at:detail.observed_at || observedAt,label:"Visible author post; timestamps matched to this post's own link"}] : []),
      ],
    });
  }
  return {
    version:1, platform:"x", account:{handle}, window:{start,end,days:series.length,date_basis:"platform_export_day",includes_partial_day:true},
    collected_at:observedAt, posts,
    account_metrics:{metrics:totalMetrics,metric_precision:totalPrecision,metric_display:totalDisplay,
      period:{start,end},source_url:OVERVIEW_URL,observed_at:observations.overview || observedAt,
      aggregation:"sum_of_official_daily_export",includes_posts_and_replies:true},
    account_series:series,
    coverage:{
      requested_posts:Number(maxPosts)||300, observed_posts:posts.length,
      observed_main_post_ids:uniqueRows.length, main_post_list_complete:Boolean(listComplete),
      official_content_rows:content.length, unclassified_csv_rows:content.length-uniqueRows.filter(r=>contentById.has(String(r.id))).length,
      exact_timestamp_posts:posts.filter(p=>p.published_at).length,
      known_publication_posts:posts.filter(p=>p.event_id).length,
      unavailable:missing,
      notes:[
        "Official Content CSV includes replies even when the visible filter is Posts. Only IDs observed in the Posts list are included as main posts; all remaining raw rows retain unknown kind.",
        "Main Posts list can include quote posts. Subtype is only upgraded when a public post was inspected.",
        "Overview metrics cover all account activity in the exported date range; they are not allocated to main posts and need not equal the sum of Content rows.",
        "Export dates have day precision and an unspecified platform day boundary. Local publishing hours are only analyzed for canonical public-post timestamps.",
        "Public views and backend impressions are separate. Views remain null unless separately observed.",
        "Unrelated mutual-follow and unverified topics are excluded from selection-strategy comparisons. CSV whitespace can differ from the rendered copy.",
        ...(listComplete ? [] : ["Main-post list was bounded or could not be confirmed complete; coverage may be partial."]),
      ],
    },
  };
}
