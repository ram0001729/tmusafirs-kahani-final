/* Musafir's Kahani — UX, Smooth Transitions, Audio Waveform, STT,
 * Auto-Save Drafts, Geocoding, Multi-Photo Albums, Trip Covers,
 * Map Photo Pins, Haversine Distance, Dream Pinning & Custom Toasts.
 */
(() => {
  'use strict';

  const DRAFT_KEY = 'mkMemoryDraft';
  const ALBUM_KEY = 'mkExtraMedia';
  const TRIP_META_KEY = 'mkTripMeta';
  const JOURNAL_PROMPTS = [
    'What was the best meal today?',
    'What sound reminded me of home?',
    'A small detour I’m glad I took…',
    'Who made me laugh here?',
    'The light felt like…',
  ];

  const esc = (v) =>
    String(v ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');

  function readJson(key, fallback) {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || 'null');
      return parsed ?? fallback;
    } catch {
      return fallback;
    }
  }
  function writeJson(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // 1. Custom Warm Toast Stack & Non-Blocking Alert Override
  // ---------------------------------------------------------------------------
  function getToastStack() {
    let stack = document.querySelector('.mk-toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.className = 'mk-toast-stack';
      stack.setAttribute('aria-live', 'polite');
      document.body.appendChild(stack);
    }
    return stack;
  }

  function showToast(message, { type = 'info', actionLabel = null, onAction = null, duration = 4500 } = {}) {
    const stack = getToastStack();
    const toast = document.createElement('div');
    toast.className = `mk-toast ${type}`;
    const span = document.createElement('span');
    span.textContent = String(message || '');
    toast.appendChild(span);

    if (actionLabel && typeof onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = actionLabel;
      btn.onclick = () => {
        toast.remove();
        onAction();
      };
      toast.appendChild(btn);
    }

    stack.appendChild(toast);
    setTimeout(() => {
      if (toast.isConnected) toast.remove();
    }, duration);
    return toast;
  }

  window.__MK_TOAST__ = showToast;
  // Replace jarring native alert() popups with warm journal toasts
  window.alert = (msg) => showToast(msg, { type: /error|fail|could not|invalid|unavailable/i.test(String(msg)) ? 'error' : 'info', duration: 5200 });

  // ---------------------------------------------------------------------------
  // 2. IndexedDB helper for Undo Delete & Tourist -> Dream Pinning
  // ---------------------------------------------------------------------------
  function idbOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('keyval-store');
      req.onupgradeneeded = () => req.result.createObjectStore('keyval');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGet(key) {
    const db = await idbOpen();
    return new Promise((resolve, reject) => {
      const r = db.transaction('keyval', 'readonly').objectStore('keyval').get(key);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }

  async function idbSet(key, val) {
    const db = await idbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('keyval', 'readwrite');
      tx.objectStore('keyval').put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // Intercept Delete clicks in capture phase so we can snapshot the memory for Undo toast!
  document.addEventListener(
    'click',
    async (ev) => {
      const btn = ev.target.closest?.('[data-a^="delete:"]');
      if (!btn) return;
      const id = btn.dataset.a.slice('delete:'.length);
      const mem = window.__MUSAFIR_MEMORIES__?.().items?.find((m) => m.id === id);
      if (!mem) return;
      const snapshot = { ...mem };
      // Wait briefly for the user to confirm deletion in the bundled handler
      setTimeout(async () => {
        const stillThere = window.__MUSAFIR_MEMORIES__?.().items?.some((m) => m.id === id);
        if (stillThere) return;
        showToast(`Deleted “${snapshot.title}”`, {
          actionLabel: 'Undo',
          duration: 6500,
          onAction: async () => {
            try {
              const user = window.__MUSAFIR_AUTH__?.getUser?.();
              if (user) {
                const { id: _i, owner: _o, revision: _r, ...entry } = snapshot;
                await window.__MUSAFIR_AUTH__.apiFetch(`/api/memories/${encodeURIComponent(id)}`, {
                  method: 'PUT',
                  body: { id, entry },
                });
              } else {
                const list = (await idbGet('entries')) || [];
                if (!list.some((x) => x.id === snapshot.id)) {
                  list.unshift(snapshot);
                  await idbSet('entries', list);
                }
              }
              showToast('Memory restored!', { type: 'success' });
              setTimeout(() => location.reload(), 650);
            } catch (err) {
              showToast(`Could not undo: ${err.message}`, { type: 'error' });
            }
          },
        });
      }, 600);
    },
    true
  );

  // ---------------------------------------------------------------------------
  // 3. Live Sync Status Pill in Header
  // ---------------------------------------------------------------------------
  let syncState = 'local'; // 'local' | 'syncing' | 'synced' | 'offline'

  function updateSyncPill() {
    const aside = document.querySelector('header .bar aside');
    if (!aside) return;
    let pill = aside.querySelector('.mk-sync-pill');
    if (!pill) {
      pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'mk-sync-pill';
      pill.title = 'Open Account & Sync controls';
      pill.onclick = () => document.querySelector('[data-a="settings"]')?.click();
      aside.prepend(pill);
    }
    const online = navigator.onLine;
    const user = window.__MUSAFIR_AUTH__?.getUser?.();
    const state = !online ? 'offline' : syncState === 'syncing' ? 'syncing' : user ? 'synced' : 'local';
    pill.className = `mk-sync-pill ${state}`;
    const label =
      state === 'offline' ? 'Offline' : state === 'syncing' ? 'Syncing…' : state === 'synced' ? 'Synced' : 'Local';
    pill.innerHTML = `<span class="mk-sync-dot" aria-hidden="true"></span>${label}`;
  }

  window.addEventListener('online', () => {
    updateSyncPill();
    showToast('Back online', { type: 'success', duration: 2500 });
  });
  window.addEventListener('offline', () => {
    updateSyncPill();
    showToast('You are offline — memories still save locally', { duration: 3500 });
  });

  // Wrap fetch softly to pulse "Syncing…" for /api/ writes
  const origFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
    const isApiWrite = url.includes('/api/') && args[1]?.method && args[1].method !== 'GET';
    if (isApiWrite) {
      syncState = 'syncing';
      updateSyncPill();
    }
    try {
      return await origFetch(...args);
    } finally {
      if (isApiWrite) {
        syncState = 'synced';
        setTimeout(updateSyncPill, 350);
      }
    }
  };

  // ---------------------------------------------------------------------------
  // 4. Keyboard Shortcuts (N = New, / = Search, Esc = Close, ←/→ in Reader)
  // ---------------------------------------------------------------------------
  document.addEventListener('keydown', (ev) => {
    const tag = (ev.target?.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || ev.target?.isContentEditable;
    const dialog = document.querySelector('dialog');

    if (ev.key === 'Escape' && dialog?.open) {
      dialog.close();
      return;
    }

    if (dialog?.open && !typing && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
      const target = dialog.querySelector(ev.key === 'ArrowRight' ? '[data-a^="forward:"]' : '[data-a^="back:"]');
      if (target) {
        ev.preventDefault();
        target.click();
      }
      return;
    }

    if (typing || dialog?.open || ev.metaKey || ev.ctrlKey || ev.altKey) return;

    if (ev.key === 'n' || ev.key === 'N') {
      ev.preventDefault();
      document.querySelector('[data-a="add"]')?.click();
    } else if (ev.key === '/') {
      const searchBtn = document.querySelector('[data-a="search"]');
      if (searchBtn) {
        ev.preventDefault();
        const q = document.querySelector('#q');
        if (q?.hidden) searchBtn.click();
        else q?.focus();
      }
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Lazy-Load Images + Shimmer Placeholder
  // ---------------------------------------------------------------------------
  function upgradeImages(root = document) {
    root.querySelectorAll?.('img').forEach((img) => {
      if (img.dataset.mkLazy) return;
      img.dataset.mkLazy = '1';
      if (!img.classList.contains('valley') && !img.closest('header')) {
        img.loading = 'lazy';
        img.decoding = 'async';
      }
      if (!img.complete && img.closest('.print')) {
        img.classList.add('mk-img-loading');
        img.addEventListener('load', () => img.classList.remove('mk-img-loading'), { once: true });
        img.addEventListener('error', () => img.classList.remove('mk-img-loading'), { once: true });
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 6. Add Memory Enhancements: Drafts, Prompts, Geocoding, Waveform, STT, Multi-Photo
  // ---------------------------------------------------------------------------
  let activeAudioCtx = null;
  let activeAnimId = null;
  let activeTimerId = null;
  let activeRecog = null;
  let activeStream = null;
  let stagedExtraMedia = []; // Array of { type: 'image'|'video', dataUrl }

  function stopLiveAudioVisuals() {
    if (activeAnimId) cancelAnimationFrame(activeAnimId);
    if (activeTimerId) clearInterval(activeTimerId);
    activeAnimId = null;
    activeTimerId = null;
    if (activeRecog) {
      try { activeRecog.stop(); } catch {}
      activeRecog = null;
    }
    if (activeStream) {
      activeStream.getTracks().forEach((t) => t.stop());
      activeStream = null;
    }
    if (activeAudioCtx) {
      try { activeAudioCtx.close(); } catch {}
      activeAudioCtx = null;
    }
  }

  function enhanceAddMemoryUx(dialog) {
    if (!dialog?.open) {
      stopLiveAudioVisuals();
      return;
    }
    const titleEl = dialog.querySelector('#dialogTitle');
    const title = titleEl?.textContent?.trim() || '';
    if (title !== 'Add a memory' && title !== 'Edit memory' && title !== 'Seal a time capsule') return;
    const form = dialog.querySelector('form');
    if (!form || form.dataset.mkUxBound) return;
    form.dataset.mkUxBound = '1';

    stagedExtraMedia = [];

    // 6a. Auto-save Draft (only for NEW memories)
    if (title === 'Add a memory') {
      const savedDraft = readJson(DRAFT_KEY, null);
      if (savedDraft && (savedDraft.title || savedDraft.note || savedDraft.place)) {
        const banner = document.createElement('div');
        banner.className = 'mk-draft-banner';
        banner.innerHTML = `<span>Restore unsaved draft${savedDraft.title ? ` “${esc(savedDraft.title.slice(0, 30))}”` : ''}?</span><div><button type="button" class="orange" id="mkRestoreDraft">Restore</button><button type="button" class="outline" id="mkDiscardDraft">Discard</button></div>`;
        form.prepend(banner);
        banner.querySelector('#mkRestoreDraft').onclick = () => {
          for (const k of ['title', 'place', 'trip', 'date', 'mood', 'note', 'lat', 'lng']) {
            if (savedDraft[k] !== undefined && form.elements[k]) {
              form.elements[k].value = savedDraft[k];
            }
          }
          if (savedDraft.mood) {
            form.querySelectorAll('.mk-mood-pill').forEach((p) => {
              p.setAttribute('aria-pressed', String(p.dataset.mood === savedDraft.mood));
            });
          }
          if (savedDraft.lat || savedDraft.lng) {
            const c = form.querySelector('#coordinates');
            if (c) c.open = true;
          }
          banner.remove();
          showToast('Draft restored', { type: 'success', duration: 2500 });
        };
        banner.querySelector('#mkDiscardDraft').onclick = () => {
          localStorage.removeItem(DRAFT_KEY);
          banner.remove();
        };
      }

      let draftDebounce;
      form.addEventListener('input', () => {
        clearTimeout(draftDebounce);
        draftDebounce = setTimeout(() => {
          const snapshot = {};
          for (const k of ['title', 'place', 'trip', 'date', 'mood', 'note', 'lat', 'lng']) {
            if (form.elements[k]) snapshot[k] = form.elements[k].value;
          }
          if (snapshot.title || snapshot.note || snapshot.place) {
            writeJson(DRAFT_KEY, snapshot);
          }
        }, 400);
      });
    }

    // 6b. Smart Journal Prompt Chips inside Story card
    const noteEl = form.querySelector('textarea[name="note"]');
    if (noteEl && !form.querySelector('.mk-prompts-row')) {
      const row = document.createElement('div');
      row.className = 'mk-prompts-row';
      JOURNAL_PROMPTS.forEach((p) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'mk-prompt-chip';
        chip.textContent = p;
        chip.onclick = () => {
          noteEl.value = noteEl.value ? `${noteEl.value.trim()}\n\n${p} ` : `${p} `;
          noteEl.focus();
          noteEl.dispatchEvent(new Event('input', { bubbles: true }));
        };
        row.appendChild(chip);
      });
      noteEl.after(row);
    }

    // 6c. Place name -> GPS Geocoding Autocomplete (OpenStreetMap Nominatim)
    const placeEl = form.querySelector('#field-place');
    if (placeEl && !placeEl.closest('.mk-geocode-wrap')) {
      const wrap = document.createElement('div');
      wrap.className = 'mk-geocode-wrap';
      placeEl.parentNode.insertBefore(wrap, placeEl);
      wrap.appendChild(placeEl);

      const listEl = document.createElement('div');
      listEl.className = 'mk-geocode-list';
      listEl.hidden = true;
      wrap.appendChild(listEl);

      let geoTimer;
      placeEl.addEventListener('input', () => {
        clearTimeout(geoTimer);
        const q = placeEl.value.trim();
        if (q.length < 3) {
          listEl.hidden = true;
          return;
        }
        geoTimer = setTimeout(async () => {
          try {
            const resp = await origFetch(
              `https://nominatim.openstreetmap.org/search?format=json&limit=4&q=${encodeURIComponent(q)}`,
              { headers: { Accept: 'application/json' } }
            );
            if (!resp.ok) return;
            const results = await resp.json();
            if (!Array.isArray(results) || !results.length || !listEl.isConnected) {
              listEl.hidden = true;
              return;
            }
            listEl.innerHTML = results
              .map(
                (r, i) => `<button type="button" class="mk-geocode-item" data-g="${i}">📍 ${esc(r.display_name.slice(0, 72))}</button>`
              )
              .join('');
            listEl.hidden = false;
            listEl.querySelectorAll('[data-g]').forEach((b) => {
              b.onclick = () => {
                const picked = results[Number(b.dataset.g)];
                placeEl.value = picked.display_name.split(',').slice(0, 2).join(',').trim();
                const latIn = form.querySelector('#field-lat');
                const lngIn = form.querySelector('#field-lng');
                if (latIn && lngIn) {
                  latIn.value = Number(picked.lat).toFixed(5);
                  lngIn.value = Number(picked.lon).toFixed(5);
                  const coords = form.querySelector('#coordinates');
                  if (coords) coords.open = true;
                }
                listEl.hidden = true;
                placeEl.dispatchEvent(new Event('input', { bubbles: true }));
                showToast('Map pin coordinates filled!', { type: 'success', duration: 2200 });
              };
            });
          } catch {
            listEl.hidden = true;
          }
        }, 420);
      });

      document.addEventListener('click', (ev) => {
        if (!wrap.contains(ev.target)) listEl.hidden = true;
      });
    }

    // 6d. Extra Multi-Photo / Video Mini-Album picker
    const mediaCard = form.querySelector('.mk-mem-card');
    if (mediaCard && !form.querySelector('#mkAlbumInput')) {
      const albumWrap = document.createElement('div');
      albumWrap.innerHTML = `
        <label style="margin-top:4px;font-size:12px;">Add extra photos/videos to this page (mini-album)
          <input id="mkAlbumInput" type="file" accept="image/*,video/*" multiple />
        </label>
        <div class="mk-album-strip" id="mkAlbumStrip" hidden></div>
      `;
      mediaCard.appendChild(albumWrap);
      const albumIn = albumWrap.querySelector('#mkAlbumInput');
      const strip = albumWrap.querySelector('#mkAlbumStrip');

      const renderStrip = () => {
        strip.hidden = stagedExtraMedia.length === 0;
        strip.innerHTML = stagedExtraMedia
          .map(
            (m, idx) => `<div class="mk-album-thumb">
              ${m.type === 'video' ? `<video muted playsinline src="${m.dataUrl}"></video>` : `<img alt="" src="${m.dataUrl}">`}
              <button type="button" data-rm-extra="${idx}" aria-label="Remove">×</button>
            </div>`
          )
          .join('');
        strip.querySelectorAll('[data-rm-extra]').forEach((b) => {
          b.onclick = () => {
            stagedExtraMedia.splice(Number(b.dataset.rmExtra), 1);
            renderStrip();
          };
        });
      };

      albumIn.onchange = async () => {
        const files = [...(albumIn.files || [])].slice(0, 8);
        for (const f of files) {
          if (!/^(image|video)\//i.test(f.type)) continue;
          const dataUrl = await new Promise((res) => {
            const r = new FileReader();
            r.onload = () => res(String(r.result));
            r.readAsDataURL(f);
          });
          stagedExtraMedia.push({ type: f.type.startsWith('video/') ? 'video' : 'image', dataUrl });
        }
        albumIn.value = '';
        renderStrip();
      };
    }

    // 6e. Live Audio Waveform + Timer + Voice-to-Text Transcription on #record click
    const recBtn = form.querySelector('#record');
    if (recBtn && !recBtn.dataset.mkWaveBound) {
      recBtn.dataset.mkWaveBound = '1';
      let isRecordingUi = false;
      const liveBox = document.createElement('div');
      liveBox.className = 'mk-recorder-live';
      liveBox.hidden = true;
      liveBox.innerHTML = `
        <div class="mk-recorder-top">
          <span><span class="mk-live-dot"></span>Recording voice note…</span>
          <time id="mkRecTime">00:00 / 05:00</time>
        </div>
        <canvas class="mk-live-canvas" id="mkLiveCanvas" width="420" height="52"></canvas>
        <div class="mk-transcript-box" id="mkTranscript" hidden></div>
        <button type="button" class="outline" id="mkInsertTranscript" hidden>Insert transcript into story</button>
      `;
      recBtn.closest('aside')?.after(liveBox);

      let transcriptText = '';
      liveBox.querySelector('#mkInsertTranscript').onclick = () => {
        if (!transcriptText || !noteEl) return;
        noteEl.value = noteEl.value ? `${noteEl.value.trim()}\n\n${transcriptText}` : transcriptText;
        noteEl.dispatchEvent(new Event('input', { bubbles: true }));
        showToast('Transcript inserted into story!', { type: 'success', duration: 2400 });
      };

      recBtn.addEventListener('click', async () => {
        if (isRecordingUi) {
          isRecordingUi = false;
          stopLiveAudioVisuals();
          liveBox.querySelector('.mk-live-dot')?.remove();
          const topSpan = liveBox.querySelector('.mk-recorder-top span');
          if (topSpan) topSpan.textContent = 'Recording saved';
          return;
        }
        isRecordingUi = true;
        transcriptText = '';
        liveBox.hidden = false;
        const timeEl = liveBox.querySelector('#mkRecTime');
        const canvas = liveBox.querySelector('#mkLiveCanvas');
        const ctx = canvas.getContext('2d');
        const tBox = liveBox.querySelector('#mkTranscript');
        const insBtn = liveBox.querySelector('#mkInsertTranscript');
        tBox.hidden = true;
        insBtn.hidden = true;

        const started = Date.now();
        activeTimerId = setInterval(() => {
          const sec = Math.floor((Date.now() - started) / 1000);
          timeEl.textContent = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')} / 05:00`;
        }, 500);

        // Web Audio real-time waveform bars
        try {
          activeStream = await navigator.mediaDevices.getUserMedia({ audio: true });
          activeAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
          const src = activeAudioCtx.createMediaStreamSource(activeStream);
          const analyser = activeAudioCtx.createAnalyser();
          analyser.fftSize = 64;
          src.connect(analyser);
          const data = new Uint8Array(analyser.frequencyBinCount);
          const draw = () => {
            if (!isRecordingUi) return;
            analyser.getByteFrequencyData(data);
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            const barW = canvas.width / data.length;
            for (let i = 0; i < data.length; i++) {
              const h = Math.max(4, (data[i] / 255) * (canvas.height - 8));
              ctx.fillStyle = '#206752';
              ctx.fillRect(i * barW + 2, (canvas.height - h) / 2, Math.max(2, barW - 4), h);
            }
            activeAnimId = requestAnimationFrame(draw);
          };
          draw();
        } catch {
          // Graceful fallback if mic blocked
        }

        // Optional Voice-to-Text live transcription (Web Speech API)
        const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (SpeechRec) {
          try {
            activeRecog = new SpeechRec();
            activeRecog.continuous = true;
            activeRecog.interimResults = true;
            activeRecog.onresult = (event) => {
              let full = '';
              for (let i = 0; i < event.results.length; i++) {
                full += event.results[i][0].transcript + ' ';
              }
              transcriptText = full.trim();
              if (transcriptText) {
                tBox.hidden = false;
                tBox.textContent = `“${transcriptText}”`;
                insBtn.hidden = false;
              }
            };
            activeRecog.start();
          } catch {}
        }
      });
    }

    // Clear draft & save extra mini-album media on submit
    form.addEventListener('submit', () => {
      stopLiveAudioVisuals();
      const memTitle = form.elements.title?.value?.trim();
      if (stagedExtraMedia.length && memTitle) {
        const albums = readJson(ALBUM_KEY, {});
        albums[memTitle.toLowerCase()] = stagedExtraMedia;
        writeJson(ALBUM_KEY, albums);
      }
      if (title === 'Add a memory') {
        localStorage.removeItem(DRAFT_KEY);
      }
      showToast('Saving memory…', { duration: 2000 });
    });
  }

  // ---------------------------------------------------------------------------
  // 7. Render Multi-Photo Album inside Memory Reader Dialog
  // ---------------------------------------------------------------------------
  function enhanceReaderAlbum(dialog) {
    if (!dialog?.open || dialog.querySelector('.mk-reader-gallery')) return;
    const title = dialog.querySelector('#dialogTitle')?.textContent?.trim();
    if (!title) return;
    const albums = readJson(ALBUM_KEY, {});
    const extra = albums[title.toLowerCase()];
    if (!Array.isArray(extra) || !extra.length) return;

    const strip = document.createElement('div');
    strip.className = 'mk-reader-gallery';
    strip.innerHTML = extra
      .map((m) =>
        m.type === 'video'
          ? `<video controls playsinline src="${esc(m.dataUrl)}"></video>`
          : `<img alt="Album photo" src="${esc(m.dataUrl)}">`
      )
      .join('');
    const aside = dialog.querySelector('aside');
    if (aside) aside.before(strip);
    else dialog.appendChild(strip);
  }

  // ---------------------------------------------------------------------------
  // 8. Explore Map Upgrades: Total KM, Photo Pins & Tourist → Dream Pinning
  // ---------------------------------------------------------------------------
  function haversineKm(a, b) {
    const R = 6371;
    const dLat = ((b.lat - a.lat) * Math.PI) / 180;
    const dLng = ((b.lng - a.lng) * Math.PI) / 180;
    const s =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
  }

  function enhanceExploreAndTrips() {
    // 8a. Total km traveled stat on Explore hero banner
    const stats = document.querySelector('section.mk-page-banner .stats');
    const isMap = Boolean(document.querySelector('#geo'));
    if (stats && isMap && !stats.querySelector('.mk-km-stat')) {
      const pts = (window.__MUSAFIR_MEMORIES__?.().items || [])
        .filter((m) => Number.isFinite(m.lat) && Number.isFinite(m.lng))
        .sort((a, b) => a.date.localeCompare(b.date));
      let km = 0;
      for (let i = 1; i < pts.length; i++) km += haversineKm(pts[i - 1], pts[i]);
      const div = document.createElement('div');
      div.className = 'mk-km-stat';
      div.innerHTML = `<h3>${km >= 1000 ? `${(km / 1000).toFixed(1)}k` : Math.round(km)}</h3>km traveled`;
      stats.appendChild(div);
    }

    // 8b. Upgrade numbered .geoPin markers into circular photo thumbnail pins
    const mappedItems = (window.__MUSAFIR_MEMORIES__?.().items || []).filter(
      (m) => Number.isFinite(m.lat) && Number.isFinite(m.lng) && Math.abs(m.lat) <= 85.05 && Math.abs(m.lng) <= 180
    );
    document.querySelectorAll('.geoPin').forEach((pin) => {
      if (pin.classList.contains('mk-photo-pin')) return;
      const idx = Number.parseInt(pin.textContent, 10) - 1;
      const item = mappedItems[idx];
      if (item && item.media && !item.video) {
        pin.classList.add('mk-photo-pin');
        pin.dataset.num = String(idx + 1);
        pin.style.backgroundImage = `url("${item.media.replace(/"/g, '\\"')}")`;
        pin.textContent = '';
      }
    });

    // 8c. Add "+ Pin to dreams" button to every Tourist place card
    document.querySelectorAll('.mk-tourist-card').forEach((card) => {
      if (card.querySelector('.mk-dream-btn')) return;
      const name = card.querySelector('strong')?.textContent?.replace(/^★\s*/, '').trim() || 'Landmark';
      const meta = card.querySelector('small')?.textContent?.trim() || '';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mk-dream-btn';
      btn.textContent = '+ Pin to dreams';
      btn.onclick = async (ev) => {
        ev.stopPropagation();
        try {
          const user = window.__MUSAFIR_AUTH__?.getUser?.();
          const key = `dreams:${user?.id || 'device'}`;
          const list = (await idbGet(key)) || [];
          if (list.some((d) => d.dest?.toLowerCase() === name.toLowerCase())) {
            showToast(`${name} is already in your Dream destinations`, { duration: 2800 });
            return;
          }
          list.unshift({
            id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
            dest: name,
            idea: meta || 'Pinned from Explore · Tourist places',
            pic: `/season${list.length % 6}.webp`,
          });
          await idbSet(key, list);
          btn.textContent = '✓ Pinned!';
          showToast(`Added “${name}” to Dream destinations`, { type: 'success' });
        } catch {
          showToast('Could not pin dream destination', { type: 'error' });
        }
      };
      card.appendChild(btn);
    });

    // 8d. Custom Trip Cover & Summary Header on individual Trip pages
    const toolsHeading = document.querySelector('main .tools h2');
    const isTripPage = document.querySelector('aside.diaryTabs') && toolsHeading && !/^(Diary|Trips|Timeline)$/i.test(toolsHeading.textContent.replace(/\d+/g, '').trim());
    if (isTripPage && !document.querySelector('.mk-trip-cover')) {
      const tripName = toolsHeading.childNodes[0]?.textContent?.trim() || '';
      if (tripName) {
        const metaMap = readJson(TRIP_META_KEY, {});
        const info = metaMap[tripName] || { intro: 'Edit to add your trip summary, dates, or mood note.' };
        const box = document.createElement('div');
        box.className = 'mk-trip-cover';
        box.innerHTML = `<div class="mk-trip-cover-meta"><h3>${esc(tripName)}</h3><p>${esc(info.intro)}</p></div><button type="button" class="outline" id="mkEditTripIntro">Edit trip intro</button>`;
        box.querySelector('#mkEditTripIntro').onclick = () => {
          const next = prompt(`Short intro note for “${tripName}”:`, metaMap[tripName]?.intro || '');
          if (next === null) return;
          metaMap[tripName] = { intro: next.trim() };
          writeJson(TRIP_META_KEY, metaMap);
          box.querySelector('p').textContent = next.trim() || 'Add a short note for this trip.';
          showToast('Trip intro saved!', { type: 'success' });
        };
        document.querySelector('aside.diaryTabs')?.after(box);
      }
    }

    // 8e. Subtle keyboard shortcut footer hint
    const main = document.querySelector('main');
    if (main && !main.querySelector('.mk-kbd-hint')) {
      const hint = document.createElement('p');
      hint.className = 'mk-kbd-hint';
      hint.innerHTML = 'Shortcuts: <kbd>N</kbd> New memory · <kbd>/</kbd> Search · <kbd>←</kbd> <kbd>→</kbd> Browse · <kbd>Esc</kbd> Close';
      main.appendChild(hint);
    }
  }

  // ---------------------------------------------------------------------------
  // 9. Boot Observers (re-entrancy guarded)
  // ---------------------------------------------------------------------------
  function boot() {
    updateSyncPill();
    upgradeImages(document);
    enhanceExploreAndTrips();

    let busyBody = false;
    const bodyObs = new MutationObserver(() => {
      if (busyBody) return;
      busyBody = true;
      try {
        updateSyncPill();
        upgradeImages(document);
        enhanceExploreAndTrips();
      } finally {
        busyBody = false;
      }
    });
    bodyObs.observe(document.body, { childList: true, subtree: true });

    const dialog = document.querySelector('dialog');
    if (dialog) {
      let busyDlg = false;
      const dlgObs = new MutationObserver(() => {
        if (busyDlg) return;
        busyDlg = true;
        try {
          enhanceAddMemoryUx(dialog);
          enhanceReaderAlbum(dialog);
        } finally {
          busyDlg = false;
        }
      });
      dlgObs.observe(dialog, { childList: true, attributes: true, attributeFilter: ['open'] });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
