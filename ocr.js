import Tesseract from "./vendor/ocr/tesseract.esm.min.js";

const directory = new URL("./vendor/ocr/", import.meta.url);
let workerPromise;
let report;
let idleTimer;

export async function recognize(image, onProgress = () => {}) {
  clearTimeout(idleTimer);
  report = onProgress;
  if (!workerPromise) {
    onProgress("Opening English text recognition…");
    workerPromise = Tesseract.createWorker("eng", Tesseract.OEM.LSTM_ONLY, {
      workerPath: new URL("worker.min.js", directory).href,
      corePath: new URL("tesseract-core-lstm.js", directory).href,
      langPath: directory.href,
      workerBlobURL: false, gzip: false, cacheMethod: "none",
      logger(event) {
        if (event.status === "recognizing text") report?.("Recognizing text · " + Math.round(100 * event.progress) + "%");
      },
      errorHandler(error) { console.warn("Local recognition failed", String(error)); }
    });
  }
  try {
    const worker = await workerPromise;
    const { data } = await worker.recognize(image);
    return data.text.trim();
  } catch (error) {
    await release();
    throw new Error("Text recognition could not finish. Try a clearer or smaller image. " + (error.message || error));
  } finally {
    report = null;
    idleTimer = setTimeout(release, 15000);
  }
}

async function release() {
  const pending = workerPromise;
  workerPromise = undefined;
  if (pending) {
    try { await (await pending).terminate(); } catch { /* The worker may have failed during startup. */ }
  }
}
