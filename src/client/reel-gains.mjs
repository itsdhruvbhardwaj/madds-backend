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

// Attribute each change to its later reading, independent of the filter start.
export function reelGains(media,snapshots,from,to){
 const start=startOf(from),end=startOf(to)+86400000;
 const grouped=new Map();
 for(const reading of snapshots){
  const time=Date.parse(reading.recorded_at);
  if(!Number.isFinite(time)||time>=end)continue;
  const key=JSON.stringify([reading.handle,reading.media]);
  if(!grouped.has(key))grouped.set(key,[]);
  grouped.get(key).push({...reading,time});
 }
 const days=new Map(),reels=[];
 for(const item of media){
  if(item.day>to)continue;
  const readings=(grouped.get(JSON.stringify([item.handle,item.media]))||[]).sort((a,b)=>a.time-b.time);
  const latest=readings.at(-1);
  const row={handle:item.handle,media:item.media,day:item.day,link:item.link,published_at:item.published_at??null,
   updated:latest?.time>=start?latest.recorded_at:null,baseline:null,coverage:'Awaiting readings'};
  const bases=new Set();
  for(const metric of keys){
   let previous=null,total=null;
   for(const reading of readings){
    const value=numeric(reading[metric]);
    if(value===null)continue;
    const day=istDay(reading.time);
    if(day<item.day)continue;
    // Only use zero when the first observation is on publication day.
    if(reading.time>=start&&(previous||day===item.day)){
     if(total===null)bases.add(previous?.recorded_at??'Publication');
     const delta=value-(previous?.value??0);
     total=(total??0)+delta;
     if(!days.has(day))days.set(day,{day,views:null,likes:null,comments:null});
     const bucket=days.get(day);
     bucket[metric]=(bucket[metric]??0)+delta;
    }
    previous={value,recorded_at:reading.recorded_at};
   }
   row[metric]=total;
  }
  if(bases.size){
   row.baseline=bases.has('Publication')?'Publication':[...bases].sort()[0];
   row.coverage=bases.size>1?'Start varies by metric':row.baseline==='Publication'?'Since publication':'Between recorded readings';
  }
  reels.push(row);
 }
 return {reels,gainDays:[...days.values()].sort((a,b)=>a.day.localeCompare(b.day))};
}
