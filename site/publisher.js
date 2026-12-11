import {motionEnter,motionText,motionPulse,syncTabMotion} from './floating-window.js?v=2';
import {mountFloatingWindow} from './floating-window.js?v=2';
import {publicationFor, ingestPublicationReport, subscribePublications, safePublicationURL} from './publication-history.js?v=2';

const localHost = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname);
const endpoint = new URL('/api/publish', localHost ? location.origin : 'http://127.0.0.1:18741');
const storeKey = 'x-picks-publisher-v1';
const names = {x: 'X', xhs: '小红书', douyin: '抖音', kuaishou: '快手', bilibili: 'B 站', channels: '视频号'};
const platforms = Object.keys(names);
const running = new Set(['queued', 'running']);
const platformBusy = new Set(['queued', 'preparing', 'publishing']);
const receiptDate = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23'});
function receiptTime(value) {
  return Number.isFinite(value) && value > 0 ? receiptDate.format(new Date(value * 1000)) : '时间未记录';
}
export function publicationSummaryLabel(record, reports={}, busy=false, job=null) {
  const keys = new Set([...(record?.publish_targets || []), ...Object.keys(reports)]);
  const targets = [...keys].filter(key => platforms.includes(key));
  const sent = targets.filter(key => reports[key]?.state === 'published' || record?.platforms?.[key]?.state === 'published').length;
  const suffix = targets.length ? ' · ' + sent + '/' + targets.length : '';
  if (busy) return '处理中' + suffix;
  if (sent) return (sent === targets.length ? '已发送' : '部分发送') + suffix;
  if (record?.manual) return '手动标记已发';
  if (Object.values(reports).some(value => value.state === 'uncertain')) return '待核对' + suffix;
  if (Object.values(reports).some(value => ['error','login','user_editing','blocked'].includes(value.state))) return '待处理' + suffix;
  if (job?.state === 'ready' || Object.values(reports).some(value => value.state === 'ready')) return '继续发布';
  return job || targets.length ? '发布结果' + suffix : '发布';
}
const stateNames = {queued: '等待中', preparing: '准备素材', ready: '草稿就绪', publishing: '发布中',
  published: '已发布', login: '需要登录', user_editing: '草稿待处理', blocked: '等待继续', error: '未完成',
  uncertain: '需要核对', cancelled: '已取消'};
const models = new Map();
let preferences = ['x', 'xhs'];
let syncPreference = true;
let stored = {};
try {
  const value = JSON.parse(localStorage.getItem(storeKey));
  if (value && typeof value === 'object') {
    stored = value.records && typeof value.records === 'object' ? value.records : {};
    syncPreference = value.sync !== false;
    if (Array.isArray(value.selection) && value.selection.length && value.selection.every(key => names[key])) {
      preferences = [...new Set(value.selection)];
    }
  }
} catch {}

// Keep source URLs in the source panel, not in editable captions.
// Never rewrite an explicitly preserved verbatim generation prompt.
export function withoutSourceLinks(text, entry) {
  if (typeof text !== 'string') return text;
  const literal = entry?.generation_prompt?.text;
  const marker = '\u0000verified-source-prompt\u0000';
  const protect = typeof literal === 'string' && literal.length && text.includes(literal) && !text.includes(marker);
  const checked = protect ? text.replace(literal, marker) : text;
  let changed = false;
  const cleaned = checked.split('\n').flatMap(line => {
    if (/^\s*(?:[-*•]\s*)?(?:\*\*)?原作者\s*[:：]\s*(?:\*\*)?@[A-Za-z0-9_]{1,15}(?:\*\*)?\s*$/.test(line)) {
      changed = true;return [];
    }
    let value = line.replace(/https?:\/\/[^\s<>"'，。！？；、）】》)\]]+/gi, url => {
      let host;
      try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch { return url; }
      if (['x.com','twitter.com','t.co','twimg.com'].some(domain => host === domain || host.endsWith('.' + domain))) {
        changed = true; return '';
      }
      return url;
    });
    if (value !== line) {
      value = value.replace(/\[([^\]\n]*)\]\(\)/g, '$1').trimEnd();
      if (!value.trim() || /^[ \t]*(?:[-*•]\s*)?(?:X\s*原帖|原帖(?:链接|地址)?|原文(?:链接|地址)?|素材来源|来源(?:链接)?|参考链接|原作者链接|Source|Original post)\s*[:：]?[ \t]*$/i.test(value)) return [];
    }
    return [value];
  }).join('\n');
  if (!changed) return text;
  const result = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return protect ? result.replace(marker, () => literal) : result;
}


// X topic policy mirrors the host. Do not touch source prompts or code.
const xTagPattern = /(?<![A-Za-z0-9_/#＃])[#＃]([\p{L}\p{N}_-]+)/gu;
const xDirective = /^(?:include|define|ifdef|ifndef|endif|pragma|if|else|elif|region|endregion|error|warning|version|extension|line|undef)$/i;
const xHex = /^(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
export function withoutXHashtags(text, entry) {
  if(typeof text!=='string')return text;
  const literal=entry?.generation_prompt?.text, marker='\u0000verified-x-literal\u0000';
  const protect=typeof literal==='string'&&literal.length&&text.includes(literal)&&!text.includes(marker);
  const checked=protect?text.replace(literal,()=>marker):text;
  let changed=false,fence=false;
  function isTopic(token) {
    const match=token.match(/^[#＃]([\p{L}\p{N}_-]+)$/u);
    return Boolean(match&&/\p{L}/u.test(match[1])&&!xDirective.test(match[1])&&!xHex.test(match[1]));
  }
  const lines=checked.split('\n').flatMap(line=>{
    if(/^\s*\x60{3,}/.test(line)){fence=!fence;return [line]}
    if(fence)return [line];
    const tokens=line.trim().split(/\s+/);
    if(tokens.length&&tokens.every(isTopic)){changed=true;return []}
    return [line.split(/(\x60[^\x60\n]*\x60|https?:\/\/\S+|\u0000verified-x-literal\u0000)/g).map((part,i)=>i%2?part:part.replace(xTagPattern,(all,word)=>{
      if(!isTopic(all))return all;changed=true;return word
    })).join('')];
  });
  if(!changed)return text;
  const result=lines.join('\n').replace(/\n{3,}/g,'\n\n').trim();
  return protect?result.replace(marker,()=>literal):result;
}
function cleanBody(text,entry,platform) {
  const body=withoutSourceLinks(text,entry);
  return platform==='x'?withoutXHashtags(body,entry):body;
}

const fallbackLimits = {
  x: {body:2500}, xhs:{title:20,body:1000,tags:5}, douyin:{title:30,body:1000,tags:5},
  kuaishou:{title:30,body:500,tags:5,body_includes_title:true},
  bilibili:{title:80,body:2000,tags:10,min_tags:1,body_excludes_tags:true},
  channels:{title:16,body:1000,tags:5,min_title:6,title_alphanumeric:true}
};
// BEGIN GENERATED TOPIC VOCABULARY
const topicPolicy = {"rules":[["ChatGPT","(?<![a-z0-9])chatgpt(?![a-z0-9])"],["GPT","(?<![a-z0-9])(?:chatgpt|gpt)(?=$|[^a-z0-9]|[0-9])"],["GTA","(?<![a-z0-9])gta(?:[ -]?[456]|[ -]?[ivx]+)?(?![a-z0-9])|侠盗猎车手"],["Claude","(?<![a-z0-9])claude(?![a-z0-9])"],["Gemini","(?<![a-z0-9])gemini(?![a-z0-9])"],["Codex","(?<![a-z0-9])codex(?![a-z0-9])"],["Copilot","(?<![a-z0-9])copilot(?![a-z0-9])"],["OpenAI","(?<![a-z0-9])openai(?![a-z0-9])"],["NanoBanana","nano\\s*banana"],["Sora","(?<![a-z0-9])sora(?![a-z0-9])"],["DeepSeek","(?<![a-z0-9])deepseek(?![a-z0-9])|深度求索"],["Qwen","(?<![a-z0-9])qwen(?![a-z0-9])|通义千问"],["Midjourney","(?<![a-z0-9])midjourney(?![a-z0-9])"],["StableDiffusion","stable[ -]?diffusion|(?<![a-z0-9])sdxl(?![a-z0-9])"],["ComfyUI","(?<![a-z0-9])comfyui(?![a-z0-9])"],["Unity","(?<![a-z0-9])unity(?![a-z0-9])"],["UnrealEngine","unreal\\s*engine|(?<![a-z0-9])ue[45](?![a-z0-9])|虚幻引擎"],["Godot","(?<![a-z0-9])godot(?![a-z0-9])"],["Threejs","(?<![a-z0-9])three[. ]?js(?![a-z0-9])"],["Blender","(?<![a-z0-9])blender(?![a-z0-9])"],["Steam","(?<![a-z0-9])steam(?![a-z0-9])"],["Minecraft","(?<![a-z0-9])minecraft(?![a-z0-9])|我的世界"],["原神","原神|genshin\\s*impact"],["Roblox","(?<![a-z0-9])roblox(?![a-z0-9])"],["AI编程","ai\\s*编程|ai\\s*coding|vibe\\s*coding|氛围编程|ai\\s*写代码|ai\\s*开发|智能编程"],["AI绘画","ai\\s*(?:绘画|生图|生成图片|艺术|插画)|文生图|图生图|text.to.image"],["AI视频","ai\\s*(?:视频|生成视频)|文生视频|图生视频|text.to.video|image.to.video"],["大模型","大模型|语言模型|(?<![a-z0-9])llm[s]?(?![a-z0-9])|large language model"],["智能体","智能体|(?<![a-z0-9])ai\\s*agents?(?![a-z0-9])|agentic"],["代码可视化","代码可视化|代码结构图|code\\s*visualization"],["OCR","(?<![a-z0-9])ocr(?:ia)?(?![a-z0-9])|文字识别|文档识别"],["图像生成","图像生成|生成图像|图像风格|图像模型|image generation"],["视频生成","视频生成|生成视频|视频模型|video generation"],["三维重建","三维重建|3d\\s*重建|3d reconstruction|视觉重建|视频重建"],["科研可视化","科研可视化|科学研究.{0,8}可视化|数据可视化|scientific visualization"],["游戏开发","游戏开发|游戏引擎|game\\s*dev|game\\s*engine|游戏原型|游戏制作"],["独立游戏","独立游戏|(?<![a-z0-9])indie\\s*games?(?![a-z0-9])"],["游戏设计","游戏设计|关卡设计|game\\s*design|level\\s*design"],["游戏美术","游戏美术|游戏场景|game\\s*art|game\\s*environment"],["开放世界","开放世界|open.world"],["Shader","(?<![a-z0-9])shaders?(?![a-z0-9])|着色器|材质渲染"],["实时渲染","实时渲染|图形渲染|real.time render|ray tracing|光线追踪"],["游戏特效","游戏特效|粒子特效|(?<![a-z0-9])vfx(?![a-z0-9])"],["3D建模","3d\\s*(?:建模|模型|资产)|三维建模|3d\\s*model|3d\\s*asset"],["程序化生成","程序化生成|procedural generation|(?<![a-z0-9])pcg(?![a-z0-9])"],["像素艺术","像素艺术|像素风|pixel\\s*art"],["UI设计","ui\\s*(?:设计|界面|动效)|用户界面|ui\\s*design|ux\\s*design"],["动效设计","交互动效|动效设计|微交互|motion design|micro.interaction"],["效率工具","效率工具|自动化工具|办公自动化|productivity\\s*tool"],["开源项目","开源|open.source"]],"ai":["AI绘画","AI编程","AI视频","ChatGPT","Claude","Codex","ComfyUI","Copilot","DeepSeek","GPT","Gemini","Midjourney","NanoBanana","OpenAI","Qwen","Sora","StableDiffusion","大模型","智能体"],"games":["GTA","Godot","Minecraft","Roblox","Steam","Unity","UnrealEngine","原神","开放世界","游戏开发","游戏特效","游戏美术","游戏设计","独立游戏"],"dev":["Godot","Shader","Threejs","Unity","UnrealEngine","实时渲染","游戏开发","游戏特效","游戏设计","程序化生成"],"generic":["AI","GitHub","人工智能","创作工具","开源项目","技术分享","游戏","游戏开发","游戏设计","独立游戏"]};
// END GENERATED TOPIC VOCABULARY

// The vocabulary is generated from scripts/platform_copy.py; parity is tested.
// Only used for unedited defaults from an older local service.
const topicRules=topicPolicy.rules.map(([name,pattern])=>[name,new RegExp(pattern,'iu')]);
const topicFold=value=>value.normalize('NFKC').toLowerCase();
const escapeTopicRE=value=>value.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&');
export function recommendedTags(entry,part,platform) {
  if(platform==='x')return [];
  const literal=entry?.generation_prompt?.text;
  let text=[entry?.title,entry?.topic,entry?.body,part?.title,part?.body].filter(v=>typeof v==='string').join('\n');
  if(typeof literal==='string'&&literal)text=text.split(literal).join('');
  text=topicFold(text.replace(/https?:\/\/[^\s<>"']+/gi,''));
  const found=topicRules.filter(([,pattern])=>pattern.test(text)).map(([name])=>name);
  const detected=new Set(found);
  const intersects=values=>values.some(v=>detected.has(v));
  const ai=entry?.scope==='ai'||intersects(topicPolicy.ai)||/(?<![a-z0-9])ai(?![a-z0-9])|人工智能|机器学习/u.test(text);
  const game=entry?.scope==='game'||intersects(topicPolicy.games)||/游戏|(?<![a-z0-9])games?(?![a-z0-9])/u.test(text);
  const repo=Boolean(entry?.repository)||entry?.scope==='github'||detected.has('开源项目');
  const dev=intersects(topicPolicy.dev)||(game&&repo)||/游戏开发|代码|编程|开发者|shader/u.test(text);
  const candidates=[],seen=new Set();
  function add(tag){
    if(typeof tag!=='string'||tag.length>20||!/^[\p{L}\p{N}_-]{1,20}$/u.test(tag))return;
    const key=topicFold(tag);
    if(!seen.has(key)){candidates.push(tag);seen.add(key)}
  }
  if(ai)add('AI');
  if(game)add('游戏');
  for(const tag of found)if(tag!=='开源项目')add(tag);
  if(game&&dev)add('游戏开发');
  if(ai&&(dev||/代码模型|编程模型|代码生成|编程助手/u.test(text))&&/编程|写代码|coding|代码|开发游戏/u.test(text))add('AI编程');
  if(ai&&detected.has('视频生成'))add('AI视频');
  if(ai&&detected.has('图像生成'))add('AI绘画');
  if(repo)add('开源项目');
  const suggestions=[...(Array.isArray(part?.tags)?part.tags:[]),...(Array.isArray(entry?.xhs?.tags)?entry.xhs.tags:[])];
  for(const raw of suggestions){
    if(typeof raw!=='string')continue;
    const tag=raw.normalize('NFKC').trim().replace(/^[#＃]+/,'');
    if(!tag||seen.has(topicFold(tag)))continue;
    if(topicPolicy.generic.includes(tag)){
      if(tag==='人工智能'&&ai)add(tag);
      else if(tag==='GitHub'&&repo)add(tag);
    }else if(new RegExp('(?<![a-z0-9])'+escapeTopicRE(topicFold(tag))+'(?![a-z0-9])','u').test(text))add(tag);
  }
  if(repo)add('GitHub');
  if(ai)add('人工智能');
  if(!candidates.length&&platform==='bilibili')add('技术分享');
  const limit=fallbackLimits[platform];
  if(!limit)return [];
  const body=part?.body||'', title=part?.title||'';
  const prefix=platform==='kuaishou'&&body.split('\n')[0].trim()!==title.trim()?title+'\n\n':'';
  const selected=[];
  for(const tag of candidates){
    if(selected.length>=limit.tags)break;
    const suffix='\n\n'+[...selected,tag].map(t=>'#'+t).join(' ');
    if(limit.body_excludes_tags||(prefix+body+suffix).length<=limit.body)selected.push(tag);
  }
  return selected;
}

function limitFor(model, platform) {
  return {...fallbackLimits[platform], ...model.limits?.[platform]};
}
function editablePlatform(model, key) {
  const state = platformReport(model, key)?.state;
  return !['published','uncertain','queued','preparing','publishing'].includes(state);
}
function cleanEditableCopy(model) {
  if (!model.copy) return;
  for (const key of platforms) {
    if (usablePart(model.copy[key], key) && editablePlatform(model, key)) {
      model.copy[key].body = cleanBody(model.copy[key].body, model.entry, key);
    }
  }
}
// Adapt corresponding fields independently. Never silently truncate factual
// body text: invalidCopy reports the destination's budget before publishing.
function fitSyncedTitle(text, limit) {
  let value = text.replace(/\s+/g, ' ').trim();
  if (!value) return '';
  if (limit.title_alphanumeric) {
    value = Array.from(value).filter(char => /^[\p{L}\p{N}]$/u.test(char)).join('');
    if (!value) return '';
  }
  if (limit.title && value.length > limit.title) {
    let clipped = '';
    for (const char of value) {
      if ((clipped + char).length > limit.title) break;
      clipped += char;
    }
    value = clipped.trimEnd();
  }
  return value;
}
function fitSyncedTags(tags, limit) {
  const values = [...new Set(tags)].filter(tag => tag.length <= 20 && /^[\p{L}\p{N}_-]+$/u.test(tag));
  return values.slice(0, limit.tags ?? values.length);
}
function synchronizeField(model, source, field, value) {
  if (model.sync === false) return;
  for (const key of model.available || platforms) {
    if (key === source || !usablePart(model.copy?.[key], key) || !editablePlatform(model, key)) continue;
    if (key === 'x' && field !== 'body') continue;
    const limit = limitFor(model, key);
    if (field === 'body') model.copy[key].body = cleanBody(value, model.entry, key);
    else if (field === 'title') model.copy[key].title = fitSyncedTitle(value, limit);
    else if (field === 'tags') model.copy[key].tags = fitSyncedTags(value, limit);
  }
}

function keyFor(edition, event) { return edition + '/' + event; }
function usablePart(value, platform) {
  return value && typeof value.body === 'string' && (platform === 'x'
    || typeof value.title === 'string' && Array.isArray(value.tags) && value.tags.every(tag => typeof tag === 'string'));
}
function usableCopy(value) {
  return value && usablePart(value.x, 'x') && usablePart(value.xhs, 'xhs');
}
function compatiblePlatforms(entry, job) {
  const video = entry.media?.type === 'video' || entry.media?.preview_video || /\.gif$/i.test(entry.media?.path || '');
  return platforms.filter(key => key === 'x' || key === 'xhs' || video || job?.platforms?.[key]);
}
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function platformReport(model, key) {
  const recorded = publicationFor(model.entry.id)?.platforms?.[key];
  const current = model.job?.platforms?.[key];
  if (recorded?.state === 'published') return recorded;
  if (current?.state === 'published') return current;
  if (recorded?.state === 'uncertain') return recorded;
  const sameJob = recorded && (recorded.job_id === model.job?.id || recorded.edition === model.edition);
  const recordedTime = Number(recorded?.updated_at) || 0;
  const currentTime = Number(current?.updated_at || model.job?.updated_at) || 0;
  if (recorded && (sameJob || platformBusy.has(recorded.state))
      && (!current || recordedTime >= currentTime)) return recorded;
  return current || (sameJob ? recorded : null);
}
function allReports(model) {
  return Object.fromEntries(platforms.flatMap(key => {
    const report = platformReport(model, key);
    return report ? [[key, report]] : [];
  }));
}
function active(model) {
  const recorded = model.entry?.id ? publicationFor(model.entry.id)?.platforms : null;
  return running.has(model.job?.state) || model.job?.workspace?.state === 'running'
    || Object.values(model.job?.platforms || {}).some(value => platformBusy.has(value.state))
    || Object.values(recorded || {}).some(value => platformBusy.has(value.state));
}
function workspaceNotice(model) {
  const workspace = model.job?.workspace;
  if (workspace?.state === 'waiting_user') {
    const message = workspace.message || '待你在任务 Space 中处理。';
    // The handoff's platform summary predates late receipts. Keep standalone
    // workspace instructions, but use the current rows for platform statuses.
    if (!platforms.some(key => message.startsWith(names[key] + '：'))) return message;
    const keys = platforms.filter(key => model.job.platforms?.[key]);
    if (!keys.length) return message;
    return keys.flatMap(key => {
      const state = platformReport(model, key)?.state;
      return state === 'published' ? [] : [names[key] + ' ' + (stateNames[state] || '待处理')];
    }).join('、');
  }
  if (workspace?.state === 'cleanup_pending') return workspace.message || '临时 Space 清理未完成，任务结果已保留。';
  if (active(model)) return '正在独立 Space 中处理，完成后自动关闭。';
  if (workspace?.state === 'closed' && model.job?.state === 'ready'
      && model.selected.every(key => ['ready','published'].includes(model.job.platforms?.[key]?.state))) return '草稿已保存。';
  return '';
}
function persist(model) {
  stored[model.key] = {event: model.entry.id, title: model.entry.title, entry: model.entry, edition: model.edition,
    copy: model.copy, edited: model.edited, selected: model.selected, job: model.job, tab: model.tab};
  const keys = Object.keys(stored);
  for (const key of keys.slice(0, Math.max(0, keys.length - 80))) {
    if (!active({job: stored[key]?.job})) delete stored[key];
  }
  try { localStorage.setItem(storeKey, JSON.stringify({selection: preferences, sync: syncPreference, records: stored})); } catch {}
}
function makeModel(entry, edition) {
  const key = keyFor(edition, entry.id);
  if (models.has(key)) {
    const model = models.get(key);
    model.entry = entry;
    return model;
  }
  const saved = stored[key];
  const available = compatiblePlatforms(entry, saved?.job);
  const selected = (saved?.selected?.filter?.(platform => names[platform]) || preferences).filter(key => available.includes(key));
  const model = {key, entry, edition, available, limits: {}, selected: selected.length ? selected : ['x', 'xhs'],
    copy: usableCopy(saved?.copy) ? clone(saved.copy) : null, edited: Boolean(saved?.edited), sync: syncPreference,
    job: saved?.job?.event === entry.id && saved.job.edition === edition ? saved.job : null,
    tab: names[saved?.tab] ? saved.tab : 'xhs', views: new Set(), loaded: false,
    pending: false, message: '', disconnected: false, timer: 0, revision: 0, failures: 0, requested: false};
  cleanEditableCopy(model);
  models.set(key, model);
  return model;
}
function setText(node, value) { if (node.textContent !== value) node.textContent = value; }
function draw(model) {
  if (!model.customSelection) model.selected = retryDefaults(model) ?? model.selected;
  // Read-only editors for a published platform show its actual sent copy, including across editions.
  const history = publicationFor(model.entry.id);
  for (const key of platforms) {
    const report = history?.platforms?.[key];
    if (report?.state === 'published' && usablePart(report.copy, key)) {
      model.copy ||= {};
      model.copy[key] = clone(report.copy);
    }
  }
  for (const view of model.views) {
    if (!view.detail.isConnected) continue;
    view.render();
  }
}
function schedule(model, delay = 2500) {
  clearTimeout(model.timer);
  if (!document.hidden && (active(model) || model.recover)) {
    model.timer = setTimeout(() => fetchState(model), delay);
  }
}
function applyReport(model, report, submitted = false) {
  const previous = model.job;
  if (usableCopy(report.copy)) {
    if (!model.copy) model.copy = {};
    for (const key of platforms) {
      if (usablePart(report.copy[key], key) && (!model.edited || !usablePart(model.copy[key], key))) {
        const part=clone(report.copy[key]);
        const existing=report.job?.platforms?.[key]||model.job?.platforms?.[key]||
          report.record?.platforms?.[key]||publicationFor(model.entry.id)?.platforms?.[key];
        if(key!=='x'&&report.tag_policy!==1&&!existing&&!model.edited){
          part.tags=recommendedTags(model.entry,part,key);
        }
        model.copy[key] = part;
      }
    }
  }
  if (Array.isArray(report.available_platforms)) {
    model.available = report.available_platforms.filter(key => names[key]);
    model.selected = model.selected.filter(key => model.available.includes(key) || model.job?.platforms?.[key]);
    if (!model.selected.length) model.selected = model.available.filter(key => ['x','xhs'].includes(key));
  }
  if (report.platform_limits && typeof report.platform_limits === 'object') model.limits = report.platform_limits;
  const job = report.job === null ? null : (report.job || (report.id && report.platforms ? report : undefined));
  if (job !== undefined) {
    if (job && (job.event !== model.entry.id || job.edition !== model.edition)) throw new Error('任务与当前选题不一致。');
    model.job = job;
  }
  cleanEditableCopy(model);
  // Persist the publication receipt before any UI can mark this item complete.
  ingestPublicationReport(report, {entry: model.entry, edition: model.edition, copy: model.copy});
  model.loaded = true;
  model.disconnected = false;
  model.recover = false;
  model.failures = 0;
  model.message = '';
  if (model.job?.id && submitted) {
    model.submittedCopy = JSON.stringify(model.copy);
    if (model.job.intent === 'publish') model.customSelection = false;
  }
  draw(model);
  persist(model);
  schedule(model);
  if (previous && active({job: previous}) && model.job && !active(model) && model.job.intent === 'publish') {
    const states = Object.entries(model.job.platforms).map(([key, value]) => names[key] + ' ' + (stateNames[value.state] || '待核对')).join(' · ');
    model.notify?.(states);
  }
}
async function request(model, payload) {
  const url = new URL(endpoint);
  const options = {cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(18000)};
  if (payload) {
    options.method = 'POST';
    options.headers = {'Content-Type': 'application/json', 'X-X-Picks-Action': 'publish'};
    options.body = JSON.stringify(payload);
  } else {
    url.searchParams.set('edition', model.edition);
    url.searchParams.set('event', model.entry.id);
    if (model.job?.id) url.searchParams.set('job_id', model.job.id);
  }
  const response = await fetch(url, options);
  let result;
  try { result = await response.json(); } catch { throw new Error('本机发布服务暂时不可用。'); }
  if (!response.ok) {
    const error = new Error(typeof result.message === 'string' ? result.message : '本机发布服务暂时不可用。');
    error.confirmed = response.status < 500;
    throw error;
  }
  return result;
}
async function fetchState(model) {
  clearTimeout(model.timer);
  if (model.pending) { schedule(model); return; }
  const revision = ++model.revision;
  model.loading = !model.loaded;
  draw(model);
  try {
    const report = await request(model);
    if (revision !== model.revision) return;
    applyReport(model, report);
  } catch (error) {
    if (revision !== model.revision) return;
    model.disconnected = true;
    model.message = active(model) || model.recover
      ? '暂时连不上本机。任务可能仍在继续，先检查进度。'
      : '连接本机发布服务后，即可自动上传和发布。';
    model.failures++;
    schedule(model, Math.min(15000, 3000 * model.failures));
  } finally {
    if (revision === model.revision) {
      model.loading = false;
      draw(model);
    }
  }
}
function selectedWork(model, selection = model.selected) {
  return selection.filter(key => model.available.includes(key) && !['published', 'uncertain'].includes(platformReport(model, key)?.state));
}
// A partial post has its own plan. Never add an unrelated platform from the user's
// general preferences, even when every outstanding result needs verification.
function retryDefaults(model) {
  const record = publicationFor(model.entry.id);
  if (!record?.has_success || record.completed) return null;
  const plan = record.publish_targets.length ? record.publish_targets
    : platforms.filter(key => record.platforms[key]?.intent === 'publish');
  if (!plan.some(key => record.platforms[key]?.state !== 'published')) return null;
  return selectedWork(model, plan);
}
function beginSelection(model) {
  model.customSelection = false;
  model.selected = retryDefaults(model) ?? model.selected;
  firstTab(model);
}
function choosePlatforms(model, selected) {
  model.customSelection = true;
  model.selected = selected;
  if (retryDefaults(model) === null) preferences = [...selected];
  firstTab(model);
  persist(model);
}
async function submit(model, view, action, platforms = selectedWork(model), resolved = false) {
  if (model.pending || model.routing || !platforms.length || !model.copy) return;
  if (view.history && !resolved && ['publish', 'prepare'].includes(action)) {
    const record = publicationFor(model.entry.id);
    const id = record?.resume_job_id || record?.job_id;
    const edition = record?.resume_edition || record?.edition;
    if (id && edition && (id !== model.job?.id || edition !== model.edition)) {
      const target = makeModel(model.entry, edition);
      if (target.pending || target.routing || active(target)) return;
      const visibleCopy = clone(model.copy);
      model.routing = true;
      draw(model);
      try {
        target.notify = model.notify;
        target.selected = [...model.selected];
        target.job = {id, event: model.entry.id, edition, state: 'ready', platforms: {}};
        await fetchState(target);
        if (!target.loaded || target.disconnected) {
          model.message = target.message || '暂时无法读取这份草稿。';
          return;
        }
        // Publish exactly the text visible when the user pressed the button.
        for (const key of platforms) if (usablePart(visibleCopy[key], key)) {
          target.copy[key] = clone(visibleCopy[key]);
        }
        target.edited = true;
        if (target === model) model.routing = false;
        // A receipt can arrive while resolving the original job. Never broaden this click.
        await submit(target, view, action, selectedWork(target, platforms), true);
      } finally {
        model.routing = false;
        draw(model);
      }
      return;
    }
  }
  cleanEditableCopy(model);
  model.pending = true;
  model.revision++;
  clearTimeout(model.timer);
  model.message = '';
  draw(model);
  const payload = {action, edition: model.edition, event: model.entry.id, platforms, copy: clone(model.copy),
    source_nonce: view.markSource('publish:' + model.key)};
  if (model.job?.id) payload.job_id = model.job.id;
  try {
    const report = await request(model, payload);
    applyReport(model, report, true);
  } catch (error) {
    model.disconnected = !error.confirmed;
    model.recover = !error.confirmed;
    model.message = error.confirmed ? error.message : '请求结果暂时未确认，请先检查进度，避免重复发布。';
  } finally {
    model.pending = false;
    persist(model);
    draw(model);
    schedule(model);
  }
}
async function platformAction(model, view, action, key) {
  const report = platformReport(model, key);
  if (!report || model.pending || model.routing || active(model)) return;
  // A stale click must not retry a platform whose submission became final in another tab.
  if (action === 'retry' && (!report.can_retry || ['published', 'uncertain'].includes(report.state))) return;
  if (!report.job_id || !report.edition || report.job_id === model.job?.id) {
    await submit(model, view, action, [key], true);
    return;
  }
  // A result from an older edition must resume its own draft, never a similarly named current job.
  const target = makeModel(model.entry, report.edition);
  if (target.pending || target.routing || active(target)) return;
  target.notify = model.notify;
  target.job = {id: report.job_id, event: model.entry.id, edition: report.edition, state: 'ready', platforms: {}};
  model.routing = true;
  draw(model);
  try {
    await fetchState(target);
    if (!target.loaded || target.disconnected) {
      model.message = target.message || '暂时无法读取这份草稿。';
      return;
    }
    if (target === model) model.routing = false;
    await submit(target, view, action, [key], true);
  } finally {
    model.routing = false;
    draw(model);
  }
}

function changeCopy(model, platform, field, value) {
  if (!model.copy) return;
  if (!editablePlatform(model, platform) || active(model) || model.pending || model.routing || !usablePart(model.copy[platform], platform)) return;
  if (field === 'body') value = withoutSourceLinks(value, model.entry);
  model.copy[platform][field] = value;
  synchronizeField(model, platform, field, value);
  model.edited = true;
  persist(model);
  draw(model);
}
function invalidCopy(model) {
  if (!model.copy) return '正在读取文案…';
  for (const key of selectedWork(model)) {
    const copy = model.copy[key], limit = limitFor(model, key);
    if (!usablePart(copy, key)) return '正在读取' + names[key] + '文案…';
    if (!copy.body.trim()) return names[key] + '正文不能为空。';
    if (key !== 'x') {
      if (!copy.title.trim()) return '请填写' + names[key] + '标题。';
      if (limit.min_title && copy.title.length < limit.min_title) return names[key] + '标题至少 ' + limit.min_title + ' 字。';
      if (limit.title_alphanumeric && !/^[\p{L}\p{N}]+$/u.test(copy.title)) return names[key] + '短标题仅使用文字和数字。';
      if (limit.title && copy.title.length > limit.title) return names[key] + '标题请控制在 ' + limit.title + ' 字以内。';
      if (limit.min_tags && copy.tags.length < limit.min_tags) return names[key] + '至少填写 ' + limit.min_tags + ' 个话题。';
      if (limit.tags != null && copy.tags.length > limit.tags) return names[key] + '话题最多 ' + limit.tags + ' 个。';
      if (copy.tags.some(tag => tag.length > 20 || !/^[\p{L}\p{N}_-]+$/u.test(tag))) return '话题名称使用 20 字以内的文字、数字或下划线。';
    }
    const prefix = key !== 'x' && limit.body_includes_title && copy.body.split('\n')[0].trim() !== copy.title.trim() ? copy.title + '\n\n' : '';
    const rendered = key === 'x' ? copy.body : prefix + copy.body + (copy.tags.length && !limit.body_excludes_tags ? '\n\n' + copy.tags.map(tag => '#' + tag).join(' ') : '');
    if (key !== 'x' && limit.body && rendered.length > limit.body) return names[key] + '正文和话题合计请控制在 ' + limit.body + ' 字以内。';
    if (key === 'x' && Array.from(copy.body).length > 2500) return 'X 正文过长，请先精简文案。';
  }
  return '';
}
function firstTab(model) {
  if (!model.selected.includes(model.tab)) model.tab = model.selected[0];
  return model.tab;
}
function updateField(field, value) {
  if (field.value !== value && document.activeElement !== field) field.value = value;
}
function platformRow(platform) {
  const row = document.createElement('div');
  row.className = 'publish-result';
  const heading = document.createElement('div');
  heading.className = 'publish-result-heading';
  const name = document.createElement('strong');
  name.textContent = names[platform];
  const status = document.createElement('span');
  status.className = 'publish-result-state';
  const time = document.createElement('time');
  time.className = 'receipt-time';
  time.hidden = true;
  heading.append(name, status, time);
  const message = document.createElement('p');
  const controls = document.createElement('div');
  controls.className = 'publish-result-controls';
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'secondary';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'secondary';
  retry.textContent = '重试';
  const link = document.createElement('a');
  link.className = 'publish-result-link';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = '查看帖子 ↗';
  controls.append(open, retry, link);
  const receipt = document.createElement('details');
  receipt.className = 'receipt-copy';
  receipt.hidden = true;
  const summary = document.createElement('summary');
  summary.textContent = '发送文案';
  const sentCopy = document.createElement('p');
  receipt.append(summary, sentCopy);
  row.append(heading, message, controls, receipt);
  return {row, status, message, open, retry, link, time, receipt, sentCopy};
}
function buildPlatformEditors(panel) {
  const selection = panel.querySelector('.publish-selection');
  const tabs = panel.querySelector('.publish-tabs');
  const editors = panel.querySelector('.publish-editors');
  selection.replaceChildren();
  tabs.replaceChildren();
  editors.replaceChildren();
  const fields = {};
  for (const [key, name] of Object.entries(names)) {
    const choice = document.createElement('label');
    choice.className = 'publish-target-choice';
    const target = document.createElement('input');
    target.className = 'publish-target'; target.type = 'checkbox'; target.dataset.platform = key;
    const caption = document.createElement('span'); caption.textContent = name;
    choice.append(target, caption); selection.append(choice);
    const tab = document.createElement('button');
    tab.className = 'publish-tab'; tab.type = 'button'; tab.dataset.platform = key;
    tab.setAttribute('role', 'tab'); tab.textContent = name; tabs.append(tab);
    const editor = document.createElement('div');
    editor.className = 'publish-editor'; editor.dataset.editor = key; editor.hidden = true;
    editor.setAttribute('role', 'tabpanel'); editor.setAttribute('aria-label', name + '文案');
    const values = {};
    for (const field of key === 'x' ? ['body'] : ['title','body','tags']) {
      const label = document.createElement('label');
      label.className = 'publish-field' + (field === 'title' ? ' publish-title-field' : field === 'tags' ? ' publish-tags-field' : '');
      const text = document.createElement('span'); text.className = field === 'tags' ? '' : 'sr-only';
      text.textContent = field === 'title' ? name + '标题' : field === 'body' ? name + '正文' : '话题';
      const input = document.createElement(field === 'body' ? 'textarea' : 'input');
      if (field === 'body') input.rows = 6; else input.type = 'text';
      input.dataset.copy = key + '-' + field; input.spellcheck = false;
      input.setAttribute('aria-label', name + (field === 'title' ? '标题' : field === 'body' ? '正文' : '话题，使用空格分隔'));
      if (field === 'title') input.placeholder = key === 'channels' ? '短标题' : '标题';
      if (field === 'tags') input.placeholder = '按内容推荐，可编辑话题';
      label.append(text, input); values[field] = input;
      if (field === 'title') {
        const count = document.createElement('span');
        count.className = 'publish-title-count'; count.dataset.platform = key; count.setAttribute('aria-live','polite');
        label.append(count);
      }
      editor.append(label);
    }
    fields[key] = values; editors.append(editor);
  }
  return fields;
}

// Existing exported geometry names are kept for callers/tests.
export {constrainWindowRect as constrainPublisherRect, defaultWindowRect as defaultPublisherRect,
  resizeWindowRect as resizePublisherRect} from './floating-window.js?v=2';
function floatingPublisher(panel,opener,detail) {
  return mountFloatingWindow(panel,opener,{
    heading:panel.querySelector('.publish-heading'),
    grip:panel.querySelector('.publish-drag-grip'),
    resetButton:panel.querySelector('.publish-reset'),
    closeButton:panel.querySelector('.publish-close'),
    storageKey:'x-picks-publisher-window-v1',restoreParent:detail,handlePrefix:'publish-resize',
    onRect:rect=>panel.classList.toggle('publish-window-wide',rect.width>=760)
  });
}
export function mountPublisher(detail, entry, options) {
  const record = publicationFor(entry.id);
  const edition = options.history && record?.resume_edition || options.edition;
  const model = makeModel(entry, edition);
  // The original job gives older editions a safe route back to their persisted snapshot.
  const jobId = record?.resume_job_id || record?.job_id;
  if (!model.job && options.history && jobId) {
    model.job = {id: jobId, event: entry.id, edition, state: 'ready', platforms: {}};
  }
  model.notify = options.inform;
  const opener = detail.querySelector('.publish-open');
  const label = opener.querySelector('.publish-open-label');
  const panel = detail.querySelector('.publish-panel');
  const query = selector => panel.querySelector(selector);
  const float = floatingPublisher(panel,opener,detail);
  const title = entry.title || '当前选题';
  setText(query('.publish-window-title'),title);
  query('.publish-window-title').title=title;
  panel.setAttribute('aria-label','发布管理：'+title);
  const notice = query('.publish-notice');
  const results = query('.publish-results');
  const historyNote = query('.publish-history-note');
  const main = query('.publish-submit');
  const prepare = query('.publish-prepare');
  const cancel = query('.publish-cancel');
  const check = query('.publish-check');
  const local = query('.publish-local');
  const copyButton = query('.publish-copy');
  const sync = query('.publish-sync input');
  const legacy = query('.publish-legacy');
  const fields = buildPlatformEditors(panel);
  const rows = Object.fromEntries(platforms.map(key => [key, platformRow(key)]));
  results.replaceChildren(...Object.values(rows).map(item => item.row));
  panel.id = 'publish-' + entry.id;
  opener.setAttribute('aria-controls', panel.id);
  local.href = 'http://127.0.0.1:18741/?pick=' + encodeURIComponent(entry.id);
  const media = entry.media;
  const kind = media?.preview_video || media?.type === 'video' ? '视频' : media ? '图片' : '纯文字';
  setText(query('.publish-media'), kind);
  const view = {detail, history: Boolean(options.history), markSource: options.markSource, render() {
    const busy = active(model);
    const unavailable = !model.loaded || model.disconnected || model.recover;
    const selected = selectedWork(model);
    const locked = model.pending || model.routing || busy;
    if (sync) { sync.checked = model.sync !== false; sync.disabled = locked; }
    const tab = firstTab(model);
    const history = publicationFor(model.entry.id);
    const allDone = model.selected.length ? model.selected.every(key => platformReport(model, key)?.state === 'published')
      : Boolean(history?.completed);
    const hasUncertain = (model.selected.length ? model.selected : platforms).some(key => platformReport(model, key)?.state === 'uncertain');
    const archived = Boolean(options.history);
    const missingContext = archived && (history?.context_available === false || history?.media_available === false);
    const reports = allReports(model);
    // A receipt-only archive has no safe way to reconstruct publishable copy.
    // Keep its recorded statuses and sent text accessible without new actions.
    const receiptOnly = archived && history?.context_available === false;
    const actionableReports = {...reports};
    for (const [key, report] of Object.entries(history?.platforms || {})) {
      if (platforms.includes(key) && !reports[key]) reports[key] = report;
    }
    motionText(label, publicationSummaryLabel(history, reports, busy, model.job));
    const historyMessage = [
      history?.manual && !history.has_success ? '手动标记已发送 · ' + receiptTime(history.manual_at) : '',
      receiptOnly ? '原选题内容未保存，已保留发送回执。' : '',
    ].filter(Boolean).join(' · ');
    setText(historyNote, historyMessage);
    historyNote.hidden = !historyMessage;
    for (const selector of ['.publish-selection','.publish-edit-head','.publish-editors','.publish-footer']) {
      query(selector).hidden = receiptOnly;
    }
    opener.dataset.state = busy ? 'running' : model.job?.state || 'idle';
    for (const target of panel.querySelectorAll('.publish-target')) {
      const key = target.dataset.platform;
      target.checked = model.selected.includes(key);
      target.disabled = locked || !model.available.includes(key);
      target.closest('label').hidden = !model.available.includes(key) && !model.job?.platforms?.[key];
    }
    for (const button of panel.querySelectorAll('.publish-tab')) {
      const key = button.dataset.platform;
      button.hidden = !model.selected.includes(key);
      button.setAttribute('aria-selected', String(tab === key));
      button.tabIndex = tab === key ? 0 : -1;
    }
    query('.publish-tabs').hidden = model.selected.length < 2;
    for (const [key, values] of Object.entries(fields)) {
      query('[data-editor="' + key + '"]').hidden = tab !== key;
      for (const [field, node] of Object.entries(values)) {
        const value = model.copy?.[key]?.[field];
        updateField(node, field === 'tags' ? (value || []).map(tag => '#' + tag.replace(/^#/, '')).join(' ') : value || '');
        node.disabled = locked || !usablePart(model.copy?.[key], key) || ['published', 'uncertain'].includes(platformReport(model, key)?.state);
      }
    }
    for (const counter of panel.querySelectorAll('.publish-title-count')) {
      const key = counter.dataset.platform, length = (model.copy?.[key]?.title || '').length;
      const max = limitFor(model, key).title;
      setText(counter, length + (max ? '/' + max : ''));
      counter.dataset.over = String(Boolean(max && length > max));
    }
    const invalid = invalidCopy(model);
    setText(notice, model.message || (missingContext ? '这条记录的原始素材暂不可用，已发送记录仍可查看。'
      : model.loading ? '正在读取文案与发布进度…' : invalid || workspaceNotice(model)));
    notice.hidden = !notice.textContent;
    notice.dataset.error = String(Boolean(model.disconnected || invalid && model.copy));
    check.hidden = !model.disconnected && !model.recover && model.job?.workspace?.state !== 'cleanup_pending';
    check.disabled = model.pending || model.loading;
    local.hidden = !model.disconnected || localHost;
    legacy.hidden = receiptOnly || !model.disconnected;
    copyButton.disabled = !usablePart(model.copy?.[tab], tab);
    main.disabled = receiptOnly || locked || unavailable || missingContext || Boolean(invalid) || !selected.length;
    main.textContent = model.pending ? '正在提交…' : busy ? '正在处理…' : allDone ? '已发布'
      : !selected.length ? (hasUncertain ? '请先核对平台结果' : '请选择发布平台')
      : selected.length > 2 ? '发布到 ' + selected.length + ' 个平台' : '发布到 ' + selected.map(key => names[key]).join(' 和 ');
    main.setAttribute('aria-label', main.textContent + (selected.length > 2 ? '：' + selected.map(key => names[key]).join('、') : ''));
    prepare.disabled = receiptOnly || locked || unavailable || missingContext || Boolean(invalid) || !selected.length;
    prepare.hidden = !selected.length;
    cancel.hidden = !busy || !Object.values(model.job?.platforms || {}).some(report => platformBusy.has(report.state));
    cancel.disabled = model.pending || !model.job?.id;
    results.hidden = !Object.keys(reports).length;
    query('.publish-empty-results').hidden = !results.hidden;
    syncTabMotion(panel.querySelector('.publish-tabs'));
    panel.classList.toggle('publish-window-receipts-only',receiptOnly);
    for (const [key, row] of Object.entries(rows)) {
      const report = reports[key];
      row.row.hidden = !report;
      if (!report) continue;
      const changedState=row.row.dataset.state!==report.state;
      row.row.dataset.state = report.state;
      if(changedState){motionText(row.status,stateNames[report.state]||'待核对');if(report.state==='published')motionPulse(row.status)}else setText(row.status,stateNames[report.state]||'待核对');
      setText(row.message, report.message || '');
      row.message.hidden = !row.message.textContent;
      row.retry.hidden = receiptOnly || !actionableReports[key] || !report.can_retry || ['published', 'uncertain'].includes(report.state);
      row.retry.disabled = locked || unavailable || missingContext;
      const retryVerb = report.state === 'blocked' ? '继续' : '重试';
      setText(row.retry, report.intent === 'prepare' ? retryVerb + '备稿' : report.intent === 'publish' ? retryVerb + '发布' : retryVerb);
      row.open.hidden = receiptOnly || !actionableReports[key] || !['ready', 'login', 'user_editing', 'uncertain'].includes(report.state);
      row.open.disabled = model.pending || busy;
      setText(row.open, report.state === 'login' ? '去登录' : report.state === 'uncertain' ? '去核对' : '在平台查看');
      const url = safePublicationURL(report.url);
      row.link.hidden = report.state !== 'published' || !url;
      if (url) row.link.href = url;
      const published = report.state === 'published';
      row.time.hidden = !published;
      if (published) {
        setText(row.time, receiptTime(report.published_at));
        if (Number.isFinite(report.published_at) && report.published_at > 0)
          row.time.dateTime = new Date(report.published_at * 1000).toISOString();
        else row.time.removeAttribute('datetime');
      }
      const sent = published && report.copy;
      const content = sent && [sent.title, sent.body,
        Array.isArray(sent.tags) ? sent.tags.map(tag => '#' + String(tag).replace(/^#/, '')).join(' ') : '']
        .filter(Boolean).join('\n\n');
      row.receipt.hidden = !content;
      if (content) setText(row.sentCopy, content);
    }
  }};
  model.views.add(view);
  queueMicrotask(() => {
    for (const item of models.values()) for (const prior of item.views) {
      if (!prior.detail.isConnected) item.views.delete(prior);
    }
    draw(model);
  });
  for (const tab of panel.querySelectorAll('.publish-tab')) {
    const editor = query('[data-editor="' + tab.dataset.platform + '"]');
    tab.id = panel.id + '-tab-' + tab.dataset.platform;
    editor.id = panel.id + '-editor-' + tab.dataset.platform;
    tab.setAttribute('aria-controls', editor.id);
    editor.setAttribute('aria-labelledby', tab.id);
  }
  function toggle(open, focus=true) {
    if (!open) { float.close(focus); return; }
    if (float.open || !detail.isConnected) return;
    float.show(focus);
    syncTabMotion(panel.querySelector('.publish-tabs'));
    const history=publicationFor(model.entry.id);
    if (options.history && history?.context_available===false) { view.render(); return; }
    beginSelection(model);
    view.render();
    if (!model.requested || model.disconnected || model.recover || model.job) {
      model.requested=true;
      fetchState(model);
    }
  }
  sync?.addEventListener('change', () => {
    if (active(model) || model.pending || model.routing) return;
    syncPreference = sync.checked;
    for (const item of models.values()) { item.sync = syncPreference; draw(item); }
    persist(model);
  });
  opener.setAttribute('aria-haspopup','dialog');
  opener.addEventListener('click', () => toggle(!float.open));
  query('.publish-close').addEventListener('click', () => toggle(false));
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); event.stopPropagation(); toggle(false); }
  });
  for (const target of panel.querySelectorAll('.publish-target')) {
    target.addEventListener('change', () => {
      const selected = [...panel.querySelectorAll('.publish-target:checked:not(:disabled)')].map(node => node.dataset.platform);
      if (!selected.length) { target.checked = true; return; }
      choosePlatforms(model, selected);
      view.render();
    });
  }
  const tabs = [...panel.querySelectorAll('.publish-tab')];
  for (const button of tabs) {
    button.addEventListener('click', () => {
      if (model.tab === button.dataset.platform) return;
      model.tab = button.dataset.platform; persist(model); view.render();
      const editor = query('[data-editor="' + model.tab + '"]');
      motionEnter(editor,6,'view');
      syncTabMotion(panel.querySelector('.publish-tabs'));
      button.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
    });
    button.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const enabled = tabs.filter(tab => !tab.hidden);
      let next = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1
        : (enabled.indexOf(button) + (event.key === 'ArrowRight' ? 1 : -1) + enabled.length) % enabled.length;
      enabled[next]?.click(); enabled[next]?.focus();
    });
  }
  for (const [platform, values] of Object.entries(fields)) for (const [field, node] of Object.entries(values)) {
    node.addEventListener('input', () => {
      if (field === 'body') {
        const clean = withoutSourceLinks(node.value, model.entry);
        if (clean !== node.value) {
          const at = node.selectionStart;
          node.value = clean;
          node.setSelectionRange?.(Math.min(at, clean.length), Math.min(at, clean.length));
        }
      }
      changeCopy(model, platform, field, field === 'tags'
        ? [...new Set(node.value.split(/[\s#＃,，]+/u).map(value => value.trim()).filter(Boolean))] : node.value);
    });
  }
  main.addEventListener('click', () => submit(model, view, 'publish'));
  prepare.addEventListener('click', () => submit(model, view, 'prepare'));
  cancel.addEventListener('click', () => submit(model, view, 'cancel',
    Object.keys(model.job?.platforms || {}).filter(key => model.job.platforms[key].state !== 'published')));
  check.addEventListener('click', () => fetchState(model));

  for (const [key, row] of Object.entries(rows)) {
    row.open.addEventListener('click', () => platformAction(model, view, 'open', key));
    row.retry.addEventListener('click', () => platformAction(model, view, 'retry', key));
  }
  copyButton.addEventListener('click', async () => {
    const key = firstTab(model);
    const copy = model.copy?.[key];
    if (!copy) return;
    const title = key !== 'x' && copy.body.split('\n')[0].trim() !== copy.title.trim() ? copy.title : '';
    const text = key === 'x' ? copy.body : [title, copy.body,
      copy.tags.map(tag => '#' + tag).join(' ')].filter(Boolean).join('\n\n');
    if (await options.copyBody(text)) {
      setText(copyButton, '已复制');
      setTimeout(() => { if (copyButton.isConnected) setText(copyButton, '复制'); }, 1600);
    } else options.inform('无法访问剪贴板，可以直接选择并复制文案。');
  });
  view.render();
  if (active(model)) fetchState(model);
  return {
    edition: options.edition,
    get open(){return float.open;},
    contains:node=>float.open && panel.contains(node),
    show:focus=>toggle(true,focus),
    dispose(){
      float.close(false,true);
      model.views.delete(view);
    }
  };
}
subscribePublications(({changed}) => {
  if (!changed.length) return;
  const affected = new Set(changed);
  for (const model of models.values()) if (affected.has(model.entry.id)) {
    draw(model);
    schedule(model);
  }
});
window.addEventListener('focus', () => {
  for (const model of models.values()) if (active(model) || model.recover) fetchState(model);
});
document.addEventListener('visibilitychange', () => {
  for (const model of models.values()) {
    if (document.hidden) clearTimeout(model.timer);
    else if (active(model) || model.recover) fetchState(model);
  }
});
for (const value of Object.values(stored)) {
  if (!value || !active({job: value.job}) || typeof value.event !== 'string' || typeof value.edition !== 'string') continue;
  const model = makeModel(value.entry || {id: value.event, title: value.title || ''}, value.edition);
  fetchState(model);
}
