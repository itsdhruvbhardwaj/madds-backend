import ExcelJS from 'exceljs';
import { formatReportDate } from './report-dates.mjs';

export async function projectWorkbook({project,today,submissions,posts}) {
 const book = new ExcelJS.Workbook();
 book.creator = 'Madds Socials';
 const platforms=new Map();
 for(const item of [...submissions,...posts]){
  if(item.status!=='Approved'||!(item.id||item.proof_id))continue;
  if(!platforms.has(item.portal))platforms.set(item.portal,[]);
  platforms.get(item.portal).push(item);
 }
 const sheet = (name, columns) => {
  const ws = book.addWorksheet(name, {views: [{state: 'frozen', ySplit: 1}]});
  ws.columns = columns.map(([header, width]) => ({header, width}));
  const heading = ws.getRow(1);
  heading.height = 24;
  heading.font = {bold: true, color: {argb: 'FFFFFFFF'}};
  heading.fill = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FF5834A1'}};
  return ws;
 };
 const summary=sheet('Summary',[['Project',34],[project.title,32],['',19],['',20]]);
 summary.addRow(['Reporting date (IST)',today]);
 formatReportDate(summary.getCell('B2'));
 summary.addRow([]);
 const heading=summary.addRow(['Platform','Approved links','Approved tasks','Total approved']);
 heading.font={bold:true};
 const url=(value,label)=>value?{text:label||value,hyperlink:value}:null;
 let total=0,linkCount=0;
 for(const [platform,items] of [...platforms].sort(([a],[b])=>a.localeCompare(b))){
  const links=items.filter(item=>!item.proof_id).length;
  summary.addRow([platform,links,items.length-links,items.length]);
  total+=items.length;
  linkCount+=links;
  // Platform names come from the portal list. Excel doesn't allow slashes in sheet names.
  const name=platform==='X / Twitter'?'X':platform;
  const ws=sheet(name,[['Submitted (IST)',24],['Work type',18],['Member',24],['Username',24],['Task',34],['Target post',24],['Published link',42],['Screenshot',26],['Due date',16],['Reference',18],['Comment transcription',60]]);
  ws.autoFilter='A1:K1';
  for(const item of items.sort((a,b)=>a.created.localeCompare(b.created)||(a.proof_id||a.id)-(b.proof_id||b.id))){
   const post=Boolean(item.proof_id);
   const type=(item.urgent_deadline?'Urgent ':'')+(post?'Task':'Link');
   const link=item.link||(item.format==='link'?item.evidence:null);
   const row=ws.addRow([item.created,type,item.name,item.username||'',item.title||'',
    url(item.target_url,'Open post'),url(link),item.cloud_id?url(item.evidence,'View screenshot'):null,
    item.due,post?'Task-'+item.proof_id:'Link-'+item.id,item.comment_text||'']);
   formatReportDate(row.getCell(1),330);
   formatReportDate(row.getCell(9));
   for(const column of [6,7,8]){
    const cell=row.getCell(column);
    if(cell.value)cell.font={color:{argb:'FF285C9B'},underline:true};
   }
   const legacy=item.evidence?.match(/^data:image\/(png|jpeg);base64,(.+)$/);
   if(legacy){
    const image=book.addImage({base64:legacy[2],extension:legacy[1]});
    row.height=85;
    ws.addImage(image,{tl:{col:7,row:row.number-1},br:{col:8,row:row.number},editAs:'oneCell'});
   }
   if(item.evidence?.startsWith('data:image/webp;'))row.getCell(8).value='Legacy WebP: view in the portal';
  }
 }
 summary.addRow(['All platforms',linkCount,total-linkCount,total]).font={bold:true};
 return book.xlsx.writeBuffer();
}
