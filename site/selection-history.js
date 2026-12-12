import {mountFloatingWindow, defaultWindowRect} from './floating-window.js?v=2';
const localHost = host => /^(127\.0\.0\.1|localhost|\[::1\])$/.test(host);
const states = {partial: '阶段成果', ready: '已生成', queued: '等待中', running: '生成中', failed: '未完成', cancelled: '已取消', completed: '已完成'};
const readable = entry => ['ready','partial'].includes(entry?.status);
const sourceNames = {scheduled: '定时', manual: '手动', imported: '历史'};
const clock = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const day = new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'});
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const assetName = path => typeof path === 'string' && /^media\/([a-f0-9]{64}\.(?:mp4|png|jpe?g|gif))$/.exec(path)?.[1];

export function historyURL(id, href) {
  const url = new URL(href);
  if (id) url.searchParams.set('batch', id); else url.searchParams.delete('batch');
  for (const key of ['pick', 'view']) url.searchParams.delete(key);
  url.hash = '';
  return url.href;
}
export function safeHistoryManifest(value, href) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const page = new URL(href);
    const url = new URL(value, page);
    if (url.username || url.password || url.hash) return '';
    const root = new URL('./', page).pathname;
    if (url.origin === page.origin && url.pathname.startsWith(root + 'data/history/')
        && /^[-a-zA-Z0-9_]+\.json$/.test(url.pathname.slice((root + 'data/history/').length)) && !url.search) return url.href;
    if (url.protocol === 'http:' && localHost(url.hostname) && url.pathname === '/api/selection/batch'
        && identifier(url.searchParams.get('id')) && [...url.searchParams.keys()].every(key => key === 'id')) return url.href;
  } catch {}
  return '';
}
export function safeHistoryMediaBase(value) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || /%2f|%5c/i.test(url.pathname)) return '';
    if (url.protocol === 'https:' && url.hostname === 'github.com'
        && /^\/csdjk\/x-picks-preview\/releases\/download\/[-a-zA-Z0-9_.]+\/$/.test(url.pathname)) return url.href;
    if (url.protocol === 'http:' && localHost(url.hostname) && url.pathname === '/api/selection/media/') return url.href;
  } catch {}
  return '';
}
export function normalizeHistory(payload, href, now = Date.now()) {
  if (payload?.version !== 1 || !Array.isArray(payload.entries)) throw new Error('历史记录格式不正确');
  // Retention is based on Beijing calendar days, including today, not five batches or 120 rolling hours.
  const todayParts = day.formatToParts(now);
  const today = ['year','month','day'].map(type => todayParts.find(part => part.type === type).value).join('-');
  const cutoff = new Date(Date.parse(today + 'T00:00:00Z') - 4 * 86400000).toISOString().slice(0, 10);
  const items = new Map();
  for (const value of payload.entries) {
    if (!identifier(value?.id) || !Object.hasOwn(states, value.status)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value.date) || value.date < cutoff || value.date > today) continue;
    const time = Date.parse(value.updated_at || value.edition);
    if (!Number.isFinite(time)) continue;
    const entry = {...value, count: Number.isSafeInteger(value.count) && value.count >= 0 ? value.count : 0,
      manifest_url: safeHistoryManifest(value.manifest_url, href), media_base: safeHistoryMediaBase(value.media_base)};
    if (readable(entry) && (!entry.manifest_url || !Number.isFinite(Date.parse(entry.edition)))) continue;
    items.set(entry.id, entry);
  }
  return {version: 1, current_edition: payload.current_edition || '', entries: [...items.values()].sort((a,b) =>
    Date.parse(b.updated_at || b.edition) - Date.parse(a.updated_at || a.edition) || a.id.localeCompare(b.id))};
}
export function mergeHistory(publicHistory, localHistory) {
  const records = new Map((publicHistory?.entries || []).map(entry => [entry.id, entry]));
  for (const entry of localHistory?.entries || []) records.set(entry.id, {...records.get(entry.id), ...entry});
  return {version: 1, current_edition: localHistory?.current_edition || publicHistory?.current_edition || '',
    entries: [...records.values()].sort((a,b) => Date.parse(b.updated_at || b.edition) - Date.parse(a.updated_at || a.edition))};
}
export function historicalBatch(batch, record, removed = []) {
  if (![1,2,3,4,5,6,7].includes(batch?.version) || !Array.isArray(batch.items) || batch.updated_at !== record?.edition)
    throw new Error('历史批次与记录不一致');
  const base = safeHistoryMediaBase(record.media_base);
  const excluded = new Set(removed);
  return {...batch, items: batch.items.filter(entry => !excluded.has(entry.id)).map(entry => {
    if (!entry.media) return entry;
    if (!base) throw new Error('历史素材地址不可用');
    const media = {...entry.media};
    for (const key of ['path', 'poster', 'preview_video']) {
      if (!media[key]) continue;
      const name = assetName(media[key]);
      if (!name) throw new Error('历史素材路径不正确');
      media[key] = base + name;
    }
    return {...entry, media};
  })};
}
export function mountBatchHistory({button, panel, list, status, latest, close, select, inform,
    href = () => location.href, fetcher = (...args) => fetch(...args)}) {
  const min={width:280,height:220};
  const float=mountFloatingWindow(panel,button,{
    heading:panel.querySelector('.batch-history-heading'),closeButton:close,
    storageKey:'x-picks-history-window-v1',min,
    defaultRect:v=>defaultWindowRect(v,{width:420,height:600,placement:'right',min})
  });
  let data = {version:1, entries:[]};
  let current = '';
  let currentEdition = '';
  let revision = 0;
  let request;
  let primaryRequest;
  const endpoint = () => new URL('/api/selection/history', localHost(new URL(href()).hostname) ? new URL(href()).origin : 'http://127.0.0.1:18741');
  const read = async url => {
    const response = await fetcher(url, {cache:'no-store', credentials:'omit', redirect:'error', signal:AbortSignal.timeout(12000)});
    if (!response.ok) throw new Error('历史暂时不可用');
    const source = new URL(url,href());
    const context = source.pathname === '/api/selection/history' ? source.origin + '/' : href();
    return normalizeHistory(await response.json(), context);
  };
  function setOpen(open, restoreFocus = false) {
    if (open) {
      float.show(false);
      (list.querySelector('a[aria-current=true]')||list.querySelector('a')||panel)?.focus({preventScroll:true});
      refresh();
    } else float.close(restoreFocus);
  }
  function draw() {
    const focused = list.contains(document.activeElement) ? document.activeElement.closest('[data-batch]')?.dataset.batch : '';
    const scroll = list.scrollTop;
    const expanded = new Set([...list.querySelectorAll('details[open]')].map(row=>row.dataset.batch));
    const fragment = document.createDocumentFragment();
    let previousDay = '';
    for (const entry of data.entries) {
      if (entry.date !== previousDay) {
        const title = document.createElement('h3');
        title.textContent = entry.date.replaceAll('-', ' / ');
        fragment.append(title); previousDay = entry.date;
      }
      const row = document.createElement(readable(entry) ? 'a' : 'details');
      row.className = 'batch-history-row';
      row.dataset.state = entry.status;
      row.dataset.batch = entry.id;
      const active = current === entry.id || !current && currentEdition === entry.edition;
      let content = row;
      if (readable(entry)) {
        row.href = historyURL(entry.id, href());
        row.setAttribute('aria-current', String(active));
        row.addEventListener('click', async event => {
          if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          if (await select(entry.id)) setOpen(false, !panel.hidden);
        });
      } else {
        row.open=expanded.has(entry.id);
        content = document.createElement('summary');
        row.append(content);
        const message = document.createElement('p');
        message.textContent = entry.message || ({
          queued:'任务正在排队，开始后会继续更新进度。',
          running:'正在整理选题，完成后可查看。',
          completed:'选题已完成，历史内容正在同步。',
          cancelled:'本次生成已取消。',
        }[entry.status] || '本次未产生可查看的新批次。');
        row.append(message);
      }
      const time = document.createElement('strong');
      time.textContent = clock.format(new Date(entry.updated_at || entry.edition));
      const description = document.createElement('span');
      description.textContent = entry.status === 'partial' ? '已核验 '+entry.count+' / '+(entry.target||50)+' 条 · '+(entry.job_state==='failed'?'未完成':'阶段成果') : entry.status === 'ready' ? entry.count + ' 条 · ' + (sourceNames[entry.source] || '精选') : states[entry.status];
      if(entry.status==='partial'&&entry.message)row.title=entry.message;
      const marker = document.createElement('span');
      marker.className = 'batch-history-mark';
      marker.textContent = active ? '当前查看' : readable(entry) ? '↗' : '';
      content.append(time, description, marker);
      fragment.append(row);
    }
    list.replaceChildren(fragment);
    if (focused && !panel.hidden) {
      const row = [...list.querySelectorAll('[data-batch]')].find(node => node.dataset.batch === focused);
      (row?.querySelector('summary') || row)?.focus({preventScroll:true});
    }
    list.scrollTop = scroll;
    if (!data.entries.length && !request) status.textContent = '最近 5 天还没有选题记录。';
    latest.hidden = !current;
    latest.href = historyURL('', href());
  }
  async function refresh() {
    if (request) return request;
    const token = ++revision;
    status.textContent = '正在读取历史…';
    list.setAttribute('aria-busy','true');
    request = (async () => {
      const publicRead = read('data/history.json').then(value => {
        if (token === revision) {
          data = mergeHistory(value,null);
          status.textContent = data.entries.length ? '' : '最近 5 天还没有选题记录。';
          draw();
        }
        return value;
      });
      primaryRequest = publicRead.catch(() => null);
      const results = await Promise.allSettled([publicRead, read(endpoint())]);
      if (token !== revision) return data;
      const publicData = results[0].status === 'fulfilled' ? results[0].value : null;
      const localData = results[1].status === 'fulfilled' ? results[1].value : null;
      if (!publicData && !localData) {
        status.textContent = data.entries.length ? '暂时无法刷新，显示已读取记录。' : '暂时无法读取历史。';
      } else {
        data = mergeHistory(publicData, localData);
        status.textContent = data.entries.length ? '' : '最近 5 天还没有选题记录。';
        draw();
      }
      return data;
    })().finally(() => { request = null; list.setAttribute('aria-busy','false'); });
    return request;
  }
  button.addEventListener('click', () => setOpen(panel.hidden));
  close.addEventListener('click', () => setOpen(false,true));
  panel.querySelector('[data-history-retry]').addEventListener('click', () => refresh());
  latest.addEventListener('click', async event => {
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (await select('')) setOpen(false,!panel.hidden);
  });
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || document.fullscreenElement) return;
    const dialog = event.target?.closest?.('[role="dialog"]');
    if (dialog && dialog !== panel) return;
    if (event.key === 'Escape' && !panel.hidden && float.isFront()) { event.preventDefault(); setOpen(false,true); }
  });
  return {
    async find(id) {
      let entry = data.entries.find(item => item.id === id && readable(item));
      if (!entry) {
        const pending = refresh();
        await primaryRequest;
        entry = data.entries.find(item => item.id === id && readable(item));
        if (!entry) { await pending; entry = data.entries.find(item => item.id === id && readable(item)); }
      }
      return entry;
    },
    setCurrent(id, edition) { current = id; currentEdition = edition; draw(); },
    refresh,
  };
}
