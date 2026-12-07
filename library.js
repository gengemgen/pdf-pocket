let connection;
function database() {
  if (!connection) {
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open("pdf-converter:" + new URL("./", import.meta.url).pathname, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("files");
        db.createObjectStore("records", { keyPath: "id" });
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); connection = undefined; };
        resolve(db);
      };
    }).catch(error => { connection = undefined; throw error; });
  }
  return connection;
}

export async function saveFile(file) {
  const db = await database();
  const record = { id: crypto.randomUUID(), name: file.name, type: file.type, size: file.size, date: Date.now() };
  await write(db, tx => {
    tx.objectStore("records").add(record);
    tx.objectStore("files").add(file, record.id);
  });
  return record;
}

export async function deleteFile(id) {
  await write(await database(), tx => {
    tx.objectStore("records").delete(id);
    tx.objectStore("files").delete(id);
  });
}

function write(db, perform) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["records", "files"], "readwrite");
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("The file could not be saved."));
    perform(tx);
  });
}

async function read(store, action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const request = action(db.transaction(store).objectStore(store));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
export async function listFiles() {
  const records = await read("records", store => store.getAll());
  return records.sort((a, b) => b.date - a.date);
}
export async function openFile(record) {
  const blob = await read("files", store => store.get(record.id));
  if (!(blob instanceof Blob)) throw new Error("The saved file is missing from browser storage.");
  return new File([blob], record.name, { type: record.type });
}
