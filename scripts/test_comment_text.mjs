import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {countXText} from '../site/x-text.js';

test('official X weighted length accepts 140 Chinese characters and rejects 141',()=>{
  assert.deepEqual(countXText('你'.repeat(140)),{weightedLength:280,valid:true});
  assert.deepEqual(countXText('你'.repeat(141)),{weightedLength:282,valid:false});
  assert.deepEqual(countXText('a'.repeat(280)),{weightedLength:280,valid:true});
});
test('recognized URLs count as 23 regardless of visible URL length',()=>{
  assert.deepEqual(countXText('https://x.com'),{weightedLength:23,valid:true});
  assert.deepEqual(countXText('https://example.com/'+ 'a'.repeat(300)),{weightedLength:23,valid:true});
  assert.equal(countXText('看看 https://example.com/').weightedLength,28);
});
test('emoji sequences are a single weighted entity and NFC counting leaves input untouched',()=>{
  for(const text of ['👨‍👩‍👧‍👦','👩🏽‍💻','🏳️‍🌈','👍🏽','🇨🇳'])assert.deepEqual(countXText(text),{weightedLength:2,valid:true},text);
  const text='e\u0301';assert.deepEqual(countXText(text),{weightedLength:1,valid:true});assert.equal(text.length,2);
  assert.deepEqual(countXText(''),{weightedLength:0,valid:false});
  assert.equal(countXText('\uFFFE').valid,false);
});
test('Node validation CLI returns the same complete result without changing text',()=>{
  const path=fileURLToPath(new URL('./comment_text.mjs',import.meta.url));
  for(const text of ['你'.repeat(140),'你'.repeat(141),'👩🏽‍💻 https://example.com/','e\u0301']){
    const result=spawnSync(process.execPath,[path],{input:JSON.stringify({text}),encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stderr,'');
    assert.deepEqual(JSON.parse(result.stdout),countXText(text));
  }
  const invalid=spawnSync(process.execPath,[path],{input:'{"text":17}',encoding:'utf8'});
  assert.equal(invalid.status,2);assert.equal(invalid.stdout,'');assert.deepEqual(JSON.parse(invalid.stderr),{error:'invalid_text_input'});
});
