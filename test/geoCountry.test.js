import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmdirSync, truncateSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openCountryFile} from '../server/geoCountry.js';

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'.geo-country-test-'));
  const path=join(dir,'country.bin');
  t.after(()=>{unlinkSync(path);rmdirSync(dir)});
  return bytes=>{
    writeFileSync(path,bytes);
    return path;
  };
}
const header=values=>Buffer.from(JSON.stringify({version:1,month:'2026-12',v4:0,v6:0,...values}).padEnd(128));
const range=(start,end,code)=>Buffer.concat([Buffer.from(start,'hex'),Buffer.from(end,'hex'),Buffer.from(code)]);
const file=(ipv4=[],ipv6=[])=>Buffer.concat([header({v4:ipv4.length,v6:ipv6.length}),...ipv4,...ipv6]);

test('country lookup handles inclusive endpoints, exact singletons, gaps and adjacent records in both tables',t=>{
  const save=fixture(t);
  const path=save(file([
    range('01010101','01010101','AU'),
    range('08080800','0808087f','US'),
    range('08080880','080808ff','ZZ'),
    range('b2130000','b213ffff','RU'),
  ],[
    range('20014860486000000000000000008888','20014860486000000000000000008888','DE'),
    range('260647000000000000000000ffffffff','26064700000000000000000100000001','GB'),
    range('2a00abcd000000000000000000000000','2a00abcdffffffffffffffffffffffff','RU'),
  ]));
  const db=openCountryFile(path);
  assert.equal(db.month,'2026-12');
  assert.equal(db.v4,4);
  assert.equal(db.v6,3);
  for(const [ip,expected] of [
    ['1.1.1.0','XX'],['1.1.1.1','AU'],['1.1.1.2','XX'],
    ['8.8.8.0','US'],['8.8.8.127','US'],['8.8.8.128','ZZ'],['8.8.8.255','ZZ'],['8.8.9.0','XX'],
    ['178.19.0.0','RU'],['178.19.255.255','RU'],['178.20.0.0','XX'],
    ['2001:4860:4860::8887','XX'],['2001:4860:4860::8888','DE'],['2001:4860:4860::8889','XX'],
    ['2606:4700::ffff:fffe','XX'],['2606:4700::ffff:ffff','GB'],['2606:4700::255.255.255.255','GB'],
    ['2606:4700::1:0:1','GB'],['2606:4700::1:0:2','XX'],['2A00:ABCD::','RU'],
    ['2a00:abcd:ffff:ffff:ffff:ffff:ffff:ffff','RU'],['2a00:abce::','XX'],
  ])assert.equal(db.lookup(ip),expected,ip);
  // Reloading a new file does not mutate the already validated table.
  const replacement=openCountryFile(save(file([range('01010101','01010101','FR')])));
  assert.equal(replacement.lookup('1.1.1.1'),'FR');
  assert.equal(replacement.lookup('2001:4860:4860::8888'),'XX');
  assert.equal(db.lookup('1.1.1.1'),'AU');
});

test('mapped IPv4 uses the IPv4 table, local and malformed addresses remain unknown even under catch-all rows',t=>{
  const save=fixture(t);
  const {lookup}=openCountryFile(save(file(
    [range('00000000','ffffffff','FR')],
    [range('00'.repeat(16),'ff'.repeat(16),'GB')],
  )));
  for(const ip of ['::ffff:8.8.8.8','::FFFF:0808:808','0:0:0:0:0:FFFF:8.8.8.8','0000:0000:0000:0000:0000:ffff:0808:0808',
    '172.15.255.255','172.32.0.0','100.63.255.255','100.128.0.0'])assert.equal(lookup(ip),'FR',ip);
  for(const ip of ['2001:4860:4860::8888','2606:4700:1:2:3:4:192.168.1.1'])assert.equal(lookup(ip),'GB',ip);
  for(const ip of [
    '0.0.0.0','10.1.1.2','100.64.0.0','100.127.255.255','127.0.0.1','169.254.1.2','172.16.0.1','172.31.255.255',
    '192.168.2.3','192.0.2.7','198.19.1.2','198.51.100.1','203.0.113.1','224.1.1.1','255.255.255.255',
    '::','::1','::ffff:127.0.0.1','::ffff:c0a8:101','::ffff:10.1.1.1','fe80::1','fc00::1','fd00::1','ff02::1',
    '2001:db8::1','2001:2::1','3fff:123::1','2001:4860::1%eth0','8.8.8.8:443','[2001:4860::1]',
    '010.00.01.02','1.2.3.400','1::2::3','bad','example.test',' 1.1.1.1','',null,undefined,123,{},[],
  ])assert.equal(lookup(ip),'XX',String(ip));
});

test('country file rejects malformed metadata, invalid sizes and unsupported versions',t=>{
  const save=fixture(t);
  const nonAscii=header({});
  nonAscii[90]=0xa0;
  for(const input of [
    Buffer.alloc(0),Buffer.alloc(127),Buffer.alloc(128,0x20),nonAscii,
    header({version:2}),header({month:'2026-00'}),header({month:'0000-11'}),header({month:'2026-13'}),
    header({month:'2026-1'}),header({month:202612}),header({v4:1}),header({v6:'0'}),
    header({v4:-1}),header({v6:0.5}),Buffer.concat([header({}),Buffer.from([1])]),
  ])assert.throws(()=>openCountryFile(save(input)),/Invalid country.bin/);
  const path=save(header({}));
  truncateSync(path,64*1024*1024+1);
  assert.throws(()=>openCountryFile(path),/file size/);
});

test('country file rejects invalid codes and all reversed, unsorted or overlapping ranges',t=>{
  const save=fixture(t);
  for (const width of [4,16]) {
    const addr=n=>n.toString(16).padStart(width*2,'0');
    const row=(a,b,code='RU')=>range(addr(a),addr(b),code);
    for (const records of [
      [row(3,2)],[row(1,3),row(3,4)],[row(2,5),row(0,1)],[row(0,7),row(2,4)],
      [row(1,1,'rU')],[row(1,1,'R0')],[row(1,1,Buffer.from([0xc1,0xc2]))],
    ])assert.throws(()=>openCountryFile(save(width===4?file(records):file([],records))),/Invalid country.bin/);
  }
});
