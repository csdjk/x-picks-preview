// Shared, interruptible micro-interactions. All state updates stay synchronous.
// Sampled damped springs on the compositor: no per-frame layout or dependency.
const presets = {
  press: {duration:220, damping:6.8, frequency:10.5},
  fast: {duration:260, damping:7.4, frequency:10.2},
  view: {duration:340, damping:7.6, frequency:9.1},
  layout: {duration:320, damping:7.2, frequency:9.7},
  window: {duration:360, damping:7.5, frequency:9.2}
};
const preference = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
const active = new Map();
export function springProgress(t, damping=7.4, frequency=10.2) {
  if(t<=0)return 0;if(t>=1)return 1;
  return 1-Math.exp(-damping*t)*(Math.cos(frequency*t)+damping/frequency*Math.sin(frequency*t));
}
export function springFrames(from,to,preset='fast',samples=24) {
  const {damping,frequency}=presets[preset]||presets.fast;
  return Array.from({length:samples+1},(_,i)=>{
    const t=i/samples,p=springProgress(t,damping,frequency);
    const values={offset:t};
    for(const key of Object.keys(from))values[key]=from[key]+(to[key]-from[key])*p;
    return values;
  });
}
export function motionAllowed(node) {
  return Boolean(node?.isConnected && typeof node.animate==='function' && !preference?.matches
    && !node.ownerDocument?.hidden && !node.closest?.('[data-interacting]'));
}
export function cancelMotion(node) {
  const item=active.get(node);
  if(item){active.delete(node);item.animation.cancel();item.done?.()}
}
export function cancelAllMotion() {for(const node of [...active.keys()])cancelMotion(node)}
preference?.addEventListener?.('change',()=>{if(preference.matches)cancelAllMotion()});
function play(node,frames,options,done) {
  cancelMotion(node);
  if(!motionAllowed(node)){done?.();return null}
  try{
    const animation=node.animate(frames,{fill:'none',...options});
    const item={animation,done};active.set(node,item);
    const settle=()=>{if(active.get(node)!==item)return;active.delete(node);done?.()};
    animation.onfinish=settle;animation.oncancel=settle;
    return animation;
  }catch{done?.();return null}
}
function transformFrame(f) {
  return {offset:f.offset,transform:'translate3d('+f.x.toFixed(3)+'px,'+f.y.toFixed(3)+'px,0) scale('+f.sx.toFixed(5)+','+f.sy.toFixed(5)+')',
    opacity:Math.max(0,Math.min(1,f.opacity))};
}
function spring(node,from,preset='fast') {
  const config=presets[preset]||presets.fast;
  return play(node,springFrames({x:0,y:0,sx:1,sy:1,opacity:1,...from},{x:0,y:0,sx:1,sy:1,opacity:1},preset).map(transformFrame),
    {duration:config.duration,easing:'linear'});
}
export function motionEnter(node,offset=5,preset='fast',axis='Y') {
  return spring(node,{x:axis==='X'?offset:0,y:axis==='Y'?offset:0,sx:preset==='view'?.992:1,sy:preset==='view'?.992:1,opacity:.48},preset);
}
export function motionPulse(node) {
  return spring(node,{sx:.78,sy:.78,opacity:.86},'press');
}
export function motionWindowEnter(node) {
  return spring(node,{y:9,sx:.965,sy:.965,opacity:0},'window');
}
export function motionWindowExit(node,done) {
  return play(node,[{opacity:1,transform:'translate3d(0,0,0) scale(1)'},
    {opacity:0,transform:'translate3d(0,7px,0) scale(.976)'}],{duration:155,easing:'cubic-bezier(.32,0,.68,0)'},done);
}
export function motionShift(node,dx,dy,scaleX=1,scaleY=1) {
  if(Math.abs(dx)<.75&&Math.abs(dy)<.75&&Math.abs(scaleX-1)<.01&&Math.abs(scaleY-1)<.01)return;
  return spring(node,{x:dx,y:dy,sx:scaleX,sy:scaleY},'layout');
}
// Read only visible rows, cap work on large lists; use stable keys across redraws.
export function captureLayout(container,rows=container?.children||[],key=node=>node) {
  const result=new Map();
  if(!motionAllowed(container))return result;
  const bounds=container.getBoundingClientRect();
  if(!bounds.width||!bounds.height)return result;
  for(const node of rows){
    if(result.size>=24)break;
    const rect=node.getBoundingClientRect();
    if(rect.height>0&&rect.bottom>=bounds.top-40&&rect.top<=bounds.bottom+40)
      result.set(key(node),{node,rect});
  }
  return result;
}
export function animateLayout(container,before,rows=container?.children||[],key=node=>node,{enter=true}={}) {
  if(!motionAllowed(container))return;
  const bounds=container.getBoundingClientRect();
  const moves=[],arrivals=[];let n=0;
  if(!bounds.width||!bounds.height)return;
  for(const node of rows){
    const prior=before.get(key(node));
    if(prior?.node===node)cancelMotion(node);
    const rect=node.getBoundingClientRect();
    if(rect.height<=0||rect.bottom<bounds.top-32||rect.top>bounds.bottom+32)continue;
    if(++n>24)break;
    if(prior)moves.push([node,prior.rect.left-rect.left,prior.rect.top-rect.top]);
    else if(enter)arrivals.push(node);
  }
  for(const [node,x,y] of moves)motionShift(node,x,y);
  for(let i=0;i<arrivals.length;i++)motionEnter(arrivals[i],4+Math.min(i,5)*2,'fast');
}
export function motionText(node,value) {
  const next=String(value??'');
  if(!node||node.textContent===next)return false;
  const old=node.textContent;node.textContent=next;
  if(old&&next)motionEnter(node,5,'fast');
  return true;
}
// A single moving active background, no extra tab children and no changed
// accessibility semantics. Observers handle responsive width changes.
const tabGroups=new WeakMap();
export function syncTabMotion(group) {
  if(!group)return;
  let state=tabGroups.get(group);
  if(!state){
    state={};tabGroups.set(group,state);
    group.classList.add('motion-tab-group');
    if(typeof ResizeObserver==='function'){
      state.observer=new ResizeObserver(()=>align());
      state.observer.observe(group);
    }
  }
  function align(){
    const tab=group.querySelector('button[aria-pressed="true"],button[aria-selected="true"]');
    if(!tab||!group.isConnected||!tab.offsetWidth)return;
    if(state.tab!==tab){if(state.tab)state.observer?.unobserve?.(state.tab);state.observer?.observe(tab);state.tab=tab}
    const values=[tab.offsetLeft,tab.offsetTop,tab.offsetWidth,tab.offsetHeight];
    if(state.values?.every((v,i)=>v===values[i]))return;
    state.values=values;
    ['x','y','w','h'].forEach((k,i)=>group.style.setProperty('--motion-tab-'+k,values[i]+'px'));
    group.classList.add('motion-tab-ready');
  }
  align();
}

// Shared non-modal tool windows. Geometry is independent of page layout.
const INSET=8, DEFAULT_MIN={width:340,height:320};
const clamp=(value,low,high)=>Math.min(high,Math.max(low,value));
function bounds(viewport,min=DEFAULT_MIN){
  const width=Math.max(1,viewport.width),height=Math.max(1,viewport.height);
  const x=viewport.x||0,y=viewport.y||0;
  const mx=Math.min(INSET,Math.floor((width-1)/2)),my=Math.min(INSET,Math.floor((height-1)/2));
  const left=x+mx,top=y+my,right=x+width-mx,bottom=y+height-my;
  return {left,top,right,bottom,minWidth:Math.min(min.width,right-left),minHeight:Math.min(min.height,bottom-top)};
}
export function constrainWindowRect(rect,viewport,min=DEFAULT_MIN){
  const b=bounds(viewport,min);
  const width=clamp(rect.width,b.minWidth,b.right-b.left),height=clamp(rect.height,b.minHeight,b.bottom-b.top);
  return {x:clamp(rect.x,b.left,b.right-width),y:clamp(rect.y,b.top,b.bottom-height),width,height};
}
export function defaultWindowRect(viewport,{width=920,height=700,placement='center',min=DEFAULT_MIN}={}){
  width=Math.min(width,viewport.width-16);height=Math.min(height,viewport.height-40);
  const x=(viewport.x||0)+(placement==='right'?Math.max(8,viewport.width-width-64):(viewport.width-width)/2);
  const y=(viewport.y||0)+(placement==='right'?Math.min(65,Math.max(8,viewport.height-height-8)):Math.max(8,(viewport.height-height)/2));
  return constrainWindowRect({x,y,width,height},viewport,min);
}
export function resizeWindowRect(rect,direction,dx,dy,viewport,min=DEFAULT_MIN){
  const b=bounds(viewport,min),r=constrainWindowRect(rect,viewport,min);
  if(direction==='move')return constrainWindowRect({...r,x:r.x+dx,y:r.y+dy},viewport,min);
  let x=r.x,y=r.y,right=r.x+r.width,bottom=r.y+r.height;
  if(direction.includes('w'))x=clamp(x+dx,b.left,right-b.minWidth);
  if(direction.includes('e'))right=clamp(right+dx,x+b.minWidth,b.right);
  if(direction.includes('n'))y=clamp(y+dy,b.top,bottom-b.minHeight);
  if(direction.includes('s'))bottom=clamp(bottom+dy,y+b.minHeight,b.bottom);
  return {x,y,width:right-x,height:bottom-y};
}
function viewportRect(){
  const vv=window.visualViewport;
  return {x:vv?.offsetLeft||0,y:vv?.offsetTop||0,width:vv?.width||document.documentElement.clientWidth||window.innerWidth||1024,
    height:vv?.height||document.documentElement.clientHeight||window.innerHeight||768};
}
function readPreferred(key){
  try{
    const value=JSON.parse(localStorage.getItem(key));
    if(value&&['x','y','width','height'].every(k=>Number.isFinite(value[k]))&&value.width>0&&value.height>0)return value;
  }catch{}
  return null;
}
// Layer only these three tool windows. Existing overlays such as analytics
// retain their own higher layer. Pointer/focus changes never launch work.
const layers=new WeakMap();
function stackFor(doc){
  let stack=layers.get(doc);
  if(!stack){stack=[];layers.set(doc,stack)}
  for(let i=stack.length-1;i>=0;i--)if(!stack[i].isConnected||stack[i].hidden)stack.splice(i,1);
  return stack;
}
function updateStack(doc){stackFor(doc).forEach((panel,i)=>{panel.style.zIndex=String(57+i)})}
function raise(panel){
  const stack=stackFor(panel.ownerDocument),i=stack.indexOf(panel);
  if(i>=0)stack.splice(i,1);
  stack.push(panel);updateStack(panel.ownerDocument);
}
export function isFrontWindow(panel){
  return stackFor(panel.ownerDocument).at(-1)===panel;
}
function chromeButton(kind,label){
  const b=document.createElement('button');b.type='button';b.className='floating-'+kind;
  b.setAttribute('aria-label',label);b.title=label;
  b.innerHTML=kind==='grip'
    ?'<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="8" cy="6" r="1.5"/><circle cx="16" cy="6" r="1.5"/><circle cx="8" cy="12" r="1.5"/><circle cx="16" cy="12" r="1.5"/><circle cx="8" cy="18" r="1.5"/><circle cx="16" cy="18" r="1.5"/></svg>'
    :'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H3v5m13-5h5v5m0 8v5h-5M3 16v5h5"/><rect x="7" y="7" width="10" height="10" rx="2"/></svg>';
  return b;
}
export function mountFloatingWindow(panel,opener,{heading,closeButton,grip,resetButton,storageKey,defaultRect=defaultWindowRect,
    min=DEFAULT_MIN,restoreParent=null,onRect=()=>{},handlePrefix=''}={}){
  const win=panel.ownerDocument.defaultView||window;
  panel.classList.add('floating-window');
  panel.setAttribute('aria-modal','false');
  panel.tabIndex=-1;
  heading.classList.add('floating-titlebar');
  if(!grip){grip=chromeButton('grip','移动窗口 · 方向键移动 · Home 复位');heading.prepend(grip)}
  if(!resetButton){resetButton=chromeButton('reset','恢复默认位置和大小');closeButton.before(resetButton)}
  grip.title='拖动标题栏 · 双击复位';resetButton.title='恢复默认位置和大小';
  let rect=null,preferred=readPreferred(storageKey),interaction=null,opened=false;
  function apply(value){
    rect=constrainWindowRect(value,viewportRect(),min);
    Object.assign(panel.style,{left:rect.x+'px',top:rect.y+'px',right:'auto',bottom:'auto',width:rect.width+'px',height:rect.height+'px'});
    onRect(rect);
  }
  function remember(){
    if(!rect)return;preferred={...rect};
    try{localStorage.setItem(storageKey,JSON.stringify(preferred))}catch{}
  }
  function reset(){
    preferred=null;try{localStorage.removeItem(storageKey)}catch{}
    if(opened){
      cancelMotion(panel);const before=panel.getBoundingClientRect();
      apply(defaultRect(viewportRect()));const after=panel.getBoundingClientRect();
      if(after.width&&after.height)motionShift(panel,before.left-after.left,before.top-after.top,before.width/after.width,before.height/after.height);
    }
  }
  function start(event,direction,handle){
    if(!opened||interaction||event.button!==0||event.isPrimary===false)return;
    event.preventDefault();cancelMotion(panel);raise(panel);
    if(!rect)apply(defaultRect(viewportRect()));
    interaction={direction,handle,id:event.pointerId,x:event.clientX,y:event.clientY,rect:{...rect},moved:false};
    panel.dataset.interacting=direction;
    try{handle.setPointerCapture(event.pointerId)}catch{}
  }
  function move(event){
    const drag=interaction;if(!drag||drag.id!==event.pointerId)return;
    event.preventDefault();
    const dx=event.clientX-drag.x,dy=event.clientY-drag.y;
    if(!drag.moved&&Math.hypot(dx,dy)<2)return;
    drag.moved=true;apply(resizeWindowRect(drag.rect,drag.direction,dx,dy,viewportRect(),min));
  }
  function finish(event){
    if(!interaction||event&&interaction.id!==event.pointerId)return;
    const drag=interaction;interaction=null;delete panel.dataset.interacting;
    if(drag.moved)remember();
    try{if(drag.handle.hasPointerCapture(drag.id))drag.handle.releasePointerCapture(drag.id)}catch{}
  }
  function bindPointer(node){
    node.addEventListener('pointermove',move);node.addEventListener('pointerup',finish);
    node.addEventListener('pointercancel',finish);node.addEventListener('lostpointercapture',finish);
  }
  for(const direction of ['n','s','e','w','ne','nw','se','sw']){
    const handle=document.createElement('div');handle.className='floating-resize floating-resize-'+direction;
    if(handlePrefix)handle.classList.add(handlePrefix,handlePrefix+'-'+direction);
    handle.dataset.resize=direction;handle.setAttribute('aria-hidden','true');panel.append(handle);
    handle.addEventListener('pointerdown',event=>start(event,direction,handle));bindPointer(handle);
  }
  const interactive=target=>target.closest('button,a,input,textarea,select,[contenteditable],summary');
  heading.addEventListener('pointerdown',event=>{if(!interactive(event.target)||grip.contains(event.target))start(event,'move',heading)});
  heading.addEventListener('dblclick',event=>{if(!interactive(event.target)||grip.contains(event.target))reset()});
  bindPointer(heading);resetButton.addEventListener('click',reset);
  grip.addEventListener('keydown',event=>{
    if(event.key==='Home'){event.preventDefault();event.stopPropagation();reset();return}
    const offsets={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
    if(!opened||!offsets[event.key])return;
    event.preventDefault();event.stopPropagation();
    const [x,y]=offsets[event.key],step=event.shiftKey?32:10;
    // Alt+arrows also give keyboard users a way to resize.
    const direction=event.altKey?'se':'move';
    apply(resizeWindowRect(rect,direction,x*step,y*step,viewportRect(),min));remember();
  });
  panel.addEventListener('pointerdown',()=>{if(opened)raise(panel)});
  panel.addEventListener('focusin',()=>{if(opened)raise(panel)});
  function fit(){
    if(!opened)return;
    if(interaction)finish();
    apply(preferred||defaultRect(viewportRect()));
  }
  return {
    show(focus=true){
      if(opened){raise(panel);return}
      cancelMotion(panel);
      opened=true;preferred=readPreferred(storageKey)||preferred;
      if(restoreParent)document.body.append(panel);
      panel.hidden=false;opener.setAttribute('aria-expanded','true');
      fit();raise(panel);motionWindowEnter(panel);
      win.addEventListener('resize',fit);
      win.visualViewport?.addEventListener('resize',fit);win.visualViewport?.addEventListener('scroll',fit);
      if(focus)panel.focus({preventScroll:true});
    },
    close(focus=true,immediate=false){
      if(!opened){if(immediate)cancelMotion(panel);return}
      cancelMotion(panel);finish();opened=false;
      const animated=!immediate&&motionAllowed(panel);
      const oldInert=panel.inert,oldAria=panel.getAttribute('aria-hidden');
      if(animated){
        panel.style.setProperty('--motion-exit-display',win.getComputedStyle(panel).display);
        panel.dataset.motionExit='true';panel.inert=true;panel.setAttribute('aria-hidden','true');
      }
      panel.hidden=true;opener.setAttribute('aria-expanded','false');
      win.removeEventListener('resize',fit);
      win.visualViewport?.removeEventListener('resize',fit);win.visualViewport?.removeEventListener('scroll',fit);
      updateStack(panel.ownerDocument);
      if(focus&&opener.isConnected)opener.focus({preventScroll:true});
      const settle=()=>{
        delete panel.dataset.motionExit;panel.style.removeProperty('--motion-exit-display');
        if(animated){panel.inert=oldInert;if(oldAria===null)panel.removeAttribute('aria-hidden');else panel.setAttribute('aria-hidden',oldAria)}
        if(restoreParent)restoreParent.append(panel);
      };
      if(animated)motionWindowExit(panel,settle);else settle();
    },
    get open(){return opened;},reset,isFront:()=>isFrontWindow(panel)
  };
}
