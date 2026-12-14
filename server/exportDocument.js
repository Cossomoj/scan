import {fork} from 'node:child_process';

export const MAX_PDF = 50 * 1024 * 1024;
export const MAX_METADATA = 4 * 1024 * 1024;
const MAX_RESULT = 64 * 1024 * 1024;
const error = () => Error('Не удалось обработать PDF. Проверьте документ и попробуйте ещё раз.');

function checkResult(result, validateOnly) {
  if (validateOnly) {
    if (!Number.isInteger(result) || result < 1 || result > 100) throw error();
  } else if (!(result instanceof Uint8Array) || result.length > MAX_RESULT ||
             Buffer.from(result.subarray(0,5)).toString() !== '%PDF-') throw error();
  return result;
}

// The API process never loads a PDF parser. The worker runs each task in a
// fresh process, so even synchronous decoders can be stopped on timeout.
export function runPdfJob(job, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve,reject) => {
    const child = fork(new URL('./pdfRender.js',import.meta.url),[],{
      serialization:'advanced',
      execArgv:['--max-old-space-size=320'],
      env:{PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, LANG:'C.UTF-8'},
      stdio:['ignore','ignore','ignore','ipc']
    });
    let result, stopped = false;
    const stop = () => {
      stopped = true;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(stop,60000);
    signal?.addEventListener('abort',stop,{once:true});
    child.once('error',stop);
    child.once('message',message => { result = message; });
    child.once('close',code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort',stop);
      if (stopped || code !== 0) return reject(error());
      try {resolve(checkResult(result,job.validateOnly))} catch {reject(error())}
    });
    child.send(job,err => { if (err) stop(); });
  });
}

async function submit(original,items,filters,validateOnly,{signal,url=process.env.PDF_WORKER_URL}={}) {
  if (!(original instanceof Uint8Array) || original.length > MAX_PDF ||
      Buffer.from(original.subarray(0,5)).toString() !== '%PDF-') throw error();
  if (!url) {
    if (process.env.NODE_ENV === 'production') throw error();
    return runPdfJob({original,items,filters,validateOnly},signal);
  }
  const form = new FormData();
  form.set('document',new Blob([original],{type:'application/pdf'}),'document.pdf');
  if (!validateOnly) {
    form.set('items',JSON.stringify(items));
    form.set('filters',JSON.stringify(filters));
  }
  const timeout = AbortSignal.timeout(70000);
  const response = await fetch(url + (validateOnly ? '/validate' : '/export'),{
    method:'POST',body:form,redirect:'error',signal:signal ? AbortSignal.any([signal,timeout]) : timeout
  });
  const length = Number(response.headers.get('content-length'));
  if (!response.ok || !Number.isSafeInteger(length) || length < 1 ||
      length > (validateOnly ? 3 : MAX_RESULT) || response.headers.has('content-encoding')) {
    await response.body?.cancel();
    if (response.status === 503) throw Object.assign(error(),{code:'PDF_WORKER_BUSY'});
    throw error();
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== length) throw error();
  return checkResult(validateOnly ? Number(bytes.toString()) : bytes, validateOnly);
}

export function exportServerDocument(original,items,filters={},options) {
  return submit(original,items,filters,false,options);
}
export function validateServerPdf(original,options) {
  return submit(original,[],{},true,options);
}
