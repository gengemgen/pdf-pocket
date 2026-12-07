import "./vendor/jszip.min.js";

const ZIP = globalThis.JSZip;
const MiB = 1024 * 1024;
const maxArchive = 96 * MiB;
const maxXML = 8 * MiB;
const maxPictures = 200;
const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const drawing = "http://schemas.openxmlformats.org/drawingml/2006/main";
const picture = "http://schemas.openxmlformats.org/drawingml/2006/picture";
const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rels = "http://schemas.openxmlformats.org/package/2006/relationships";
const strict = "http://purl.oclc.org/ooxml/";
const docxType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const xmlHeader = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const badDoc = "This file is damaged or is not a supported Word document.";
const bigDoc = "This document is too large to convert on this device.";
const badDrawing = "This Word document contains a linked picture or an unsupported drawing. Use embedded PNG or JPEG pictures.";

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});

function checkDirectory(bytes) {
  const view = new DataView(bytes);
  const u16 = offset => view.getUint16(offset, true);
  const u32 = offset => view.getUint32(offset, true);
  for (let end = bytes.byteLength - 22; end >= Math.max(0, bytes.byteLength - 65557); end--) {
    if (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.byteLength) continue;
    if (u16(end + 4) || u16(end + 6) || u16(end + 8) !== u16(end + 10)) throw Error(badDoc);
    const count = u16(end + 10);
    const start = u32(end + 16);
    const stop = start + u32(end + 12);
    if (!count || count > 16000 || stop > end) throw Error(badDoc);
    let offset = start;
    let entries = 0;
    while (offset < stop) {
      if (++entries > count || offset + 46 > stop || u32(offset) !== 0x02014b50) throw Error(badDoc);
      offset += 46 + u16(offset + 28) + u16(offset + 30) + u16(offset + 32);
    }
    if (entries !== count || offset !== stop) throw Error(badDoc);
    return;
  }
  throw Error(badDoc);
}

// JSZip 3.10.1 exposes header sizes and checksums on its loaded compressed
// members. Check the actual streamed length independently before retaining it.
function readPart(zip, path, limit) {
  const entry = zip.file(path);
  if (!entry || entry.dir || entry.unsafeOriginalName !== path) throw Error(badDoc);
  const info = entry._data;
  if (!Number.isSafeInteger(info.uncompressedSize) || info.uncompressedSize <= 0) throw Error(badDoc);
  if (info.uncompressedSize > limit) throw Error(bigDoc);
  return new Promise((resolve, reject) => {
    const stream = entry.internalStream("uint8array");
    const data = new Uint8Array(info.uncompressedSize);
    let offset = 0;
    let crc = 0xffffffff;
    let failed = false;
    stream.on("data", chunk => {
      if (failed) return;
      if (offset + chunk.length > data.length) {
        failed = true;
        stream.pause();
        reject(Error(badDoc));
        return;
      }
      data.set(chunk, offset);
      offset += chunk.length;
      for (const byte of chunk) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
    }).on("error", () => reject(Error(badDoc))).on("end", () => {
      if (offset !== data.length || (crc ^ -1) !== (info.crc32 | 0)) reject(Error(badDoc));
      else resolve(data);
    }).resume();
  });
}

async function readXML(zip, path) {
  const bytes = await readPart(zip, path, maxXML);
  let encoding = "utf-8";
  if (bytes[0] === 255 && bytes[1] === 254) encoding = "utf-16le";
  if (bytes[0] === 254 && bytes[1] === 255) encoding = "utf-16be";
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (/<!DOCTYPE/i.test(text)) throw Error(badDoc);
  const xml = new DOMParser().parseFromString(text, "application/xml");
  if (!xml.documentElement || xml.getElementsByTagName("parsererror").length) throw Error(badDoc);
  return xml;
}

function partPath(target, directory = []) {
  if (!target || /[:?#\\]/.test(target) || target.startsWith("//")) throw Error(badDoc);
  const parts = target.startsWith("/") ? [] : [...directory];
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) throw Error(badDoc);
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  if (!parts.length) throw Error(badDoc);
  return parts.join("/");
}

function relationships(xml, type) {
  const selected = new Map();
  for (const node of xml.getElementsByTagNameNS(rels, "Relationship")) {
    const kind = node.getAttribute("Type");
    if (kind !== office + "/" + type && kind !== strict + "officeDocument/relationships/" + type) continue;
    const mode = node.getAttribute("TargetMode");
    if (mode && mode !== "Internal") continue;
    const id = node.getAttribute("Id");
    if (!id || selected.has(id)) throw Error(badDoc);
    selected.set(id, node.getAttribute("Target"));
  }
  return selected;
}

function bodyContent(xml) {
  const root = xml.documentElement;
  const ns = root.namespaceURI;
  if (root.localName !== "document" || (ns !== word && ns !== strict + "wordprocessingml/main")) throw Error(badDoc);
  const body = Array.from(root.children).find(child => child.namespaceURI === ns && child.localName === "body");
  if (!body) throw Error(badDoc);
  const chunks = [];
  const ids = [];
  let paragraphEnded = false;
  let unsupported = false;
  function visit(node, depth) {
    if (depth > 128) throw Error(bigDoc);
    const tag = node.namespaceURI === ns ? node.localName : "";
    if (tag === "del" || tag === "moveFrom") return;
    if (tag === "drawing") {
      const graphics = node.getElementsByTagNameNS("*", "graphicData");
      const blips = node.getElementsByTagNameNS("*", "blip");
      const image = blips[0];
      const relNS = ns === word ? office : strict + "officeDocument/relationships";
      const id = image?.getAttributeNS(relNS, "embed");
      if (graphics.length !== 1 || ![picture, strict + "drawingml/picture"].includes(graphics[0].getAttribute("uri")) ||
          blips.length !== 1 || ![drawing, strict + "drawingml/main"].includes(image.namespaceURI) ||
          !id || image.hasAttributeNS(relNS, "link")) unsupported = true;
      else if (ids.length <= maxPictures) ids.push(id);
      return;
    }
    if (["object", "pict", "altChunk"].includes(tag) || node.localName === "AlternateContent") unsupported = true;
    if (tag === "t") { chunks.push(node.textContent); return; }
    if (tag === "p") {
      if (paragraphEnded) chunks.push("\n");
      paragraphEnded = false;
    } else if (tag === "br" || tag === "cr") chunks.push("\n");
    else if (tag === "tab") chunks.push("\t");
    else if (tag === "noBreakHyphen") chunks.push("‑");
    else if (tag === "softHyphen") chunks.push("\u00ad");
    for (const child of node.children) visit(child, depth + 1);
    if (tag === "p") paragraphEnded = true;
    if (tag === "tc") { chunks.push("\t"); paragraphEnded = false; }
    if (tag === "tr") {
      if (chunks[chunks.length - 1] === "\t") chunks.pop();
      paragraphEnded = true;
    }
  }
  visit(body, 0);
  return { text: chunks.join(""), ids, unsupported };
}

function imageType(bytes) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length > 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => bytes[i] === n)) return "image/png";
  return "";
}

export async function readDocx(file) {
  if (file.size > maxArchive) throw Error(bigDoc);
  const bytes = await file.arrayBuffer();
  checkDirectory(bytes);
  let zip;
  try { zip = await ZIP.loadAsync(bytes); }
  catch { throw Error("This Word file is damaged or encrypted. Try an unencrypted DOCX copy."); }
  const roots = relationships(await readXML(zip, "_rels/.rels"), "officeDocument");
  if (roots.size !== 1) throw Error(badDoc);
  const path = partPath(roots.values().next().value);
  const { text, ids, unsupported } = bodyContent(await readXML(zip, path));
  if (text.trim()) return { text, images: [] };
  if (unsupported) throw Error(badDrawing);
  if (!ids.length) throw Error("This Word document has no readable body text or embedded pictures.");
  if (ids.length > maxPictures) throw Error(bigDoc);
  const directory = path.split("/");
  const name = directory.pop();
  const links = relationships(await readXML(zip, [...directory, "_rels", name + ".rels"].join("/")), "image");
  const images = [];
  let remaining = maxArchive;
  for (const id of ids) {
    if (!links.has(id)) throw Error(badDrawing);
    const data = await readPart(zip, partPath(links.get(id), directory), Math.min(32 * MiB, remaining));
    const type = imageType(data);
    if (!type) throw Error("This embedded picture is unsupported. Save the picture as PNG or JPEG.");
    remaining -= data.length;
    images.push(new Blob([data], { type }));
  }
  return { text: "", images };
}

function textBody(text) {
  if (typeof text !== "string" || text.length > 1_000_000) throw Error(bigDoc);
  if (/[\u0000-\u0008\u000b\u000e-\u001f\ufffe\uffff]/u.test(text)) {
    throw Error("This text contains control characters that Word cannot represent.");
  }
  let size = 0;
  return text.replace(/\r\n?/g, "\n").split("\n").map(line => {
    const value = line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/\t/g, '</w:t><w:tab/><w:t xml:space="preserve">')
      .replace(/\f/g, '</w:t><w:br w:type="page"/><w:t xml:space="preserve">');
    const para = '<w:p><w:r><w:t xml:space="preserve">' + value + "</w:t></w:r></w:p>";
    size += para.length;
    if (size > maxXML) throw Error(bigDoc);
    return para;
  }).join("");
}

function drawingParagraph(id, width, height) {
  const scale = Math.min(9525, 6400800 / width, 8229600 / height);
  const cx = Math.max(1, Math.floor(width * scale));
  const cy = Math.max(1, Math.floor(height * scale));
  return `<w:p><w:pPr>${id > 1 ? "<w:pageBreakBefore/>" : ""}<w:spacing w:before="0" w:after="0"/><w:jc w:val="center"/></w:pPr>
    <w:r><w:drawing><wp:inline><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Page ${id}"/>
    <a:graphic><a:graphicData uri="${picture}"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="Page ${id}"/><pic:cNvPicPr/></pic:nvPicPr>
    <pic:blipFill><a:blip r:embed="rId${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
    <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
    </pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

export async function writeDocx({ text, images = [] }) {
  if (images.length > maxPictures) throw Error(bigDoc);
  if (text === undefined && !images.length) throw Error("Add text or a picture to create a Word document.");
  const zip = new ZIP();
  const paragraphs = [];
  const links = [];
  if (text !== undefined) paragraphs.push(textBody(text));
  let remaining = maxArchive;
  for (const [index, { blob, width, height }] of images.entries()) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw Error("A picture has invalid dimensions.");
    if (blob.size > Math.min(remaining, 32 * MiB)) throw Error(bigDoc);
    const data = new Uint8Array(await blob.arrayBuffer());
    const type = imageType(data);
    if (!type) throw Error("Word pictures must be JPEG or PNG files.");
    remaining -= data.length;
    const id = index + 1;
    const path = "media/page" + id + (type === "image/png" ? ".png" : ".jpg");
    zip.file("word/" + path, data, { createFolders: false, compression: "STORE" });
    paragraphs.push(drawingParagraph(id, width, height));
    links.push(`<Relationship Id="rId${id}" Type="${office}/image" Target="${path}"/>`);
  }
  const wrapLinks = list => `${xmlHeader}<Relationships xmlns="${rels}">${list}</Relationships>`;
  if (links.length) zip.file("word/_rels/document.xml.rels", wrapLinks(links.join("")), { createFolders: false });
  zip.file("_rels/.rels", wrapLinks(`<Relationship Id="rId1" Type="${office}/officeDocument" Target="word/document.xml"/>`), { createFolders: false });
  zip.file("[Content_Types].xml", `${xmlHeader}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="jpg" ContentType="image/jpeg"/>
    <Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  const documentXML = `${xmlHeader}<w:document xmlns:w="${word}" xmlns:r="${office}" xmlns:a="${drawing}" xmlns:pic="${picture}"
    xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${paragraphs.join("")}
    <w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:left="1080" w:right="1080" w:top="1080" w:bottom="1080" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr>
    </w:body></w:document>`;
  const documentBytes = new TextEncoder().encode(documentXML);
  if (documentBytes.length > maxXML) throw Error(bigDoc);
  zip.file("word/document.xml", documentBytes, { createFolders: false });
  const output = await zip.generateAsync({ type: "blob", mimeType: docxType, compression: "DEFLATE" });
  if (output.size > maxArchive) throw Error(bigDoc);
  return output;
}

export async function archiveFiles(files) {
  if (!files.length) throw Error("Select a file to create a ZIP archive.");
  if (files.length > 1000 || files.reduce((sum, file) => sum + file.size, 0) > maxArchive) {
    throw Error("Choose up to 1,000 files totaling 96 MiB or less for a ZIP archive.");
  }
  const zip = new ZIP();
  const used = new Set();
  for (const file of files) {
    const base = file.name.split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, "_");
    if (!base || base === "." || base === "..") throw Error("A selected file has an invalid name.");
    const dot = base.lastIndexOf(".");
    const stem = dot <= 0 ? base : base.slice(0, dot);
    const ext = dot <= 0 ? "" : base.slice(dot);
    let name = base;
    let index = 2;
    while (used.has(name.normalize("NFC").toLowerCase())) name = stem + " (" + index++ + ")" + ext;
    used.add(name.normalize("NFC").toLowerCase());
    zip.file(name, await file.arrayBuffer(), { createFolders: false, date: new Date(file.lastModified || Date.now()) });
  }
  return zip.generateAsync({ type: "blob", mimeType: "application/zip", compression: "STORE" });
}
