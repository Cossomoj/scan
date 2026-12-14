import {setTimeout as sleep} from 'node:timers/promises';

const temporaryStatuses = new Set([408, 429, 500, 502, 503, 504]);
const networkCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

export function retryAfterMs(value, now=Date.now()) {
  if (!value) return 0;
  const raw = value.trim();
  if (/^\d+$/.test(raw)) return Math.min(Number(raw)*1000, Number.MAX_SAFE_INTEGER);
  // Date.parse also accepts negative numbers and decimal strings as dates.
  const until = /^[A-Za-z]{3}, /.test(raw) ? Date.parse(raw) : NaN;
  return Number.isFinite(until) ? Math.max(0, until-now) : 0;
}

function isNetworkError(error) {
  const code = error?.cause?.code || error?.code;
  return networkCodes.has(code) || error?.name==='TimeoutError' ||
    (error instanceof TypeError && !error.cause && /^(?:fetch failed|network error|terminated)$/i.test(error.message));
}

export class ExternalError extends Error {
  constructor(status, retryAfter=0, uncertain=false) {
    super('Внешний сервис не подтвердил операцию.');
    this.status=status;
    this.retryAfter=retryAfter;
    this.uncertain=uncertain;
  }
}

// One instance per provider. The budget covers waiting, redirects and reading
// the response. Caller cancellation, validation errors and unsafe writes never replay.
export function createExternalRequest({fetcher=fetch, clock=Date.now, random=Math.random,
  wait=(ms,signal)=>sleep(ms,undefined,{signal})}={}) {
  let blockedUntil=0;
  return async function request(url, options={}, {
    timeoutMs=20000, attemptMs=10000, read=r=>r.json(), replayPost=false, waitForFile=false, redirectTo,
  }={}) {
    const {method='GET', signal:caller, body, headers}=options;
    const key=headers?.['Idempotence-Key'];
    const safe=method==='GET' || (method==='POST' && replayPost && typeof body==='string' &&
      typeof key==='string' && /^[!-~]{1,64}$/.test(key));
    const attempts=safe ? (waitForFile ? 4 : 3) : 1;
    const deadline=clock()+timeoutMs;
    let uncertain=false;
    for (let attempt=0;attempt<attempts;attempt++) {
      caller?.throwIfAborted();
      const now=clock();
      if (now<blockedUntil) throw new ExternalError(429,blockedUntil-now,uncertain);
      if (now>=deadline) throw new ExternalError(0,0,uncertain);
      const timer=AbortSignal.timeout(Math.min(attemptMs,deadline-now));
      const signal=caller ? AbortSignal.any([caller,timer]) : timer;
      let status=0, after=0, retry=false;
      try {
        let current=url;
        for (let redirects=0;;redirects++) {
          const response=await fetcher(current,{...options,signal,redirect:redirectTo?'manual':'error'});
          if (response.ok) {
            const result=await read(response);
            signal.throwIfAborted();
            return result;
          }
          status=response.status;
          after=retryAfterMs(response.headers?.get('retry-after'),clock());
          await response.body?.cancel().catch(()=>{});
          if (redirectTo && [301,302,303,307,308].includes(status) && redirects<3) {
            const location=response.headers.get('location');
            if (!location) break;
            current=redirectTo(location,current);
            continue;
          }
          retry=temporaryStatuses.has(status) || (status===404 && waitForFile);
          break;
        }
      } catch (error) {
        caller?.throwIfAborted();
        if (!timer.aborted && !isNetworkError(error)) throw error;
        status=0;
        retry=true;
      }
      uncertain ||= !status || status===408 || status>=500;
      const error=new ExternalError(status,after,uncertain);
      if (!retry) throw error;
      if (after) blockedUntil=Math.max(blockedUntil,clock()+after);
      if (attempt+1===attempts) throw error;
      const base=status===429 || status===404 ? 1000 : 300;
      const jitter=Math.floor(random()*Math.min(4000,base*2**attempt));
      const delay=after+jitter;
      if (delay>=deadline-clock()) throw error;
      await wait(delay,caller);
    }
  };
}
