import React, {useEffect, useRef, useState} from 'react';
import {ownerFetch} from './api';
import './reading-review.css';

export default function ReadingReview({book,anchor,night,close,jump}) {
    const panel=useRef<HTMLDialogElement>(null), field=useRef<HTMLTextAreaElement>(null);
    const [info,setInfo]=useState<any>(), [draft,setDraft]=useState(''), [folds,setFolds]=useState<any[]>([]);
    const [chapter,setChapter]=useState<any>(), [hits,setHits]=useState<any[]>([]), [message,tell]=useState('');
    const [busy,setBusy]=useState(false), [confirm,setConfirm]=useState<any>(), [query,setQuery]=useState('');
    const [lastSearch,setLastSearch]=useState<any>();
    const [offset,setOffset]=useState(0), [selected,select]=useState('');
    const dirty=info && draft!==info.thread.content;
    const active=chapter?.versions.find(v=>v.active);
    async function call(name:string,args:any={}){
        const res=await ownerFetch('/v1/reading/'+name,{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({book_id:book,edition:info?.edition,...args})});
        const data=await res.json();
        if(!res.ok)throw Error(data.error||'请稍后再试');
        return data;
    }
    async function run(work){
        if(busy)return;
        setBusy(true);tell('');setConfirm(null);
        try{await work();}catch(e){tell(e.message||'这次没有完成');}finally{setBusy(false);}
    }
    async function load(start=offset,request=false,deep=false){
        const data=await call('review_book',{offset:start,request,deep});
        tell(data.notice||'');
        if(dirty&&data.thread.id!==info.thread.id)throw Error('脉络已在别处更新，请先保留草稿再重新打开。');
        setInfo(data);setOffset(start);
        if(start!==offset)setChapter(null);
        if(!dirty)setDraft(data.thread.content);
    }
    useEffect(()=>{
        const el=panel.current;el.showModal();void run(()=>load(0));
        return ()=>el.close();
    },[]);
    function check(text,work){setConfirm({text,work});}
    function leave(work){if(!busy)dirty?check('放弃这次尚未保存的修改？',work):work();}
    async function history(before?:number){
        const result=await call('thread',{action:'history',before});
        setFolds(before?[...folds,...result.versions]:result.versions);
    }
    async function save(action='save',version?:number){
        const result=await call('thread',{action,version,base:info.thread.id,content:draft});
        const current=await call('thread',{action:'get'});
        setDraft(current.content);setInfo({...info,thread:current});setFolds([]);select('');
        tell(result.ok?'已保存。':'请重新打开核对。');
    }
    async function search(args){
        const data=await call('search_study',args);
        setLastSearch(data.hits.length===12?args:null);
        setHits(args.offset?[...hits,...data.hits]:data.hits);
        if(!data.hits.length)tell('没有更多匹配的已读内容。');
    }
    async function expand(id){
        setChapter(await call('recap',{action:'history',recap_id:id}));
    }
    return <dialog className={'cr-review'+(night?' night':'')} ref={panel}
        onClick={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()} onCancel={e=>{e.preventDefault();leave(close);}}>
        <header><strong>回顾前情</strong><button onClick={()=>leave(close)}>关闭</button></header>
        <div role="status">{busy?'稍等…':message}</div>
        {confirm&&<div className="cr-check">{confirm.text}
            <button onClick={()=>run(confirm.work)}>确定</button><button onClick={()=>setConfirm(null)}>取消</button></div>}
        {info&&<fieldset disabled={busy||!!confirm}>
            <button aria-pressed={!info.deep} onClick={()=>run(()=>load())}>快速回顾</button>
            <button aria-pressed={!!info.deep} onClick={()=>run(()=>load(offset,false,true))}>深度回顾</button>
            {info.warnings?.map(w=><p key={w}>{w}</p>)}
            <p>{info.deep||info.overview||info.recent||'还没有前情。已确认读过的内容可以在这里回查。'}</p>
            <details><summary>篇章前情 · {info.count}</summary>
                {info.chapters.map(r=><button className="cr-hit" key={r.id} onClick={()=>run(()=>expand(r.id))}>
                    第 {r.start[0]+1} 段起 · {r.pending?'待复核':r.brief}</button>)}
                {offset>0&&<button onClick={()=>run(()=>load(offset-20))}>上一组</button>}
                {offset+20<info.count&&<button onClick={()=>run(()=>load(offset+20))}>下一组</button>}
                {active&&<article>
                    {active.pending&&<strong>待复核 · 请对照本段原文，不要直接采用旧判断。</strong>}
                    {active.pending&&chapter.corrections.map((r,i)=><p key={i}>相关修正：{r.brief}「{r.evidence}」</p>)}
                    <p>{active.detail}</p>
                    <details><summary>原文依据 · {active.evidence}</summary>
                        {chapter.source.map(p=><p key={p.paragraph_idx}>{p.content}
                            <button onClick={()=>leave(()=>jump(p.paragraph_idx,p.start_offset))}>回到第 {p.paragraph_idx+1} 段</button></p>)}
                    </details>
                    <details><summary>修正与历史版本</summary>
                        <p>只改这段原文能支持的内容。保留歧义，感受留给私人脉络。</p>
                        {chapter.versions.map(v=><details key={v.id}><summary>{v.active?'当前 · ':''}{v.created_at} UTC · {v.editor||v.model}</summary>
                            <p>{v.brief}</p><p>{v.detail}</p><q>{v.evidence}</q>
                            {!v.active&&<button onClick={()=>check('采用这份内容作为新的修正？',async()=>{
                                await call('recap',{...v,action:'correct',recap_id:active.id});
                                await expand(active.id);await load();
                            })}>采用此版</button>}</details>)}
                        <form key={active.id} onSubmit={e=>{e.preventDefault();const changes=Object.fromEntries(new FormData(e.currentTarget));
                            check('将这次事实修正提供给已读到这里的共读者？',async()=>{
                                await call('recap',{action:'correct',recap_id:active.id,...changes});
                                await expand(active.id);await load();tell('前情已更新。');
                            });}}>
                            <label>短述<textarea name="brief" defaultValue={active.brief} required maxLength={400}/></label>
                            <label>篇章详情<textarea name="detail" rows={7} defaultValue={active.detail} required maxLength={16000}/></label>
                            <label>原文短引<textarea name="evidence" defaultValue={active.evidence} required maxLength={400}/></label>
                            <button>保存修正</button>
                        </form>
                        {info.allowed&&<button onClick={()=>run(async()=>{
                            await call('recap',{action:'regenerate',recap_id:active.id});tell('已申请重新整理。确认过的修正会保留，新稿可在历史中查看。');
                        })}>重新整理此段</button>}
                    </details>
                </article>}
            </details>
            <details><summary>查原文、划线和讨论</summary>
                <form onSubmit={e=>{e.preventDefault();void run(()=>search({query}));}}>
                    <input type="search" placeholder="人名、概念或原话" value={query} onChange={e=>setQuery(e.target.value)} required/>
                    <button>查找</button><button type="button" onClick={()=>run(()=>search({mine:true}))}>我的划线和批注</button>
                </form>
                {hits.map(r=><div key={r.source}><p>{r.content}</p>
                    {r.paragraph_idx!=null&&<button onClick={()=>leave(()=>jump(r.paragraph_idx,r.start_offset||0))}>回到第 {r.paragraph_idx+1} 段</button>}</div>)}
                {lastSearch&&<button onClick={()=>run(()=>search({...lastSearch,offset:hits.length}))}>继续查找</button>}
            </details>
            <details><summary>我的阅读脉络 · 仅自己</summary>
                <textarea ref={field} rows={7} value={draft} maxLength={6000} onChange={e=>{setDraft(e.target.value);select('');}}
                    onSelect={()=>select(draft.slice(field.current.selectionStart,field.current.selectionEnd))}
                    placeholder={info.thread.id?'':'可以写下为什么想读这本书、留下了什么印象，或者想留给下次翻开时的自己的话。'}/>
                <button disabled={!dirty} onClick={()=>draft.trim()?run(()=>save()):check('清空当前内容？旧版仍可找回。',()=>save())}>保存脉络</button>
                <button onClick={()=>run(()=>history())}>历史折痕</button>
                {!dirty&&selected.trim()&&selected.length<=300&&<button onClick={()=>check('将「'+selected+'」作为当前页的共读批注？',async()=>{
                    await call('thread',{action:'share',base:info.thread.id,paragraph_idx:anchor,content:selected});
                    tell('已留下共读批注。');select('');
                })}>分享选中文字</button>}
                {!dirty&&draft&&<p>选中一小段文字，可单独分享为当前页的共读批注。</p>}
                {folds.map(v=><details key={v.id}><summary>{v.created_at} UTC · {v.preview||'空白'}</summary>
                    <button onClick={()=>run(async()=>{
                        const old=await call('thread',{action:'get',version:v.id});
                        setFolds(folds.map(x=>x.id===v.id?{...x,preview:old.content}:x));
                    })}>展开全文</button>
                    <button disabled={dirty} onClick={()=>check('恢复为当前版本？',()=>save('restore',v.id))}>恢复</button>
                    <button onClick={()=>check('永久删除这一版？',async()=>{
                        await call('thread',{action:'delete',version:v.id});await history();
                    })}>删除旧版</button>
                </details>)}
                {folds.length>0&&folds.length%30===0&&<button onClick={()=>run(()=>history(folds[folds.length-1].id))}>更早</button>}
            </details>
            <details><summary>本书的辅助整理 · {info.allowed?'允许':'未允许'}</summary>
                <p>允许后，小家选定的模型可收到三人已确认读过的本书原文，不含私人脉络和批注。敏感文稿请保持关闭。</p>
                <button onClick={()=>run(async()=>{
                    await call('allow_recap',{allow:!info.allowed});await load(offset,!info.allowed);
                })}>{info.allowed?'停止新整理':'允许整理本书'}</button>
                <button onClick={()=>run(()=>load(offset,true))}>补齐篇章前情</button>
            </details>
        </fieldset>}
    </dialog>;
}
