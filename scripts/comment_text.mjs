import {countXText} from '../site/x-text.js';

let input='';
try{
  for await(const chunk of process.stdin){input+=chunk;if(Buffer.byteLength(input,'utf8')>1024*1024)throw new Error('input_too_large')}
  const request=JSON.parse(input);
  if(!request||typeof request.text!=='string')throw new Error('text_required');
  process.stdout.write(JSON.stringify(countXText(request.text))+'\n');
}catch(error){
  process.stderr.write(JSON.stringify({error:error?.message==='input_too_large'?'input_too_large':'invalid_text_input'})+'\n');
  process.exitCode=2;
}
