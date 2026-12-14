// Run from the project directory with "docker compose exec -T app node
// --input-type=module < ops/smokeWorkers.mjs". Uses only internal endpoints.
import assert from 'node:assert/strict';
import {crc32,deflateRawSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {createCanvas} from '@napi-rs/canvas';
import {PDFDocument} from 'pdf-lib';

function zip(entries) {
  const local=[],central=[];
  let offset=0;
  for (const [path,xml] of Object.entries(entries)) {
    const name=Buffer.from(path),raw=Buffer.from(xml),encoded=deflateRawSync(raw);
    const header=Buffer.alloc(30),entry=Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20,4);
    header.writeUInt16LE(8,8); header.writeUInt16LE(33,12);
    header.writeUInt32LE(crc32(raw),14); header.writeUInt32LE(encoded.length,18);
    header.writeUInt32LE(raw.length,22); header.writeUInt16LE(name.length,26);
    entry.writeUInt32LE(0x02014b50);entry.writeUInt16LE(20,4);
    header.copy(entry,6,4); entry.writeUInt32LE(offset,42);
    local.push(header,name,encoded); central.push(entry,name);
    offset+=header.length+name.length+encoded.length;
  }
  const index=Buffer.concat(central),end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(central.length/2,8);
  end.writeUInt16LE(central.length/2,10); end.writeUInt32LE(index.length,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,index,end]);
}

export function officeSample(format) {
  const schemas='http://schemas.openxmlformats.org/';
  const rel=schemas+'officeDocument/2006/relationships';
  const relationship=(type,target)=>`<Relationships xmlns="${schemas}package/2006/relationships"><Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`;
  const part=(name,type)=>`<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`;
  const word=format==='docx',main=word?'word/document.xml':'xl/workbook.xml';
  const spreadsheet=schemas+'spreadsheetml/2006/main';
  const types=word ? part(main,'wordprocessingml.document.main') :
      part(main,'spreadsheetml.sheet.main')+part('xl/worksheets/sheet1.xml','spreadsheetml.worksheet');
  const files={
    '[Content_Types].xml':`<Types xmlns="${schemas}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${types}</Types>`,
    '_rels/.rels':relationship('officeDocument',main)
  };
  if(word) files[main]=`<w:document xmlns:w="${schemas}wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Kontorka</w:t></w:r></w:p></w:body></w:document>`;
  else {
    files[main]=`<workbook xmlns="${spreadsheet}" xmlns:r="${rel}"><sheets><sheet name="Smoke" sheetId="1" r:id="rId1"/></sheets></workbook>`;
    files['xl/_rels/workbook.xml.rels']=relationship('worksheet','worksheets/sheet1.xml');
    files['xl/worksheets/sheet1.xml']=`<worksheet xmlns="${spreadsheet}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Kontorka</t></is></c></row></sheetData></worksheet>`;
  }
  return zip(files);
}

async function post(url,body,type) {
  const response=await fetch(url,{method:'POST',headers:{'Content-Type':type},body,redirect:'error',signal:AbortSignal.timeout(60000)});
  assert.equal(response.status,200,new URL(url).hostname+' returned '+response.status);
  return Buffer.from(await response.arrayBuffer());
}

if (import.meta.main) {
  const {exportServerDocument,validateServerPdf}=await import(pathToFileURL(resolve('server/exportDocument.js')));
  const worker={url:'http://pdf-worker:3002'};
  for (const ext of ['docx','xlsx']) {
    const pdf=await post('http://converter:3001/convert?type='+ext,officeSample(ext),'application/octet-stream');
    assert.equal(await validateServerPdf(pdf,worker),1);
    if(process.env.BILLING_ENABLED==='0' && process.env.APP_LISTEN_HOST==='kontorka-ingress'){
      const body=new FormData();
      body.append('file',new Blob([officeSample(ext)]),'example.'+ext);
      const response=await fetch('http://kontorka-ingress:3000/api/convert',{
        method:'POST',headers:{Origin:'https://kontorka-ingress:3000'},body,redirect:'error',signal:AbortSignal.timeout(90000)
      });
      assert.equal(response.status,200);
      assert.equal(response.headers.get('cache-control'),'no-store');
      assert.equal(await validateServerPdf(Buffer.from(await response.arrayBuffer()),worker),1);
    }
    console.log(ext+' -> PDF: OK');
  }
  const canvas=createCanvas(90,40),ctx=canvas.getContext('2d');
  ctx.fillStyle='white';ctx.fillRect(0,0,90,40);ctx.fillStyle='#182a7e';ctx.fillRect(10,18,65,3);
  const png=await post('http://signature-processor:8000/extract',canvas.toBuffer('image/png'),'image/png');
  const source=await PDFDocument.create();source.addPage([240,320]);
  const image={type:'image',image:'data:image/png;base64,'+png.toString('base64'),page:0,x:0.1,y:0.1,width:0.5,height:0.2};
  const text={type:'text',text:'Kontorka',page:0,x:0.2,y:0.5,width:0.5,height:0.1};
  const pdf=await exportServerDocument(await source.save(),[image,text],{0:{name:'gray',strength:'medium'}},worker);
  assert.equal(await validateServerPdf(pdf,worker),1);
  console.log('PNG -> filtered PDF with signature and text: OK');
}
