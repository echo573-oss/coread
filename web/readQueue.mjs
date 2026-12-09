const PREFIX='coread-unsubmitted-ranges:';

export function makeReadQueue(storage,namespace, generation) {
    const prefix=PREFIX+namespace+':'+generation+':';
    const local=new Map();
    return {
        add(item){
            // 共读室内网走 HTTP：这里没有 randomUUID，但仍可生成随机队列 ID。
            const id=prefix+Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16).padStart(8,'0')).join('');
            local.set(id,item);
            try { storage.setItem(id,JSON.stringify(item));return {id,saved:true}; }
            catch{return {id,saved:false};}
        },
        items(){
            const entries=new Map(local);
            try{
                for(let i=0;i<storage.length;i++){
                    const id=storage.key(i);
                    if(!id?.startsWith(prefix))continue;
                    try{
                        const item=JSON.parse(storage.getItem(id));
                        if(Number.isSafeInteger(item?.bookId)&&Array.isArray(item.ranges)&&typeof item.occurred_at==='string')entries.set(id,item);
                    }catch{}
                }
            }catch{}
            return [...entries].sort(([,a],[,b])=>a.occurred_at.localeCompare(b.occurred_at));
        },
        done(id){
            local.delete(id);
            try{storage.removeItem(id);}catch{}
        },
    };
}
