/**
 * The in-profile audit page. It is served from a one-shot loopback listener (server.ts), opened in a NEW tab of the profile through
 * Target.createTarget and driven with Runtime.evaluate only (the Runtime domain is never enabled, like the workflow engine). Nothing here talks to a third party:
 * the only network request is a fetch of the listener's own /echo (the request headers the browser really sends: Accept-Language, UA, client hints).
 * No STUN server is configured for the WebRTC probe, so only LOCAL (host) candidates can appear: a leak of the public address through a
 * server-reflexive candidate is NOT tested here (that needs a STUN server on the internet; use an external checker for it).
 * Written in plain ES2018 with no template literals so it embeds safely in a TS string. String.raw keeps the backslashes.
 */
export const PAGE_SCRIPT = String.raw`
function sha(input){
  var buf = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input.buffer ? input.buffer : input, input.byteOffset || 0, input.byteLength);
  return crypto.subtle.digest('SHA-256', buf).then(function(d){ return Array.from(new Uint8Array(d)).map(function(b){ return b.toString(16).padStart(2, '0'); }).join(''); });
}
async function canvasHash(){
  var c = document.createElement('canvas'); c.width = 280; c.height = 64;
  var x = c.getContext('2d');
  x.textBaseline = 'alphabetic'; x.fillStyle = '#f60'; x.fillRect(125, 1, 62, 20);
  x.fillStyle = '#069'; x.font = '14px Arial'; x.fillText('Cwm fjordbank glyphs vext quiz', 2, 15);
  x.fillStyle = 'rgba(102,204,0,0.7)'; x.font = '18pt Times New Roman'; x.fillText('ABX check 1234567890', 4, 45);
  x.globalCompositeOperation = 'multiply';
  var cols = [['#f2f', 50, 50], ['#2ff', 100, 50], ['#ff2', 75, 20]];
  for (var i = 0; i < cols.length; i++) { x.fillStyle = cols[i][0]; x.beginPath(); x.arc(cols[i][1], cols[i][2], 20, 0, Math.PI * 2, true); x.closePath(); x.fill(); }
  return sha(c.toDataURL());
}
async function webglInfo(){
  var c = document.createElement('canvas'); c.width = 128; c.height = 64;
  var gl = c.getContext('webgl', { preserveDrawingBuffer: true }) || c.getContext('experimental-webgl', { preserveDrawingBuffer: true });
  if (!gl) return { available: false };
  var ext = gl.getExtension('WEBGL_debug_renderer_info');
  var vs = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(vs, 'attribute vec2 p; varying vec2 v; void main(){ v = p; gl_Position = vec4(p, 0.0, 1.0); }'); gl.compileShader(vs);
  var fs = gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(fs, 'precision mediump float; varying vec2 v; void main(){ gl_FragColor = vec4(0.5 + 0.5 * sin(v.x * 13.7), 0.5 + 0.5 * cos(v.y * 7.3), fract(v.x * v.y * 91.17), 1.0); }'); gl.compileShader(fs);
  var pr = gl.createProgram(); gl.attachShader(pr, vs); gl.attachShader(pr, fs); gl.linkProgram(pr); gl.useProgram(pr);
  var b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.9,-0.9, 0.9,-0.8, 0.1,0.95, -0.7,0.6, 0.8,0.7, 0.0,-0.5]), gl.STATIC_DRAW);
  var loc = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.viewport(0, 0, 128, 64); gl.clearColor(0.1, 0.2, 0.3, 1); gl.clear(gl.COLOR_BUFFER_BIT); gl.drawArrays(gl.TRIANGLES, 0, 6);
  var px = new Uint8Array(128 * 64 * 4); gl.readPixels(0, 0, 128, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return {
    available: true,
    vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null,
    renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null,
    baseVendor: gl.getParameter(gl.VENDOR), baseRenderer: gl.getParameter(gl.RENDERER), version: gl.getParameter(gl.VERSION),
    render: await sha(px)
  };
}
async function audioHash(){
  var Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Ctx) return null;
  var ctx = new Ctx(1, 44100, 44100);
  var osc = ctx.createOscillator(); osc.type = 'triangle'; osc.frequency.value = 10000;
  var comp = ctx.createDynamicsCompressor();
  osc.connect(comp); comp.connect(ctx.destination); osc.start(0);
  var buf = await ctx.startRendering();
  return sha(buf.getChannelData(0));
}
async function rectsHash(){
  var host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:10.3px;top:20.7px;width:333.33px;font:16.5px/1.37 Arial;';
  host.innerHTML = '<span id="a" style="display:inline-block;width:12.345px;height:7.89px;transform:rotate(7.3deg)">rotated</span> <span id="b" style="font:italic 13.37px Georgia">Fractional text width</span><p id="d" style="font:bold 11.1px Times New Roman">The quick brown fox jumps over the lazy dog 0123456789</p>';
  document.body.appendChild(host);
  var out = [];
  ['a', 'b', 'd'].forEach(function(id){ var r = host.querySelector('#' + id).getBoundingClientRect(); out.push([r.x, r.y, r.width, r.height]); });
  var h = host.getBoundingClientRect(); out.push([h.x, h.y, h.width, h.height]);
  var s = await sha(JSON.stringify(out));
  host.remove();
  return s;
}
async function renderOnce(){
  var r = await Promise.all([canvasHash(), webglInfo(), audioHash(), rectsHash()]);
  return { canvas: r[0], webgl: r[1], audio: r[2], rects: r[3] };
}
function iceCandidates(ms){
  return new Promise(function(resolve){
    var out = []; var pc;
    try { pc = new RTCPeerConnection({ iceServers: [] }); } catch (e) { resolve({ error: String(e), candidates: out }); return; }
    var done = false;
    function fin(complete){ if (done) return; done = true; try { pc.close(); } catch (e) {} resolve({ candidates: out, complete: complete }); }
    pc.createDataChannel('x');
    pc.onicecandidate = function(ev){ if (ev.candidate) out.push(ev.candidate.candidate); else fin(true); };
    pc.createOffer().then(function(o){ return pc.setLocalDescription(o); }).catch(function(e){ done = true; resolve({ error: String(e), candidates: out }); });
    setTimeout(function(){ fin(false); }, ms);
  });
}
function workerInfo(){
  return new Promise(function(resolve){
    try {
      var src = 'postMessage({ua:navigator.userAgent,platform:navigator.platform,languages:navigator.languages,hc:navigator.hardwareConcurrency,tz:Intl.DateTimeFormat().resolvedOptions().timeZone})';
      var w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      w.onmessage = function(e){ resolve(e.data); w.terminate(); };
      w.onerror = function(e){ resolve({ error: String(e.message || e) }); };
      setTimeout(function(){ resolve({ error: 'timeout' }); }, 6000);
    } catch (e) { resolve({ error: String(e) }); }
  });
}
function intlOffset(tz, ms){
  try {
    var parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
    var g = function(t){ for (var i = 0; i < parts.length; i++) if (parts[i].type === t) return Number(parts[i].value); return NaN; };
    var asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second'));
    return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
  } catch (e) { return null; }
}
function mq(q){ try { return window.matchMedia(q).matches; } catch (e) { return null; } }
async function abxDiag(rtcMs){
  var nav = navigator, uad = nav.userAgentData, high = null;
  if (uad) { try { high = await uad.getHighEntropyValues(['platform', 'platformVersion', 'architecture', 'bitness', 'model', 'uaFullVersion', 'fullVersionList']); } catch (e) { high = { error: String(e) }; } }
  var tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  var instants = { jan: Date.UTC(2026, 0, 15, 12), jul: Date.UTC(2026, 6, 15, 12), now: Date.now() };
  var offsets = {};
  Object.keys(instants).forEach(function(k){ offsets[k] = { page: -new Date(instants[k]).getTimezoneOffset(), intl: intlOffset(tz, instants[k]) }; });
  var hdr = {};
  try { hdr = await (await fetch('echo', { cache: 'no-store' })).json(); } catch (e) { hdr = { error: String(e) }; }
  var dpr = window.devicePixelRatio;
  var r1 = await renderOnce(), r2 = await renderOnce();
  var rtc = await iceCandidates(rtcMs || 2500);
  var worker = await workerInfo();
  var rx = /^(\$?cdc_|\$?wdc_)|__playwright|__pwInitScripts|__pw_|puppeteer|__nightmare|_phantom|callPhantom|__selenium|__webdriver|__driver_|domAutomation|webdriver-evaluate|selenium/i;
  var leaked = [];
  Object.getOwnPropertyNames(window).forEach(function(k){ if (rx.test(k)) leaked.push('window.' + k); });
  Object.getOwnPropertyNames(document).forEach(function(k){ if (rx.test(k)) leaked.push('document.' + k); });
  return {
    ua: nav.userAgent, platform: nav.platform, vendor: nav.vendor, languages: Array.from(nav.languages), language: nav.language,
    hardwareConcurrency: nav.hardwareConcurrency, deviceMemory: nav.deviceMemory, maxTouchPoints: nav.maxTouchPoints,
    webdriver: nav.webdriver, pluginsLength: nav.plugins ? nav.plugins.length : 0,
    uaData: uad ? { brands: uad.brands, mobile: uad.mobile, platform: uad.platform, high: high } : null,
    tz: tz, locale: Intl.DateTimeFormat().resolvedOptions().locale, offsets: offsets,
    screen: { width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight, colorDepth: screen.colorDepth, dpr: dpr },
    viewport: { innerWidth: innerWidth, innerHeight: innerHeight, outerWidth: outerWidth, outerHeight: outerHeight },
    media: {
      dprExact: mq('(resolution: ' + dpr + 'dppx)') || mq('(min-resolution: ' + dpr + 'dppx)') && !mq('(min-resolution: ' + (dpr + 0.01) + 'dppx)'),
      deviceWidth: mq('(device-width: ' + screen.width + 'px)'), deviceHeight: mq('(device-height: ' + screen.height + 'px)'),
      hover: mq('(hover: hover)'), finePointer: mq('(pointer: fine)')
    },
    webgl: r1.webgl,
    stability: {
      canvas: [r1.canvas, r2.canvas], audio: [r1.audio, r2.audio], rects: [r1.rects, r2.rects],
      webgl: [r1.webgl && r1.webgl.render, r2.webgl && r2.webgl.render]
    },
    headers: hdr, worker: worker, rtc: rtc,
    automation: { leaked: leaked, chromeObject: typeof window.chrome, headlessUa: /Headless/i.test(nav.userAgent) }
  };
}
window.abxDiag = abxDiag;
`;

export const PAGE_HTML = (script: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>abx-diagnostics</title></head><body><div id="o">abx-diagnostics</div><script>${script}</script></body></html>`;
