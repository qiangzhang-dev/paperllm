'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const {createCredentialStore}=require('../lib/credential-store.cjs');

const modulePath=require.resolve('../lib/credential-store.cjs');
const FILE='ai-credential.dpapi.json';
const BASE='https://unit-gateway.invalid/project-A/v1/responses';
const OTHER='https://unit-gateway.invalid/project-B/v1/responses';
const isWin=process.platform==='win32';
const fake=()=>'paperdesk-fictional-'+randomBytes(12).toString('hex')+'-测_J3=/+';

async function fixture(t) {
  const prefix='paperdesk-credential-test-';
  const root=await fs.mkdtemp(path.join(os.tmpdir(),prefix));
  t.after(async()=>{
    if(path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) ||
      !path.basename(root).startsWith(prefix)) throw Error('Unexpected test directory');
    await fs.rm(root,{recursive:true,force:true});
  });
  return root;
}

// Real fresh Node processes, passing the entire test fixture including the
// fake key over stdin. On success their only output is a constant "OK".
const CHILD=[
  "const {createCredentialStore}=require(process.argv[1]);",
  "(async()=>{let chunks=[];for await(const chunk of process.stdin) chunks.push(chunk);",
  "const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));",
  "const s=createCredentialStore(input.dir);",
  "if(input.action==='write'){await s.write(input.endpoint,input.key)}",
  "else if(input.action==='check'){if((await s.read(input.endpoint))!==input.key)throw Error('mismatch')}",
  "else if(input.action==='clear'){await s.clear()} else throw Error('action');",
  "process.stdout.write('OK')})().catch(()=>{process.stderr.write('test credential operation failed');process.exitCode=1});",
].join('\n');
function independent(input) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['-e',CHILD,modulePath],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    let out='',err='';
    const timer=setTimeout(()=>{ child.kill(); reject(Error('Temporary credential process timeout')); },28000);
    child.once('error',e=>{clearTimeout(timer);reject(e)});
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',v=>{out+=v});child.stderr.on('data',v=>{err+=v});
    child.once('close',code=>{
      clearTimeout(timer);
      if(code!==0 || out!=='OK' || err) reject(Error('Independent credential operation failed; provider output suppressed'));
      else resolve();
    });
    child.stdin.end(JSON.stringify(input));
  });
}

test('DPAPI CurrentUser survives an actual Windows process restart; no plain or reversible text encoding is stored', {skip:!isWin},async t=>{
  const dir=await fixture(t), key=fake();
  assert.equal(await createCredentialStore(dir).read(BASE),null);
  await independent({action:'write',dir,endpoint:BASE,key});
  assert.deepEqual(await fs.readdir(dir),[FILE]);
  const raw=await fs.readFile(path.join(dir,FILE));
  assert.equal(raw.includes(Buffer.from(key,'utf8')),false);
  assert.equal(raw.includes(Buffer.from(key,'utf16le')),false);
  assert.equal(raw.includes(Buffer.from(key,'utf8').toString('base64')),false);
  assert.equal(raw.includes(Buffer.from(key,'utf16le').toString('base64')),false);
  assert.equal(raw.includes('unit-gateway.invalid'),false);
  const envelope=JSON.parse(raw);
  assert.equal(envelope.protection,'Windows-DPAPI-CurrentUser');
  const blob=Buffer.from(envelope.blob,'base64');
  // Windows Data Protection system provider GUID follows the version field.
  assert.equal(blob.subarray(0,20).toString('hex'),'01000000d08c9ddf0115d1118c7a00c04fc297eb');
  await independent({action:'check',dir,endpoint:BASE,key});
  await independent({action:'clear',dir,endpoint:BASE});
  await independent({action:'check',dir,endpoint:BASE,key:null});
  assert.deepEqual(await fs.readdir(dir),[]);
});

test('a saved key never crosses URL scheme, host, port, full path, or copied library; writes replace and clear is idempotent', {skip:!isWin},async t=>{
  const root=await fixture(t), dir=path.join(root,'文献库 A'), copyDir=path.join(root,'文献库 B');
  const a=createCredentialStore(dir), b=createCredentialStore(copyDir);
  const key=fake(),newKey=fake();
  await a.write(BASE,key);
  for(const url of [OTHER,BASE.replace('https:', 'http:'),BASE.replace('.invalid', '.invalid:8443'),
    BASE.replace('unit-gateway','other-gateway'),BASE.replace('project-A','project-a'),
    BASE.replace('responses','chat/completions'), BASE+'/']) {
    assert.equal(await a.read(url),null);
  }
  assert.equal(await a.read(BASE.replace('unit-gateway.invalid','UNIT-GATEWAY.INVALID:443')),key);
  await fs.mkdir(copyDir,{recursive:true});
  await fs.copyFile(path.join(dir,FILE),path.join(copyDir,FILE));
  assert.equal(await b.read(BASE),null);
  // Even editing the public binding field cannot make DPAPI entropy match.
  await b.write(BASE,newKey);
  const source=JSON.parse(await fs.readFile(path.join(dir,FILE),'utf8'));
  const dest=JSON.parse(await fs.readFile(path.join(copyDir,FILE),'utf8'));
  dest.blob=source.blob;
  await fs.writeFile(path.join(copyDir,FILE),JSON.stringify(dest));
  await assert.rejects(b.read(BASE),{code:'CREDENTIAL_READ_FAILED'});
  await a.write(OTHER,newKey);
  assert.equal(await a.read(BASE),null); assert.equal(await a.read(OTHER),newKey);
  await a.clear(); await a.clear(); assert.equal(await a.read(OTHER),null);
});

test('corruption fails closed without logging input, clear recovers, and same-process stores serialize replace/clear', {skip:!isWin},async t=>{
  const dir=await fixture(t), a=createCredentialStore(dir), b=createCredentialStore(dir);
  const key=fake(),alt=fake(),file=path.join(dir,FILE);
  await Promise.all([a.write(BASE,key),b.write(OTHER,alt)]);
  assert.equal(await a.read(BASE),null); assert.equal(await a.read(OTHER),alt);
  const original=await fs.readFile(file,'utf8');
  await assert.rejects(a.write(BASE,alt+'\ninvalid'),{code:'INVALID_CREDENTIAL'});
  await assert.rejects(a.write('https://example.invalid/v1?bad='+alt,key),e=>{
    assert.equal(e.code,'INVALID_CREDENTIAL_ENDPOINT'); assert.equal(e.message.includes(alt),false); return true;
  });
  assert.equal(await fs.readFile(file,'utf8'),original);
  const env=JSON.parse(original), damaged=Buffer.from(env.blob,'base64'); damaged[damaged.length-1]^=0xff;
  env.blob=damaged.toString('base64'); await fs.writeFile(file,JSON.stringify(env));
  await assert.rejects(a.read(OTHER),e=>{assert.equal(e.code,'CREDENTIAL_READ_FAILED'); assert.equal(e.message.includes(alt),false);return true});
  await fs.writeFile(file,'bad file');
  await assert.rejects(a.read(OTHER),{code:'CREDENTIAL_READ_FAILED'});
  await a.clear();
  await Promise.all([a.write(BASE,alt),b.clear()]);
  assert.deepEqual(await fs.readdir(dir),[]);
});

test('cross-process simultaneous replacements keep one whole, decryptable DPAPI envelope', {skip:!isWin},async t=>{
  const dir=await fixture(t), left=fake(),right=fake(), store=createCredentialStore(dir);
  await Promise.all([independent({action:'write',dir,endpoint:BASE,key:left}),
    independent({action:'write',dir,endpoint:OTHER,key:right})]);
  const [l,r]=await Promise.all([store.read(BASE),store.read(OTHER)]);
  assert.ok((l===left && r===null) || (l===null && r===right), 'expected exactly one complete winning credential');
  assert.deepEqual(await fs.readdir(dir),[FILE]);
});

test('non-Windows platform never silently writes a plaintext fallback', {skip:isWin},async t=>{
  const dir=await fixture(t),store=createCredentialStore(dir);
  await assert.rejects(store.write(BASE,fake()),{code:'CREDENTIAL_STORAGE_UNAVAILABLE'});
  assert.deepEqual(await fs.readdir(dir),[]);
});
