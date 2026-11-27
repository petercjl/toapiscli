import path from 'node:path';
import {AIPAI_BASE, NANO, SUNBURST, TOAPIS_REST} from './constants.mjs';
import {CliError} from './storage.mjs';
import {jsonRequest, multipartReference, referenceFiles, restSubmit} from './media-rest.mjs';

export const providerOrder = ['nas','aipaiai','toapis'];
const imageRatios = ['1:1','16:9','9:16','4:3','3:4','3:2','2:3','5:4','4:5','21:9'];
const sizes = {
  '1:1':'1024x1024','16:9':'1536x864','9:16':'864x1536','4:3':'1536x1152','3:4':'1152x1536',
  '3:2':'1536x1024','2:3':'1024x1536','5:4':'1536x1232','4:5':'1232x1536','21:9':'1536x656',
};
const resolution = ['1K','2K','4K'];
const unitRange = (first,last) => Array.from({length:last-first+1},(_,i)=>first+i);
const nasDefaults = {image:['gpt-image-2.5-sunburst','nano-banana2.1'],video:['seedance-2-5','doubao-seedance-2-5','doubao-seedance-2-0']};
const defaults = {
  nas:nasDefaults, aipaiai:{image:[SUNBURST,NANO]},
  toapis:{image:[SUNBURST,'gpt-image-2',NANO],video:['seedance-2-5','seedance-2']},
};

function dataModels(packet,provider) {
  if (!Array.isArray(packet.data)) throw new CliError('INVALID_MODEL_LIST','渠道模型列表格式异常。',{provider});
  return packet.data.filter(item=>typeof item?.id==='string');
}

function toapisProfile(model,kind) {
  const {id} = model;
  const docsBase = 'https://docs.toapis.cn/docs/en';
  const gpt = /^gpt-image-(2\.[56])-(?:sunburst|flare)$/.exec(id);
  if (kind === 'image' && gpt) {
    return {source:docsBase+'/api-reference/images/gpt-image-'+gpt[1]+'/generation',
      capabilities:{resolutions:resolution,max_reference_images:gpt[1]==='2.6'?10:null,max_output_images:1}};
  }
  if (kind === 'image' && id==='gpt-image-2') {
    return {source:docsBase+'/quickstart',capabilities:{resolutions:resolution,max_reference_images:null,max_output_images:1}};
  }
  if (kind === 'image' && id==='doubao-seedream-5-5') {
    return {source:docsBase+'/api-reference/images/seedream-5.5/generation',sizeProfile:'seedream-pixels',
      capabilities:{resolutions:['1K','1.5K','2K'],aspect_ratios:imageRatios,max_reference_images:10,max_output_images:1}};
  }
  if (kind === 'image' && /^gemini-nano-banana-2\.1(?:-official)?$/.test(id)) {
    return {source:'https://toapis.com/model-guide/'+id.replaceAll('.','-'),sizeProfile:'metadata-resolution',
      capabilities:{resolutions:resolution,max_reference_images:null,max_output_images:1}};
  }
  if (kind !== 'video' || !['seedance-2-5','seedance-2'].includes(id)) return null;
  const long = id === 'seedance-2-5';
  return {
    source:docsBase+'/api-reference/videos/'+(long?'seedance-2-5':'seedance-2')+'/generation',
    capabilities:{
      resolutions:['480p','720p','1080p'],aspect_ratios:['21:9','16:9','4:3','1:1','3:4','9:16','adaptive'],
      durations:[-1,...unitRange(4,long?30:15)],max_reference_images:long?30:9,max_reference_videos:long?10:3,
      max_reference_audios:long?10:3,first_frame:true,last_frame:true,generate_audio:long,
    },
  };
}

async function listRest(channel,kind,transport) {
  if (channel.id === 'nas') {
    const {data} = await jsonRequest(channel,'/models',{transport});
    return dataModels(data,channel.id).filter(item=>['image','video'].includes(item.type) && (!kind || item.type===kind))
      .map(item=>({...item,kind:item.type,provider:channel.id,implemented:true}));
  }
  const kinds = kind ? [kind] : ['image','video'];
  const lists = await Promise.all(kinds.map(async media=>{
    const {data} = await jsonRequest(channel,'/models?type='+media,{transport});
    return dataModels(data,channel.id).map(item=>{
      const profile=toapisProfile(item,media);
      return {...item,kind:media,provider:channel.id,implemented:!!profile,...profile};
    });
  }));
  return lists.flat();
}

function aipaiProfile(id) {
  const supported = [NANO,SUNBURST].includes(id);
  return {
    id,kind:'image',provider:'aipaiai',implemented:supported,source:'https://aipaiai.cn/docs/#image-api',
    ...(supported && {capabilities:{resolutions:resolution,aspect_ratios:imageRatios,max_reference_images:10,max_output_images:1}}),
  };
}

async function listAipai(channel,kind,transport) {
  if (kind === 'video') return [];
  return Promise.all(Object.entries(channel.keys).map(async ([id,key])=>{
    const {data} = await jsonRequest({...channel,apiKey:key.apiKey},'/models',{transport});
    if (!dataModels(data,channel.id).some(item=>item.id===id))
      throw new CliError('KEY_MODEL_DENIED','AI派模型在所配 Key 下不可用。',{provider:channel.id,model:id});
    return aipaiProfile(id);
  }));
}

async function prepareAipai({model,input,businessId}) {
  const common = {model:model.id,prompt:input.prompt,n:1,response_format:'url'};
  const res = input.resolution.toUpperCase();
  const body = model.id === NANO
    ? {...common,aspect_ratio:input.aspect,output_resolution:res}
    : {...common,size:input.aspect === '1:1' && res === '2K'?'2048x2048':sizes[input.aspect],quality:res,output_format:'png'};
  const refs = await referenceFiles(input.refs,{image:10*1024*1024});
  if (refs.length) {
    const form = new FormData();
    for (const [key,value] of Object.entries(body)) form.append(key,String(value));
    for (const ref of refs) form.append('image',await multipartReference(ref),path.basename(ref.file));
    return {route:'/images/edits',body:form,timeout:240000,canLookupBusinessId:false};
  }
  const async = model.id === SUNBURST;
  return {route:async?'/images/generations/tasks':'/images/generations',body,
    token:async?businessId:undefined,timeout:async?45000:240000,canLookupBusinessId:false};
}

export function getChannel(config,provider,model) {
  const entry = config.providers[provider];
  if (!entry) throw new CliError('PROVIDER_NOT_CONFIGURED','所选渠道尚未配置。',{provider});
  if (provider === 'aipaiai') return {
    id:provider,baseUrl:AIPAI_BASE,apiKey:entry[model]?.apiKey,keys:entry,protocol:'aipaiai-rest',prepare:prepareAipai,
    taskPath:()=>'/images/generations/tasks',
  };
  const channel = {
    id:provider,baseUrl:provider==='nas'?entry.baseUrl:TOAPIS_REST[entry.site],
    apiKey:entry.apiKey,protocol:'toapis-media-rest',
  };
  return {...channel,prepare:(options,transport)=>restSubmit(channel,options,transport),taskPath:kind=>'/'+kind+'s/generations'};
}

function channels(config,provider) {
  if (provider !== undefined) {
    if (!providerOrder.includes(provider)) throw new CliError('INVALID_PROVIDER','渠道须为 nas、toapis 或 aipaiai。');
    return [getChannel(config,provider)];
  }
  return providerOrder.filter(id=>config.providers[id]).map(id=>getChannel(config,id));
}

export async function listProviderModels(config,{provider,kind,transport,strict=false}={}) {
  const selected = channels(config,provider);
  const results = await Promise.allSettled(selected.map(channel=>channel.id==='aipaiai'
    ? listAipai(channel,kind,transport):listRest(channel,kind,transport)));
  const models = [];
  const warnings = [];
  for (const [index,result] of results.entries()) {
    if (result.status==='fulfilled') models.push(...result.value);
    else {
      if (provider || strict) throw result.reason;
      warnings.push({provider:selected[index].id,code:result.reason.code||'MODEL_DISCOVERY_FAILED'});
    }
  }
  if (warnings.length===selected.length && selected.length)
    throw new CliError('MODEL_DISCOVERY_FAILED','无法查询已配置渠道的模型。',{warnings});
  return {models,warnings};
}

export async function describeModel(config,{provider,model,kind,transport}={}) {
  const available = await listProviderModels(config,{provider,kind,transport});
  let candidate;
  if (model) candidate=available.models.find(item=>item.id===model && (item.implemented || provider));
  else {
    for (const id of providerOrder) {
      const items = available.models.filter(item=>item.provider===id && item.implemented);
      const preferred = (defaults[id][kind || 'image'] || []).find(name=>items.some(item=>item.id===name));
      candidate=preferred?items.find(item=>item.id===preferred):items[0];
      if (candidate) break;
    }
  }
  if (!candidate) {
    const code = model?'MODEL_NOT_ALLOWED':'NO_AVAILABLE_MODEL';
    throw new CliError(code,'当前渠道在所选媒体类型下未提供该模型。',{provider,model,kind,warnings:available.warnings});
  }
  const channel = getChannel(config,candidate.provider,candidate.id);
  if (channel.id==='nas') {
    const {data} = await jsonRequest(channel,'/models/'+encodeURIComponent(candidate.id),{transport});
    return {channel,model:{...candidate,...data,provider:channel.id,kind:candidate.kind}};
  }
  return {channel,model:candidate};
}
