const keys=['views','likes','comments'];
const offset=19800000;
export const istDay=ms=>new Date(ms+offset).toISOString().slice(0,10);
const startOf=day=>Date.parse(day+'T00:00:00+05:30');
const numeric=value=>value!=null&&Number.isSafeInteger(Number(value))&&Number(value)>=0?Number(value):null;
export const reelKey=({handle,media})=>JSON.stringify([handle,media]);

export function selectReels(media,to,scope,selected=''){
 const options=media.map(row=>({...row,key:reelKey(row)})).sort((a,b)=>
  b.day.localeCompare(a.day)||(b.published_at||'').localeCompare(a.published_at||'')||a.key.localeCompare(b.key));
 const eligible=options.filter(row=>row.day<=to);
 if(scope==='specific'){
  const key=options.find(row=>row.key===selected)?.key||options[0]?.key||'';
  return {options,selected:key,media:eligible.filter(row=>row.key===key),unranked:[]};
 }
 if(scope==='all')return {options,selected:'',media:eligible,unranked:[]};
 const limit=scope==='latest'?1:5;
 const grouped=new Map(),result=[],unranked=[];
 for(const row of eligible){
  if(!grouped.has(row.handle))grouped.set(row.handle,[]);
  grouped.get(row.handle).push(row);
 }
 for(const [handle,rows] of grouped){
  const boundary=rows[limit-1];
  // If a legacy day has no precise timestamp, don't guess which reel is newer.
  if(boundary&&rows[limit]?.day===boundary.day&&rows.some(row=>row.day===boundary.day&&!row.published_at)){
   unranked.push(handle);
   result.push(...rows.filter(row=>row.day>boundary.day));
  }else result.push(...rows.slice(0,limit));
 }
 return {options,selected:'',media:result,unranked};
}

// Only attribute changes between observations inside the selected interval.
// An older reel with no opening observation must not be counted as new views.
export function reelGains(media,snapshots,from,to){
 const start=startOf(from),end=startOf(to)+86400000;
 const grouped=new Map();
 for(const reading of snapshots){
  const time=Date.parse(reading.recorded_at);
  if(!Number.isFinite(time)||time<start||time>=end)continue;
  const key=JSON.stringify([reading.handle,reading.media]);
  if(!grouped.has(key))grouped.set(key,[]);
  grouped.get(key).push({...reading,time});
 }
 const days=new Map(),reels=[];
 for(const item of media){
  if(item.day>to)continue;
  const readings=(grouped.get(JSON.stringify([item.handle,item.media]))||[]).sort((a,b)=>a.time-b.time);
  const createdInRange=item.day>=from&&item.day<=to;
  const row={handle:item.handle,media:item.media,day:item.day,link:item.link,published_at:item.published_at??null,updated:readings.at(-1)?.recorded_at??null,
   baseline:createdInRange?'Publication':readings[0]?.recorded_at??null,
   coverage:createdInRange&&readings.length?'Since publication':readings.length>=2?'Between recorded readings':'Awaiting readings'};
  for(const metric of keys){
   let previous=createdInRange?0:null,total=null;
   for(const reading of readings){
    const value=numeric(reading[metric]);
    if(value===null)continue;
    if(previous!==null){
     const delta=value-previous;
     total=(total??0)+delta;
     const day=istDay(reading.time);
     if(!days.has(day))days.set(day,{day,views:null,likes:null,comments:null});
     const bucket=days.get(day);
     bucket[metric]=(bucket[metric]??0)+delta;
    }
    previous=value;
   }
   row[metric]=total;
  }
  if(row.views==null&&row.likes==null&&row.comments==null)row.coverage='Awaiting readings';
  reels.push(row);
 }
 return {reels,gainDays:[...days.values()].sort((a,b)=>a.day.localeCompare(b.day))};
}
