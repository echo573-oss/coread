// Cut only at changes of membership; an overlap retains every visible mark.
export function splitMarkRanges(length, marks) {
  const edges=new Map();
  const edge=at=>edges.get(at)||edges.set(at,{add:[],remove:[]}).get(at);
  for(const mark of marks) {
    if(!Number.isSafeInteger(mark.sel_start_idx)||!Number.isSafeInteger(mark.sel_end_idx))continue;
    const start=Math.max(0,mark.sel_start_idx),end=Math.min(length,mark.sel_end_idx);
    if(end<=start)continue;
    edge(start).add.push(mark);edge(end).remove.push(mark.id);
  }
  const pieces=[], active=new Map();
  let prev=0;
  for(const [at,change] of [...edges].sort(([a],[b])=>a-b)){
    if(at>prev&&active.size)pieces.push({from:prev,to:at,marks:[...active.values()]});
    for(const id of change.remove)active.delete(id);
    for(const mark of change.add)active.set(mark.id,mark);
    prev=at;
  }
  return pieces;
}
