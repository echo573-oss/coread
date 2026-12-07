import { createHash, randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import { getDb } from './db.mjs';
import { actor, READERS } from './identity.mjs';
import { setShelf } from './shelves.mjs';
import { addStudyEvent } from './study-journal.mjs';
import { articleUrl, fetchPublic } from './public-fetch.mjs';

export const SOURCE_COLUMNS='book_id kind source_url final_url author site added_by added_at snapshot_format snapshot version_of';
export const SOURCE_SCHEMA=`
  CREATE TABLE IF NOT EXISTS book_sources (
    book_id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('article','text')),
    source_url TEXT,
    final_url TEXT,
    author TEXT,
    site TEXT,
    added_by TEXT NOT NULL CHECK(added_by IN ('user','aion','connor')),
    added_at TEXT NOT NULL,
    snapshot_format TEXT NOT NULL CHECK(snapshot_format IN ('html-base64','text')),
    snapshot TEXT NOT NULL,
    version_of INTEGER
  );
`;
const invalid=(message,status=422)=>{throw Object.assign(new Error(message),{status});};
const staged=new Map();
const inFlight=new Set();

function clippedText(value,size,field) {
  if(value===undefined||value===null) return '';
  if(typeof value!=='string'||value.length>size)invalid(`${field}过长或格式不正确`);
  return value.trim();
}
function identity(){
  const reader=actor().reader;
  if(!READERS.includes(reader))invalid('没有独立阅读身份',403);
  return reader;
}
function imageType(bytes){
  if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'png';
  if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'jpg';
  if(/^GIF8[79]a$/.test(bytes.subarray(0,6).toString()))return 'gif';
  if(bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP')return 'webp';
  return null;
}
const norm=text=>text.replace(/[ \t\f\v]+/g,' ').replace(/ *\n */g,'\n').trim();

export async function extractArticle(response,{fetcher=fetchPublic,signal=AbortSignal.timeout(9000)}={}) {
  if(!/^text\/html\b/i.test(response.type))invalid('这个链接没有返回网页正文，可改为粘贴全文');
  const dom=new JSDOM(response.bytes,{url:response.url,contentType:response.type});
  try {
    const document=dom.window.document;
    if(document.querySelector('article [rel="next"],head [rel="next"],article [data-paywall],article .paywall') ||
       [...document.querySelectorAll('script[type="application/ld+json"]')].some(s=>/"isAccessibleForFree"\s*:\s*(?:false|"false")/i.test(s.textContent)))
      invalid('网页可能有付费墙或后续分页，请粘贴完整正文');
    document.querySelectorAll('script:not([type="application/ld+json"]),style,template,iframe,object,nav,aside[role="complementary"],form').forEach(node=>node.remove());
    const footnotes=[...document.querySelectorAll('[role="doc-endnotes"],.footnotes')];
    const declared=document.querySelector('article,[itemprop="articleBody"]');
    const intended=norm(declared?.textContent||'').replace(/\s/g,'');
    const parsed=new Readability(document,{maxElemsToParse:14000,keepClasses:true,serializer:node=>node}).parse();
    if(!parsed?.content || norm(parsed.textContent||'').length < (declared?70:140))
      invalid('没找到足够完整的正文，请粘贴全文');
    const got=norm(parsed.textContent).replace(/\s/g,'');
    if(intended.length>300 && got.length < intended.length*.76)
      invalid('提取后正文可能有缺段，请粘贴完整正文');
    for(const f of footnotes){
      if(f.id ? ![...parsed.content.querySelectorAll('[id]')].some(n=>n.id===f.id) : !parsed.content.textContent.includes(f.textContent.trim())) {
        const ids=[...f.querySelectorAll('[id]')].map(n=>n.id).concat(f.id||[]);
        if([...parsed.content.querySelectorAll('a[href*="#"]')].some(a=>ids.includes(a.getAttribute('href').split('#').at(-1))))
          parsed.content.append(f.cloneNode(true));
      }
    }
    const tokens=[];
    const parts=[];
    const flush=()=>{const text=norm(parts.join(''));parts.length=0;if(text)tokens.push({text});};
    const block=/^(P|DIV|ARTICLE|SECTION|FIGURE|FIGCAPTION|LI|BLOCKQUOTE|PRE|H[1-6]|DT|DD|TR)$/;
    function visit(node,context={quote:false}) {
      if(node.nodeType===3){parts.push(node.nodeValue);return;}
      if(node.nodeType!==1)return;
      const tag=node.tagName;
      if(['SCRIPT','STYLE','IFRAME','TEMPLATE','FORM','NAV','SVG','VIDEO','BUTTON'].includes(tag))return;
      if(tag==='BR'){parts.push('\n');return;}
      if(tag==='IMG'){
        flush();
        tokens.push({src:node.getAttribute('src')||node.getAttribute('data-src'),
          alt:norm(node.getAttribute('alt')||'').slice(0,200)});
        return;
      }
      if(block.test(tag))flush();
      if(/^H[1-6]$/.test(tag))parts.push('#'.repeat(Number(tag[1]))+' ');
      if(tag==='LI'){
        const parent=node.parentElement;
        const i=parent?[...parent.children].filter(n=>n.tagName==='LI').indexOf(node):0;
        parts.push(parent?.tagName==='OL'?`${(Number(parent.getAttribute('start'))||1)+i}. `:'• ');
      }
      const quote=context.quote||tag==='BLOCKQUOTE';
      if(quote && (tag==='P'||tag==='BLOCKQUOTE'&&!node.querySelector('p')))parts.push('> ');
      for(const child of node.childNodes)visit(child,{quote});
      if(tag==='TD'||tag==='TH')parts.push(' ｜ ');
      if(block.test(tag))flush();
    }
    visit(parsed.content);flush();
    const images=new Map(), warnings=[];
    let attempted=0, imageBytes=0;
    const paras=[];
    for(const token of tokens){
      if('text' in token){paras.push(token.text);continue;}
      let image=null;
      if(token.src && attempted++<12 && imageBytes<7_000_000){
        try{
          const imageUrl=new URL(token.src,response.url);
          const result=await fetcher(imageUrl.href,Math.min(1_500_000,7_000_000-imageBytes),signal);
          const ext=imageType(result.bytes);
          if(ext && /^image\//i.test(result.type)) {
            image=createHash('sha256').update(result.bytes).digest('hex').slice(0,24)+'.'+ext;
            if(!images.has(image)){images.set(image,result.bytes);imageBytes+=result.bytes.length;}
          }
        }catch{}
      }
      if(image) paras.push(`[IMG:${image}]`);
      else {paras.push(token.alt?`[图片未保存：${token.alt}]`:'[图片未保存]');warnings.push('有正文图片无法存到本地');}
    }
    if(paras.length<1||paras.join('').length>800_000)invalid('正文为空或过长，请核对后分篇粘贴');
    return {title:norm(parsed.title||'').slice(0,200),author:norm(parsed.byline||'').slice(0,120),
      site:norm(parsed.siteName||'').slice(0,120),paras,images,warnings:[...new Set(warnings)]};
  } finally {dom.window.close();}
}

export async function prepareClip(input,{fetcher=fetchPublic}={}) {
  const reader=identity();
  if(!input||!['article','text'].includes(input.kind))invalid('请选择文章链接或粘贴长文');
  const source=clippedText(input.source_url,3000,'链接');
  const title=clippedText(input.title,200,'标题');
  const reason=clippedText(input.reason,300,'收藏理由');
  const author=clippedText(input.author,120,'作者');
  if(source)articleUrl(source);
  if(inFlight.has(reader))invalid('上一篇剪藏还在处理',429);
  inFlight.add(reader);
  try {
    let draft;
    if(input.kind==='text') {
      if(typeof input.content!=='string'||!input.content.trim()||input.content.length>800_000)invalid('请粘贴完整正文（最多 80 万字）');
      const paras=input.content.replace(/\r\n?/g,'\n').split(/\n\s*\n|\n(?=#{1,6} )/).filter(t=>t.trim());
      draft={title:title||'未题名手稿',author,site:'',paras,images:new Map(),snapshot:input.content,snapshot_format:'text',warnings:[]};
    }else{
      if(!source)invalid('请输入文章链接');
      const signal=AbortSignal.timeout(11000);
      let fetched;
      try { fetched=await fetcher(source,2_000_000,signal); }
      catch(e) {invalid(e.status ? e.message : '网页暂时无法读取，请粘贴完整正文');}
      const content=await extractArticle(fetched,{fetcher,signal});
      draft={...content,title:title||content.title||new URL(fetched.url).hostname,author:author||content.author,
        final_url:fetched.url,snapshot:Buffer.from(fetched.bytes).toString('base64'),snapshot_format:'html-base64'};
    }
    const now=Date.now();
    for(const [key,item] of staged)if(item.expires<=now||item.reader===reader)staged.delete(key);
    const token=randomUUID();
    staged.set(token,{...draft,reader,kind:input.kind,source_url:source||null,reason:reason||null,expires:now+15*60000});
    const text=draft.paras.filter(p=>!p.startsWith('[IMG:'));
    return {token,title:draft.title,author:draft.author,site:draft.site,source_url:source||null,
      paragraphs:draft.paras.length,images:draft.images.size,warnings:draft.warnings,excerpt:text.join('\n\n').slice(0,1600),
      ending:text.at(-1)?.slice(-420)||''};
  } finally {inFlight.delete(reader);}
}

export function saveClip(token) {
  const reader=identity();
  const draft=staged.get(token);
  if(!draft||draft.reader!==reader||draft.expires<Date.now())invalid('这份预览已失效，请重新打开文章',409);
  const db=getDb();
  try {
    const result=db.transaction(()=>{
      const existing=draft.source_url?db.prepare('SELECT book_id FROM book_sources WHERE source_url=? ORDER BY book_id DESC LIMIT 1').get(draft.source_url):null;
      const bookId=Number(db.prepare('INSERT INTO books(title,total_paragraphs) VALUES(?,?)').run(draft.title,draft.paras.length).lastInsertRowid);
      const addedAt=new Date().toISOString();
      db.prepare(`INSERT INTO book_sources (${SOURCE_COLUMNS.split(' ').join(',')}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(bookId,draft.kind,draft.source_url,draft.final_url||null,draft.author||null,draft.site||null,reader,addedAt,draft.snapshot_format,draft.snapshot,existing?.book_id??null);
      const addParagraph=db.prepare('INSERT INTO book_paragraphs(book_id,idx,content) VALUES(?,?,?)');
      draft.paras.forEach((text,idx)=>addParagraph.run(bookId,idx,text));
      const addImage=db.prepare('INSERT INTO backup_assets (book_id,name,data) VALUES(?,?,?)');
      for(const [name,bytes] of draft.images)addImage.run(bookId,name,bytes);
      setShelf(db,bookId,reader,true);
      addStudyEvent(db,bookId,reader,'saved',{reason:draft.reason});
      return {ok:true,book_id:bookId};
    }).immediate();
    staged.delete(token);
    return result;
  }finally{db.close();}
}
