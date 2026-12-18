import { accountKey } from './comment-accounts.mjs';

function sameTextRun(line,word,band,boxes){
 const limit=Math.max(line.height,word.height)*1.6;
 if(word.x-line.right<=limit)return true;
 let edge=line.right,previous=0;
 for(const box of boxes){
  if(box.left>=word.x)break;
  const mid=(box.top+box.bottom)/2;
  const size=box.bottom-box.top;
  if(mid<band.top||mid>band.bottom||box.left<edge||box.right>word.x||size>band.height*2)continue;
  if(box.left-edge>Math.max(limit,previous,size*1.6))return false;
  edge=box.right;
  previous=size*1.6;
 }
 return word.x-edge<=Math.max(limit,previous);
}

// Use the word positions, not a whole-screen substring search. Sparse OCR can
// return an avatar, author, timestamp and like count as separate text blocks.
export function screenshotLines(tsv,boxes=[]){
 const words=[];
 boxes=boxes.slice().sort((a,b)=>a.left-b.left);
 for(const record of tsv.split('\n')){
  const fields=record.split('\t');
  if(fields[0]!=='5')continue;
  const [x,y,width,height]=fields.slice(6,10).map(Number);
  const text=fields[11]?.trim();
  if(text&&height>0)words.push({text,x,top:y,bottom:y+height,right:x+width,height});
 }
 const bands=[];
 for(const word of words.sort((a,b)=>a.top-b.top||a.x-b.x)){
  // A large circular avatar can be read as "@" and overlap two rows of text.
  const row=bands.findLast(line=>Math.min(line.bottom,word.bottom)-word.top>=Math.max(line.height,word.height)*0.48);
  if(!row){
   bands.push({...word,words:[word]});
   continue;
  }
  row.words.push(word);
  row.bottom=Math.max(row.bottom,word.bottom);
  row.height=row.bottom-row.top;
 }
 const lines=[];
 for(const band of bands){
  let line;
  for(const word of band.words.sort((a,b)=>a.x-b.x)){
   // Ignore the width of masked emoji between words on the same line.
   // Otherwise two emoji can split a single comment into separate columns.
   if(!line||!sameTextRun(line,word,band,boxes)){
    // A leading emoji moves the first readable word away from the author.
    // Restore the original margin without crossing into another text column.
    let x=word.x;
    for(let i=boxes.length-1;i>=0;i--){
     const box=boxes[i],mid=(box.top+box.bottom)/2;
     if(box.right>x||box.bottom-box.top>band.height*2||mid<band.top||mid>band.bottom)continue;
     if(x-box.right>word.height||box.left<line?.right)break;
     x=box.left;
    }
    line={...word,x};
    lines.push(line);
   }else{
    line.text+=' '+word.text;
    line.right=word.right;
    line.top=Math.min(line.top,word.top);
    line.bottom=Math.max(line.bottom,word.bottom);
    line.height=line.bottom-line.top;
   }
  }
 }
 return lines;
}

const age=/^(?:just now|now|\d+\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|mo|months?|y|yrs?|years?)(?:\s+ago)?)(?=\s|$|[·•])/i;
const control=/^(?:reply|replies|see translation|translate|view (?:all |more )?(?:\d+ )?(?:more )?(?:replies|comments)|hide replies|add a comment|write a reply|liked by|comments|most relevant|top comments|follow(?:ing)?|view profile|share|send|report|like|[\d,.]+[km]? likes?)(?:$|\s|[.…])/i;
const decorations=/^(?:[\s·•|✓✔]|\(edited\)|edited\b|author\b|creator\b)+/i;

function isHeader(text){
 const rest=text.replace(/^\S+\s+/,'').replace(decorations,'').trim();
 return age.test(rest)||/^@[\w.]+$/.test(text);
}

function adjacent(lines,index,step){
 const start=lines[index];
 for(let i=index+step;i>=0&&i<lines.length;i+=step){
  const line=lines[i];
  const scale=Math.max(start.height,line.height);
  if(Math.abs(line.top-start.top)>scale*3.2)continue;
  if(Math.abs(line.x-start.x)>Math.min(line.height,start.height)*1.6)continue;
  if(Math.abs(line.top-start.top)<scale*.55)continue;
  return i;
 }
 return -1;
}

function authorLine(line,key,platform){
 const words=line.text.split(/\s+/);
 const length=key.split(/\s+/).length;
 let offset=0;
 // X shows a display name before the handle and timestamp.
 if(platform==='X / Twitter'&&age.test(words.at(-1))){
  const handle=words.findIndex(w=>w.startsWith('@'));
  if(handle>0)offset=handle;
 }
 const token=words.slice(offset,offset+length).join(' ');
 if(accountKey(token.replace(/:$/,''))!==key)return null;
 const rest=words.slice(offset+length).join(' ').replace(decorations,'').trim();
 const time=rest.match(age);
 const inline=rest.slice(time?.[0].length||0).replace(decorations,'').trim();
 // An inline @mention is not a comment header.
 if(!time&&inline&&token.startsWith('@')&&!token.endsWith(':'))return null;
 if(control.test(inline))return null;
 return {inline,timed:!!time};
}

export function extractComment(lines,username,platform){
 const key=accountKey(username);
 const matches=[];
 let sawAuthor=false;
 // Ignore the post caption and publisher above a visible comments panel.
 const heading=lines.findIndex(line=>/^(?:comments|most recent|most relevant|top comments)(?:\s+[\d,.]+[km]?)?$/i.test(line.text));
 for(let i=heading+1;i<lines.length;i++){
  const author=authorLine(lines[i],key,platform);
  if(!author)continue;
  const before=adjacent(lines,i,-1);
  if(!author.timed&&before!==-1&&isHeader(lines[before].text))continue;
  sawAuthor=true;
  const parts=author.inline?[author.inline]:[];
  let current=i;
  while(parts.length<40){
   const next=adjacent(lines,current,1);
   if(next===-1)break;
   const line=lines[next];
   if(Math.abs(line.x-lines[i].x)>lines[i].height*1.8)break;
   if(control.test(line.text)||age.test(line.text)||isHeader(line.text))break;
   if(parts.length&&line.top-lines[current].bottom>line.height*.95)break;
   if(!/[\p{L}\p{N}]/u.test(line.text))break;
   parts.push(line.text);
   current=next;
  }
  const text=parts.join(' ').trim();
  if(/[\p{L}\p{N}]/u.test(text))matches.push(text);
 }
 if(matches.length===1)return matches[0];
 const name=username.startsWith('@')?username:'@'+username;
 const message=matches.length>1
  ? 'More than one comment by '+name+' is visible. Crop the screenshot to just the comment you are submitting.'
  : sawAuthor
   ? 'We found '+name+' but could not read the comment. Upload a clearer screenshot showing the full comment below the username.'
   : 'We could not find '+name+' as the comment author. Select the username you used or upload a clearer screenshot showing that username and its comment together.';
 throw Object.assign(new Error(message),{status:422,missingAuthor:!sawAuthor});
}

// A near match can only nominate a row for human review. Never use these
// comparisons for account ownership, quota keys, or automatic verification.
export function similarInstagramHandle(observed,expected){
 const a=accountKey(observed),b=accountKey(expected);
 if(![a,b].every(key=>/^[a-z0-9_.]{1,30}$/.test(key)))return false;
 if(a===b)return true;
 if(b.replace(/[^a-z0-9]/g,'').length<5)return false;
 const tokens=key=>key.match(/_+|[^_]/g);
 const left=tokens(a),right=tokens(b);
 if(left.length!==right.length)return false;
 let letters=0,underscores=0;
 for(let i=0;i<left.length;i++){
  const x=left[i],y=right[i];
  if(x===y)continue;
  if(x.startsWith('_')&&y.startsWith('_'))underscores+=Math.abs(x.length-y.length);
  else if(['1il','0o'].some(group=>group.includes(x)&&group.includes(y)))letters++;
  else return false;
 }
 return letters<=1&&underscores<=2;
}

export function instagramCandidate(lines,username){
 const start=lines.findIndex(line=>/^(comments|most recent|most relevant|top comments)(?:\s+[\d,.]+[km]?)?$/i.test(line.text));
 const candidates=[];
 for(const line of lines.slice(start+1)){
  const match=line.text.match(/^([a-z0-9_.]{1,30})\s+(.+)$/i);
  if(!match||!age.test(match[2])||!similarInstagramHandle(match[1],username))continue;
  candidates.push({line,observed:match[1]});
 }
 if(candidates.length!==1)return null;
 const {line,observed}=candidates[0];
 // Bind the comment to this particular header, never another occurrence.
 const index=lines.indexOf(line);
 const comment=extractComment(lines.slice(index),observed,'Instagram');
 return {line,observed,comment};
}
