'use strict';

// Exercise the actual browser module without JS DOM dependencies, a backend,
// networking, real credentials, or machine/browser localStorage.
const test=require('node:test');
const assert=require('node:assert/strict');
const {setImmediate:afterEvents}=require('node:timers/promises');
const feature=import('../public/chat-options.mjs');

const IDS=['chatModel','chatEffort','manualModelBox','manualModel','modelStatus',
  'refreshModels','chatConnect','settingsBtn'];
class Element {
  constructor(){ this.children=[];this.value='';this.handlers=new Map();this.disabled=false;this.hidden=false; }
  append(child){this.children.push(child)}
  replaceChildren(){this.children=[]}
  addEventListener(type,cb){this.handlers.set(type,[...(this.handlers.get(type)||[]),cb])}
  event(type,value){if(value!==undefined)this.value=value;for(const cb of this.handlers.get(type)||[])cb({target:this});}
  click(){if(!this.disabled)this.event('click')}
  focus(){this.focused=true}
}
const connection=(baseUrl='https://gateway-a.invalid/team/v1',apiStyle='responses',rev='rev-a')=>
  ({baseUrl,apiStyle,connectionRevision:rev,configured:true,hasKey:true});
const model=(id,efforts)=>efforts===undefined?{id}:{id,supportedEfforts:efforts};
function deferred() {
  let resolve,reject;
  const promise=new Promise((a,b)=>{resolve=a;reject=b});
  return {promise,resolve,reject};
}
function replaceGlobal(t,name,value){
  const original=Object.getOwnPropertyDescriptor(globalThis,name);
  Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});
  t.after(()=>{if(original)Object.defineProperty(globalThis,name,original);else delete globalThis[name]});
}
async function harness(t){
  const {chatOptions,preferenceKey}=await feature, memory=new Map(), requests=[];
  const ids=new Map(IDS.map(id=>[id,new Element()]));
  const $=id=>{assert.ok(ids.has(id),'unexpected DOM id '+id);return ids.get(id)};
  replaceGlobal(t,'document',{getElementById:$,createElement:()=>new Element()});
  replaceGlobal(t,'localStorage',{getItem:k=>memory.has(k)?memory.get(k):null,setItem:(k,v)=>memory.set(k,String(v))});
  const ui=chatOptions({api:(url,opts)=>{const d=deferred();requests.push({url,opts,...d});return d.promise;}});
  return {ui,$,memory,requests,preferenceKey,
    load:async(rows,index=requests.length-1)=>{assert.ok(requests[index]);requests[index].resolve({models:rows});await afterEvents();},
    fail:async(index=requests.length-1)=>{assert.ok(requests[index]);requests[index].reject(Error('Synthetic catalog unavailable'));await afterEvents();},
    stored:c=>JSON.parse(memory.get(preferenceKey(c))||'null'),
    ids:()=>$('chatModel').children.map(o=>o.value),
  };
}

test('reload preserves a gateway-declared max through hidden and pending states; actual exclusions downgrade it',async t=>{
  const f=await harness(t),c=connection();
  f.memory.set(f.preferenceKey(c),JSON.stringify({model:'reasoner',effort:'max',manual:false}));
  f.ui.configure(c);
  assert.equal(f.requests.length,0);
  assert.deepEqual(f.ui.selection(),{model:'reasoner',effort:'max'});
  f.ui.show(true);
  assert.equal(f.ui.selection().effort,'max');
  await f.load([model('reasoner',['low','max'])]);
  assert.deepEqual(f.ui.selection(),{model:'reasoner',effort:'max'});
  assert.equal(f.$('chatEffort').value,'max');
  assert.equal(f.stored(c).effort,'max');
  f.$('refreshModels').click();
  await f.load([model('reasoner',['low'])]);
  assert.equal(f.ui.selection().effort,'auto');assert.equal(f.stored(c).effort,'auto');
});

for(const wasEmpty of [true,false]) {
  test((wasEmpty?'empty catalog':'catalog failure')+' can recover to the first real model on explicit refresh',async t=>{
    const f=await harness(t),c=connection(); f.ui.configure(c);f.ui.show(true);
    if(wasEmpty)await f.load([]);else await f.fail();
    assert.equal(f.$('manualModelBox').hidden,false);
    assert.equal(f.ui.canSend(),false);
    assert.equal(f.stored(c).manual,false,'a temporary fallback is not an explicit user preference');
    f.$('refreshModels').click();
    assert.equal(f.requests.length,2);assert.equal(f.requests[1].url,'/api/models?refresh=1');
    await f.load([model('first'),model('next')]);
    assert.equal(f.$('chatModel').value,'id:first');assert.equal(f.ui.canSend(),true);
    assert.deepEqual(f.ui.selection(),{model:'first',effort:'auto'});
    assert.equal(f.$('manualModelBox').hidden,true);
  });
}

test('a deliberately entered manual ID survives a fresh nonempty model list',async t=>{
  const f=await harness(t),c=connection();f.ui.configure(c);f.ui.show(true);await f.fail();
  f.$('manualModel').event('input',' custom-hidden-model ');
  f.$('chatEffort').event('change','medium');
  f.$('refreshModels').click();await f.load([model('list-model')]);
  assert.deepEqual(f.ui.selection(),{model:'custom-hidden-model',effort:'medium'});
  assert.equal(f.$('manualModelBox').hidden,false);assert.equal(f.$('chatModel').value,'manual');
  assert.deepEqual(f.stored(c),{model:'custom-hidden-model',effort:'medium',manual:true});
  f.$('chatModel').event('change','id:list-model');
  assert.equal(f.stored(c).manual,false);assert.equal(f.ui.selection().model,'list-model');
});

test('saved model and reasoning preferences are isolated by full base URL and API style',async t=>{
  const f=await harness(t),a=connection(), b=connection('https://gateway-a.invalid/other/v1','responses','rev-b'),
    chat=connection(a.baseUrl,'chat','rev-chat');
  f.ui.configure(a);f.ui.show(true);await f.load([model('a-first'),model('a-picked',['high'])]);
  f.$('chatModel').event('change','id:a-picked');f.$('chatEffort').event('change','high');
  f.ui.configure(b);await f.load([model('b-picked',['low'])]);f.$('chatEffort').event('change','low');
  f.ui.configure(chat);await f.load([model('chat-picked')]);
  assert.deepEqual(f.ui.selection(),{model:'chat-picked',effort:'auto'});
  f.ui.configure(a);await f.load([model('a-first'),model('a-picked',['high'])]);
  assert.deepEqual(f.ui.selection(),{model:'a-picked',effort:'high'});
  assert.equal(f.stored(b).model,'b-picked');assert.equal(f.stored(b).effort,'low');
  assert.equal(f.stored(chat).model,'chat-picked');
  assert.equal(new Set([a,b,chat].map(f.preferenceKey)).size,3);
});

test('late responses from another gateway or an old credential revision cannot overwrite the current catalog',async t=>{
  const f=await harness(t),a=connection(),b=connection('https://gateway-b.invalid/v1','responses','rev-b'),
    refreshed={...b,connectionRevision:'rev-new-key',hasKey:true};
  f.ui.configure(a);f.ui.show(true); // request 0, gateway A
  f.ui.configure(b);                 // request 1, B with previous key
  f.ui.configure(refreshed);         // request 2, B with replacement key
  assert.equal(f.requests.length,3);
  await f.load([model('current',['medium'])],2);
  f.$('chatEffort').event('change','medium');
  await f.load([model('old-account-only')],1);
  await f.load([model('old-gateway-only')],0);
  assert.deepEqual(f.ids(),['id:current','manual']);
  assert.deepEqual(f.ui.selection(),{model:'current',effort:'medium'});
  assert.equal(f.stored(a),null);
  assert.deepEqual(f.stored(refreshed),{model:'current',effort:'medium',manual:false});
});

test('catalog work is lazy and deduplicated: changing pickers emits no settings write, secret, or extra fetch',async t=>{
  const f=await harness(t),marker='fictional-marker-never-send-or-store',
    c={...connection(),apiKey:marker};
  f.ui.configure(c);f.ui.show(false);assert.equal(f.requests.length,0);
  f.ui.show(true);f.ui.show(true);assert.equal(f.requests.length,1);
  await f.load([model('base'),model('extra',['low'])]);
  f.$('chatModel').event('change','id:extra');f.$('chatEffort').event('change','low');
  f.$('chatModel').event('change','manual');f.$('manualModel').event('input','explicit-id');
  f.ui.show(false);f.ui.show(true);assert.equal(f.requests.length,1);
  f.$('refreshModels').click();await f.load([model('extra')]);
  assert.deepEqual(f.requests.map(r=>r.url),['/api/models','/api/models?refresh=1']);
  for(const {url,opts} of f.requests){
    assert.equal(opts?.method||'GET','GET');
    assert.ok(!opts?.body && !opts?.json);
    assert.ok(!JSON.stringify({url,opts}).includes(marker));
  }
  assert.ok(!JSON.stringify([...f.memory]).includes(marker));
  assert.deepEqual(Object.keys(f.stored(c)).sort(),['effort','manual','model']);
});

test('revealing a figure draft does not discover models, even if settings arrive later; opening the picker does',async t=>{
  const f=await harness(t),c=connection();
  f.ui.show(true,false);
  f.ui.configure(c);
  f.ui.show(true,false);
  assert.equal(f.requests.length,0);
  f.$('chatModel').event('focus');
  assert.deepEqual(f.requests.map(r=>r.url),['/api/models']);
  await f.load([model('vision')]);assert.equal(f.ui.selection().model,'vision');
});

test('unknown capabilities, declared empty list and explicit max are not conflated',async()=>{
  const {effortChoices}=await feature;
  assert.deepEqual(effortChoices(undefined),['auto','none','minimal','low','medium','high','xhigh']);
  assert.deepEqual(effortChoices({id:'unspecified'}),effortChoices(undefined));
  assert.deepEqual(effortChoices({supportedEfforts:[]}),['auto']);
  assert.deepEqual(effortChoices({supportedEfforts:['max','auto','bogus','low','max']}),['auto','max','low']);
});
