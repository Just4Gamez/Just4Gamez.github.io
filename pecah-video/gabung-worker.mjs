// Worker untuk gabung part video. Tulis terus ke storan (bukan RAM) supaya fail besar boleh.
import * as M from './lib/mediabunny.min.mjs';
import { bacaPart, samaFormat, gabungSalin, gabungEncode, sumber } from './gabung-core.mjs';

const say = m => postMessage(m);

onmessage = async (e) => {
  const { files, name, handle, paksa } = e.data;
  let ah = null, wr = null;
  try {
    const parts = [];
    for (let i = 0; i < files.length; i++) {
      say({ type: 'st', text: 'Membaca part ' + (i + 1) + '...' });
      parts.push(await bacaPart(M, new M.Input({ source: sumber(M, files[i]), formats: M.ALL_FORMATS })));
    }
    const why = samaFormat(parts);
    if (why.length && !paksa) { say({ type: 'beza', why }); return; }

    let ws;
    if (handle) {
      // fail yang dipilih sendiri oleh pengguna (showSaveFilePicker)
      wr = await handle.createWritable();
      ws = new WritableStream({ write: c => wr.write({ type: 'write', position: c.position, data: c.data }) });
    } else {
      const root = await navigator.storage.getDirectory();
      for await (const n of root.keys()) if (n.endsWith('.mp4')) { try { await root.removeEntry(n); } catch (x) {} }
      const fh = await root.getFileHandle(name, { create: true });
      ah = await fh.createSyncAccessHandle();
      ah.truncate(0);
      ws = new WritableStream({ write: c => { ah.write(c.data, { at: c.position }); } });
    }
    const target = new M.StreamTarget(ws, { chunked: true, chunkSize: 8 * 1024 * 1024 });
    let lastSent = 0;
    const onProg = p => { const now = Date.now(); if (now - lastSent > 400 || p >= 1) { lastSent = now; say({ type: 'prog', p }); } };
    let total;
    if (!why.length) {
      say({ type: 'st', text: 'Menyambung (tanpa encode semula)...' });
      total = await gabungSalin(M, parts, target, onProg);
    } else {
      say({ type: 'st', text: 'Encode semula semua part (lambat)...' });
      let acodec = await M.getFirstEncodableAudioCodec(['aac', 'opus'], { numberOfChannels: 2, sampleRate: parts[0].ac?.sampleRate || 48000, bitrate: 128000 });
      if (!acodec) { (await import('./lib/mediabunny-aac-encoder.min.mjs')).registerAacEncoder(); acodec = 'aac'; }
      total = await gabungEncode(M, parts, target, onProg, { acodec });
    }
    if (ah) { ah.flush(); ah.close(); ah = null; }
    if (wr) { await wr.close(); wr = null; }
    say({ type: 'siap', total, lens: parts.map(p => p.len), salin: !why.length });
  } catch (err) {
    try { ah?.close(); } catch (x) {}
    try { await wr?.abort(); } catch (x) {}
    const msg = String(err && (err.message || err));
    say({ type: 'ralat', msg, ruang: /quota|space|QuotaExceeded/i.test(msg + (err && err.name)), baca: /BACA_GAGAL|network error|NotReadable/i.test(msg + (err && err.name)) });
  }
};
