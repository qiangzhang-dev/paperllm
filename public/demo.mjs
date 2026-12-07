// An original, synthetic two-page reading fixture. No network requests or outside assets.
export function makeDemoPdf(){
 const pages=[
 ['PaperDesk Reading Tour','A synthetic paper for trying the local reader','1. Method','Open an original PDF, highlight a sentence, and save a note.','The example method compares two reading conditions.','A result on the next page illustrates a source citation.'],
 ['Results and limitations','2. Illustrative results (invented for this demo)','Condition A: 12 correct answers out of 20.','Condition B: 16 correct answers out of 20.','The improvement is 4 answers (20 percentage points).','These numbers are a software fixture, not research evidence.']];
 const obj=[];const add=s=>{obj.push(s);return obj.length;};
 add('<< /Type /Catalog /Pages 2 0 R >>');add('<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>');
 for(const [i,lines] of pages.entries()){let stream='q 0.90 0.94 0.89 rg 42 726 510 24 re f Q\n';for(const [j,line] of lines.entries()){const escaped=line.replace(/([\\()])/g,'\\$1');stream+='BT /F1 '+(j===0?24:j===2?17:13)+' Tf 0.12 0.22 0.18 rg 48 '+(698-j*48)+' Td ('+escaped+') Tj ET\n';}stream+='BT /F1 10 Tf 48 42 Td (PaperDesk / demo / page '+(i+1)+') Tj ET\n';add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 792] /Resources << /Font << /F1 7 0 R >> >> /Contents '+(4+i*2)+' 0 R >>');add('<< /Length '+stream.length+' >>\nstream\n'+stream+'endstream');}
 add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');let out='%PDF-1.4\n',offset=[0];obj.forEach((v,i)=>{offset.push(out.length);out+=(i+1)+' 0 obj\n'+v+'\nendobj\n';});const pos=out.length;out+='xref\n0 '+offset.length+'\n0000000000 65535 f \n'+offset.slice(1).map(x=>String(x).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+offset.length+' /Root 1 0 R >>\nstartxref\n'+pos+'\n%%EOF\n';return new TextEncoder().encode(out);
}
