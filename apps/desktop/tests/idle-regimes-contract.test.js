'use strict';
/**
 * F2 contract: the two pre-first-byte idle regimes are named and distinct.
 * Download (server GET): nextWithIdle arms BEFORE the first chunk -- silent
 * from byte zero dies by the named idle (EDLIDLE / sem progresso), 200ms window.
 * Upload (CfApiRemoteBridge tap): idle arms ONLY after sustained tap progress
 * (>=2 chunks, §16); silent pre-1st-chunk dies by the named total backstop
 * (armCap / limite total), never by idle. TEMP+fakes only.
 */
// F2 probe: download pre-1o byte -> EDLIDLE nomeado | upload pre-1o byte -> armCap nomeado.
// TEMP+fakes: loopback HTTP, IndexStore em TEMP, storage fake que nunca emite.
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), http=require('node:http'), os=require('node:os'), path=require('node:path');
const {Readable}=require('node:stream');
const WT=path.join(__dirname,'..');
const {DriveServer}=require(WT+'/src/webdav');
const {IndexStore}=require(WT+'/src/index-store');
const {CfApiRemoteBridge}=require(WT+'/src/cfapi/upload-bridge');

test('D: download silencioso desde byte zero morre por EDLIDLE nomeado (idleMs=200)', async (t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tv-f2-dl-'));
  const index=new IndexStore(path.join(dir,'i.json'));
  index.putFile('/never.bin',{size:1<<20,parts:[{msgId:9,size:1<<20}],fileId:'f1',wrappedKey:null,mtime:Date.now()});
  const storage={readRange:async function*(){ await new Promise(res=>setTimeout(res,60000)); yield Buffer.alloc(1024); }, async uploadFile(){return{msgId:5,size:1}}, async deleteMessages(){}};
  const logs=[]; let completed=0;
  const server=new DriveServer({index,storage,tmpDir:path.join(dir,'tmp'),token:'tok',downloadIdleTimeoutMs:200,getMasterKey:()=>Buffer.alloc(32,9),getVaultEpoch:()=>1,log:(...a)=>logs.push(a.join(' ')),onTransferComplete:()=>completed++});
  const port=await server.start(0);
  t.after(async()=>{ await server.close().catch(()=>{}); fs.rmSync(dir,{recursive:true,force:true}); });
  const t0=Date.now();
  const outcome=await new Promise((resolve)=>{
    const req=http.get({host:'127.0.0.1',port,path:'/never.bin',headers:{Authorization:'Bearer tok'}},(res)=>{
      let bytes=0; res.on('data',c=>bytes+=c.length);
      res.on('end',()=>resolve({kind:'end',status:res.statusCode,bytes,ms:Date.now()-t0}));
      res.on('aborted',()=>resolve({kind:'aborted',status:res.statusCode,bytes,ms:Date.now()-t0}));
      res.on('error',(e)=>resolve({kind:'res-error:'+e.code,status:res.statusCode,bytes,ms:Date.now()-t0}));
    });
    req.on('error',(e)=>resolve({kind:'req-error:'+(e.code||e.message),ms:Date.now()-t0}));
    setTimeout(()=>resolve({kind:'HANG>8000ms',ms:Date.now()-t0}),8000);
  });
  console.log('DL outcome:',JSON.stringify(outcome),'completed=',completed,'logs=',JSON.stringify(logs.slice(0,3)));
  assert.ok(outcome.ms<3000,`download pre-1o byte bounded (${outcome.ms}ms)`);
  assert.notEqual(outcome.kind,'end','nao completa');
  assert.equal(completed,0,'sem sucesso fantasma');
  const named=logs.join('\n')+(outcome.kind||'');
  assert.match(named,/EDLIDLE|sem progresso|idle timeout/i,'morte nomeada por idle, nao silenciosa');
});

test('U: upload silencioso pre-1o chunk morre por armCap nomeado (limite total), nao idle', async (t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tv-f2-up-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,'root'); fs.mkdirSync(root);
  const srv=http.createServer((req,res)=>{ req.on('data',()=>{}); req.on('end',()=>{res.writeHead(204);res.end();}); });
  await new Promise(r=>srv.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>{ srv.closeAllConnections(); srv.close(r); }));
  const base=`http://127.0.0.1:${srv.address().port}`;
  const bridge=new CfApiRemoteBridge({syncRootPath:root,baseUrl:base,token:'t',send:async()=>({ok:true}),log:()=>{},idleTimeoutMs:150,backstopMs:600});
  const silent=new Readable({read(){}}); silent._read=()=>{};
  const t0=Date.now();
  await assert.rejects(()=>bridge._send('PUT','/never-up.bin',{stream:silent,headers:{'Content-Length':'4096'},contentLength:4096}),
    (err)=>{ console.log('UP err:',err.message,'ms=',Date.now()-t0);
      assert.match(err.message,/limite total/,'armCap nomeado');
      assert.doesNotMatch(err.message,/sem progresso/,'nunca idle pre-1o chunk');
      return true; });
  assert.ok(Date.now()-t0<5000,'bounded pelo backstop curto injetado');
});
