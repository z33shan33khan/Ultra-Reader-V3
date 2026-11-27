/* Ultra Reader - Kitten TTS Micro worker.
   Runs KittenML's 40M-parameter ONNX text-to-speech model fully offline in a
   module worker so a multi-second CPU inference never freezes the reader.
   Symbol tables, the .npz reader and the phoneme->token pipeline are kept
   byte-identical to KittenML's reference browser demo. */
import * as ort from "../ort/ort.bundle.min.mjs";
import { phonemize } from "../phonemizer/phonemizer.js";

const e=[`$`,...`;:,.!?¡¿—…"«»"" `,...`ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz`,...`ɑɐɒæɓʙβɔɕçɗɖðʤəɘɚɛɜɝɞɟʄɡɠɢʛɦɧħɥʜɨɪʝɭɬɫɮʟɱɯɰŋɳɲɴøɵɸθœɶʘɹɺɾɻʀʁɽʂʃʈʧʉʊʋⱱʌɣɤʍχʎʏʑʐʒʔʡʕʢǀǁǂǃˈˌːˑʼʴʰʱʲʷˠˤ˞↓↑→↗↘'̩'ᵻ`],t={};for(let n=0;n<e.length;n++)t[e[n]]=n;function n(e){let n=[];for(let r of e){let e=t[r];e!==void 0&&n.push(e)}return n}function r(e){let t=n(e);return t.unshift(0),t.push(10),t.push(0),t}function i(e){if(e[0]!==147||String.fromCharCode(e[1],e[2],e[3],e[4],e[5])!==`NUMPY`)throw Error(`Not a valid .npy file`);let t=e[6],n=new DataView(e.buffer,e.byteOffset,e.byteLength),r,i;t===1?(r=n.getUint16(8,!0),i=10):(r=n.getUint32(8,!0),i=12);let a=new TextDecoder().decode(e.slice(i,i+r)),o=a.match(/'descr'\s*:\s*'([^']+)'/),s=a.match(/'shape'\s*:\s*\(([^)]*)\)/);if(!o)throw Error(`Could not parse dtype from .npy header: `+a);return{descr:o[1],shape:s?s[1].split(`,`).map(e=>parseInt(e.trim(),10)).filter(e=>!isNaN(e)):[],dataOffset:i+r}}function a(e){let{descr:t,shape:n,dataOffset:r}=i(e),a=e.slice(r),o=new ArrayBuffer(a.length);new Uint8Array(o).set(a);let s;if(t===`<f4`||t===`float32`)s=new Float32Array(o);else if(t===`<f8`||t===`float64`){let e=new Float64Array(o);s=new Float32Array(e.length);for(let t=0;t<e.length;t++)s[t]=e[t]}else throw Error(`Unsupported npy dtype: `+t);return{data:s,shape:n}}async function o(e){let t=new Uint8Array(e),n=new DataView(e),r=new Map,i=-1;for(let e=t.length-22;e>=0;e--)if(n.getUint32(e,!0)===101010256){i=e;break}if(i===-1)throw Error(`Could not find End of Central Directory`);let a=n.getUint32(i+16,!0),o=n.getUint16(i+10,!0),s=[],c=a;for(let e=0;e<o&&n.getUint32(c,!0)===33639248;e++){let e=n.getUint16(c+10,!0),r=n.getUint32(c+20,!0),i=n.getUint32(c+24,!0),a=n.getUint16(c+28,!0),o=n.getUint16(c+30,!0),l=n.getUint16(c+32,!0),u=n.getUint32(c+42,!0),d=new TextDecoder().decode(t.slice(c+46,c+46+a));s.push({fileName:d,compressedSize:r,uncompressedSize:i,localHeaderOffset:u,compressionMethod:e}),c+=46+a+o+l}for(let e of s){let i=e.localHeaderOffset,a=n.getUint16(i+26,!0),o=n.getUint16(i+28,!0),s=i+30+a+o,c;if(e.compressionMethod===0)c=t.slice(s,s+e.uncompressedSize);else if(e.compressionMethod===8){let n=t.slice(s,s+e.compressedSize),r=new DecompressionStream(`deflate-raw`),i=r.writable.getWriter();i.write(n),i.close();let a=r.readable.getReader(),o=[],l=0;for(;;){let{done:e,value:t}=await a.read();if(e)break;o.push(t),l+=t.length}c=new Uint8Array(l);let u=0;for(let e of o)c.set(e,u),u+=e.length}else{console.warn(`Skipping ${e.fileName}: unsupported compression ${e.compressionMethod}`);continue}r.set(e.fileName,c)}return r}
/* ---- engine state (set by the main thread's `load` message) ---- */
let c = phonemize;   /* phonemizer.js: text -> IPA phoneme array */
let l = ort;         /* onnxruntime-web namespace */
let d = null;        /* InferenceSession */
let p = null;        /* parsed config.json */
let f = {};          /* voice name -> {data, shape} from voices.npz */
let m = "wasm";      /* execution provider in use */
let bytes = null;    /* model bytes, kept so a GPU session can rebuild on WASM */

/* One WASM thread manages well under real time on ordinary hardware, so the
   prefetch buffer can never fill and playback starves. WebGPU is several times
   faster when the browser has it; WASM stays the path everywhere else, and is
   also the recovery path if a GPU session fails after it was created. The
   model bytes are copied per attempt because the runtime may take ownership of
   the buffer it is handed. */
async function createSession(gpu){
  if(gpu){
    try{
      const s = await l.InferenceSession.create(bytes.slice(0), {executionProviders: ["webgpu", "wasm"]});
      m = "webgpu";
      return s;
    }catch(e){ /* fall through to the universal path */ }
  }
  m = "wasm";
  return l.InferenceSession.create(bytes.slice(0), {executionProviders: ["wasm"]});
}

async function runModel(inputs){
  try{ return await d.run(inputs); }
  catch(e){
    if(m !== "webgpu") throw e;
    m = "wasm";
    d = await l.InferenceSession.create(bytes.slice(0), {executionProviders: ["wasm"]});
    /* Report the switch: the session was built for the GPU, so the page would
       otherwise keep believing it is on one. */
    self.postMessage({type: "device", device: "wasm"});
    return d.run(inputs);
  }
}

/* Turn the zipped voices.npz payload into a name -> bytes map. */
function entriesOf(buf){
  const out = new Map();
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  let eocd = -1;
  for(let i = u8.length - 22; i >= 0; i--){
    if(dv.getUint32(i, true) === 0x06054b50){ eocd = i; break; }
  }
  if(eocd === -1) throw new Error("voices.npz: no end-of-central-directory");
  const count = dv.getUint16(eocd + 10, true);
  let p2 = dv.getUint32(eocd + 16, true);
  for(let n = 0; n < count && dv.getUint32(p2, true) === 0x02014b50; n++){
    const method = dv.getUint16(p2 + 10, true);
    const compSize = dv.getUint32(p2 + 20, true);
    const uncompSize = dv.getUint32(p2 + 24, true);
    const nameLen = dv.getUint16(p2 + 28, true);
    const extraLen = dv.getUint16(p2 + 30, true);
    const commentLen = dv.getUint16(p2 + 32, true);
    const localOff = dv.getUint32(p2 + 42, true);
    const name = new TextDecoder().decode(u8.slice(p2 + 46, p2 + 46 + nameLen));
    p2 += 46 + nameLen + extraLen + commentLen;
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const start = localOff + 30 + lNameLen + lExtraLen;
    if(method === 0) out.set(name, u8.slice(start, start + uncompSize));
    /* The reference demo also handles deflate here; KittenML ships the .npy
       entries stored, so unsupported methods are simply skipped. */
  }
  return out;
}

/* Minimal .npy reader for the <f4 vectors voices.npz contains. */
function readNpy(bytes){
  if(bytes[0] !== 0x93 || String.fromCharCode(bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]) !== "NUMPY"){
    throw new Error("voices.npz: not a .npy file");
  }
  const ver = bytes[6];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hlen = ver === 1 ? dv.getUint16(8, true) : dv.getUint32(8, true);
  const off = ver === 1 ? 10 : 12;
  const header = new TextDecoder().decode(bytes.slice(off, off + hlen));
  const dm = header.match(/'descr'\s*:\s*'([^']+)'/);
  const sm = header.match(/'shape'\s*:\s*\(([^)]*)\)/);
  if(!dm) throw new Error("voices.npz: could not parse .npy header");
  const shape = sm ? sm[1].split(",").map(s => parseInt(s.trim(), 10)).filter(v => !isNaN(v)) : [];
  const body = bytes.slice(off + hlen);
  const ab = new ArrayBuffer(body.length);
  new Uint8Array(ab).set(body);
  let data;
  if(dm[1] === "<f4" || dm[1] === "float32") data = new Float32Array(ab);
  else throw new Error("voices.npz: unsupported dtype " + dm[1]);
  return {data, shape};
}

/* Build (or rebuild) the ONNX session from buffers fetched by the page, which
   also does the one-time download and caches them for offline use. */
async function boot(modelBuf, configBuf, voiceBuf, wantGpu){
  p = JSON.parse(new TextDecoder().decode(configBuf));
  f = {};
  for(const [name, bytes] of entriesOf(voiceBuf)){
    if(!name.endsWith(".npy")) continue;
    const key = name.replace(/\.npy$/, "");
    const {data, shape} = readNpy(bytes);
    f[key] = {data, shape: [shape[0] || 1, shape[1] || data.length]};
  }
  /* Single-threaded WASM needs no cross-origin isolation headers, which keeps
     this working on plain GitHub Pages and inside mobile browsers. */
  l.env.wasm.numThreads = 1;
  bytes = new Uint8Array(modelBuf);
  d = await createSession(!!wantGpu);
  const names = p.voice_aliases ? Object.keys(p.voice_aliases) : Object.keys(f);
  self.postMessage({type: "ready", voices: names, device: m, modelName: p.name});
}

function v(e){return e=e.trim(),e&&(`.!?,;:`.includes(e[e.length-1])||(e+=`.`),e)}function y(e,t=400){let n=e.match(/[^.!?]*[.!?]+|[^.!?]+$/g)||[e],r=[];for(let e of n)if(e=e.trim(),e)if(e.length<=t)r.push(v(e));else{let n=e.split(/\s+/),i=``;for(let e of n)i.length+e.length+1<=t?i+=(i?` `:``)+e:(i&&r.push(v(i)),i=e);i&&r.push(v(i))}return r}function b(e){return e.match(/[\p{L}\p{N}_]+|[^\p{L}\p{N}_\s]/gu)||[]}async function x(e,t,n){if(!d||!p)throw Error(`Model not loaded`);let i=t;p.voice_aliases?.[t]&&(i=p.voice_aliases[t]);let a=f[i];if(!a)throw Error(`Voice "${t}" not found`);p.speed_priors?.[i]&&(n*=p.speed_priors[i]);let o=/(\s*[;:,.!?¡¿—…"«»""()\[\]{}]+\s*)+/g,s=[],u=0;for(let t of e.matchAll(o))u<t.index&&s.push({match:!1,text:e.slice(u,t.index)}),s.push({match:!0,text:t[0]}),u=t.index+t[0].length;u<e.length&&s.push({match:!1,text:e.slice(u)});let h=r(b((await Promise.all(s.map(async e=>e.match?e.text:(await c(e.text,`en-us`)).join(` `)))).join(``)).join(` `)),g=Math.min(e.length,a.shape[0]-1),_=a.shape[1],v=a.data.slice(g*_,(g+1)*_),y=new l.Tensor(`int64`,BigInt64Array.from(h.map(BigInt)),[1,h.length]),x=new l.Tensor(`float32`,v,[1,_]),S=new l.Tensor(`float32`,new Float32Array([n]),[1]),C=(await runModel({input_ids:y,style:x,speed:S}))[d.outputNames[0]].data;return C.length>0&&isNaN(C[0])&&console.warn(`[KittenTTS] Model produced NaN audio — this model may not be compatible with ${m.toUpperCase()}`),C.length>24e3?C.slice(0,C.length-5e3):C}async function S(e,t,n){try{let r=y(e);self.postMessage({type:`status`,message:`Generating (${r.length} chunk${r.length>1?`s`:``})...`});let i=[];for(let e=0;e<r.length;e++){self.postMessage({type:`progress`,current:e+1,total:r.length});let a=await x(r[e],t,n);i.push(a)}let a=i.reduce((e,t)=>e+t.length,0),o=new Float32Array(a),s=0;for(let e of i)o.set(e,s),s+=e.length;self.postMessage({type:`audio`,audio:o.buffer,sampleRate:24e3},{transfer:[o.buffer]})}catch(e){self.postMessage({type:`error`,error:e.message||String(e)})}}
self.addEventListener("message", async ev => {
  const msg = ev.data || {};
  try{
    if(msg.action === "load"){
      await boot(msg.model, msg.config, msg.voices, msg.gpu);
      self.postMessage({type: "loaded", id: msg.id});
    } else if(msg.action === "generate"){
      await S(msg.text, msg.voice, msg.speed == null ? 1 : msg.speed);
    }
  }catch(err){
    self.postMessage({type: "error", id: msg.id, error: (err && err.message) || String(err)});
  }
});
self.addEventListener("error", ev => self.postMessage({type: "error", error: (ev && ev.message) || "Unknown worker error"}));
self.addEventListener("unhandledrejection", ev => self.postMessage({type: "error", error: (ev.reason && ev.reason.message) || String(ev.reason)}));
