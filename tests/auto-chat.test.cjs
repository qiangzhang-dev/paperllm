'use strict';
// Verify the actual provider wire format, through /api/papers/:id/chat. Both
// servers are disposable loopback listeners; no real account or paper needed.
const test = require('node:test'), assert = require('node:assert/strict');
const http = require('node:http'), fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const { createServer } = require('../server.cjs');
const { readTurn, toolCall, finalText } = require('./model-wire.cjs');

const focus = 'a surprising observation', other = 'OUTSIDE_PAPER_791';
const rows = [
  focus + '; LOCAL_NEIGHBOUR on page one.',
  'UNREQUESTED_BACKGROUND', 'The silverglass assay is reported on page 6.',
  '', 'UNREQUESTED_OTHER_TABLE', 'The instrument reading was 38.7 units.',
];
async function fixture(t, style = 'chat', texts = rows) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-auto-test-')), servers = [];
  t.after(async () => {
    for (const server of servers) if (server.listening) {
      const done = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await done;
    }
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.match(path.basename(dir), /^paperdesk-auto-test-[\w-]+$/);
    await fs.rm(dir, {recursive:true, force:true});
  });
  async function listen(s) {
    servers.push(s); await new Promise((resolve,reject) => s.once('error',reject).listen(0,'127.0.0.1',resolve));
    return 'http://127.0.0.1:' + s.address().port;
  }
  const app = createServer({dataDir:dir}), base = await listen(app), store = app.paperStore;
  const r = {calls:[], responses:style === 'responses', store, base};
  const provider = await listen(http.createServer(async (req,res) => {
    let out;
    try {
      assert.equal(req.url, r.responses ? '/v1/responses' : '/v1/chat/completions');
      const chunks = []; for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); r.calls.push(body);
      out = await r.handler(body, r.calls.length);
    } catch (err) {
      // Relay assertion failures to the test worker; don't leave a fetch hanging.
      r.failure = err; out = {httpStatus:500, error:{message:'Fixture assertion failed'}};
    }
    res.writeHead(out.httpStatus || 200, {'Content-Type':'application/json'}); res.end(JSON.stringify(out));
  }));
  const put = await fetch(base+'/api/settings',{method:'PUT',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({baseUrl:provider, model:'reader', apiStyle:style})});
  assert.equal(put.status,200); assert.equal((await put.json()).agenticPaperChat,true);
  // Store an indexed PDF at its physical page numbers, including blank pages.
  const paper = await store.createPaper({filename:'synthetic.pdf',buffer:Buffer.from('%PDF-1.4\n%%EOF')});
  const companion = await store.createTextPaper({filename:'different.txt',title:'Separate paper',text:'silverglass: '+other});
  r.id = paper.id; r.otherId = companion.id;
  if (texts.length) await store.setTextPages(paper.id,texts.map((text,i)=>({page:i+1,text})));
  r.ask = async (extra={}) => {
    const response = await fetch(base+'/api/papers/'+paper.id+'/chat',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({question:'解释这个观察。',page:1,scope:'auto',expectedPages:texts.length || 3,...extra})});
    const data = await response.json(); if (r.failure) throw r.failure;
    return {status:response.status,data};
  };
  r.messages = async () => (await store.readPaperState(paper.id)).messages;
  return r;
}

function checkToolDefs(body, responses) {
  assert.ok(Array.isArray(body.tools));
  const fns=body.tools.map(t=>{assert.equal(t.type,'function');return responses?t:t.function;});
  assert.deepEqual(fns.map(t=>t.name).sort(),['read_pages','search_paper']);
  for (const fn of fns) {
    const fields=Object.keys(fn.parameters.properties);
    assert.ok(!fields.some(k=>/url|path|document|paper|file/i.test(k)),'a model cannot select a different document');
    assert.ok(fields.includes(fn.name==='search_paper'?'query':'start_page'));
    if(fn.name==='read_pages')assert.ok(fields.includes('end_page')&&fields.includes('offset'));
  }
}

for (const style of ['chat','responses']) {
  test(style + ': focus on page 1 → model searches for a pointer → reads the unvisited page → cites the actual result', async t => {
    const r = await fixture(t,style), question='What supports the highlighted claim?', reason='opaque-fixture-reasoning';
    r.handler = (body,seq) => {
      const {userText,outputs} = readTurn(body,r.responses);
      assert.equal(body.model,'reader');
      if (r.responses) {
        assert.equal(body.store,false); assert.equal(body.previous_response_id,undefined);
        assert.equal(body.reasoning.effort,'high');
      } else assert.equal(body.reasoning_effort,'high');
      if (seq===1) {
        checkToolDefs(body,r.responses);
        const input=JSON.parse(userText);
        assert.equal(input.question,question); assert.equal(input.readingPage,1);
        assert.deepEqual(input.focus,{page:1,excerpt:focus});
        assert.deepEqual([input.paper.totalPages,input.paper.indexedPages,input.paper.readablePages],[6,6,5]);
        assert.equal(input.evidence,undefined); assert.ok(!JSON.stringify(body).includes('silverglass'));
        assert.ok(!JSON.stringify(body).includes('38.7')); assert.deepEqual(outputs,[]);
        const call=toolCall(r.responses,'find1','search_paper',{query:'silverglass'});
        if(r.responses) call.output.unshift({type:'reasoning',id:'rs_find1',summary:[],encrypted_content:reason});
        return call;
      }
      if (r.responses) assert.ok(body.input.some(m=>m.type==='reasoning'&&m.id==='rs_find1'&&m.encrypted_content===reason));
      assert.equal(outputs[0].id,'find1');
      const hit=outputs[0].value.sources.find(s=>s.excerpt.includes('silverglass'));
      assert.equal(hit.page,3); const target=Number(/page (\d+)/.exec(hit.excerpt)[1]);
      if (seq===2) {
        assert.ok(!JSON.stringify(body).includes('38.7'),'the result must not be sent until the second tool asks for it');
        if(r.responses) assert.ok(body.input.some(x=>x.type==='function_call'&&x.call_id==='find1'&&x.name==='search_paper'));
        else assert.ok(body.messages.some(x=>x.role==='assistant'&&x.tool_calls?.[0].id==='find1'));
        return toolCall(r.responses,'read1','read_pages',{start_page:target,end_page:target});
      }
      assert.equal(seq,3); assert.equal(outputs[1].id,'read1');
      const result=outputs[1].value.sources.find(s=>s.page===target);
      const value=/reading was ([\d.]+) units/.exec(result.excerpt)[1];
      return finalText(r.responses,value+' units [p.'+target+']. Unsupported [p.5].');
    };
    const {status,data}=await r.ask({question,quote:focus,effort:'high'});
    assert.equal(status,200,JSON.stringify(data)); assert.match(data.answer,/38\.7 units \[p\.6\]/); assert.doesNotMatch(data.answer,/\[p\.5\]/);
    assert.deepEqual([data.coverage.mode,data.coverage.protocol,data.coverage.requests],['auto','native',3]);
    assert.deepEqual([...data.coverage.sourcePages].sort((a,b)=>a-b),[1,3,6]);
    assert.equal(data.coverage.fullTextRead,false);assert.equal(data.coverage.completePages,2);assert.equal(data.coverage.canContinueFullRead,false);
    assert.ok(data.sources.some(s=>s.page===6&&s.excerpt.includes('38.7')));
    assert.deepEqual((await r.messages()).at(-1).coverage,data.coverage);
    assert.ok(!JSON.stringify(data).includes(reason),'provider reasoning state must never become saved or visible evidence');
    for(const secret of [other,'LOCAL_NEIGHBOUR','UNREQUESTED_BACKGROUND','UNREQUESTED_OTHER_TABLE']) {
      assert.ok(!JSON.stringify(r.calls).includes(secret),secret);
      assert.ok(!JSON.stringify(data).includes(secret));
    }
  });

  test(style + ': a direct answer without a reading tool sends no paper prose, not even on a short paper', async t => {
    const r=await fixture(t,style);
    r.handler=body=>{checkToolDefs(body,r.responses);return finalText(r.responses,'你好。');};
    const {status,data}=await r.ask({question:'Hello!'}); assert.equal(status,200,JSON.stringify(data));
    assert.equal(data.answer,'你好。'); assert.deepEqual(data.sources,[]); assert.deepEqual(data.coverage.sourcePages,[]);
    assert.equal(data.coverage.canContinueFullRead,false);assert.equal(data.coverage.completePages,0);
    assert.equal(data.coverage.requests,1); assert.equal(r.calls.length,1);
    const sent=JSON.stringify(r.calls);
    for(const text of [...rows.filter(Boolean),other])assert.ok(!sent.includes(text));
  });

  test(style + ': a gateway explicitly rejecting tools replays one assistant action per text result; no automatic full-paper upload', async t => {
    const r=await fixture(t,style), search={action:'search_paper',arguments:{query:'silverglass'}};
    const read={action:'read_pages',arguments:{start_page:6}};
    const messageJSON=m=>JSON.parse(typeof m.content==='string'?m.content:m.content[0].text);
    r.handler=(body,seq)=>{
      if(seq===1){checkToolDefs(body,r.responses);return {httpStatus:400,error:{param:'tools',message:'Tools are not supported by this model.'}};}
      assert.equal(body.tools,undefined); const dump=JSON.stringify(body);
      assert.ok(!dump.includes('LOCAL_NEIGHBOUR')&&!dump.includes(other));
      const turns=(r.responses?body.input:body.messages).filter(m=>['user','assistant'].includes(m.role));
      const previous=[search,read].slice(0,seq-2);
      assert.deepEqual(turns.map(m=>m.role),['user',...previous.flatMap(()=>['assistant','user'])]);
      for(const [i,action] of previous.entries()){
        assert.deepEqual(messageJSON(turns[2*i+1]),action);
        const sources=messageJSON(turns[2*i+2]).tool_result.sources;
        assert.deepEqual(sources.map(s=>s.page),[i===0?3:6]);
      }
      if(seq<=3){
        assert.ok(!dump.includes('38.7'));
        return finalText(r.responses,JSON.stringify(seq===2?search:read));
      }
      assert.equal(seq,4);
      const row=messageJSON(turns.at(-1)).tool_result.sources[0];
      return finalText(r.responses,JSON.stringify({action:'answer',answer:row.excerpt+' [p.6]'}));
    };
    const {status,data}=await r.ask();assert.equal(status,200,JSON.stringify(data));assert.match(data.answer,/38\.7.+\[p\.6\]/);
    assert.equal(data.coverage.protocol,'text');assert.equal(data.coverage.requests,4);assert.deepEqual(data.coverage.sourcePages,[3,6]);
  });

  test(style + ': two reads of nonadjacent pages in one model turn retain their own call IDs and correct citations',async t=>{
    const r=await fixture(t,style),ids=['late-source','early-source'];
    const pages=[6,3]; // Nonascending order catches accidental sorting independent of call IDs.
    r.handler=(body,n)=>{
      const {outputs}=readTurn(body,r.responses);
      if(n===1){
        assert.deepEqual(outputs,[]);const [a,b]=pages.map((page,i)=>toolCall(r.responses,ids[i],'read_pages',{start_page:page}));
        if(r.responses)a.output.push(...b.output);
        else a.choices[0].message.tool_calls.push(...b.choices[0].message.tool_calls);
        return a;
      }
      assert.equal(n,2);assert.equal(outputs.length,2);
      const byId=new Map(outputs.map(o=>[o.id,o.value.sources]));
      for(const [i,id] of ids.entries()){
        const sources=byId.get(id);assert.deepEqual(sources.map(s=>s.page),[pages[i]]);assert.equal(sources[0].excerpt,rows[pages[i]-1]);
      }
      const [a,b]=ids.map(id=>byId.get(id)[0]);
      return finalText(r.responses,a.excerpt+' [p.'+a.page+'] '+b.excerpt+' [p.'+b.page+']');
    };
    const {status,data}=await r.ask({question:'Compare these two findings.'});assert.equal(status,200,JSON.stringify(data));
    assert.equal(data.coverage.requests,2);assert.deepEqual(data.coverage.sourcePages,[3,6]);
    assert.match(data.answer,/38\.7 units\. \[p\.6\].*silverglass.*\[p\.3\]/);
    assert.ok(!JSON.stringify(r.calls).includes('UNREQUESTED_BACKGROUND')&&!JSON.stringify(r.calls).includes(other));
  });
}

test('auto refuses an incomplete or unreadable index before sending; explicit partial permission names the actual index coverage', async t => {
  const r=await fixture(t,'chat',[]);
  await r.store.setTextPages(r.id,[{page:2,text:'Evidence only on page two.'}]);
  r.handler=body=>{
    const {userText,outputs}=readTurn(body,false), paper=JSON.parse(userText).paper;
    assert.deepEqual([paper.indexedPages,paper.totalPages,paper.readablePages],[1,3,1]);
    if(!outputs.length)return toolCall(false,'part','read_pages',{start_page:2});
    return finalText(false,outputs[0].value.sources[0].excerpt+' [p.2]');
  };
  let out=await r.ask();assert.equal(out.status,409);assert.equal(out.data.code,'INDEX_INCOMPLETE');assert.equal(r.calls.length,0);
  out=await r.ask({allowPartial:true});assert.equal(out.status,200,JSON.stringify(out.data));
  assert.equal(out.data.coverage.indexedPages,1);assert.equal(out.data.coverage.totalPages,3);assert.match(out.data.answer,/only on page two/);
  const before=await r.messages();await r.store.setTextPages(r.id,['',' ','']);
  out=await r.ask();assert.equal(out.status,422);assert.equal(out.data.code,'NO_PAPER_TEXT');assert.equal(r.calls.length,2);
  assert.deepEqual(await r.messages(),before);
});

test('unrelated provider rejections, auth and rate limits never trigger a hidden reading retry', async t => {
  const r=await fixture(t);
  for(const [code,message] of [[400,'Invalid model ID'],[422,'Input rejected by a content policy'],
      [422,'Tools are disabled by a content policy for this request'],[401,'Tools are not supported without authentication'],[429,'Too many requests'],[500,'Internal server error']]){
    r.handler=()=>({httpStatus:code,error:{message}});
    const before=r.calls.length,{status,data}=await r.ask();assert.equal(status,502);assert.equal(data.code,'PROVIDER_ERROR');
    assert.equal(r.calls.length,before+1);
  }
  assert.deepEqual(await r.messages(),[]);
});

test('a connection revision change during tool use prevents the paper evidence from reaching an old or a replacement gateway',async t=>{
  const r=await fixture(t);
  let replacedCalls=0;
  const replacement=http.createServer((req,res)=>{replacedCalls++;res.writeHead(500);res.end();});
  await new Promise((resolve,reject)=>replacement.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>{const closed=new Promise(resolve=>replacement.close(resolve));replacement.closeAllConnections();return closed;});
  r.handler=async()=>{
    const changed=await fetch(r.base+'/api/settings',{method:'PUT',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({baseUrl:'http://127.0.0.1:'+replacement.address().port,model:'replacement'})});
    assert.equal(changed.status,200);
    return toolCall(false,'changed-connection','read_pages',{start_page:6});
  };
  const {status,data}=await r.ask();assert.equal(status,409);assert.equal(data.code,'CONNECTION_CHANGED');
  assert.equal(r.calls.length,1);assert.equal(replacedCalls,0);assert.ok(!JSON.stringify(r.calls).includes('38.7'));assert.deepEqual(await r.messages(),[]);
});

test('never exceeds the per-question request budget or saves a made-up final answer if the model will not stop calling tools',async t=>{
  const r=await fixture(t,'chat',Array.from({length:12},(_,i)=>'Some text on physical page '+(i+1)+'.'));
  r.handler=(body,n)=>toolCall(false,'persist'+n,'read_pages',{start_page:n});
  const {status,data}=await r.ask();assert.equal(status,409,JSON.stringify(data));assert.equal(data.code,'AUTO_READ_LIMIT');
  assert.equal(r.calls.length,8);assert.equal(r.calls.at(-1).tool_choice,'none');assert.deepEqual(await r.messages(),[]);
});

test('iterating the provided cursor reads a dense appendix end-to-end, including the last line, without sending its neighbour',async t=>{
  const tail='Appendix checksum: kp-8093.', appendix='line 0429. 🦋\n'.repeat(2570)+tail;
  const r=await fixture(t,'responses',['PRIVATE_NEIGHBOUR',appendix]);
  let seen='',offset=0;
  r.handler=(body,n)=>{
    const {outputs}=readTurn(body,true);assert.ok(!JSON.stringify(body).includes('PRIVATE_NEIGHBOUR'));
    if(!outputs.length){assert.ok(!JSON.stringify(body).includes(tail));return toolCall(true,'batch1','read_pages',{start_page:2});}
    const result=outputs.at(-1).value;
    assert.ok(result.sources.length>0&&result.sources.every(s=>s.page===2&&s.excerpt.isWellFormed()));
    seen+=result.sources.map(s=>s.excerpt).join('');
    if(result.next) {
      assert.ok(!seen.includes(tail));assert.ok(result.next.offset>offset);offset=result.next.offset;
      return toolCall(true,'batch'+n,'read_pages',result.next);
    }
    return finalText(true,seen.match(/Appendix checksum: [\w-]+\./)[0]+' [p.2]');
  };
  const {status,data}=await r.ask({question:'What is the checksum in the appendix?'});
  assert.equal(status,200,JSON.stringify(data));assert.ok(r.calls.length>=3);assert.ok(r.calls.length<=8);
  assert.equal(seen,appendix);assert.match(data.answer,/kp-8093\. \[p\.2\]/);assert.deepEqual(data.coverage.sourcePages,[2]);
});

test('paper tools reject extra document selectors and unknown names, then recover to an ordinary answer without disclosing any prose',async t=>{
  const r=await fixture(t);let failedCalls=0;
  r.handler=(body,n)=>{
    const {outputs}=readTurn(body,false);
    if(n>1){
      const result=outputs.at(-1).value;assert.deepEqual(result.sources,[]);
      assert.ok(result.error);failedCalls++;
      for(const text of [...rows.filter(Boolean),other])assert.ok(!JSON.stringify(body).includes(text));
    }
    if(n===1)return toolCall(false,'wrong-owner','read_pages',{start_page:1,paper_id:r.otherId});
    if(n===2)return toolCall(false,'wrong-tool','read_library',{paper_id:r.otherId});
    return finalText(false,'No evidence retrieved.');
  };
  const {status,data}=await r.ask();assert.equal(status,200,JSON.stringify(data));assert.equal(failedCalls,2);
  assert.deepEqual(data.sources,[]);assert.deepEqual(data.coverage.sourcePages,[]);assert.ok(!JSON.stringify(data).includes(other));
});

for (const fits of [true,false]) test((fits?'short':'over-budget')+' explicit full-paper read: coverage counts actual text and distinguishes completion from a recoverable limit',async t=>{
  const ending='The final print run was K77.',texts=['Part one.', '',fits?'Second part.':'line of detail. '.repeat(8000),ending];
  const r=await fixture(t,'chat',texts);let sawEnding=false;
  r.handler=(body,n)=>{
    const {outputs}=readTurn(body,false);assert.ok(!JSON.stringify(body).includes(other));
    if(!outputs.length)return toolCall(false,'all-pages','read_pages',{start_page:1,end_page:texts.length});
    const result=outputs.at(-1).value;
    if(result.sources.some(s=>s.excerpt.includes(ending)))sawEnding=true;
    if(result.next&&body.tool_choice!=='none')return toolCall(false,'read-more-'+n,'read_pages',result.next);
    return finalText(false,sawEnding?ending+' [p.4]':'Partial reading. [p.1]');
  };
  const {status,data}=await r.ask({question:'Read the entire paper and discuss the last result.'});
  assert.equal(status,200,JSON.stringify(data).slice(0,400));
  const c=data.coverage;assert.equal(c.fullTextRead,fits);assert.equal(c.canContinueFullRead,!fits);
  assert.equal(c.limited,!fits);assert.equal(sawEnding,fits);assert.ok(c.requests<=8);
  if(fits){assert.equal(c.completePages,3);assert.deepEqual(c.sourcePages,[1,3,4]);assert.match(data.answer,/K77.*\[p\.4\]/);}
  else {
    assert.equal(c.completePages,1);assert.deepEqual(c.sourcePages,[1,3]);assert.equal(c.nextRead.start_page,3);assert.ok(c.nextRead.offset>0);
    assert.ok(!JSON.stringify(r.calls).includes(ending));assert.ok(!JSON.stringify(data).includes(ending));
  }
});
