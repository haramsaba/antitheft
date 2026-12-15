const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });

app.use(cors());
app.use(express.json({ limit: '10mb' }));

const PORT = process.env.PORT || 3000;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const MAX_LOCATION_LOGS = 15;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_KEY in environment variables');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

function normalizePhone(rawPhone) {
  if (!rawPhone) return '';
  let digits = String(rawPhone).replace(/\D/g, '');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('03')) {
    digits = '92' + digits.slice(1);
  }
  return digits;
}

function getPhoneFolder(normalizedPhone) {
  return `phone_${normalizedPhone}`;
}

function formatTimeDetail(isoOrDate) {
  const dt = isoOrDate ? new Date(isoOrDate) : new Date();
  if (Number.isNaN(dt.getTime())) {
    return { iso: new Date().toISOString(), local: 'Invalid time' };
  }
  return {
    iso: dt.toISOString(),
    local: dt.toLocaleString('en-PK', {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    })
  };
}

async function pruneOldLocationLogs(ownerPhone) {
  const { data: rows, error } = await supabase
    .from('location_logs')
    .select('id, recorded_at')
    .eq('owner_phone', ownerPhone)
    .order('recorded_at', { ascending: false });

  if (error || !rows || rows.length <= MAX_LOCATION_LOGS) {
    return;
  }

  const idsToDelete = rows.slice(MAX_LOCATION_LOGS).map((r) => r.id).filter(Boolean);
  if (idsToDelete.length > 0) {
    await supabase.from('location_logs').delete().in('id', idsToDelete);
  }
}

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'antitheft-recovery-api' });
});

// Browser Admin Panel
app.get('/admin', (req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>KAZIMO Admin Lookup</title>
  <style>
    * { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; background: #050811; color: #f8fafc; padding: 20px; }
    .wrap { max-width: 960px; margin: 0 auto; }
    h1 { margin: 0 0 6px; color: #00f0ff; font-size: 24px; }
    .sub { color: #94a3b8; font-size: 13px; margin-bottom: 20px; }
    .card { background: #0b1222; border: 1px solid #1e293b; border-radius: 12px; padding: 18px; margin-bottom: 16px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; }
    label { display: block; font-size: 12px; color: #38bdf8; margin-bottom: 6px; font-weight: 600; }
    input { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #334155; background: #050811; color: #fff; font-size: 14px; }
    button { margin-top: 14px; background: #0284c7; color: #fff; border: 0; padding: 11px 20px; border-radius: 8px; font-weight: 700; cursor: pointer; }
    button:hover { background: #0369a1; }
    .err { color: #f87171; margin-top: 10px; font-size: 13px; }
    a.map-btn { display: inline-block; margin-top: 10px; background: #16a34a; color: #fff; text-decoration: none; padding: 9px 14px; border-radius: 8px; font-weight: 700; font-size: 13px; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
    th, td { border-bottom: 1px solid #1e293b; padding: 8px; text-align: left; }
    th { color: #94a3b8; font-size: 12px; }
    .event-box { border: 1px solid #1e293b; border-radius: 10px; padding: 12px; margin-top: 10px; background: #050811; }
    .event-box img { max-width: 240px; border-radius: 8px; display: block; margin-top: 8px; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>KAZIMO ADMIN LOOKUP</h1>
    <div class="sub">Phone aur Recovery PIN se device, live location, logs, aur security events check karein</div>

    <div class="card">
      <div class="grid">
        <div>
          <label for="admin_password">ADMIN PASSWORD</label>
          <input id="admin_password" type="password" placeholder="Enter admin password" />
        </div>
        <div>
          <label for="owner_phone">OWNER PHONE</label>
          <input id="owner_phone" type="text" placeholder="e.g. 03146566988 or 92314..." />
        </div>
        <div>
          <label for="recovery_pin">RECOVERY PIN</label>
          <input id="recovery_pin" type="password" placeholder="Enter recovery PIN" />
        </div>
      </div>
      <button id="btnLookup" type="button">LOOKUP DETAILS</button>
      <div id="errBox" class="err"></div>
    </div>

    <div id="resultArea" class="hidden">
      <div class="card">
        <h2 style="margin:0 0 10px; font-size:18px; color:#38bdf8;">Device & Latest Location</h2>
        <div id="summaryBox"></div>
        <div id="mapLinkBox"></div>
      </div>

      <div class="card">
        <h2 style="margin:0 0 6px; font-size:18px; color:#38bdf8;">Recent Location Logs</h2>
        <div id="logsBox"></div>
      </div>

      <div class="card">
        <h2 style="margin:0 0 6px; font-size:18px; color:#38bdf8;">Security Events</h2>
        <div id="eventsBox"></div>
      </div>
    </div>
  </div>

  <script>
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&', '<': '<', '>': '>', '"': '"', "'": '''
    }[c]));

    document.getElementById('btnLookup').addEventListener('click', async () => {
      const errBox = document.getElementById('errBox');
      const resultArea = document.getElementById('resultArea');
      errBox.textContent = '';

      const admin_password = document.getElementById('admin_password').value.trim();
      const owner_phone = document.getElementById('owner_phone').value.trim();
      const recovery_pin = document.getElementById('recovery_pin').value.trim();

      if (!admin_password || !owner_phone || !recovery_pin) {
        errBox.textContent = 'Admin password, owner phone, aur recovery PIN teeno bharo.';
        return;
      }

      errBox.textContent = 'Loading...';

      try {
        const res = await fetch('/api/admin/lookup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ admin_password, owner_phone, recovery_pin })
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          errBox.textContent = data.error || 'Lookup failed';
          resultArea.classList.add('hidden');
          return;
        }

        errBox.textContent = '';
        resultArea.classList.remove('hidden');

        const dev = data.device || {};
        const loc = data.latest_location;
        document.getElementById('summaryBox').innerHTML = \`
          <div><strong>Owner:</strong> \${esc(dev.owner_name)} | <strong>Phone:</strong> \${esc(data.owner_phone)} | <strong>Folder:</strong> \${esc(data.folder)}</div>
          <div style="margin-top:6px;"><strong>Device:</strong> \${esc(dev.device_model || 'N/A')}</div>
          <div style="margin-top:6px;"><strong>Latest Location:</strong> \${loc ? \`\${esc(loc.lat)}, \${esc(loc.lng)} | Speed: \${esc(loc.speed_kmh)} km/h | Battery: \${esc(loc.battery ?? 'N/A')}% | SIM: \${esc(loc.sim_status ?? 'N/A')} | Time: \${esc(loc.local_time)}\` : 'No location logs yet'}</div>
        \`;

        document.getElementById('mapLinkBox').innerHTML = data.google_maps_url
          ? \`<a class="map-btn" target="_blank" rel="noopener" href="\${esc(data.google_maps_url)}">OPEN IN GOOGLE MAPS</a>\`
          : '';

        const logs = data.recent_logs || [];
        document.getElementById('logsBox').innerHTML = logs.length
          ? \`<table><thead><tr><th>Time</th><th>Lat, Lng</th><th>Speed</th><th>Battery</th><th>SIM</th><th>Event</th></tr></thead><tbody>\${
              logs.map((l) => \`<tr><td>\${esc(l.local_time)}</td><td>\${esc(l.lat)}, \${esc(l.lng)}</td><td>\${esc(l.speed_kmh)} km/h</td><td>\${esc(l.battery ?? '-')}</td><td>\${esc(l.sim_status ?? '-')}</td><td>\${esc(l.event_type ?? '-')}</td></tr>\`).join('')
            }</tbody></table>\`
          : '<div class="sub">Koi location log nahi mila.</div>';

        const events = data.security_events || [];
        document.getElementById('eventsBox').innerHTML = events.length
          ? events.map((ev) => \`
              <div class="event-box">
                <div><strong>\${esc(ev.event_type)}</strong> — \${esc(ev.local_time)}</div>
                <div style="margin-top:4px; color:#cbd5e1;">\${esc(ev.notes || '')}</div>
                \${ev.photo_url ? \`<img src="\${esc(ev.photo_url)}" alt="Security Event Photo" />\` : ''}
              </div>
            \`).join('')
          : '<div class="sub">Koi security event nahi mila.</div>';
      } catch (e) {
        errBox.textContent = 'Request error: ' + e.message;
      }
    });
  </script>
</body>
</html>`);
});

// 1. Register or update user by phone number
app.post('/api/register', async (req, res) => {
  try {
    const { owner_name, owner_phone, recovery_pin, device_model, imei_info } = req.body;
    const normalizedPhone = normalizePhone(owner_phone);

    if (!normalizedPhone || !recovery_pin) {
      return res.status(400).json({ error: 'owner_phone and recovery_pin are required' });
    }

    const folderKey = getPhoneFolder(normalizedPhone);

    const { data, error } = await supabase
      .from('devices')
      .upsert(
        {
          owner_phone: normalizedPhone,
          owner_name: owner_name || normalizedPhone,
          recovery_pin,
          device_model: device_model || null,
          imei_info: imei_info || null
        },
        { onConflict: 'owner_phone' }
      )
      .select()
      .single();

    if (error) return res.status(500).json({ error: error.message });

    res.json({ success: true, owner_phone: normalizedPhone, folder: folderKey, device: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Sync location/status/speed/time logs by phone number (keeps latest 15 logs)
app.post('/api/sync', async (req, res) => {
  try {
    const { owner_phone, logs } = req.body;
    const normalizedPhone = normalizePhone(owner_phone);

    if (!normalizedPhone || !Array.isArray(logs) || logs.length === 0) {
      return res.status(400).json({ error: 'owner_phone and non-empty logs array are required' });
    }

    const rows = logs.map((item) => {
      const timeInfo = formatTimeDetail(item.recorded_at);
      const speedKmh =
        item.speed_kmh !== undefined && item.speed_kmh !== null && !Number.isNaN(Number(item.speed_kmh))
          ? Number(Number(item.speed_kmh).toFixed(2))
          : 0;

      return {
        owner_phone: normalizedPhone,
        lat: Number(item.lat),
        lng: Number(item.lng),
        accuracy: item.accuracy !== undefined && item.accuracy !== null ? Number(item.accuracy) : null,
        speed_kmh: speedKmh,
        battery: item.battery !== undefined && item.battery !== null ? Number(item.battery) : null,
        sim_status: item.sim_status || null,
        event_type: item.event_type || 'periodic_sync',
        recorded_at: timeInfo.iso
      };
    });

    const { data, error } = await supabase.from('location_logs').insert(rows).select();
    if (error) return res.status(500).json({ error: error.message });

    await pruneOldLocationLogs(normalizedPhone);

    const { data: latestLogs } = await supabase
      .from('location_logs')
      .select('*')
      .eq('owner_phone', normalizedPhone)
      .order('recorded_at', { ascending: false })
      .limit(MAX_LOCATION_LOGS);

    const newest = data && data.length > 0 ? data[data.length - 1] : null;
    const newestTime = formatTimeDetail(newest ? newest.recorded_at : new Date());

    res.json({
      success: true,
      owner_phone: normalizedPhone,
      inserted: data.length,
      kept_logs: latestLogs ? latestLogs.length : 0,
      speed_kmh: newest ? newest.speed_kmh : 0,
      recorded_at: newestTime.iso,
      local_time: newestTime.local
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Upload security event + optional photo into user's phone folder
app.post('/api/security-event', upload.single('photo'), async (req, res) => {
  try {
    const { owner_phone, event_type, lat, lng, speed_kmh, notes } = req.body;
    const normalizedPhone = normalizePhone(owner_phone);

    if (!normalizedPhone || !event_type) {
      return res.status(400).json({ error: 'owner_phone and event_type are required' });
    }

    const folderKey = getPhoneFolder(normalizedPhone);
    const timeInfo = formatTimeDetail(new Date());
    const parsedSpeed =
      speed_kmh !== undefined && speed_kmh !== '' && !Number.isNaN(Number(speed_kmh))
        ? Number(Number(speed_kmh).toFixed(2))
        : 0;

    let photoUrl = null;

    if (req.file) {
      const ext = (req.file.originalname && req.file.originalname.split('.').pop()) || 'jpg';
      const filePath = `${folderKey}/${Date.now()}.${ext}`;

      const { error: uploadError } = await supabase.storage
        .from('intruder-photos')
        .upload(filePath, req.file.buffer, {
          contentType: req.file.mimetype || 'image/jpeg',
          upsert: false
        });

      if (uploadError) {
        return res.status(500).json({ error: `Photo upload failed: ${uploadError.message}` });
      }

      const { data: signedData, error: signedError } = await supabase.storage
        .from('intruder-photos')
        .createSignedUrl(filePath, 60 * 60 * 24 * 7);

      if (!signedError && signedData) {
        photoUrl = signedData.signedUrl;
      } else {
        photoUrl = filePath;
      }
    }

    const combinedNotes = [
      notes || '',
      `Speed: ${parsedSpeed} km/h`,
      `Time: ${timeInfo.local}`
    ]
      .filter(Boolean)
      .join(' | ');

    const { data, error } = await supabase
      .from('security_events')
      .insert({
        owner_phone: normalizedPhone,
        event_type,
        photo_url: photoUrl,
        lat: lat !== undefined && lat !== '' ? Number(lat) : null,
        lng: lng !== undefined && lng !== '' ? Number(lng) : null,
        notes: combinedNotes
      })
      .select()
      .single();

    if (error) return res.status(500).json({ error: error.message });

    res.json({
      success: true,
      owner_phone: normalizedPhone,
      folder: folderKey,
      speed_kmh: parsedSpeed,
      recorded_at: timeInfo.iso,
      local_time: timeInfo.local,
      event: data
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Admin lookup by owner_phone + recovery_pin
app.post('/api/admin/lookup', async (req, res) => {
  try {
    const { admin_password, owner_phone, recovery_pin } = req.body;
    const normalizedPhone = normalizePhone(owner_phone);

    if (!ADMIN_PASSWORD || admin_password !== ADMIN_PASSWORD) {
      return res.status(401).json({ error: 'Unauthorized admin password' });
    }

    if (!normalizedPhone || !recovery_pin) {
      return res.status(400).json({ error: 'owner_phone and recovery_pin are required' });
    }

    const { data: device, error: devError } = await supabase
      .from('devices')
      .select('*')
      .eq('owner_phone', normalizedPhone)
      .eq('recovery_pin', recovery_pin)
      .single();

    if (devError || !device) {
      return res.status(404).json({ error: 'User phone not found or PIN incorrect' });
    }

    const { data: logs } = await supabase
      .from('location_logs')
      .select('*')
      .eq('owner_phone', normalizedPhone)
      .order('recorded_at', { ascending: false })
      .limit(MAX_LOCATION_LOGS);

    const { data: events } = await supabase
      .from('security_events')
      .select('*')
      .eq('owner_phone', normalizedPhone)
      .order('created_at', { ascending: false })
      .limit(20);

    const latest = logs && logs.length > 0 ? logs[0] : null;
    const latestTime = latest ? formatTimeDetail(latest.recorded_at) : null;
    const mapsUrl = latest
      ? `https://www.google.com/maps?q=${latest.lat},${latest.lng}`
      : null;

    res.json({
      success: true,
      owner_phone: normalizedPhone,
      folder: getPhoneFolder(normalizedPhone),
      device,
      latest_location: latest
        ? {
            ...latest,
            speed_kmh: latest.speed_kmh ?? 0,
            local_time: latestTime.local
          }
        : null,
      google_maps_url: mapsUrl,
      recent_logs: (logs || []).map((l) => ({
        ...l,
        speed_kmh: l.speed_kmh ?? 0,
        local_time: formatTimeDetail(l.recorded_at).local
      })),
      security_events: (events || []).map((ev) => ({
        ...ev,
        local_time: formatTimeDetail(ev.created_at).local
      }))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://0.0.0.0:${PORT}`);
});
