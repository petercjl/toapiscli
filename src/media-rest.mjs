import fs from 'node:fs/promises';
import path from 'node:path';
import { CliError, redact } from './storage.mjs';

const mib = 1024 * 1024;
const formats = {
  image: { '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp', '.gif':'image/gif' },
  video: { '.mp4':'video/mp4', '.mov':'video/quicktime', '.webm':'video/webm' },
  audio: { '.mp3':'audio/mpeg', '.wav':'audio/wav', '.m4a':'audio/mp4' },
};
export const generationPath = kind => '/' + kind + 's/generations';
export const validId = id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id);
const safeCode = code => validId(code) ? code : undefined;

function safeGatewayMessage(value, apiKey) {
  if (typeof value !== 'string') return undefined;
  return redact(value, apiKey)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/(?:https?:\/\/|data:)[^\s"'<>]+/gi, '[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[^\s,;"'<>]+/gi, '$1 [REDACTED]')
    .replace(/(\b(?:api[-_ ]?key|access[-_ ]?token|token|secret|password|cookie|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]')
    .trim().slice(0, 500) || undefined;
}

export async function jsonRequest(channel, route, { body, token, timeout = 20000, transport = fetch } = {}) {
  const headers = { Authorization: 'Bearer ' + channel.apiKey };
  if (token) headers['Idempotency-Key'] = token;
  if (body !== undefined && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await transport(channel.baseUrl + route, {
      headers, redirect: 'error', signal: AbortSignal.timeout(timeout),
      ...(body !== undefined && { method:'POST', body:body instanceof FormData ? body : JSON.stringify(body) }),
    });
  } catch {
    throw new CliError('PROVIDER_CONNECTION_FAILED','无法连接所选渠道。',{provider:channel.id});
  }
  const data = await response.json().catch(() => null);
  const requestId = [
    response.headers.get('x-request-id'), response.headers.get('x-new-api-request-id'),
    data?.error?.request_id, data?.request_id, data?.data?.error?.request_id, data?.data?.request_id,
  ].find(validId);
  if (!response.ok || data?.success === false || data?.error && !data?.status && !data?.task_id && !data?.id) {
    const gatewayMessage = safeGatewayMessage(data?.error?.message ?? data?.message, channel.apiKey);
    throw new CliError('PROVIDER_REQUEST_FAILED','渠道请求未成功。',{
      provider:channel.id,status:response.status,gatewayCode:safeCode(data?.error?.code),requestId,
      ...(gatewayMessage && {gatewayMessage}),
    });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new CliError('INVALID_PROVIDER_RESPONSE','渠道返回了无效的响应。',{provider:channel.id,requestId});
  }
  return {data,requestId};
}

export function normalizeTask({ data, requestId }, apiKey) {
  const nested = data.data;
  const body = nested && !Array.isArray(nested) && (nested.id || nested.task_id) ? nested : data;
  const id = body.id || body.task_id;
  const status = safeCode(body.status || body.state);
  const raw = body.result?.data ?? body.response?.data ?? body.data;
  const items = Array.isArray(raw) ? raw : typeof body.url === 'string' ? [{url:body.url}] : [];
  let state = 'unknown';
  if (['queued','pending','processing','in_progress','running','submitted'].includes(status)) state = 'running';
  if (['failed','failure','cancelled','canceled','expired'].includes(status)) state = 'failed';
  if (['completed','succeeded','success'].includes(status) || !status && items.length) state = 'succeeded';
  const rawMessage = typeof body.error === 'string' ? body.error : body.error?.message ?? body.message;
  const message = state === 'failed' ? safeGatewayMessage(rawMessage, apiKey) : undefined;
  const error = body.error || message ? {error:{
    code:safeCode(body.error?.code) || 'PROVIDER_TASK_ERROR',
    ...(message && {message}),
  }} : undefined;
  return {
    state, providerStatus:status, id:validId(id)?id:undefined, requestId,
    phase:safeCode(body.phase), progress:Number.isFinite(body.progress)?body.progress:undefined,
    items, ...error,
    billing:body.billing ?? data.billing ?? null, ...(body.usage && {usage:body.usage}),
  };
}

export function validateModelInput(options, model, kind) {
  if (typeof options.prompt !== 'string' || !options.prompt.trim()) throw new CliError('INVALID_PROMPT','请输入生成提示词。');
  const caps = model.capabilities ?? {};
  const resolution = options.resolution ?? (kind === 'image' ? '2K' : '720p');
  const aspect = options.aspect ?? (kind === 'image' ? '1:1' : '16:9');
  const duration = kind === 'video' ? Number(options.duration ?? 4) : undefined;
  if (caps.resolutions && !caps.resolutions.some(x=>x.toLowerCase() === resolution.toLowerCase()))
    throw new CliError('INVALID_RESOLUTION','模型不支持指定的分辨率。',{allowed:caps.resolutions});
  if (caps.aspect_ratios && !caps.aspect_ratios.includes(aspect))
    throw new CliError('INVALID_ASPECT','模型不支持指定的宽高比。',{allowed:caps.aspect_ratios});
  if (kind === 'video' && (!Number.isInteger(duration) || caps.durations && !caps.durations.includes(duration)))
    throw new CliError('INVALID_DURATION','模型不支持指定的视频时长。',{allowed:caps.durations});
  if (options.audio !== undefined && (!['true','false'].includes(options.audio) || caps.generate_audio !== true))
    throw new CliError('INVALID_AUDIO','请使用模型支持的音频选项 true 或 false。');
  const count = Number(options.count ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > (caps.max_output_images ?? 1))
    throw new CliError('INVALID_COUNT','图片数量超过模型支持范围。',{max:caps.max_output_images ?? 1});
  const refs = [
    ...(options.reference || []).map(file=>({kind:'image',role:'reference_image',file})),
    ...(options.first ? [{kind:'image',role:'first_frame',file:options.first}] : []),
    ...(options.last ? [{kind:'image',role:'last_frame',file:options.last}] : []),
    ...(options['video-reference'] || []).map(file=>({kind:'video',role:'reference_video',file})),
    ...(options['audio-reference'] || []).map(file=>({kind:'audio',role:'reference_audio',file})),
  ];
  const limits = {image:caps.max_reference_images,video:caps.max_reference_videos,audio:caps.max_reference_audios};
  for (const media of ['image','video','audio']) {
    const total = refs.filter(ref=>ref.kind===media && !['first_frame','last_frame'].includes(ref.role)).length;
    // null means the provider documents reference input but does not publish a count here.
    if (limits[media] !== null && total > (limits[media] ?? 0))
      throw new CliError('TOO_MANY_REFERENCES','参考素材数量超过模型限制。',{provider:model.provider,model:model.id,kind:media,count:total,max:limits[media] ?? 0});
  }
  if (options.first && !caps.first_frame || options.last && (!caps.last_frame || !options.first) ||
      options.first && refs.some(ref=>!['first_frame','last_frame'].includes(ref.role)))
    throw new CliError('INVALID_FRAME_REFERENCES','请使用模型允许的首尾帧组合。');
  return { prompt:options.prompt, resolution, aspect, duration, count, audio:options.audio, refs };
}

export async function referenceFiles(refs, limits = {image:30*mib,video:200*mib,audio:200*mib}) {
  const checked = [];
  for (const ref of refs) {
    const file = path.resolve(ref.file);
    const type = formats[ref.kind][path.extname(file).toLowerCase()];
    const stat = await fs.stat(file).catch(()=>null);
    if (!type || !stat?.isFile() || !stat.size || stat.size>limits[ref.kind])
      throw new CliError('INVALID_REFERENCE','参考素材格式、大小或路径无效。',{kind:ref.kind,maxBytes:limits[ref.kind]});
    checked.push({...ref,file,type});
  }
  return checked;
}

export async function multipartReference(ref) {
  return new Blob([await fs.readFile(ref.file)],{type:ref.type});
}

async function upload(channel, ref, transport) {
  const form = new FormData();
  form.append('file',await multipartReference(ref),path.basename(ref.file));
  const { data } = await jsonRequest(channel,'/uploads/'+ref.kind+'s',{body:form,timeout:120000,transport});
  const url = data.data?.url || data.url;
  if (typeof url !== 'string' || !URL.canParse(url)) throw new CliError('INVALID_UPLOAD_RESPONSE','渠道未返回素材地址。');
  const parsed = new URL(url);
  if (parsed.username || parsed.password || parsed.protocol !== 'https:' && parsed.origin !== new URL(channel.baseUrl).origin ||
      channel.id === 'nas' && parsed.origin !== new URL(channel.baseUrl).origin)
    throw new CliError('INVALID_UPLOAD_RESPONSE','渠道返回的素材地址无效。');
  return {url,role:ref.role,kind:ref.kind};
}

export async function restPayload(channel, model, input, kind, businessId, transport) {
  const files = await referenceFiles(input.refs);
  const refs = [];
  for (const file of files) refs.push(await upload(channel,file,transport));
  const common = { model:model.id, prompt:input.prompt, client_business_id:businessId };
  if (kind === 'image') {
    let dimensions = {size:input.aspect,resolution:input.resolution.toLowerCase()};
    if (model.sizeProfile === 'metadata-resolution')
      dimensions = {size:input.aspect,metadata:{resolution:input.resolution.toUpperCase()}};
    if (model.sizeProfile === 'seedream-pixels') {
      const [width,height] = input.aspect.split(':').map(Number);
      const side = parseFloat(input.resolution) * 1024;
      const rounded = value => Math.round(value/8)*8;
      dimensions = {size:rounded(side*Math.sqrt(width/height))+'x'+rounded(side*Math.sqrt(height/width))};
    }
    return {...common,...dimensions,n:input.count,...(refs.length && {reference_images:refs.map(ref=>ref.url)})};
  }
  const body = {...common,aspect_ratio:input.aspect,resolution:input.resolution,duration:input.duration};
  if (input.audio !== undefined) body.generate_audio = input.audio === 'true';
  for (const media of ['image','video','audio']) {
    const items = refs.filter(ref=>ref.kind===media).map(({url,role})=>({url,role}));
    if (items.length) body[media+'_with_roles']=items;
  }
  return body;
}

export async function restSubmit(channel, {kind,model,input,businessId}, transport) {
  const body = await restPayload(channel,model,input,kind,businessId,transport);
  return {route:generationPath(kind),body,token:businessId,timeout:45000,canLookupBusinessId:true};
}
