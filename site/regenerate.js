import {motionText,motionPulse} from './floating-window.js?v=2';
const isLocal = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname) && /^https?:$/.test(location.protocol);
const isProject = location.origin === 'https://csdjk.github.io'
  && /^\/x-picks-preview(?:\/index\.html|\/)?$/.test(location.pathname);
const isWindows = /^Win/i.test(navigator.userAgentData?.platform || navigator.platform);
const endpoint = new URL('/api/regenerate', isLocal ? location.origin : 'http://127.0.0.1:18741');
const storageKey = 'x-picks-regenerate-v1';
const workspace = document.getElementById('workspace');
const button = document.getElementById('regenerate');
const label = button.querySelector('.regenerate-label');
const iconPath = button.querySelector('svg path');
const refreshIcon = iconPath.getAttribute('d');
const status = document.getElementById('regenerate-status');
const localLink = document.getElementById('regenerate-local');
const partialLink = document.getElementById('regenerate-partial');
let lastPartialCount=0,lastPartialId='';
const labels = {
  idle: '换一批', starting: '正在提交', running: '生成中', ready: '查看新一批',
  checking: '正在检查', checkingEdition: '正在读取', reconnect: '检查进度', failed: '重试'
};

let edition = '';
let mode = 'idle';
let pending = null;
let timeout;
let revision = 0;
let connectionFailures = 0;

function readPending() {
  try {
    const item = JSON.parse(localStorage.getItem(storageKey));
    if (item && typeof item.base_edition === 'string') return item;
  } catch {}
  return null;
}

function remember(item) {
  const previous = pending;
  pending = item;
  try {
    if (item) {
      const serialized = JSON.stringify(item);
      if (localStorage.getItem(storageKey) !== serialized) localStorage.setItem(storageKey, serialized);
    } else {
      const stored = readPending();
      if (stored && previous?.base_edition === stored.base_edition
          && (!stored.job_id || previous.job_id === stored.job_id)) localStorage.removeItem(storageKey);
    }
  } catch {}
}

function render(next, message = '', showLocal = false) {
  mode = next;
  if(next!=='running'){delete button.dataset.motionProgress;button.style.removeProperty('--motion-progress')}
  motionText(label,labels[next]);
  const icon = next === 'ready' || next === 'checkingEdition' ? 'm4 12 5 5L20 6' : refreshIcon;
  if (iconPath.getAttribute('d') !== icon) {iconPath.setAttribute('d',icon);motionPulse(iconPath.ownerSVGElement)}
  button.dataset.state = next;
  button.setAttribute('aria-disabled', String(['starting', 'running', 'checking', 'checkingEdition'].includes(next)));
  motionText(status,message);
  status.parentElement.toggleAttribute('data-error', next === 'failed' || next === 'reconnect');
  localLink.hidden = !showLocal || isLocal;
}

function poll(delay = 5000) {
  clearTimeout(timeout);
  if (!document.hidden) timeout = setTimeout(() => requestStatus(), delay);
}

function alreadyViewed(target) {
  return edition === target || Date.parse(edition) >= Date.parse(target);
}

function withProgress(report, message) {
  const target = Number.isSafeInteger(report.target) && report.target > 0 ? report.target : 50;
  const completed = Number.isSafeInteger(report.completed) && report.completed > 0 ? Math.min(report.completed, target) : 0;
  const verified=Number.isSafeInteger(report.partial_count)&&report.partial_count>0?report.partial_count:0;
  return (completed ? message + ' · 已整理 ' + completed + ' / ' + target + ' 条' : message)+(verified?' · 可查看 '+verified+' 条':'');
}

function applyReport(report, submitted) {
  const partialId = typeof report.partial_id==='string'&&/^[a-f0-9]{64}$/.test(report.partial_id)?report.partial_id:'';
  const partialCount = Number.isSafeInteger(report.partial_count)&&report.partial_count>0?report.partial_count:0;
  if(partialLink){
    partialLink.hidden=!partialId||!partialCount;
    if(partialId&&partialCount){
      const url=new URL(location.href);url.search='';url.hash='';url.searchParams.set('batch',partialId);
      partialLink.href=url.href;
      motionText(partialLink,'查看已完成 '+partialCount+' 条');
      if(lastPartialId===partialId&&lastPartialCount!==partialCount&&workspace.dataset.batch===partialId)
        document.dispatchEvent(new CustomEvent('picks:partial-update',{detail:{id:partialId}}));
    }
  }
  lastPartialId=partialId;lastPartialCount=partialCount;
  const active = report.state === 'queued' || report.state === 'running';
  if (active) {
    const total=Number.isSafeInteger(report.target)&&report.target>0?report.target:50;
    if(Number.isSafeInteger(report.completed)&&report.completed>0){button.dataset.motionProgress='true';button.style.setProperty('--motion-progress',String(Math.min(1,report.completed/total)))}
    remember({base_edition: report.base_edition || edition, job_id: report.job_id,
      ...(report.source === 'scheduled' && report.slot ? {source:'scheduled',slot:report.slot} : {})});
    const phases = {
      queued: '已排队。', 'verify-base': '正在核对本期选题…', research: 'Codex 正在选题…',
      recover: '正在恢复进度，继续补充选题…', validate: '正在核验文案与素材…', repair: 'Codex 正在修正未通过核验的选题…', publish: '正在发布新一批…', install: '正在同步本机预览…'
    };
    render('running', withProgress(report, report.message || phases[report.phase] || 'Codex 正在选题…'));
    poll();
    return;
  }
  if (report.state === 'ready' && report.edition && !alreadyViewed(report.edition)) {
    remember({base_edition: report.base_edition || edition, job_id: report.job_id, edition: report.edition});
    render('ready', '新一批选题已就绪。');
    return;
  }
  const mine = submitted || Boolean(partialCount) || report.source === 'scheduled'
    || (pending && (pending.job_id ? pending.job_id === report.job_id : pending.base_edition === report.base_edition));
  if (report.state === 'failed' && mine) {
    if (report.source === 'scheduled' && report.slot) {
      remember({base_edition:report.base_edition || edition,job_id:report.job_id,source:'scheduled',slot:report.slot,failed:true});
    } else remember(null);
    render('failed', withProgress(report, report.message || '这次生成失败，可以重试。'));
    return;
  }
  const lost = pending && report.state === 'idle';
  remember(null);
  render(lost ? 'failed' : 'idle', lost ? '未找到进行中的任务，可以重试。' : '');
}

async function requestStatus(submit = false) {
  clearTimeout(timeout);
  const version = ++revision;
  const retryPlan = submit && pending?.failed && pending.source === 'scheduled' && pending.slot
    ? {source:'scheduled',slot:pending.slot} : {};
  if (submit) {
    connectionFailures = 0;
    remember({base_edition: edition,...retryPlan});
    render('starting', '正在提交生成请求…');
  }
  try {
    const options = {cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(12000)};
    if (submit) {
      options.method = 'POST';
      options.headers = {'Content-Type': 'application/json', 'X-X-Picks-Action': 'regenerate'};
      options.body = JSON.stringify({edition,...retryPlan});
    }
    const response = await fetch(endpoint, options);
    const report = await response.json();
    if (version !== revision) return;
    if (!response.ok) {
      if ((submit || response.status < 500) && typeof report.message === 'string') {
        remember(null);
        render('failed', report.message, response.status === 403 || response.status === 503);
        return;
      }
      throw new Error();
    }
    if (!['idle', 'queued', 'running', 'ready', 'failed'].includes(report.state)) throw new Error();
    if (report.state === 'ready' && !report.edition) throw new Error();
    connectionFailures = 0;
    applyReport(report, submit);
  } catch {
    if (version !== revision) return;
    if (!pending && !submit) { render('idle'); return; }
    if (!submit && pending?.job_id && ++connectionFailures < 3) {
      render('running', '暂时连不上本机，正在恢复任务进度…');
      poll(5000 * connectionFailures);
      return;
    }
    render('reconnect', '无法确认生成进度，请检查本机选题服务。', true);
  }
}

async function viewEdition() {
  const target = pending?.edition;
  if (!target) return;
  const version = ++revision;
  render('checkingEdition', '正在读取新版选题…');
  try {
    const response = await fetch('data/latest.json', {cache: 'no-store', signal: AbortSignal.timeout(12000)});
    if (!response.ok) throw new Error();
    const batch = await response.json();
    if (version !== revision) return;
    if (batch.updated_at !== target && !(Date.parse(batch.updated_at) > Date.parse(target))) {
      render('ready', isLocal ? '新一批正在加载，请稍后再查看。' : '公开站正在同步新一批选题。', true);
      return;
    }
    const url = new URL(location.href);
    url.search = '';
    url.hash = '';
    history.replaceState(null, '', url);
    location.reload();
  } catch {
    if (version === revision) render('ready', '暂时无法读取新一批，可以再试一次。', true);
  }
}

function restore() {
  clearTimeout(timeout);
  revision++;
  pending = readPending();
  if (pending?.edition) {
    if (!alreadyViewed(pending.edition)) {
      render('ready', '新一批选题已就绪。');
      return;
    }
    remember(null);
  }
  render('idle');
  if (pending || isLocal) {
    if (pending) render('checking', '正在恢复生成进度…');
    requestStatus();
  }
}

function editionLoaded() {
  const current = workspace.dataset.latestEdition || workspace.dataset.edition;
  if (!current || current === edition) return;
  edition = current;
  button.hidden = false;
  restore();
  if (location.hash === '#regenerate') button.focus();
}

if (isLocal || (window.top === window.self && isProject && isWindows)) {
  button.addEventListener('click', () => {
    if (!edition || button.getAttribute('aria-disabled') === 'true') return;
    if (mode === 'ready') { viewEdition(); return; }
    if (mode === 'reconnect') {
      connectionFailures = 0;
      render('checking', '正在检查任务进度…');
      requestStatus();
      return;
    }
    requestStatus(true);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timeout);
    else if (mode === 'running') requestStatus();
  });
  window.addEventListener('storage', event => {
    if (!edition || event.key !== storageKey || !event.newValue) return;
    const stored = readPending();
    // The initiating tab is still submitting until the server assigns a job.
    if (stored?.job_id && mode !== 'starting' && mode !== 'checkingEdition') restore();
  });
  document.addEventListener('picks:available', event => {
    if (!event.detail?.edition || ['starting','running','checkingEdition'].includes(mode)) return;
    remember({base_edition:edition, edition:event.detail.edition});
    render('ready', '新一批选题已就绪。');
  });
  document.addEventListener('picks:edition', editionLoaded);
  editionLoaded();
}
