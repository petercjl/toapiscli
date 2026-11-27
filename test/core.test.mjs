import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {credentialVersion,parseCredentialFile,importCredentials} from '../src/auth.mjs';
import {NANO,SUNBURST} from '../src/constants.mjs';

const sk = s=>'sk-'+s.repeat(24);
const nas = {baseUrl:'http://10.255.255.254:18743/omni/v1',apiKey:'smg_'+'k'.repeat(43)};
const config = providers=>({schemaVersion:credentialVersion,providers});

test('version 4 config accepts each channel independently and validates its credentials',()=>{
 assert.deepEqual(parseCredentialFile(config({nas})).providers.nas,nas);
 assert.ok(parseCredentialFile(config({toapis:{site:'cn',apiKey:sk('t')}})));
 assert.ok(parseCredentialFile(config({aipaiai:{[SUNBURST]:{apiKey:sk('s')}}})));
 for(const value of [
  {schemaVersion:3,nas},config({}),config({nas:{...nas,baseUrl:'http://public.example/omni/v1'}}),
  config({nas:{...nas,baseUrl:'https://trusted.example/omni/v1?param=abc'}}),
  config({aipaiai:{[NANO]:{apiKey:sk('s')},[SUNBURST]:{apiKey:sk('s')}}}),
  config({toapis:{site:'cn',apiKey:sk('t'),endpoint:'https://unexpected.example'}}),
 ]) assert.throws(()=>parseCredentialFile(value),{code:'INVALID_CREDENTIAL_FILE'});
});

test('configuration import preserves source and creates a protected backup on authorized replacement',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'toapiscli-config-'));
 const prior=process.env.TOAPISCLI_CONFIG_DIR;
 process.env.TOAPISCLI_CONFIG_DIR=path.join(root,'private');
 t.after(async()=>{if(prior===undefined)delete process.env.TOAPISCLI_CONFIG_DIR;else process.env.TOAPISCLI_CONFIG_DIR=prior;await fs.rm(root,{recursive:true,force:true});});
 const file=path.join(root,'admin.json');
 const data=JSON.stringify(config({nas}));
 await fs.writeFile(file,data,{flag:'wx',mode:0o600});
 const installed=await importCredentials(file,{verify:false});
 assert.equal(installed.schemaVersion,4);
 assert.deepEqual(installed.providers,{nas:true});
 await assert.rejects(importCredentials(file,{verify:false}),{code:'CREDENTIALS_EXIST'});
 const replaced=await importCredentials(file,{verify:false,replace:true});
 assert.ok(replaced.backup);
 assert.equal(await fs.readFile(file,'utf8'),data);
 assert.deepEqual(JSON.parse(await fs.readFile(replaced.backup,'utf8')),JSON.parse(data));
 if(process.platform!=='win32')assert.equal((await fs.stat(replaced.path)).mode&0o777,0o600);
});
