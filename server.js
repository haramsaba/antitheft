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
    const now = new Date();
    return {
      iso: now.toISOString(),
      local: now.toLocaleString('en-PK', {
        timeZone: 'Asia/Karachi',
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
  return {
    iso: dt.toISOString(),
    local: dt.toLocaleString('en-PK', {
      timeZone: 'Asia/Karachi',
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
  res.type('html').send(String.raw`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>KAZIMO Admin Lookup</title>
  <style>
    body { font-family: Arial, sans-serif; background: #050811; color: #f8fafc; padding: 20px; }
    .box { max-width: 860px; margin: 0 auto; background: #0b1222; padding: 18px; border-radius: 10px; border: 1px solid #1e293b; }
    input { display: block; width: 100%; margin: 6px 0 12px; padding: 10px; border-radius: 6px; border: 1px solid #334155; background: #050811; color: #fff; }
    button { padding: 10px 18px; background: #0284c7; color: #fff; border: 0; border-radius: 6px; font-weight: bold; cursor: pointer; }
    #msg { margin-top: 12px; font-size: 14px; color: #38bdf8; white-space: pre-wrap; }
    #out { margin-top: 16px; }
    .map-link { display: inline-block; margin: 10px 0; padding: 8px 14px; background: #16a34a; color: #fff; text-decoration: none; border-radius: 6px; font-weight: bold; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
    th, td { border: 1px solid #1e293b; padding: 7px; text-align: left; }
  </style>
</head>
<body>
  <div class="box">
    <h2 style="margin-top:0;color:#00f0ff;">KAZIMO ADMIN LOOKUP</h2>

    <label>Admin Password</label>
    <input id="pw" type="password" />

    <label>Owner Phone</label>
    <input id="ph" type="text" placeholder="03146566988 ya 923146566988" />

    <label>Recovery PIN</label>
    <input id="pin" type="password" />

    <button type="button" onclick="doLookup()">LOOKUP DETAILS</button>
    <div id="msg"></div>
    <div id="out"></div>
  </div>

  <script>
    function doLookup() {
      var msg = document.getElementById('msg');
      var out = document.getElementById('out');
      out.innerHTML = '';

      var admin_password = document.getElementById('pw').value.trim();
      var owner_phone = document.getElementById('ph').value.trim();
      var recovery_pin = document.getElementById('pin').value.trim();

      if (!admin_password || !owner_phone || !recovery_pin) {
        msg.style.color = '#f87171';
        msg.textContent = 'Teeno fields (Admin Password, Owner Phone, Recovery PIN) bharo.';
        return;
      }

      msg.style.color = '#38bdf8';
      msg.textContent = 'Sending request...';

      fetch('/api/admin/lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          admin_password: admin_password,
          owner_phone: owner_phone,
          recovery_pin: recovery_pin
        })
      })
        .then(function (res) {
          return res.json().then(function (data) {
            return { ok: res.ok, status: res.status, data: data };
          });
        })
        .then(function (result) {
          var data = result.data || {};
          if (!result.ok || !data.success) {
            msg.style.color = '#f87171';
            msg.textContent = data.error || ('Error: ' + result.status);
            return;
          }

          msg.style.color = '#4ade80';
          msg.textContent = 'Loaded successfully.';

          var dev = data.device || {};
          var loc = data.latest_location;
          var html = '<p><b>Owner:</b> ' + (dev.owner_name || '-') +
                     ' | <b>Phone:</b> ' + (data.owner_phone || '-') +
                     ' | <b>Device:</b> ' + (dev.device_model || '-') + '</p>';

          if (loc) {
            html += '<p><b>Latest Location:</b> ' + loc.lat + ', ' + loc.lng +
                    ' | <b>Speed:</b> ' + (loc.speed_kmh ?? 0) + ' km/h' +
                    ' | <b>Battery:</b> ' + (loc.battery ?? '-') + '%' +
                    ' | <b>Time:</b> ' + (loc.local_time || '-') + '</p>';
          }

          if (data.google_maps_url) {
            html += '<a class="map-link" target="_blank" rel="noopener" href="' + data.google_maps_url + '">OPEN IN GOOGLE MAPS</a>';
          }

          var logs = data.recent_logs || [];
          if (logs.length) {
            html += '<table><tr><th>Time</th><th>Lat, Lng</th><th>Speed</th><th>Battery</th><th>Event</th></tr>';
            for (var i = 0; i < logs.length; i++) {
              var r = logs[i];
              html += '<tr><td>' + (r.local_time || '-') + '</td><td>' + r.lat + ', ' + r.lng +
                      '</td><td>' + (r.speed_kmh ?? 0) + '</td><td>' + (r.battery ?? '-') +
                      '</td><td>' + (r.event_type || '-') + '</td></tr>';
            }
            html += '</table>';
          }

          var evs = data.security_events || [];
          for (var j = 0; j < evs.length; j++) {
            var ev = evs[j];
            html += '<div style="margin-top:10px;padding:10px;border:1px solid #1e293b;border-radius:6px;">' +
                    '<b>' + (ev.event_type || '-') + '</b> (' + (ev.local_time || '') + ')<br/>' +
                    (ev.notes || '') +
                    (ev.photo_url ? '<br/><img src="' + ev.photo_url + '" style="max-width:220px;margin-top:6px;border-radius:6px;" />' : '') +
                    '</div>';
          }

          out.innerHTML = html;
        })
        .catch(function (err) {
          msg.style.color = '#f87171';
          msg.textContent = 'Request failed: ' + err.message;
        });
    }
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
