import http from 'node:http';
import {mkdtemp, mkdir, readFile, rm, lstat, writeFile} from 'node:fs/promises';
import {crc32, inflateRawSync} from 'node:zlib';
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const MAX=50*1024*1024;
const MAX_ENTRY = 64*1024*1024;
const MAX_INFLATED = 150*1024*1024;
const OLE = Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]);

// Validate bounded OOXML packages in the isolated converter. No archive entry
// is written to disk and the declared sizes are checked against actual data.
function validatePackage(bytes,ext) {
  const end = bytes.length-22;
  if (end < 30 || bytes.readUInt32LE(0)!==0x04034b50 || bytes.readUInt32LE(end)!==0x06054b50 ||
      bytes.readUInt32LE(end+4) || bytes.readUInt16LE(end+20)) throw Error('zip');
  const count=bytes.readUInt16LE(end+10);
  let cursor=bytes.readUInt32LE(end+16),total=0;
  const directory=cursor;
  if (count < 3 || count > 4096 || count!==bytes.readUInt16LE(end+8) ||
      directory+bytes.readUInt32LE(end+12)!==end) throw Error('directory');
  const names=new Set();
  for(let i=0;i<count;i++){
    if(cursor+46>end || bytes.readUInt32LE(cursor)!==0x02014b50) throw Error('entry');
    const flags=bytes.readUInt16LE(cursor+8),method=bytes.readUInt16LE(cursor+10);
    const packed=bytes.readUInt32LE(cursor+20),size=bytes.readUInt32LE(cursor+24);
    const n=bytes.readUInt16LE(cursor+28),local=bytes.readUInt32LE(cursor+42);
    total+=size;
    if(flags&1 || (method!==0 && method!==8) || size>MAX_ENTRY || total>MAX_INFLATED ||
       n===0 || n>1024 || local+30>directory || bytes.readUInt32LE(local)!==0x04034b50 ||
       bytes.readUInt16LE(local+6)!==flags || bytes.readUInt16LE(local+8)!==method ||
       bytes.readUInt16LE(local+26)!==n) throw Error('limits');
    const name=bytes.toString('utf8',cursor+46,cursor+46+n);
    if (!name || names.has(name) || /(^\/|\\|\0|(?:^|\/)\.\.(?:\/|$)|(?:^|\/)(?:vbaproject\.bin|embeddings\/))/i.test(name) ||
        bytes.toString('utf8',local+30,local+30+n)!==name) throw Error('name');
    names.add(name);
    const start=local+30+n+bytes.readUInt16LE(local+28);
    if(start+packed>directory) throw Error('bounds');
    const compressed=bytes.subarray(start,start+packed);
    const raw=method===0 ? compressed : inflateRawSync(compressed,{maxOutputLength:Math.max(size,1)});
    if(raw.length!==size || crc32(raw)!==bytes.readUInt32LE(cursor+16)) throw Error('contents');
    cursor+=46+n+bytes.readUInt16LE(cursor+30)+bytes.readUInt16LE(cursor+32);
  }
  if(cursor!==end || !names.has('[Content_Types].xml') || !names.has('_rels/.rels') ||
     !names.has(ext==='docx'?'word/document.xml':'xl/workbook.xml')) throw Error('office');
}

export function validateOfficeDocument(bytes,ext) {
  if (bytes.length>MAX) throw Error('size');
  if (ext==='docx' || ext==='xlsx') return validatePackage(bytes,ext);
  if (!['doc','xls'].includes(ext) || bytes.length < 1024 || !bytes.subarray(0,8).equals(OLE) ||
      bytes.readUInt16LE(28)!==0xfffe || ![9,12].includes(bytes.readUInt16LE(30))) throw Error('ole');
  const sector = 2 ** bytes.readUInt16LE(30);
  if (bytes.length % sector || (1+bytes.readUInt32LE(48))*sector >= bytes.length) throw Error('directory');
  // OLE directory names are UTF-16LE. Reject encrypted and macro-bearing
  // legacy files before the office suite opens a disposable profile.
  const contains = name => bytes.includes(Buffer.from(name+'\0','utf16le'));
  if (contains('EncryptedPackage') || contains('VBA') ||
      !(ext==='doc' ? contains('WordDocument') : contains('Workbook') || contains('Book'))) throw Error('stream');
}

let busy=false;
const fail=(res,status,error)=>{if(!res.headersSent)res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify({error}));};
const server=http.createServer(async(req,res)=>{
  if (req.method==='GET' && req.url==='/health') return res.writeHead(200,{'content-type':'application/json'}).end('{"ok":true}');
  let url;
  try {url=new URL(req.url,'http://local')} catch {return fail(res,400,'Некорректный запрос.')}
  if(req.method!=='POST'||url.pathname!=='/convert')return fail(res,404,'Не найдено.');
  const ext=url.searchParams.get('type');
  if(!['doc','docx','xls','xlsx'].includes(ext))return fail(res,400,'Неподдерживаемый формат.');
  if(busy)return fail(res,503,'Сервис преобразования занят. Попробуйте ещё раз.');
  const length=Number(req.headers['content-length']);
  if(!Number.isSafeInteger(length)||length<1||length>MAX)return fail(res,413,'Файл слишком большой.');
  busy=true;let dir;
  try{
    const chunks=[];let size=0;
    for await(const chunk of req){size+=chunk.length;if(size>MAX)throw Error('size');chunks.push(chunk)}
    if(size!==length)throw Error('size');
    const contents=Buffer.concat(chunks);
    validateOfficeDocument(contents,ext);
    dir=await mkdtemp('/tmp/convert-');
    const profile=join(dir,'profile');await mkdir(join(profile,'user'),{recursive:true});
    // Disable macros in the disposable LibreOffice profile.
    await writeFile(join(profile,'user','registrymodifications.xcu'),`<?xml version="1.0" encoding="UTF-8"?><oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item></oor:items>`);
    const input=join(dir,`document.${ext}`);await writeFile(input,contents,{mode:0o600,flag:'wx'});
    if(res.destroyed)throw Error('closed');
    await new Promise((resolve,reject)=>{
      const child=spawn('soffice',[`-env:UserInstallation=${pathToFileURL(profile).href}`,'--headless','--nologo','--nodefault','--nofirststartwizard','--convert-to','pdf','--outdir',dir,input],{stdio:'ignore',detached:true,env:{PATH:process.env.PATH,LANG:'C.UTF-8',HOME:dir,TMPDIR:dir}});
      const stop=()=>{if(child.pid)try{process.kill(-child.pid,'SIGKILL')}catch{}};
      const timer=setTimeout(stop,45000);
      res.once('close',stop);
      child.once('error',reject);
      child.once('close',code=>{
        clearTimeout(timer);
        res.removeListener('close',stop);
        code===0?resolve():reject(Error('conversion'));
      });
    });
    const output=join(dir,'document.pdf'), info=await lstat(output);
    if(!info.isFile()||!info.size||info.size>MAX)throw Error('size');
    const pdf=await readFile(output);if(pdf.subarray(0,5).toString()!=='%PDF-')throw Error('format');
    res.writeHead(200,{'content-type':'application/pdf','content-length':pdf.length,'cache-control':'no-store'}).end(pdf);
  }catch{fail(res,400,'Не удалось преобразовать файл. Проверьте, что он не защищён паролем.')}
  finally{if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>{});busy=false}
});
server.headersTimeout=10000;
server.requestTimeout=15000;
server.setTimeout(60000);
if (import.meta.main) server.listen(3001,'0.0.0.0');
