const PREFIX='coread-unsubmitted-ranges:';

export function makeReadQueue(storage,namespace, generation) {
    const prefix=PREFIX+namespace+':'+generation+':';
    const local=new Map();
    return {
        add(item){
            const id=prefix+globalThis.crypto.randomUUID();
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
