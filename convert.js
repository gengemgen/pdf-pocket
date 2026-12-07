import { PDFDocument } from './vendor/pdf/pdf-lib.js';
import { readDocx, writeDocx, archiveFiles } from './documents.js';
import { layoutText, textCanvas, drawTextPDF, encodeCanvas, requireText, readPlainText, readRtf, writeRtf } from './text-layout.js';

const MiB = 1024 * 1024;
const supported = {
  image: ['pdf','docx','jpg','png','txt','rtf','zip'],
  pdf: ['docx','jpg','png','txt','rtf','zip'],
  word: ['pdf','txt','rtf','jpg','png','zip'],
  text: ['pdf','docx','txt','rtf','jpg','png','zip'],
  rtf: ['pdf','docx','txt','jpg','png','zip'],
  other: ['zip']
};
const plain = new Set(['txt','text','md','markdown','csv','tsv','log','json','xml','yaml','yml']);
const photo = new Set(['jpg','jpeg','png','webp','avif','heic','heif','gif','bmp','tif','tiff']);
const mime = {pdf:'application/pdf',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt:'text/plain',rtf:'application/rtf',png:'image/png',jpg:'image/jpeg',zip:'application/zip'};

function info(kind) { return {kind,formats:[...supported[kind]]}; }
function ascii(bytes) { return String.fromCharCode(...bytes); }

export async function inspect(file) {
  if (!(file instanceof Blob)) throw Error('Choose a file from this device.');
  if (file.size > 96 * MiB) throw Error('Choose a file no larger than 96 MiB.');
  if (file.size > 64 * MiB) return info('other');
  const ext = (file.name || '').split('.').pop().toLowerCase();
  const prefix = new Uint8Array(await file.slice(0,1024).arrayBuffer());
  const header = ascii(prefix);
  if (ext === 'pdf' || file.type === mime.pdf || /(?:^|[\r\n])%PDF-\d/.test(header)) return info('pdf');
  if (ext === 'docx' || file.type === mime.docx) return info('word');
  if (ext === 'rtf' || header.startsWith('{\\rtf')) return info('rtf');
  if (plain.has(ext) || file.type.startsWith('text/')) return info('text');
  if (photo.has(ext) || file.type.startsWith('image/') ||
      header.startsWith('\x89PNG\r\n\x1a\n') || header.startsWith('\xff\xd8\xff') ||
      /^GIF8[79]a/.test(header) || /^RIFF[\s\S]{4}WEBP/.test(header) ||
      /^.{4}ftyp(?:heic|heix|mif1|avif)/s.test(header)) return info('image');
  return info('other');
}

// A mobile browser's default <img> behavior flattens animation to one frame.
// Check the containers whose still and animated versions share an extension.
async function ensureStill(file) {
  const header = new Uint8Array(await file.slice(0,48).arrayBuffer());
  const label = ascii(header);
  const multiple = () => { throw Error('This file contains multiple frames. Choose a still picture, or ZIP to keep all frames.'); };
  if (label.includes('WEBPVP8X') && (header[20] & 2)) multiple();
  if (/^.{4}ftyp(?:avis|msf1|hevc|hevx)/s.test(label)) multiple();
  if (label.startsWith('\x89PNG')) {
    const bytes = new Uint8Array(await file.arrayBuffer()), view = new DataView(bytes.buffer);
    for (let i=8; i+12<=bytes.length;) {
      const length = view.getUint32(i), code = ascii(bytes.subarray(i+4,i+8));
      if (code === 'acTL' && length === 8 && i+16 <= bytes.length && view.getUint32(i+8)>1) multiple();
      if (code === 'IDAT' || code === 'IEND') break;
      i += length + 12;
    }
  } else if (/^GIF8[79]a/.test(label)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let i = 13 + (bytes[10] & 128 ? 3 * (2 ** ((bytes[10] & 7) + 1)) : 0), count = 0;
    const skipBlocks = () => { while (i<bytes.length) { const n=bytes[i++]; if (!n) break; i+=n; } };
    while (i<bytes.length) {
      const tag=bytes[i++];
      if (tag===0x3b) break;
      if (tag===0x21) { i++; skipBlocks(); continue; }
      if (tag!==0x2c || i+9>bytes.length) break;
      if (++count>1) multiple();
      const packed=bytes[i+8]; i+=9;
      if (packed & 128) i+=3*(2**((packed&7)+1));
      i++; skipBlocks();
    }
  } else if (label.startsWith('II*\0') || label.startsWith('MM\0*')) {
    const bytes = new DataView(await file.arrayBuffer()), little = label[0] === 'I';
    const dir = bytes.getUint32(4,little);
    if (dir + 2 <= bytes.byteLength) {
      const next = dir + 2 + 12 * bytes.getUint16(dir,little);
      if (next + 4 <= bytes.byteLength && bytes.getUint32(next,little) !== 0) multiple();
    }
  }
}

function makeCanvas(width,height,white) {
  const canvas = document.createElement('canvas');
  canvas.width=width; canvas.height=height;
  const ctx=canvas.getContext('2d');
  if (!ctx) throw Error('There is not enough memory to draw this page. Try a smaller file.');
  if (white) { ctx.fillStyle='#fff'; ctx.fillRect(0,0,width,height); }
  return canvas;
}

async function photoCanvas(blob, white) {
  await ensureStill(blob);
  const url = URL.createObjectURL(blob), img = new Image();
  try {
    img.src=url;
    try { await img.decode(); }
    catch { throw Error('This browser could not decode the picture. Try a JPEG or PNG copy, or choose ZIP to keep the original.'); }
    const w=img.naturalWidth, h=img.naturalHeight;
    if (!(w>0 && h>0)) throw Error('This picture has no readable pixels.');
    const scale=Math.min(1,4096/Math.max(w,h),Math.sqrt(12_000_000/(w*h)));
    const canvas=makeCanvas(Math.max(1,Math.round(w*scale)),Math.max(1,Math.round(h*scale)),white);
    const ctx=canvas.getContext('2d'); ctx.imageSmoothingQuality='high';
    ctx.drawImage(img,0,0,canvas.width,canvas.height);
    return canvas;
  } finally { img.removeAttribute('src'); URL.revokeObjectURL(url); }
}

function nameStem(name) {
  const dot=name.lastIndexOf('.');
  return (dot>0 ? name.slice(0,dot) : name).replace(/[/\\\u0000-\u001f]/g,'_').slice(0,140) || 'Converted';
}
function result(blob,stem,format) { return new File([blob],stem+'.'+format,{type:mime[format]}); }
function imageName(stem,page,count) { return count===1 ? stem : stem+'-'+String(page+1).padStart(3,'0'); }
function dispose(canvas) { canvas.width=1; canvas.height=1; }

async function textResult(raw, format, stem, progress) {
  const text=requireText(raw);
  if (format==='txt') return [result(text,stem,format)];
  if (format==='docx') return [result(await writeDocx({text}),stem,format)];
  if (format==='rtf') return [result(writeRtf(text),stem,format)];
  const pages=layoutText(text);
  if (format==='pdf') {
    const pdf=await PDFDocument.create();
    await drawTextPDF(pdf,pages,progress);
    return [result(await pdf.save(),stem,format)];
  }
  const files=[];
  let total=0;
  for (const [i,lines] of pages.entries()) {
    progress('Writing image '+(i+1)+' of '+pages.length+'…');
    const canvas=textCanvas(lines);
    try {
      const blob=await encodeCanvas(canvas,mime[format]);
      total+=blob.size; checkOutputSize(total);
      files.push(result(blob,imageName(stem,i,pages.length),format));
    } finally { dispose(canvas); }
  }
  return files;
}

function checkOutputSize(total) {
  if (total>96*MiB) throw Error('The combined output exceeds 96 MiB. Choose a shorter document.');
}

async function openPDF(file) {
  const lib=await import('./vendor/pdf/pdf.mjs');
  const path=new URL('./vendor/pdf/',import.meta.url);
  lib.GlobalWorkerOptions.workerSrc=new URL('pdf.worker.mjs',path).href;
  const task=lib.getDocument({data:new Uint8Array(await file.arrayBuffer()),cMapUrl:new URL('cmaps/',path).href,cMapPacked:true,
    standardFontDataUrl:new URL('standard_fonts/',path).href,wasmUrl:new URL('wasm/',path).href,iccUrl:new URL('iccs/',path).href,
    isEvalSupported:false, enableXfa:false, useSystemFonts:false, isOffscreenCanvasSupported:false, isImageDecoderSupported:false});
  try {
    const doc=await task.promise;
    if (doc.numPages<1 || doc.numPages>100) throw Error('Choose a PDF with 1 to 100 pages.');
    const permissions=await doc.getPermissions();
    if (permissions && !permissions.includes(lib.PermissionFlag.COPY)) throw Error('This PDF restricts content extraction. Choose an unlocked copy.');
    return doc;
  } catch (err) {
    await task.destroy();
    if (err.name==='PasswordException') throw Error('This PDF requires a password. Choose an unlocked copy.');
    if (err.name==='InvalidPDFException') throw Error('This PDF is damaged or unreadable.');
    throw err;
  }
}

async function pdfCanvas(page) {
  const base=page.getViewport({scale:1});
  if (!(base.width>=1 && base.height>=1 && Number.isFinite(base.width+base.height))) throw Error('A PDF page has invalid dimensions.');
  const viewport=page.getViewport({scale:Math.min(2,2400/Math.max(base.width,base.height))});
  const canvas=makeCanvas(Math.max(1,Math.ceil(viewport.width)),Math.max(1,Math.ceil(viewport.height)),true);
  try {
    await page.render({canvas,canvasContext:canvas.getContext('2d'),viewport,background:'rgb(255,255,255)'}).promise;
    return canvas;
  } catch (err) { dispose(canvas); throw err; }
}

async function embeddedText(page) {
  const content=await page.getTextContent();
  let text='', previous;
  for (const item of content.items) {
    if (typeof item.str!=='string') continue;
    // Most PDF.js text runs already include their spaces. Account for separately
    // positioned runs on the same baseline (common in slides and forms).
    if (previous && !previous.hasEOL && !/\s$/.test(text) && !/^\s/.test(item.str) &&
        Math.abs(previous.transform[5]-item.transform[5])<1 &&
        item.transform[4]-(previous.transform[4]+previous.width)>Math.max(1,item.height*0.16)) text+=' ';
    text+=item.str+(item.hasEOL?'\n':''); previous=item;
  }
  return text.trim();
}

function recognizedPage(found, embedded) {
  const recognized = found.trim();
  if (!recognized) return embedded;
  if (!embedded.trim()) return recognized;
  // OCR may omit a small, isolated printed footer or caption. Keep reliable
  // embedded text when it was absent from the recognizer's page reading.
  const normalized = s => s.normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
  const reading = normalized(recognized);
  const missing = embedded.split(/\r?\n/).map(s => s.trim())
    .filter(line => line && !reading.includes(normalized(line)));
  return [recognized,...missing].join('\n');
}

async function convertPages({count, imageAt, textAt, stem, format, pageImages, recognizeEveryPage, progress, cleanPage}) {
  if (count<1 || count>100) throw Error('Choose a document with 1 to 100 pages.');
  const asText=format==='txt'||format==='rtf'||(format==='docx'&&!pageImages);
  const pdf=format==='pdf'?await PDFDocument.create():null;
  const files=[], pictures=[], text=[];
  let total=0, length=0;
  for (let i=0;i<count;i++) {
    progress('Reading page '+(i+1)+' of '+count+'…');
    let canvas;
    try {
      if (asText) {
        const embedded=textAt?await textAt(i):'';
        let words=embedded;
        if (!embedded.trim()||recognizeEveryPage) {
          canvas=await imageAt(i,true);
          const {recognize}=await import('./ocr.js');
          const found=await recognize(await encodeCanvas(canvas,'image/png'),progress);
          words=recognizedPage(found,embedded);
        }
        length+=words.length+2;
        if (length>1_000_000) throw Error('The extracted text exceeds one million characters.');
        text.push(words);
      } else {
        canvas=await imageAt(i,format!=='png');
        const blob=await encodeCanvas(canvas,format==='png'?mime.png:mime.jpg);
        total+=blob.size; checkOutputSize(total);
        if (pdf) {
          const picture=await pdf.embedJpg(await blob.arrayBuffer());
          const scale=792/Math.max(picture.width,picture.height);
          const width=picture.width*scale, height=picture.height*scale;
          pdf.addPage([width,height]).drawImage(picture,{x:0,y:0,width,height});
        } else if (format==='docx') pictures.push({blob,width:canvas.width,height:canvas.height});
        else files.push(result(blob,imageName(stem,i,count),format));
      }
    } finally { if (canvas) dispose(canvas); if (cleanPage) cleanPage(); }
  }
  if (asText) return textResult(text.join('\n\n'),format,stem,progress);
  if (pdf) return [result(await pdf.save(),stem,format)];
  if (format==='docx') return [result(await writeDocx({images:pictures}),stem,format)];
  return files;
}

export async function convert(file,format,{pageImages=true,recognizeEveryPage=false,onProgress=()=>{}}={}) {
  const {kind,formats}=await inspect(file);
  if (!formats.includes(format)) throw Error('Choose an available format for this file.');
  const stem=nameStem(file.name||'Converted');
  if (format==='zip') return [result(await archiveFiles([file]),stem,format)];
  const options={stem,format,pageImages,recognizeEveryPage,progress:onProgress};
  if (kind==='pdf') {
    const doc=await openPDF(file);
    let active;
    async function pageAt(i) {
      if (!active || active.pageNumber!==i+1) active=await doc.getPage(i+1);
      return active;
    }
    try {
      return await convertPages({...options,count:doc.numPages,
        imageAt:async i=>pdfCanvas(await pageAt(i)),textAt:async i=>embeddedText(await pageAt(i)),
        cleanPage:()=>{ if (active) active.cleanup(); active=null; }});
    } finally { await doc.destroy(); }
  }
  if (kind==='image') return convertPages({...options,count:1,imageAt:(_,white)=>photoCanvas(file,white)});
  if (kind==='word') {
    const doc=await readDocx(file);
    if (doc.images.length && !doc.text.trim()) {
      return convertPages({...options,count:doc.images.length,imageAt:(i,white)=>photoCanvas(doc.images[i],white)});
    }
    return textResult(doc.text,format,stem,onProgress);
  }
  if (file.size>4*MiB) throw Error('Plain text and RTF inputs can be up to 4 MiB.');
  const bytes=new Uint8Array(await file.arrayBuffer());
  return textResult(kind==='rtf'?readRtf(bytes):readPlainText(bytes),format,stem,onProgress);
}
