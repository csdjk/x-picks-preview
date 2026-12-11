// Channels adapter. Current DOM selectors are based on the local, previously
// verified uploader; a live editor check remains required before enabling it.
// The caller owns the task Space, account selection and durable publication job.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {inflateSync} from 'node:zlib';

export const CHANNELS_ENTRY_URL = 'https://channels.weixin.qq.com/platform';
export const CHANNELS_REVIEW_URL = 'https://channels.weixin.qq.com/platform/post/list';
export const CHANNELS_SELECTORS = Object.freeze({
  entry:'[data-xpicks-channels-entry="true"]',
  upload:'[data-xpicks-channels-upload="true"]',
  title:'[data-xpicks-channels-title="true"]',
  editor:'[data-xpicks-channels-editor="true"]',
  choice:'[data-xpicks-channels-choice="true"]',
  publish:'[data-xpicks-channels-publish="true"]',
  publishConfirm:'[data-xpicks-channels-publish-confirm="true"]',
  coverEntry:'[data-xpicks-channels-cover-entry="true"]',
  coverFile:'[data-xpicks-channels-cover-file="true"]',
  coverConfirm:'[data-xpicks-channels-cover-confirm="true"]',
  coverDirect:'[data-xpicks-channels-cover-direct="true"]',
  repostSource:'[data-xpicks-channels-repost-source="true"]',
  repostConfirm:'[data-xpicks-channels-repost-confirm="true"]',
});
const clean=value=>String(value??'').replace(/\r\n?/g,'\n').replace(/\u00a0/g,' ').replace(/[ \t]+\n/g,'\n').trim();
const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const result=(state,message,url)=>({state,...(message?{message}:{}),...(url?{url}:{})});
const human=error=>/user.?control|permission prompt|inactive|unassigned|验证码|安全验证|通知权限|用户接管/i.test(error?.message||'');
const workspaceInterrupted=error=>/通知权限|浏览器权限|permission.?prompt|browser.{0,30}permission|EGO_.*(?:CONTROL|USER|INACTIVE)|user.?control|control.{0,20}(?:user|lost)|控制权|手动接管|space.*(?:inactive|unassigned)/i.test(String(error?.message||error||''));
const interruption=error=>workspaceInterrupted(error)?{workspace_blocked:true,control_required:true}:{};
const ordinaryTimeout=error=>{if(workspaceInterrupted(error))throw error;};

const preserved=()=>result('user_editing','视频号草稿已有修改，已保留，请先在平台查看。');

function pngPixelProof(bytes) {
  const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20),colour=bytes[25];
  if(bytes[24]!==8||![2,6].includes(colour)||bytes[26]||bytes[27]||bytes[28]||width*height>16*1024*1024)throw new Error('视频号派生封面需为标准 RGB/RGBA PNG。');
  const parts=[];let offset=8;
  while(offset+12<=bytes.length) {
    const length=bytes.readUInt32BE(offset),type=bytes.subarray(offset+4,offset+8).toString('ascii');
    if(offset+12+length>bytes.length)throw new Error('视频号派生封面内容不完整。');
    if(type==='IDAT')parts.push(bytes.subarray(offset+8,offset+8+length));
    offset+=length+12;if(type==='IEND')break;
  }
  const channels=colour===6?4:3,stride=width*channels,raw=inflateSync(Buffer.concat(parts),{maxOutputLength:height*(stride+1)+1});
  if(raw.length!==height*(stride+1))throw new Error('视频号派生封面像素不完整。');
  const decoded=Buffer.alloc(height*stride),paeth=(a,b,c)=>{
    const p=a+b-c,da=Math.abs(p-a),db=Math.abs(p-b),dc=Math.abs(p-c);return da<=db&&da<=dc?a:db<=dc?b:c;
  };
  for(let y=0;y<height;y++) {
    const type=raw[y*(stride+1)];if(type>4)throw new Error('视频号派生封面像素格式无效。');
    for(let x=0;x<stride;x++) {
      const at=y*stride+x,a=x>=channels?decoded[at-channels]:0,b=y?decoded[at-stride]:0,c=y&&x>=channels?decoded[at-stride-channels]:0;
      const predictor=type===0?0:type===1?a:type===2?b:type===3?Math.floor((a+b)/2):paeth(a,b,c);
      decoded[at]=(raw[y*(stride+1)+1+x]+predictor)&255;
    }
  }
  let rgba=decoded;
  if(channels===3) {
    rgba=Buffer.alloc(width*height*4);
    for(let pixel=0;pixel<width*height;pixel++) {const i=pixel*4,j=pixel*3;rgba[i]=decoded[j];rgba[i+1]=decoded[j+1];rgba[i+2]=decoded[j+2];rgba[i+3]=255;}
  }
  return {width,height,pixel_sha256:crypto.createHash('sha256').update(rgba).digest('hex')};
}
export function validateChannelsInput(data) {
  if(!data||typeof data!=='object')throw new Error('视频号投稿信息无效。');
  const title=clean(data.short_title??data.title);
  if(title.length<6||title.length>16||!(/^[\p{L}\p{N}]+$/u.test(title)))throw new Error('视频号短标题需为 6～16 字，只含文字和数字。');
  if(data.original===true)throw new Error('外部选题视频不能声明原创，请保留真实出处。');
  const source=clean(data.source_url);let parsed;
  try {parsed=new URL(source);}catch {throw new Error('视频号转载需要可核实的原视频来源。');}
  if(!['https:','http:'].includes(parsed.protocol)||parsed.username||parsed.password)throw new Error('视频号素材来源需为完整网页地址。');
  if(!Array.isArray(data.tags))throw new Error('视频号话题格式无效。');
  const tags=[...new Set(data.tags.map(v=>clean(v).replace(/^#+/,'')))];
  if(tags.some(v=>!v||/[\s#＃,，]/u.test(v)))throw new Error('视频号话题请使用连续文字，不含空格和标点分隔符。');
  let text=clean(data.text);
  if(!text)throw new Error('请先准备视频号推荐文案。');
  if(data.source_in_caption!==false&&!text.includes(source))text+='\n\n素材来源：'+source;
  const tagText=tags.map(v=>'#'+v).join(' ');
  const body=text+(tagText?'\n\n'+tagText:'');
  if(body.length>1000)throw new Error('视频号正文、出处和话题合计请控制在 1000 字以内。');
  const media_file=String(data.media_file||'');
  if(!String(data.mime||'').startsWith('video/')||!path.isAbsolute(media_file)||!fs.existsSync(media_file)||!fs.statSync(media_file).isFile())throw new Error('视频号需要已准备好的本机视频。');
  if(!['.mp4','.mov','.mkv','.avi','.wmv','.flv','.m4v','.webm'].includes(path.extname(media_file).toLowerCase()))throw new Error('视频号暂不支持这个视频格式。');
  const stat=fs.statSync(media_file);
  if(!stat.size)throw new Error('视频号素材文件为空。');
  const cover_file=data.cover_file?String(data.cover_file):'';
  let coverStat,coverDigest;
  if(cover_file) {
    if(!path.isAbsolute(cover_file)||!fs.existsSync(cover_file)||!fs.statSync(cover_file).isFile()||!['.jpg','.jpeg','.png','.webp'].includes(path.extname(cover_file).toLowerCase()))throw new Error('视频号封面文件不可用。');
    coverStat=fs.statSync(cover_file);if(!coverStat.size)throw new Error('视频号封面文件为空。');
    coverDigest=crypto.createHash('sha256').update(fs.readFileSync(cover_file)).digest('hex');
  }
  const coverFiles={portrait:cover_file,landscape:cover_file},coverDigests={portrait:coverDigest,landscape:coverDigest},coverProofs={},coverInfo=[];
  const suppliedPair=!!(data.cover_file_vertical||data.cover_file_horizontal);
  if(suppliedPair) {
    if(!data.cover_file_vertical||!data.cover_file_horizontal)throw new Error('视频号需要完整的 3:4 竖封面与 4:3 横封面。');
    for(const [slot,key,numerator,denominator] of [['portrait','cover_file_vertical',3,4],['landscape','cover_file_horizontal',4,3]]) {
      const file=String(data[key]||'');
      if(!path.isAbsolute(file)||!fs.existsSync(file)||!fs.statSync(file).isFile()||path.extname(file).toLowerCase()!=='.png')throw new Error('视频号横竖封面需为已准备好的 PNG 图片。');
      const fileStat=fs.statSync(file),bytes=fs.readFileSync(file);
      if(!fileStat.size||fileStat.size>32*1024**2||bytes.length<24||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'
        ||bytes.subarray(12,16).toString('ascii')!=='IHDR')throw new Error('视频号横竖封面文件不完整。');
      const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
      if(!width||!height||width*denominator!==height*numerator)throw new Error('视频号封面比例需要为个人主页 3:4、分享卡片 4:3。');
      coverFiles[slot]=file;coverDigests[slot]=crypto.createHash('sha256').update(bytes).digest('hex');
      coverProofs[slot]={...pngPixelProof(bytes),name:path.basename(file),size:fileStat.size,lastModified:Math.trunc(fileStat.mtimeMs)};
      coverInfo.push([slot,file,fileStat.size,fileStat.mtimeMs,coverDigests[slot],width,height]);
    }
  }
  const label=data.ai_generated===true?'含AI生成内容':'内容为转载';
  const request=[data.draft_key||'',title,body,source,media_file,stat.size,stat.mtimeMs,cover_file,coverStat?.size,coverStat?.mtimeMs,coverDigest,label];
  if(suppliedPair)request.push(coverInfo);
  return {title,text,body,tags,source,media_file,cover_file,coverDigest,coverFiles,coverDigests,coverProofs,coverInfo,label,ai_generated:data.ai_generated===true,
    request_hash:hash(request)};
}

// All state comes from rendered DOM and ordinary form values. No cookies, APIs,
// framework stores, cross-origin frame access or synthetic clicks are used.
function channelsDOM(request={mode:'inspect'}) {
  const clean=value=>String(value??'').replace(/\r\n?/g,'\n').replace(/\u00a0/g,' ').replace(/[ \t]+\n/g,'\n').trim();
  const visible=el=>{
    if(!el||!el.getBoundingClientRect)return false;
    const view=el.ownerDocument?.defaultView||window, style=view.getComputedStyle(el),rect=el.getBoundingClientRect();
    if(style.display==='none'||style.visibility==='hidden'||!rect.width||!rect.height)return false;
    const root=el.getRootNode?.();return !root?.host||visible(root.host);
  };
  const roots=[],seen=new Set();
  function collect(root) {
    if(!root||seen.has(root))return;seen.add(root);roots.push(root);
    for(const el of root.querySelectorAll('*')) {
      if(el.shadowRoot&&visible(el))collect(el.shadowRoot);
      if(el.tagName==='IFRAME'&&visible(el))try {if(el.contentDocument)collect(el.contentDocument);}catch {}
    }
  }
  collect(document);
  const all=selector=>[...new Set(roots.flatMap(root=>[...root.querySelectorAll(selector)]))];
  const shown=selector=>all(selector).filter(visible);
  const one=selector=>{const values=shown(selector);return values.length===1?values[0]:null;};
  const ownText=el=>clean(el?.innerText??el?.textContent);
  const editable=el=>el?.closest?.('[contenteditable],textarea,input');
  const mark=(name,el)=>{
    for(const old of all('[data-xpicks-channels-'+name+']'))old.removeAttribute('data-xpicks-channels-'+name);
    if(el)el.setAttribute('data-xpicks-channels-'+name,'true');return !!el;
  };
  const enabled=el=>!!el&&!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&!/(?:^|[-_\s])disabled(?:$|[-_\s])/.test(String(el.className));
  const leafExact=(text,selector='button,[role=button],label,span,div,a')=>{
    const nodes=shown(selector).filter(el=>!editable(el)&&ownText(el)===text);
    return nodes.filter(el=>!nodes.some(child=>child!==el&&el.contains(child)));
  };
  if(request.mode==='token') {
    document.documentElement.setAttribute('data-xpicks-channels-token',request.token);return true;
  }
  if(request.mode==='choice'||request.mode==='waitChoice') {
    const nodes=leafExact(request.text);
    return request.mode==='waitChoice'?nodes.length===1:mark('choice',nodes.length===1?nodes[0]:null);
  }
  if(request.mode==='scrollTarget') {
    const nodes=shown(request.selector);
    if(nodes.length!==1||!enabled(nodes[0]))return false;
    // Native fill/paste can scroll the composer to its lower fields. Restore
    // the requested visible control to the viewport before a native click.
    if(typeof nodes[0].scrollIntoView!=='function')return false;
    nodes[0].scrollIntoView({block:'center',inline:'center',behavior:'instant'});
    return true;
  }
  if(request.mode==='clickPoint') {
    const nodes=shown(request.selector);
    if(nodes.length!==1||!enabled(nodes[0]))return null;
    const target=nodes[0],rect=target.getBoundingClientRect(),x=rect.left+rect.width/2,y=rect.top+rect.height/2;
    if(x<0||y<0||x>=window.innerWidth||y>=window.innerHeight)return null;
    const containing=node=>roots.filter(root=>root.host&&root.contains(node));
    let node=target,candidates=containing(node),root=candidates.length===1?candidates[0]:null,wujie=false;
    // Wujie redirects child.ownerDocument/getRootNode() into a backing document.
    // Use the explicitly observed visible shadow-root containment instead.
    // Each native hit test must still agree; overlays and iframes never retry.
    for(let depth=0;root?.host&&depth<roots.length;depth++) {
      const hit=root.elementFromPoint?.(x,y);
      if(!hit||!(hit===node||node.contains(hit)))return null;
      const host=root.host;
      if(host.tagName==='WUJIE-APP')wujie=true;
      if(!visible(host))return null;
      node=host;candidates=containing(node);
      if(candidates.length>1)return null;
      root=candidates[0]||(document.contains(node)?document:null);
    }
    if(!wujie||root!==document)return null;
    const hit=document.elementFromPoint(x,y);
    if(!hit||!(hit===node||node.contains(hit)))return null;
    return {x,y};
  }
  const dialogs=shown('div.weui-desktop-dialog,[role=dialog],div.common-dialog');
  const dialogOwnText=el=>{
    const copy=el.cloneNode(true);copy.querySelectorAll('div.weui-desktop-dialog,[role=dialog],div.common-dialog').forEach(child=>child.remove());
    return clean(copy.textContent);
  };
  const coverDialogs=dialogs.filter(el=>/编辑分享卡片|编辑视频号动态封面|编辑动态封面|编辑个人主页卡片|编辑封面/.test(dialogOwnText(el)));
  const cropDialogs=dialogs.filter(el=>/裁剪封面图|裁剪封面|裁剪图片/.test(dialogOwnText(el)));
  const repostDialogs=dialogs.filter(el=>el.matches('.weui-desktop-dialog')
    &&ownText(el.querySelector('.weui-desktop-dialog__title'))==='添加转载来源');
  const repostDialog=dialogs.length===1&&repostDialogs.length===1?repostDialogs[0]:null;
  const sourceInputs=repostDialog?[...repostDialog.querySelectorAll('textarea.repost-textarea[placeholder="在此处填写转载来源，例如视频链接或账号名等"][maxlength="500"]')].filter(visible):[];
  const sourceInput=sourceInputs.length===1?sourceInputs[0]:null;
  const sourceButtons=repostDialog?[...repostDialog.querySelectorAll('button')].filter(el=>visible(el)&&ownText(el)==='完成'): [];
  const sourceButton=sourceButtons.length===1?sourceButtons[0]:null;
  const knownRepostDialog=!!sourceInput&&!!sourceButton&&!repostDialog.querySelector('a,input,select,[contenteditable],[role=checkbox]');
  if(request.mode==='repostSource')return mark('repost-source',knownRepostDialog?sourceInput:null);
  if(request.mode==='repostConfirm')return mark('repost-confirm',knownRepostDialog&&enabled(sourceButton)&&clean(sourceInput.value)===request.value?sourceButton:null);

  const coverSlots={
    landscape:one('div.horizon-cover-wrap,div.horizontal-cover-wrap'),
    portrait:one('div.vertical-cover-wrap'),
  };
  const preview=el=>{
    if(!el)return {signature:'',loaded:false};
    const images=[...el.querySelectorAll('img')].filter(visible);
    const frameVisible=image=>{
      const view=image.ownerDocument.defaultView, style=view.getComputedStyle(image), rect=image.getBoundingClientRect();
      if(style.objectFit==='cover'||style.clipPath!=='none'||style.transform!=='none')return false;
      const ratio=image.naturalWidth/image.naturalHeight, rendered=rect.width/rect.height;
      if(style.objectFit!=='contain'&&Math.abs(ratio-rendered)>.02)return false;
      for(let parent=image.parentElement;parent&&parent!==el.parentElement;parent=parent.parentElement) {
        const ps=view.getComputedStyle(parent),pr=parent.getBoundingClientRect();
        if(/hidden|clip|scroll|auto/.test(ps.overflow+ps.overflowX+ps.overflowY)
          &&(rect.left<pr.left-1||rect.top<pr.top-1||rect.right>pr.right+1||rect.bottom>pr.bottom+1))return false;
      }
      return true;
    };
    return {signature:images.map(image=>image.currentSrc||image.src||'').filter(Boolean).join('|'),
      source:images.length===1?(images[0].currentSrc||images[0].src||''):'',
      completeFrame:images.length===1&&frameVisible(images[0]),
      loaded:images.length>0&&images.every(image=>image.complete&&image.naturalWidth>=32&&image.naturalHeight>=32)};
  };
  const coverCanvas=dialog=>{
    if(!dialog)return null;
    const canvases=[...dialog.querySelectorAll('canvas.cr-image')].filter(el=>visible(el)
      &&el.closest('div.weui-desktop-dialog,[role=dialog],div.common-dialog')===dialog);
    if(canvases.length!==1)return null;
    const canvas=canvases[0],boundary=canvas.closest('.cr-boundary');
    const ports=boundary?[...boundary.querySelectorAll('.cr-viewport')].filter(visible):[];
    if(ports.length!==1||!canvas.width||!canvas.height)return null;
    const rect=canvas.getBoundingClientRect(),viewport=ports[0].getBoundingClientRect(),view=canvas.ownerDocument.defaultView;
    let upright=true;
    const transform=view.getComputedStyle(canvas).transform;
    if(transform&&transform!=='none')try {
      const matrix=new (view.DOMMatrixReadOnly||DOMMatrixReadOnly)(transform);
      upright=matrix.a>0&&matrix.d>0&&Math.abs(matrix.b)<.00001&&Math.abs(matrix.c)<.00001&&Math.abs(matrix.a-matrix.d)<.00001;
    }catch {upright=false;}
    const completeFrame=upright&&rect.width>0&&rect.height>0&&
      ['left','top','right','bottom'].every(edge=>Math.abs(rect[edge]-viewport[edge])<=.1);
    return {width:canvas.width,height:canvas.height,completeFrame,
      signature:JSON.stringify([canvas.width,canvas.height,rect.left,rect.top,rect.right,rect.bottom,viewport.left,viewport.top,viewport.right,viewport.bottom,transform])};
  };
  const uploadFiles=dialog=>dialog?[...dialog.querySelectorAll('.single-cover-uploader-wrap input[type=file]')]
    .filter(el=>visible(el.closest('.single-cover-uploader-wrap'))
      &&el.closest('div.weui-desktop-dialog,[role=dialog],div.common-dialog')===dialog)
    .flatMap(el=>[...(el.files||[])].map(file=>({name:file.name,size:file.size,lastModified:file.lastModified}))):[];
  const currentCover=coverDialogs.length===1?coverDialogs[0]:null;
  const canvasState=coverCanvas(currentCover),coverFiles=uploadFiles(currentCover);
  const coverTitle=ownText(currentCover?.querySelector('.weui-desktop-dialog__title'));
  const combinedPortrait=!!coverSlots.portrait&&!coverSlots.landscape
    &&ownText(coverSlots.portrait.querySelector('.cover-tips')).replace(/\s+/g,'')==='个人主页和分享卡片(3:4)';
  // The combined 3:4 editor uses the generic title "编辑封面"; its two
  // preview labels and sole portrait entry identify this native dialog.
  const combinedEditor=combinedPortrait&&coverTitle==='编辑封面'
    &&dialogOwnText(currentCover).includes('个人主页卡片预览')
    &&dialogOwnText(currentCover).includes('分享卡片预览')
    &&!!currentCover.querySelector('.single-cover-uploader-wrap input[type=file]');
  const coverSlot=currentCover?combinedPortrait&&(/个人主页.*分享卡片|个人主页卡片/.test(coverTitle)||combinedEditor)?'portrait':
    /分享卡片/.test(coverTitle)?'landscape':/个人主页卡片/.test(coverTitle)?'portrait':'':'';
  if(request.mode==='coverProof') {
    if(!canvasState?.completeFrame||cropDialogs.length||coverFiles.length>1)return null;
    const canvas=[...currentCover.querySelectorAll('canvas.cr-image')].find(el=>visible(el)
      &&el.closest('div.weui-desktop-dialog,[role=dialog],div.common-dialog')===currentCover);
    return (async()=>{
      try {
        const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
        const digest=await crypto.subtle.digest('SHA-256',pixels);
        return {...canvasState,slot:coverSlot,files:coverFiles,
          pixel_sha256:[...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('')};
      }catch {return null;}
    })();
  }
  const recommendations=shown('.ant-popover').filter(el=>
    [...el.querySelectorAll('.img-recommend-wrap .title')].some(title=>ownText(title)==='使用此素材作为封面？'));
  const recommendedSlots=Object.entries(coverSlots).filter(([,el])=>el?.matches('.ant-popover-open')).map(([slot])=>slot);
  const recommendationSlot=recommendations.length===1&&recommendedSlots.length===1?recommendedSlots[0]:'';
  if(request.mode==='coverDirect') {
    if(recommendationSlot!==request.slot||coverDialogs.length||cropDialogs.length)return false;
    const buttons=[...recommendations[0].querySelectorAll('.btn-directly-edit button')].filter(el=>visible(el)&&enabled(el)&&ownText(el)==='直接编辑');
    return mark('cover-direct',buttons.length===1?buttons[0]:null);
  }
  if(request.mode==='coverEntry') {
    const slot=coverSlots[request.slot];
    if(!slot||dialogs.length)return false;
    const surfaces=[...slot.querySelectorAll('.horizon-img-wrap,.vertical-img-wrap')].filter(visible);
    return mark('cover-entry',surfaces.length===1?surfaces[0]:slot);
  }
  if(request.mode==='coverFile') {
    if(coverDialogs.length!==1||cropDialogs.length)return false;
    const candidates=[...coverDialogs[0].querySelectorAll('input[type=file]')].filter(el=>{
      const panel=el.closest('.single-cover-uploader-wrap')||el.parentElement;
      return visible(panel)&&(!el.accept||/image|png|jpe?g|webp/i.test(el.accept));
    });
    // Only our exact last upload may remain in this reused native input.
    // Any other selected file is a human edit and must be preserved.
    const files=candidates.length===1?[...(candidates[0].files||[])]:[];
    const owned=files.length===1&&request.allowOwnedFile&&['name','size','lastModified']
      .every(key=>files[0][key]===request.allowOwnedFile[key]);
    return mark('cover-file',candidates.length===1&&(!files.length||owned)?candidates[0]:null);
  }
  if(request.mode==='coverConfirm') {
    const pool=request.crop?cropDialogs:coverDialogs;
    if(pool.length!==1)return false;
    const dialog=pool[0],canvas=coverCanvas(dialog),image=canvas?{loaded:canvas.completeFrame}:preview(dialog);
    if(!image.loaded||shown('[aria-busy=true],.uploading-wrap,.uploading-status-wrap,.primary-loading,.loading-wrap').some(el=>dialog.contains(el)))return false;
    const candidates=[...dialog.querySelectorAll('button')].filter(el=>visible(el)&&enabled(el)
      &&el.closest('div.weui-desktop-dialog,[role=dialog],div.common-dialog')===dialog
      &&/^(确定|确认|完成|保存)$/.test(ownText(el)));
    return mark('cover-confirm',candidates.length===1?candidates[0]:null);
  }
  const title=one('input[placeholder="填写短标题有机会获得更多流量"]');
  const editor=one('div.post-desc-box > div.input-editor[contenteditable]:not([contenteditable="false"]),div.input-editor[contenteditable="true"]');
  // Native contenteditable paragraphs use block boundaries and <br> rather than
  // literal newlines. Read that displayed content without CSS paragraph spacing.
  const readEditable=el=>{
    if(!el)return '';
    const read=parent=>[...parent.childNodes].map((node,index)=>{
      if(node.nodeType===3)return node.textContent||'';
      if(node.nodeType!==1)return '';
      if(node.tagName==='BR')return parent.childNodes.length===1?'':'\n';
      return (/^(DIV|P)$/.test(node.tagName)&&index>0?'\n':'')+read(node);
    }).join('');
    return clean(read(el).replace(/\u200b/g,''));
  };
  mark('title',title);mark('editor',editor);
  const entries=shown('button.weui-desktop-btn').filter(el=>ownText(el)==='发表视频'&&enabled(el));
  mark('entry',entries.length===1?entries[0]:null);
  const uploadInputs=all('input[type=file]').filter(el=>{
    const accept=(el.accept||'').toLowerCase(),parent=el.parentElement;
    return visible(parent)&&!el.closest('div.weui-desktop-dialog,[role=dialog],div.common-dialog')
      &&(/video|\.mp4/.test(accept)||!accept);
  });
  mark('upload',uploadInputs.length===1?uploadInputs[0]:null);
  const submits=shown('div.form-btns button').filter(el=>ownText(el)==='发表');
  const submit=submits.length===1?submits[0]:null;mark('publish',submit);
  const bodies=roots.map(root=>clean(root.body?.innerText||root.textContent)).join('\n');
  const hasEditor=!!title&&!!editor;
  const isChannels=location.hostname==='channels.weixin.qq.com';
  const login=/\/login(?:\.html)?/.test(location.pathname)
    ||shown('iframe').some(el=>/open\.weixin\.qq\.com\/connect\/qrconnect/.test(el.src))
    ||(!hasEditor&&!entries.length&&/微信扫码登录|扫码登录|请使用微信扫描二维码登录/.test(bodies));
  const challenge=dialogs.some(el=>/实名验证|实名认证|安全验证|请完成验证|验证码/.test(ownText(el)))
    ||shown('iframe').some(el=>/captcha|security\.|verify/i.test(el.src));
  const errors=shown('[role=alert],.weui-desktop-toast,.weui-desktop-form__tips,.status-msg.error,.error-msg')
    .map(ownText).filter(text=>/上传失败|发表失败|发布失败|异常|超出|不能为空|不支持|请填写|长度不符/.test(text));
  const mediaNodes=shown('div.media-status-content'),videos=shown('video');
  const selectedFiles=uploadInputs.flatMap(el=>[...(el.files||[])].map(f=>({name:f.name,size:f.size,lastModified:f.lastModified})));
  const mediaText=mediaNodes.map(ownText).join('\n');
  const busy=/上传中|处理中|转码中|正在上传|正在处理|等待上传/.test(mediaText)||mediaNodes.some(el=>el.querySelector('[aria-busy=true]'));
  const mediaPresent=selectedFiles.length>0||mediaNodes.length>0||videos.some(v=>v.currentSrc||v.src);
  const covers=Object.fromEntries(Object.entries(coverSlots).map(([name,el])=>[name,preview(el)]));
  const readyEvidence=/上传成功|上传完成|处理完成/.test(mediaText)||videos.some(v=>v.readyState>=2)
    ||Object.values(covers).some(p=>p.loaded);
  const mediaReady=hasEditor&&mediaPresent&&readyEvidence&&!busy&&!errors.length;
  const mediaSignature=JSON.stringify([selectedFiles,videos.map(v=>v.currentSrc||v.src||''),mediaNodes.length]);
  const checked=el=>el?.matches?.('input')?!!el.checked:
    el?.getAttribute?.('aria-checked')==='true'||!!el?.querySelector?.('input:checked')||/(?:^|\s)(?:is-)?(?:checked|selected)(?:\s|$)/.test(String(el?.className||''));
  const controlLabel=el=>clean(el.getAttribute('aria-label')||el.closest('label')?.innerText||el.parentElement?.innerText);
  const controls=shown('input[type=checkbox],input[type=radio],[role=checkbox],[role=radio],[role=switch]');
  // Native inputs may be visually hidden inside their visible label.
  for(const el of all('input[type=checkbox],input[type=radio]'))if(!controls.includes(el)&&visible(el.closest('label')))controls.push(el);
  const originals=controls.filter(el=>/声明原创|声明为原创|声明后[，,]\s*作品将展示原创标记/.test(controlLabel(el)));
  let original=originals.length?originals.some(checked)?'yes':'no':'unknown';
  // The native immediate option is “不定时”. A substring /定时/ would
  // misclassify that checked radio as a scheduled post and stop every draft.
  const scheduleKind=el=>{
    const label=controlLabel(el);
    if(/^(不定时|立即发表|立即发布|立即发送)$/.test(label))return 'immediate';
    if(/^定时(?:发表|发布|发送)?$/.test(label))return 'scheduled';
    return '';
  };
  const scheduleControls=controls.filter(el=>scheduleKind(el));
  const dateInputs=shown('input[placeholder*="发表时间"],input[placeholder*="请选择时间"],input[type=datetime-local]');
  const scheduled=dateInputs.some(el=>clean(el.value))
    ||scheduleControls.some(el=>scheduleKind(el)==='scheduled'&&checked(el));
  const immediate=scheduleControls.some(el=>scheduleKind(el)==='immediate'&&checked(el))
    ||scheduleControls.some(el=>el.matches('input[type=checkbox]')&&scheduleKind(el)==='scheduled'&&!checked(el));
  const schedule=scheduled?'scheduled':immediate?'immediate':'unknown';
  const visibilityNodes=shown('[role=combobox],select,.weui-desktop-dropdown__selected,.weui-desktop-dropdown__switch')
    .filter(el=>/公开|所有人可见|仅自己|私密|朋友可见|部分可见/.test(ownText(el)||el.value));
  const audienceControls=controls.filter(el=>/^(公开(?:可见)?|所有人可见|仅自己(?:可见)?|私密|朋友可见|部分可见)$/.test(controlLabel(el)));
  const selectedVisibility=[...visibilityNodes.map(el=>clean(el.value||ownText(el))),
    ...audienceControls.filter(checked).map(controlLabel)].join('|');
  let visibility=/仅自己|私密|朋友可见|部分可见/.test(selectedVisibility)?'restricted':
    /公开|所有人可见/.test(selectedVisibility)?'public':'unknown';
  // Verified 2026-12-10: this complete desktop video form has video labelling,
  // but no original-work or audience controls. Recognize only its known route
  // and full rendered structure; missing controls on another form stay unknown.
  const forms=shown('.post-create-wrap .post-edit-wrap.material-edit-wrap > .form');
  const form=forms.length===1?forms[0]:null;
  const labelText=el=>clean(el.querySelector(':scope > span')?.textContent
    ||[...el.childNodes].filter(node=>node.nodeType===3).map(node=>node.textContent).join(''));
  const formLabels=form?[...form.querySelectorAll(':scope > .form-item > .label,:scope > .post-time-wrap > .form-item > .label')]
    .filter(visible).map(labelText):[];
  const knownLabels=['封面预览','视频描述','短标题','位置','添加到合集','链接','活动','定时发表','视频标注','原创声明','声明原创','原创'];
  const knownForm=isChannels&&location.pathname==='/platform/post/create'&&form&&title&&editor
    &&form.contains(title)&&form.contains(editor)&&submit&&form.contains(submit)
    &&['封面预览','视频描述','短标题','定时发表','视频标注'].every(label=>formLabels.includes(label))
    &&formLabels.every(label=>knownLabels.includes(label))
    &&coverSlots.portrait&&form.contains(coverSlots.portrait)
    &&(coverSlots.landscape&&form.contains(coverSlots.landscape)
      ||combinedPortrait&&videos.length===1&&videos[0].videoWidth>0&&videos[0].videoHeight>videos[0].videoWidth)
    &&[...form.querySelectorAll('.post-with-mark-tag .mark-tag-select')].some(visible)
    &&[...form.querySelectorAll('.form-btns button')].some(el=>visible(el)&&ownText(el)==='保存草稿');
  const composerVariant=knownForm?(combinedPortrait?'desktop-portrait-combined-20261211':'desktop-video-20261210'):'';
  if(knownForm&&!originals.length)original='not_requested';
  if(knownForm&&!visibilityNodes.length&&!audienceControls.length)visibility='platform_default';
  const nativeChoices=form?[...form.querySelectorAll('.position-display .location-name,.post-album-display .display-text,.link-display-wrap,.activity-display')]
    .filter(visible).map(el=>[el.closest('.form-item')?.querySelector(':scope > .label')?.textContent?.trim()||'',ownText(el)]):[];
  const labelNodes=shown('span,div').filter(el=>!editable(el)&&/^(含AI生成内容|内容为转载)$/.test(ownText(el))
    &&!el.closest('.option-list-wrap,.option-item,.mark-tag-options,.mark-tag-option,[role=listbox],[role=option],.weui-desktop-dropdown__list'));
  const labels=[...new Set(labelNodes.map(ownText))];
  const selectedMark=one('.post-with-mark-tag .mark-tag-select > .select-display');
  const selectedMarkText=ownText(selectedMark);
  const contentLabel=selectedMark?(selectedMarkText==='选择视频标注'?'':selectedMarkText):labels.length===1?labels[0]:'';
  // Native vertical video has a single combined 3:4 card; landscape video
  // still requires both cards. Never infer this variant from a missing image.
  const requiredCovers=composerVariant==='desktop-portrait-combined-20261211'?['portrait']:['landscape','portrait'];
  const initialCoversReady=requiredCovers.every(slot=>covers[slot].loaded&&covers[slot].signature
    &&(!composerVariant||covers[slot].signature.split('|').every(value=>{
      try {const url=new URL(value);return url.protocol==='https:'&&url.hostname==='finder.video.qq.com';}catch {return false;}
    })));
  const settings=controls.map(el=>[el.name||controlLabel(el),checked(el)])
    .concat(shown('select,input[type=datetime-local],input[placeholder*="发表时间"],input[placeholder*="请选择时间"]').map(el=>[el.name||el.placeholder||controlLabel(el),clean(el.value)]));
  const settingsSignature=JSON.stringify([original,schedule,visibility,settings,composerVariant,nativeChoices]);
  const successNodes=shown('[role=status],[role=alert],.success-title,.success-msg,.result-title,.weui-desktop-msg__title')
    .filter(el=>!editable(el)&&/^(发表成功|发布成功|已发表)[！!。.\s]*$/.test(ownText(el)));
  const success=successNodes.length>0;
  const receiptScope=successNodes[0]?.closest('.weui-desktop-msg,.publish-success,.post-success,[role=dialog]')||null;
  const receiptTitle=clean(receiptScope?.querySelector('.post-title,.title-text,.video-title')?.textContent);
  const receiptLink=receiptScope?[...receiptScope.querySelectorAll('a[href]')].find(el=>/^https:\/\/channels\.weixin\.qq\.com\//.test(el.href))?.href||'':'';
  const receiptSignature=success?JSON.stringify([location.href,successNodes.map(ownText),receiptTitle,receiptLink]):'';
  const unknownDialogs=dialogs.filter(el=>!coverDialogs.includes(el)&&!cropDialogs.includes(el)&&!(knownRepostDialog&&el===repostDialog));
  // Only a plain, standalone publish confirmation belongs to this click.
  // Terms, originality, scheduling and permission prompts always stay manual.
  let confirmButton=null;
  if(dialogs.length===1&&unknownDialogs.length===1) {
    const dialog=dialogs[0],copy=dialog.cloneNode(true);
    copy.querySelectorAll('button,[role=button]').forEach(node=>node.remove());
    const prompt=clean(copy.textContent).replace(/\s+/g,'');
    const buttons=[...dialog.querySelectorAll('button,[role=button]')].filter(el=>visible(el)&&enabled(el)
      &&(/^(?:确认|确定)(?:发表|发布)$/.test(ownText(el))||prompt&&/^(?:确认|确定|发表|发布)$/.test(ownText(el))));
    if(buttons.length===1&&!dialog.querySelector('a,input,select,textarea,[contenteditable],[role=checkbox],[role=switch]')
      &&/^(?:(?:是否|确认|确定)(?:要|立即)?(?:发表|发布)(?:(?:该|这条|本条|此|当前|这个)?(?:视频|作品|动态))?吗?[？?]?)?$/.test(prompt)) {
      confirmButton=buttons[0];
    }
  }
  mark('publish-confirm',confirmButton);
  const submitConfirmation=confirmButton?ownText(confirmButton):unknownDialogs.length?'blocked':'';
  const state={url:location.href,isChannels,login,challenge,hasEntry:entries.length===1,hasUpload:uploadInputs.length===1,
    hasTitle:!!title,hasEditor:!!editor,title:clean(title?.value),text:readEditable(editor),
    token:document.documentElement.getAttribute('data-xpicks-channels-token')||'',
    mediaPresent,mediaReady,mediaSignature,fileNames:selectedFiles.map(f=>f.name),uploadBusy:busy,
    contentLabel,original,schedule,visibility,composerVariant,nativeChoices,settingsSignature,covers,requiredCovers,coverSignature:JSON.stringify(covers),
    coverSlots:Object.fromEntries(Object.entries(coverSlots).map(([name,el])=>[name,!!el])),
    coverOpen:coverDialogs.length>0,cropOpen:cropDialogs.length>0,
    coverDialogPreview:canvasState?{signature:canvasState.signature,loaded:canvasState.completeFrame,source:'',completeFrame:false}:
      coverDialogs.length===1?preview(coverDialogs[0]):{signature:'',loaded:false},
    coverCanvas:canvasState,coverUploadFiles:coverFiles,coverSlot,initialCoversReady,
    coverRecommendationOpen:recommendations.length>0,coverRecommendationSlot:recommendationSlot,
    repostSourceOpen:knownRepostDialog,repostSourceValue:knownRepostDialog?clean(sourceInput.value):'',
    repostSourceText:clean(form?.querySelector('.post-with-mark-tag .mark-tag-body')?.innerText||''),
    blockedDialog:unknownDialogs.length>0,submitConfirmation,submitEnabled:enabled(submit),errors,
    success,receiptTitle,receiptLink,receiptSignature};
  if(request.mode==='waitValue')return state[request.kind]===request.value||login||challenge||errors.length>0||state.blockedDialog;
  if(request.mode==='waitMedia')return state.mediaReady||login||challenge||errors.length>0||state.blockedDialog;
  if(request.mode==='waitInitialCovers')return state.mediaReady&&initialCoversReady||login||challenge||errors.length>0||state.blockedDialog;
  if(request.mode==='waitStableInitialCovers')return state.coverSignature!==request.signature
    ||Date.now()>=request.notBefore&&state.mediaReady&&initialCoversReady||login||challenge||errors.length>0||state.blockedDialog;
  if(request.mode==='waitHome')return state.hasEntry||state.hasUpload||hasEditor||login||challenge||state.blockedDialog;
  if(request.mode==='waitEditor')return state.hasUpload||hasEditor||login||challenge||state.blockedDialog;
  // The same dialog can remain visible briefly during its dismissal animation.
  if(request.mode==='waitSubmitPrompt'||request.mode==='waitAfterConfirm') {
    return request.mode==='waitSubmitPrompt'&&state.blockedDialog||login||challenge||errors.length>0||!hasEditor||success;
  }
  if(request.mode==='waitCover')return state.coverOpen||state.cropOpen||state.coverRecommendationOpen||state.blockedDialog;
  if(request.mode==='waitCoverEditor')return state.coverOpen||state.cropOpen||state.blockedDialog;
  if(request.mode==='waitCoverPreview')return state.cropOpen||state.coverDialogPreview.loaded||state.blockedDialog;
  if(request.mode==='waitCoverUpload')return state.cropOpen||state.blockedDialog||
    (canvasState?.width===request.expected.width&&canvasState?.height===request.expected.height
      &&(!coverFiles.length||coverFiles.length===1&&coverFiles[0].name===request.expected.name&&coverFiles[0].size===request.expected.size));
  if(request.mode==='waitCoverClosed')return !state.coverOpen&&!state.cropOpen;
  if(request.mode==='waitRepostSource')return state.repostSourceOpen&&state.repostSourceValue===request.value||login||challenge||state.blockedDialog;
  if(request.mode==='waitRepostClosed')return !state.repostSourceOpen||login||challenge||state.blockedDialog;
  return state;
}
export const inspectChannels=page=>page.evaluate(channelsDOM,{mode:'inspect'});
export const inspectChannelsCover=page=>page.evaluate(channelsDOM,{mode:'coverProof'});
const channelsNoInput=Symbol('channels-no-input');
function noInputFailure(error) {
  const failure=new Error(String(error?.message||error),{cause:error});
  failure[channelsNoInput]=true;return failure;
}
export async function clickChannels(page,selector,beforeFallback=null) {
  try {await page.click(selector);}
  catch(error) {
    const message=String(error?.message||error||'');
    // This exact error guarantees that the locator dispatched no input.
    // Other timeouts, control loss and uncertain clicks must never be retried.
    if(!/matched 1 elements?,? but none can receive input/i.test(message)
      ||!/<wujie-app[^>]*> intercepts pointer events/i.test(message))throw error;
    let point;
    try {
      point=await page.evaluate(channelsDOM,{mode:'clickPoint',selector});
      if(!point) {
        if(!await page.evaluate(channelsDOM,{mode:'scrollTarget',selector}))throw error;
        point=await page.evaluate(channelsDOM,{mode:'clickPoint',selector});
      }
      if(!point||!page.mouse?.click)throw error;
      if(beforeFallback) {
        if(!await beforeFallback())throw new Error('原生点击前草稿发生变化，已停止操作。');
        point=await page.evaluate(channelsDOM,{mode:'clickPoint',selector});
        if(!point)throw error;
      }
    } catch(blocked) {throw noInputFailure(blocked);}
    // Do not attach no-input proof to errors after native mouse dispatch begins.
    await page.mouse.click(point.x,point.y,{label:'操作视频号表单'});
  }
}

const fields=['title','text','contentLabel','original','schedule','visibility','composerVariant','settingsSignature','mediaSignature','coverSignature'];
const snapshot=state=>Object.fromEntries(fields.map(key=>[key,state[key]]));
function unchanged(state,draft,except=[]) {
  const old=draft.channels?.last;
  return !!old&&state.token===draft.token&&fields.filter(key=>!except.includes(key)).every(key=>state[key]===old[key]);
}
async function checkpoint(ctx,state) {
  if(state)ctx.draft.channels.last=snapshot(state);
  if(await ctx.saveDraft()===false)throw new Error('视频号草稿状态未能保存，已停止操作。');
}
async function wait(page,mode,timeout=20000) {await page.waitForFunction(channelsDOM,{mode},{timeout}).catch(ordinaryTimeout);return inspectChannels(page);}
const pauseForState=state=>state.login?result('login','请先登录视频号助手。'):
  state.challenge?result('user_editing','视频号需要身份或安全验证，请在任务 Space 完成。'):
  state.blockedDialog?result('user_editing','视频号有待处理的页面提示，草稿已保留。'):null;
async function choose(page,text) {
  await page.waitForFunction(channelsDOM,{mode:'waitChoice',text},{timeout:10000}).catch(ordinaryTimeout);
  if(!await page.evaluate(channelsDOM,{mode:'choice',text}))return false;
  await clickChannels(page,CHANNELS_SELECTORS.choice);return true;
}
async function put(ctx,selector,value,kind) {
  const before=await inspectChannels(ctx.page);
  if(!unchanged(before,ctx.draft)||pauseForState(before)||ctx.draft.channels.pending_copy)return false;
  ctx.draft.channels.pending_copy={kind,value};await checkpoint(ctx);
  if(!unchanged(await inspectChannels(ctx.page),ctx.draft))return false;
  try {
    if(kind==='text'){await ctx.page.focus(selector);await ctx.page.keyboard.paste({text:value});}
    else await ctx.page.fill(selector,value);
  }catch(error) {
    // Ego explicitly reports that native paste succeeded but restoring the
    // clipboard failed. Reconcile the visible text; never paste a second time.
    if(kind!=='text'||!/paste completed[\s\S]*could not restore the clipboard[\s\S]*do not retry the paste/i.test(String(error?.message||error)))throw error;
  }
  await ctx.page.waitForFunction(channelsDOM,{mode:'waitValue',kind,value},{timeout:10000}).catch(ordinaryTimeout);
  const after=await inspectChannels(ctx.page);
  if(after[kind]!==value||!unchanged(after,ctx.draft,[kind]))return false;
  delete ctx.draft.channels.pending_copy;
  await checkpoint(ctx,after);return true;
}
function settingsReady(state) {
  const nativeDefault=['desktop-video-20261210','desktop-portrait-combined-20261211'].includes(state.composerVariant);
  return (state.original==='no'||nativeDefault&&state.original==='not_requested')
    &&state.schedule==='immediate'
    &&(state.visibility==='public'||nativeDefault&&state.visibility==='platform_default');
}
function requiredCoverSlots(state) {
  return state.composerVariant==='desktop-portrait-combined-20261211'&&state.coverSlots?.portrait&&!state.coverSlots?.landscape
    ?['portrait']:['landscape','portrait'];
}
function coversReady(state,input,draft) {
  const source=draft.channels?.repost_source_done;
  return !state.repostSourceOpen&&!draft.channels?.pending_repost_source
    &&(!source||source===input.source&&state.repostSourceText?.includes(source))
    &&!!input.cover_file&&requiredCoverSlots(state).every(slot=>draft.channels?.covers_done?.[slot]&&state.covers[slot].loaded);
}
function fullImageMatches(preview,input) {
  // Until a live cover editor has been verified, only a complete displayed
  // data image whose bytes match our file is proof. A blob URL, a crop preview,
  // or a different image needs human review; ratios alone are not evidence.
  if(!preview?.completeFrame||!preview.loaded||!input.coverDigest)return false;
  const match=/^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(preview.source||'');
  return !!match&&crypto.createHash('sha256').update(Buffer.from(match[1],'base64')).digest('hex')===input.coverDigest;
}
function otherCoverUnchanged(state,draft,slot) {
  if(!unchanged(state,draft,['coverSignature']))return false;
  try {
    const before=JSON.parse(draft.channels.last.coverSignature),other=slot==='landscape'?'portrait':'landscape';
    return JSON.stringify(state.covers[other])===JSON.stringify(before[other]);
  }catch {return false;}
}
function exactCoverProof(proof,expected,slot) {
  // The native uploader clears input.files after decoding. Its exact complete
  // canvas pixels still prove the owned pending upload; a remaining file must
  // also match, and multiple or substituted files can never be adopted.
  return !!proof?.completeFrame&&proof.slot===slot&&proof.width===expected.width&&proof.height===expected.height
    &&proof.pixel_sha256===expected.pixel_sha256&&Array.isArray(proof.files)
    &&(proof.files.length===0||proof.files.length===1&&proof.files[0].name===expected.name
      &&proof.files[0].size===expected.size&&Math.abs(proof.files[0].lastModified-expected.lastModified)<=2);
}
// This is the native attribution dialog, not a publish confirmation. Its
// source belongs in the platform's source field rather than the caption.
async function applyRepostSource(input,ctx) {
  const {page,draft}=ctx,record=draft.channels;
  let state=await inspectChannels(page);
  const pending=record.pending_repost_source;
  if(!state.repostSourceOpen&&!pending)return null;
  if(input.label!=='内容为转载'||state.contentLabel!==input.label||!unchanged(state,draft)
    ||pauseForState(state)||input.source.length>500||draft.submission_started)return preserved();
  if(pending&&pending.value!==input.source)return preserved();
  if(!state.repostSourceOpen) {
    if(pending?.stage!=='saving'||!state.repostSourceText?.includes(input.source))
      return result('user_editing','视频号转载来源保存结果待核对，未重复确认。');
    record.repost_source_done=input.source;delete record.pending_repost_source;await checkpoint(ctx,state);return null;
  }
  if(state.repostSourceValue&&state.repostSourceValue!==input.source)return preserved();
  if(pending?.stage==='saving')return result('user_editing','视频号转载来源保存结果待核对，未重复确认。');
  record.pending_repost_source={value:input.source,stage:'filling'};await checkpoint(ctx);
  if(state.repostSourceValue!==input.source) {
    if(!await page.evaluate(channelsDOM,{mode:'repostSource'}))return preserved();
    await page.fill(CHANNELS_SELECTORS.repostSource,input.source);
    await page.waitForFunction(channelsDOM,{mode:'waitRepostSource',value:input.source},{timeout:8000}).catch(ordinaryTimeout);
  }
  state=await inspectChannels(page);
  if(!unchanged(state,draft)||pauseForState(state)||!state.repostSourceOpen||state.repostSourceValue!==input.source
    ||!await page.evaluate(channelsDOM,{mode:'repostConfirm',value:input.source}))return preserved();
  record.pending_repost_source.stage='saving';await checkpoint(ctx);
  await clickChannels(page,CHANNELS_SELECTORS.repostConfirm,async()=>{
    const current=await inspectChannels(page);
    return unchanged(current,draft)&&!pauseForState(current)&&current.repostSourceOpen&&current.repostSourceValue===input.source;
  });
  state=await wait(page,'waitRepostClosed',10000);
  if(!unchanged(state,draft)||pauseForState(state)||state.repostSourceOpen
    ||!state.repostSourceText?.includes(input.source))
    return result('user_editing','视频号转载来源保存结果待核对，已保留现场。');
  record.repost_source_done=input.source;delete record.pending_repost_source;await checkpoint(ctx,state);return null;
}
async function applyCovers(input,ctx) {
  const {page,draft}=ctx;
  if(!input.cover_file)return result('user_editing','视频号尚未设置选题封面，请在平台核对横版、竖版封面。');
  const first=await inspectChannels(page);
  for(const slot of requiredCoverSlots(first)) {
    const slotInput={...input,cover_file:input.coverFiles[slot],coverDigest:input.coverDigests[slot]},expected=input.coverProofs[slot];
    let state=await inspectChannels(page),pending=draft.channels.cover_in_progress;
    if(draft.channels.covers_done?.[slot]) {
      if(!unchanged(state,draft))return preserved();
      continue;
    }
    if(pending&&pending.slot!==slot)return result('user_editing','封面操作与当前卡片不一致，已保留原页面。');
    if(pending?.stage==='saving') {
      // A completed save is reconciled from the native selected image, not a
      // second confirmation click. Unclosed or unchanged editors stay intact.
      if(!pending.verified||state.coverOpen||state.cropOpen||!state.covers[slot].loaded
        ||!state.covers[slot].signature||state.covers[slot].signature===pending.before
        ||!otherCoverUnchanged(state,draft,slot))return result('user_editing','视频号封面保存结果还待核对，未重复确认。');
      draft.channels.covers_done||={};draft.channels.covers_done[slot]=true;
      if(pending.file)draft.channels.last_cover_upload=pending.file;
      delete draft.channels.cover_in_progress;await checkpoint(ctx,state);continue;
    }
    if(!unchanged(state,draft))return preserved();
    if(!pending) {
      if(!state.coverSlots[slot]||state.coverOpen||state.cropOpen)return result('user_editing','未能核对视频号封面控件，请在平台确认选题封面。');
      pending=draft.channels.cover_in_progress={slot,before:state.covers[slot].signature,stage:'opening'};
      await checkpoint(ctx);
    }
    let uploadedNow=false;
    if(pending.stage==='opening') {
      if(state.cropOpen)return result('user_editing','当前有封面裁剪待处理，未替换已有内容。');
      if(!state.coverOpen&&!state.coverRecommendationOpen) {
        if(!await page.evaluate(channelsDOM,{mode:'coverEntry',slot}))return result('user_editing','未找到唯一的封面入口，请在平台查看。');
        await clickChannels(page,CHANNELS_SELECTORS.coverEntry);
        state=await wait(page,'waitCover',10000);
      }
      if(pauseForState(state))return pauseForState(state);
      if(state.coverRecommendationOpen&&!state.coverOpen) {
        if(state.coverRecommendationSlot!==slot||!unchanged(state,draft)
          ||!await page.evaluate(channelsDOM,{mode:'coverDirect',slot}))return result('user_editing','封面提示与当前卡片不一致，未采用推荐素材。');
        await clickChannels(page,CHANNELS_SELECTORS.coverDirect,async()=>{
          const current=await inspectChannels(page);
          return current.coverRecommendationSlot===slot&&unchanged(current,draft)&&!pauseForState(current);
        });
        state=await wait(page,'waitCoverEditor',10000);
        if(pauseForState(state))return pauseForState(state);
      }
      if(!state.coverOpen||expected&&state.coverSlot!==slot||!unchanged(state,draft)
        ||!await page.evaluate(channelsDOM,{mode:'coverFile',allowOwnedFile:draft.channels.last_cover_upload||null})) {
        return result('user_editing','视频号封面编辑器需要核对，尚未替换封面。');
      }
      pending.stage='uploading';await checkpoint(ctx);
      await page.setInputFiles(CHANNELS_SELECTORS.coverFile,[slotInput.cover_file]);
      uploadedNow=true;
    }
    if(pending.stage!=='uploading')return result('user_editing','封面操作状态需要核对，未重复上传。');
    if(expected) {
      await page.waitForFunction(channelsDOM,{mode:'waitCoverUpload',expected},{timeout:25000}).catch(ordinaryTimeout);
      state=await inspectChannels(page);
    } else {
      if(!uploadedNow)return result('user_editing','尚未核实上次封面上传，未重复选择文件。');
      state=await wait(page,'waitCoverPreview',25000);
    }
    if(pauseForState(state))return pauseForState(state);
    if(state.cropOpen)return result('user_editing','视频号需要裁剪封面，请先核对主体和原作者署名是否完整，尚未自动确认。');
    if(!state.coverOpen||!otherCoverUnchanged(state,draft,slot))return preserved();
    let proof=null;
    if(expected) {
      proof=await inspectChannelsCover(page);
      if(!exactCoverProof(proof,expected,slot))return result('user_editing','尚未核实完整封面与原图一致，未自动裁剪或保存。');
    } else if(!fullImageMatches(state.coverDialogPreview,slotInput)) {
      return result('user_editing','尚未核实封面完整展示，请在视频号核对，未自动裁剪或保存。');
    }
    if(!await page.evaluate(channelsDOM,{mode:'coverConfirm',crop:false}))return result('user_editing','封面预览尚未确认，未保存为选题封面。');
    pending.stage='saving';pending.verified=expected?{pixel_sha256:proof.pixel_sha256,width:proof.width,height:proof.height}:true;
    if(proof?.files?.length===1)pending.file=proof.files[0];
    await checkpoint(ctx);
    state=await inspectChannels(page);
    if(!otherCoverUnchanged(state,draft,slot)||pauseForState(state)
      ||expected&&!exactCoverProof(await inspectChannelsCover(page),expected,slot))return preserved();
    await clickChannels(page,CHANNELS_SELECTORS.coverConfirm,async()=>{
      const current=await inspectChannels(page);
      return !pauseForState(current)&&otherCoverUnchanged(current,draft,slot)
        &&(!expected||exactCoverProof(await inspectChannelsCover(page),expected,slot));
    });
    state=await wait(page,'waitCoverClosed',10000);
    if(state.coverOpen||state.cropOpen||!state.covers[slot].loaded||!state.covers[slot].signature
      ||state.covers[slot].signature===pending.before||!otherCoverUnchanged(state,draft,slot)) {
      return result('user_editing','尚未核对已保存的封面，请在视频号查看。');
    }
    draft.channels.covers_done||={};draft.channels.covers_done[slot]=true;
    if(pending.file)draft.channels.last_cover_upload=pending.file;
    delete draft.channels.cover_in_progress;await checkpoint(ctx,state);
  }
  return null;
}

async function confirmSubmission(ctx) {
  try {
    const state=await inspectChannels(ctx.page),job=ctx.draft.channels;
    // An unrelated home page, disappearing button or an old toast is not proof.
    const fresh=state.success&&state.receiptSignature&&state.receiptSignature!==job?.before_receipt;
    const matched=state.receiptTitle?state.receiptTitle===job?.expected_title:
      state.token===ctx.draft.token&&state.url===job?.submission_url&&!state.hasEditor;
    if(state.isChannels&&fresh&&matched&&job?.submission_url) {
      ctx.draft.published=true;ctx.draft.ready=false;
      ctx.draft.url=state.receiptLink||CHANNELS_REVIEW_URL;await ctx.saveDraft();
      return result('published','已提交视频号，审核结果可在平台查看。',ctx.draft.url);
    }
  }catch(error) {
    if(workspaceInterrupted(error))return {...result('uncertain','视频号发表结果待核对，浏览器需要先处理当前权限或接管状态。'),...interruption(error)};
  }
  return result('uncertain','视频号发表结果待核对，请到平台检查，系统不会重复提交。');
}
async function stableInitialCovers(page) {
  const deadline=Date.now()+50000;
  let state=await wait(page,'waitInitialCovers',50000);
  const complete=value=>value.mediaReady&&requiredCoverSlots(value).every(slot=>value.covers[slot].loaded)
    &&value.initialCoversReady!==false&&!value.coverOpen&&!value.cropOpen;
  while(Date.now()<deadline) {
    if(pauseForState(state)||state.errors.length)return null;
    if(!complete(state)) {
      // A native upload can briefly switch media sources after the wait fired.
      // Keep observing the same upload within the bound instead of asking the
      // user to retry or selecting the file a second time.
      state=await wait(page,'waitInitialCovers',Math.max(1,deadline-Date.now()));
      continue;
    }
    const signature=state.coverSignature;
    await page.waitForFunction(channelsDOM,{mode:'waitStableInitialCovers',signature,notBefore:Date.now()+180},
      {timeout:Math.max(1,Math.min(3000,deadline-Date.now()))}).catch(ordinaryTimeout);
    state=await inspectChannels(page);
    if(pauseForState(state)||state.errors.length)return null;
    if(complete(state)&&state.coverSignature===signature)return state;
  }
  return null;
}
function canAddDerivedCovers(data,input,draft) {
  if(!data.cover_file_vertical||!data.cover_file_horizontal||!draft.channels
    ||draft.submission_started||draft.published||draft.channels.cover_in_progress
    ||Object.keys(draft.channels.covers_done||{}).length)return false;
  const legacy={...data};delete legacy.cover_file_vertical;delete legacy.cover_file_horizontal;
  try {return draft.channels.request_hash===validateChannelsInput(legacy).request_hash&&input.coverInfo.length===2;}
  catch {return false;}
}
export async function prepareChannels(data,ctx) {
  const {page,draft}=ctx;
  if(!page||!draft||typeof ctx.saveDraft!=='function')throw new Error('视频号适配器缺少草稿上下文。');
  if(draft.published)return result('published',null,draft.url);
  if(draft.submission_started)return confirmSubmission(ctx);
  let input;
  try {input=validateChannelsInput(data);}catch(error){return result('error',error.message);}
  try {
    let state=await inspectChannels(page);
    if(state.url==='about:blank') {await page.goto(CHANNELS_ENTRY_URL);state=await wait(page,'waitHome',20000);}
    if(pauseForState(state))return pauseForState(state);
    if(!state.isChannels)return preserved();
    const addingDerivedCovers=draft.channels?.request_hash!==input.request_hash&&canAddDerivedCovers(data,input,draft);
    if(draft.channels?.request_hash&&draft.channels.request_hash!==input.request_hash&&!addingDerivedCovers)return preserved();
    if(draft.channels) {
      const pending=draft.channels.pending_copy;
      if(pending) {
        const expected=pending.kind==='title'?input.title:pending.kind==='text'?input.body:null;
        if(expected===null||pending.value!==expected||state[pending.kind]!==expected||!unchanged(state,draft,[pending.kind]))return preserved();
        draft.channels[pending.kind==='title'?'title_done':'body_done']=true;
        delete draft.channels.pending_copy;await checkpoint(ctx,state);
      }
      if(draft.channels.upload_started&&!draft.channels.media_recorded) {
        const autoTitle=path.basename(input.media_file,path.extname(input.media_file));
        if(state.token!==draft.token||state.text!==(draft.channels.last?.text||'')
          ||state.title!==(draft.channels.last?.title||'')&&state.title!==autoTitle
          ||state.contentLabel&&state.contentLabel!==draft.channels.last?.contentLabel)return preserved();
      } else if(draft.channels.cover_in_progress?.stage==='saving') {
        if(!otherCoverUnchanged(state,draft,draft.channels.cover_in_progress.slot))return preserved();
      } else if(!unchanged(state,draft))return preserved();
      if(addingDerivedCovers) {
        // Native ownership and unchanged-field checks above still apply.
        // This only binds system-made contain copies of the same approved cover.
        draft.channels.request_hash=input.request_hash;await checkpoint(ctx);
      }
    } else {
      if(state.title||state.text||state.mediaPresent||state.coverOpen||state.cropOpen||state.contentLabel||state.original==='yes'||state.schedule==='scheduled'||state.visibility==='restricted')return preserved();
      if(!state.hasUpload&&!state.hasEntry)return result('user_editing','视频号投稿入口暂未就绪，请在平台查看。');
      draft.token||=crypto.randomBytes(16).toString('hex');
      draft.channels={request_hash:input.request_hash,expected_title:input.title};
      draft.ready=false;
      await page.evaluate(channelsDOM,{mode:'token',token:draft.token});state.token=draft.token;
      await checkpoint(ctx,state);
    }
    if(draft.ready) {
      if(state.mediaReady&&state.submitEnabled&&!state.errors.length&&settingsReady(state)&&coversReady(state,input,draft)&&state.contentLabel===input.label)return result('ready');
      return result('user_editing','视频号草稿还需核对，请在平台查看。');
    }
    if(!state.hasUpload&&!state.hasEditor) {
      if(!state.hasEntry)return result('user_editing','视频号发表视频入口暂未就绪。');
      await clickChannels(page,CHANNELS_SELECTORS.entry);state=await wait(page,'waitEditor',25000);
      if(pauseForState(state))return pauseForState(state);
      if(state.title||state.text||state.mediaPresent||!state.hasUpload)return preserved();
      // Client navigation can replace the root document, but only this empty editor
      // reached by our recorded entry action may receive the ownership marker.
      await page.evaluate(channelsDOM,{mode:'token',token:draft.token});state.token=draft.token;
      await checkpoint(ctx,state);
    }
    if(!draft.channels.upload_started) {
      if(!unchanged(state,draft)||!state.hasUpload)return preserved();
      draft.channels.upload_started=true;await checkpoint(ctx);
      await page.setInputFiles(CHANNELS_SELECTORS.upload,[input.media_file]);
    }
    if(!draft.channels.media_recorded) {
      const stable=await stableInitialCovers(page);
      if(!stable)return result('user_editing','视频号正在处理视频与默认封面，已保留上传进度，请稍后继续。');
      state=stable;
    } else {
      state=await wait(page,'waitMedia',50000);
      if(pauseForState(state))return pauseForState(state);
      if(state.errors.length)return result('user_editing',state.errors[0]);
      if(!state.mediaReady)return result('user_editing','视频号仍在处理素材，已保留进度，请稍后继续。');
    }
    if(!draft.channels.media_recorded) {
      const autoTitle=path.basename(input.media_file,path.extname(input.media_file));
      if(state.token!==draft.token||state.text||state.title&&state.title!==autoTitle
        ||state.fileNames.length&&!state.fileNames.includes(path.basename(input.media_file)))return preserved();
      if(!settingsReady(state))return result('user_editing','请核对视频号的原创声明、公开范围与发表时间，尚未改动这些设置。');
      draft.channels.media_recorded=true;await checkpoint(ctx,state);
    } else if(draft.channels.cover_in_progress?.stage==='saving') {
      if(!otherCoverUnchanged(state,draft,draft.channels.cover_in_progress.slot))return preserved();
    } else if(!unchanged(state,draft))return preserved();
    if(!draft.channels.title_done) {
      if(!await put(ctx,CHANNELS_SELECTORS.title,input.title,'title'))return preserved();
      draft.channels.title_done=true;await checkpoint(ctx);
    }
    if(!draft.channels.body_done) {
      if(!await put(ctx,CHANNELS_SELECTORS.editor,input.body,'text'))return preserved();
      draft.channels.body_done=true;await checkpoint(ctx);
    }
    state=await inspectChannels(page);
    if(draft.channels.cover_in_progress?.stage==='saving') {
      if(!otherCoverUnchanged(state,draft,draft.channels.cover_in_progress.slot))return preserved();
    } else if(!unchanged(state,draft))return preserved();
    if(state.contentLabel!==input.label) {
      if(state.contentLabel)return preserved();
      if(!await choose(page,'选择视频标注')||!await choose(page,input.label))return result('user_editing','请在视频号核对“'+input.label+'”标注，外部素材不能声明原创。');
      await page.waitForFunction(channelsDOM,{mode:'waitValue',kind:'contentLabel',value:input.label},{timeout:10000}).catch(ordinaryTimeout);
      state=await inspectChannels(page);
      if(state.contentLabel!==input.label||!unchanged(state,draft,['contentLabel']))return preserved();
      await checkpoint(ctx,state);
    }
    const sourceResult=await applyRepostSource(input,ctx);if(sourceResult)return sourceResult;
    const coverResult=await applyCovers(input,ctx);if(coverResult)return coverResult;
    state=await inspectChannels(page);
    if(pauseForState(state))return pauseForState(state);
    if(!unchanged(state,draft)||state.text!==input.body||state.title!==input.title)return preserved();
    if(state.errors.length||!state.mediaReady||state.uploadBusy||!state.submitEnabled||!settingsReady(state)||!coversReady(state,input,draft)||state.repostSourceOpen||draft.channels.pending_repost_source
       ||state.coverOpen||state.cropOpen||state.contentLabel!==input.label)return result('user_editing',state.errors[0]||'视频号草稿尚未就绪，请在平台查看。');
    draft.ready=true;await checkpoint(ctx,state);return result('ready');
  }catch(error){return {...result(human(error)||draft.channels?'user_editing':'error',error?.message||'视频号备稿尚未完成，已保留进度。'),...interruption(error)};}
}
function submissionCheckpoint(draft) {
  return [[draft,'submission_started'],[draft,'submission_started_at'],
    [draft.channels,'submission_url'],[draft.channels,'before_receipt']]
    .map(([target,key])=>({target,key,present:Object.hasOwn(target,key),value:target[key]}));
}
function restoreSubmissionCheckpoint(values) {
  for(const {target,key,present,value} of values) {
    if(present)target[key]=value;else delete target[key];
  }
}
async function rollbackUnsubmittedDraft(ctx,before) {
  const armed=submissionCheckpoint(ctx.draft);
  restoreSubmissionCheckpoint(before);
  try {await checkpoint(ctx);return true;}
  catch {restoreSubmissionCheckpoint(armed);return false;}
}
// A completed native click is the success boundary for this adapter. Only
// inspect the current page for an immediate refusal or a required second click.
async function finishChannelsClick(ctx,beforeSubmission) {
  const {page,draft}=ctx;
  const sameEditor=state=>state.isChannels&&state.token===draft.token&&state.url===draft.channels.submission_url&&state.hasEditor;
  const canConfirm=state=>sameEditor(state)&&unchanged(state,draft)&&!state.login&&!state.challenge
    &&!state.success&&!state.errors.length&&state.mediaReady&&!state.uploadBusy&&!state.coverOpen&&!state.cropOpen&&!state.repostSourceOpen
    &&/^(?:(?:确认|确定)(?:发表|发布)?|发表|发布)$/.test(state.submitConfirmation);
  let after,interrupted,clickedAt;
  for(let step=0;step<2;step++) {
    clickedAt=new Date().toISOString();
    try {after=await wait(page,step===0?'waitSubmitPrompt':'waitAfterConfirm',600);}
    catch(error) {
      // A normal post-click navigation can destroy the editor immediately.
      // Neither a lost DOM nor a missing toast calls for another submission.
      interrupted=interruption(error);break;
    }
    if(after.success&&!after.errors.length&&!after.login&&!after.challenge)break;
    if(step===0&&canConfirm(after)) {
      const choice=after.submitConfirmation;
      await clickChannels(page,CHANNELS_SELECTORS.publishConfirm,async()=>{
        const current=await inspectChannels(page);
        return current.submitConfirmation===choice&&canConfirm(current);
      });
      continue;
    }
    const refusal=after.errors.length?result('error',after.errors[0]):pauseForState(after);
    if(!refusal&&!after.submitConfirmation)break;
    // Only the same visible composer can prove that a refusal belongs to us.
    if(sameEditor(after)&&await rollbackUnsubmittedDraft(ctx,beforeSubmission)) {
      return refusal||result('user_editing','视频号仍有待处理的发表提示，草稿已保留。');
    }
    return result('uncertain','视频号显示发布阻碍，已保留提交记录，避免重复发表。');
  }
  draft.submission_clicked_at=clickedAt;draft.published_at=clickedAt;
  draft.published=true;draft.ready=false;draft.url=CHANNELS_REVIEW_URL;
  let message='视频号已点击发表，按发布成功处理。';
  try {await checkpoint(ctx);}
  catch {message+='本机草稿标记未能保存，已保留提交锁。';}
  return {...result('published',message,draft.url),...interrupted};
}
export async function publishChannels(data,ctx) {
  if(data?.confirm_publish!==true)return result('error','请在选题工具明确确认发布到视频号。');
  const {page,draft}=ctx;
  if(draft.published)return result('published',null,draft.url);
  if(draft.submission_started)return confirmSubmission(ctx);
  // Only this invocation knows whether its newly armed lock preceded any input.
  // A lock can be released only on proven zero input or a visible refusal
  // from this exact composer. A generic click failure keeps its lock.
  let beforeSubmission=null,clickAttempted=false,observedSuccess=false;
  try {
    const input=validateChannelsInput(data),state=await inspectChannels(page);
    if(pauseForState(state))return pauseForState(state);
    if(!draft.ready||draft.channels?.request_hash!==input.request_hash)return result('error','请先准备视频号草稿。');
    if(!state.isChannels||!unchanged(state,draft)||state.success)return preserved();
    if(!state.mediaReady||state.uploadBusy||!state.submitEnabled||state.coverOpen||state.cropOpen||state.errors.length
      ||!settingsReady(state)||!coversReady(state,input,draft)||state.contentLabel!==input.label
      ||state.title!==input.title||state.text!==input.body)return result('user_editing',state.errors[0]||'视频号草稿尚未通过核对，暂未提交。');
    beforeSubmission=submissionCheckpoint(draft);
    draft.submission_started=true;draft.submission_started_at=new Date().toISOString();
    draft.channels.submission_url=state.url;draft.channels.before_receipt=state.receiptSignature;
    await checkpoint(ctx); // Must durably succeed before the only final click.
    // Persistence can yield to a human edit or native processing. Recheck the
    // same owned draft after the durable marker and immediately before clicking.
    const current=await inspectChannels(page);
    // A person may have submitted this page while the lock was being saved.
    // Observe its receipt; local no-click evidence cannot dismiss that success.
    if(current.success)return confirmSubmission(ctx);
    if(pauseForState(current)||!current.isChannels||!unchanged(current,draft)
      ||!current.mediaReady||current.uploadBusy||!current.submitEnabled||current.coverOpen||current.cropOpen||current.errors.length
      ||!settingsReady(current)||!coversReady(current,input,draft)||current.contentLabel!==input.label
      ||current.title!==input.title||current.text!==input.body) {
      if(await rollbackUnsubmittedDraft(ctx,beforeSubmission)) {
        beforeSubmission=null;
        return result('user_editing','视频号提交前状态发生变化，尚未提交，请核对后重试。');
      }
      return result('uncertain','草稿在提交前发生变化，提交锁未能清除，请查看视频号当前页面。');
    }
    clickAttempted=true;
    await clickChannels(page,CHANNELS_SELECTORS.publish,async()=>{
      const latest=await inspectChannels(page);
      observedSuccess=latest.success===true;
      return !pauseForState(latest)&&latest.isChannels&&unchanged(latest,draft)&&!latest.success
        &&latest.mediaReady&&!latest.uploadBusy&&latest.submitEnabled&&!latest.coverOpen&&!latest.cropOpen&&!latest.errors.length
        &&settingsReady(latest)&&coversReady(latest,input,draft)&&latest.contentLabel===input.label
        &&latest.title===input.title&&latest.text===input.body;
    });
    return await finishChannelsClick(ctx,beforeSubmission);
  }catch(error) {
    if(observedSuccess)return confirmSubmission(ctx);
    if(beforeSubmission&&(!clickAttempted||error?.[channelsNoInput]===true))await rollbackUnsubmittedDraft(ctx,beforeSubmission);
    if(draft.submission_started)return {...result('uncertain',workspaceInterrupted(error)?
      '视频号发表结果待核对，浏览器需要先处理当前权限或接管状态。':'视频号发表结果待核对，请到平台检查，系统不会重复提交。'),...interruption(error)};
    return {...result(human(error)?'user_editing':'error',error?.message||'视频号发表前检查失败，尚未提交。'),...interruption(error)};
  }
}
