// Use the device's shaping and fallback fonts for international text. Pages
// containing characters outside Helvetica's repertoire also get a Unicode
// text layer, so their words can be copied and extracted from the saved PDF.
import {
  StandardFonts, PDFHexString, beginText, endText, setFontAndSize,
  setTextMatrix, setTextRenderingMode, setCharacterSqueeze, showText,
  pushGraphicsState, popGraphicsState
} from './vendor/pdf/pdf-lib.js';

const W = 612, H = 792, margin = 42, size = 12, leading = 17;
const font = size + 'px Helvetica, Arial, sans-serif';
const slots = Math.floor((H - 2 * margin) / leading);

export function requireText(text) {
  if (!text.trim()) throw Error('No readable text was found. Choose page images to preserve the appearance.');
  if (text.length > 1_000_000) throw Error('Editable documents can contain up to one million characters.');
  return text.replace(/\r\n?/g, '\n');
}

export function readPlainText(bytes) {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  try {
    const text = new TextDecoder(encoding, {fatal:true}).decode(bytes);
    if (text.includes('\0')) throw Error();
    return text;
  } catch { throw Error('Save the source text as UTF-8 or BOM-marked UTF-16.'); }
}

export function writeRtf(text) {
  const escaped = text.replace(/[\\{}\n\t\u0080-\uffff]/g, ch => {
    if (ch === '\n') return '\\par\n';
    if (ch === '\t') return '\\tab ';
    const n = ch.charCodeAt(0);
    return n < 128 ? '\\' + ch : '\\u' + (n > 32767 ? n - 65536 : n) + '?';
  });
  return new Blob(['{\\rtf1\\ansi\\ansicpg1252\\uc1 ', escaped, '}'], {type:'application/rtf'});
}

const destinations = new Set(('fonttbl colortbl stylesheet info pict object header footer headerl headerr footerl footerr ' +
  'footnote annotation fldinst listtable listoverridetable generator xmlnstbl datastore themedata colorschememapping ' +
  'shp shpinst nonshppict filetbl rsidtbl revtbl latentstyles').split(' '));

const fontCharsetEncodings = new Map([
  [0,null], [1,null], [77,'macintosh'], [128,'shift_jis'], [129,'euc-kr'],
  [134,'gbk'], [136,'big5'], [161,'windows-1253'], [162,'windows-1254'],
  [163,'windows-1258'], [177,'windows-1255'], [178,'windows-1256'],
  [186,'windows-1257'], [204,'windows-1251'], [222,'windows-874'], [238,'windows-1250']
]);
function codepage(number) {
  const special = {932:'shift_jis',936:'gbk',949:'euc-kr',950:'big5',10000:'macintosh',65001:'utf-8'};
  return special[number] || ('windows-' + number);
}

export function readRtf(bytes) {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  if (!raw.startsWith('{\\rtf')) throw Error('This file does not contain a readable RTF document.');
  const groups = [], result = [], chunk = [];
  const fontEncodings = new Map();
  let defaultFace = 0, fallback = 0;
  let state = {skip:false, uc:1, cp:'windows-1252', face:0, fontTable:false};
  const punctuation = {par:'\n', line:'\n', page:'\n\n', tab:'\t', cell:'\t', row:'\n', emdash:'—', endash:'–',
    lquote:'‘', rquote:'’', ldblquote:'“', rdblquote:'”', bullet:'•'};
  function flush() {
    if (chunk.length) {
      try { result.push(new TextDecoder(fontEncodings.get(state.face) ?? state.cp).decode(Uint8Array.from(chunk))); }
      catch { throw Error('The RTF uses an unsupported text encoding. Export it as Unicode text first.'); }
      chunk.length = 0;
    }
  }
  function emitByte(b) {
    if (fallback) fallback--;
    else if (!state.skip) chunk.push(b);
  }
  const token = /\\([a-zA-Z]+)(-?\d+)? ?/y;
  for (let i = 0; i < raw.length;) {
    const c = raw[i++];
    if (c === '{') { flush(); groups.push(state); state = {...state}; if (groups.length > 256) throw Error('The RTF nesting is too deep.'); continue; }
    if (c === '}') {
      flush();
      if (!groups.length) throw Error('The RTF has unbalanced groups.');
      state = groups.pop(); continue;
    }
    if (c === '\r' || c === '\n') continue;
    if (c !== '\\') { emitByte(c.charCodeAt(0)); continue; }
    const symbol = raw[i];
    if (symbol === "'") {
      const hex = raw.slice(i + 1, i + 3);
      if (!/^[a-f0-9]{2}$/i.test(hex)) throw Error('The RTF contains an invalid byte.');
      emitByte(parseInt(hex,16)); i += 3; continue;
    }
    token.lastIndex = i - 1;
    const match = token.exec(raw);
    if (!match) {
      i++;
      if (symbol === '*') { flush(); state.skip = true; }
      else if ('{}\\'.includes(symbol)) emitByte(symbol.charCodeAt(0));
      else if (symbol === '~') emitByte(0xa0);
      else if (symbol === '_') emitByte(0x2d);
      continue;
    }
    flush(); i = token.lastIndex;
    const key = match[1], n = Number(match[2]);
    if (key === 'bin') {
      if (!Number.isInteger(n) || n < 0 || i + n > raw.length) throw Error('The RTF contains invalid binary data.');
      i += n;
    } else if (key === 'fonttbl') { state.skip = true; state.fontTable = true; }
    else if (destinations.has(key)) state.skip = true;
    else if (key === 'deff') { state.face = n; defaultFace = n; }
    else if (key === 'plain') state.face = defaultFace;
    else if (key === 'f') state.face = n;
    else if (key === 'fcharset' && state.fontTable) {
      const encoding = fontCharsetEncodings.has(n) ? fontCharsetEncodings.get(n) : 'unsupported-charset-' + n;
      fontEncodings.set(state.face,encoding);
    } else if (key === 'cpg' && state.fontTable) fontEncodings.set(state.face,codepage(n));
    else if (key === 'uc' && n >= 0 && n <= 255) state.uc = n;
    else if (key === 'ansicpg') state.cp = codepage(n);
    else if (key === 'mac') state.cp = 'macintosh';
    else if (!state.skip && key === 'u') { result.push(String.fromCharCode(n & 65535)); fallback = state.uc; }
    else if (!state.skip && Object.hasOwn(punctuation,key)) result.push(punctuation[key]);
  }
  flush();
  if (groups.length) throw Error('The RTF file ended before the document was complete.');
  return result.join('');
}

function context2d(canvas) {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('There is not enough memory to draw a page. Try a smaller file.');
  return ctx;
}

export function layoutText(text) {
  const ctx = context2d(document.createElement('canvas'));
  ctx.font = font;
  const width = W - 2 * margin, pages = [[]];
  function add(line) {
    let page = pages[pages.length - 1];
    if (page.length >= slots) { page = []; pages.push(page); }
    if (pages.length > 100) throw Error('This document would exceed the 100-page limit.');
    page.push(line);
  }
  const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined,{granularity:'grapheme'}) : null;
  for (const paragraph of text.replace(/\t/g, '    ').split('\n')) {
    let line = '';
    for (const token of paragraph.match(/\S+|\s+/gu) || []) {
      if (ctx.measureText(line + token).width <= width) { line += token; continue; }
      if (line) { add(line.trimEnd()); line = ''; }
      if (!token.trim()) continue;
      if (ctx.measureText(token).width <= width) { line = token; continue; }
      const letters = graphemes ? graphemes.segment(token) : token;
      for (const item of letters) {
        const letter = typeof item === 'string' ? item : item.segment;
        if (line && ctx.measureText(line + letter).width > width) { add(line); line = ''; }
        line += letter;
      }
    }
    add(line.trimEnd());
  }
  return pages;
}

export function textCanvas(lines) {
  const canvas = document.createElement('canvas');
  canvas.width = W * 2; canvas.height = H * 2;
  const ctx = context2d(canvas);
  ctx.scale(2,2); ctx.fillStyle = 'white'; ctx.fillRect(0,0,W,H);
  ctx.fillStyle = 'black'; ctx.font = font; ctx.textAlign = 'left';
  lines.forEach((line,i) => ctx.fillText(line,margin,margin + size + i * leading));
  return canvas;
}

export function encodeCanvas(canvas, mime) {
  return new Promise((resolve,reject) => {
    canvas.toBlob(blob => blob && blob.type === mime ? resolve(blob) : reject(Error('This browser could not encode that image.')), mime, 0.91);
  });
}

function release(canvas) { canvas.width = 1; canvas.height = 1; }

function unicodeHex(s) {
  return Array.from({length:s.length}, (_,i) => s.charCodeAt(i).toString(16).padStart(4,'0')).join('');
}

// Each Type 3 font covers up to 255 Unicode scalars. The visible shapes come
// from the platform text renderer. ToUnicode maps supply the original text.
function makeTextLayer(pdf, lines) {
  const {context} = pdf, codes = new Map(), fonts = [];
  const chars = [...new Set(lines.join(''))];
  const emptyGlyph = context.register(context.stream('600 0 d0'));
  for (let start = 0; start < chars.length; start += 255) {
    const group = chars.slice(start,start + 255), index = fonts.length;
    const glyphs = {}, differences = [1], widths = [], map = [];
    group.forEach((c,i) => {
      const code = i + 1, hex = code.toString(16).padStart(2,'0');
      codes.set(c,{index,hex});
      glyphs['g' + code] = emptyGlyph; differences.push('g' + code); widths.push(600);
      map.push('<' + hex + '> <' + unicodeHex(c) + '>');
    });
    const sections = [];
    for (let i = 0; i < map.length; i += 100) {
      const entries = map.slice(i,i+100);
      sections.push(entries.length + ' beginbfchar\n' + entries.join('\n') + '\nendbfchar');
    }
    const cmap = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n' +
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /DeviceText def\n/CMapType 2 def\n' +
      '1 begincodespacerange\n<00> <FF>\nendcodespacerange\n' + sections.join('\n') +
      '\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend';
    fonts.push(context.register(context.obj({Type:'Font', Subtype:'Type3', Name:'DeviceText' + index,
      FontBBox:[0,-200,600,900], FontMatrix:[0.001,0,0,0.001,0,0], FirstChar:1, LastChar:group.length,
      Encoding:{Type:'Encoding',Differences:differences}, Widths:widths, CharProcs:glyphs, Resources:{},
      ToUnicode:context.register(context.flateStream(cmap))})));
  }
  return {codes,fonts};
}

export async function drawTextPDF(pdf, pages, onProgress) {
  const helvetica = await pdf.embedFont(StandardFonts.Helvetica);
  const supported = new Set(helvetica.getCharacterSet());
  const measure = context2d(document.createElement('canvas')); measure.font = font;
  for (const [pageIndex, lines] of pages.entries()) {
    onProgress('Writing page ' + (pageIndex+1) + ' of ' + pages.length + '…');
    const page = pdf.addPage([W,H]);
    if (lines.every(line => [...line].every(c => supported.has(c.codePointAt(0))))) {
      lines.forEach((line,i) => page.drawText(line,{font:helvetica,size,x:margin,y:H-margin-size-i*leading}));
      continue;
    }
    const canvas = textCanvas(lines);
    try {
      const image = await pdf.embedPng(await (await encodeCanvas(canvas,'image/png')).arrayBuffer());
      page.drawImage(image,{x:0,y:0,width:W,height:H});
    } finally { release(canvas); }
    const {codes,fonts} = makeTextLayer(pdf,lines);
    const keys = fonts.map(ref => page.node.newFontDictionary('DeviceText',ref));
    lines.forEach((line,i) => {
      if (!line) return;
      const scalars = [...line], width = measure.measureText(line).width;
      const ops = [pushGraphicsState(),beginText(),setTextRenderingMode(3),setCharacterSqueeze(100 * width / (scalars.length * size * .6)),
        setTextMatrix(1,0,0,1,margin,H-margin-size-i*leading)];
      let fontIndex = -1, hex = '';
      for (const scalar of scalars) {
        const code = codes.get(scalar);
        if (code.index !== fontIndex) {
          if (hex) ops.push(showText(PDFHexString.of(hex)));
          hex = ''; fontIndex = code.index; ops.push(setFontAndSize(keys[fontIndex],size));
        }
        hex += code.hex;
      }
      ops.push(showText(PDFHexString.of(hex)),endText(),popGraphicsState());
      page.pushOperators(...ops);
    });
  }
}
