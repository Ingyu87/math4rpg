import {onValue,type Query,type DataSnapshot} from 'firebase/database';

type Listener={next:(s:DataSnapshot)=>void;fail:(e:Error)=>void};
type Watch={source:Query;listeners:Set<Listener>;stop:()=>void;value?:DataSnapshot};
const watches=new Set<Watch>();
let blockedUntil=0;

// Charge once per Firebase query, not per render or value. A ticket only starts
// this live subscription and is never persisted or reused after the last release.
async function attach(w:Watch){
  if(!watches.has(w))return;
  const reject=(error:Error)=>{
    if(!watches.delete(w))return;
    w.stop();
    for(const l of w.listeners)l.fail(error);
    w.listeners.clear();
  };
  try{
    if(Date.now()<blockedUntil)throw Error();
    const response=await fetch('/api/class-budget',{method:'POST',cache:'no-store',
      credentials:'omit',redirect:'error',signal:AbortSignal.timeout(9500)});
    if(!watches.has(w))return;
    if(response.status!==204)throw Error();
    w.stop=onValue(w.source,snap=>{
      if(!watches.has(w))return;
      w.value=snap;
      for(const l of w.listeners)l.next(snap);
    },reject);
  }catch{
    blockedUntil=Date.now()+15000;
    reject(new Error('실시간 조회 한도나 연결 상태를 확인할 수 없어요. 잠시 후 다시 시도해 주세요.'));
  }
}

export function budgetedValue(source:Query,next:Listener['next'],fail:Listener['fail']){
  let w=[...watches].find(record=>record.source.isEqual(source));
  if(!w){
    const created:Watch={source,listeners:new Set(),stop:()=>{}};
    watches.add(created);
    w=created;
    // React StrictMode immediately disposes its first render.
    queueMicrotask(()=>{void attach(created);});
  }
  const watcher=w;
  const listener={next,fail};
  watcher.listeners.add(listener);
  if(watcher.value)next(watcher.value);
  return ()=>{
    watcher.listeners.delete(listener);
    if(!watcher.listeners.size&&watches.delete(watcher))watcher.stop();
  };
}
