import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';

const fail=message=>Object.assign(new Error(message),{status:422});
export function articleUrl(value) {
  if(typeof value!=='string'||value.length>3000) throw fail('原链接无效');
  let url;
  try{url=new URL(value.trim());}catch{throw fail('请输入完整的网页链接');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.port)
    throw fail('只接受不带登录凭据的公开网页链接');
  return url;
}

export function publicAddress(address) {
  try {
    const ip=ipaddr.process(address);
    return ip.range()==='unicast';
  }catch{return false;}
}

async function fetchOne(url,limit,signal) {
  const hostname=url.hostname.replace(/^\[|\]$/g,'');
  if(!hostname.includes('.')&&!hostname.includes(':')) throw fail('只允许从公网获取内容');
  const addresses=await lookup(hostname,{all:true});
  if(!addresses.length||addresses.some(a=>!publicAddress(a.address)))throw fail('只允许从公网获取内容');
  const {address,family}=addresses[0];
  return new Promise((resolve,reject)=>{
    // 锁定已校验的地址；TLS 仍按原域名校验证书。重定向和图片走同一条边界。
    const req=(url.protocol==='https:'?https:http).get(url,{
      signal,agent:false,family,autoSelectFamily:false,lookup:(_host,_opts,cb)=>cb(null,address,family),
      headers:{'User-Agent':'COREAD Article Reader','Accept-Encoding':'identity'},
    },res=>{
      res.on('error',reject);
      if([301,302,303,307,308].includes(res.statusCode) && res.headers.location){
        resolve({redirect:res.headers.location});res.destroy();return;
      }
      if(res.statusCode!==200 || (res.headers['content-encoding'] && res.headers['content-encoding']!=='identity')) {
        reject(fail('网页未返回可读取的正文'));res.destroy();return;
      }
      if(Number(res.headers['content-length'])>limit){reject(fail('内容过大'));res.destroy();return;}
      const chunks=[];let size=0;
      res.on('data',b=>{
        size+=b.length;
        if(size>limit){ reject(fail('内容过大'));res.destroy(); } else chunks.push(b);
      });
      res.on('end',()=>resolve({bytes:Buffer.concat(chunks),type:String(res.headers['content-type']||''),url:url.href}));
    });
    req.on('error',reject);
  });
}

export async function fetchPublic(value,limit=2_000_000,signal=AbortSignal.timeout(8000)) {
  let url=articleUrl(value);
  for(let i=0;i<5;i++){
    signal.throwIfAborted();
    const result=await fetchOne(url,limit,signal);
    if(!result.redirect)return result;
    url=articleUrl(new URL(result.redirect,url).href);
  }
  throw fail('网页跳转过多');
}
