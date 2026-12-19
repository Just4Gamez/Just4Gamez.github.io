// Teras gabung: sambung beberapa part video jadi satu MP4.
// Cara utama: salin terus (tanpa encode semula) bila semua part sama format.
// Kalau format berbeza: encode semula (lambat).

const eqBytes = (a, b) => {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const x = a instanceof Uint8Array ? a : new Uint8Array(a.buffer ? a.buffer.slice(a.byteOffset, a.byteOffset + a.byteLength) : a);
  const y = b instanceof Uint8Array ? b : new Uint8Array(b.buffer ? b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) : b);
  if (x.byteLength !== y.byteLength) return false;
  for (let i = 0; i < x.byteLength; i++) if (x[i] !== y[i]) return false;
  return true;
};

// Sumber fail yang cuba baca semula bila telefon gagal baca sekejap ("network error").
export function sumber(M, file) {
  return new M.StreamSource({
    getSize: () => file.size,
    read: async (start, end) => {
      let err;
      for (let t = 0; t < 6; t++) {
        try { return new Uint8Array(await file.slice(start, end).arrayBuffer()); }
        catch (e) { err = e; await new Promise(r => setTimeout(r, 300 * (t + 1) * (t + 1))); }
      }
      const x = new Error('BACA_GAGAL: ' + (err && (err.message || err)));
      x.bacaGagal = true; throw x;
    },
    maxCacheSize: 32 * 1024 * 1024,
    prefetchProfile: 'fileSystem',
  });
}

// Baca maklumat setiap part: masa mula, panjang, trek dan format.
export async function bacaPart(M, inp) {
  const vt = await inp.getPrimaryVideoTrack();
  const at = await inp.getPrimaryAudioTrack();
  const start = await inp.getFirstTimestamp();
  const end = await inp.computeDuration();
  // len = panjang part dari 0 (bunyi boleh mula sedikit negatif kerana 'priming' AAC)
  const info = { vt, at, start, end, len: end };
  if (vt) {
    info.vc = await vt.getDecoderConfig();
    info.vw = await vt.getDisplayWidth(); info.vh = await vt.getDisplayHeight();
    info.rot = await vt.getRotation();
  }
  if (at) info.ac = await at.getDecoderConfig();
  return info;
}

export function samaFormat(parts) {
  const a = parts[0], why = [];
  for (let i = 1; i < parts.length; i++) {
    const b = parts[i], n = 'Part ' + (i + 1);
    if (!!a.vt !== !!b.vt) why.push(n + ': ada/tiada gambar');
    if (!!a.at !== !!b.at) why.push(n + ': ada/tiada bunyi');
    if (a.vt && b.vt) {
      if (a.vt.codec !== b.vt.codec) why.push(n + ': jenis video lain (' + b.vt.codec + ')');
      else if (a.vc.codedWidth !== b.vc.codedWidth || a.vc.codedHeight !== b.vc.codedHeight) why.push(n + ': saiz video lain (' + b.vc.codedWidth + 'x' + b.vc.codedHeight + ')');
      else if (!eqBytes(a.vc.description, b.vc.description)) why.push(n + ': tetapan video lain');
      if (a.rot !== b.rot) why.push(n + ': arah video lain');
    }
    if (a.at && b.at) {
      if (a.at.codec !== b.at.codec) why.push(n + ': jenis bunyi lain (' + b.at.codec + ')');
      else if (a.ac.sampleRate !== b.ac.sampleRate || a.ac.numberOfChannels !== b.ac.numberOfChannels) why.push(n + ': tetapan bunyi lain (' + b.ac.sampleRate + ' Hz, ' + b.ac.numberOfChannels + ' saluran)');
      else if (!eqBytes(a.ac.description, b.ac.description)) why.push(n + ': tetapan bunyi lain');
    }
  }
  return why;
}

// Masa mula setiap part dalam video gabungan (saat).
export function susunan(parts) {
  const offs = []; let o = 0;
  for (const p of parts) { offs.push(o); o += p.len; }
  return offs;
}

// Gabung tanpa encode semula. target = Mediabunny Target. onProg(pecahan 0..1)
export async function gabungSalin(M, parts, target, onProg = () => {}) {
  const P0 = parts[0];
  const total = parts.reduce((s, p) => s + p.len, 0);
  const out = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: false }), target });
  let vs, as;
  if (P0.vt) { vs = new M.EncodedVideoPacketSource(P0.vt.codec); out.addVideoTrack(vs, P0.rot ? { rotation: P0.rot } : {}); }
  if (P0.at) { as = new M.EncodedAudioPacketSource(P0.at.codec); out.addAudioTrack(as); }
  await out.start();
  const offs = susunan(parts);
  const G = Math.max(0, -Math.min(0, P0.start)); // supaya tiada masa negatif
  let vDone = 0, aDone = 0;
  const report = () => onProg(Math.min(1, P0.at && P0.vt ? Math.min(vDone, aDone) / total : (P0.vt ? vDone : aDone) / total));

  const run = async (kind) => {
    const src = kind === 'v' ? vs : as;
    let first = true, last = 0;
    const pkDur = kind === 'a' && P0.ac ? (P0.at.codec === 'aac' ? 1024 / P0.ac.sampleRate : 0) : 0;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i], tr = kind === 'v' ? p.vt : p.at;
      const shift = offs[i] + G;
      const sink = new M.EncodedPacketSink(tr);
      let prev = null;
      const all = (async function* () {
        for await (const pk of sink.packets()) { if (prev) yield prev; prev = pk; }
        // paket bunyi terakhir yang kurang separuh (padding) dibuang supaya part seterusnya tak lewat
        if (prev && !(kind === 'a' && i < parts.length - 1 && prev.duration < pkDur * 0.5)) yield prev;
      })();
      for await (const pk of all) {
        let ts = pk.timestamp + shift;
        if (ts < 0) ts = 0;
        if (kind === 'a') {
          // paket 'priming' (masa negatif) di awal part 2, 3...: buang
          if (i > 0 && pk.timestamp < -1e-6) continue;
          // jangan undur; paket terakhir part sebelum boleh terlebih sikit, ia dipendekkan
          if (ts < last) ts = last;
        }
        const np = pk.clone({ timestamp: ts });
        if (first) { await src.add(np, { decoderConfig: kind === 'v' ? P0.vc : P0.ac }); first = false; }
        else await src.add(np);
        if (kind === 'a') last = ts;
        if (kind === 'v') vDone = Math.max(vDone, ts); else aDone = Math.max(aDone, ts);
        report();
      }
    }
    src.close();
    if (kind === 'v') vDone = total; else aDone = total;
    report();
  };
  await Promise.all([vs && run('v'), as && run('a')].filter(Boolean));
  await out.finalize();
  return total;
}

// Gabung dengan encode semula (bila format part berbeza). Lambat.
export async function gabungEncode(M, parts, target, onProg = () => {}, opt = {}) {
  const P0 = parts[0];
  const total = parts.reduce((s, p) => s + p.len, 0);
  const out = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: false }), target });
  let vs, as, W, H, SR, CH;
  if (P0.vt) {
    W = P0.vw; H = P0.vh;
    // saiz genap
    W -= W % 2; H -= H % 2;
    vs = new M.VideoSampleSource({ codec: 'avc', bitrate: opt.vbit || Math.round(W * H * 30 * 0.1), keyFrameInterval: 2 });
    out.addVideoTrack(vs);
  }
  if (P0.at) {
    SR = P0.ac.sampleRate; CH = Math.min(2, P0.ac.numberOfChannels);
    as = new M.AudioSampleSource({ codec: opt.acodec || 'aac', bitrate: 128000 });
    out.addAudioTrack(as);
  }
  await out.start();
  const offs = susunan(parts);
  let vDone = 0, aDone = 0;
  const report = () => onProg(Math.min(1, P0.at && P0.vt ? Math.min(vDone, aDone) / total : (P0.vt ? vDone : aDone) / total));

  const runV = async () => {
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]; if (!p.vt) continue;
      const shift = offs[i];
      const sink = new M.CanvasSink(p.vt, { width: W, height: H, fit: 'contain', poolSize: 2 });
      for await (const r of sink.canvases()) {
        const ts = Math.max(0, r.timestamp + shift);
        const s = new M.VideoSample(r.canvas, { timestamp: ts, duration: r.duration });
        await vs.add(s);
        s.close();
        vDone = ts; report();
      }
    }
    vs.close(); vDone = total; report();
  };
  const runA = async () => {
    let last = 0;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]; if (!p.at) continue;
      const shift = offs[i];
      const sink = new M.AudioSampleSink(p.at);
      for await (const s of sink.samples()) {
        let ts = Math.max(last, s.timestamp + shift);
        const n = s.numberOfFrames, sr = s.sampleRate, ch = s.numberOfChannels;
        const planes = [];
        for (let c = 0; c < ch; c++) { const a = new Float32Array(n); s.copyTo(a, { planeIndex: c, format: 'f32-planar' }); planes.push(a); }
        s.close();
        // tukar saluran
        let pl = [];
        for (let c = 0; c < CH; c++) {
          if (ch === CH) pl.push(planes[c]);
          else if (ch === 1) pl.push(planes[0]);
          else { const m = new Float32Array(n); for (const q of planes) for (let k = 0; k < n; k++) m[k] += q[k] / ch; pl.push(m); }
        }
        // tukar kadar sampel (linear)
        let nn = n;
        if (sr !== SR) {
          nn = Math.max(1, Math.round(n * SR / sr));
          pl = pl.map(a => { const b = new Float32Array(nn); for (let k = 0; k < nn; k++) { const x = k * sr / SR, j = Math.floor(x), f = x - j; b[k] = (a[j] ?? a[n - 1]) * (1 - f) + (a[j + 1] ?? a[n - 1]) * f; } return b; });
        }
        const data = new Float32Array(nn * CH);
        pl.forEach((a, c) => data.set(a, c * nn));
        const ns = new M.AudioSample({ data, format: 'f32-planar', numberOfChannels: CH, sampleRate: SR, timestamp: ts });
        await as.add(ns); ns.close();
        last = ts + nn / SR;
        aDone = ts; report();
      }
    }
    as.close(); aDone = total; report();
  };
  await Promise.all([vs && runV(), as && runA()].filter(Boolean));
  await out.finalize();
  return total;
}
