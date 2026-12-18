// Excel dates have no timezone. Use the clock shown in the column heading,
// and quote the slashes so regional settings cannot substitute a separator.
export function formatReportDate(cell, offsetMinutes=0) {
 const value=cell.value;
 if(!value)return;
 const hasTime=value.length>10;
 const iso=hasTime?value.replace(' ','T')+'Z':value+'T00:00:00Z';
 const timestamp=Date.parse(iso);
 if(!Number.isFinite(timestamp))return;
 cell.value=new Date(timestamp+(hasTime?offsetMinutes*60000:0));
 cell.numFmt='dd"/"mm"/"yyyy'+(hasTime?' hh:mm:ss':'');
}

export function reportMonth(value) {
 return (value||'').replace(/^(\d{4})-(\d{2})$/,'$2/$1');
}
