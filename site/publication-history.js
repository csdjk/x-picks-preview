const platformKeys = ['x', 'xhs', 'douyin', 'kuaishou', 'bilibili', 'channels'];
const platformStates = new Set(['queued', 'preparing', 'ready', 'publishing', 'published', 'login', 'user_editing', 'blocked', 'error', 'uncertain', 'cancelled']);
const cacheKey = 'x-picks-publication-history-v1';
const publisherKey = 'x-picks-publisher-v1';
const inBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';
const origin = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(globalThis.location?.hostname || '')
  ? globalThis.location.origin : 'http://127.0.0.1:18741';
const endpoint = new URL('/api/publish/history', origin);
const records = new Map();
const listeners = new Set();
const entries = new Map();
let connection = {loaded: false, loading: false, disconnected: false, saved: true};
let requestPromise;
let refreshTimer;

function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = Object.keys(a), right = Object.keys(b);
  return left.length === right.length && left.every(key => Object.hasOwn(b, key) && same(a[key], b[key]));
}
function epoch(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value && !/^\d+$/.test(value)) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed / 1000;
  }
  return null;
}
function keys(values) {
  return Array.isArray(values) ? platformKeys.filter(key => values.includes(key)) : [];
}
function copyPart(value) {
  if (!object(value) || typeof value.body !== 'string') return null;
  return {body: value.body, ...(typeof value.title === 'string' ? {title: value.title} : {}),
    ...(Array.isArray(value.tags) ? {tags: value.tags.filter(tag => typeof tag === 'string')} : {})};
}
function copySet(value) {
  return Object.fromEntries(platformKeys.flatMap(key => {
    const part = copyPart(value?.[key]);
    return part ? [[key, part]] : [];
  }));
}
export function safePublicationURL(value) {
  try {
    const url = new URL(value);
    const hosts = ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com',
      'www.xiaohongshu.com', 'creator.xiaohongshu.com', 'www.douyin.com', 'creator.douyin.com', 'v.douyin.com',
      'www.kuaishou.com', 'cp.kuaishou.com', 'www.bilibili.com', 'member.bilibili.com', 'b23.tv',
      'channels.weixin.qq.com', 'weixin.qq.com', 'mp.weixin.qq.com'];
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && hosts.includes(url.hostname) ? url.href : null;
  } catch { return null; }
}
export function historyMediaURL(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin || url.search || url.hash || url.username || url.password
        || !/^\/api\/publish\/media\/[a-f0-9]{64}\.[a-z0-9]{1,8}$/i.test(url.pathname)) return null;
    return url.href;
  } catch { return null; }
}
function normalize(value) {
  if (!object(value)) return null;
  const event = typeof value.event === 'string' ? value.event : value.id;
  if (typeof event !== 'string' || !event || event.length > 500) return null;
  const platformReports = {};
  for (const key of platformKeys) {
    const report = value.platforms?.[key];
    if (!object(report) || !platformStates.has(report.state)) continue;
    platformReports[key] = {...clone(report), state: report.state, url: safePublicationURL(report.url),
      published_at: report.state === 'published' ? epoch(report.published_at) : null,
      updated_at: epoch(report.updated_at), copy: copyPart(report.copy)};
  }
  const media = object(value.media_urls) ? Object.fromEntries(['path', 'poster', 'preview_video']
    .map(key => [key, historyMediaURL(value.media_urls[key])])) : null;
  return {id: event, event, title: typeof value.title === 'string' ? value.title : '',
    edition: typeof value.edition === 'string' ? value.edition : '',
    editions: Array.isArray(value.editions) ? [...new Set(value.editions.filter(part => typeof part === 'string'))] : [],
    job_id: typeof value.job_id === 'string' ? value.job_id : '',
    latest_job_id: typeof value.latest_job_id === 'string' ? value.latest_job_id : '',
    resume_job_id: typeof value.resume_job_id === 'string' ? value.resume_job_id : '',
    resume_edition: typeof value.resume_edition === 'string' ? value.resume_edition : '',
    media_available: value.media_available !== false,
    entry: object(value.entry) && value.entry.id === event ? clone(value.entry) : null,
    context_available: value.context_available !== false && object(value.entry) && value.entry.id === event,
    media_urls: media, copy: copySet(value.copy), platforms: platformReports,
    publish_targets: keys(value.publish_targets), published_at: epoch(value.published_at),
    last_published_at: epoch(value.last_published_at), updated_at: epoch(value.updated_at),
    manual: value.manual === true, manual_at: epoch(value.manual_at), manual_updated_at: epoch(value.manual_updated_at)};
}
function latestTime(a, b) { return a == null ? b : b == null ? a : Math.max(a, b); }
function earliestTime(a, b) { return a == null ? b : b == null ? a : Math.min(a, b); }

/** Merge receipts monotonically; a later explicit target can make a pick pending again. */
export function mergePublication(previous, incoming) {
  const next = normalize(incoming);
  if (!next) return previous || null;
  const prior = normalize(previous);
  if (prior && prior.event !== next.event) return previous;
  const current = prior || {platforms: {}, publish_targets: [], editions: [], copy: {}};
  const newer = !prior || (next.updated_at || 0) >= (prior.updated_at || 0);
  const reports = {...current.platforms};
  for (const [key, report] of Object.entries(next.platforms)) {
    const old = reports[key];
    if (old?.state === 'published') {
      if (report.state === 'published') reports[key] = {...old,
        url: old.url || report.url, copy: old.copy || report.copy,
        published_at: earliestTime(old.published_at, report.published_at),
        updated_at: latestTime(old.updated_at, report.updated_at)};
      continue;
    }
    if (!old || report.state === 'published'
        || (report.updated_at || next.updated_at || 0) >= (old.updated_at || current.updated_at || 0)) reports[key] = report;
  }
  const merged = {...current, ...(newer ? next : {}),
    id: next.event, event: next.event, platforms: reports,
    publish_targets: keys([...current.publish_targets, ...next.publish_targets]),
    editions: [...new Set([...current.editions, current.edition, ...next.editions, next.edition].filter(Boolean))],
    updated_at: latestTime(current.updated_at, next.updated_at)};
  // Keep a usable snapshot even when an older server job cannot reconstruct its context.
  const preferred = newer ? next : current;
  const alternate = newer ? current : next;
  merged.entry = preferred.entry || alternate.entry || null;
  merged.context_available = Boolean(merged.entry && (preferred.entry ? preferred.context_available : alternate.context_available));
  merged.title = preferred.title || merged.entry?.title || alternate.title || '';
  merged.edition = preferred.edition || alternate.edition || '';
  merged.job_id = preferred.job_id || alternate.job_id || '';
  merged.latest_job_id = preferred.latest_job_id || alternate.latest_job_id || merged.job_id;
  merged.media_available = preferred.media_available;
  merged.resume_job_id = preferred.resume_job_id || alternate.resume_job_id || merged.job_id;
  merged.resume_edition = preferred.resume_edition || alternate.resume_edition || merged.edition;
  merged.copy = {...alternate.copy, ...preferred.copy};
  merged.media_urls = preferred.media_urls || alternate.media_urls || null;
  const useNextManual = !prior || (next.manual_updated_at || 0) >= (current.manual_updated_at || 0);
  const manual = useNextManual ? next : current;
  merged.manual = manual.manual === true;
  merged.manual_at = manual.manual_at || null;
  merged.manual_updated_at = manual.manual_updated_at || null;
  const successes = Object.values(reports).filter(report => report.state === 'published');
  merged.has_success = successes.length > 0;
  const successTimes = successes.map(report => report.published_at).filter(Number.isFinite);
  merged.published_at = successTimes.length ? Math.min(...successTimes) : earliestTime(current.published_at, next.published_at);
  merged.last_published_at = successTimes.length ? Math.max(...successTimes) : latestTime(current.last_published_at, next.last_published_at);
  merged.completed = merged.publish_targets.length > 0
    ? merged.publish_targets.every(key => reports[key]?.state === 'published')
    : merged.manual;
  if (previous && same(previous, merged)) return previous;
  return merged;
}
function scheduleHistory() {
  if (!inBrowser) return;
  clearTimeout(refreshTimer);
  const busy = [...records.values()].some(record => Object.values(record.platforms)
    .some(report => ['queued', 'preparing', 'publishing'].includes(report.state)));
  if (!document.hidden && busy) refreshTimer = setTimeout(refreshPublications, 5000);
}
function notify(changed, source) {
  const report = {changed, source, connection: {...connection}};
  for (const callback of listeners) {
    try { callback(report); } catch (error) { console.error('Publication history update failed', error); }
  }
}
function persist() {
  try {
    globalThis.localStorage?.setItem(cacheKey, JSON.stringify({version: 1, items: [...records.values()]}));
    connection.saved = true;
  } catch { connection.saved = false; }
}
function mergeOne(value) {
  const event = value?.event || value?.id;
  const prior = records.get(event);
  const merged = mergePublication(prior, value);
  if (!merged || merged === prior) return null;
  records.set(merged.event, merged);
  return merged.event;
}
export function publications() {
  return [...records.values()].filter(item => item.has_success || item.manual || item.publish_targets.length)
    .sort((a, b) => (b.last_published_at || b.manual_at || b.updated_at || 0) - (a.last_published_at || a.manual_at || a.updated_at || 0)
      || a.event.localeCompare(b.event));
}
export function publicationFor(event) { return records.get(event) || null; }
export function historyConnection() { return {...connection}; }
export function subscribePublications(callback) {
  listeners.add(callback);
  return () => listeners.delete(callback);
}
export function ingestPublication(value, source = 'report') {
  const changed = mergeOne(value);
  if (changed) { persist(); notify([changed], source); scheduleHistory(); }
  return publicationFor(value?.event || value?.id);
}
export function ingestPublicationReport(report, context = {}) {
  const job = report?.job || (report?.id && report?.platforms ? report : null);
  const record = report?.record || report?.history || job?.record || job?.history;
  if (record?.event || record?.id) return ingestPublication(record);
  if (!job || !object(job.platforms)) return null;
  const succeeded = Object.entries(job.platforms).filter(([, value]) => value?.state === 'published');
  if (!succeeded.length && !keys(job.publish_targets).length) return null;
  const event = job.event || context.entry?.id;
  if (!event) return null;
  // Older jobs did not store the plan. Prefer per-platform intent; do not count unrelated prepared drafts.
  const targets = Array.isArray(job.publish_targets) ? keys(job.publish_targets)
    : Object.entries(job.platforms).filter(([, value]) => value.state === 'published' || value.intent === 'publish'
      || !value.intent && job.intent === 'publish').map(([key]) => key);
  const part = {id: event, event, edition: job.edition || context.edition || '', job_id: job.id,
    title: context.entry?.title || context.title || '', entry: context.entry?.id === event ? context.entry : null,
    context_available: Boolean(context.entry?.id === event), copy: context.copy || job.copy || {},
    platforms: job.platforms, publish_targets: targets, updated_at: job.updated_at,
    published_at: job.published_at, last_published_at: job.last_published_at};
  return ingestPublication(part, 'legacy');
}
export function rememberManualPublication(entry, edition, date = null) {
  if (!entry?.id) return null;
  return ingestPublication({event: entry.id, entry, edition, title: entry.title, context_available: true,
    manual: true, manual_at: epoch(date), manual_updated_at: Date.now() / 1000}, 'manual');
}
export function forgetManualPublication(event) {
  if (!event) return null;
  return ingestPublication({event, manual: false, manual_at: null, manual_updated_at: Date.now() / 1000}, 'manual');
}
export function historyEntry(record) {
  if (!record) return null;
  const signature = JSON.stringify([record.entry, record.media_urls, record.has_success, record.publish_targets?.length > 0,
    record.entry ? null : [record.event, record.title, record.copy, Object.values(record.platforms || {}).map(part => part.copy)]]);
  const cached = entries.get(record.event);
  if (cached?.signature === signature) return cached.entry;
  const body = record.copy?.x?.body || Object.values(record.platforms || {}).find(part => part.copy?.body)?.copy.body || '';
  const entry = record.entry ? clone(record.entry)
    : {id: record.event, title: record.title || '已发送的选题', body, scope: 'all', media: null};
  entry.id = record.event;
  entry.title ||= record.title || '已发送的选题';
  entry.body ||= body;
  if (record.has_success || record.publish_targets?.length) {
    const media = record.entry?.media;
    const urls = record.media_urls;
    if (media && urls?.path) {
      entry.media = {...media, path: urls.path};
      delete entry.media.poster;
      delete entry.media.preview_video;
      if (urls.poster) entry.media.poster = urls.poster;
      if (urls.preview_video) entry.media.preview_video = urls.preview_video;
      if (media.type === 'video' && !urls.path) entry.media = null;
    } else entry.media = null;
  }
  entries.set(record.event, {signature, entry});
  return entry;
}
export function refreshPublications() {
  if (requestPromise) return requestPromise;
  connection = {...connection, loading: true};
  notify([], 'connection');
  requestPromise = (async () => {
    try {
      const response = await fetch(endpoint, {cache: 'no-store', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.timeout(12000)});
      if (!response.ok) throw new Error('Publication history unavailable');
      const body = await response.json();
      if (body.version !== 1 || !Array.isArray(body.items)) throw new Error('Invalid publication history');
      const changed = [];
      for (const item of body.items) {
        const event = mergeOne(item);
        if (event) changed.push(event);
      }
      connection = {...connection, loaded: true, loading: false, disconnected: false};
      if (changed.length) persist();
      notify([...new Set(changed)], 'refresh');
      return publications();
    } catch {
      connection = {...connection, loaded: true, loading: false, disconnected: true};
      notify([], 'connection');
      return publications();
    } finally { requestPromise = null; scheduleHistory(); }
  })();
  return requestPromise;
}

function restoreCache(value) {
  try {
    const parsed = JSON.parse(value);
    if (parsed?.version !== 1 || !Array.isArray(parsed.items)) return [];
    return [...new Set(parsed.items.map(mergeOne).filter(Boolean))];
  } catch { return []; }
}
try { restoreCache(globalThis.localStorage?.getItem(cacheKey)); } catch {}
try {
  const prior = JSON.parse(globalThis.localStorage?.getItem(publisherKey));
  for (const value of Object.values(prior?.records || {})) {
    if (value?.job) ingestPublicationReport({job: value.job}, {entry: value.entry, title: value.title, edition: value.edition, copy: value.copy});
  }
} catch {}
if (inBrowser) {
  window.addEventListener('storage', event => {
    if (event.key === cacheKey) {
      const changed = restoreCache(event.newValue);
      if (changed.length) { notify(changed, 'storage'); scheduleHistory(); }
    } else if (event.key === publisherKey || event.key === null) refreshPublications();
  });
  const resume = () => {
    clearTimeout(refreshTimer);
    if (!document.hidden) refreshTimer = setTimeout(refreshPublications, 150);
  };
  window.addEventListener('focus', resume);
  document.addEventListener('visibilitychange', resume);
  refreshPublications();
}
