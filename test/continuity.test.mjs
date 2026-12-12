import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb, getDb } from '../lib/db.mjs';
import { runAs, AI, HUMAN } from '../lib/identity.mjs';
import { handleTool } from '../lib/mcp-tools.mjs';
import { validateTool } from '../lib/mcp-server.mjs';
import { continuity, recapWorker } from '../lib/reading-continuity.mjs';
import { exportBackup, previewBackup, restoreBackup } from '../lib/backup.mjs';
import { writeRoomLock } from '../lib/room.mjs';
import { setShelf } from '../lib/shelves.mjs';

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'continuity-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  initDb(path.join(dir,'db'));
  const db=getDb();
  db.prepare("INSERT INTO books(id,title,total_paragraphs) VALUES(1,'河流',4)").run();
  ['甲📚乙','不该提前看到','第二章','风来了'].forEach((p,i)=>db.prepare('INSERT INTO book_paragraphs(book_id,idx,content) VALUES(1,?,?)').run(i,p));
  for(const r of ['user','aion','connor'])setShelf(db,1,r,true);
  const {edition}=db.prepare('SELECT edition FROM book_editions').get();db.close();
  return (reader,name,args={})=>runAs(reader==='user'?HUMAN:{...AI,reader},()=>{
    const input={book_id:1,edition,...args};
    if(name==='search_study')delete input.edition;
    return reader==='user'?continuity(name,input):handleTool(name,validateTool(name,input));
  });
}
const range=(paragraph_idx,end_offset,start_offset=0)=>({paragraph_idx,start_offset,end_offset});
const worker=(args={})=>runAs(HUMAN,()=>recapWorker({mode:'auto',chars:6000,...args}));
const submit=(job,text)=>worker({lease:job.lease,edition:job.edition,detail:text,brief:text,evidence:'甲',model:'model A'});

test('原文预算与书签相互独立，UTF-16 / 跳读 / 原件重开',t=>{
  const go=fixture(t);
  const p=go('aion','continue_reading',{chars:3});
  assert.equal(p.fragments[0].content,'甲📚');
  assert.equal(go('aion','open_book').bookmark,null);
  assert.equal(go('aion','search_study',{query:'甲'}).hits.length,0);
  assert.throws(()=>go('aion','confirm_reading',{ranges:[range(0,2)]}));
  assert.throws(()=>go('aion','confirm_reading',{edition:'stale',ranges:[range(0,3)]}));
  assert.equal(go('aion','open_book').bookmark,null);
  go('aion','confirm_reading',{ranges:[range(0,1)]});
  assert.equal(go('aion','continue_reading').fragments[0].content,'📚乙');
  const ref=go('aion','search_study',{query:'甲'}).hits[0].source;
  go('aion','confirm_reading',{ranges:[range(0,4),range(3,3)],move:false});
  assert.equal(go('aion','open_book').bookmark.paragraph_offset,1);
  assert.equal(go('aion','search_study',{source:ref}).hits[0].content,'甲');
  assert.deepEqual(go('aion','search_study',{query:'提前'}).hits,[]);
  assert.deepEqual(go('user','search_study',{audience:['aion'],source:ref}).hits,[]);
  assert.equal(go('aion','continue_reading',{paragraph_idx:0}).fragments.length,2);
  assert.throws(()=>runAs(AI,()=>continuity('open_book',{book_id:1})));
});
test('脉络私有、并发保护、空白和旧版、撤权，整库恢复与网页导出隔离',t=>{
  const go=fixture(t);
  const save=(base,content)=>go('aion','thread',{action:'save',base,content});
  const {id}=save(0,'私密。愿意谈的。');
  assert.equal(save(id,'私密。愿意谈的。').id,id);
  assert.throws(()=>save(0,'旧标签页覆盖'));
  for(const r of ['user','connor']){
    assert.equal(go(r,'open_book').thread.content,'');
    assert.throws(()=>go(r,'thread',{action:'get',version:id}));
    assert.deepEqual(go(r,'search_study',{query:'私密'}).hits,[]);
  }
  const note=go('aion','thread',{action:'share',base:id,paragraph_idx:0,content:'愿意谈的。'});
  assert.equal(go('user','search_study',{query:'愿意谈'}).hits.length,0);
  go('user','confirm_reading',{ranges:[range(0,1)]});
  const ref=go('user','search_study',{query:'愿意谈'}).hits[0].source;
  runAs({...AI,reader:'aion'},()=>handleTool('set_note_visibility',{comment_id:note.id,visibility:'private'}));
  assert.equal(go('user','search_study',{source:ref}).hits.length,0);
  const cleared=save(id,'');
  go('aion','thread',{action:'restore',base:cleared.id,version:id});
  go('aion','thread',{action:'delete',version:id});
  assert.equal(go('aion','thread',{action:'history'}).versions.length,1);
  const backup=exportBackup();
  assert.ok(!JSON.stringify(runAs(HUMAN,()=>exportBackup({},{portable:true}))).includes('私密'));
  restoreBackup(previewBackup(backup).token,true);
  assert.match(go('aion','open_book').thread.content,/私密/);
  const db=getDb();setShelf(db,1,'aion',false);db.close();
  assert.throws(()=>go('aion','open_book'));
});
test('自然边界、已读空隙、跨人合并、纠错优先与原文证据',t=>{
  const go=fixture(t);
  go('aion','confirm_reading',{ranges:[range(0,4),range(1,6)]});
  go('connor','confirm_reading',{ranges:[range(0,4)]});
  assert.deepEqual(worker(),{});
  go('user','allow_recap',{allow:true});
  const j=worker();
  assert.equal(j.fragments.length,2);
  assert.deepEqual(worker(),{});
  assert.throws(()=>worker({...j,detail:'错',brief:'错',model:'x',evidence:'越界'}));
  const {id}=submit(j,'原前情');
  assert.equal(go('connor','open_book').overview,'');
  assert.throws(()=>go('connor','recap',{recap_id:id,action:'history'}));
  assert.equal(go('user','open_book').overview,'');
  go('aion','recap',{recap_id:id,action:'correct',detail:'修正',brief:'修正',evidence:'甲'});
  go('aion','recap',{recap_id:id,action:'regenerate'});
  assert.equal(submit(worker(),'新草稿').active,false);
  assert.equal(go('aion','open_book').overview,'修正');
  assert.equal(go('aion','recap',{recap_id:id,action:'history'}).versions.length,3);
  go('user','confirm_reading',{ranges:[range(0,4),range(1,6)]});
  assert.equal(go('user','open_book').overview,'修正');
  assert.deepEqual(worker(),{});
  go('connor','review_book',{request:true});
  const part=worker({mode:'demand'});
  assert.deepEqual(part.fragments.map(r=>r.paragraph_idx),[0]);
  go('user','allow_recap',{allow:false});
  assert.throws(()=>submit(part,'禁止外发'));
});

test('共读只交付共同读过的部分，失败后不自动重试或回填空洞',t=>{
  const go=fixture(t);
  go('user','confirm_reading',{ranges:[range(0,4),range(3,3)]});
  go('aion','confirm_reading',{ranges:[range(0,3)]});
  go('connor','confirm_reading',{ranges:[range(0,1)]});
  const group={audience:['aion','connor'],query:'甲'};
  assert.equal(go('user','search_study',group).hits[0].content,'甲');
  assert.equal(go('user','search_study',{...group,query:'📚'}).hits.length,0);
  assert.equal(go('user','search_study',{audience:['aion'],query:'📚'}).hits[0].content,'甲📚');
  go('user','allow_recap',{allow:true});
  writeRoomLock(true);
  assert.deepEqual(go('user','search_study',group).hits,[]);
  assert.deepEqual(worker(),{});
  assert.equal(go('user','search_study',{query:'甲'}).hits.length,1);
  writeRoomLock(false);
  const job=worker();
  assert.deepEqual(job.fragments.map(p=>p.paragraph_idx),[3]);
  worker({lease:job.lease,edition:job.edition,failed:true});
  assert.deepEqual(worker(),{});
  assert.equal(go('user','open_book').overview,'');
  go('user','review_book',{request:true});
  assert.deepEqual(worker({mode:'demand'}).fragments.map(p=>p.paragraph_idx),[0]);
});

test('一轮 3000 字不依赖页表，切片在完整句子处停，重读不吞掉间隙',t=>{
  const go=fixture(t),db=getDb();
  db.prepare('INSERT INTO book_paragraphs(book_id,idx,content) VALUES(1,4,?)').run('树'.repeat(2900)+'。'+'灯'.repeat(2000));
  db.close();
  const p=go('aion','continue_reading',{paragraph_idx:4});
  assert.equal(p.fragments[0].end_offset,2901);
  assert.equal(go('aion','continue_reading',p.next).fragments[0].content,'灯'.repeat(2000));
  go('aion','confirm_reading',{ranges:[range(4,10),range(4,35,30)]});
  go('aion','confirm_reading',{ranges:[range(4,7)],move:false});
  go('user','allow_recap',{allow:true});
  go('aion','review_book',{request:true});
  assert.equal(worker({mode:'demand'}).fragments[0].content,'树'.repeat(10));
  assert.equal(go('aion','open_book').bookmark.paragraph_offset,35);
});
