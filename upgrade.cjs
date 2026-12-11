'use strict';

// One-off, local-only handoff for an older live PaperDesk that holds its key
// in memory. The old key is never requested. No outbound model call is made.
const http=require('node:http');
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomBytes,randomUUID,timingSafeEqual}=require('node:crypto');
const {spawn}=require('node:child_process');
const launch=require('./launch.cjs');
const {createCredentialStore}=require('./lib/credential-store.cjs');
const {endpointFor,isLoopbackUrl}=require('./lib/ai.cjs');
const HOST='127.0.0.1', MAIN=3218, BRIDGE=3219;
const MAIN_URL='http://127.0.0.1:3218/', LIFETIME=15*60*1000;
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const nope=()=>{throw Error('unavailable')};

// Only these public fields participate in comparison; never proxy the JSON.
function projected(raw) {
  if (!raw||typeof raw.baseUrl!=='string'||raw.baseUrl.length>2048||
      typeof raw.hasKey!=='boolean'||typeof raw.keyStorage!=='string') nope();
  const u=new URL(raw.baseUrl);
  if (!['http:','https:'].includes(u.protocol)||u.username||u.password||/[?#\\\s]/.test(raw.baseUrl)) nope();
  const url=u.href.replace(/\/+$/,'');
  if(raw.baseUrl!==url) nope(); // the new runtime must restore exactly the address that is shown
  const style=raw.apiStyle===undefined?'chat':raw.apiStyle;
  const model=raw.model??'';
  if(!['chat','responses'].includes(style)||typeof model!=='string'||model.length>200||/[\x00-\x1f\x7f]/.test(model))nope();
  const httpRisk=u.protocol==='http:'&&!isLoopbackUrl(url);
  endpointFor(url,style,httpRisk?url:''); // validates the actual generation operation without fetching
  return {baseUrl:url,model,apiStyle:style,hasKey:raw.hasKey,keyStorage:raw.keyStorage,
    insecureTransport:raw.insecureTransport===true,revision:raw.connectionRevision||'',httpRisk};
}
function eligible(s){return !!s?.instance&&s.cfg?.hasKey===true&&s.cfg.keyStorage==='session';}
function equal(a,b){return !!a&&!!b&&a.instance===b.instance&&a.disk===b.disk&&JSON.stringify(a.cfg)===JSON.stringify(b.cfg);}
function oldStill(old,current){if(!eligible(current)||!equal(old,current))nope();}
function finished(old,next){
  return !!next?.instance&&next.instance!==old.instance&&next.cfg.hasKey===true&&
    next.cfg.keyStorage==='windows-dpapi'&&typeof next.cfg.revision==='string'&&!!next.cfg.revision&&
    next.cfg.baseUrl===old.cfg.baseUrl&&next.cfg.apiStyle===old.cfg.apiStyle&&next.cfg.model===old.cfg.model&&
    (!old.cfg.httpRisk||next.cfg.insecureTransport);
}
function publicSettings(port){
  return new Promise((resolve,reject)=>{
    const request=http.get({host:HOST,port,path:'/api/settings',agent:false,headers:{Accept:'application/json'}},res=>{
      if(res.statusCode!==200||!String(res.headers['content-type']).startsWith('application/json')){res.resume();reject(Error('unavailable'));return;}
      const chunks=[];let size=0;
      res.on('error',()=>reject(Error('unavailable')));
      res.on('data',c=>{size+=c.length;if(size>16384){res.destroy();reject(Error('unavailable'));}else chunks.push(c);});
      res.on('end',()=>{try{resolve(projected(JSON.parse(Buffer.concat(chunks).toString('utf8'))));}catch{reject(Error('unavailable'));}});
    });
    request.on('error',()=>reject(Error('unavailable')));
    request.setTimeout(1800,()=>request.destroy(Error('timeout')));
  });
}
async function diskStamp(file){
  const s=await fs.lstat(file,{bigint:true});
  if(!s.isFile()||s.size>32768n)nope();
  return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
}
function dependencies(){
  const scope=launch.resolveOptions({port:MAIN,noBrowser:true});
  const settingsFile=path.join(scope.dataDir,'ai-settings.json');
  const creds=createCredentialStore(scope.dataDir);
  async function owner(){
    const {value:r}=await launch.readRuntime(scope);
    if(!launch.sameScope(r,scope)||r.port!==MAIN||!Number.isInteger(r.pid))nope();
    const request={type:'status',nonce:r.nonce,projectRoot:scope.projectRoot,dataDir:scope.dataDir,requestedPort:MAIN};
    const result=await launch.requestIpc(r.endpoint,request);
    if(!result?.ok||result.status!=='running'||result.port!==MAIN||result.pid!==r.pid)nope();
    return r;
  }
  async function snapshot(){
    const r=await owner(),before=await diskStamp(settingsFile);
    const cfg=await publicSettings(MAIN);
    const after=await diskStamp(settingsFile),again=await owner();
    if(before!==after||again.nonce!==r.nonce||again.pid!==r.pid)nope();
    return {instance:r.nonce,owner:r,cfg,disk:after};
  }
  async function persistPolicy(s){
    if(!s.cfg.httpRisk||s.cfg.insecureTransport)return s;
    // Legacy settings might predate exact-address HTTP opt-in. Recreate
    // only the public, whitelisted settings, after the explicit checkbox.
    const temp=settingsFile+'.'+randomUUID()+'.tmp';
    try{
      const cfg={baseUrl:s.cfg.baseUrl,model:s.cfg.model,apiStyle:s.cfg.apiStyle,allowedInsecureBaseUrl:s.cfg.baseUrl};
      await fs.writeFile(temp,JSON.stringify(cfg,null,2)+'\n',{flag:'wx',mode:0o600});
      oldStill(s,await snapshot());
      await fs.rename(temp,settingsFile);
      return {...s,disk:await diskStamp(settingsFile)};
    }finally{await fs.unlink(temp).catch(()=>{});}
  }
  async function stopOld(s){
    // Same validated shutdown protocol as launch.cjs --stop, explicitly
    // pinned to the nonce captured before the form was shown, never any PID.
    oldStill(s,await snapshot());
    const reply=await launch.requestIpc(s.owner.endpoint,{type:'shutdown',nonce:s.instance,
      projectRoot:scope.projectRoot,dataDir:scope.dataDir,requestedPort:MAIN},3000);
    if(reply?.ok!==true||reply.status!=='stopping')nope();
    const deadline=Date.now()+6500;
    do{
      const {value:r}=await launch.readRuntime(scope);
      if(!r)return;
      if(r.nonce!==s.instance)nope(); // third-party restart: do not chase it
      await pause(65);
    }while(Date.now()<deadline);
    nope();
  }
  return {snapshot,save:(url,key)=>creds.write(url,key),persistPolicy,stopOld,
    startNew:()=>launch.main(['--classic','--no-browser','--data',scope.dataDir,'--port',String(MAIN)])};
}
function esc(v){return String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function page(title,content){return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PaperDesk · '+esc(title)+'</title><style>body{font:16px/1.65 system-ui,sans-serif;color:#243332;background:#f6f5ed;margin:0}main{max-width:560px;background:#fffdf6;padding:30px;margin:7vh auto;border:1px solid #ddd;border-radius:14px}h1{font-size:24px}button,input[type=password]{font:inherit;padding:8px;margin:7px 0}input[type=password]{display:block;width:90%}code{overflow-wrap:anywhere}small{color:#516362}.warn{border-left:3px solid #a9531c;padding-left:12px}</style><main><small>PaperDesk · 本机一次性升级</small><h1>'+esc(title)+'</h1>'+content+'</main></html>';}
function form(s,token){
  const field='<input type="hidden" name="token" value="'+token+'">';
  const risk=s.cfg.httpRisk?'<p class="warn"><strong>远程 HTTP 未加密。</strong>升级过程不会请求网关。今后获取模型列表会向下列地址通过明文发送 Key；提问还会传送问题和论文片段。<br><label><input type="checkbox" name="allowHttp" value="yes" required> 我确认只对下面的完整地址接受这个风险。</label></p>':'';
  return page('升级已保存的连接','<p>旧服务仍在运行。只有你重新输入 Key 并确认，才会将它用 Windows 当前用户 DPAPI 加密保存在本机、重启同一文献库。我们不会读取旧服务内存里的密钥。请先结束正在进行的问答。</p><form method="post" action="/upgrade" autocomplete="off">'+field+risk+'<p>目标网关（不可编辑）：<br><code>'+esc(s.cfg.baseUrl)+'</code></p><label>为这个地址重新输入 API Key<input type="password" name="apiKey" maxlength="4096" required autocomplete="new-password" spellcheck="false" autocapitalize="off"></label><button type="submit">加密保存，并切换到新版</button></form><form method="post" action="/cancel">'+field+'<button type="submit">取消，保留旧服务</button></form><small>页面在启动后约 15 分钟过期。不要把 Key 发到聊天里。</small>');
}
const HEADERS={'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store, max-age=0','Pragma':'no-cache',
  'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
  'Cross-Origin-Resource-Policy':'same-origin','Connection':'close',
  'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"};
function respond(res,code,html){res.writeHead(code,HEADERS);res.end(html);}
function tokenOK(a,b){
  if(typeof a!=='string'||a.length!==b.length||!/^[a-f0-9]{64}$/.test(a))return false;
  return timingSafeEqual(Buffer.from(a),Buffer.from(b));
}
async function fields(req){
  if(String(req.headers['content-type']||'').split(';')[0].toLowerCase()!=='application/x-www-form-urlencoded')nope();
  if(Number(req.headers['content-length'])>16000)nope();
  let size=0;const chunks=[];
  try{
    for await(const b of req.iterator({destroyOnReturn:false})){size+=b.length;if(size>16000)nope();chunks.push(b);}
    const all=Buffer.concat(chunks);
    try{return new URLSearchParams(all.toString('utf8'));}finally{all.fill(0);}
  }finally{for(const b of chunks)b.fill(0);}
}
async function serveUpgrade({deps,port=BRIDGE,ttl=LIFETIME}={}){
  deps=deps||dependencies();
  const original=await deps.snapshot();
  if(!eligible(original))throw Error('没有找到可验证的旧版会话密钥；不会开启升级表单。');
  let phase='waiting',timer,deadline=Date.now()+ttl,origin='';
  const token=randomBytes(32).toString('hex');
  const errorPage=(res,code,message)=>respond(res,code,page('未完成升级','<p>'+message+'</p>'));
  const server=http.createServer(async(req,res)=>{
    const method=req.method, route=req.url, site=req.headers['sec-fetch-site'];
    if(req.socket.remoteAddress!==HOST||req.headers.host!==origin.slice(7)||req.headers.origin!==undefined&&req.headers.origin!==origin||
       (method==='POST'&&(req.headers.origin!==origin||site&&site!=='same-origin'))||
       (site==='cross-site'&&!(method==='GET'&&req.headers['sec-fetch-mode']==='navigate'&&req.headers['sec-fetch-dest']==='document'))){
      return errorPage(res,403,'只接受本机同一升级页面的操作。');
    }
    if(req.headers['sec-fetch-dest']==='iframe'||req.headers['sec-fetch-dest']==='frame')return errorPage(res,403,'不支持嵌入。');
    if(!['/','/cancel','/upgrade'].includes(route))return errorPage(res,404,'没有此页面。');
    if(phase!=='waiting'||Date.now()>=deadline)return errorPage(res,410,'此表单已使用或已过期。');
    if(method==='GET'&&route==='/')return respond(res,200,form(original,token));
    if(method!=='POST'||route==='/')return errorPage(res,405,'请求方式不正确。');
    let data;
    try{data=await fields(req);}catch{req.resume();return errorPage(res,400,'表单内容无效。');}
    if(data.getAll('token').length!==1||!tokenOK(data.get('token'),token))return errorPage(res,403,'此操作不是来自当前表单。');
    if(phase!=='waiting'||Date.now()>=deadline)return errorPage(res,410,'此表单已使用或过期。');
    if(route==='/cancel'){
      if([...data.keys()].some(k=>k!=='token'))return errorPage(res,400,'取消表单无效。');
      phase='cancelled';expireSoon();return respond(res,200,page('已取消','<p>未更改凭据或运行中的服务。</p>'));
    }
    const allowed=original.cfg.httpRisk?['token','apiKey','allowHttp']:['token','apiKey'];
    if([...data.keys()].some(k=>!allowed.includes(k))||data.getAll('apiKey').length!==1||
      (original.cfg.httpRisk&&(data.getAll('allowHttp').length!==1||data.get('allowHttp')!=='yes'))||
      !/^[\x21-\x7e]{1,4096}$/.test(data.get('apiKey')||''))return errorPage(res,400,'请输入有效的 API Key，并明确确认页面上适用的传输风险。<a href="/">重新打开表单</a>');
    phase='checking';clearTimeout(timer);
    let key=data.get('apiKey');data.delete('apiKey');data=null;
    try{
      oldStill(original,await deps.snapshot());
      phase='saving';await deps.save(original.cfg.baseUrl,key);key=null;
      oldStill(original,await deps.snapshot());
      const expected=await deps.persistPolicy(original);
      oldStill(expected,await deps.snapshot());
      phase='switching';await deps.stopOld(expected);
      phase='starting';await deps.startNew();
      const fresh=await deps.snapshot();
      if(!finished(original,fresh))nope();
      phase='done';
      respond(res,200,page('连接已升级','<p>已核实同一文献库的新版服务成功启动，并已加载当前用户加密保存的 Key。未向模型发送请求。</p><p><a href="'+MAIN_URL+'">打开 PaperDesk 阅读器</a></p>'));
    }catch{
      const msg=phase==='checking'?'旧实例、已保存的网关或文献库发生变化；未保存密钥，也未停止旧服务。':
        phase==='saving'?'未完成安全保存或复核；新密钥可能已经加密保存，但升级程序尚未发送停止命令。':
        '未能验证新版服务。旧服务可能已停止，密钥可能已加密保存。请检查本机状态，必要时用 Start-PaperDesk.cmd 启动；不要假定升级成功。';
      phase='failed';errorPage(res,409,msg);
    }finally{key=null;expireSoon();}
  });
  server.requestTimeout=15_000;server.headersTimeout=10_000;
  server.on('clientError',(_,socket)=>socket.destroy());
  function close(){clearTimeout(timer);return new Promise(r=>{server.close(()=>r());server.closeIdleConnections?.();});}
  function expireSoon(){clearTimeout(timer);timer=setTimeout(()=>void close(),800);timer.unref();}
  await new Promise((ok,bad)=>{
    server.once('error',bad);server.listen(port,HOST,()=>{server.off('error',bad);origin='http://'+HOST+':'+server.address().port;ok();});
  });
  timer=setTimeout(()=>{phase='expired';void close();},ttl);timer.unref();
  return {origin,close};
}
async function main(argv){
  if(process.platform!=='win32'||argv.some(a=>a!=='--no-browser'))throw Error();
  const app=await serveUpgrade();
  console.log('PaperDesk 本机一次性升级：'+app.origin+'/ （约 15 分钟有效）');
  if(!argv.includes('--no-browser')){
    const exe=path.join(process.env.SystemRoot||'C:\\Windows','System32','rundll32.exe');
    const child=spawn(exe,['url.dll,FileProtocolHandler',app.origin+'/'],{detached:true,windowsHide:true,stdio:'ignore'});
    child.once('error',()=>{});child.unref();
  }
}
if(require.main===module)main(process.argv.slice(2)).catch(()=>{
  console.error('未启动升级页面：无法验证同一文献库的旧会话、地址或本机端口。未停止现有服务。');process.exitCode=1;
});
module.exports={serveUpgrade,projected};
