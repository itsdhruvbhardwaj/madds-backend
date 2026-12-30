import ExcelJS from 'exceljs';
import { formatReportDate, reportMonth } from './report-dates.mjs';

function reportBook() {
 const book = new ExcelJS.Workbook();
 book.creator = 'Madds Socials';
 const sheet = (name, columns) => {
  const ws = book.addWorksheet(name, {views: [{state: 'frozen', ySplit: 1}]});
  ws.columns = columns.map(([header, width]) => ({header, width}));
  const heading = ws.getRow(1);
  heading.font = {bold: true, color: {argb: 'FFFFFFFF'}};
  heading.fill = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FF275384'}};
  heading.height = 25;
  ws.autoFilter = {from: 'A1', to: ws.getCell(1, columns.length).address};
  return ws;
 };
 return {book,sheet};
}

export async function memberWorkbook({member, project, links, posts, today, origin}) {
 const {book,sheet}=reportBook();
 const url = value => value ? {text: value, hyperlink: value} : '';
 const summary = sheet('Summary', [['Metric', 32], ['Value', 60]]);
 summary.addRows([
  ['Member', member.name], ['Google email', member.email || ''],
  ['Project', project?.title || 'All projects'], ['Report date (IST)', today],
  ['Link assignments', new Set(links.map(row => row.task_id)).size],
  ['Link submissions', links.filter(row => row.submission_id).length],
  ['Approved links', links.filter(row => row.status === 'Approved').length],
  ['Post tasks', new Set(posts.map(row => row.task_id)).size],
  ['Post proof submissions', posts.filter(row => row.submission_id).length],
  ['Approved post proofs', posts.filter(row => row.status === 'Approved').length],
  ['Approved work value (INR)', (links.filter(row => row.status === 'Approved').length * 250 + posts.reduce((sum, row) => sum + (row.status === 'Approved' ? Number(row.awarded_paise ?? 250) : 0), 0)) / 100]
 ]);
 formatReportDate(summary.getCell('B5'));
 summary.getCell('B12').numFmt = '#,##0.00';

 const linkSheet = sheet('Links', [['Project', 28], ['Member', 22], ['Task ID', 12], ['Submission ID', 16], ['Platform', 18], ['Instructions', 42], ['Due date', 16], ['Submitted (UTC)', 23], ['Status', 22], ['Published URL', 65], ['Review feedback', 60], ['Approval month', 18], ['Earned (INR)', 18]]);
 for (const row of links) {
  const record = linkSheet.addRow([row.project_title, member.name, row.task_id, row.submission_id || '', row.portal, row.title, row.due, row.created || '', row.status || row.task_status, url(row.link), row.feedback || '', reportMonth(row.approved_month), row.status === 'Approved' ? 2.5 : 0]);
  formatReportDate(record.getCell(7));
  formatReportDate(record.getCell(8));
  record.getCell(13).numFmt = '#,##0.00';
 }

 const taskSheet = sheet('Post tasks', [['Project', 28], ['Member', 22], ['Task ID', 12], ['Proof ID', 14], ['Platform', 18], ['Task', 42], ['Start date', 16], ['End date', 16], ['Due date', 16], ['Target post', 60], ['Submitted (UTC)', 23], ['Status', 22], ['Published link', 60], ['Screenshot proof', 68], ['Review feedback', 60], ['Approval month', 18], ['Task rate (INR)', 18], ['Earned (INR)', 18], ['Comment username', 24], ['Comment transcription', 60]]);
 for (const row of posts) {
  const screenshot = row.submission_id && ['screenshot', 'both'].includes(row.format)
   ? `${origin}/api/engagement-evidence?id=${row.submission_id}&portal=admin` : '';
  const link = row.link || (row.format === 'link' ? row.evidence : '');
  const record = taskSheet.addRow([row.project_title, member.name, row.task_id, row.submission_id || '', row.portal, row.title, row.start_date || '', row.end_date || '', row.due, url(row.target_url), row.created || '', row.status || row.task_status, url(link), url(screenshot), row.feedback || '', reportMonth(row.approved_month), Number(row.effective_pay_paise) / 100, row.status === 'Approved' ? Number(row.awarded_paise ?? 250) / 100 : 0, row.username || '', row.comment_text || '']);
  for(const column of [7,8,9,11])formatReportDate(record.getCell(column));
  record.getCell(17).numFmt = '#,##0.00';
  record.getCell(18).numFmt = '#,##0.00';
 }
 return book.xlsx.writeBuffer();
}

export async function approvalWorkbook(name,months,draft){
 const {book,sheet}=reportBook();
 const summary=sheet('Summary',[['Madds Socials',32],['Salary approvals',38],['Earnings (INR)',21]]);
 summary.addRow(['Member',name]);
 summary.addRow(['Statement',draft||'Paid']);
 summary.addRow(['Payroll month','Approved submissions','Amount (INR)']).font={bold:true};
 const amount='#,##0.00';
 let count=0,paise=0;
 for(const {month,rows,total} of months){
  const ws=sheet(month,[['Project',32],['Task',38],['Platform',18],['Username',26],['Submitted (IST)',24],['Status',16],['Earned (INR)',18]]);
  for(const row of rows){
   const entry=ws.addRow([row.project,row.title,row.portal,row.username||'',row.created,'Approved',Number(row.paise)/100]);
   formatReportDate(entry.getCell(5),330);
   entry.getCell(7).numFmt=amount;
  }
  const last=ws.rowCount;
  ws.autoFilter='A1:G'+last;
  const footer=ws.addRow(['Month total',null,null,null,null,{formula:'COUNTA(F2:F'+last+')',result:rows.length},{formula:'ROUND(SUM(G2:G'+last+'),2)',result:total/100}]);
  footer.font={bold:true};
  footer.getCell(7).numFmt=amount;
  const ref="'"+month+"'!";
  summary.addRow([month,{formula:ref+'F'+footer.number,result:rows.length},{formula:ref+'G'+footer.number,result:total/100}]).getCell(3).numFmt=amount;
  count+=rows.length;
  paise+=total;
 }
 const end=summary.rowCount;
 const result=summary.addRow(['Statement total',{formula:'SUM(B5:B'+end+')',result:count},{formula:'ROUND(SUM(C5:C'+end+'),2)',result:paise/100}]);
 result.font={bold:true};
 result.getCell(3).numFmt=amount;
 summary.autoFilter=undefined;
 summary.addRow(['Source','Approved work by payroll credit month']);
 return Buffer.from(await book.xlsx.writeBuffer()).toString('base64');
}
