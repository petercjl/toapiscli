import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {PACKAGE,VERSION,ENDPOINTS} from './constants.mjs';
import {CliError,redact} from './storage.mjs';
export function unpack(result){
 const data=result.structuredContent || JSON.parse(result.content?.find(c=>c.type==='text')?.text||'{}');
 if((result.isError||data.error)&&data.state!=='failed')throw new CliError(data.error?.code||'PROVIDER_ERROR',data.error?.message||'MCP operation failed.',{provider:data});
 return data;
}
export async function connect(credential){
 const endpoint=ENDPOINTS[credential.site];if(!endpoint)throw new CliError('INVALID_SITE','Site must be cn or com.');
 const client=new Client({name:PACKAGE,version:VERSION});
 const transport=new StreamableHTTPClientTransport(new URL(endpoint),{requestInit:{headers:{Authorization:'Bearer '+credential.apiKey}}});
 try{await client.connect(transport,{timeout:20000});}catch(e){await transport.close().catch(()=>{});throw new CliError('MCP_CONNECTION_FAILED',redact(e.message,credential.apiKey));}
 return {close:()=>client.close(),async call(name,args={}){try{return unpack(await client.callTool({name,arguments:args},undefined,{timeout:45000}));}catch(e){if(e instanceof CliError)throw e;throw new CliError('MCP_REQUEST_UNKNOWN',redact(e.message,credential.apiKey),{tool:name});}}};
}
