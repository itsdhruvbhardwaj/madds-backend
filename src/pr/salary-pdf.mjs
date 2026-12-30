import {fileURLToPath} from 'node:url';
import {fail} from '../shared/http.mjs';
export const money=n=>'INR '+(n/100).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
const font=w=>fileURLToPath(import.meta.resolve('@expo-google-fonts/noto-sans/'+w+'/NotoSans_'+w+'.ttf'));

export async function statement({name,periods,projects,receipt,payment,draft}){
 const {default:PDF}=await import('pdfkit');
 const doc=new PDF({size:'A4',margin:44,autoFirstPage:false});
 const chunks=[];
 const done=new Promise((resolve,reject)=>{
  doc.on('data',chunk=>chunks.push(chunk));
  doc.on('end',()=>resolve(Buffer.concat(chunks).toString('base64')));
  doc.on('error',reject);
 });
 doc.registerFont('regular',font('400Regular')).registerFont('bold',font('700Bold'));
 const line=(text,x,y,width,size=11,bold=false,color='#20223b')=>doc.font(bold?'bold':'regular').fontSize(size).fillColor(color).text(text,x,y,{width,height:size*1.65,ellipsis:true});
 let y;
 function page(title){
  doc.addPage();
  doc.image(fileURLToPath(new URL('report-logo.png',import.meta.url)),44,38,{width:38});
  line('Madds Socials',92,44,180,15,true);
  line(draft||'PAID',282,47,270,11,true,draft?'#994404':'#087557');
  doc.moveTo(44,90).lineTo(551,90).stroke('#d9dce7');
  line(title,44,106,507,21,true);
  line(name,44,144,507,13);
  y=183;
 }
 page('Monthly salary statement');
 const total=periods.reduce((sum,r)=>sum+Number(r.paise),0);
 doc.roundedRect(44,y,507,74,9).fill('#f0edff');
 line(draft?'Simulated payout':'Amount paid',58,y+8,220,11,true);
 line(money(total),58,y+27,250,18,true,'#51389a');
 line(payment?.paid_on?payment.paid_on+'  /  '+payment.method:draft?'Preview only':'Historical payment',315,y+10,228);
 line(payment?.reference|| (draft?'No transfer made by this test':'Reference unavailable'),315,y+32,228,9);
 y+=98;
 for(const period of periods){
  const work=projects.filter(p=>p.month===period.month);
  const matches=work.reduce((s,p)=>s+Number(p.paise),0)===Number(period.paise)&&work.reduce((s,p)=>s+Number(p.approved),0)===Number(period.approved);
  function header(){
   if(y>690)page('Earnings continued');
   line(period.month+'   /   Project',44,y,295,11,true,'#51389a');
   line('Approved',342,y,85,11,true);
   line('Earnings',432,y,122,11,true);
   y+=26;
  }
  function row(label,r,bold){
   if(y>754){page('Earnings continued');header();}
   line(label,44,y,289,10,bold);
   line(String(r.approved),342,y,80,10,bold);
   line(money(Number(r.paise)),432,y,122,10,bold);
   y+=24;
  }
  header();
  if(matches)for(const p of work)row(p.title,p,false);
  else row('Historical earnings (breakdown unavailable)',period,false);
  row('Month total',period,true);
  y+=14;
 }
 if(y>730)page('Payment summary');
 line(draft?'Illustration only. Final earnings may change.':'Balance due on this claim   INR 0.00',44,y,506,11,true);
 line('Questions about your statement? Contact madds.support@gmail.com',44,y+26,505,10);
 if(receipt){
  if(typeof receipt!=='string'||receipt.length>2000000||!/^data:image\/(png|jpeg|webp);base64,/.test(receipt))fail('Choose a smaller PNG, JPG or WebP receipt.');
  const {default:sharp}=await import('sharp');
  let image;
  try{
   const src=sharp(Buffer.from(receipt.split(',')[1],'base64'),{limitInputPixels:16000000});
   const meta=await src.metadata();
   if(!['png','jpeg','webp'].includes(meta.format)||meta.pages>1)throw Error();
   image=await src.rotate().resize(1800,1800,{fit:'inside',withoutEnlargement:true}).flatten({background:'white'}).jpeg({quality:92}).toBuffer();
  }catch{fail('Unable to read the receipt. Use a single PNG, JPG or WebP image.');}
  page(draft?'Sample receipt':'Payment receipt');
  doc.image(image,44,y,{fit:[507,600],align:'center'});
 }
 doc.end();
 return done;
}
