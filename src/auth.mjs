import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {MODELS} from './constants.mjs';
import {listProviderModels,providerOrder} from './providers.mjs';
import {CliError,configDir,exists,newJson,readJson,replaceBackedUp} from './storage.mjs';

export const credentialVersion = 4;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const fields = (value,names) => object(value) && Object.keys(value).every(key=>names.includes(key));
const modelKey = value => typeof value==='string' && /^sk-[A-Za-z0-9_-]{12,}$/.test(value);
const invalid = () => new CliError('INVALID_CREDENTIAL_FILE','请使用 schemaVersion 4 的渠道配置文件。');

function validNas(value) {
  if (!fields(value,['baseUrl','apiKey']) || typeof value.baseUrl !== 'string' || !/^smg_[A-Za-z0-9_-]{43}$/.test(value.apiKey)) return false;
  const text = value.baseUrl;
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  const [a,b] = url.hostname.split('.').map(Number);
  const privateIp = net.isIP(url.hostname)===4 && (a===10 || a===172 && b>=16 && b<=31 || a===192 && b===168);
  return (url.protocol === 'https:' || url.protocol === 'http:' && privateIp) &&
    url.pathname==='/omni/v1' && !url.username && !url.password && !url.search && !url.hash && url.href===text;
}

export function parseCredentialFile(data) {
  if (!fields(data,['schemaVersion','label','providers']) || data.schemaVersion!==credentialVersion ||
      data.label!==undefined && (typeof data.label!=='string' || data.label.length>100) ||
      !fields(data.providers,providerOrder) || !Object.keys(data.providers).length) throw invalid();
  const {nas,toapis,aipaiai} = data.providers;
  if (nas!==undefined && !validNas(nas)) throw invalid();
  if (toapis!==undefined && (!fields(toapis,['site','apiKey']) || !['cn','com'].includes(toapis.site) || !modelKey(toapis.apiKey))) throw invalid();
  if (aipaiai!==undefined && (!fields(aipaiai,MODELS) || !Object.keys(aipaiai).length ||
      Object.values(aipaiai).some(entry=>!fields(entry,['apiKey']) || !modelKey(entry.apiKey)))) throw invalid();
  const keys = [toapis?.apiKey,...Object.values(aipaiai || {}).map(value=>value.apiKey)].filter(Boolean);
  if (new Set(keys).size!==keys.length) throw invalid();
  return data;
}

export async function credential() {
  const file = path.join(configDir(),'credentials.json');
  if (!await exists(file)) throw new CliError('AUTH_REQUIRED','请先导入渠道配置文件。');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new CliError('UNSAFE_CREDENTIAL_PATH','凭证路径必须是普通文件。');
  if (process.platform!=='win32' && stat.mode&0o077) throw new CliError('CREDENTIAL_PERMISSIONS','凭证文件仅限当前用户读取。');
  try { return parseCredentialFile(await readJson(file)); }
  catch { throw invalid(); }
}

function safeStatus(config) {
  const {nas,toapis,aipaiai} = config.providers;
  return {configured:true,schemaVersion:credentialVersion,source:'local-protected-file',
    providers:{...(nas&&{nas:true}),...(toapis&&{toapis:{site:toapis.site}}),...(aipaiai&&{aipaiai:Object.keys(aipaiai)})}};
}

export async function authStatus() {
  try { return safeStatus(await credential()); }
  catch (error) {
    if (['AUTH_REQUIRED','INVALID_CREDENTIAL_FILE'].includes(error.code)) return {configured:false,reason:error.code};
    throw error;
  }
}

export async function importCredentials(file,{replace=false,verify=true}={}) {
  if (!file) throw new CliError('CREDENTIAL_FILE_REQUIRED','请指定管理员提供的渠道配置文件。');
  const source = path.resolve(file);
  const stat = await fs.lstat(source);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size>16384) throw invalid();
  let config;
  try {config=parseCredentialFile(await readJson(source));} catch {throw invalid();}
  const target = path.join(configDir(),'credentials.json');
  const installed = await exists(target);
  if (installed && !replace) throw new CliError('CREDENTIALS_EXIST','本机已有配置。授权替换时使用 --replace。');
  const checked = verify ? await listProviderModels(config,{strict:true}) : undefined;
  await fs.mkdir(configDir(),{recursive:true,mode:0o700});
  const result = installed
    ? await replaceBackedUp(target,JSON.stringify(config,null,2)+'\n',{privateFile:true})
    : {path:await newJson(target,config,{privateFile:true}),backup:null};
  const permissions = (await fs.stat(result.path)).mode&0o777;
  return {...safeStatus(config),...result,sourceFilePreserved:true,
    permissions:process.platform==='win32'?'user-profile ACL':permissions.toString(8),
    ...(checked && {models:checked.models.map(({provider,id,kind,implemented})=>({provider,id,kind,implemented}))})};
}
