import fs from 'node:fs/promises';
import path from 'node:path';
import {PACKAGE,VERSION} from './constants.mjs';
import {CliError,exists,redact} from './storage.mjs';
import {credential,authStatus,importCredentials} from './auth.mjs';
import {connect} from './mcp.mjs';
import {jsonRequest,validateModelInput} from './media-rest.mjs';
import {describeModel,getChannel,listProviderModels} from './providers.mjs';
import {generateTask,getTask,readTask,waitTask} from './tasks.mjs';
import {capabilities,skillSource,skillStatus,installSkill,checkUpdate,updateInstall,ROOT,
  targetOptions,prepareUpdate,updatePolicy,runProcess} from './maintenance.mjs';

function parse(argv) {
  const words = [];
  const parsed = [];
  for (let index=0;index<argv.length;index++) {
    const item = argv[index];
    if (!item.startsWith('--')) { words.push(item); continue; }
    if (!/^--[a-z][a-z-]*$/.test(item)) throw new CliError('INVALID_OPTION','请使用 --option value。');
    parsed.push([item,argv[index+1] && !argv[index+1].startsWith('--') ? argv[++index] : undefined]);
  }
  // Commands come first. Flag parsing is driven by the same declaration discovery exposes.
  const key = words.join(' ') || 'help';
  const contract = capabilities().commandContracts[key];
  if (!contract) throw new CliError('UNKNOWN_COMMAND','未知命令。',{command:key});
  const options = {};
  for (const [flag,value] of parsed) {
    const type = contract.options[flag];
    if (!type) throw new CliError('UNKNOWN_OPTION','不支持 '+flag+'。',{command:key});
    const name = flag.slice(2);
    if (type.type === 'boolean' && value !== undefined || type.type !== 'boolean' && value === undefined)
      throw new CliError('INVALID_OPTION_VALUE','无效的选项值。',{option:flag});
    if (type.repeatable) (options[name] ??= []).push(value);
    else {
      if (Object.hasOwn(options,name)) throw new CliError('DUPLICATE_OPTION','重复指定 '+flag+'。');
      options[name] = value ?? true;
    }
  }
  return {key,options};
}

function humanHelp() {
  return {ok:true,package:PACKAGE,version:VERSION,commandNames:Object.keys(capabilities().commandContracts),
    configuration:'请当前 Agent 使用管理员提供的渠道配置安装 @petercjl/toapiscli。'};
}

function timeout(value, fallback=900) {
  const seconds = Number(value ?? fallback);
  if (!Number.isInteger(seconds) || seconds<1 || seconds>3600)
    throw new CliError('INVALID_TIMEOUT','等待时间须为 1 到 3600 秒。');
  return seconds;
}

async function handleSkill(key,o) {
  targetOptions(o);
  const status = await skillStatus(o);
  if (status.installed && (!status.managed || status.edited))
    throw new CliError('TARGET_CONFLICT','请先处理现有的 Skill 安装目录。');
  const installed = await installSkill(o);
  if (!o['credentials-file']) return installed;
  try {
    return {...installed,auth:await importCredentials(o['credentials-file'],{replace:key==='skill update'||o.replace})};
  } catch (error) {
    throw new CliError(error.code||'AUTH_IMPORT_FAILED',error.message,
      {...error.details,skillInstalled:true,target:installed.target,version:installed.version});
  }
}

async function accounting(config,key,o) {
  const channel = getChannel(config,'toapis');
  if (key === 'balance') {
    const {data} = await jsonRequest(channel,'/balance');
    return {ok:true,provider:'toapis',balance:data};
  }
  if (!o.start || !o.end) throw new CliError('TIME_RANGE_REQUIRED','请提供带时区的 --start 和 --end。');
  const mcp = await connect(config.providers.toapis);
  try { return {ok:true,provider:'toapis',...await mcp.call('get_usage',{start:o.start,end:o.end})}; }
  finally { await mcp.close(); }
}

async function main() {
  const args=process.argv.slice(2);
  if (args.length===1 && ['--version','-v','-V'].includes(args[0])) return {ok:true,package:PACKAGE,version:VERSION};
  if (args.length===1 && args[0]==='-h') return humanHelp();
  const {key,options:o}=parse(args);
  const manifest=capabilities();
  if (o.help || key==='help') return {...manifest,...humanHelp(),options:manifest.commandContracts[key].options};
  if (key==='version') return {ok:true,package:PACKAGE,version:VERSION};
  if (key==='capabilities') return manifest;
  if (key==='installation-notice') {
    process.stderr.write('toapiscli: CLI installed. See INSTALL.md to synchronize the current Agent Skill and import credentials.\n');
    return {ok:true,phase:'cli-installed',skillRequired:true};
  }
  if (key==='doctor') return {ok:true,package:PACKAGE,version:VERSION,node:process.version,runtimeEntry:process.argv[1],
    runtimePresent:await exists(path.join(ROOT,'dist','cli.mjs')),auth:await authStatus(),
    hostDiscovery:{authority:'host',status:'pending'},windowsPermissions:'Restrict the credential file to the current user.'};
  if (key==='auth status') return {ok:true,...await authStatus()};
  if (key==='auth import') return {ok:true,...await importCredentials(o.file,{replace:o.replace})};
  if (key==='skill source' || key==='skill list') {
    if (o.name && o.name!=='toapiscli') throw new CliError('UNKNOWN_SKILL','未知 Skill。');
    return skillSource();
  }
  if (key==='skill status') return skillStatus(o);
  if (['skill install','skill update'].includes(key)) return handleSkill(key,o);
  if (key==='prepare') return prepareUpdate();
  if (key==='update policy') return updatePolicy(o);
  if (key==='update check') return {ok:true,...await checkUpdate({force:true})};
  if (key==='update install') return updateInstall(o);

  let update;
  if (['models list','image generate','video generate'].includes(key)) {
    update=await prepareUpdate();
    if (update.status==='updated') {
      const child=await runProcess(process.execPath,[update.updatedEntry,...args],{timeoutMs:4200000,acceptFailure:true});
      process.exitCode=child.code||0;
      return {...JSON.parse(child.stdout),update};
    }
  }
  const config=await credential();
  if (o.kind!==undefined && !['image','video'].includes(o.kind)) throw new CliError('INVALID_MEDIA_KIND','请选择 image 或 video。');
  if (key==='models list') return {ok:true,...await listProviderModels(config,{provider:o.provider,kind:o.kind}),update};
  if (key==='models docs') {
    const {model}=await describeModel(config,{provider:o.provider,model:o.model,kind:o.kind});
    return {ok:true,...model};
  }
  if (key==='balance'||key==='usage') return accounting(config,key,o);
  if (key.startsWith('task ')) {
    if (!o.directory) throw new CliError('DIRECTORY_REQUIRED','请提供原任务目录。');
    const dir=path.resolve(o.directory);
    const saved=await readTask(dir);
    const channel=getChannel(config,saved.provider,saved.model);
    const result=key==='task wait' ? await waitTask(channel,dir,{timeout:timeout(o.timeout)}) : await getTask(channel,dir);
    return {ok:true,...result};
  }

  if (!o.submit) throw new CliError('SUBMIT_REQUIRED','仅在用户授权后使用 --submit 执行生成。');
  if (o.prompt!==undefined && o['prompt-file']!==undefined)
    throw new CliError('CONFLICTING_INPUT','请在 --prompt 和 --prompt-file 中选择一项。');
  const prompt=o['prompt-file']?await fs.readFile(o['prompt-file'],'utf8'):o.prompt;
  const kind=key.split(' ')[0];
  const waitTimeout=timeout(o.timeout,kind==='image'?300:900);
  const {channel,model}=await describeModel(config,{provider:o.provider,model:o.model,kind});
  if (!model.implemented) throw new CliError('MODEL_CONTRACT_UNSUPPORTED','当前 CLI 尚未实现该模型的生成合同。',{model:model.id,provider:channel.id});
  const input=validateModelInput({...o,prompt},model,kind);
  const result=await generateTask(channel,model,input,{
    kind,directory:o['out-directory'],submit:o.submit,wait:o.wait,timeout:waitTimeout,
  });
  return {ok:true,...result,update};
}

try {
  const result=await main();
  process.stdout.write(redact(JSON.stringify(result,null,2))+'\n');
  if (['failed','unknown'].includes(result?.result?.state)) process.exitCode=1;
} catch (error) {
  process.stdout.write(redact(JSON.stringify({ok:false,error:{
    code:error.code||'INTERNAL_ERROR',message:error.message,details:error.details||{},
  }},null,2))+'\n');
  process.exitCode=1;
}
