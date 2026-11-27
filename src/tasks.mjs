import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import {createReadStream, createWriteStream} from 'node:fs';
import path from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {CliError, exists, newJson, readJson} from './storage.mjs';
import {jsonRequest, normalizeTask, validId} from './media-rest.mjs';

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const fingerprint = channel => digest(channel.baseUrl + '\u0000' + channel.apiKey);
const existing = error => ['EEXIST','PATH_EXISTS'].includes(error.code);
const requestPath = dir => path.join(dir,'request.json');
const idPath = dir => path.join(dir,'task.json');
const resultPath = dir => path.join(dir,'result.json');

async function writeOnce(file, payload) {
  const temp = file + '.' + crypto.randomUUID();
  try {
    await newJson(temp,payload,{privateFile:true});
    try { await fs.link(temp,file); }
    catch (error) { if (!existing(error)) throw error; }
    return readJson(file);
  } finally { await fs.unlink(temp).catch(()=>{}); }
}

async function saveId(dir,id) {
  if (!validId(id)) throw new CliError('INVALID_TASK_ID','渠道任务编号无效。');
  const saved = await writeOnce(idPath(dir),{id});
  if (saved.id !== id) throw new CliError('TASK_ID_CONFLICT','原请求返回的任务 ID 不一致。');
}

function outcome(saved, task, artifacts = []) {
  const cost = task.billing?.status === 'settled' ? task.billing : null;
  return {
    provider:saved.provider, kind:saved.kind, model:saved.model,
    state:task.state, providerStatus:task.providerStatus, phase:task.phase, progress:task.progress,
    task_id:task.id || null, request_id:task.requestId || null, client_business_id:saved.businessId,
    artifacts, cost, billing: task.billing ?? null,
    ...(task.error && {error:task.error}), ...(task.usage && {usage:task.usage}),
  };
}

const savedResult = (dir,result) => writeOnce(resultPath(dir),result);

function mediaSuffix(buffer,kind) {
  if (kind === 'video') {
    if (buffer.toString('ascii',4,8)==='ftyp') return '.mp4';
    throw new CliError('INVALID_VIDEO_DATA','渠道下载内容不是 MP4 文件。');
  }
  if (buffer.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return '.png';
  if (buffer[0] === 255 && buffer[1] === 216) return '.jpg';
  if (buffer.toString('ascii',8,12)==='WEBP') return '.webp';
  if (/^GIF8[79]a$/.test(buffer.toString('ascii',0,6))) return '.gif';
  throw new CliError('INVALID_IMAGE_DATA','渠道下载内容不是受支持的图片。');
}

function safeDownloadUrl(channel,raw) {
  if (!URL.canParse(raw)) throw new CliError('INVALID_DOWNLOAD_URL','渠道下载链接无效。');
  const url = new URL(raw);
  const gateway = new URL(channel.baseUrl);
  const valid = channel.id === 'nas'
    ? url.origin === gateway.origin && url.pathname.startsWith(gateway.pathname + '/media/')
    : url.protocol === 'https:';
  if (!valid || url.username || url.password) throw new CliError('INVALID_DOWNLOAD_URL','渠道下载链接不在允许的范围内。');
  return url;
}

async function downloadBody(channel,raw,transport) {
  let url = safeDownloadUrl(channel,raw);
  const signal = AbortSignal.timeout(180000);
  for (let attempt=0;attempt<4;attempt++) {
    const response = await transport(url.href,{redirect:'manual',signal});
    if ([301,302,303,307,308].includes(response.status)) {
      const target = response.headers.get('location');
      await response.body?.cancel();
      if (!target || !URL.canParse(target,url)) break;
      url = safeDownloadUrl(channel,new URL(target,url).href);
      continue;
    }
    if (!response.ok || !response.body)
      throw new CliError('DOWNLOAD_FAILED','下载失败，请从原任务目录恢复。',{status:response.status});
    return Readable.fromWeb(response.body);
  }
  throw new CliError('DOWNLOAD_FAILED','下载跳转无效，请从原任务目录恢复。');
}

async function fileHash(file) {
  const hash = crypto.createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function downloadOne(channel,dir,kind,item,index,transport) {
  const temp = path.join(dir,'.download-'+crypto.randomUUID());
  try {
    if (typeof item?.b64_json === 'string' && item.b64_json) {
      await fs.writeFile(temp,Buffer.from(item.b64_json,'base64'),{flag:'wx',mode:0o600});
    } else if (typeof item?.url === 'string') {
      const body = await downloadBody(channel,item.url,transport);
      await pipeline(body,createWriteStream(temp,{flags:'wx',mode:0o600}));
    } else throw new CliError('INVALID_MEDIA_RESULT','渠道结果缺少可下载的媒体。');

    const handle = await fs.open(temp,'r');
    let suffix;
    try {
      const {buffer,bytesRead} = await handle.read(Buffer.alloc(12));
      suffix = mediaSuffix(buffer.subarray(0,bytesRead),kind);
    } finally { await handle.close(); }
    const file = path.join(dir,kind+'-'+(index+1)+suffix);
    const bytes = (await fs.stat(temp)).size;
    const sha256 = await fileHash(temp);
    try { await fs.link(temp,file); }
    catch (error) {
      if (!existing(error)) throw error;
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size !== bytes || await fileHash(file) !== sha256)
        throw new CliError('PATH_EXISTS','产物路径已被不同内容占用。',{path:file});
    }
    return {path:file,bytes,sha256};
  } finally { await fs.unlink(temp).catch(()=>{}); }
}

async function finish(channel,dir,saved,task,transport) {
  if (task.state === 'failed') return savedResult(dir,outcome(saved,task));
  if (task.state !== 'succeeded') return outcome(saved,task);
  if (!task.items.length) throw new CliError('TASK_RESULT_UNAVAILABLE','任务已完成，渠道暂未返回媒体。',{outputDirectory:dir,task_id:task.id});
  const artifacts = [];
  for (const [index,item] of task.items.entries()) artifacts.push(await downloadOne(channel,dir,saved.kind,item,index,transport));
  return savedResult(dir,outcome(saved,task,artifacts));
}

function receipt(dir,result) {
  return {outputDirectory:dir,provider:result.provider,result,task_id:result.task_id,
    artifacts:result.artifacts,cost:result.cost,
    warnings:result.state === 'running' ? ['原任务仍在运行，可继续查询。'] :
      result.state === 'unknown' ? ['原任务状态待核对，请保留任务目录和业务 ID。'] : []};
}

export async function readTask(dir) {
  const saved = await readJson(requestPath(dir));
  if (saved.schemaVersion !== 1 || !['image','video'].includes(saved.kind) ||
      !['nas','toapis','aipaiai'].includes(saved.provider) || !validId(saved.businessId))
    throw new CliError('INVALID_TASK_RECORD','请指定由当前 CLI 创建的任务目录。');
  return saved;
}

const explicitlyRejected = (channel,error) => {
  const {status,gatewayCode} = error.details ?? {};
  return (status >= 400 && status < 500 && ![408,409,425].includes(status)) ||
    (channel.id === 'nas' && status === 503 && ['AUTH_EXPIRED','AUTH_REQUIRED'].includes(gatewayCode));
};

export async function generateTask(channel,model,input,{kind,directory,submit,wait,timeout,transport=fetch}) {
  if (!submit) throw new CliError('SUBMIT_REQUIRED','仅在用户授权后使用 --submit 执行生成。');
  const dir = path.resolve(directory || 'toapiscli-' + crypto.randomUUID());
  const parent = path.dirname(dir);
  if (parent !== path.parse(dir).root) await fs.mkdir(parent,{recursive:true,mode:0o700});
  try { await fs.mkdir(dir,{mode:0o700}); }
  catch (error) { if (existing(error)) throw new CliError('PATH_EXISTS','请选择新的任务目录。',{path:dir}); throw error; }
  const businessId = crypto.randomUUID();
  const plan = await channel.prepare({kind,model,input,businessId},transport);
  const saved = {
    schemaVersion:1,provider:channel.id,kind,model:model.id,businessId,route:plan.route,
    protocol:channel.protocol,lookup:plan.canLookupBusinessId,
    input:{aspect:input.aspect,resolution:input.resolution,duration:input.duration,count:input.count,
      referenceRoles:input.refs.map(ref=>ref.role)},
    credentialFingerprint:fingerprint(channel),createdAt:new Date().toISOString(),
  };
  await newJson(requestPath(dir),saved,{privateFile:true});
  let task;
  try {
    task = normalizeTask(await jsonRequest(channel,plan.route,{body:plan.body,token:plan.token,timeout:plan.timeout,transport}),channel.apiKey);
  } catch (error) {
    if (explicitlyRejected(channel,error)) {
      const {gatewayCode,gatewayMessage,requestId} = error.details;
      const failed = outcome(saved,{state:'failed',requestId,error:{
        code:gatewayCode || error.code,
        ...(gatewayMessage && {message:gatewayMessage}),
      }});
      await savedResult(dir,failed);
      throw new CliError(error.code,error.message,{...error.details,outputDirectory:dir,businessId});
    }
    if (wait && saved.lookup) return waitTask(channel,dir,{timeout,transport});
    throw new CliError('SUBMISSION_UNCERTAIN','提交状态待核对，请查询原任务目录。',{...error.details,outputDirectory:dir,businessId});
  }
  if (task.id) await saveId(dir,task.id);
  if (task.state === 'succeeded' || task.state === 'failed') return receipt(dir,await finish(channel,dir,saved,task,transport));
  if (wait) return waitTask(channel,dir,{timeout,transport});
  if (!task.id || task.state === 'unknown')
    throw new CliError('SUBMISSION_UNCERTAIN','提交状态待核对，请查询原任务目录。',{outputDirectory:dir,businessId,requestId:task.requestId});
  return receipt(dir,outcome(saved,task));
}

export async function getTask(channel,dir,{download=false,transport=fetch}={}) {
  const saved = await readTask(dir);
  if (await exists(resultPath(dir))) return receipt(dir,await readJson(resultPath(dir)));
  if (!channel || saved.protocol!==channel.protocol || saved.credentialFingerprint !== fingerprint(channel))
    throw new CliError('ORIGINAL_KEY_REQUIRED','请恢复提交任务时使用的渠道和 Key。');
  const id = await exists(idPath(dir)) ? (await readJson(idPath(dir))).id : undefined;
  if (id && !validId(id)) throw new CliError('INVALID_TASK_ID','原任务编号无效。');
  const queryId = id || (saved.lookup ? saved.businessId : undefined);
  if (!queryId) return receipt(dir,outcome(saved,{state:'unknown'}));
  const route = channel.taskPath(saved.kind);
  let task;
  try {
    task = normalizeTask(await jsonRequest(channel,route+'/'+encodeURIComponent(queryId),{transport}),channel.apiKey);
  } catch (error) {
    if (!id && error.details?.status === 404) return receipt(dir,outcome(saved,{state:'unknown'}));
    throw error;
  }
  if (task.id && task.id !== saved.businessId) await saveId(dir,task.id);
  task.id = id || (task.id === saved.businessId ? undefined : task.id);
  const result = download || task.state === 'failed'
    ? await finish(channel,dir,saved,task,transport) : outcome(saved,task);
  return receipt(dir,result);
}

export async function waitTask(channel,dir,{timeout=900,transport=fetch}={}) {
  const deadline = Date.now()+1000*timeout;
  const saved = await readTask(dir);
  let result;
  do {
    try { result = await getTask(channel,dir,{download:true,transport}); }
    catch (error) {
      const status = error.details?.status;
      if (!((status >= 500 || status === 429) || error.code === 'PROVIDER_CONNECTION_FAILED')) throw error;
    }
    const state = result?.result.state;
    if (['succeeded','failed'].includes(state) || state === 'unknown' &&
        (!saved.lookup || result.result.providerStatus === 'submission_unknown')) return result;
    await delay(Math.min(5000,Math.max(0,deadline-Date.now())));
  } while (Date.now() < deadline);
  return result ?? receipt(dir,outcome(saved,{state:'unknown'}));
}
