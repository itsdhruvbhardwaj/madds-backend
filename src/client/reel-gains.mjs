const keys=['views','likes','comments'];
const offset=19800000;
export const istDay=ms=>new Date(ms+offset).toISOString().slice(0,10);
const startOf=day=>Date.parse(day+'T00:00:00+05:30');
const numeric=value=>value!=null&&Number.isSafeInteger(Number(value))&&Number(value)>=0?Number(value):null;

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
  const row={handle:item.handle,media:item.media,day:item.day,link:item.link,updated:readings.at(-1)?.recorded_at??null,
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
