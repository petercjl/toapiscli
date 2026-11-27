import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {describeModel,getChannel,listProviderModels} from '../src/providers.mjs';
import {validateModelInput} from '../src/media-rest.mjs';
import {generateTask,getTask,waitTask} from '../src/tasks.mjs';

const id='gpt-image-2.6-sunburst';
const nas={baseUrl:'https://nas.example.test/omni/v1',apiKey:'smg_'+'x'.repeat(43)};
const config={schemaVersion:4,providers:{nas,
  toapis:{site:'cn',apiKey:'sk-'+'t'.repeat(24)},aipaiai:{[id]:{apiKey:'sk-'+'a'.repeat(24)}}}};
const png=Buffer.from('89504e470d0a1a0a','hex');
const reply=(body,status=200)=>Response.json(body,{status});
const model={id,kind:'image',provider:'nas',implemented:true,capabilities:{
  resolutions:['1K','2K','4K'],aspect_ratios:['1:1','3:4'],max_reference_images:16,max_output_images:4,
}};

async function workspace(t) {
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'toapiscli-media-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 return root;
}

test('discovery keeps the same model in each configured channel and honors explicit channel',async()=>{
 const transport=async (target,init)=>{
  const url=new URL(target);
  if(url.origin===new URL(nas.baseUrl).origin) {
   if(url.pathname.endsWith('/models')) return reply({data:[{...model,type:'image'}]});
   assert.ok(url.pathname.endsWith('/models/'+id));
   return reply({...model,request_schema:{properties:{reference_images:{maxItems:16}}}});
  }
  if(url.host==='toapis.cn') return reply({data:url.searchParams.get('type')==='image'?[{id}]:[]});
  assert.equal(url.host,'aipaiai.cn');
  assert.equal(init.headers.Authorization,'Bearer '+config.providers.aipaiai[id].apiKey);
  return reply({data:[{id}]});
 };
 const found=await listProviderModels(config,{transport});
 assert.deepEqual(found.models.map(x=>x.provider),['nas','aipaiai','toapis']);
 const explicit=await describeModel(config,{provider:'toapis',model:id,kind:'image',transport});
 assert.equal(explicit.channel.id,'toapis');
 assert.equal(explicit.model.capabilities.max_reference_images,10);
 const automatic=await describeModel(config,{model:id,kind:'image',transport});
 assert.equal(automatic.channel.id,'nas');
 assert.equal(automatic.model.request_schema.properties.reference_images.maxItems,16);
 const refs=Array.from({length:17},()=>'/example/reference.png');
 assert.throws(()=>validateModelInput({prompt:'Image',reference:refs},model,'image'),error=>error.details.max===16);
});

test('a lost NAS submission is recovered by business ID and never repeated',async t=>{
 const root=await workspace(t);
 const dir=path.join(root,'job');
 const file=path.join(root,'ref.png');
 await fs.writeFile(file,png,{flag:'wx'});
 const channel=getChannel(config,'nas');
 const providerId='8a6d720d-ebbc-4f11-96f0-fc1c8f019248';
 const taskPath='/omni/v1/images/generations';
 const mediaPath='/omni/v1/media/'+providerId+'/0';
 let posts=0,uploads=0,reads=0,businessId;
 const transport=async (target,init)=>{
  const url=new URL(target);
  if(url.pathname==='/omni/v1/uploads/images') {
   uploads++;
   assert.equal(init.body.get('file').type,'image/png');
   return reply({data:{url:nas.baseUrl+'/uploads/images/'+providerId}});
  }
  if(url.pathname===taskPath) {
   posts++;
   businessId=JSON.parse(init.body).client_business_id;
   assert.equal(init.headers['Idempotency-Key'],businessId);
   assert.equal(JSON.parse(await fs.readFile(path.join(dir,'request.json'),'utf8')).businessId,businessId);
   assert.deepEqual(JSON.parse(init.body).reference_images,[nas.baseUrl+'/uploads/images/'+providerId]);
   throw Error('Connection lost after actual submission');
  }
  if(url.pathname===taskPath+'/'+businessId) {reads++;return reply({id:providerId,status:'queued'});}
  if(url.pathname===taskPath+'/'+providerId) return reply({id:providerId,status:'completed',result:{data:[{url:url.origin+mediaPath}]}});
  assert.equal(url.pathname,mediaPath);
  assert.equal(init.headers,undefined);
  return new Response(png);
 };
 const input=validateModelInput({prompt:'Image',reference:[file]},model,'image');
 await assert.rejects(generateTask(channel,model,input,{kind:'image',directory:dir,submit:true,transport}),{code:'SUBMISSION_UNCERTAIN'});
 const found=await getTask(channel,dir,{transport});
 assert.equal(found.task_id,providerId);
 assert.equal(found.result.state,'running');
 const complete=await waitTask(channel,dir,{transport});
 assert.equal(complete.result.state,'succeeded');
 assert.deepEqual(await fs.readFile(complete.artifacts[0].path),png);
 assert.equal(posts,1);
 assert.equal(uploads,1);
 assert.equal(reads,1);
 assert.doesNotMatch(await fs.readFile(path.join(dir,'result.json'),'utf8'),/smg_|sig=/);
});

test('AI派 adapts its media request while sharing the task receipt',async t=>{
 const dir=path.join(await workspace(t),'job');
 const channel=getChannel(config,'aipaiai',id);
 const candidate={...model,provider:'aipaiai'};
 const input=validateModelInput({prompt:'Image',resolution:'2K'},candidate,'image');
 const result=await generateTask(channel,candidate,input,{
  kind:'image',directory:dir,submit:true,transport:async (target,init)=>{
   assert.equal(new URL(target).pathname,'/v1/images/generations/tasks');
   assert.equal(JSON.parse(init.body).size,'2048x2048');
   assert.ok(init.headers['Idempotency-Key']);
   return reply({task_id:'img_task_example',status:'queued'});
  },
 });
 assert.equal(result.provider,'aipaiai');
 assert.equal(result.task_id,'img_task_example');
 assert.equal(JSON.parse(await fs.readFile(path.join(dir,'request.json'),'utf8')).lookup,false);
});


test('missing output parents are created without reusing an existing task directory',async t=>{
 const dir=path.join(await workspace(t),'nested','outputs','job');
 const channel=getChannel(config,'nas');
 const input=validateModelInput({prompt:'Image'},model,'image');
 let posts=0;
 const options={kind:'image',directory:dir,submit:true,transport:async()=>{
  posts++;
  return reply({id:'accepted_job',status:'queued'});
 }};
 const [first,second]=await Promise.allSettled([
  generateTask(channel,model,input,options),
  generateTask(channel,model,input,options),
 ]);
 const success=[first,second].find(result=>result.status==='fulfilled');
 const conflict=[first,second].find(result=>result.status==='rejected');
 assert.equal(success?.value.task_id,'accepted_job');
 assert.equal(conflict?.reason.code,'PATH_EXISTS');
 assert.equal(posts,1);
 const taskFile=path.join(dir,'task.json');
 const original=await fs.readFile(taskFile,'utf8');
 await assert.rejects(generateTask(channel,model,input,options),{code:'PATH_EXISTS'});
 assert.equal(await fs.readFile(taskFile,'utf8'),original);
 assert.equal(posts,1);
});

test('failed polled task keeps safe provider text, support IDs and refund in its saved receipt',async t=>{
 const dir=path.join(await workspace(t),'job');
 const channel=getChannel(config,'toapis');
 const input=validateModelInput({prompt:'Image'},model,'image');
 const status={code:'generation_failed',request_id:'req_27',message:
  '输入参数无效，请检查请求参数后重试。 '+channel.apiKey+
  ' Bearer hidden-bearer https://media.example.test/image?signature=hidden-signature api_key="hidden-custom" '+
  'x'.repeat(600)};
 const transport=async (target,init)=>{
  if(init.method==='POST') return reply({id:'tsk_img_example',status:'pending'});
  assert.ok(target.endsWith('/tsk_img_example'));
  return reply({data:{id:'tsk_img_example',status:'failed',error:status,
   billing:{status:'refunded',credits:'0',cost_usd:'0'}}});
 };
 const receipt=await generateTask(channel,model,input,{kind:'image',directory:dir,submit:true,wait:true,transport});
 const {result}=receipt;
 assert.equal(result.state,'failed');
 assert.equal(result.task_id,'tsk_img_example');
 assert.equal(result.request_id,'req_27');
 assert.equal(result.billing.status,'refunded');
 assert.equal(result.cost,null);
 assert.equal(result.error.code,'generation_failed');
 assert.match(result.error.message,/^输入参数无效，请检查请求参数后重试。/);
 assert.equal(result.error.message.length,500);
 const raw=await fs.readFile(path.join(dir,'result.json'),'utf8');
 assert.doesNotMatch(raw,/sk-|hidden-|https:\/\//);
 assert.deepEqual(JSON.parse(raw),result);
 assert.deepEqual(await getTask(channel,dir,{transport:async()=>assert.fail('read saved result')}),receipt);
});

test('submission rejection preserves its safe message and request ID for diagnosis',async t=>{
 const dir=path.join(await workspace(t),'job');
 const channel=getChannel(config,'toapis');
 const input=validateModelInput({prompt:'Image'},model,'image');
 const transport=async()=>Response.json({error:{code:'INVALID_INPUT',message:'Check size. '+channel.apiKey}},
  {status:400,headers:{'x-request-id':'req_rejected'}});
 await assert.rejects(generateTask(channel,model,input,{kind:'image',directory:dir,submit:true,transport}),error=>{
  assert.equal(error.code,'PROVIDER_REQUEST_FAILED');
  assert.equal(error.details.gatewayMessage,'Check size. [REDACTED]');
  assert.equal(error.details.requestId,'req_rejected');
  assert.equal(error.details.outputDirectory,dir);
  return true;
 });
 const {result}=await getTask(channel,dir);
 assert.equal(result.request_id,'req_rejected');
 assert.equal(result.task_id,null);
 assert.deepEqual(result.error,{code:'INVALID_INPUT',message:'Check size. [REDACTED]'});
});
