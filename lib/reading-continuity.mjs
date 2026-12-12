import { randomUUID, createHash } from 'node:crypto';
import { actor, READERS, requireHuman } from './identity.mjs';
import { readRoomLock } from './room.mjs';
import { onShelf } from './shelves.mjs';
import { getDb } from './db.mjs';
import { getBookmark, recordReadingTurn, recordReadRanges } from './reader-state.mjs';
import { createComment } from './comments.mjs';
import { installVisibleViews } from './privacy-schema.mjs';

const boundary = /^(?:#+\s*|第[\d一二三四五六七八九十百千万零〇]+[部篇节章回卷]|chapter\s+\d|序章|尾声|后记|[＊*—-]{3,}$)/i;
const fail = (message='参数不正确',status=400) => {throw Object.assign(Error(message),{status});};
const uint = x => Number.isSafeInteger(x) && x>=0;
const valid = (s,i) => uint(i) && i<=s.length && !(i && /[\uD800-\uDBFF]/.test(s[i-1]) && /[\uDC00-\uDFFF]/.test(s[i]));
const asText = (s,n) => typeof s==='string' && s.trim() && s.length<=n ? s.trim() : fail();
function bookFor(db,id,reader,edition) {
  if(!uint(id) || !READERS.includes(reader) || !onShelf(db,id,reader)) fail('请先加入自己的书架',403);
  const book=db.prepare('SELECT b.id,b.title,e.edition,e.external_ok FROM books b JOIN book_editions e ON e.book_id=b.id WHERE b.id=?').get(id);
  if(!book || (edition!==undefined && edition!==book.edition)) fail('正文版本已改变',409);
  return book;
}

function cut(s,budget) {
  if(s.length<=budget)return s.length;
  const end=Math.max(...['。','？','！','\n','；','. '].map(mark=>s.lastIndexOf(mark,budget-1)+1));
  if(end>budget*.65)return end;
  return valid(s,budget)?budget:budget===1?2:budget-1;
}
function passage(db,book,args) {
  const pos=args.paragraph_idx===undefined ? getBookmark(actor().reader,book.id) : args;
  const start=pos?.paragraph_idx??0, offset=pos?.paragraph_offset??0;
  let budget=args.chars??3000;
  if(!uint(budget)||budget<1||budget>8000||!uint(start))fail();
  const fragments=[];
  let next=null, first=true;
  for(const {idx,content} of db.prepare('SELECT idx,content FROM book_paragraphs WHERE book_id=? AND idx>=? ORDER BY idx').iterate(book.id,start)) {
    const lo=first?offset:0;
    if((first && pos && start!==idx)||!valid(content,lo))fail();
    first=false;
    if(lo===content.length)continue;
    if(fragments.length && (budget<=0 || fragments.length>=120 || boundary.test(content.trim()))) {
      next={paragraph_idx:idx,paragraph_offset:lo};break;
    }
    const end=lo+cut(content.slice(lo),budget);
    if(end>lo)fragments.push({paragraph_idx:idx,start_offset:lo,end_offset:end,content:content.slice(lo,end)});
    budget-=end-lo;
    if(end<content.length){next={paragraph_idx:idx,paragraph_offset:end};break;}
  }
  if(first&&pos)fail();
  return {book:book.title,edition:book.edition,fragments,next};
}

// 仅载入本人已确认的离散片段。后续的检索、版本、原文举证和任务共用同一覆盖判定。
function coverage(db,id,reader) {
  const rows=db.prepare(`SELECT p.idx,p.content,r.start_offset lo,r.end_offset hi FROM reader_read_ranges r
    JOIN book_paragraphs p ON p.book_id=r.book_id AND p.idx=r.paragraph_idx
    WHERE r.book_id=? AND r.reader=? ORDER BY p.idx,lo`).all(id,reader);
  const byIdx=new Map();
  for(const row of rows) {
    if(!byIdx.has(row.idx))byIdx.set(row.idx,[]);
    byIdx.get(row.idx).push(row);
  }
  return {rows,byIdx,has:span=>Array.isArray(span)&&span.length>0&&span.every(([i,l,h])=>
    uint(i)&&uint(l)&&uint(h)&&h>l&&byIdx.get(i)?.some(r=>r.lo<=l&&r.hi>=h)),
    source:span=>span.map(([i,l,h])=>({paragraph_idx:i,start_offset:l,end_offset:h,content:byIdx.get(i)[0].content.slice(l,h)}))};
}
function overlaps(a,b){
  return a.some(([i,l,h])=>b.some(([j,x,y])=>i===j&&l<y&&x<h));
}
// 更晚的相交修正使旧版本待复核；只返回标记，不返回不可见修正。
function visible(db,id,views,history=false,includePending=false) {
  const fixes=db.prepare('SELECT id,span FROM book_recaps WHERE book_id=? AND editor IS NOT NULL').all(id)
    .map(r=>({...r,span:JSON.parse(r.span)}));
  return db.prepare('SELECT * FROM book_recaps WHERE book_id=?'+(history?'':' AND active=1')).all(id)
    .map(r=>({...r,span:JSON.parse(r.span)})).filter(r=>views.every(v=>v.has(r.span)))
    .map(r=>({...r,pending:fixes.some(f=>f.id>r.id&&overlaps(f.span,r.span))}))
    .filter(r=>history||includePending||!r.pending)
    .sort((a,b)=>a.span[0][0]-b.span[0][0]||a.span[0][1]-b.span[0][1]);
}
function latest(db,id,reader) {
  return db.prepare('SELECT id,content FROM reader_threads WHERE book_id=? AND reader=? ORDER BY id DESC LIMIT 1').get(id,reader)??{id:0,content:''};
}
function thread(db,id,reader,args) {
  const current=latest(db,id,reader);
  const action=args.action;
  const prior=()=>db.prepare('SELECT content FROM reader_threads WHERE book_id=? AND reader=? AND id=?').get(id,reader,args.version??-1)??fail('找不到这道折痕',404);
  if(action==='history')return {versions:db.prepare('SELECT id,created_at,substr(content,1,70) preview FROM reader_threads WHERE book_id=? AND reader=? AND id<? ORDER BY id DESC LIMIT 30')
    .all(id,reader,args.before??current.id)};
  if(action==='get')return args.version?{id:args.version,...prior()}:current;
  if(action==='delete'){
    if(current.id===args.version)fail('不能删除当前版本');
    prior();
    db.prepare('DELETE FROM reader_threads WHERE book_id=? AND reader=? AND id=?').run(id,reader,args.version);
    return {ok:true};
  }
  if(args.base!==current.id)fail('脉络已更新，请重新打开',409);
  const content=action==='restore'?prior().content:args.content;
  if(!['save','restore'].includes(action)||typeof content!=='string'||content.length>6000)fail();
  if(content!==current.content)db.prepare('INSERT INTO reader_threads(book_id,reader,content) VALUES(?,?,?)').run(id,reader,content);
  return {id:latest(db,id,reader).id,ok:true};
}

function saveRecap(db,id,span,{detail,brief,evidence,model},editor=null) {
  detail=asText(detail,16000);brief=asText(brief,400);evidence=asText(evidence,400);
  const key=JSON.stringify(span);
  const previous=db.prepare('SELECT id,editor FROM book_recaps WHERE book_id=? AND span=? AND active=1').get(id,key);
  const pending=previous&&db.prepare('SELECT span FROM book_recaps WHERE book_id=? AND editor IS NOT NULL AND id>?')
    .all(id,previous.id).some(r=>overlaps(span,JSON.parse(r.span)));
  const active=Number(Boolean(editor || (!previous?.editor&&!pending)));
  if(active&&previous)db.prepare('UPDATE book_recaps SET active=0 WHERE id=?').run(previous.id);
  const result=db.prepare(`INSERT INTO book_recaps(book_id,span,detail,brief,evidence,model,editor,active)
    VALUES(?,?,?,?,?,?,?,?)`).run(id,key,detail,brief,evidence,editor?null:asText(model,200),editor,active);
  return {ok:true,id:result.lastInsertRowid,active:!!active};
}
function recapAction(db,book,reader,view,args) {
  const id=book.id;
  const all=visible(db,id,[view],true), row=all.find(r=>r.id===args.recap_id);
  if(!row)fail('该版本不在你的已读范围内',403);
  const span=row.span, source=view.source(span);
  const versions=all.filter(r=>JSON.stringify(r.span)===JSON.stringify(span));
  if(args.action==='history'){
    const corrections=all.filter(r=>r.active&&r.editor&&!r.pending&&r.id!==row.id&&overlaps(r.span,span))
      .map(({brief,evidence})=>({brief,evidence}));
    return {versions:versions.reverse(),source,corrections};
  }
  if(args.action==='regenerate'){
    if(!book.external_ok)fail('本书未允许辅助整理',403);
    db.prepare('INSERT OR IGNORE INTO recap_queue(book_id,reader,request) VALUES(?,?,?)').run(id,reader,row.id);
    return {queued:true};
  }
  if(args.action!=='correct'||!row.active)fail('前情已更新，请重新打开',409);
  if(!source.some(p=>p.content.includes(asText(args.evidence,400))))fail('请提供这一段内的原文短引');
  return saveRecap(db,id,span,args,reader);
}
function requestMissing(db,book,reader) {
  if(book.external_ok)db.prepare('INSERT OR IGNORE INTO recap_queue(book_id,reader,request) VALUES(?,?,-1)').run(book.id,reader);
}
// 长书取分布在全书各处的完整短述，省略处明确标示，不截断句子或推断空缺。
function compactOverview(rows) {
  const selected=[];
  const total=rows.reduce((n,r)=>n+r.brief.length+1,0);
  const count=Math.min(rows.length,Math.max(2,Math.floor(1050*rows.length/Math.max(total,1))));
  let previous=-1;
  for(let i=0;i<count;i++){
    const index=count===1?0:Math.round(i*(rows.length-1)/(count-1));
    if(index>previous+1)selected.push('…');
    selected.push(rows[index].brief);
    previous=index;
  }
  return selected.join('\n');
}
function dependency(book,view,rows){
  return createHash('sha256').update(JSON.stringify([book.edition,view.rows.map(r=>[r.idx,r.lo,r.hi]),
    rows.map(r=>[r.id,r.span,r.pending])])).digest('hex');
}
function deepReview(db,book,reader,view,rows){
  const signature=dependency(book,view,rows);
  const stored=db.prepare('SELECT content FROM deep_cache WHERE book_id=? AND reader=? AND signature=?').get(book.id,reader,signature);
  if(stored)return {deep:stored.content};
  if(!book.external_ok)return {notice:'本书未允许辅助整理，仍可快速回顾。'};
  if(!rows.some(r=>!r.pending))return {notice:'还没有可用的篇章前情。'};
  db.prepare(`INSERT INTO recap_queue(book_id,reader,request,span) VALUES(?,?,-2,?)
    ON CONFLICT(book_id,reader,request) DO UPDATE SET span=excluded.span,lease=NULL,retry_at=0
    WHERE span<>excluded.span`).run(book.id,reader,signature);
  return {notice:'已申请深度回顾。可继续阅读，稍后再点查看。若未生成请检查小家的整理设置。'};
}
function resume(db,book,reader,review,args) {
  const id=book.id, view=coverage(db,id,reader), all=visible(db,id,[view],false,true);
  const rows=all.filter(r=>!r.pending);
  const warnings=[];
  if(all.length!==rows.length)warnings.push('部分前情与修正范围重叠，待复核，暂不用于回顾。');
  if(nextSpan(db,id,view,-1,6000,rows))warnings.push('部分已读原文尚无有效前情。');
  const bookmark=getBookmark(reader,id);
  const here=bookmark?.paragraph_idx??Infinity;
  const recent=view.rows.filter(r=>r.idx<here||r.idx===here&&r.lo<bookmark.paragraph_offset).slice(-4)
    .map(r=>r.content.slice(r.lo,r.idx===here?Math.min(r.hi,bookmark.paragraph_offset):r.hi)).join('\n').slice(-550);
  // 整体前情按当前可见且有效的篇章短述实时合成；纠正后没有第二份过期缓存。
  const overview=compactOverview(rows);
  const thread=latest(db,id,reader);
  if(args.request || (!review && view.rows.length && (!recent || (!rows.length&&view.rows.reduce((n,r)=>n+r.hi-r.lo,0)>550))))requestMissing(db,book,reader);
  const nearby=rows.filter(r=>r.span.at(-1)[0]<=here).at(-1);
  return {book:book.title,edition:book.edition,bookmark,thread,
    overview,warnings,...(review&&args.deep===true?deepReview(db,book,reader,view,all):{}),
    recent, ...(review?{allowed:!!book.external_ok,chapters:all.slice(args.offset||0,(args.offset||0)+20)
      .map(({id,span,brief,pending})=>({id,start:span[0],end:span.at(-1),brief,pending})),count:all.length}
      :{nearby:nearby?.detail.slice(0,750)})};
}

// 先扣除完整可复用的范围，再按自然段切分。未读空隙两侧永不拼成一个单元。
function nextSpan(db,id,view,request,budget,cached) {
  if(request>0)return visible(db,id,[view],true).find(r=>r.id===request)?.span;
  const done=new Map();
  for(const row of cached??visible(db,id,[view],false,true))for(const [i,l,h] of row.span) {
    if(!done.has(i))done.set(i,[]);
    done.get(i).push([l,h]);
  }
  const missing=[];
  for(const r of view.rows){
    let lo=r.lo;
    for(const [a,b] of (done.get(r.idx)||[]).sort((a,b)=>a[0]-b[0])){
      if(a>=r.hi||b<=lo)continue;
      if(a>lo)missing.push({...r,lo,hi:a});
      lo=Math.max(lo,b);
    }
    if(lo<r.hi)missing.push({...r,lo});
  }
  let span=[],size=0,last;
  const complete=r=>{
    if(!r||r.hi!==r.content.length)return false;
    const next=db.prepare('SELECT content FROM book_paragraphs WHERE book_id=? AND idx>? AND trim(content)<>? ORDER BY idx LIMIT 1').get(id,r.idx,'');
    return !next || boundary.test(next.content.trim());
  };
  for(const r of missing) {
    if(last&&(r.idx!==last.idx+1||last.hi!==last.content.length||r.lo||boundary.test(r.content.trim()))){
      if(request<0||complete(last)||size>=budget*.75)return span;
      span=[];size=0;
    }
    let end=r.hi;
    if(size+end-r.lo>budget){
      if(size>=budget*.7)return span;
      end=r.lo+cut(r.content.slice(r.lo,r.hi),budget-size);
    }
    if(end>r.lo)span.push([r.idx,r.lo,end]);
    size+=end-r.lo;
    if(size>=budget||end<r.hi)return span;
    last=r;
  }
  if(size&&(request<0||complete(last)||size>=budget*.8))return span;
}

// 小家以既有所有者会话领取一份原文，不返回读者身份、私人材料或其他读者的前情。
export function recapWorker(args) {
  const who=actor().reader;
  if(!READERS.includes(who))fail('需要独立身份',403);
  if(readRoomLock().locked)return {};
  const db=getDb();
  try{return db.transaction(()=>{
    const now=Date.now();
    if(args.lease){
      const task=db.prepare('SELECT * FROM recap_queue WHERE lease=? AND retry_at>?').get(args.lease,now);
      if(!task)fail('本次整理已取消',409);
      const {book_id:id,reader,request}=task;
      if((request===-2||who!=='user')&&reader!==who)fail('身份不匹配',403);
      if(!args.edition||!bookFor(db,id,reader,args.edition).external_ok)fail('整理授权已收回',403);
      if(request===-2){
        const book=bookFor(db,id,reader),view=coverage(db,id,reader);
        const rows=visible(db,id,[view],false,true);
        db.prepare('DELETE FROM recap_queue WHERE lease=?').run(args.lease);
        if(args.failed||task.span!==dependency(book,view,rows))return {ok:false};
        db.prepare('INSERT OR REPLACE INTO deep_cache VALUES(?,?,?,?)').run(id,reader,task.span,asText(args.content,8000));
        return {ok:true};
      }
      if(args.failed===true){
        db.prepare('DELETE FROM recap_queue WHERE book_id=? AND (request IN (0,-1) OR lease=?)').run(id,args.lease);
        return {ok:true};
      }
      const view=coverage(db,id,reader),span=JSON.parse(task.span);
      if(!view.has(span)||!view.source(span).some(p=>p.content.includes(asText(args.evidence,400))))fail('原文依据无效');
      const saved=saveRecap(db,id,span,args);
      if(request>0)db.prepare('DELETE FROM recap_queue WHERE book_id=? AND request IN (SELECT id FROM book_recaps WHERE book_id=? AND span=?)').run(id,id,task.span);
      else db.prepare('UPDATE recap_queue SET lease=NULL,span=NULL,retry_at=0 WHERE lease=?').run(args.lease);
      return saved;
    }
    if(!['auto','demand'].includes(args.mode)||!uint(args.chars)||args.chars<1000||args.chars>12000)fail();
    const tasks=db.prepare(`SELECT q.* FROM recap_queue q JOIN book_editions e USING(book_id)
      JOIN reader_shelf s USING(book_id,reader) WHERE e.external_ok=1 AND s.active=1
      AND (q.request<>0 OR ?='auto') AND NOT EXISTS(SELECT 1 FROM recap_queue t WHERE t.book_id=q.book_id AND t.retry_at>?)
      AND (?='user' OR (q.reader=? AND q.request=-2))
      ORDER BY q.request=-2 DESC,q.request<>0 DESC,q.rowid LIMIT 12`).all(args.mode,now,who,who);
    for(const {book_id:id,reader,request} of tasks){
      if(request===-2){
        if(reader!==who)return {deep_reader:reader};
        const book=bookFor(db,id,reader),view=coverage(db,id,reader);
        const rows=visible(db,id,[view],false,true);
        const signature=dependency(book,view,rows);
        const lease=randomUUID();
        const changed=db.prepare('UPDATE recap_queue SET lease=?,retry_at=? WHERE book_id=? AND reader=? AND request=-2 AND span=?')
          .run(lease,now+600000,id,reader,signature).changes;
        if(!changed){
          db.prepare('DELETE FROM recap_queue WHERE book_id=? AND reader=? AND request=-2').run(id,reader);
          continue;
        }
        return {lease,edition:book.edition,chapters:rows.filter(r=>!r.pending).map(({span,detail,brief,evidence})=>
          ({start:span[0],end:span.at(-1),detail,brief,evidence}))};
      }
      const view=coverage(db,id,reader),span=nextSpan(db,id,view,request,args.chars);
      if(!span?.length){
        db.prepare('DELETE FROM recap_queue WHERE book_id=? AND reader=? AND request=?').run(id,reader,request);
        continue;
      }
      const lease=randomUUID();
      db.prepare('UPDATE recap_queue SET lease=?,span=?,retry_at=? WHERE book_id=? AND reader=? AND request=?')
        .run(lease,JSON.stringify(span),now+600000,id,reader,request);
      return {lease,edition:bookFor(db,id,reader).edition,fragments:view.source(span)};
    }
    return {};
  }).immediate();}finally{db.close();}
}

function search(db,args,reader) {
  const audience=args.audience;
  if(audience!==undefined){
    requireHuman();
    if(readRoomLock().locked)return {hits:[]};
    if(!Array.isArray(audience)||!audience.length||audience.some(r=>!['aion','connor'].includes(r)))fail();
    for(const r of new Set(audience))installVisibleViews(db,{reader:r},r);
  }
  const viewers=[reader,...new Set(audience)];
  const books=db.prepare(`SELECT b.id,b.title,e.edition FROM books b JOIN book_editions e ON b.id=e.book_id
    JOIN reader_shelf s ON b.id=s.book_id WHERE s.active=1 AND s.reader=? ORDER BY s.added_at DESC`).all(reader);
  const hits=[],q=(args.query||'').trim().toLowerCase(),ref=args.source;
  const limit=Math.min(50,args.limit||12),skip=args.offset||0;
  let index=0;
  for(const {id,title,edition} of books){
    if(args.book_id&&args.book_id!==id||ref&&!ref.startsWith('cr:'+edition+':')||!viewers.every(r=>onShelf(db,id,r)))continue;
    const views=viewers.map(r=>coverage(db,id,r)),view=views[0];
    function add(kind,key,content,extra={}) {
      const source='cr:'+edition+':'+kind+':'+key;
      if(ref&&source!==ref)return;
      const match=content.toLowerCase().indexOf(q);
      if(!ref&&q&&match<0&&!title.toLowerCase().includes(q))return;
      if(index++<skip||hits.length>=limit)return;
      hits.push({book_id:id,title,source,content:ref?content:content.slice(Math.max(0,match-65),Math.max(0,match)+175),...extra});
    }
    if(!audience&&!args.mine){
      const marker=getBookmark(reader,id);
      if(marker)add('bookmark',0,'当前书签 '+marker.paragraph_idx+':'+marker.paragraph_offset,marker);
      for(const r of db.prepare('SELECT * FROM reader_stops WHERE book_id=? AND reader=? ORDER BY id DESC').all(id,reader))
        add('stop',r.id,'停点 '+r.created_at+' '+r.paragraph_idx+':'+r.paragraph_offset);
      const current=latest(db,id,reader);
      if(current.content)add('thread',current.id,current.content);
      if(!args.personal)for(const e of db.prepare('SELECT id,kind,occurred_at,reason FROM study_journal WHERE book_id=? AND reader=? ORDER BY id DESC').all(id,reader))
        add('journal',e.id,'阅读手记 '+e.occurred_at+' '+e.kind+' '+(e.reason||''));
    }
    const joins=viewers.slice(1).map(r=>' JOIN visible_comments_'+r+' v'+r+' ON v'+r+'.id=c.id').join('');
    for(const r of db.prepare(`SELECT c.* FROM visible_comments c ${joins} WHERE c.book_id=? ORDER BY c.id DESC`).all(id)){
      if(args.personal&&(r.author_id!==reader||r.visibility!=='private'))continue;
      if(args.mine&&r.author_id!==reader||audience&&r.visibility!=='shared')continue;
      if(audience){
        // 作者能看自己的批注，但带回聊天时，作者也必须实际读过整个锚点。
        const last=r.sel_end_para_idx??r.paragraph_idx;
        const span=db.prepare('SELECT idx,content FROM book_paragraphs WHERE book_id=? AND idx BETWEEN ? AND ?').all(id,r.paragraph_idx,last)
          .map(p=>[p.idx,p.idx===r.paragraph_idx?r.sel_start_idx??0:0,p.idx===last?r.sel_end_idx??1:p.content.length]);
        if(!views.every(v=>v.has(span)))continue;
      }
      add('comment',r.id,r.display_name+'：'+(r.selected_text||'')+' '+r.content,{paragraph_idx:r.paragraph_idx});
    }
    if(!args.mine&&!args.personal){
      for(const r of visible(db,id,views))add('recap',r.id,r.brief+'\n'+r.detail,{paragraph_idx:r.span[0][0]});
      const coord=ref?.match(/^cr:[a-f0-9]{32}:text:(\d+)\.(\d+)\.(\d+)$/);
      if(coord){
        const span=[coord.slice(1).map(Number)];
        if(views.every(v=>v.has(span)))add('text',span[0].join('.'),view.source(span)[0].content,{paragraph_idx:span[0][0]});
        continue;
      }
      for(const r of view.rows){
        let pieces=[[r.lo,r.hi]];
        for(const v of views.slice(1))pieces=pieces.flatMap(([l,h])=>(v.byIdx.get(r.idx)||[])
          .map(b=>[Math.max(l,b.lo),Math.min(h,b.hi)]).filter(([a,b])=>a<b));
        for(const [l,h] of pieces)add('text',[r.idx,l,h].join('.'),r.content.slice(l,h),{paragraph_idx:r.idx,start_offset:l,end_offset:h});
        if(hits.length>=limit)break;
      }
    }
    if(hits.length>=limit)break;
  }
  return {hits};
}

export function continuity(name,args) {
  const reader=actor().reader,id=args.book_id;
  if(!READERS.includes(reader))fail('需要独立阅读身份',403);
  const db=getDb();
  try{
    if(args.offset!==undefined&&!uint(args.offset)||args.limit!==undefined&&(!uint(args.limit)||!args.limit))fail();
    if(name==='search_study'&&args.source&&!/^cr:[a-f0-9]{32}:[a-z]+:[0-9.]+$/.test(args.source))fail();
    if(name==='search_study')return search(db,args,reader);
    const book=bookFor(db,id,reader,args.edition);
    if(name==='continue_reading')return passage(db,book,args);
    if(name==='open_book'||name==='review_book')return resume(db,book,reader,name==='review_book',args);
    if(name==='thread'&&['get','history'].includes(args.action))return thread(db,id,reader,args);
    if(name==='recap'&&args.action==='history')return recapAction(db,book,reader,coverage(db,id,reader),args);
    if(args.edition!==book.edition)fail('请先打开当前版本',409);
    if(name==='confirm_reading'){
      if(!Array.isArray(args.ranges)||!args.ranges.length)fail();
      const last=args.ranges.at(-1);
      if(args.move===false)recordReadRanges(reader,id,args.ranges);
      else recordReadingTurn(reader,id,{paragraph_idx:last.paragraph_idx,paragraph_offset:last.end_offset},args.ranges);
      return {ok:true,bookmark:getBookmark(reader,id)};
    }
    if(name==='thread'&&args.action==='share'){
      const current=latest(db,id,reader),content=asText(args.content,300);
      if(args.base!==current.id||!current.content.includes(content))fail('只能分享本人当前脉络中选定的短摘');
      return createComment(id,{paragraph_idx:args.paragraph_idx,content,visibility:'shared',reply_to:args.reply_to});
    }
    return db.transaction(()=>{
      if(name==='thread')return thread(db,id,reader,args);
      if(name==='recap')return recapAction(db,book,reader,coverage(db,id,reader),args);
      if(name==='allow_recap'){
        requireHuman();
        if(typeof args.allow!=='boolean')fail();
        db.prepare('UPDATE book_editions SET external_ok=? WHERE book_id=?').run(+args.allow,id);
        if(!args.allow)db.prepare('DELETE FROM recap_queue WHERE book_id=?').run(id);
        else db.prepare('INSERT OR IGNORE INTO recap_queue(book_id,reader) SELECT DISTINCT book_id,reader FROM reader_read_ranges WHERE book_id=?').run(id);
        return {ok:true};
      }
      fail();
    }).immediate();
  }finally{db.close();}
}
