import {isKnownManufacturer,printedReferenceEvidence,suggestDrugReference} from './drug-reference.mjs';
import {DRAFT_FIELDS,validateDraft,assessCommand} from './draft-contract.mjs';
// Bounded explicit fields and verbatim instruction excerpts, never dosage inference.
const asciiDigits = value => value.replace(/[๐-๙]/gu, digit => String(digit.charCodeAt(0)-0x0e50));
const labels={label:'ชื่อยา',strength:'ความแรง',dose:'จำนวนต่อครั้ง',instructions:'วิธีใช้',times:'เวลา',weekdays:'วัน',startDate:'วันที่เริ่ม',endDate:'วันที่สิ้นสุด',useMode:'ลักษณะการใช้'};
export function draftFromText(text,sourceKind){
  if(typeof text!=='string'||text.length>8000||!['voice','printed_label'].includes(sourceKind))throw Error('MEDIA_TEXT_REJECTED');
  const fields=Object.fromEntries(DRAFT_FIELDS.map(k=>[k,{value:null,evidence:null}])),issues=new Set();
  const lines=text.normalize('NFC').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  for(const [key,label] of Object.entries(labels)){
    const pattern=new RegExp('^'+label+'\\s*[:：]\\s*(.*)$');
    const found=lines.filter(l=>pattern.test(l));
    if(found.length!==1){if(found.length>1)issues.add('conflicting');continue;}
    const line=found[0],raw=line.match(pattern)[1].trim();if(!raw||line.length>500)continue;
    let value=raw;
    if(key==='times')value=asciiDigits(raw).split(',').map(s=>s.trim());
    if(key==='weekdays')value=asciiDigits(raw).split(',').map(s=>/^\s*[0-6]\s*$/.test(s)?Number(s):NaN);
    if(key==='startDate'||key==='endDate')value=asciiDigits(raw);
    if(key==='useMode')value=raw==='ตามเวลา'?'scheduled':raw==='เมื่อมีอาการ'?'as_needed':null;
    if(value===null)continue;
    const candidate={...fields,[key]:{value,evidence:line}},draft={schemaVersion:1,sourceKind,items:[{fields:candidate,issues:[]}]};
    if(validateDraft(draft).ok)fields[key]=candidate[key];else issues.add('ambiguous');
  }
  // Printed packaging only: literal brand + strength on the same line, or a
  // repeated printed brand directly beside a strength/ingredient line. No
  // medicine dictionary, spelling repair, patient-name or regimen inference.
  if(sourceKind==='printed_label'){
    // Capture a literal per-capsule strength, never the package count or a dose.
    const perCapsule = lines.filter(line => /^ในยาแคปซูลละ/u.test(line));
    if (perCapsule.length && !lines.some(line => /^ความแรง\s*[:：]/u.test(line))) {
      const matches = perCapsule.map(line => line.match(/^ในยาแคปซูลละ\s*([๐-๙0-9]+(?:[.][๐-๙0-9]+)?\s*มิลลิกรัม)$/u));
      if (perCapsule.every(line => line.length <= 120) && matches.every(Boolean) && new Set(matches.map(match => match[1])).size === 1) {
        fields.strength = {value: matches[0][1], evidence: perCapsule[0]};
      } else {
        issues.add('ambiguous');
      }
    }
    // A supplement product title is literal identity evidence even when no
    // ingredient strength is printed. Net weight is never a strength.
    const titles=lines.map(line=>({line,match:line.match(/^([A-Z][A-Za-z0-9®™ -]{2,79})\s+Dietary Supplement$/u)})).filter(x=>x.match);
    const names=[...new Set(titles.map(x=>x.match[1].trim()))];
    if(names.length===1&&fields.label.value===null&&!lines.some(l=>/^ชื่อยา\s*[:：]/u.test(l))){
      fields.label={value:names[0],evidence:titles[0].line};
      issues.add('ambiguous');
    }else if(names.length>1){issues.add('conflicting');}
    const brand=/^[A-Z][A-Za-z0-9-]{2,39}(?:\s+\d{1,4})?(?:[®™])?$/u;
    const strength=/^(?:[A-Za-z][A-Za-z -]{1,60}\s+)?(\d+(?:\.\d+)?\s*(?:mg|mcg|µg|g|มก\.))$/iu;
    const pairs=[];
    for(let i=0;i<lines.length;i++){
      const inline=lines[i].match(/^([A-Z][A-Za-z0-9-]{2,39}(?:[®™])?)\s+(\d+(?:\.\d+)?\s*(?:mg|mcg|µg|g|มก\.))$/u);
      if(inline&&!isKnownManufacturer(inline[1]))pairs.push({label:inline[1],strength:inline[2],labelEvidence:lines[i],strengthEvidence:lines[i]});
      if(brand.test(lines[i])&&!isKnownManufacturer(lines[i])){
        for(const neighbor of [lines[i-1],lines[i+1]]){
          const matched=neighbor?.match(strength);
          if(matched)pairs.push({label:lines[i],strength:matched[1],labelEvidence:lines[i],strengthEvidence:neighbor,repeated:true,index:i});
        }
      }
    }
    const repeated=pairs.filter(p=>p.repeated&&new Set(pairs.filter(q=>q.label===p.label&&q.strength===p.strength).map(q=>q.index)).size>=2);
    // An ingredient-strength neighbor is evidence for strength, not a second brand.
    const accepted=[...repeated,...pairs.filter(p=>!p.repeated&&!repeated.some(q=>q.strengthEvidence===p.labelEvidence))];
    const reference=printedReferenceEvidence(lines);
    if(reference){
      // A repeated exact registry name plus repeated ingredient/strength is
      // stronger than isolated unlabelled OCR tokens. Competing repeated pairs
      // still conflict; never override explicit labelled fields below.
      if(!accepted.some(p=>p.repeated&&p.label.toUpperCase()!==reference.label.value.toUpperCase())){
        if(accepted.some(p=>p.label.toUpperCase()!==reference.label.value.toUpperCase()))issues.add('possible_duplicate');
        accepted.splice(0,accepted.length);
      }
      accepted.push({label:reference.label.value,strength:reference.strength.value,labelEvidence:reference.label.evidence,strengthEvidence:reference.strength.evidence});issues.add('ambiguous');
    }
    for(const key of ['label','strength']){
      const candidates=[...new Set(accepted.map(p=>p[key]))];
      const explicit=lines.some(l=>new RegExp('^'+labels[key]+'\\s*[:：]').test(l));
      if(candidates.length>1||(fields[key].value!==null&&candidates.length===1&&fields[key].value!==candidates[0])){
        fields[key]={value:null,evidence:null};issues.add('conflicting');
      }else if(!explicit&&candidates.length===1){
        const p=accepted.find(p=>p[key]===candidates[0]);
        fields[key]={value:p[key],evidence:p[key+'Evidence']};
      }
    }
  }
  // Preserve one explicit natural instruction line for human review. Do not split
  // it into doses, frequencies or clock times; patient names are not drug labels.
  const instructionLines=lines.filter(line=>/^(?:รับประทาน|ใช้ภายนอก)(?:\s|ครั้งละ|วันละ|ก่อน|หลัง|เฉพาะ)/u.test(line));
  if(instructionLines.length>1){
    fields.instructions={value:null,evidence:null};issues.add('conflicting');
  }else if(instructionLines.length===1){
    const first=instructionLines[0],following=lines[lines.indexOf(first)+1];
    const line=following&&/^(?:ก่อนนอน|(?:ก่อน|หลัง|พร้อม)อาหาร(?:เช้า|กลางวัน|เย็น)?)$/u.test(following)?first+' '+following:first;
    if(fields.instructions.value!==null&&fields.instructions.value!==line){
      fields.instructions={value:null,evidence:null};issues.add('conflicting');
    }else if(!issues.has('conflicting')&&line.length<=500){
      const candidate={value:line,evidence:line};
      const draft={schemaVersion:1,sourceKind,items:[{fields:{...fields,instructions:candidate},issues:[]}]};
      if(validateDraft(draft).ok)fields.instructions=candidate;
    }
  }
  // PRN language anywhere prevents fixed-time activation, including conflicting labels.
  if(/เมื่อมีอาการ|ตามอาการ|\bPRN\b/iu.test(text)){
    fields.useMode={value:'as_needed',evidence:lines.find(l=>/เมื่อมีอาการ|ตามอาการ|\bPRN\b/iu.test(l))?.slice(0,500)??'PRN'};
    fields.times={value:null,evidence:null};issues.add('unsupported_regimen');
  }
  if(DRAFT_FIELDS.some(k=>fields[k].value===null))issues.add('unreadable');
  const notes=[];
  if(sourceKind==='printed_label'){
    const suggestion=!lines.some(l=>/^ชื่อยา\s*[:：]/u.test(l))?suggestDrugReference(lines,fields.strength.value):null;
    if(suggestion&&fields.label.value!==null&&fields.label.value.replace(/\s/gu,'').toUpperCase()!==suggestion.name.replace(/\s/gu,'').toUpperCase()){fields.label={value:null,evidence:null};issues.add('conflicting');}
    if(suggestion&&fields.label.value===null){notes.push({kind:'name_candidate',text:`ชื่อเสนอจากฐานอ้างอิง: ${suggestion.name} (similarity ${suggestion.score}; ต้องตรวจฉลากยืนยัน)`,evidence:suggestion.evidence});issues.add('ambiguous');}
    // Retain only botanical excerpts, never the whole hospital/patient header.
    for(const line of lines){
      const herb=line.match(/(?:ใบ|ราก|ดอก|ผล|เปลือก|เมล็ด)[ก-๙]{2,50}(?:แคปซูล|ผง|สกัด)/u);
      if(fields.label.value===null&&herb&&notes.length<8)notes.push({kind:'herb',text:herb[0],evidence:herb[0]});
    }
  }
  if(sourceKind==='printed_label'&&fields.label.value===null&&!lines.some(l=>/^ชื่อยา\s*[:：]/u.test(l))){
    // Literal botanical product names are valid labels too. No plant dictionary,
    // indication-to-identity conversion, or removal of ambiguous trailing text.
    const herbs=lines.map(line=>line.match(/^(?:(?:ชื่อสมุนไพร|สมุนไพร)\s*[:：]\s*)?((?:ใบ|ราก|ดอก|ผล|เปลือก|เมล็ด)[ก-๙]{2,50}?(?:แคปซูล|ผง|สกัด))(?=\s|$)/u)?.[1]).filter(Boolean);
    const unique=[...new Set(herbs)];
    if(unique.length===1&&!issues.has('conflicting')){fields.label={value:unique[0],evidence:unique[0]};issues.add('ambiguous');}
    else if(unique.length>1)issues.add('conflicting');
  }
  if(sourceKind==='voice'){
    // Keep ASR spelling verbatim. A symptom phrase is not a drug identity.
    const joined=lines.join(' '),start=joined.search(/(?:รับประทาน|รับทาน|ทานครั้งละ|ใช้ภายนอก)/u);
    if(start>=0){
      const excerpt=joined.slice(start).trim();
      if(excerpt.length<=500&&fields.instructions.value===null&&!instructionLines.length){fields.instructions={value:excerpt,evidence:excerpt};issues.add('ambiguous');}
      const prefix=joined.slice(0,start).trim();
      if(prefix&&prefix.length<=500&&/(?:อาการ|แก้|ปวด|ไอ|ท้อง)/u.test(prefix)){notes.push({kind:'symptom',text:prefix,evidence:prefix});issues.add('ambiguous');}
    }
  }
  const draft={schemaVersion:1,sourceKind,items:[{fields,issues:[...issues],...(notes.length?{notes}:{} )}]};
  if(!validateDraft(draft).ok)throw Error('MEDIA_EXTRACTION_REJECTED');
  return JSON.stringify(draft);
}
// P2-08 recognition foundation. Exact whole utterances; no target guessing or writes.
export function recognizeVoiceCommand(text){
  const clean=typeof text==='string'&&text.length<=500?text.normalize('NFC').trim():'';
  const intent=({'ดูตารางวันนี้':'view_today','ดูยาที่เหลือ':'view_remaining','กินยาแล้ว':'report_taken','ยังไม่ได้กินยา':'report_not_taken'})[clean]??'unknown';
  const command={schemaVersion:1,intent,targetLabel:null,ambiguous:['report_taken','report_not_taken'].includes(intent)};
  return {command,assessment:assessCommand(command,{resolvedTargets:0})};
}
