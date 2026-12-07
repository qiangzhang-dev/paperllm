// Explicit consent always belongs to one normalized plaintext destination.
function remoteHttp(raw){
  try{
    const u=new URL(raw),host=u.hostname.toLowerCase();
    if(u.protocol!=='http:'||u.username||u.password||u.search||u.hash||host==='localhost'||host==='[::1]'||/^127(?:\.\d{1,3}){3}$/.test(host))return '';
    return u.href.replace(/\/+$/,'');
  }catch{return '';}
}
export function transportControls({api,selection}){
  const $=id=>document.getElementById(id),url=$('baseUrl'),style=$('apiStyle'),key=$('key'),clear=$('clearKey');
  const make=(tag,txt)=>{const e=document.createElement(tag);if(txt)e.textContent=txt;return e;};
  const box=make('div');box.className='inline';box.hidden=true;
  const title=make('strong','明文 HTTP · 连接未加密');title.className='danger';
  const note=make('p');note.className='muted small';
  const label=make('label');label.className='check';const cb=make('input');cb.type='checkbox';label.append(cb,'我确认，只对上述地址允许明文传输。');
  box.append(title,note,label);url.after(box);
  const probe=make('button','测试已保存的连接');probe.type='button';probe.className='probeBtn';const status=make('p');status.className='small';status.setAttribute('role','status');
  $('settingsForm').querySelector('.modalActions').before(probe,status);
  let accepted='',saved={},testing=false;
  function sameUrl(){try{return new URL(url.value.trim()).href.replace(/\/+$/,'')===(saved.baseUrl||'');}catch{return false;}}
  function dirty(){return !sameUrl()||style.value!==(saved.apiStyle||'chat')||key.value.length>0||clear.checked;}
  function sync(){
    const dest=remoteHttp(url.value.trim());
    if(dest!==accepted)accepted='';
    box.hidden=!dest;cb.checked=!!dest&&accepted===dest;
    if(dest)note.textContent='目标：'+dest+'。获取模型列表也会发送 Key。提问时会发送问题，并可能按你允许的范围多次发送文献信息和原文。这些内容都可能在传输途中被读取。';
    const existing=!!saved.hasKey&&sameUrl(), damaged=!!saved.credentialError&&sameUrl();
    $('clearKeyLabel').hidden=!existing&&!damaged;
    if(!existing&&!damaged)clear.checked=false;
    key.disabled=clear.checked;
    $('keyHint').textContent=clear.checked?'保存后会删除这个连接的凭据。':damaged?'无法解密原 Key。请重新输入，或勾选清除后保存。'
      :existing?'已在本机加密保存。留空保留，输入新 Key 可替换。'
      :saved.hasKey&&!sameUrl()?'更换地址不会沿用原 Key。请为新地址填写对应的 Key。'
      :'Windows 将为当前用户加密保存 Key，重启后仍可用。本机免密接口可留空。';
    probe.disabled=testing||!saved.configured||dirty()|| (!!dest&&!cb.checked);
  }
  for(const input of [url,style,key,clear])input.addEventListener('input',()=>{
    if(input===url){const path=url.value.trim().replace(/\/+$/,'').toLowerCase();if(path.endsWith('/responses'))style.value='responses';if(path.endsWith('/chat/completions'))style.value='chat';}
    if(input===clear&&clear.checked)key.value='';
    status.textContent='';sync();
  });
  cb.addEventListener('change',()=>{accepted=cb.checked?remoteHttp(url.value.trim()):'';sync();});
  probe.addEventListener('click',async()=>{
    if(probe.disabled)return;const pick=selection?.(),test=pick?.model?pick:{};testing=true;sync();status.textContent='正在测试接口，不发送论文或对话…';
    try{const r=await api('/api/settings/test',{method:'POST',json:test});status.textContent=r.ok?(r.code==='MODELS_OK'?'已访问模型列表，网关返回 '+r.modelCount+' 个模型。':'模型已回复 OK。'):'连接未通过。';}
    catch(e){status.textContent='连接未通过：'+e.message;}finally{testing=false;sync();}
  });
  function banner(s){
    const info=$('chatInfo');const http=s.insecureTransport&&remoteHttp(s.baseUrl||'');
    info.textContent=http?'未加密连接：模型列表请求会将 Key 发往 '+new URL(http).host+'；问题、文献信息和模型查阅的原文也将明文发送。':'提问时才会把问题、文献信息和所查原文发给模型网关。不上传 PDF、图片或批注，也不自动附带聊天记录。';
  }
  return {
    banner,
    open(s){saved=s;accepted=s.insecureTransport?remoteHttp(s.baseUrl||''):'';status.textContent='';banner(s);sync();},
    apply(body){const dest=remoteHttp(body.baseUrl);if(!dest)return;
      if(!cb.checked||accepted!==dest)throw Error('请先核对完整地址，并勾选明文 HTTP 提示。');
      body.allowInsecureHttp=true;
    }
  };
}
