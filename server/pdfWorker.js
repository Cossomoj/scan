import {createServer} from 'node:http';
import express from 'express';
import multer from 'multer';
import {runPdfJob,MAX_PDF,MAX_METADATA} from './exportDocument.js';

const app = express();
app.disable('x-powered-by');
app.use((_req,res,next) => { res.set('Cache-Control','no-store'); next(); });
app.get('/health',(_req,res) => res.json({ok:true}));
const upload = multer({
  storage:multer.memoryStorage(),
  limits:{files:1,fields:2,fieldSize:MAX_METADATA,fileSize:MAX_PDF+1,parts:4}
}).single('document');
let busy = false;

app.post(['/export','/validate'],async (req,res) => {
  if (busy) return res.sendStatus(503);
  const length = Number(req.get('Content-Length'));
  if (!Number.isSafeInteger(length) || length < 1 || length > MAX_PDF + 2*MAX_METADATA + 4096) return res.sendStatus(413);
  if (!req.is('multipart/form-data')) return res.sendStatus(415);
  busy = true;
  const controller = new AbortController();
  res.once('close',() => controller.abort());
  try {
    await new Promise((resolve,reject) => upload(req,res,err => err ? reject(err) : resolve()));
    const validateOnly = req.path === '/validate';
    if (!req.file || req.file.size > MAX_PDF || req.file.buffer.subarray(0,5).toString() !== '%PDF-') return res.sendStatus(400);
    const items = validateOnly ? [] : JSON.parse(req.body.items);
    const filters = validateOnly ? {} : JSON.parse(req.body.filters);
    const result = await runPdfJob({original:req.file.buffer,items,filters,validateOnly},controller.signal);
    if (validateOnly) return res.type('text/plain').send(String(result));
    res.type('application/pdf').send(Buffer.from(result.buffer,result.byteOffset,result.byteLength));
  } catch {
    if (!res.destroyed && !res.headersSent) res.sendStatus(400);
  } finally { busy = false; }
});

export const server = createServer({
  headersTimeout:10000,
  requestTimeout:15000
},app);
server.setTimeout(75000);
if (import.meta.main) server.listen(3002,'0.0.0.0');
