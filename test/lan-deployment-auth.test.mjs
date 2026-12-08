import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { request as http } from 'node:http';
import { startServer } from '../server.mjs';
import { passwordHash } from '../lib/auth.mjs';

test('configured LAN login retains host-bound cookie and CSRF checks without changing public HTTPS',async t=>{
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'coread-lan-auth-'));
  const lan=new URL('http://coread-lan.test:8787'),publicUrl='https://reading.example.test';
  const password='isolated fixture only';
  const instance=await startServer({port:0,publicUrl,lanOrigins:[lan.origin],passwordDigest:await passwordHash(password),dbPath:path.join(data,'library.db')});
  t.after(async()=>{instance.server.closeAllConnections();await new Promise(resolve=>instance.server.close(resolve));fs.rmSync(data,{recursive:true,force:true});});
  const port=instance.server.address().port;
  const call=(resource,method='GET',headers={},body)=>new Promise((resolve,reject)=>{
    const req=http({hostname:'127.0.0.1',port,path:resource,method,
      headers:{...(body?{'Content-Type':'application/json'}:{}),...headers}},res=>{
      const parts=[];res.on('data',c=>parts.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,
        text:Buffer.concat(parts).toString()}));
    });
    req.on('error',reject);req.end(body&&JSON.stringify(body));
  });
  const allow={Host:lan.host,Origin:lan.origin,'Sec-Fetch-Site':'same-origin'};
  const login=await call('/auth/login','POST',allow,{password});
  assert.equal(login.status,200);
  const raw=login.headers['set-cookie'][0];
  assert.match(raw,/^coread-session=.*HttpOnly; SameSite=Lax/);
  assert.doesNotMatch(raw,/Secure/);
  const cookie=raw.split(';')[0];
  const session=JSON.parse((await call('/auth/session','GET',{Host:lan.host,Cookie:cookie})).text);
  assert.ok(session.authenticated);
  assert.equal((await call('/v1/books','GET',{Host:'reading.example.test',Cookie:cookie})).status,401);
  assert.equal((await call('/v1/settings','PATCH',{...allow,Cookie:cookie},{human:'知',ai:'岚'})).status,403);
  assert.equal((await call('/v1/settings','PATCH',{...allow,Cookie:cookie,'X-CSRF-Token':session.csrf},{human:'知',ai:'岚'})).status,200);
  assert.equal((await call('/auth/login','POST',{...allow,Host:'reading.example.test'},{password})).status,403);
  assert.equal((await call('/auth/login','POST',{...allow,'Sec-Fetch-Site':'cross-site'},{password})).status,401);
  const publicLogin=await call('/auth/login','POST',{Host:'reading.example.test',Origin:publicUrl},{password});
  assert.equal(publicLogin.status,200);
  assert.match(publicLogin.headers['set-cookie'][0],/^__Host-coread-session=.*; Secure$/);
});
