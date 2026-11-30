/**
 * Local http test site (127.0.0.1) serving the in-page probes. No third party involved.
 *   /probe    fingerprint probe page  -> window.abxProbe()  (canvas, webgl, audio, clientRects hashes)
 *   /audit    consistency audit page  -> window.abxAudit()  (navigator/Intl/screen/webgl/worker/webrtc)
 *   /stealth  stealth page            -> window.abxStealth()
 *   /leak     Runtime.enable detector -> window.__leak = {fired, done}
 *   /echo     JSON of the request headers (Accept-Language, UA, sec-ch-*)
 *   /cookie   sets the cookie given in ?name=&value= and echoes the Cookie header seen
 *   /whoami   echoes the Cookie header
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Site { port: number; origin: string; seen: { path: string; headers: Record<string, string | string[] | undefined> }[]; close(): Promise<void> }

const page = (title: string, script: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><div id="o">${title}</div><script>${script}</script></body></html>`;

const SHA = `
async function sha(input){
  const buf = typeof input === 'string' ? new TextEncoder().encode(input) : (input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
  const d = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2,'0')).join('');
}`;

export const PROBE_JS = `${SHA}
async function canvasProbe(){
  const c = document.createElement('canvas'); c.width = 280; c.height = 64;
  const x = c.getContext('2d');
  x.textBaseline = 'alphabetic'; x.fillStyle = '#f60'; x.fillRect(125, 1, 62, 20);
  x.fillStyle = '#069'; x.font = '14px Arial'; x.fillText('Cwm fjordbank glyphs vext quiz, \\ud83d\\ude03', 2, 15);
  x.fillStyle = 'rgba(102,204,0,0.7)'; x.font = '18pt Times New Roman'; x.fillText('ABX acceptance 1234567890', 4, 45);
  x.globalCompositeOperation = 'multiply';
  for (const [col, cx, cy] of [['#f2f', 50, 50], ['#2ff', 100, 50], ['#ff2', 75, 20]]) { x.fillStyle = col; x.beginPath(); x.arc(cx, cy, 20, 0, Math.PI * 2, true); x.closePath(); x.fill(); }
  const grad = x.createLinearGradient(0, 0, 280, 0); grad.addColorStop(0, '#123'); grad.addColorStop(1, '#fed');
  x.fillStyle = grad; x.fillRect(0, 56, 280, 8);
  const url = c.toDataURL();
  const img = x.getImageData(0, 0, 280, 64).data;
  return { canvas: await sha(url), canvasPixels: await sha(img) };
}
async function webglProbe(){
  const c = document.createElement('canvas'); c.width = 256; c.height = 128;
  const gl = c.getContext('webgl', { preserveDrawingBuffer: true }) || c.getContext('experimental-webgl', { preserveDrawingBuffer: true });
  if (!gl) return { available: false };
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const names = ['MAX_TEXTURE_SIZE','MAX_VIEWPORT_DIMS','MAX_VERTEX_ATTRIBS','MAX_VERTEX_UNIFORM_VECTORS','MAX_VARYING_VECTORS','MAX_COMBINED_TEXTURE_IMAGE_UNITS','MAX_VERTEX_TEXTURE_IMAGE_UNITS','MAX_TEXTURE_IMAGE_UNITS','MAX_FRAGMENT_UNIFORM_VECTORS','MAX_CUBE_MAP_TEXTURE_SIZE','MAX_RENDERBUFFER_SIZE','ALIASED_LINE_WIDTH_RANGE','ALIASED_POINT_SIZE_RANGE','RED_BITS','GREEN_BITS','BLUE_BITS','ALPHA_BITS','DEPTH_BITS','STENCIL_BITS','VERSION','SHADING_LANGUAGE_VERSION','VENDOR','RENDERER'];
  const params = {};
  for (const n of names) { try { const v = gl.getParameter(gl[n]); params[n] = (v && typeof v === 'object' && 'length' in v) ? Array.from(v) : v; } catch (e) { params[n] = 'err'; } }
  const prec = {};
  for (const sh of ['VERTEX_SHADER','FRAGMENT_SHADER']) for (const t of ['LOW_FLOAT','MEDIUM_FLOAT','HIGH_FLOAT','LOW_INT','MEDIUM_INT','HIGH_INT']) { const f = gl.getShaderPrecisionFormat(gl[sh], gl[t]); prec[sh + '.' + t] = f ? [f.rangeMin, f.rangeMax, f.precision] : null; }
  const exts = (gl.getSupportedExtensions() || []).slice().sort();
  const vs = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(vs, 'attribute vec2 p; varying vec2 v; void main(){ v = p; gl_Position = vec4(p, 0.0, 1.0); }'); gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(fs, 'precision mediump float; varying vec2 v; void main(){ gl_FragColor = vec4(0.5 + 0.5 * sin(v.x * 13.7), 0.5 + 0.5 * cos(v.y * 7.3), fract(v.x * v.y * 91.17), 1.0); }'); gl.compileShader(fs);
  const pr = gl.createProgram(); gl.attachShader(pr, vs); gl.attachShader(pr, fs); gl.linkProgram(pr); gl.useProgram(pr);
  const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.9,-0.9, 0.9,-0.8, 0.1,0.95, -0.7,0.6, 0.8,0.7, 0.0,-0.5]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.viewport(0, 0, 256, 128); gl.clearColor(0.1, 0.2, 0.3, 1); gl.clear(gl.COLOR_BUFFER_BIT); gl.drawArrays(gl.TRIANGLES, 0, 6);
  const px = new Uint8Array(256 * 128 * 4); gl.readPixels(0, 0, 256, 128, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return {
    available: true,
    unmaskedVendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null,
    unmaskedRenderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null,
    params, extensionsCount: exts.length,
    paramsHash: await sha(JSON.stringify({ params, prec, exts })),
    render: await sha(px),
    renderDataUrl: await sha(c.toDataURL()),
  };
}
async function audioProbe(){
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Ctx) return { available: false };
  const ctx = new Ctx(1, 44100, 44100);
  const osc = ctx.createOscillator(); osc.type = 'triangle'; osc.frequency.value = 10000;
  const comp = ctx.createDynamicsCompressor();
  for (const [k, v] of [['threshold', -50], ['knee', 40], ['ratio', 12], ['attack', 0], ['release', 0.25]]) { try { comp[k].value = v; } catch (e) {} }
  osc.connect(comp); comp.connect(ctx.destination); osc.start(0);
  const buf = await ctx.startRendering();
  const data = buf.getChannelData(0);
  let sum = 0; for (let i = 4500; i < 5000; i++) sum += Math.abs(data[i]);
  return { available: true, audio: await sha(data), sum };
}
async function rectsProbe(){
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:10.3px;top:20.7px;width:333.33px;font:16.5px/1.37 Arial;';
  host.innerHTML = '<span id="a" style="display:inline-block;width:12.345px;height:7.89px;transform:rotate(7.3deg)">rotated</span> <span id="b" style="font:italic 13.37px Georgia">Fractional text width \\ud83d\\ude00 \\u00e9\\u00e8</span><div id="c" style="width:55.55%;padding:1.1px;border:0.7px solid #000;zoom:1.13">block</div><p id="d" style="font:bold 11.1px Times New Roman">The quick brown fox jumps over the lazy dog 0123456789</p>';
  document.body.appendChild(host);
  const out = [];
  for (const id of ['a','b','c','d']) { const r = host.querySelector('#' + id).getBoundingClientRect(); out.push([r.x, r.y, r.width, r.height, r.top, r.left, r.right, r.bottom]); }
  const rg = document.createRange(); rg.selectNodeContents(host.querySelector('#d'));
  for (const r of rg.getClientRects()) out.push([r.x, r.y, r.width, r.height]);
  const h = host.getBoundingClientRect(); out.push([h.x, h.y, h.width, h.height]);
  const hash = await sha(JSON.stringify(out));
  host.remove();
  return { hash };
}
async function abxProbe(){
  const [c, g, a, r] = await Promise.all([canvasProbe(), webglProbe(), audioProbe(), rectsProbe()]);
  return { canvas: c.canvas, canvasPixels: c.canvasPixels, webgl: g, audio: a, rects: r.hash };
}
window.abxProbe = abxProbe;
`;

export const AUDIT_JS = `
function iceCandidates(ms){
  return new Promise((resolve) => {
    const out = []; let pc;
    try { pc = new RTCPeerConnection({ iceServers: [] }); } catch (e) { resolve({ error: String(e), candidates: out }); return; }
    pc.createDataChannel('x');
    pc.onicecandidate = (ev) => { if (ev.candidate) out.push(ev.candidate.candidate); else { try { pc.close(); } catch (e) {} resolve({ candidates: out, complete: true }); } };
    pc.createOffer().then((o) => pc.setLocalDescription(o)).catch((e) => resolve({ error: String(e), candidates: out }));
    setTimeout(() => { try { pc.close(); } catch (e) {} resolve({ candidates: out, complete: false }); }, ms);
  });
}
function workerInfo(){
  return new Promise((resolve) => {
    try {
      const src = 'postMessage({ua:navigator.userAgent,platform:navigator.platform,languages:navigator.languages,hc:navigator.hardwareConcurrency,tz:Intl.DateTimeFormat().resolvedOptions().timeZone,off:new Date(1752580800000).getTimezoneOffset()})';
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      w.onmessage = (e) => { resolve(e.data); w.terminate(); };
      w.onerror = (e) => resolve({ error: String(e.message || e) });
      setTimeout(() => resolve({ error: 'timeout' }), 8000);
    } catch (e) { resolve({ error: String(e) }); }
  });
}
async function abxAudit(rtcMs){
  const nav = navigator, uad = nav.userAgentData;
  let high = null;
  if (uad) { try { high = await uad.getHighEntropyValues(['platform','platformVersion','architecture','bitness','model','uaFullVersion','fullVersionList']); } catch (e) { high = { error: String(e) }; } }
  const probe = await window.abxProbe();
  const dates = { now: Date.now(), jan: Date.UTC(2026, 0, 15, 12), jul: Date.UTC(2026, 6, 15, 12) };
  const offsets = {}; for (const k in dates) offsets[k] = new Date(dates[k]).getTimezoneOffset();
  const hdr = await (await fetch('/echo', { cache: 'no-store' })).json();
  return {
    ua: nav.userAgent, appVersion: nav.appVersion, platform: nav.platform, vendor: nav.vendor, productSub: nav.productSub,
    languages: Array.from(nav.languages), language: nav.language,
    hardwareConcurrency: nav.hardwareConcurrency, deviceMemory: nav.deviceMemory, maxTouchPoints: nav.maxTouchPoints,
    uaData: uad ? { brands: uad.brands, mobile: uad.mobile, platform: uad.platform, high } : null,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: Intl.DateTimeFormat().resolvedOptions().locale,
    offsets, dates, dateString: new Date(dates.jul).toString(),
    screen: { width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight, colorDepth: screen.colorDepth, dpr: devicePixelRatio },
    viewport: { innerWidth, innerHeight, outerWidth, outerHeight },
    webgl: { available: probe.webgl.available, vendor: probe.webgl.unmaskedVendor, renderer: probe.webgl.unmaskedRenderer, baseVendor: probe.webgl.params && probe.webgl.params.VENDOR, baseRenderer: probe.webgl.params && probe.webgl.params.RENDERER },
    headers: hdr, worker: await workerInfo(), rtc: await iceCandidates(rtcMs || 6000),
  };
}
window.abxAudit = abxAudit;
`;

export const STEALTH_JS = `
function abxStealth(){
  const proto = Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver');
  const own = Object.getOwnPropertyDescriptor(navigator, 'webdriver');
  const rx = /^(\\$?cdc_|\\$?wdc_)|__playwright|__pwInitScripts|__pw_|puppeteer|__nightmare|_phantom|callPhantom|__selenium|__webdriver|__driver_|domAutomation|webdriver-evaluate|selenium/i;
  const keys = [];
  for (const k of Object.getOwnPropertyNames(window)) if (rx.test(k)) keys.push('window.' + k);
  for (const k of Object.getOwnPropertyNames(document)) if (rx.test(k)) keys.push('document.' + k);
  let getterSrc = null; try { getterSrc = proto && proto.get ? Function.prototype.toString.call(proto.get) : null; } catch (e) {}
  return {
    webdriver: navigator.webdriver, webdriverType: typeof navigator.webdriver,
    inNavigator: 'webdriver' in navigator,
    protoDescriptor: proto ? { hasGetter: typeof proto.get === 'function', hasSetter: typeof proto.set === 'function', enumerable: proto.enumerable, configurable: proto.configurable, getterNative: !!getterSrc && /\\[native code\\]/.test(getterSrc) } : null,
    ownDescriptor: own ? { enumerable: own.enumerable, configurable: own.configurable, hasValue: 'value' in own } : null,
    leakedGlobals: keys,
    chromeObj: typeof window.chrome, uaHeadless: /Headless/i.test(navigator.userAgent), ua: navigator.userAgent,
    pluginsLength: navigator.plugins.length, languages: Array.from(navigator.languages),
  };
}
window.abxStealth = abxStealth;
`;

export const LEAK_JS = `
window.__leak = { fired: 0, done: false };
function trap(){ const e = new Error('abx'); Object.defineProperty(e, 'stack', { configurable: true, get: function(){ window.__leak.fired++; return 'abx-stack'; } }); console.debug(e); }
trap(); setTimeout(trap, 120); setTimeout(function(){ window.__leak.done = true; document.getElementById('o').textContent = 'leak fired=' + window.__leak.fired; }, 700);
`;

export async function startSite(): Promise<Site> {
  const seen: Site['seen'] = [];
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/favicon.ico') { res.writeHead(404).end(); return; }
    seen.push({ path: u.pathname, headers: { ...req.headers } });
    const send = (ct: string, body: string, extra: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': ct, 'cache-control': 'no-store', ...extra }); res.end(body); };
    switch (u.pathname) {
      case '/probe': return send('text/html; charset=utf-8', page('probe', PROBE_JS));
      case '/audit': return send('text/html; charset=utf-8', page('audit', PROBE_JS + AUDIT_JS));
      case '/stealth': return send('text/html; charset=utf-8', page('stealth', STEALTH_JS));
      case '/leak': return send('text/html; charset=utf-8', page('leak', LEAK_JS));
      case '/echo': return send('application/json', JSON.stringify(Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v ?? '']))));
      case '/cookie': {
        const name = u.searchParams.get('name') ?? 'c', value = u.searchParams.get('value') ?? '';
        return send('application/json', JSON.stringify({ cookie: req.headers.cookie ?? '' }), { 'set-cookie': `${encodeURIComponent(name)}=${encodeURIComponent(value)}; Max-Age=86400; Path=/` });
      }
      case '/whoami': return send('application/json', JSON.stringify({ cookie: req.headers.cookie ?? '' }));
      default: return send('text/html; charset=utf-8', page('home', ''));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    port, origin: `http://127.0.0.1:${port}`, seen,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
