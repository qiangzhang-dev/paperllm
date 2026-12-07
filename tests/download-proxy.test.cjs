'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const { downloadProxy } = require('../lib/download-proxy.cjs');
const { createRemoteDownloader } = require('../lib/remote-fetch.cjs');

test('selects an environment or Windows manual download proxy per origin and honors bypass lists', async () => {
  const url = new URL('https://papers.example.org/paper.pdf');
  const config = {env:{https_proxy:'http://user:p%40ss@environment.example:8080'},platform:'win32',effective:async()=>undefined,
    system:async () => ({ enabled:true, server:'http=old.example:3128;https=system.example:8899', override:'files.*.org;<local>' })};
  const expected = {protocol:'http:',hostname:'environment.example',port:8080,auth:Buffer.from('user:p@ss').toString('base64')};
  assert.deepEqual(await downloadProxy(url,config),expected);
  async function environment(env, target=url) { return downloadProxy(target,{...config,env}); }
  assert.equal((await environment({})).hostname,'system.example');
  assert.equal((await environment({},new URL('http://papers.example.org/'))).hostname,'old.example');
  assert.equal(await environment({},new URL('https://files.example.org/')),null);
  assert.equal(await environment({HTTPS_PROXY:'http://env.example',NO_PROXY:'.example.org:443'}),null);
  assert.equal((await environment({HTTPS_PROXY:'https://env.example',NO_PROXY:'example.org:8443'})).protocol,'https:');
  assert.equal((await environment({ALL_PROXY:'env.example:8888'})).port,8888);
  assert.equal(await downloadProxy(url,{platform:'linux',env:{}}),null);
  assert.equal((await downloadProxy(url,{...config,env:{},system:async()=>({enabled:true, server:'proxy.example:3128'})})).port,3128);
  assert.equal(await downloadProxy(url,{...config,env:{},system:async()=>({enabled:false, server:'proxy.example:3128'})}),null);
  const system=()=>{assert.fail('an effective Windows route must take priority over stale registry values');};
  const signed=new URL('https://papers.example.org/sensitive-path?q=not-for-proxy-discovery');
  const effective=async origin=>{assert.equal(origin,signed.origin);return 'http://effective.example:3128/';};
  assert.equal((await downloadProxy(signed,{...config,env:{},system,effective})).hostname,'effective.example');
  assert.equal(await downloadProxy(signed,{...config,env:{},system,effective:async()=>null}),null);
  assert.equal(await downloadProxy(signed,{...config,env:{NO_PROXY:'papers.example.org'},system,effective:system}),null);
  for (const spec of ['socks5://env.example:1080','http://private:password@env.example/wrong','http://u:%E0@env.example'])
    await assert.rejects(environment({HTTPS_PROXY:spec}),e=>e.status===502 && /代理/.test(e.message) && !/private|password|env\.example/.test(e.message));
});

// A loopback fixture terminates CONNECT and acts as the HTTP publisher inside
// that tunnel. No external hosts, keys, DNS, or machine-level proxy required.
async function proxyFixture(t, status=200) {
  const tunnels=[],requests=[];
  const publisher=http.createServer((req,res)=>{
    requests.push({ host:req.headers.host, path:req.url, proxyAuth:req.headers['proxy-authorization'] });
    if (req.url==='/abstract') {res.writeHead(302,{location:'http://files.example.org/paper.pdf'});res.end();}
    else {res.writeHead(200,{'content-type':'application/pdf'});res.end('%PDF-1.4\nfixture\n%%EOF');}
  });
  const proxy=http.createServer();
  proxy.on('connect',(req,socket)=>{
    tunnels.push({authority:req.url,host:req.headers.host,auth:req.headers['proxy-authorization']});
    const code = typeof status === 'function' ? status(tunnels.length) : status;
    if (code!==200) { socket.end('HTTP/1.1 '+code+' Proxy Error\r\nConnection: close\r\n\r\n'); return; }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    publisher.emit('connection',socket);
  });
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>proxy.close(resolve)));
  return {tunnels,requests, env:{ALL_PROXY:'http://fixture:test@127.0.0.1:'+proxy.address().port}};
}
test('the proxy receives only vetted IPs; each redirect is revalidated and credentials never reach a publisher',async t=>{
  const {tunnels,requests,env}=await proxyFixture(t);
  const hosts=[];
  const d=createRemoteDownloader({proxyFor:url=>downloadProxy(url,{platform:'test',env}),lookup:async host=>{
    hosts.push(host);
    return [{address:'8.8.8.8',family:4}]; // only a nominated IP, never contacted
  }});
  try {
    const res=await d.download('http://papers.example.org/abstract');
    assert.match(res.body.toString(),/^%PDF/); assert.equal(res.url,'http://files.example.org/paper.pdf');
    assert.deepEqual(hosts,['papers.example.org','files.example.org']);
    assert.deepEqual(tunnels.map(x=>x.authority),['8.8.8.8:80','8.8.8.8:80']);
    assert.ok(tunnels.every(x=>x.host===x.authority && x.auth==='Basic '+Buffer.from('fixture:test').toString('base64')));
    assert.deepEqual(requests,[{host:'papers.example.org',path:'/abstract',proxyAuth:undefined},{host:'files.example.org',path:'/paper.pdf',proxyAuth:undefined}]);
  } finally { d.close(); }
});
test('reports proxy authentication failures without leaking proxy credentials or retrying outside the proxy',async t=>{
  const {requests,tunnels,env}=await proxyFixture(t,407);
  const d=createRemoteDownloader({proxyFor:url=>downloadProxy(url,{platform:'test',env}),lookup:async()=>[{address:'8.8.8.8',family:4}]});
  try { await assert.rejects(d.download('https://papers.example.org/abstract'),e=>e.status===502 && /代理.*身份验证/.test(e.message) && !e.message.includes('fixture')); }
  finally { d.close(); }
  assert.equal(tunnels.length,1); assert.equal(requests.length,0);
});

test('an unreachable CDN address can fall back to another vetted one on the same proxy',async t=>{
  const {requests,tunnels,env}=await proxyFixture(t,n=>n===1?504:200);
  const d=createRemoteDownloader({proxyFor:url=>downloadProxy(url,{platform:'test',env}),
    lookup:async()=>[{address:'8.8.8.8',family:4},{address:'8.8.4.4',family:4}]});
  try {assert.match((await d.download('http://papers.example.org/file')).body.toString(),/^%PDF/);} finally {d.close();}
  assert.deepEqual(tunnels.map(t=>t.authority),['8.8.8.8:80','8.8.4.4:80']);
  assert.equal(requests.length,1); assert.equal(requests[0].host,'papers.example.org');
});
