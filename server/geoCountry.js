import {closeSync, constants, fstatSync, openSync, readSync} from 'node:fs';
import {isIP} from 'node:net';

const HEADER=128;
const MAX_FILE=64*1024*1024;
const UNKNOWN='XX';

function invalid(reason) {
  throw new Error('Invalid country.bin: '+reason);
}

function readTable(path) {
  const fd=openSync(path,constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    if (!stat.isFile() || stat.size<HEADER || stat.size>MAX_FILE) invalid('file size or type');
    // Use one bounded allocation, even if the updater replaces the file during a read.
    const table=Buffer.allocUnsafeSlow(stat.size);
    for (let offset=0;offset<table.length;) {
      const count=readSync(fd,table,offset,table.length-offset);
      if (!count) invalid('truncated table');
      offset+=count;
    }
    if (fstatSync(fd).size!==stat.size) invalid('file changed during read');
    return table;
  } finally { closeSync(fd); }
}

// Big-endian words preserve address order. Do not materialize ranges or BigInts.
function compare(a,i,b,j,width) {
  for (let k=0;k<width;k+=4) {
    const diff=a.readUInt32BE(i+k)-b.readUInt32BE(j+k);
    if (diff) return diff;
  }
  return 0;
}

function validate(table,offset,count,width) {
  const size=2*width+2;
  for (let i=0;i<count;i++,offset+=size) {
    if (compare(table,offset,table,offset+width,width)>0) invalid('reversed range');
    if (i && compare(table,offset-width-2,table,offset,width)>=0) invalid('unordered or overlapping ranges');
    const a=table[offset+2*width], b=table[offset+2*width+1];
    if (a<65 || a>90 || b<65 || b>90) invalid('country code');
  }
}

function search(table,offset,count,ip) {
  const width=ip.length;
  let low=0,high=count-1;
  while (low<=high) {
    const mid=(low+high)>>>1;
    const start=offset+mid*(2*width+2);
    if (compare(ip,0,table,start,width)<0) high=mid-1;
    else if (compare(ip,0,table,start+width,width)>0) low=mid+1;
    else return String.fromCharCode(table[start+2*width],table[start+2*width+1]);
  }
  return UNKNOWN;
}

function address(ip) {
  if (typeof ip!=='string' || ip.length>45 || ip.includes('%')) return null;
  const family=isIP(ip);
  if (!family) return null;
  if (family===4) return Buffer.from(ip.split('.').map(Number));
  const bytes=Buffer.alloc(16);
  let end=16;
  if (ip.includes('.')) {
    const pos=ip.lastIndexOf(':')+1;
    bytes.set(ip.slice(pos).split('.').map(Number),12);
    ip=ip.slice(0,pos);
    if (!ip.endsWith('::')) ip=ip.slice(0,-1);
    end=12;
  }
  const [head,tail]=ip.split('::');
  if (head) {
    let start=0;
    for (const word of head.split(':')) {
      bytes.writeUInt16BE(parseInt(word,16),start);
      start+=2;
    }
  }
  if (tail) {
    const words=tail.split(':');
    for (let i=words.length-1;i>=0;i--) {
      end-=2;
      bytes.writeUInt16BE(parseInt(words[i],16),end);
    }
  }
  if (!bytes.readUInt32BE(0) && !bytes.readUInt32BE(4) && bytes.readUInt32BE(8)===0xffff) {
    return bytes.subarray(12);
  }
  return bytes;
}

function publicAddress(bytes) {
  const [a,b,c,d]=bytes;
  if (bytes.length===4) {
    // Exclude private, shared, loopback, link-local, test and multicast space.
    return !(a===0 || a===10 || a===127 || a>=224 ||
      (a===100 && b>=64 && b<=127) || (a===169 && b===254) ||
      (a===172 && b>=16 && b<=31) || (a===192 && b===168) ||
      (a===192 && b===0 && (c===2 || (c===0 && d!==9 && d!==10))) ||
      (a===198 && (b===18 || b===19 || (b===51 && c===100))) ||
      (a===203 && b===0 && c===113));
  }
  // Global unicast only, excluding documentation and benchmarking prefixes.
  return (a&0xe0)===0x20 &&
    !(a===0x20 && b===1 && ((c===0x0d && d===0xb8) || (!c && d===2 && !bytes[4] && !bytes[5]))) &&
    !(a===0x3f && b===0xff && (c&0xf0)===0);
}

export function openCountryFile(path) {
  const table=readTable(path);
  const header=table.toString('latin1',0,HEADER);
  if (!/^[\x20-\x7e]+$/.test(header)) invalid('ASCII header');
  let metadata;
  try { metadata=JSON.parse(header); } catch { invalid('JSON header'); }
  const {version,month,v4,v6}=metadata ?? {};
  const validCount=n=>Number.isSafeInteger(n) && n>=0;
  if (version!==1 || typeof month!=='string' || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month) ||
      !validCount(v4) || !validCount(v6) || HEADER+10*v4+34*v6!==table.length) invalid('metadata');
  const v6Start=HEADER+10*v4;
  validate(table,HEADER,v4,4);
  validate(table,v6Start,v6,16);
  return {
    month,v4,v6,
    lookup(ip) {
      const bytes=address(ip);
      if (!bytes || !publicAddress(bytes)) return UNKNOWN;
      return bytes.length===4 ? search(table,HEADER,v4,bytes) : search(table,v6Start,v6,bytes);
    },
  };
}
