/* Ultra Reader — Kitten TTS Micro bridge (page side).
   KittenML's 40M-parameter ONNX model runs entirely in the browser: the three
   model files are fetched once from Hugging Face, kept in the Cache API so the
   voice keeps working offline, and handed to module workers that do the
   inference off the UI thread.

   A small pool of workers is used because Kitten Micro is compute-bound at
   roughly half of real time on a single WASM thread, and GitHub Pages cannot
   switch on SharedArrayBuffer-based WASM threading (that needs COOP/COEP
   response headers, which GitHub Pages does not let you set). Running a few
   sessions side by side is what keeps synthesis ahead of playback.

   The public surface matches PiperBridge (has/list/cached/fetch/load/speak/
   remove) so the reader's offline-voice pipeline can drive either engine. */

const KITTEN_REPO = "https://huggingface.co/KittenML/kitten-tts-micro-0.8/resolve/main";
const KITTEN_CACHE = "ultrareader-kitten-v1";
const KITTEN_FILES = [
  {key: "config", name: "config.json", url: KITTEN_REPO + "/config.json", size: 473},
  {key: "voices", name: "voices.npz", url: KITTEN_REPO + "/voices.npz", size: 3278902},
  {key: "model", name: "kitten_tts_micro_v0_8.onnx", url: KITTEN_REPO + "/kitten_tts_micro_v0_8.onnx", size: 41384970}
];
const KITTEN_TOTAL = KITTEN_FILES.reduce((n, f) => n + f.size, 0);

/* Each session holds its own copy of the weights, so the pool stays small:
   enough to out-run playback, never enough to pressure a phone's memory. */
const KITTEN_MAX_WORKERS = (() => {
  const hw = navigator.hardwareConcurrency || 4;
  const mem = navigator.deviceMemory || 8;   /* GB, Chromium only */
  /* Every session carries its own copy of the model, so a low-memory phone
     gets fewer. Elsewhere: one worker per core, capped at four — past that
     the pool stops gaining ground and only adds memory pressure. */
  if(mem <= 4) return 2;
  return Math.max(2, Math.min(hw, 4));
})();

/* The eight fixed voices declared by the model's config.json (voice_aliases).
   Gender follows the expr-voice-2..5-f / -m style vectors they map onto. */
const KITTEN_VOICES = [
  {id: "Bella",  label: "Bella",  gender: "f", hint: "warm, clear"},
  {id: "Jasper", label: "Jasper", gender: "m", hint: "calm, steady"},
  {id: "Luna",   label: "Luna",   gender: "f", hint: "soft, gentle"},
  {id: "Bruno",  label: "Bruno",  gender: "m", hint: "deep, rich"},
  {id: "Rosie",  label: "Rosie",  gender: "f", hint: "bright, lively"},
  {id: "Hugo",   label: "Hugo",   gender: "m", hint: "warm, even"},
  {id: "Kiki",   label: "Kiki",   gender: "f", hint: "light, quick"},
  {id: "Leo",    label: "Leo",    gender: "m", hint: "smooth, relaxed"}
];

let kittenPool = [];          /* [{w, busy, job}] — one inference session each */
let kittenSpawned = 0;        /* workers asked for, counting the ones still starting */
let kittenReady = null;       /* {voices, device, modelName} reported by a worker */
let kittenLoadPromise = null; /* first worker's startup */
let kittenWarming = false;    /* background creation of the remaining workers */
let kittenJobs = [];          /* queued {text, voice, speed, resolve, reject} */
let kittenWaiters = new Map();/* load() handshakes, keyed by message id */
let kittenWaitSeq = 0;
/* Dispatch/finish/cancel timings. Without these the only observable is a busy
   flag, which cannot distinguish "queued behind other work" from "running". */
let kittenTrace = [];
function ktrace(ev, info){
  kittenTrace.push(Object.assign({ev, t: Math.round(performance.now())}, info || {}));
  if(kittenTrace.length > 300) kittenTrace.shift();
}
let kittenProgress = null;    /* forwarded to the UI while files download */
let kittenCachedHint = false; /* set once the model is known to be on disk */

function kittenWorkerUrl(){
  /* Versioned so a changed worker is never served from the HTTP cache — the
     engine's execution provider lives in that file. */
  return new URL("vendor/kitten/kitten-worker.js?v=7", location.href).href;
}

/* Route one worker's messages. `entry` is null only while a worker is still
   being identified, in which case load handshakes are the only traffic. */
function kittenWire(entry){
  entry.w.onmessage = ev => {
    const msg = ev.data || {};
    if(msg.type === "ready"){
      kittenReady = {voices: msg.voices || [], device: msg.device, modelName: msg.modelName};
      if(kittenProgress) kittenProgress({phase: "ready", label: (msg.modelName || "Kitten TTS") + " ready", loaded: KITTEN_TOTAL, total: KITTEN_TOTAL});
    } else if(msg.type === "loaded"){
      const wait = kittenWaiters.get(msg.id);
      if(wait){ kittenWaiters.delete(msg.id); wait.resolve(kittenReady); }
    } else if(msg.type === "device"){
      /* The worker switched execution provider after a run-time failure. */
      if(kittenReady) kittenReady.device = msg.device;
    } else if(msg.type === "status"){
      if(kittenProgress) kittenProgress({phase: "synth", label: msg.message});
    } else if(msg.type === "progress"){
      if(kittenProgress) kittenProgress({phase: "synth", current: msg.current, total: msg.total, label: "Synthesizing…"});
    } else if(msg.type === "audio"){
      kittenFinish(entry, null, new Float32Array(msg.audio), msg.sampleRate || 24000);
    } else if(msg.type === "error"){
      /* Generation failures carry no id (the worker's own catch); load failures
         echo the id they were sent with. */
      if(msg.id != null && kittenWaiters.has(msg.id)){
        const wait = kittenWaiters.get(msg.id);
        kittenWaiters.delete(msg.id);
        wait.reject(new Error(msg.error || "Kitten TTS failed to load"));
      } else {
        kittenFinish(entry, new Error(msg.error || "Kitten TTS synthesis failed"));
      }
    }
  };
  entry.w.onerror = e => {
    const err = new Error((e && e.message) || "Kitten TTS worker failed to start");
    /* Reject the load handshake this worker was still performing, or the
       caller would wait forever for a session that will never exist. */
    if(entry && entry.waitId != null && kittenWaiters.has(entry.waitId)){
      const wait = kittenWaiters.get(entry.waitId);
      kittenWaiters.delete(entry.waitId);
      wait.reject(err);
    }
    if(entry) kittenFinish(entry, err);
    /* A worker that cannot even start must not stall every queued job. */
    const idx = kittenPool.indexOf(entry);
    if(idx >= 0){ kittenPool.splice(idx, 1); kittenSpawned--; }
    kittenLoadPromise = null;
    kittenWarming = false;
    kittenPump();
  };
}

/* Hand a finished (or failed) batch back to whoever asked for it. */
function kittenFinish(entry, err, samples, sampleRate){
  if(!entry || !entry.job) return;
  const job = entry.job;
  entry.job = null;
  entry.busy = false;
  ktrace(err ? "error" : "finish", {len: job.text.length, audioMs: samples ? Math.round(samples.length / 24) : 0});
  if(err) job.reject(err);
  else job.resolve(kittenWav(samples, sampleRate));
  kittenPump();
}

/* 16-bit PCM WAV — the most widely supported WAV flavour, so the blob plays
   on iOS Safari as well as desktop browsers. */
function kittenWav(samples, sampleRate){
  const n = samples.length;
  let peak = 0;
  for(let i = 0; i < n; i++){ const v = samples[i] < 0 ? -samples[i] : samples[i]; if(v > peak) peak = v; }
  /* The model pads every chunk with silence, and the worker only trims the
     tail when a clip is longer than a second. Left in, that padding is a beat
     of dead air after every sentence — it makes the voice sound slower than
     the requested pace and eats the buffer playback depends on. Keep a short
     natural pause instead. */
  const thr = Math.max(0.004, peak * 0.02);
  let a = 0, b = n;
  while(a < b && Math.abs(samples[a]) < thr) a++;
  while(b > a && Math.abs(samples[b - 1]) < thr) b--;
  if(b > a){
    a = Math.max(0, a - Math.round(sampleRate * 0.02));
    b = Math.min(n, b + Math.round(sampleRate * 0.06));
  } else { a = 0; b = n; }
  const len = b - a;
  const gain = peak > 1 ? 0.95 / peak : 1;
  const bytes = new ArrayBuffer(44 + len * 2);
  const dv = new DataView(bytes);
  const str = (off, s) => { for(let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
  str(0, "RIFF"); dv.setUint32(4, 36 + len * 2, true); str(8, "WAVE");
  str(12, "fmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true); dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  str(36, "data"); dv.setUint32(40, len * 2, true);
  let off = 44;
  for(let i = 0; i < len; i++){
    let v = samples[a + i] * gain;
    if(v > 1) v = 1; else if(v < -1) v = -1;
    dv.setInt16(off, v < 0 ? v * 0x8000 : v * 0x7fff, true);
    off += 2;
  }
  return new Blob([bytes], {type: "audio/wav"});
}

/* Read one model file, using the Cache API as the offline store. Reports
   cumulative progress against the known total so one bar covers all three. */
async function kittenFetch(file, seen, onProgress){
  const cache = await caches.open(KITTEN_CACHE);
  const hit = await cache.match(file.url);
  let buf;
  if(hit){
    buf = await hit.arrayBuffer();
  } else {
    const res = await fetch(file.url, {mode: "cors"});
    if(!res.ok) throw new Error("Could not download " + file.name + " (HTTP " + res.status + ")");
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    for(;;){
      const part = await reader.read();
      if(part.done) break;
      chunks.push(part.value); loaded += part.value.length;
      if(onProgress) onProgress({loaded: seen + loaded, total: KITTEN_TOTAL, label: "Downloading " + file.name + "…"});
    }
    const out = new Uint8Array(loaded);
    let at = 0;
    for(const ch of chunks){ out.set(ch, at); at += ch.length; }
    buf = out.buffer;
    await cache.put(file.url, new Response(out, {
      headers: {"content-type": res.headers.get("content-type") || "application/octet-stream",
                "content-length": String(loaded)}
    }));
    kittenCachedHint = false;
  }
  if(onProgress) onProgress({loaded: seen + buf.byteLength, total: KITTEN_TOTAL, label: "Downloading " + file.name + "…"});
  return buf;
}

async function kittenReadAll(seen, onProgress){
  const parts = {};
  let at = seen || 0;
  for(const file of KITTEN_FILES){
    parts[file.key] = await kittenFetch(file, at, onProgress);
    at += parts[file.key].byteLength;
  }
  return parts;
}

/* Bring one worker up: read the three files, hand them over, wait for the
   session. Buffers are transferred (not copied) — each worker reads its own. */
async function kittenStartWorker(onProgress){
  const w = new Worker(kittenWorkerUrl(), {type: "module"});
  const entry = {w, busy: false, job: null};
  kittenWire(entry);
  const parts = await kittenReadAll(0, onProgress);
  const id = ++kittenWaitSeq;
  const ready = new Promise((resolve, reject) => kittenWaiters.set(id, {resolve, reject}));
  entry.waitId = id;
  w.postMessage({action: "load", id, model: parts.model, config: parts.config, voices: parts.voices,
                 gpu: typeof navigator !== "undefined" && !!navigator.gpu},
                [parts.model, parts.config, parts.voices]);
  await ready;
  entry.waitId = null;
  return entry;
}

/* Extra workers are created in the background once the first one is up, so
   they are warm before the user presses play. Slots are claimed the moment a
   worker is *asked for*, not when it lands in the pool — the pump and load()
   racing on `kittenPool.length` would otherwise both see room and both start
   one, and the extra session only steals GPU time from the four that matter. */
function kittenWarmPool(){
  if(kittenWarming) return;
  const want = KITTEN_MAX_WORKERS - kittenSpawned;
  if(want <= 0) return;
  kittenWarming = true;
  kittenSpawned += want;
  /* Boot the remaining sessions together. Started one after another, each one
     re-reads the model and rebuilds the graph before the next begins, which
     is most of the wait before the first word. */
  let settled = 0;
  const done = () => {
    settled++;
    if(settled >= want){ kittenWarming = false; kittenPump(); }
  };
  for(let i = 0; i < want; i++){
    kittenStartWorker(null).then(
      entry => {
        /* Another path may have filled the pool while this one was starting. */
        if(kittenPool.length < KITTEN_MAX_WORKERS) kittenPool.push(entry);
        else { try{ entry.w.terminate(); }catch(e){} kittenSpawned--; }
        kittenPump();
        done();
      },
      () => { kittenSpawned--; done(); }
    );
  }
}

/* Give queued batches to whichever worker is free, growing the pool when
   every session is already busy. */
function kittenPump(){
  while(kittenJobs.length){
    const entry = kittenPool.find(e => !e.busy && !e.job);
    if(entry){
      const job = kittenJobs.shift();
      entry.job = job;
      entry.busy = true;
      ktrace("dispatch", {len: job.text.length, idle: kittenPool.filter(e => !e.busy).length});
      entry.w.postMessage({action: "generate", text: job.text, voice: job.voice, speed: job.speed});
      continue;
    }
    if(kittenSpawned < KITTEN_MAX_WORKERS && !kittenWarming) kittenWarmPool();
    break;
  }
}

function kittenGenerate(text, voice, speed){
  return new Promise((resolve, reject) => {
    kittenJobs.push({text, voice, speed: speed == null ? 1 : speed, resolve, reject});
    kittenPump();
  });
}

const KittenBridge = {
  /* Every Kitten voice comes from the one bundled model. */
  has: id => KITTEN_VOICES.some(v => v.id === id),
  list: () => KITTEN_VOICES.map(v => ({...v, sizeMB: 41, engine: "kitten"})),
  /* Has the model already been downloaded? */
  async cached(){
    try{
      if(kittenCachedHint) return true;
      const cache = await caches.open(KITTEN_CACHE);
      for(const file of KITTEN_FILES){ if(!(await cache.match(file.url))) return false; }
      kittenCachedHint = true;
      return true;
    }catch(e){ return false; }
  },
  /* Pre-download without starting inference */
  async fetch(onProgress){
    kittenProgress = onProgress || null;
    try{ await kittenReadAll(0, onProgress); kittenCachedHint = true; }
    finally { kittenProgress = null; }
  },
  /* Download (first time only) and bring the first worker's session up, then
     warm the rest of the pool in the background. */
  load(onProgress){
    if(kittenPool.length){
      if(onProgress) onProgress({loaded: KITTEN_TOTAL, total: KITTEN_TOTAL, label: "Kitten TTS ready"});
      kittenWarmPool();
      return Promise.resolve(kittenReady);
    }
    if(kittenLoadPromise) return kittenLoadPromise;
    kittenProgress = onProgress || null;
    kittenSpawned++;
    kittenLoadPromise = kittenStartWorker(onProgress)
      .then(entry => {
        /* If the pump already grew the pool while this session was coming up,
           this one is surplus — drop it rather than run five on a four-slot
           budget, where the extra session only adds contention. */
        if(kittenPool.length < KITTEN_MAX_WORKERS) kittenPool.push(entry);
        else { try{ entry.w.terminate(); }catch(e){} kittenSpawned--; }
        kittenProgress = null;
        kittenCachedHint = true;
        kittenWarmPool();
        return kittenReady;
      })
      .catch(err => { kittenSpawned--; kittenProgress = null; kittenLoadPromise = null; throw err; });
    return kittenLoadPromise;
  },
  /* Synthesize → WAV blob. Jobs are queued in call order so batches are
     handed out in the order the reader asked for them, while the pool runs
     several in parallel — deliberately not chained on completion, which would
     collapse the pool back to one session. */
  speak(text, voice, speed){
    return kittenGenerate(text, voice, speed);
  },
  /* Drop everything still waiting to start. Called when the reader stops or
     restarts: those batches are about to be re-requested anyway, and leaving
     them queued would burn pool time on text nobody will play. In-flight
     jobs are untouched — their caller already checks the generation counter. */
  cancel(){
    const dropped = kittenJobs.splice(0, kittenJobs.length);
    ktrace("cancel", {n: dropped.length});
    dropped.forEach(j => j.reject(new Error("cancelled")));
  },
  async remove(){
    try{
      const cache = await caches.open(KITTEN_CACHE);
      const keys = await cache.keys();
      await Promise.all(keys.map(k => cache.delete(k)));
    }catch(e){}
    kittenPool.forEach(e => { try{ e.w.terminate(); }catch(err){} });
    kittenPool = [];
    kittenSpawned = 0;
    kittenJobs = [];
    kittenReady = null;
    kittenLoadPromise = null;
    kittenWarming = false;
    kittenCachedHint = false;
  },
  /* Run `cb` once every worker the pool is going to get is up — immediately
     if that is already true. The reader starts prefetching from here: queueing
     work while sessions are still being built takes the CPU and GPU away from
     startup, which is what turns a six-second warm-up into a forty-five second
     one and leaves the first words waiting on a job contending with itself. */
  whenWarm(cb){
    const t0 = Date.now();
    const check = () => {
      let s;
      try{ s = KittenBridge.stats(); }catch(e){ s = {pool: 0, max: 1, warming: false}; }
      const settled = s.pool >= s.max || (!s.warming && s.pool > 0);
      if(settled){ cb(s); return; }
      /* Give up quietly if no session ever appeared: firing anyway would have
         the caller re-arm this timer forever on a browser that never loaded
         the model. Playback asks again the next time it needs audio. */
      if(Date.now() - t0 > 60000){ if(s.pool > 0) cb(s); return; }
      setTimeout(check, 200);
    };
    check();
  },
  /* Introspection for tests: how wide the pool is and how deep the backlog. */
  stats(){ return {pool: kittenPool.length, busy: kittenPool.filter(e => e.busy).length,
                   queued: kittenJobs.length, max: KITTEN_MAX_WORKERS,
                   warming: kittenWarming,
                   device: kittenReady ? kittenReady.device : null}; },
  /* Job-level timings, for diagnosing playback gaps. */
  trace(){ return kittenTrace.slice(); },
  clearTrace(){ kittenTrace = []; }
};

window.KittenBridge = KittenBridge;
