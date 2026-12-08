'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {createServer}=require('../server.cjs');
const {parseFigure}=require('../lib/figure.cjs');
const PDF='%PDF-1.4\n1 0 obj\n<</Type/Catalog>>\nendobj\n%%EOF';
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const jpeg='data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAADAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD50ooor8MP9Uz/2Q==';
const {readTurn,toolCall,finalText}=require('./model-wire.cjs');
const figure={dataUrl:jpeg,width:8,height:3,page:2,index:1,rect:{x:.1,y:.2,w:.3,h:.4}};
const publicMeta={page:2,index:1,rect:figure.rect,width:8,height:3};
async function listen(s){await new Promise((ok,fail)=>s.once('error',fail).listen(0,'127.0.0.1',ok));return 'http://127.0.0.1:'+s.address().port;}
async function close(s){if(!s?.listening)return;const p=new Promise(ok=>s.close(ok));s.closeAllConnections();await p;}
async function request(url,method='GET',body){
  const r=await fetch(url,{method,...(body===undefined?{}:{headers:{'content-type':'application/json'},body:JSON.stringify(body)})});
  return {status:r.status,data:await r.json()};
}
async function fixture(t,style='chat',rows=['focus phrase; private neighbour','Chart page prose','C=71% on final page.']){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'paperdesk-figure-wire-'));
  const r={calls:[],responses:style==='responses'};
  const app=createServer({dataDir:dir}),store=app.paperStore;
  const provider=http.createServer(async(req,res)=>{
    let result;
    try{
      assert.equal(req.url,r.responses?'/v1/responses':'/v1/chat/completions');
      const chunks=[];for await(const c of req)chunks.push(c);
      const body=JSON.parse(Buffer.concat(chunks).toString());
      r.calls.push(body);
      result=await r.handler(body,r.calls.length);
    }catch(error){r.failure=error;result={httpStatus:500};}
    res.writeHead(result.httpStatus||200,{'Content-Type':'application/json'});res.end(JSON.stringify(result));
  });
  t.after(async()=>{
    await close(app);await close(provider);
    assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.match(path.basename(dir),/^paperdesk-figure-wire-[A-Za-z0-9_-]+$/);
    await fs.rm(dir,{recursive:true,force:true});
  });
  r.base=await listen(app);const gateway=await listen(provider);
  const setting=await request(r.base+'/api/settings','PUT',{baseUrl:gateway,model:'vision-fixture',apiStyle:style});
  assert.equal(setting.status,200);assert.equal(setting.data.figureChat,true);
  const paper=await store.createPaper({filename:'synthetic.pdf',buffer:Buffer.from(PDF)});
  r.other=await store.createTextPaper({filename:'other.txt',text:'PRIVATE_OTHER_PAPER'});
  r.pp=r.base+'/api/papers/'+paper.id;
  if(rows.length)await store.setTextPages(paper.id,rows.map((text,i)=>({page:i+1,text})));
  await request(r.pp,'PATCH',{pageCount:rows.length||3});
  r.ask=async(extra={},pp=r.pp)=>{
    const result=await request(pp+'/chat','POST',{question:'解释这张图。',page:1,scope:'related',expectedPages:rows.length||3,figure,...extra});
    if(r.failure)throw r.failure;
    return result;
  };
  return r;
}
function wire(body,responses,dataUrl=jpeg){
  const items=responses?body.input:body.messages;
  const first=items.find(m=>m?.role==='user');
  const [words,pixels]=first.content;
  assert.equal(first.content.length,2);
  assert.equal(words.type,responses?'input_text':'text');
  assert.deepEqual(pixels,responses?{type:'input_image',image_url:dataUrl}:{type:'image_url',image_url:{url:dataUrl}});
  const texts=JSON.parse(words.text);
  assert.equal(texts.figure.page,2);assert.ok(!words.text.includes('base64'));
  const instructions=responses?body.instructions:body.messages[0].content;
  assert.match(instructions,/figure\.page/);
  assert.equal(JSON.stringify(body).split(dataUrl).length-1,1,'one local crop in this stateless call');
  assert.ok(!JSON.stringify(body).includes('PRIVATE_OTHER_PAPER'));
  if(responses)assert.equal(body.store,false);
  return texts;
}
for(const style of ['chat','responses']){
  test(style+': limited scope sends only the clicked crop plus an explicit quote, links their own pages and stores metadata instead of pixels',async t=>{
    const r=await fixture(t,style);
    r.handler=(body,i)=>{
      const data=wire(body,r.responses);
      assert.deepEqual(data.evidence,i===1?[]:[{page:1,excerpt:'focus phrase'}]);
      assert.equal(body.tools,undefined);assert.ok(!JSON.stringify(body).includes('private neighbour'));
      return finalText(r.responses,'图像 [p.2]。未见 [p.3]。');
    };
    for(const quoted of [false,true]){
      const out=await r.ask(quoted?{quote:'focus phrase'}:{});
      assert.equal(out.status,200);assert.match(out.data.answer,/\[p\.2\].*未核实页码/);
      assert.deepEqual(out.data.sources.at(-1),{kind:'figure',page:2,index:1});
      assert.deepEqual(out.data.messages.at(-2).figure,publicMeta);
    }
    assert.equal(r.calls.length,2);
    const {data:state}=await request(r.pp+'/state');
    assert.deepEqual(state.messages.at(-2).figure,publicMeta);
    assert.ok(!JSON.stringify(state).includes(jpeg));
    // Even the next question about this same paper must not resend a prior image.
    r.handler=body=>{assert.ok(!JSON.stringify(body).includes('data:image/'));return finalText(r.responses,'好 [p.1]。');};
    assert.equal((await r.ask({figure:undefined})).status,200);
  });

  test(style+': the model receives the real crop, checks text on a different page via native tools and can cite both',async t=>{
    const r=await fixture(t,style);
    r.handler=(body,seq)=>{
      const initial=wire(body,r.responses),{outputs}=readTurn(body,r.responses);
      assert.deepEqual(initial.focus,{page:1,excerpt:'focus phrase'});
      assert.ok(Array.isArray(body.tools));
      if(seq===1){
        assert.deepEqual(outputs,[]);assert.ok(!JSON.stringify(body).includes('Chart page prose'));assert.ok(!JSON.stringify(body).includes('71%'));
        return toolCall(r.responses,'find_chart_scale','read_pages',{start_page:3});
      }
      assert.equal(seq,2);
      assert.equal(outputs[0].id,'find_chart_scale');assert.equal(outputs[0].value.sources[0].excerpt,'C=71% on final page.');
      return finalText(r.responses,'图中显示趋势 [p.2]。对应文字为 71% [p.3]。虚构页 [p.4]。');
    };
    const out=await r.ask({scope:'auto',quote:'focus phrase'});
    assert.equal(out.status,200);
    assert.match(out.data.answer,/\[p\.2\].*71% \[p\.3\]/);assert.ok(!out.data.answer.includes('[p.4]'));
    assert.deepEqual(out.data.coverage.sourcePages,[1,3]);assert.equal(out.data.coverage.completePages,1);assert.equal(out.data.coverage.fullTextRead,false);
    assert.deepEqual(out.data.sources.at(-1),{kind:'figure',page:2,index:1});
    assert.equal(out.data.coverage.requests,2);assert.equal(r.calls.length,2);
  });
}

test('an image-only scan can answer a visual question without OCR or fabricated text coverage',async t=>{
  const r=await fixture(t,'responses',['','']);
  r.handler=body=>{
    assert.deepEqual(wire(body,true).evidence,[]);assert.equal(body.tools,undefined);
    return finalText(true,'图像来自 [p.2]。');
  };
  const out=await r.ask({scope:'auto'});
  assert.equal(out.status,200);assert.equal(out.data.coverage.mode,'image');assert.equal(out.data.coverage.readablePages,0);
  assert.deepEqual(out.data.sources,[{kind:'figure',page:2,index:1}]);assert.match(out.data.answer,/\[p\.2\]/);
});

test('vision-unsupported error is actionable: no downgrade to text, automatic retransmission or conversation write',async t=>{
  const r=await fixture(t);
  for(const scope of ['related','auto']){
    r.handler=body=>{wire(body,false);return {httpStatus:400,error:{message:'This model does not support image inputs alongside tools'}};};
    const out=await r.ask({scope});
    assert.equal(out.status,502);assert.equal(out.data.code,'VISION_UNSUPPORTED');assert.match(out.data.error,/视觉模型/);
  }
  assert.equal(r.calls.length,2);assert.deepEqual((await request(r.pp+'/state')).data.messages,[]);
});
test('rejects network/file paths, noncanonical or mislabeled data, wrong dimensions/paper/page and near-whole-page rectangles locally',async t=>{
  const r=await fixture(t);
  for(const overrides of [
    {dataUrl:'https://example.invalid/anything.jpg'},{dataUrl:'file:///private.jpg'},
    {dataUrl:'data:image/png;base64,AAAA'},{dataUrl:jpeg.replace('jpeg','png')},{dataUrl:png.replace('png','jpeg')},
    {dataUrl:jpeg+'\n'},{dataUrl:'data:image/jpeg;base64,'+'A'.repeat(4*1024*1024+100)},
    {width:3,height:8},{width:2401},{page:4},{rect:{x:0,y:0,w:1,h:1}},{file:'elsewhere'},
  ]){
    const out=await r.ask({figure:{...figure,...overrides}});
    assert.ok([400,413].includes(out.status));assert.match(out.data.code,/INVALID_FIGURE|FIGURE_TOO_LARGE/);
  }
  assert.equal((await r.ask({},r.base+'/api/papers/'+r.other.id)).data.code,'INVALID_FIGURE');
  assert.equal(r.calls.length,0);assert.deepEqual((await request(r.pp+'/state')).data.messages,[]);
  assert.equal(parseFigure({...figure,width:1,height:1,dataUrl:png}).dataUrl,png);
  assert.equal(parseFigure(figure).width,8);
});
test('after a confirmed multi-pass read with no relevant text notes, still sends the figure in the final synthesis only',async t=>{
  const rows=Array.from({length:8},(_,i)=>'Unrelated section '+i+' '+('other fields and notes. '.repeat(740)));
  const r=await fixture(t,'chat',rows);
  r.handler=body=>{
    const last=body.messages.at(-1);
    if(typeof last.content==='string'){
      assert.ok(Array.isArray(JSON.parse(last.content).evidence));assert.ok(!JSON.stringify(body).includes('data:image/'));
      return finalText(false,'[]');
    }
    assert.deepEqual(wire(body,false).evidence,[]);
    return finalText(false,'图中结构 [p.2]。');
  };
  const prompt=await r.ask({scope:'thorough'});
  assert.equal(prompt.status,409);assert.equal(prompt.data.code,'CONFIRM_FULL_READ');assert.equal(r.calls.length,0);
  const out=await r.ask({scope:'thorough',confirmRequests:prompt.data.requests});
  assert.equal(out.status,200);assert.equal(r.calls.length,prompt.data.requests);assert.match(out.data.answer,/\[p\.2\]/);
  assert.deepEqual(out.data.sources,[{kind:'figure',page:2,index:1}]);
});
