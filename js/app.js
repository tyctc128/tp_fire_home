/* 我家消防安全體檢 - 主程式
   跨 5 個資料集：分隊駐地、搶救困難地區、狹小巷道紅黃區、重大不合格場所、瓦斯行
   地址定位：OpenStreetMap Nominatim（結構化查詢，與資料準備腳本同一套退階策略） */
(function () {
  'use strict';

  const STATIONS = window.FIRE_STATIONS || [];
  const DIFFICULT = window.DIFFICULT_AREAS || [];
  const ALLEYS = window.NARROW_ALLEYS || [];
  const NONCOMP = window.NONCOMPLIANT || [];
  const LPG = window.LPG_SITES || [];

  const BBOX = { latMin: 24.93, latMax: 25.26, lonMin: 121.42, lonMax: 121.68 };
  // 「行政區概略」點位不納入距離比對（位置只代表所在區）
  const locatable = r => r.prec !== 'district';

  const $ = id => document.getElementById(id);
  const fmtM = m => m < 1000 ? Math.round(m) + ' 公尺' : (m / 1000).toFixed(2) + ' 公里';

  // ================= 地址自動完成（從 5 個資料集萃取「區＋路名」清單） =================
  function buildSuggestions() {
    const set = new Set();
    const add = (district, addrOrRoad) => {
      if (!district || !addrOrRoad) return;
      let a = addrOrRoad.replace(/^[臺台]北市/, '').replace(/^\S+?區/, '');
      const m = a.match(/^(.+?[路街道])([一二三四五六七八九十0-9]+段)?/);
      if (!m) return;
      set.add('臺北市' + district + m[1] + (m[2] || ''));
    };
    STATIONS.forEach(s => {
      const dm = s.addr.match(/[臺台]北市(\S+?區)/);
      add(dm && dm[1], s.addr);
    });
    DIFFICULT.forEach(r => add(r.district, r.addr));
    ALLEYS.forEach(r => add(r.district, r.road));
    NONCOMP.forEach(r => {
      const dm = r.addr.match(/[臺台]北市(\S+?區)/);
      add(dm && dm[1], r.addr);
    });
    LPG.forEach(r => add(r.district, r.addr));
    $('addr-suggest').innerHTML = [...set].sort()
      .map(s => `<option value="${s}"></option>`).join('');
  }

  function haversine(a, b, c, d) {
    const R = 6371000, rad = x => x * Math.PI / 180;
    const dLat = rad(c - a), dLon = rad(d - b);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  // ================= 地址解析（與 prepare_data.py 同邏輯） =================
  function parseAddr(input) {
    let a = input.trim()
      .replace(/[（(].*?[)）]/g, '')
      .split(/[、，,;；及]/)[0]
      .replace(/^[臺台]北市/, '')
      .replace(/(之\d+)?(地下)?(B?\d+樓.*|\d+F.*)$/, '')
      .trim();
    let district = '';
    const dm = a.match(/^(\S+?區)/);
    if (dm) { district = dm[1]; a = a.slice(district.length); }
    const m = a.match(/^(.+?)(?:(\d+)巷)?(?:(\d+)弄)?(?:(\d+)(?:之\d+)?號)?$/);
    return {
      district,
      road: m ? m[1].trim() : a,
      lane: m ? m[2] : null,
      alley: m ? m[3] : null,
      no: m ? m[4] : null,
    };
  }

  async function nominatim(params) {
    const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=tw&' + params;
    const resp = await fetch(url, { headers: { 'Accept': 'application/json' } });
    if (!resp.ok) throw new Error('Nominatim HTTP ' + resp.status);
    const data = await resp.json();
    if (!data.length) return null;
    const lat = +data[0].lat, lon = +data[0].lon;
    if (lat < BBOX.latMin || lat > BBOX.latMax || lon < BBOX.lonMin || lon > BBOX.lonMax) return null;
    return { lat, lon };
  }

  async function geocode(input) {
    const p = parseAddr(input);
    const E = encodeURIComponent;
    // 1. 門牌級（結構化查詢：street='號 路巷弄'）
    if (p.no) {
      const street = p.road + (p.lane ? p.lane + '巷' : '') + (p.alley ? p.alley + '弄' : '');
      const r = await nominatim(`street=${E(p.no + ' ' + street)}&city=${E('臺北市')}`);
      if (r) return { ...r, prec: '門牌定位', parsed: p };
    }
    // 2. 巷口近似（巷號當門牌）
    if (p.lane) {
      const r = await nominatim(`street=${E(p.lane + ' ' + p.road)}&city=${E('臺北市')}`);
      if (r) return { ...r, prec: '巷口定位', parsed: p };
    }
    // 3. 路段級
    if (p.road) {
      const r = await nominatim(`q=${E('臺北市' + p.district + p.road)}`);
      if (r) return { ...r, prec: '路段定位', parsed: p };
    }
    return null;
  }

  // ================= 體檢邏輯 =================
  function nearby(rows, lat, lon, radius) {
    return rows.filter(locatable)
      .map(r => ({ ...r, dist: haversine(lat, lon, r.lat, r.lon) }))
      .filter(r => r.dist <= radius)
      .sort((a, b) => a.dist - b.dist);
  }

  function runCheck(home) {
    const { lat, lon, parsed } = home;

    // 1. 最近消防分隊（前 3）
    const stations = STATIONS
      .map(s => ({ ...s, dist: haversine(lat, lon, s.lat, s.lon) }))
      .sort((a, b) => a.dist - b.dist).slice(0, 3);

    // 2. 狹小巷道：文字比對（同路名＋同巷號 = 直接命中）＋ 200m 內鄰近
    const myLaneText = parsed.lane ? parsed.road + parsed.lane + '巷' : null;
    const laneHits = myLaneText ? ALLEYS.filter(r => r.road.startsWith(myLaneText)) : [];
    const alleysNear = nearby(ALLEYS, lat, lon, 200)
      .filter(r => !laneHits.includes(r)).slice(0, 5);

    // 3. 搶救困難地區（300m）
    const difficultNear = nearby(DIFFICULT, lat, lon, 300).slice(0, 5);

    // 4. 重大不合格場所（500m）
    const noncompNear = nearby(NONCOMP, lat, lon, 500);

    // 5. 瓦斯行（500m）
    const lpgNear = nearby(LPG, lat, lon, 500).slice(0, 5);

    return { stations, laneHits, alleysNear, difficultNear, noncompNear, lpgNear };
  }

  // ================= 畫面輸出 =================
  const liDist = (main, dist) => `<li>${main}${dist != null ? `<span class="dist">📏 ${fmtM(dist)}</span>` : ''}</li>`;

  function renderCards(c) {
    const cards = [];

    // 🚒 最近消防分隊
    const st = c.stations[0];
    cards.push({
      light: st.dist <= 1500 ? 'ok' : 'warn',
      title: '🚒 最近的消防分隊',
      summary: `<b>${st.name}</b> 距離約 ${fmtM(st.dist)}`,
      items: c.stations.map(s => liDist(`${s.name}｜${s.addr}`, s.dist)).join('')
    });

    // 🚧 狹小巷道
    const redHit = c.laneHits.some(r => r.cat.includes('紅'));
    const anyHit = c.laneHits.length > 0;
    cards.push({
      light: redHit ? 'danger' : (anyHit || c.alleysNear.length ? 'warn' : 'ok'),
      title: '🚧 狹小巷道（紅黃區）',
      summary: anyHit
        ? `你的巷道<b>列管為${redHit ? '紅區' : '黃區'}</b>，消防車進入${redHit ? '困難' : '受限'}`
        : (c.alleysNear.length ? `住家巷道未列管，但 200 公尺內有 ${c.alleysNear.length} 條列管巷道` : '住家附近 200 公尺內無列管狹小巷道'),
      items: c.laneHits.map(r =>
        liDist(`<span class="tag" style="background:${r.cat.includes('紅') ? '#e0301e' : '#f1a90a'}">${r.cat}</span>${r.road}｜寬 ${r.width} m｜轄區 ${r.squad}`, null)).join('')
        + c.alleysNear.map(r =>
          liDist(`<span class="tag" style="background:${r.cat.includes('紅') ? '#e0301e' : '#f1a90a'}">${r.cat}</span>${r.road}｜寬 ${r.width} m`, r.dist)).join('')
    });

    // 🟣 搶救困難地區
    cards.push({
      light: c.difficultNear.length ? (c.difficultNear[0].dist <= 150 ? 'danger' : 'warn') : 'ok',
      title: '🟣 火災搶救困難地區',
      summary: c.difficultNear.length
        ? `300 公尺內有 ${c.difficultNear.length} 處列管場所（最近 ${fmtM(c.difficultNear[0].dist)}）`
        : '住家 300 公尺內無列管搶救困難場所',
      items: c.difficultNear.map(r =>
        liDist(`<span class="tag" style="background:#8e44ad">第${r.grade}級</span>${r.name || r.addr}｜${r.district}${r.addr}`, r.dist)).join('')
    });

    // ⚠️ 重大不合格場所
    cards.push({
      light: c.noncompNear.length ? 'danger' : 'ok',
      title: '⚠️ 消防安檢重大不合格場所',
      summary: c.noncompNear.length
        ? `500 公尺內有 ${c.noncompNear.length} 處公告場所，出入請留意`
        : '住家 500 公尺內無公告重大不合格場所',
      items: c.noncompNear.map(r =>
        liDist(`<b>${r.name}</b>｜${r.violation}｜${r.usage}<br>${r.addr}（檢查日 ${r.date}）`, r.dist)).join('')
    });

    // 🟠 瓦斯行
    cards.push({
      light: c.lpgNear.length ? (c.lpgNear[0].dist <= 200 ? 'warn' : 'ok') : 'ok',
      title: '🟠 液化石油氣場所（瓦斯行）',
      summary: c.lpgNear.length
        ? `500 公尺內有 ${c.lpgNear.length} 處（最近 ${fmtM(c.lpgNear[0].dist)}）`
        : '住家 500 公尺內無液化石油氣場所',
      items: c.lpgNear.map(r => liDist(`${r.name}｜${r.usage}<br>${r.addr}`, r.dist)).join('')
    });

    const skipped = [DIFFICULT, ALLEYS, NONCOMP, LPG].flat().filter(r => !locatable(r)).length;
    $('cards').innerHTML = cards.map(k => `
      <div class="check-card">
        <h3><span class="light ${k.light}"></span>${k.title}</h3>
        <div class="summary">${k.summary}</div>
        ${k.items ? `<ul>${k.items}</ul>` : ''}
      </div>`).join('')
      + `<p class="prec-hint">※ 開放資料中 ${skipped} 筆僅能定位到行政區層級，未納入距離比對。點位由地址自動轉換，距離為直線估算，僅供參考。</p>`;
    return cards;
  }

  function renderVerdict(home, cards, c) {
    const worst = cards.some(k => k.light === 'danger') ? 'danger'
      : cards.some(k => k.light === 'warn') ? 'warn' : 'ok';
    const TITLE = {
      ok: '✅ 體檢結果：周邊消防條件良好',
      warn: '🟡 體檢結果：有需要留意的項目',
      danger: '🔴 體檢結果：存在較高風險因子'
    };
    const bullets = [];
    bullets.push(`最近的 <b>${c.stations[0].name}</b> 距離約 ${fmtM(c.stations[0].dist)}`);
    if (c.laneHits.length) bullets.push(`你的巷道列管為<b>${c.laneHits.some(r => r.cat.includes('紅')) ? '紅區（消防車進入困難）' : '黃區（消防車進入受限）'}</b>`);
    if (c.difficultNear.length) bullets.push(`300 公尺內有 <b>${c.difficultNear.length}</b> 處搶救困難列管場所`);
    if (c.noncompNear.length) bullets.push(`500 公尺內有 <b>${c.noncompNear.length}</b> 處安檢重大不合格場所`);
    if (c.lpgNear.length) bullets.push(`500 公尺內有 <b>${c.lpgNear.length}</b> 處液化石油氣場所`);
    if (bullets.length === 1) bullets.push('周邊未發現列管風險場所');

    $('verdict').className = 'verdict-card ' + worst;
    $('verdict').innerHTML = `
      <h2>${TITLE[worst]}</h2>
      <div class="addr">📍 ${home.input}（${home.prec}）</div>
      <ul>${bullets.map(b => `<li>${b}</li>`).join('')}</ul>`;
  }

  // ================= 地圖 =================
  let map = null, layerGroup = null;
  const pin = (sym, cls) => L.divIcon({ className: cls || 'emoji-pin', html: sym, iconSize: [26, 26], iconAnchor: [13, 13] });
  // 風險點改用 HTML 圓點（可加白框、陰影、脈動光圈），在淺色底圖上更醒目
  const dotIcon = (color, pulse) => L.divIcon({
    className: '',
    html: `<span class="risk-dot${pulse ? ' pulse' : ''}" style="--c:${color}"></span>`,
    iconSize: [20, 20], iconAnchor: [10, 10]
  });

  function renderMap(home, c) {
    if (!map) {
      map = L.map('map');
      // 淺灰底圖（CartoDB Positron）：讓彩色風險標記跳出來
      L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
        attribution: '&copy; OpenStreetMap contributors &copy; CARTO｜資料：臺北市政府消防局', maxZoom: 19
      }).addTo(map);
      layerGroup = L.layerGroup().addTo(map);

      const legend = L.control({ position: 'bottomleft' });
      legend.onAdd = function () {
        const div = L.DomUtil.create('div', 'map-legend');
        div.innerHTML = `
          <b>圖例</b><br>
          🏠 你家　🚒 消防分隊<br>
          <i style="background:#e0301e"></i>狹小巷道紅區
          <i style="background:#f1a90a"></i>黃區<br>
          <i style="background:#8e44ad"></i>搶救困難地區
          <i style="background:#e67e22"></i>瓦斯行<br>
          ⚠️ 安檢重大不合格`;
        return div;
      };
      legend.addTo(map);
    }
    layerGroup.clearLayers();
    map.setView([home.lat, home.lon], 16);

    L.circle([home.lat, home.lon], { radius: 500, color: '#888', dashArray: '6 8', weight: 1.5, fill: false }).addTo(layerGroup);
    L.marker([home.lat, home.lon], { icon: pin('🏠', 'home-pin'), zIndexOffset: 2000 })
      .bindPopup(`<b>你家</b><br>${home.input}<br>（${home.prec}）`).addTo(layerGroup);

    c.stations.forEach((s, i) => {
      L.marker([s.lat, s.lon], { icon: pin('🚒'), zIndexOffset: 1000 })
        .bindPopup(`<b>🚒 ${s.name}</b><br>${s.addr}<br>距離 ${fmtM(s.dist)}`).addTo(layerGroup);
      if (i === 0) L.polyline([[home.lat, home.lon], [s.lat, s.lon]],
        { color: '#1f6fde', weight: 3, dashArray: '6 6' }).addTo(layerGroup);
    });

    const dot = (r, color, html, pulse) =>
      L.marker([r.lat, r.lon], { icon: dotIcon(color, pulse), zIndexOffset: pulse ? 800 : 500 })
        .bindPopup(html).addTo(layerGroup);

    const ALLEY_GEOMS = window.ALLEY_GEOMS || {};
    c.laneHits.concat(c.alleysNear).forEach(r => {
      const color = r.cat.includes('紅') ? '#e0301e' : '#f1a90a';
      const popup = `<b>${r.road}</b><br>${r.cat}・寬 ${r.width} m｜轄區 ${r.squad}`;
      const lines = ALLEY_GEOMS[r.road];
      if (lines && lines.length) {
        // 巷道為線狀地物：有 OSM 線形就畫成帶狀
        lines.forEach(line => L.polyline(line,
          { color, weight: 7, opacity: .9 }).bindPopup(popup).addTo(layerGroup));
      } else {
        dot(r, color, popup, r.cat.includes('紅'));
      }
    });
    c.difficultNear.forEach(r =>
      dot(r, '#8e44ad', `<b>${r.name || r.addr}</b><br>搶救困難 第${r.grade}級<br>${r.district}${r.addr}`,
        r.grade === '1'));
    c.lpgNear.forEach(r =>
      dot(r, '#e67e22', `<b>${r.name}</b><br>${r.usage}<br>${r.addr}`, false));
    c.noncompNear.forEach(r =>
      L.marker([r.lat, r.lon], { icon: pin('⚠️'), zIndexOffset: 900 })
        .bindPopup(`<b>⚠️ ${r.name}</b><br>${r.violation}｜${r.usage}<br>${r.addr}`).addTo(layerGroup));

    setTimeout(() => map.invalidateSize(), 80);
  }

  // ================= 事件 =================
  async function check() {
    const input = $('addr-input').value.trim();
    const status = $('status');
    if (!input) { status.textContent = '請先輸入地址'; status.className = 'status err'; return; }
    $('btn-check').disabled = true;
    status.className = 'status';
    status.textContent = '🔍 正在定位地址（OpenStreetMap Nominatim）…';
    try {
      const home = await geocode(input);
      if (!home) {
        status.textContent = '❌ 找不到這個地址，請確認是臺北市地址，格式如：臺北市大安區和平東路2段365號';
        status.className = 'status err';
        return;
      }
      home.input = input;
      status.textContent = `✅ 定位成功（${home.prec}），完成跨 5 個資料集比對`;
      const c = runCheck(home);
      const cards = renderCards(c);
      renderVerdict(home, cards, c);
      $('result').classList.remove('hidden');
      renderMap(home, c);
      $('result').scrollIntoView({ behavior: 'smooth' });
    } catch (e) {
      status.textContent = '❌ 定位服務連線失敗（' + e.message + '），請確認網路後再試';
      status.className = 'status err';
    } finally {
      $('btn-check').disabled = false;
    }
  }

  $('btn-check').addEventListener('click', check);
  $('addr-input').addEventListener('keydown', e => { if (e.key === 'Enter') check(); });
  document.querySelectorAll('.chip').forEach(b =>
    b.addEventListener('click', () => { $('addr-input').value = b.dataset.addr; check(); }));

  buildSuggestions();
})();
