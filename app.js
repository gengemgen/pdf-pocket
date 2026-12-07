import { saveFile, listFiles, openFile, deleteFile } from "./library.js";

const $ = id => document.getElementById(id);
const formatInfo = {
  pdf:  ["PDF document", "A document you can read, print, or share."],
  docx: ["Word document (.docx)", "A Word document for Microsoft Word, Pages, or Google Docs."],
  jpg:  ["JPEG image (.jpg)", "A compact photo with a white background."],
  png:  ["PNG image", "A losslessly encoded image for graphics and screenshots."],
  txt:  ["Plain text (.txt)", "The words from your file, ready to copy and edit."],
  rtf:  ["Rich text (.rtf)", "Text you can open in common word processors."],
  zip:  ["ZIP archive", "An archive containing a copy of your original file."]
};
let source, kind, working = false, output, downloadURL;
let choiceSequence = 0;
const format = $("format");
const wordImages = () => document.querySelector('[name="word-content"]:checked').value === "images";
const prettySize = bytes => bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + " KB" : (bytes / (1024 * 1024)).toFixed(1) + " MB";

function showFormats(available, preferred) {
  format.replaceChildren(...available.map(value => new Option(formatInfo[value][0], value)));
  if (available.includes(preferred)) format.value = preferred;
  describeFormat();
}

function describeFormat() {
  const target = format.value;
  $("format-icon").textContent = target.toUpperCase();
  $("format-detail").textContent = formatInfo[target][1];
  $("word-mode").hidden = target !== "docx" || !["image", "pdf"].includes(kind);
  const editable = ["txt", "rtf"].includes(target) || (target === "docx" && !wordImages());
  $("recognize-label").hidden = kind !== "pdf" || !editable;
  const notes = [];
  if (source && kind !== "other" && target !== "zip") {
    if (kind === "word" || kind === "rtf") notes.push("Document text is reflowed. Original styling and mixed inline pictures are omitted.");
    if (kind === "image") notes.push("Photos are processed at up to 4,096 pixels on the longest side.");
    if (["image", "pdf"].includes(kind) && editable) notes.push("Text recognition uses English. Review the result for accuracy.");
    if (target === "docx" && !editable && ["image", "pdf"].includes(kind)) notes.push("Each page is embedded as a picture to keep its appearance.");
    if (kind !== "image" && ["png", "jpg"].includes(target)) notes.push("Multiple pages download together in a ZIP.");
  }
  if (kind === "other") notes.push("ZIP preserves the original bytes of this file.");
  $("fidelity").textContent = notes.join(" ");
  $("fidelity").hidden = !notes.length;
}
format.addEventListener("change", describeFormat);
$("word-mode").addEventListener("change", describeFormat);
showFormats(Object.keys(formatInfo), "pdf");

function problem(message = "") {
  $("problem").textContent = message;
  $("problem").hidden = !message;
}

function setBusy(value, status) {
  working = value;
  $("browse").disabled = $("photos").disabled = format.disabled = $("word-mode").disabled = $("recognize-all").disabled = value;
  $("convert").disabled = value || !source;
  $("progress").textContent = status;
  $("output-title").parentElement.setAttribute("aria-busy", String(value));
}

function clearResult() {
  $("result").hidden = true;
  $("download").removeAttribute("href");
  if (downloadURL) URL.revokeObjectURL(downloadURL);
  downloadURL = undefined;
  output = undefined;
}

async function selectFile(file) {
  if (!file || working) return;
  const sequence = ++choiceSequence;
  clearResult();
  problem();
  source = undefined;
  kind = undefined;
  setBusy(true, "Opening file…");
  $("source-name").textContent = file.name;
  $("source-detail").textContent = prettySize(file.size);
  $("illustration").hidden = true;
  $("file-symbol").hidden = false;
  const extension = file.name.includes(".") ? file.name.split(".").pop() : "";
  $("file-symbol").textContent = (extension || "FILE").slice(0, 5).toUpperCase();
  try {
    const { inspect } = await import("./convert.js");
    const result = await inspect(file);
    if (sequence !== choiceSequence) return;
    kind = result.kind;
    source = file;
    document.querySelector('[name="word-content"][value="' + (kind === "image" ? "images" : "text") + '"]').checked = true;
    $("recognize-all").checked = false;
    showFormats(result.formats, format.value);
    setBusy(false, "Ready to convert on this device.");
  } catch (error) {
    problem(error.message || String(error));
    setBusy(false, "Choose another file.");
  }
}
for (const [button, input] of [["browse","file-input"],["photos","photo-input"]]) {
  $(button).addEventListener("click", () => { $(input).value = ""; $(input).click(); });
  $(input).addEventListener("change", () => selectFile($(input).files[0]));
}
const drop = $("drop");
for (const event of ["dragover","dragleave","drop"]) {
  drop.addEventListener(event, e => {
    e.preventDefault();
    drop.classList.toggle("dragging", event === "dragover" && !working);
    if (event === "drop" && !working) {
      if (e.dataTransfer.files.length > 1) return problem("Choose one file at a time.");
      selectFile(e.dataTransfer.files[0]);
    }
  });
}

function present(file) {
  clearResult();
  output = file;
  downloadURL = URL.createObjectURL(file);
  $("download").href = downloadURL;
  $("download").download = file.name;
  $("result-name").textContent = file.name + " · " + prettySize(file.size);
  $("result").hidden = false;
  $("share").hidden = !(navigator.canShare?.({ files: [file] }));
  $("result").focus({ preventScroll: true });
  $("result").scrollIntoView({ block: "nearest" });
}

$("convert").addEventListener("click", async () => {
  if (!source || working) return;
  problem();
  clearResult();
  setBusy(true, "Converting on this device…");
  try {
    const { convert } = await import("./convert.js");
    const files = await convert(source, format.value, {
      pageImages: wordImages(), recognizeEveryPage: $("recognize-all").checked,
      onProgress: message => { $("progress").textContent = message; }
    });
    if (!files.length) throw new Error("The conversion produced no files.");
    let file = files[0];
    if (files.length > 1) {
      $("progress").textContent = "Packing all " + files.length + " pages…";
      const { archiveFiles } = await import("./documents.js");
      const archive = await archiveFiles(files);
      file = new File([archive], source.name.replace(/\.[^.]+$/, "") + "-pages.zip", { type: "application/zip" });
    }
    present(file);
    try {
      await saveFile(file);
      await refreshHistory();
      setBusy(false, "Conversion complete.");
    } catch {
      setBusy(false, "Ready to download. Browser storage could not keep a recent copy.");
    }
  } catch (error) {
    problem(error.message || String(error));
    setBusy(false, "Choose another format or file.");
  }
});

$("share").addEventListener("click", async () => {
  if (!output) return;
  try { await navigator.share({ files: [output] }); }
  catch (error) { if (error.name !== "AbortError") problem("Sharing is unavailable. Use Download to save this file."); }
});

async function refreshHistory() {
  const area = $("history");
  const records = await listFiles();
  area.replaceChildren();
  if (!records.length) {
    const p = document.createElement("p"); p.className = "empty"; p.textContent = "Your converted files will appear here."; area.append(p);
    return;
  }
  for (const record of records) {
    const row = document.createElement("div"); row.className = "history-row";
    const summary = document.createElement("div"); summary.className = "history-summary";
    const name = document.createElement("p"); name.className = "history-name"; name.textContent = record.name;
    const meta = document.createElement("p"); meta.className = "history-meta";
    meta.textContent = prettySize(record.size) + " · " + new Date(record.date).toLocaleDateString(undefined, {month:"short", day:"numeric", year:"numeric"});
    const open = document.createElement("button"); open.type = "button"; open.className = "history-action"; open.textContent = "Open";
    open.setAttribute("aria-label", "Open " + record.name);
    open.addEventListener("click", async () => {
      if (working) return;
      try { problem(); present(await openFile(record)); } catch (error) { problem(error.message); }
    });
    const del = document.createElement("button"); del.type = "button"; del.className = "history-action delete"; del.textContent = "×";
    del.setAttribute("aria-label", "Remove " + record.name + " from recent files");
    del.addEventListener("click", async () => {
      if (!confirm("Remove " + record.name + " from recent files on this device?")) return;
      try { await deleteFile(record.id); await refreshHistory(); } catch (error) { problem(error.message); }
    });
    summary.append(name,meta); row.append(summary,open,del); area.append(row);
  }
}
refreshHistory().catch(() => { $("history").textContent = "Recent files are unavailable in this browser session."; });

const guide = $("guide");
for (const id of ["install", "offline-status"]) $(id).addEventListener("click", () => guide.showModal());
$("close-guide").addEventListener("click", () => guide.close());
guide.addEventListener("click", event => { if (event.target === guide) {
  const box = guide.getBoundingClientRect();
  if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) guide.close();
}});
function offlineState(state, title, message) {
  $("offline-status").dataset.state = state;
  $("offline-status").querySelector("span").textContent = title;
  $("install-message").textContent = message;
  $("retry").hidden = state !== "error";
}
async function installOffline() {
  if (!("serviceWorker" in navigator)) {
    offlineState("error","Online use only","This browser does not offer offline installation. Open the HTTPS link directly in Safari.");
    return;
  }
  offlineState("pending","Preparing offline…","Keep this page open while PDF saves its conversion tools and English text recognition files.");
  try {
    const registration = await navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" });
    const ready = () => offlineState("ready","Offline ready","The app and its conversion tools are saved for offline use in this browser.");
    const failed = () => offlineState("error","Offline setup incomplete","Go online and retry. Check that your browser allows storage and has free space.");
    const watch = worker => {
      if (!worker) return;
      const update = () => {
        if (worker.state === "activated") ready();
        else if (worker.state === "redundant" && !registration.active) failed();
      };
      worker.addEventListener("statechange",update); update();
    };
    if (registration.active?.state === "activated") ready();
    watch(registration.installing || registration.waiting || registration.active);
    registration.addEventListener("updatefound", () => watch(registration.installing));
    if (!registration.active && !registration.installing && !registration.waiting) await registration.update();
  } catch { offlineState("error","Offline setup incomplete","Go online and retry offline setup in a regular Safari tab."); }
}
$("retry").addEventListener("click", installOffline);
installOffline();
