const { app, BrowserWindow, session, dialog, shell, Menu, nativeTheme, ipcMain, globalShortcut } = require('electron');

// Keep GPU enabled (software raster path was still dying ~4 min). Only mild stability switch:
try { app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion'); } catch (_g3) {}

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process'); const { execFile } = require('child_process');
const ROOT = __dirname;

/** Launch installed Flydigi xHaptics Engine (Windows default path). */
const FDG_ENGINE_CANDIDATES = [
  'C:\\\\Program Files\\\\Flydigi\\\\Engine\\\\xHaptics Engine.exe',
  'C:\\\\Program Files (x86)\\\\Flydigi\\\\Engine\\\\xHaptics Engine.exe',
  process.env.FDG_ENGINE_PATH
].filter(Boolean);

function launchFlydigiEngine() {
  return new Promise(async (resolve) => {
    const fsSync = require('fs');
    let target = null;
    for (const p of FDG_ENGINE_CANDIDATES) {
      try {
        if (p && fsSync.existsSync(p)) { target = p; break; }
      } catch (_) {}
    }
    if (!target) {
      console.warn('[engine] xHaptics Engine.exe not found in default paths');
      resolve({ ok: false, error: 'not_found' });
      return;
    }
    try {
      const errMsg = await shell.openPath(target);
      if (errMsg) {
        // fallback spawn
        const child = spawn(target, [], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
        resolve({ ok: true, path: target, method: 'spawn' });
        return;
      }
      resolve({ ok: true, path: target, method: 'openPath' });
    } catch (e) {
      try {
        const child = spawn(target, [], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
        resolve({ ok: true, path: target, method: 'spawn' });
      } catch (e2) {
        console.error('[engine] launch failed', e2);
        resolve({ ok: false, error: String(e2 && e2.message || e2) });
      }
    }
  });
}


let server;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm'
};

function send(res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

/** Rolling HID report-rate + live axes/buttons from SPA probe (for gamepad-test on macOS). */
let hidRateState = {
  hz: 0,
  hzCount: 0,
  hzArrival: 0,
  hzAll: 0,
  hzEf: 0,
  hzAxis: 0,
  samples: 0,
  source: '',
  updatedAt: 0,
  device: ''
};

let hidLiveState = {
  updatedAt: 0,
  device: '',
  axes: [0, 0, 0, 0],
  buttons: [],
  buttonsRaw: 0,
  lt: 0,
  rt: 0
};

/** Test tab sets this by GET /api/hid-live-state; probe only streams while wanted. */
let hidLiveWantedUntil = 0;
let hidProbeArmed = false;
let hidProbeMainWc = null;
let buttonMapState = { map: {}, updatedAt: 0 };


function noteHidLiveWanted() {
  hidLiveWantedUntil = Date.now() + 15000;
  if (!hidProbeArmed && hidProbeMainWc) {
    hidProbeArmed = true;
    try { injectHidRateProbe(hidProbeMainWc); } catch (_ip) {}
  }
}

function isHidLiveWanted() {
  return Date.now() < hidLiveWantedUntil;
}

function setHidRate(hz, source, device, extra) {
  const n = Number(hz);
  if (!Number.isFinite(n) || n < 0) return;
  extra = extra || {};
  hidRateState = {
    hz: Math.round(n),
    hzCount: Math.round(Number(extra.hzCount) || 0),
    hzArrival: Math.round(Number(extra.hzArrival) || 0),
    hzAll: Math.round(Number(extra.hzAll) || 0),
    hzEf: Math.round(Number(extra.hzEf) || 0),
    hzAxis: Math.round(Number(extra.hzAxis) || 0),
    samples: Number(extra.samples) || 0,
    source: source || 'hid',
    updatedAt: Date.now(),
    device: device || hidRateState.device || ''
  };
}

function setHidLive(payload) {
  if (!payload || typeof payload !== 'object') return;
  const axes = Array.isArray(payload.axes) ? payload.axes.slice(0, 4).map(Number) : hidLiveState.axes;
  const buttons = Array.isArray(payload.buttons) ? payload.buttons.map(b => !!b) : hidLiveState.buttons;
  hidLiveState = {
    updatedAt: Date.now(),
    device: payload.device || hidLiveState.device || '',
    axes: axes,
    buttons: buttons,
    buttonsRaw: Number(payload.buttonsRaw) || 0,
    lt: Number(payload.lt) || 0,
    rt: Number(payload.rt) || 0
  };
  if (payload.hz != null) setHidRate(payload.hz, payload.source || 'hid-live', payload.device);
}

/** Injected into every page: count inputreport on already-open (or newly opened) HID devices. */
function hidRateProbeSource() {
  return `(() => {
    if (window.__fdgHidRateProbe) return;
    window.__fdgHidRateProbe = true;
    let count = 0;
    let t0 = performance.now();
    let deviceName = '';
    let lastAxes = [0, 0, 0, 0];
    let lastRawAxes = [0, 0, 0, 0];
    let lastButtons = new Array(25).fill(false);
    let lastRaw = 0;
    let lastLt = 0;
    let lastRt = 0;
    let lastPost = 0;
    let streamWanted = false;
    let wasWanted = false;
    let lastParsedAt = 0;
    let hookedDevice = null;
    let lastEnableAt = 0;
    let vibOn = false;
    let lastVibAt = 0;

    // GPA6 / VADER DInput bit map (from Space Station macro recorder)
    // Indices: 0-15 standard, 16 Home, 17 C, 18 Z, 19-24 M1-M6
    const BIT_TO_GP = {
      0: 12, 1: 15, 2: 13, 3: 14,
      4: 0, 5: 1, 7: 2, 8: 3,
      9: 9, 10: 4, 11: 5, 12: 6, 13: 7,
      14: 10, 15: 11,
      16: 17, 17: 18,
      18: 19, 19: 20, 20: 21, 21: 22, 22: 23, 23: 24,
      24: 16, 28: 8
    };

    function sumBytes(n, from, to) {
      let t = 0;
      for (let e = from; e < to; e++) t = (t + n[e]) & 255;
      return t;
    }
    function checksum32(n) {
      return sumBytes(n, 2, 31);
    }
    function buildCmd(cmdId, payload) {
      const total = 4 + payload.length + 1;
      const s = new Uint8Array(total);
      s[0] = 90; s[1] = 165; s[2] = cmdId; s[3] = payload.length + 2;
      s.set(payload, 4);
      s[total - 1] = sumBytes(s, 2, total - 1);
      return s;
    }
    function buildDinputPacket(enabled) {
      // Enable BOTH XInput + DInput while testing:
      // XInput -> Gamepad API (analog LT/RT, View/Home, vibrationActuator on many Mac setups)
      // DInput -> 0xEF HID stream fallback
      const p = new Uint8Array(27);
      p[0] = enabled ? 1 : 255; // xinputStatus
      p[1] = enabled ? 1 : 0;   // dinputStatus
      p[2] = 255; p[3] = 255; p[4] = 255;
      return buildCmd(17, p);
    }
    // Motor test packets (cmd 0x53) — several variants used by firmware tools
    function buildMotorPacket(target, on, style) {
      // Official SPA: area 0 grip, target 0/1, mode 2 + params [0, strength, 6]
      // style 0/1 = grip L/R modes, 2/3 = alt params
      const area = 0;
      const tgt = target & 1;
      if (!on) {
        const p = new Uint8Array(3);
        p[0] = area; p[1] = tgt; p[2] = 0; // mode off
        return buildCmd(83, p);
      }
      const strength = style === 1 ? 64 : 255;
      const p = new Uint8Array(6);
      p[0] = area; p[1] = tgt; p[2] = 2; // mode on with params
      p[3] = 0; p[4] = strength; p[5] = 6;
      return buildCmd(83, p);
    }
    function getOutputReportId(device) {
      try {
        for (const c of device.collections || []) {
          for (const r of c.outputReports || []) {
            if (r.reportId != null) return r.reportId;
          }
        }
      } catch (e) {}
      return 0;
    }
    async function sendRaw(pkt) {
      const d = hookedDevice;
      if (!d || !d.opened) return false;
      // Collect output report IDs (official stack pads to report size)
      const reportIds = [];
      let maxSize = 0;
      try {
        for (const c of d.collections || []) {
          for (const r of c.outputReports || []) {
            if (r.reportId != null) reportIds.push(r.reportId);
            try {
              let bits = 0;
              for (const it of (r.items || [])) bits += (it.reportSize || 0) * (it.reportCount || 0);
              if (bits) maxSize = Math.max(maxSize, Math.ceil(bits / 8));
            } catch (e0) {}
          }
        }
      } catch (e1) {}
      if (!reportIds.length) reportIds.push(0, getOutputReportId(d));
      const sizes = [];
      if (maxSize > pkt.length) sizes.push(maxSize);
      sizes.push(pkt.length, 32, 64, 48);
      const tried = {};
      for (const rid of reportIds) {
        for (const sz of sizes) {
          if (sz < pkt.length) continue;
          const key = rid + ':' + sz;
          if (tried[key]) continue;
          tried[key] = 1;
          try {
            const buf = new Uint8Array(sz);
            buf.set(pkt);
            await d.sendReport(rid, buf);
            return true;
          } catch (e2) {}
        }
      }
      return false;
    }
    async function sendDinput(enabled) {
      if (await sendRaw(buildDinputPacket(enabled))) lastEnableAt = performance.now();
    }
    async function sendVib(on, cfg) {
      cfg = cfg || {};
      const leftOn = on && (cfg.left !== false);
      const rightOn = on && (cfg.right !== false);
      const ls = (cfg.leftStrength != null) ? (cfg.leftStrength & 255) : 255;
      const rs = (cfg.rightStrength != null) ? (cfg.rightStrength & 255) : 255;
      // Also try Gamepad vibrationActuator (some Mac builds expose it)
      try {
        const gps = navigator.getGamepads ? navigator.getGamepads() : [];
        for (let gi = 0; gi < gps.length; gi++) {
          const g = gps[gi];
          if (!g || !g.vibrationActuator || !g.vibrationActuator.playEffect) continue;
          if (!on) {
            try { if (g.vibrationActuator.reset) g.vibrationActuator.reset(); } catch (e) {}
            try {
              g.vibrationActuator.playEffect('dual-rumble', {
                startDelay: 0, duration: 0, strongMagnitude: 0, weakMagnitude: 0
              });
            } catch (e) {}
            continue;
          }
          const strong = leftOn ? (ls / 255) : 0;
          const weak = rightOn ? (rs / 255) : 0;
          try {
            g.vibrationActuator.playEffect('dual-rumble', {
              startDelay: 0, duration: 400,
              strongMagnitude: strong, weakMagnitude: weak
            });
          } catch (e) {}
        }
      } catch (e) {}
      // HID: cmd 83 grip motors (several payload variants — firmware differs)
      async function one(target, strength, enable) {
        const area = 0, tgt = target & 1;
        const variants = [];
        if (!enable || strength <= 0) {
          variants.push(Uint8Array.of(area, tgt, 0));
          variants.push(Uint8Array.of(area, tgt, 0, 0, 0, 0));
        } else {
          variants.push(Uint8Array.of(area, tgt, 2, 0, strength, 6));
          variants.push(Uint8Array.of(area, tgt, 1, 0, strength, 6));
          variants.push(Uint8Array.of(area, tgt, 2, strength));
          variants.push(Uint8Array.of(tgt, strength));
        }
        for (let vi = 0; vi < variants.length; vi++) {
          try { await sendRaw(buildCmd(83, variants[vi])); } catch (e) {}
        }
      }
      await one(0, ls, leftOn);
      await one(1, rs, rightOn);
      // Combined left/right in one packet (some firmwares)
      try {
        if (on) {
          const both = new Uint8Array(8);
          both[0] = 0; both[1] = 0; both[2] = 2; both[3] = 0; both[4] = leftOn ? ls : 0; both[5] = 6;
          await sendRaw(buildCmd(83, both));
          const both2 = Uint8Array.of(leftOn ? ls : 0, rightOn ? rs : 0);
          await sendRaw(buildCmd(83, both2));
        }
      } catch (e) {}
      lastVibAt = performance.now();
    }

    function parseLive(data) {
      if (!data || data.length < 32) return null;
      if (data[0] !== 90 || data[1] !== 165 || data[2] !== 239) return null;
      if (data[31] !== checksum32(data)) return null;
      const t = new DataView(data.buffer, data.byteOffset + 3, 12);
      const scale = 32767;
      const lxI = t.getInt16(0, true);
      const lyI = t.getInt16(2, true);
      const rxI = t.getInt16(4, true);
      const ryI = t.getInt16(6, true);
      const lx = lxI / scale;
      const ly = lyI / scale;
      const rx = rxI / scale;
      const ry = ryI / scale;
      const raw = t.getUint32(8, true) >>> 0;
      const buttons = new Array(25).fill(false);
      for (const bitStr of Object.keys(BIT_TO_GP)) {
        const bit = Number(bitStr);
        if (raw & (1 << bit)) buttons[BIT_TO_GP[bit]] = true;
      }
      // HID stream: LT/RT are digital bits only (no tail-byte "analog" — caused 0-100 flicker)
      let lt = buttons[6] ? 1 : 0;
      let rt = buttons[7] ? 1 : 0;

      return {
        axes: [
          Math.max(-1, Math.min(1, lx)),
          Math.max(-1, Math.min(1, -ly)),
          Math.max(-1, Math.min(1, rx)),
          Math.max(-1, Math.min(1, -ry))
        ],
        rawAxes: [lxI, lyI, rxI, ryI],
        buttons,
        buttonsRaw: raw,
        lt, rt
      };
    }

    let efCount = 0;
    let axisChangeCount = 0;
    let prevRawAxes = null;
    const arrivals = [];
    function onReport(ev) {
      count++;
      const nowA = performance.now();
      // Lightweight rate sampling only when stream not needed (avoid 1000Hz full parse forever)
      if (!streamWanted) {
        if (arrivals.length < 64) arrivals.push(nowA);
        else if ((count & 15) === 0) {
          arrivals.push(nowA);
          while (arrivals.length > 64) arrivals.shift();
        }
        return;
      }
      arrivals.push(nowA);
      while (arrivals.length > 400) arrivals.shift();
      try {
        const f = ev.data;
        const data = new Uint8Array(f.byteLength);
        for (let i = 0; i < f.byteLength; i++) data[i] = f.getUint8(i);
        const parsed = parseLive(data);
        if (parsed) {
          lastAxes = parsed.axes;
          lastRawAxes = parsed.rawAxes || lastRawAxes;
          lastButtons = parsed.buttons;
          lastRaw = parsed.buttonsRaw;
          lastLt = parsed.lt;
          lastRt = parsed.rt;
          lastParsedAt = performance.now();
          efCount++;
          if (parsed.rawAxes) {
            if (prevRawAxes) {
              for (let ai = 0; ai < 4; ai++) {
                if (parsed.rawAxes[ai] !== prevRawAxes[ai]) { axisChangeCount++; break; }
              }
            }
            prevRawAxes = parsed.rawAxes;
          }
        }
      } catch (e) {}

      if (!streamWanted) return;
      const now = performance.now();
      if (now - lastPost < 16) return; // ~60 Hz UI stream while testing
      if (!lastParsedAt || now - lastParsedAt > 2500) return;
      lastPost = now;
      fetch('/api/hid-live-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          axes: lastAxes,
          rawAxes: lastRawAxes,
          buttons: lastButtons,
          buttonsRaw: lastRaw,
          lt: lastLt,
          rt: lastRt,
          device: deviceName || ''
        })
      }).catch(() => {});
    }

    function hook(d) {
      if (!d || d.__fdgHooked) return;
      d.__fdgHooked = true;
      hookedDevice = d;
      try {
        d.addEventListener('inputreport', onReport);
        deviceName = d.productName || deviceName || ('VID 0x' + (d.vendorId || 0).toString(16));
      } catch (e) {}
    }
    function scan() {
      if (!navigator.hid) return;
      navigator.hid.getDevices().then(ds => {
        for (const d of ds) if (d.opened) hook(d);
      }).catch(() => {});
    }
    try {
      if (window.HIDDevice && HIDDevice.prototype) {
        const origOpen = HIDDevice.prototype.open;
        if (origOpen && !HIDDevice.prototype.__fdgOpenHooked) {
          HIDDevice.prototype.__fdgOpenHooked = true;
          HIDDevice.prototype.open = async function (...args) {
            const ret = await origOpen.apply(this, args);
            hook(this);
            return ret;
          };
        }
      }
    } catch (e) {}
    scan();
    setInterval(scan, 3000);

    setInterval(() => {
      fetch('/api/hid-live-wanted', { cache: 'no-store' })
        .then(r => r.json())
        .then(j => {
          streamWanted = !!(j && j.wanted);
          if (streamWanted && !wasWanted) sendDinput(true);
          else if (!streamWanted && wasWanted) { sendDinput(false); if (vibOn) { vibOn = false; sendVib(false); } }
          // no periodic dinput re-assert
          wasWanted = streamWanted;
        }).catch(() => { streamWanted = false; });
    }, 500);

    setInterval(() => {
      fetch('/api/hid-vibrate', { cache: 'no-store' })
        .then(r => r.json())
        .then(j => {
          const on = !!(j && j.on);
          const cfg = j || {};
          if (on) {
            try { scan(); } catch (e) {}
            if (!hookedDevice || !hookedDevice.opened) {
              try {
                navigator.hid.getDevices().then(ds => {
                  for (const d of ds) { if (d.opened) hook(d); }
                }).catch(() => {});
              } catch (e) {}
            }
          }
          if (on !== vibOn || (on && performance.now() - lastVibAt > 120)) {
            vibOn = on;
            sendVib(on, cfg);
          }
        }).catch(() => {});
    }, 100);

    setInterval(() => {
      const now = performance.now();
      const elapsed = (now - t0) / 1000;
      const hzAll = elapsed > 0.2 ? (count / elapsed) : 0;
      const hzEf = elapsed > 0.2 ? (efCount / elapsed) : 0;
      const hzAxis = elapsed > 0.2 ? (axisChangeCount / elapsed) : 0;
      count = 0; efCount = 0; axisChangeCount = 0; t0 = now;
      let hzArrival = 0;
      const recent = arrivals.filter(function (t) { return now - t < 400; });
      if (recent.length >= 4) {
        const gaps = [];
        for (let i = 1; i < recent.length; i++) gaps.push(recent[i] - recent[i - 1]);
        gaps.sort(function (a, b) { return a - b; });
        const med = gaps[Math.floor(gaps.length / 2)] || 0;
        if (med > 0.15) hzArrival = 1000 / med;
      }
      // Prefer highest credible rate (all reports, EF stream, axis changes, inter-arrival)
      const hz = Math.max(hzAll, hzEf, hzAxis, hzArrival);
      if (hz < 1) return;
      fetch('/api/hid-report-rate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hz: Math.round(hz),
          hzAll: Math.round(hzAll),
          hzEf: Math.round(hzEf),
          hzAxis: Math.round(hzAxis),
          hzArrival: Math.round(hzArrival),
          source: 'hid-probe',
          device: deviceName || '',
          platform: 'mac'
        })
      }).catch(() => {});
    }, 1000);
  })();`;
}

function injectHidRateProbe(webContents) {
  if (!webContents || webContents.isDestroyed()) return;
  webContents.executeJavaScript(hidRateProbeSource(), true).catch(() => {});
}



/** Collect request body as Buffer. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Proxy POST /api/Update/firmware|software → https://space_station.flydigi.com
 * For firmware responses, rewrite chip_list[*].url to same-origin /cdn-proxy/<host>/<path>
 * so Electron's localhost-only network filter still allows the download.
 */
async function proxyFlydigiApi(req, res, pathname) {
  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ code: 1, message: err.message }));
  }

  const options = {
    hostname: 'space_station.flydigi.com',
    port: 443,
    path: pathname,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Content-Length': body.length,
      'User-Agent': 'FlydigiSpaceStationOffline/5.0.0',
      'Origin': 'https://space_station.flydigi.com',
      'Referer': 'https://space_station.flydigi.com/'
    }
  };

  const upstream = https.request(options, upstreamRes => {
    const chunks = [];
    upstreamRes.on('data', c => chunks.push(c));
    upstreamRes.on('end', () => {
      let buf = Buffer.concat(chunks);
      // Rewrite CDN URLs only for firmware check responses.
      if (pathname === '/api/Update/firmware' && (upstreamRes.statusCode || 500) < 400) {
        try {
          const json = JSON.parse(buf.toString('utf8'));
          const chips = json && json.data && json.data.chip_list;
          if (chips && typeof chips === 'object') {
            for (const key of Object.keys(chips)) {
              const chip = chips[key];
              if (chip && typeof chip.url === 'string' && /^https?:\/\//i.test(chip.url)) {
                const u = new URL(chip.url);
                // /cdn-proxy/api-web.cdn.flydigi.com/devicefirmwares/...
                chip.url = `http://127.0.0.1:${server.address().port}/cdn-proxy/${u.host}${u.pathname}${u.search || ''}`;
              }
            }
          }
          buf = Buffer.from(JSON.stringify(json), 'utf8');
        } catch (e) {
          console.error('[firmware-proxy] rewrite failed', e.message);
        }
      }
      res.writeHead(upstreamRes.statusCode || 502, {
        'Content-Type': upstreamRes.headers['content-type'] || 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
        'Content-Length': buf.length
      });
      res.end(buf);
    });
  });
  upstream.on('error', err => {
    console.error('[firmware-proxy]', err.message);
    send(res, 502, 'application/json; charset=utf-8', JSON.stringify({
      code: 1,
      message: 'firmware_api_unavailable',
      detail: err.message,
      hint: 'Нужен интернет для проверки прошивок на space_station.flydigi.com'
    }));
  });
  upstream.setTimeout(30000, () => {
    upstream.destroy(new Error('timeout'));
  });
  upstream.end(body);
}

/**
 * Stream a firmware file from Flydigi CDN.
 * pathAfterPrefix = "api-web.cdn.flydigi.com/devicefirmwares/..."
 */

/**
 * Proxy /api/screen_pic/* → https://space_station.flydigi.com/api/screen_pic/*
 * Used by controller screen official material library.
 */
function proxyScreenPic(req, res, pathname, search) {
  const pathWithQuery = pathname + (search || '');
  const isGet = (req.method || 'GET').toUpperCase() === 'GET';
  const lib = https;
  const headers = {
    'Accept': 'application/json, */*',
    'User-Agent': 'FlydigiSpaceStationOffline/5.0.0',
    'Origin': 'https://space_station.flydigi.com',
    'Referer': 'https://space_station.flydigi.com/'
  };

  const startUpstream = (bodyBuf) => {
    if (bodyBuf && bodyBuf.length) {
      headers['Content-Type'] = req.headers['content-type'] || 'application/json';
      headers['Content-Length'] = bodyBuf.length;
    }
    const options = {
      hostname: 'space_station.flydigi.com',
      port: 443,
      path: pathWithQuery,
      method: req.method || 'GET',
      headers
    };
    const upstream = lib.request(options, upstreamRes => {
      const chunks = [];
      upstreamRes.on('data', c => chunks.push(c));
      upstreamRes.on('end', () => {
        let buf = Buffer.concat(chunks);
        // Leave CDN imagePath absolute — renderer is allowed to reach *.flydigi.com
        const ctype = upstreamRes.headers['content-type'] || 'application/json; charset=utf-8';
        res.writeHead(upstreamRes.statusCode || 500, {
          'Content-Type': ctype,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(buf);
      });
    });
    upstream.on('error', err => {
      send(res, 502, 'application/json; charset=utf-8', JSON.stringify({ code: 1, message: String(err.message || err) }));
    });
    if (bodyBuf && bodyBuf.length) upstream.write(bodyBuf);
    upstream.end();
  };

  if (isGet || (req.method || '').toUpperCase() === 'HEAD') {
    startUpstream(null);
  } else {
    readBody(req).then(startUpstream).catch(err => {
      send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ code: 1, message: err.message }));
    });
  }
}

function proxyCdn(req, res, pathAfterPrefix) {
  const slash = pathAfterPrefix.indexOf('/');
  if (slash <= 0) {
    return send(res, 400, 'text/plain; charset=utf-8', 'Bad CDN path');
  }
  const host = pathAfterPrefix.slice(0, slash);
  const remotePath = pathAfterPrefix.slice(slash);

  // Only allow known Flydigi CDN hosts.
  const allowed = /^(?:[\w-]+\.)*flydigi\.com$/i;
  if (!allowed.test(host)) {
    return send(res, 403, 'text/plain; charset=utf-8', 'CDN host not allowed: ' + host);
  }

  // CDN often serves over http; try https first, fall back handled by URL from API (usually http).
  // Use http for api-web (official firmware URLs are http://api-web.cdn.flydigi.com/...).
  const useHttps = false;
  const lib = useHttps ? https : http;
  const options = {
    hostname: host,
    port: useHttps ? 443 : 80,
    path: remotePath,
    method: 'GET',
    headers: {
      'User-Agent': 'FlydigiSpaceStationOffline/5.0.0',
      'Accept': '*/*'
    }
  };

  const upstream = lib.request(options, upstreamRes => {
    // Follow one redirect if CDN issues one.
    if (upstreamRes.statusCode >= 300 && upstreamRes.statusCode < 400 && upstreamRes.headers.location) {
      try {
        const loc = new URL(upstreamRes.headers.location, `http://${host}`);
        if (!allowed.test(loc.hostname)) {
          return send(res, 502, 'text/plain; charset=utf-8', 'Redirect host not allowed');
        }
        const redirLib = loc.protocol === 'https:' ? https : http;
        const redir = redirLib.request(
          {
            hostname: loc.hostname,
            port: loc.port || (loc.protocol === 'https:' ? 443 : 80),
            path: loc.pathname + loc.search,
            method: 'GET',
            headers: { 'User-Agent': 'FlydigiSpaceStationOffline/5.0.0', Accept: '*/*' }
          },
          r2 => {
            res.writeHead(r2.statusCode || 502, {
              'Content-Type': r2.headers['content-type'] || 'application/octet-stream',
              'Content-Length': r2.headers['content-length'] || undefined,
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'no-store'
            });
            r2.pipe(res);
          }
        );
        redir.on('error', err => send(res, 502, 'text/plain; charset=utf-8', err.message));
        redir.end();
        return;
      } catch (e) {
        return send(res, 502, 'text/plain; charset=utf-8', e.message);
      }
    }
    res.writeHead(upstreamRes.statusCode || 502, {
      'Content-Type': upstreamRes.headers['content-type'] || 'application/octet-stream',
      'Content-Length': upstreamRes.headers['content-length'] || undefined,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store'
    });
    upstreamRes.pipe(res);
  });
  upstream.on('error', err => {
    console.error('[cdn-proxy]', host, err.message);
    send(res, 502, 'text/plain; charset=utf-8', 'CDN unavailable: ' + err.message);
  });
  upstream.setTimeout(120000, () => upstream.destroy(new Error('timeout')));
  upstream.end();
}



function attachEngineWsProxy(server) {
  try {
    server.on('upgrade', (req, socket, head) => {
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        let upstreamPath = null;
        if (u.pathname.startsWith('/engine-ws')) {
          upstreamPath = u.pathname.slice('/engine-ws'.length) || '/';
        } else if (u.pathname.startsWith('/api/engine/')) {
          upstreamPath = u.pathname;
        } else {
          try { socket.destroy(); } catch (_d) {}
          return;
        }
        if (!upstreamPath.startsWith('/')) upstreamPath = '/' + upstreamPath;
        const headers = { ...req.headers, host: '127.0.0.1:18758' };
        const upstreamReq = http.request({
          hostname: '127.0.0.1',
          port: 18758,
          path: upstreamPath + (u.search || ''),
          method: 'GET',
          headers
        });
        upstreamReq.on('upgrade', (upRes, upSocket, upHead) => {
          const lines = [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: ' + (upRes.headers.upgrade || 'websocket'),
            'Connection: ' + (upRes.headers.connection || 'Upgrade')
          ];
          if (upRes.headers['sec-websocket-accept']) {
            lines.push('Sec-WebSocket-Accept: ' + upRes.headers['sec-websocket-accept']);
          }
          if (upRes.headers['sec-websocket-protocol']) {
            lines.push('Sec-WebSocket-Protocol: ' + upRes.headers['sec-websocket-protocol']);
          }
          lines.push('', '');
          socket.write(lines.join('\r\n'));
          if (upHead && upHead.length) socket.write(upHead);
          upSocket.pipe(socket);
          socket.pipe(upSocket);
          upSocket.on('error', () => { try { socket.destroy(); } catch (e) {} });
          socket.on('error', () => { try { upSocket.destroy(); } catch (e) {} });
        });
        upstreamReq.on('error', () => {
          try {
            socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
            socket.destroy();
          } catch (e) {}
        });
        upstreamReq.on('response', (res) => {
          try {
            socket.write('HTTP/1.1 ' + (res.statusCode || 502) + ' ' + (res.statusMessage || 'Error') + '\r\nConnection: close\r\n\r\n');
            res.pipe(socket);
          } catch (e) {}
        });
        if (head && head.length) upstreamReq.write(head);
        upstreamReq.end();
      } catch (err) {
        try { socket.destroy(); } catch (e) {}
      }
    });
  } catch (err) {
    console.error('[engine-ws] attach failed', err);
  }
}

function startServer() {
  return new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);

      // Shared HID report-rate (written by page probe, read by gamepad-test)
      let hidVibrateUntil = 0;
      let hidVibrateCfg = { left: true, right: true, leftStrength: 255, rightStrength: 255 };
      function noteHidVibrate(on, cfg) {
        if (!on) {
          hidVibrateUntil = 0;
          hidVibrateCfg = { left: false, right: false, leftStrength: 0, rightStrength: 0 };
          return;
        }
        hidVibrateUntil = Date.now() + 900;
        if (cfg && typeof cfg === 'object') {
          if (cfg.left != null) hidVibrateCfg.left = !!cfg.left;
          if (cfg.right != null) hidVibrateCfg.right = !!cfg.right;
          if (cfg.leftStrength != null) hidVibrateCfg.leftStrength = Math.max(0, Math.min(255, Number(cfg.leftStrength) || 0));
          if (cfg.rightStrength != null) hidVibrateCfg.rightStrength = Math.max(0, Math.min(255, Number(cfg.rightStrength) || 0));
        }
      }
      function isHidVibrateWanted() {
        return Date.now() < hidVibrateUntil;
      }
      function getHidVibrateState() {
        return {
          on: isHidVibrateWanted(),
          left: !!hidVibrateCfg.left,
          right: !!hidVibrateCfg.right,
          leftStrength: hidVibrateCfg.leftStrength,
          rightStrength: hidVibrateCfg.rightStrength
        };
      }

      if (pathname === '/api/hid-vibrate') {
        if (req.method === 'POST') {
          return readBody(req).then(buf => {
            try {
              const j = JSON.parse(buf.toString('utf8') || '{}');
              noteHidVibrate(!!j.on, j);
            } catch (e) {}
            send(res, 204, 'text/plain', '');
          }).catch(() => send(res, 400, 'text/plain', 'bad'));
        }
        if (req.method === 'GET' || req.method === 'OPTIONS') {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
            return res.end();
          }
          return send(res, 200, 'application/json; charset=utf-8', JSON.stringify(getHidVibrateState()));
        }
      }

      if (pathname === '/api/button-map') {
        if (req.method === 'POST') {
          return readBody(req).then(buf => {
            try {
              const j = JSON.parse(buf.toString('utf8') || '{}');
              if (j && j.map && typeof j.map === 'object') {
                buttonMapState = {
                  map: j.map,
                  updatedAt: Number(j.updatedAt) || Date.now()
                };
              }
            } catch (e) {}
            send(res, 204, 'text/plain', '');
          }).catch(() => send(res, 400, 'text/plain', 'bad'));
        }
        if (req.method === 'GET' || req.method === 'OPTIONS') {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
            return res.end();
          }
          return send(res, 200, 'application/json; charset=utf-8', JSON.stringify(buttonMapState));
        }
      }

      if (pathname === '/api/hid-live-wanted') {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
          });
          return res.end();
        }
        if (req.method === 'POST') {
          try { noteHidLiveWanted(); } catch (_n) {}
          return send(res, 204, 'text/plain', '');
        }
        if (req.method === 'GET') {
          return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ wanted: isHidLiveWanted() }));
        }
        return send(res, 405, 'text/plain', 'method');
      }

      if (pathname === '/api/hid-live-state') {
        if (req.method === 'POST') {
          return readBody(req).then(buf => {
            try {
              const j = JSON.parse(buf.toString('utf8') || '{}');
              setHidLive(j);
            } catch (e) {}
            send(res, 204, 'text/plain', '');
          }).catch(() => send(res, 400, 'text/plain', 'bad'));
        }
        if (req.method === 'GET' || req.method === 'OPTIONS') {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
              'Access-Control-Allow-Headers': 'Content-Type'
            });
            return res.end();
          }
          noteHidLiveWanted();
          const ageMs = hidLiveState.updatedAt ? (Date.now() - hidLiveState.updatedAt) : null;
          return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({
            axes: hidLiveState.axes,
            rawAxes: hidLiveState.rawAxes,
            buttons: hidLiveState.buttons,
            buttonsRaw: hidLiveState.buttonsRaw,
            lt: hidLiveState.lt,
            rt: hidLiveState.rt,
            device: hidLiveState.device,
            ageMs,
            fresh: ageMs != null && ageMs < 1500,
            streaming: isHidLiveWanted()
          }));
        }
      }

      if (pathname === '/api/hid-report-rate') {
        if (req.method === 'POST') {
          return readBody(req).then(buf => {
            try {
              const j = JSON.parse(buf.toString('utf8') || '{}');
              setHidRate(j.hz, j.source, j.device, j);
            } catch (e) {}
            send(res, 204, 'text/plain', '');
          }).catch(() => send(res, 400, 'text/plain', 'bad'));
        }
        if (req.method === 'GET' || req.method === 'OPTIONS') {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
              'Access-Control-Allow-Headers': 'Content-Type'
            });
            return res.end();
          }
          const ageMs = hidRateState.updatedAt ? (Date.now() - hidRateState.updatedAt) : null;
          return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({
            hz: hidRateState.hz,
            hzCount: hidRateState.hzCount,
            hzArrival: hidRateState.hzArrival,
            hzAll: hidRateState.hzAll,
            hzEf: hidRateState.hzEf,
            hzAxis: hidRateState.hzAxis,
            samples: hidRateState.samples,
            source: hidRateState.source,
            device: hidRateState.device,
            ageMs,
            fresh: ageMs != null && ageMs < 3000
          }));
        }
      }

      // Keyboard Space Station: captured offline-compatible API responses.
      if (pathname === '/space-api/space-api/feature-flags' && req.method === 'GET') {
        return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ data: [] }));
      }
      if (pathname === '/space-api/space-api/kc' && req.method === 'POST') {
        req.resume();
        return send(res, 201, 'application/json; charset=utf-8', JSON.stringify({}));
      }


      // Telemetry is intentionally disabled in this offline wrapper.
      if (pathname === '/data-api/space_station' && req.method === 'POST') {
        req.resume();
        return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ err: '0', msg: 'success', data: [] }));
      }

      // Firmware / software update — proxy to official Flydigi API (needs internet).
      // CDN firmware files are rewritten to /cdn-proxy/... so the renderer stays on localhost.
      if ((pathname === '/api/Update/firmware' || pathname === '/api/Update/software') && req.method === 'POST') {
        return proxyFlydigiApi(req, res, pathname);
      }

      // Proxy firmware binaries from Flydigi CDN (http + https).
      
      // Official screen material library (GIF/PNG catalog for controller screen).
      if (pathname.startsWith('/api/screen_pic')) {
        const search = new URL(req.url, 'http://127.0.0.1').search || '';
        return proxyScreenPic(req, res, pathname, search);
      }

      if (pathname.startsWith('/cdn-proxy/')) {
        return proxyCdn(req, res, pathname.slice('/cdn-proxy/'.length));
      }

      // Account and cloud APIs cannot be used offline.
      if (pathname.startsWith('/space-api')) {
        return send(res, 503, 'application/json; charset=utf-8', JSON.stringify({
          error: 'offline_mode',
          message: 'Cloud features are unavailable offline.'
        }));
      }

      // Same-origin proxy to the installed local Flydigi Engine (avoids CORS preflight).
      // Covers: /api/engine/version, owner acquire/renew/release, ws-ticket, etc.
      if (pathname.startsWith('/engine-proxy')) {
        const upstreamPath = pathname.slice('/engine-proxy'.length) || '/';
        // Answer CORS preflight locally (Engine may not see our origin).
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type, Idempotency-Key, X-Engine-Launch-Token, X-GPA6-Profile-Owner, X-Engine-UI-Token, X-Engine-UI-Path, X-Client-Name, X-Client-Version, X-Protocol-Version',
            'Access-Control-Max-Age': '600'
          });
          return res.end();
        }
        const headers = { ...req.headers, host: '127.0.0.1:18757' };
        // Prefer official origin so Engine's CORS matches what it expects if it checks.
        headers['origin'] = 'https://space_station.flydigi.com';
        delete headers['referer'];
        const options = {
          hostname: '127.0.0.1',
          port: 18757,
          path: upstreamPath + (new URL(req.url, 'http://127.0.0.1').search || ''),
          method: req.method,
          headers
        };
        const upstream = http.request(options, upstreamRes => {
          const outHeaders = { ...upstreamRes.headers, 'Access-Control-Allow-Origin': '*' };
          res.writeHead(upstreamRes.statusCode || 502, outHeaders);
          upstreamRes.pipe(res);
        });
        upstream.on('error', err =>
          send(res, 502, 'application/json; charset=utf-8', JSON.stringify({
            error: 'engine_unavailable',
            message: err.message,
            hint: 'Install and start the official Flydigi Space Station so Engine listens on 127.0.0.1:18757'
          }))
        );
        req.pipe(upstream);
        return;
      }

      // Resolve the root URL before checking path containment.
      let staticPath = pathname;
      if (staticPath === '/keyboard' || staticPath === '/keyboard/') staticPath = '/keyboard/index.html';
      if (staticPath === '/gamepad-test' || staticPath === '/gamepad-test/') staticPath = '/gamepad-test/index.html';
      let target = staticPath === '/' ? path.join(ROOT, 'index.html') : path.resolve(ROOT, '.' + staticPath);
      const relative = path.relative(ROOT, target);
      if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) {
        return send(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
      }

      fs.readFile(target, (err, data) => {
        if (err) {
          return send(res, 404, 'text/plain; charset=utf-8', 'Offline resource not captured: ' + pathname);
        }
        const ext = path.extname(target).toLowerCase();
        if (ext === '.js') {
          let js = data.toString('utf8');
          // Rewrite Engine URL to same-origin proxy so browser never does cross-origin requests.
          js = js.replaceAll('http://127.0.0.1:18757', `http://127.0.0.1:${server.address().port}/engine-proxy`);
          js = js.replaceAll('http://localhost:18757', `http://127.0.0.1:${server.address().port}/engine-proxy`);
          js = js.replaceAll('ws://127.0.0.1:18758', `ws://127.0.0.1:${server.address().port}/engine-ws`);
          js = js.replaceAll('ws://localhost:18758', `ws://127.0.0.1:${server.address().port}/engine-ws`);
          data = Buffer.from(js, 'utf8');
        }
        send(res, 200, MIME[ext] || 'application/octet-stream', data);
      });
    });

    // Use an OS-assigned free port. A stale second FSS5 process or another
    // local service must not leave startup waiting forever on the old fixed port.
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

async function createWindow(port) {
  // No File/Edit/View menu. Native frame: correct 100vh layout + window by title bar.
  Menu.setApplicationMenu(null);

  try { nativeTheme.themeSource = 'dark'; } catch (_) {}
  const TITLEBAR_BG = '#0B0E14';
  // Prefer full display refresh (120/144 Hz); avoid background throttling
    
  const win = new BrowserWindow({
    icon: fs.existsSync(path.join(ROOT, 'build', 'icon.ico')) ? path.join(ROOT, 'build', 'icon.ico') : path.join(ROOT, 'build', 'icon.png'),
    width: 1600,
    height: 1100,
    minWidth: 1160,
    minHeight: 900,
    backgroundColor: TITLEBAR_BG,
    title: 'Flydigi Space Station Offline',
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ROOT, 'preload-window.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: true,
      spellcheck: false,
      v8CacheOptions: 'yes',
      enableWebSQL: false
    }
  });
  win.setMenuBarVisibility(false);
  try { win.webContents.setBackgroundThrottling(true); } catch (_bt) {}
  var _idleTrimTimer = null;
  win.on('blur', function () {
    try { win.webContents.setBackgroundThrottling(true); } catch (_b) {}
    if (_idleTrimTimer) clearTimeout(_idleTrimTimer);
    _idleTrimTimer = setTimeout(function () {
      try { session.defaultSession.clearCache(); } catch (_c) {}
    }, 60000);
  });
  win.on('focus', function () {
    if (_idleTrimTimer) { clearTimeout(_idleTrimTimer); _idleTrimTimer = null; }
  });

  win.webContents.on('render-process-gone', function (e, details) {
    var reason = details && details.reason;
    console.error('[fdg] render-process-gone', reason, details && details.exitCode);
    // Only auto-recover on hard crashes (not clean exits)
    if (reason === 'crashed' || reason === 'oom' || reason === 'killed' || reason === 'launch-failed') {
      try { setTimeout(function () { if (!win.isDestroyed()) win.reload(); }, 800); } catch (_r) {}
    }
  });
  // Do NOT reload on 'unresponsive' — false positives were bouncing UI to home ~4 min
  win.on('unresponsive', function () {
    console.error('[fdg] window unresponsive (no auto-reload)');
  });


  // Intercept SPA Engine launch protocol -> open local xHaptics Engine.exe
  win.webContents.on('will-navigate', (event, url) => {
    if (url && String(url).startsWith('flydigi-xhaptics://')) {
      event.preventDefault();
      launchFlydigiEngine();
    }
  });
  win.webContents.on('will-redirect', (event, url) => {
    if (url && String(url).startsWith('flydigi-xhaptics://')) {
      event.preventDefault();
      launchFlydigiEngine();
    }
  });
  try {
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (url && String(url).startsWith('flydigi-xhaptics://')) {
        launchFlydigiEngine();
        return { action: 'deny' };
      }
      if (url && /^https?:/i.test(url)) {
        shell.openExternal(url);
        return { action: 'deny' };
      }
      return { action: 'deny' };
    });
  } catch (e) {}

  win.on('closed', () => {
    try { if (server) { server.close(); server = null; } } catch (e) {}
    app.quit();
  });
  try { win.webContents.setBackgroundThrottling(true); } catch (_) {}

  // Only close — no minimize / maximize system buttons
  try { ipcMain.removeAllListeners('fdg-window-close'); } catch (_) {}
  ipcMain.handle('fdg-open-external', async (_e, url) => {
  try { if (url && /^https?:/i.test(String(url))) await shell.openExternal(String(url)); return { ok: true }; }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('fdg-launch-engine', async () => launchFlydigiEngine());
ipcMain.on('fdg-launch-engine-fire', () => { launchFlydigiEngine(); });
ipcMain.on('fdg-window-close', () => {
    if (!win.isDestroyed()) win.close();
  });

  // ─── WebHID device chooser ───────────────────────────────────────────────
  // Must be registered on the Session (not webContents). Electron has no built-in
  // HID picker; without a proper handler requestDevice() resolves to [] instantly.
  const ses = win.webContents.session;

  ses.on('select-hid-device', async (event, details, callback) => {
    event.preventDefault();

    // Keep the chooser open while the user decides. Also listen for hot-plug
    // so a device that appears after the dialog opens can still be selected.
    let resolved = false;
    const finish = (deviceId) => {
      if (resolved) return;
      resolved = true;
      ses.removeListener('hid-device-added', onAdded);
      ses.removeListener('hid-device-removed', onRemoved);
      callback(deviceId || '');
    };

    const onAdded = (_e, device) => {
      console.log('[HID] device added while chooser open:', device.deviceName, device.vendorId, device.productId);
    };
    const onRemoved = (_e, device) => {
      console.log('[HID] device removed while chooser open:', device.deviceName);
    };
    ses.on('hid-device-added', onAdded);
    ses.on('hid-device-removed', onRemoved);

    const devices = details.deviceList || [];
    console.log('[HID] select-hid-device, devices found:', devices.length);
    devices.forEach(d => console.log('  →', d.deviceName, `VID=${d.vendorId} PID=${d.productId}`, d.deviceId));

    if (!devices.length) {
      // No matching HID devices right now. Show a message instead of silently
      // cancelling — otherwise the site's modal flashes and disappears.
      const result = await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Устройства не найдены',
        message: 'Подключённые HID-устройства, подходящие под фильтры сайта, не обнаружены.',
        detail:
          '1. Подключите геймпад Flydigi по USB (или через донгл).\n' +
          '2. Убедитесь, что устройство видно в Диспетчере устройств Windows.\n' +
          '3. Нажмите «Добавить устройство» ещё раз.\n\n' +
          'Если устройство подключено, но не появляется — возможно, оно уже занято другим приложением (официальный Space Station / Engine) или фильтры WebHID его отсекают.',
        buttons: ['OK'],
        defaultId: 0,
        noLink: true
      });
      finish('');
      return;
    }

    const labels = devices.map(d =>
      `${d.deviceName || 'HID device'}  (VID ${d.vendorId.toString(16)}, PID ${d.productId.toString(16)})`
    );

    const result = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'Выбор геймпада Flydigi',
      message: 'Выберите устройство для подключения:',
      detail: 'После выбора сайт получит доступ к этому HID-устройству.',
      buttons: [...labels, 'Отмена'],
      cancelId: labels.length,
      defaultId: 0,
      noLink: true
    });

    if (result.response < devices.length) {
      finish(devices[result.response].deviceId);
    } else {
      finish('');
    }
  });

  // Persist permission for devices the user already granted in this session
  // (and auto-allow Flydigi VID so subsequent getDevices() works).
  ses.setDevicePermissionHandler((details) => {
    if (details.deviceType !== 'hid') return false;
    // Flydigi VIDs: 0x04b4 (old), 0x37d7 (current)
    const vid = details.device?.vendorId;
    if (vid === 0x04b4 || vid === 0x37d7) return true;
    // Also allow anything previously granted via the chooser for this origin.
    return false;
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    // Local app pages stay in-app; external links (e.g. Keyboard Space Station) open in the system browser.
    if (url.startsWith('http://127.0.0.1:')) return { action: 'allow' };
    if (url.startsWith('https://') || url.startsWith('http://')) {
      shell.openExternal(url).catch(err => console.error('[openExternal]', err));
      return { action: 'deny' }; // deny in-app window; we already opened externally
    }
    return { action: 'deny' };
  });

  hidProbeMainWc = win.webContents;
  const armProbe = () => {
    if (hidProbeArmed || isHidLiveWanted()) {
      try { injectHidRateProbe(win.webContents); } catch (_a) {}
    }
  };
  win.webContents.on('did-finish-load', () => {
    hidProbeMainWc = win.webContents;
    armProbe();
  });
  // do not re-inject on every in-page navigate

  
  // DevTools: F12 / Ctrl+Shift+I / Cmd+Option+I (no menu)
  const toggleDevTools = () => {
    try {
      const w = BrowserWindow.getFocusedWindow() || win;
      if (!w || w.isDestroyed()) return;
      if (w.webContents.isDevToolsOpened()) w.webContents.closeDevTools();
      else w.webContents.openDevTools({ mode: 'detach' });
    } catch (e) { console.warn('[devtools]', e); }
  };
  try {
    globalShortcut.register('F12', toggleDevTools);
    globalShortcut.register('CommandOrControl+Shift+I', toggleDevTools);
    globalShortcut.register('Command+Option+I', toggleDevTools);
    globalShortcut.register('Control+Shift+I', toggleDevTools);
  } catch (e) { console.warn('[devtools] shortcut register failed', e); }
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = (input.key || '').toLowerCase();
    if (key === 'f12') { toggleDevTools(); event.preventDefault(); return; }
    if (key === 'i' && input.control && input.shift) { toggleDevTools(); event.preventDefault(); return; }
    if (key === 'i' && input.meta && input.alt) { toggleDevTools(); event.preventDefault(); return; }
  });

  
  // Idle CPU/GPU optimization when window not focused
  const setRendererIdle = (idle) => {
    try {
      if (!win || win.isDestroyed()) return;
      win.webContents.setBackgroundThrottling(true);
      if (typeof win.webContents.setFrameRate === 'function') {
        win.webContents.setFrameRate(idle ? 2 : 60);
      }
      win.webContents.executeJavaScript(
        'try{window.__fdgIdle=' + (idle ? 'true' : 'false') + ';document.documentElement.dataset.fdgIdle="' + (idle ? '1' : '0') + '";}catch(e){}',
        true
      ).catch(() => {});
    } catch (e) {}
  };
  win.on('focus', () => setRendererIdle(false));
  win.on('blur', () => setRendererIdle(true));
  win.on('minimize', () => setRendererIdle(true));
  win.on('restore', () => setRendererIdle(false));
  app.on('browser-window-blur', () => setRendererIdle(true));
  app.on('browser-window-focus', () => setRendererIdle(false));

  // Renderer-to-main startup confirmation, with a direct DOM fallback.
  // The preload IPC can be missed during early React hydration; inspect the
  // real app mount before showing any diagnostic to the user.
  let fdgUiMounted = false;
  ipcMain.on('fdg-ui-mounted', (event) => {
    if (event.sender === win.webContents) {
      fdgUiMounted = true;
      console.log('[fdg-startup-watchdog] renderer reported UI mount');
    }
  });
  setTimeout(async () => {
    if (win.isDestroyed() || fdgUiMounted) return;
    let domState = null;
    try {
      domState = await win.webContents.executeJavaScript(`(() => {
        const shell = document.getElementById('root');
        const app = document.getElementById('web-root') || shell;
        if (!shell || !app) return { mounted: false, reason: 'root missing' };
        const s = getComputedStyle(app), r = app.getBoundingClientRect();
        const text = (app.innerText || app.textContent || '').trim();
        const visual = !!app.querySelector('img,canvas,svg,video,iframe');
        return { mounted: s.display !== 'none' && s.visibility !== 'hidden' &&
          Number(s.opacity) > 0 && r.width > 0 && r.height > 0 &&
          (text.length >= 2 || visual), text: text.slice(0, 180), width: r.width, height: r.height };
      })()`, true);
    } catch (e) {
      domState = { mounted: false, error: String(e && e.message || e) };
    }
    if (win.isDestroyed() || fdgUiMounted || (domState && domState.mounted)) {
      console.log('[fdg-startup-watchdog] DOM mount verified', domState);
      return;
    }
    const state = {
      url: (() => { try { return win.webContents.getURL(); } catch (_) { return '(unavailable)'; } })(),
      loading: (() => { try { return win.webContents.isLoadingMainFrame(); } catch (_) { return '(unavailable)'; } })(),
      rendererCrashed: (() => { try { return win.webContents.isCrashed(); } catch (_) { return '(unavailable)'; } })(),
      dom: domState,
      serverPort: port,
      rootPath: ROOT,
      electron: process.versions.electron,
      chromium: process.versions.chrome
    };
    console.error('[fdg-startup-watchdog] UI mount was not verified', state);
    try { if (!win.isVisible()) win.show(); win.focus(); } catch (_) {}
    dialog.showMessageBox(win, {
      type: 'error',
      title: 'FSS5 Offline — диагностика запуска',
      message: 'Главный интерфейс не подтвердил видимую отрисовку.',
      detail: JSON.stringify(state, null, 2),
      buttons: ['OK'],
      noLink: true
    }).catch(err => console.error('[fdg-startup-watchdog] native dialog failed', err));
  }, 20000);

  // Main-process fallback: this timer is independent of page load events.
  // If Chromium never finishes loading the local page, replace the black screen
  // with a native HTML diagnostic page so the user can report the actual state.
  let fdgMainFrameFinished = false;
  let fdgMainFrameFailed = false;
  // Ignore Electron's initial about:blank completion. Only the actual local app
  // document counts as a successful startup.
  win.webContents.on('did-finish-load', () => {
    let loadedUrl = '';
    try { loadedUrl = win.webContents.getURL(); } catch (_) {}
    if (loadedUrl.startsWith('http://127.0.0.1:' + port + '/')) {
      fdgMainFrameFinished = true;
      console.log('[fdg-startup-watchdog] local main frame finished:', loadedUrl);
    }
  });
  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (isMainFrame && code !== -3) fdgMainFrameFailed = true;
  });
  setTimeout(() => {
    if (win.isDestroyed() || fdgMainFrameFinished) return;
    const state = {
      url: (() => { try { return win.webContents.getURL(); } catch (_) { return '(unavailable)'; } })(),
      loading: (() => { try { return win.webContents.isLoadingMainFrame(); } catch (_) { return '(unavailable)'; } })(),
      failed: fdgMainFrameFailed,
      serverPort: port,
      rootPath: ROOT,
      platform: process.platform,
      electron: process.versions.electron,
      chromium: process.versions.chrome
    };
    console.error('[fdg-startup-watchdog] Main frame did not finish loading', state);
    const safe = JSON.stringify(state, null, 2).replace(/</g, '\\u003c');
    const html = '<!doctype html><meta charset="utf-8"><title>FSS5 startup diagnostic</title>' +
      '<style>body{margin:0;padding:32px;background:#111722;color:#edf2f7;font:14px/1.55 system-ui}h1{font-size:22px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#080c12;padding:18px;border-radius:8px;color:#dbeafe}</style>' +
      '<h1>FSS5 Offline — локальная страница не загрузилась</h1>' +
      '<p>Главное окно Electron не получило событие завершения загрузки за 15 секунд. Ниже состояние процесса и локального сервера.</p><pre>' + safe + '</pre>';
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(err => {
      console.error('[fdg-startup-watchdog] Could not show fallback page', err);
    });
  }, 15000);

  // Renderer-side blank-screen watchdog. This is injected by Electron itself,
  // so it still works when the page's inline/module JavaScript fails to execute.
  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    console.error('[fdg-main-diagnostic] did-fail-load', code, description, url, 'mainFrame=' + isMainFrame);
  });
  win.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 2) console.error('[fdg-renderer-console]', message, sourceId + ':' + line);
  });
  win.webContents.on('did-finish-load', () => {
    setTimeout(() => {
      if (win.isDestroyed()) return;
      win.webContents.executeJavaScript(`(() => {
        const root = document.getElementById('root');
        const text = root ? (root.innerText || '').trim() : '';
        // Always show diagnostics on a blank-screen report. React may have
        // mounted hidden SVG/DOM nodes; child presence is not proof of a visible UI.
        if (document.getElementById('fdg-electron-watchdog')) return;
        const panel = document.createElement('section');
        panel.id = 'fdg-electron-watchdog';
        panel.style.cssText = 'position:fixed;inset:42px 18px 18px;z-index:2147483647;overflow:auto;padding:22px;border:1px solid #718096;border-radius:10px;background:#111722;color:#edf2f7;font:14px/1.5 system-ui,sans-serif;box-shadow:0 12px 40px #000a';
        const heading = document.createElement('h2');
        heading.textContent = 'FSS5 Offline: интерфейс не отрисован';
        heading.style.cssText = 'margin:0 0 12px;font-size:20px';
        const details = document.createElement('pre');
        details.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;padding:14px;background:#080c12;border-radius:8px;color:#dbeafe';
        const entries = performance.getEntriesByType('resource').slice(-35).map(x => x.name + ' [' + Math.round(x.duration) + ' ms]');
        const errors = window.__fdgBootLog || [];
        details.textContent = 'URL: ' + location.href +
          '\\nreadyState: ' + document.readyState +
          '\\nroot: ' + !!root +
          '\\nroot children: ' + (root ? root.childElementCount : 'n/a') +
          '\\nroot text: ' + (text || '(empty)') +
          '\\nroot HTML: ' + (root ? root.innerHTML.slice(0, 1800) : '(missing)') +
          '\\nbody children: ' + (document.body ? document.body.childElementCount : 'n/a') +
          '\\nbody background: ' + (document.body ? getComputedStyle(document.body).backgroundColor : 'n/a') +
          '\\nroot display/visibility/opacity: ' + (root ? [getComputedStyle(root).display, getComputedStyle(root).visibility, getComputedStyle(root).opacity].join(' / ') : 'n/a') +
          '\\n\\nPage boot log:\\n' + (errors.join('\\n') || '(none)') +
          '\\n\\nLast loaded resources:\\n' + (entries.join('\\n') || '(none)');
        panel.append(heading, details);
        document.body.appendChild(panel);
      })()`).catch(error => console.error('[fdg-main-diagnostic] injection failed', error));
    }, 10000);
  });

  await win.loadURL(`http://127.0.0.1:${port}/`);
}


/** macOS: strip Gatekeeper quarantine from this .app (path resolved at runtime). */
function resolveMacAppBundlePath() {
  try {
    // Packaged: .../AppName.app/Contents/MacOS/Binary
    let p = process.execPath;
    // Walk up until we find *.app
    for (let i = 0; i < 6; i++) {
      if (p.endsWith('.app')) return p;
      const parent = path.dirname(p);
      if (parent === p) break;
      p = parent;
    }
    // Fallback via app.getPath / getAppPath
    const appPath = app.getAppPath();
    let q = appPath;
    for (let i = 0; i < 6; i++) {
      if (q.endsWith('.app')) return q;
      const parent = path.dirname(q);
      if (parent === q) break;
      q = parent;
    }
  } catch (e) {}
  return null;
}

function clearMacQuarantineOnce() {
  if (process.platform !== 'darwin') return;
  if (!app.isPackaged) return;
  try {
    const flagPath = path.join(app.getPath('userData'), '.quarantine-cleared');
    // Re-run if app moved (path in flag differs) or flag missing
    const bundle = resolveMacAppBundlePath();
    if (!bundle || !fs.existsSync(bundle)) return;
    let prev = '';
    try { prev = fs.readFileSync(flagPath, 'utf8').trim(); } catch (e) {}
    if (prev === bundle) return;
    execFile('xattr', ['-cr', bundle], { timeout: 15000 }, (err) => {
      // Best-effort: ignore errors (permissions / already clear)
      try {
        fs.writeFileSync(flagPath, bundle, 'utf8');
      } catch (e) {}
    });
  } catch (e) {}
}

app.whenReady().then(async () => {
  // Isolated Electron diagnostic: bypass the Flydigi server, preload and app bundle.
  // Run with: npm run smoke-test
  if (process.argv.includes('--fdg-electron-smoke-test')) {
    const smokeHtml = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Electron Smoke Test</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;
background:#101722;color:#eef4ff;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:min(720px,calc(100% - 40px));padding:36px;border:1px solid #35445a;border-radius:16px;background:#182334}
h1{margin:0 0 12px;color:#75e0a4;font-size:30px}p{color:#c6d2e2}
pre{white-space:pre-wrap;overflow-wrap:anywhere;padding:16px;border-radius:8px;background:#0d1420;color:#dce8f8}
</style></head><body><main><h1>ELECTRON SMOKE TEST OK</h1>
<p>Electron создал окно и Chromium отобразил HTML. Сервер Flydigi, preload и основной интерфейс в этом тесте не запускаются.</p>
<pre id="details"></pre></main><script>
document.getElementById('details').textContent =
  'Electron: ' + (window.process?.versions?.electron || 'N/A') + '\\n' +
  'Chromium: ' + (window.process?.versions?.chrome || 'N/A') + '\\n' +
  'Node: ' + (window.process?.versions?.node || 'N/A') + '\\n' +
  'Page: ' + location.href;
</script></body></html>`;
    const smokeWindow = new BrowserWindow({
      width: 900, height: 620, minWidth: 640, minHeight: 420,
      show: true, backgroundColor: '#101722',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    smokeWindow.webContents.on('did-fail-load', (_event, code, description, url) => {
      dialog.showErrorBox('Electron Smoke Test — ошибка загрузки',
        'Код: ' + code + '\\n' + description + '\\n' + url);
    });
    await smokeWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(smokeHtml));
    smokeWindow.show();
    smokeWindow.focus();
    return;
  }

  try { clearMacQuarantineOnce(); } catch (e) {}

  // Optional: some HID devices are on Chromium's blocklist; unblock if needed.
  // app.commandLine.appendSwitch('disable-hid-blocklist');

  // Allow localhost + Flydigi hosts (firmware checks, CDN binaries, screen images).
  // Other internet remains blocked.
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
    let allow = false;
    try {
      const u = new URL(details.url);
      const h = (u.hostname || '').toLowerCase();
      allow =
        h === '127.0.0.1' ||
        h === 'localhost' ||
        h === '[::1]' ||
        h === 'flydigi.com' ||
        h.endsWith('.flydigi.com') ||
        // X-Haptics / catalog game icons (Steam + common CDNs)
        h.endsWith('.steamstatic.com') ||
        h.endsWith('.steamcdn-a.akamaihd.net') ||
        h.endsWith('.akamaihd.net') ||
        h.endsWith('.steamserver.net') ||
        h === 'steamcommunity.com' ||
        h.endsWith('.steamcommunity.com') ||
        h === 'cdn.cloudflare.steamstatic.com' ||
        h === 'shared.cloudflare.steamstatic.com' ||
        h === 'media.steampowered.com' ||
        h.endsWith('.steampowered.com') ||
        h.endsWith('.aliyuncs.com') ||
        h.endsWith('.qiniucdn.com') ||
        h.endsWith('.qlogo.cn') ||
        h.endsWith('.myqcloud.com') ||
        h.endsWith('.hdslb.com');
    } catch {}
    callback({ cancel: !allow });
  });

  // Permit the 'hid' permission only for our local origin.
  session.defaultSession.setPermissionCheckHandler((wc, permission, origin) => {
    return permission === 'hid' && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin || '');
  });
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    callback(permission === 'hid');
  });

  // Inject HID rate probe into every webContents (main window + popups like gamepad-test)
  app.on('web-contents-created', (_e, contents) => {
    // Do not inject HID 1000Hz probe on every page forever — only after Test asks (noteHidLiveWanted)
    contents.on('did-finish-load', () => {
      try {
        if (contents.getType && contents.getType() === 'window') hidProbeMainWc = contents;
      } catch (_t) { hidProbeMainWc = contents; }
      if (hidProbeArmed || isHidLiveWanted()) {
        try { injectHidRateProbe(contents); } catch (_i) {}
      }
    });
  });

  const port = await startServer();
  await createWindow(port);

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) await createWindow(port);
  });
}).catch((error) => {
  console.error('[fdg-startup-fatal]', error);
  dialog.showErrorBox(
    'Flydigi Space Station Offline — ошибка запуска',
    'Не удалось запустить локальный сервер или создать окно приложения.\\n\\n' +
    String(error && (error.stack || error.message) || error)
  );
  app.quit();
});

app.on('before-quit', () => {
  if (server) {
    try { server.close(); } catch (e) {}
    server = null;
  }
});

app.on('window-all-closed', () => {
  if (server) {
    try { server.close(); } catch (e) {}
    server = null;
  }
  // Fully quit on all platforms (including macOS) — do not leave process in background
  app.quit();
});

app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch (_) {} });
