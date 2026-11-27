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
