import assert from 'node:assert/strict';
import test from 'node:test';
import {springProgress,springFrames,motionEnter,motionShift,motionText,cancelMotion,cancelAllMotion} from '../site/floating-window.js';

test('spring tracks exact endpoints, has restrained overshoot, and is finite',()=>{
 for(const preset of ['press','fast','view','layout','window']){
  const frames=springFrames({x:100,y:-40,opacity:0},{x:0,y:0,opacity:1},preset);
  assert.equal(frames[0].x,100);
  assert.equal(frames.at(-1).x,0);
  assert.equal(frames.at(-1).opacity,1);
  for(const f of frames) {
   assert.ok(Number.isFinite(f.x)&&Number.isFinite(f.y)&&Number.isFinite(f.opacity));
   assert.ok(f.x>=-20&&f.x<=100);
  }
 }
 assert.equal(springProgress(0),0);assert.equal(springProgress(1),1);
});
function fakeNode(){
 const calls=[];
 const node={isConnected:true,ownerDocument:{hidden:false},closest:()=>null,textContent:'7',
  animate(frames,options){const anim={frames,options,cancelled:false,cancel(){this.cancelled=true;this.oncancel?.()}};calls.push(anim);return anim}};
 return {node,calls};
}
test('layout uses actual displacement, without a 20 pixel clamp',()=>{
 const {node,calls}=fakeNode();
 motionShift(node,0,168);
 assert.match(calls[0].frames[0].transform,/168\.000px/);
 assert.match(calls[0].frames.at(-1).transform,/0\.000px/);
 cancelAllMotion();
});
test('repeated text does not restart motion, and new motion cancels the old one',()=>{
 const {node,calls}=fakeNode();
 assert.equal(motionText(node,'7'),false);
 assert.equal(calls.length,0);
 assert.equal(motionText(node,'8'),true);
 assert.equal(node.textContent,'8');
 motionEnter(node,4);
 assert.equal(calls.length,2);
 assert.equal(calls[0].cancelled,true);
 cancelMotion(node);
 assert.equal(calls[1].cancelled,true);
});
test('detached and hidden-document nodes never animate',()=>{
 const {node,calls}=fakeNode();
 node.isConnected=false;
 motionEnter(node,4);
 node.isConnected=true;node.ownerDocument.hidden=true;
 motionEnter(node,4);
 assert.equal(calls.length,0);
});
