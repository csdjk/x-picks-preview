// Imports stay on the preview server. The only write here starts an import, never a publication.
const busy = job => job?.state === 'queued' || job?.state === 'running';
const validId = id => typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id);
const clock = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', month:'2-digit',
  day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23'});

export function postLink(text) {
  const link = text.trim();
  const match = /^(?:https?:\/\/)?(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15}|i\/web)\/status\/([1-9]\d{0,19})(?:\/(?:photo|video)\/[1-4])?\/?(?:[?#].*)?$/i.exec(link);
  if (match && link.length <= 4096 && !/[\x00-\x20\\\x7f]/.test(link))
    return 'https://x.com/' + (match[1] === 'i/web' ? 'i' : match[1]) + '/status/' + match[2];
  throw new Error('请粘贴单条 X 帖子的链接，链接中应包含 /status/ 和帖子编号。');
}

function localMedia(asset, origin) {
  if (!asset) return null;
  const media = {...asset};
  for (const key of ['path', 'poster', 'preview_video']) {
    if (!media[key]) continue;
    if (!/^\/api\/x-import\/media\/[a-f0-9]{64}\.(?:mp4|jpe?g|png|gif|webp)$/i.test(media[key])) {
      throw new Error('导入素材地址无效，请重新导入。');
    }
    media[key] = new URL(media[key], origin).href;
  }
  return media;
}

export function importJob(data, origin) {
  if (!validId(data?.id) || !['queued','running','ready','error'].includes(data.state))
    throw new Error('导入记录格式无效。');
  if (data.state !== 'ready') return data;
  const entry = data.entry;
  if (!entry?.id || !entry.title || typeof entry.body !== 'string' || !Number.isFinite(Date.parse(data.edition)))
    throw new Error('转稿结果不完整，请刷新记录。');
  const urls = [entry.url, entry.showcase?.post, entry.repository?.url, entry.media?.source,
    ...(entry.sources || []).map(source => source.url)];
  if (urls.some(url => url && !/^https?:\/\//i.test(url))) throw new Error('原帖中的外部链接无效。');
  return {...data, entry:{...entry, media:localMedia(entry.media, origin),
    attachments:(entry.attachments || []).map(asset => localMedia(asset, origin))}};
}

export function mountAttachments(detail, entry) {
  const others = entry.attachments?.filter(asset => asset.path !== entry.media?.path);
  if (!others?.length) return;
  const note = document.createElement('p');
  note.className = 'x-import-note';
  note.textContent = '原帖共 ' + (others.length + 1) + ' 个附件，自动发布仅附主素材。';
  detail.querySelector('.publish-heading').after(note);
  const strip = document.createElement('div');
  strip.className = 'x-import-strip';
  for (const [i, asset] of others.entries()) {
    const item = document.createElement('div');
    const open = document.createElement('a');
    open.href = asset.path;
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    const label = '查看附件 ' + (i + 2) + ' ↗';
    if (asset.poster || asset.type === 'image') {
      const image = document.createElement('img');
      image.src = asset.poster || asset.path;
      image.loading = 'lazy';
      image.alt = label;
      open.append(image);
    } else open.textContent = label;
    const download = document.createElement('a');
    download.download = asset.filename || '';
    download.href = asset.path;
    download.textContent = '下载附件 ' + (i + 2) + ' ↓';
    item.append(open, download);
    strip.append(item);
  }
  detail.querySelector('.media-actions').after(note.cloneNode(true),strip);
}

export function mountXImport({select, changed, dismiss, inform, fetcher = (...args) => fetch(...args)}) {
  const origin = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname)
    ? location.origin : 'http://127.0.0.1:18741';
  const endpoint = new URL('/api/x-import', origin);
  const node = key => document.getElementById('x-import-' + key);
  const dialog = node('dialog'), input = node('url'), button = node('open');
  const status = node('status'), list = node('items'), submit = node('submit');
  const jobs = new Map();
  let revision = 0, timer, target = '', sending = false, error = '', loaded = false;
  const sorted = () => [...jobs.values()].sort((a,b) => b.updated_at - a.updated_at);
  const entries = () => sorted().filter(job => job.state === 'ready').map(job => job.entry);
  const jobFor = entry => [...jobs.values()].find(job => job.entry && job.entry === entry);

  async function request(id, url, regenerate = false) {
    const path = new URL(endpoint);
    if (id) path.searchParams.set('id', id);
    const options = {cache:'no-store', credentials:'omit', redirect:'error', signal:AbortSignal.timeout(15000)};
    if (url) Object.assign(options, {method:'POST', body:JSON.stringify(regenerate ? {url, regenerate:true} : {url}),
      headers:{'Content-Type':'application/json','X-X-Picks-Action':'x-import'}});
    let response, data;
    try {
      response = await fetcher(path, options);
      data = await response.json();
    } catch { throw new Error('未能连接导入服务，请确认本机选题页已启动，再刷新记录。'); }
    if (!response.ok) throw new Error(data.message || '导入服务暂不可用。');
    if (id && data.id !== id) throw new Error('导入记录与链接不一致。');
    return data;
  }

  function row(job) {
    const el = document.createElement('button');
    el.type = 'button';
    el.dataset.job = job.id;
    el.dataset.state = job.state;
    const title = document.createElement('strong'), meta = document.createElement('span'), action = document.createElement('span');
    const ready = job.state === 'ready';
    const post = job.url || 'X 帖子 ' + job.id;
    title.textContent = ready ? job.entry.title : post.replace(/^https?:\/\//, '');
    const time = job.updated_at ? clock.format(new Date(job.updated_at * 1000)) : '';
    meta.textContent = ready ? [time, post.replace(/^https?:\/\//, '')].filter(Boolean).join(' · ')
      : job.message || (busy(job) ? '正在处理…' : '导入未完成');
    action.textContent = ready ? '查看' : busy(job) ? '处理中' : '重试';
    el.disabled = busy(job) || sending;
    el.append(title,meta,action);
    if (!ready) return el;
    const group = document.createElement('div');
    group.className = 'x-import-row';
    const remake = document.createElement('button');
    remake.type = 'button';
    remake.className = 'x-import-remake';
    remake.dataset.regenerate = job.id;
    remake.disabled = sending;
    remake.textContent = '重新转稿';
    remake.title = '生成新版文案，保留旧稿、已发布记录和防重复发布保护';
    group.append(el, remake);
    return group;
  }

  function draw() {
    const pending = [...jobs.values()].filter(busy);
    const job = jobs.get(target);
    const live = busy(job) ? job : pending[0];
    const message = error || (sending ? '正在提交链接…' : live ? (live.message || '正在转稿…') + ' 关闭后仍会继续。' :
      job?.state === 'error' ? job.message || '导入失败，请重试。' : '');
    if (status.textContent !== message) status.textContent = message;
    status.toggleAttribute('data-error', Boolean(error || job?.state === 'error'));
    button.dataset.state = pending.length || sending ? 'running' : 'idle';
    button.querySelector('span').textContent = pending.length || sending ? '导入中…' : '导入 X 链接';
    submit.disabled = sending;
    input.readOnly = sending;
    node('refresh').disabled = sending;
    const focusId = list.contains(document.activeElement) ? document.activeElement?.dataset.job : '';
    list.replaceChildren(...sorted().map(row));
    if (!jobs.size) list.textContent = loaded || error ? '暂无导入记录' : '正在读取记录…';
    if (focusId) list.querySelector('[data-job="' + focusId + '"]')?.focus({preventScroll:true});
  }

  function activate(job) {
    target = '';
    if (dialog.open) dialog.close();
    select(job);
  }

  function update(items) {
    let added = false;
    for (const raw of items) {
      const job = importJob(raw, origin);
      const old = jobs.get(job.id);
      // Keep the exact entry reference so polling does not recreate a live editor.
      if (old?.state === 'ready' && old.edition === job.edition && old.entry.id === job.entry?.id) continue;
      if (busy(old) && job.state === 'ready') added = true;
      jobs.set(job.id, job);
    }
    const job = jobs.get(target);
    if (job?.state === 'ready' && dialog.open) {
      input.value = '';
      activate(job);
    } else {
      if (added && !dialog.open) inform('转稿已完成，可在「已导入」查看。');
      changed();
    }
  }

  function schedule() {
    clearTimeout(timer);
    if ([...jobs.values()].some(busy) && !document.hidden) {
      const next = busy(jobs.get(target)) ? target : [...jobs.values()].find(busy).id;
      timer = setTimeout(() => refresh(next, true), error ? 8000 : 2200);
    }
  }

  async function refresh(id = '', polling = false) {
    if (sending) return;
    const epoch = ++revision;
    clearTimeout(timer);
    try {
      const data = await request(id);
      if (epoch !== revision) return;
      if (!id && !Array.isArray(data.items)) throw new Error('导入记录格式无效。');
      error = '';
      if (!id) loaded = true;
      update(id ? [data] : data.items);
      if (id && !loaded && !polling) void refresh();
    } catch (failure) {
      if (epoch !== revision) return;
      error = failure.message;
      changed();
    } finally {
      if (epoch === revision) { draw(); schedule(); }
    }
  }

  async function send(text, regenerate = false) {
    if (sending) return;
    let url;
    try { url = postLink(text); }
    catch (failure) { error = failure.message; draw(); input.focus(); return; }
    ++revision;
    clearTimeout(timer);
    sending = true;
    error = '';
    target = '';
    input.value = url;
    draw();
    try {
      const job = await request('',url,regenerate);
      if (dialog.open) target = job.id;
      update([job]);
    } catch (failure) { error = failure.message; }
    finally {
      sending = false;
      draw();
      schedule();
      if (!loaded && !error) void refresh();
    }
  }

  function open(id = '') {
    target = validId(id) ? id : '';
    error = '';
    if (!dialog.open) dialog.showModal();
    draw();
    input.focus();
    void refresh(target);
  }
  button.addEventListener('click', () => open());
  node('close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    target = '';
    dismiss();
  });
  node('form').addEventListener('submit', event => { event.preventDefault(); void send(input.value); });
  node('refresh').addEventListener('click', () => refresh(target && !jobs.has(target) ? target : ''));
  list.addEventListener('click', event => {
    const remake = jobs.get(event.target.closest('button[data-regenerate]')?.dataset.regenerate);
    if (remake?.state === 'ready') { void send(remake.url,true); return; }
    const job = jobs.get(event.target.closest('button[data-job]')?.dataset.job);
    if (job?.state === 'ready') activate(job);
    else if (job?.state === 'error') void send(job.url);
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && [...jobs.values()].some(busy)) void refresh(target);
  });
  return {open, refresh, entries, jobFor, emptyMessage:() => error || (!loaded ? '正在读取导入记录…' : '还没有转好的 X 帖子。')};
}
