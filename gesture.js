/* =========================================================================
   MochiTree 手势交互版 — Webcam Hand-Gesture Controller
   -------------------------------------------------------------------------
   Replaces the original rudimentary hand-tracking block with a full
   MediaPipe-Hands-driven gesture layer:

     ☝️ 指向 (point)    cursor / aim (any fallback pose)
     🤏 捏合 (pinch)    virtual click & drag — 3D frogs / star / lake / DOM buttons & sliders
     ✋ 张开手掌 (open)  drag to orbit the stage, push/pull to zoom
     ✊ 握拳 (fist)      squeeze out one mochi frog; quick downward yank = 10-cascade
     ✌️ 比耶 (peace)     hold ~0.55s to cycle spatial modes
     👌 OK (ok)         hold ~0.22s to trigger the domino wave

   Depends on: window.MochiApp (exported by index.html) and window.Hands
   (local vendor/mediapipe-hands/hands.js). All original mouse / touch /
   keyboard controls keep working unchanged.
   ========================================================================= */
(() => {
  'use strict';

  const App = window.MochiApp;
  if (!App) {
    console.warn('[gesture] window.MochiApp not found — is index.html the gesture build?');
    return;
  }
  const { state, CAMERA_LENSES, SoundEngine } = App;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const IS_TOUCH = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);

  // -------------------------------------------------------------------------
  // Gesture catalogue
  // -------------------------------------------------------------------------
  const GESTURES = {
    point: { emoji: '☝️', name: '指向', desc: '瞄准场景 · 悬停会让麻薯蛙扭动' },
    pinch: { emoji: '🤏', name: '捏合', desc: '点选 / 拖着麻薯蛙跑 / 点界面按钮' },
    open:  { emoji: '✋', name: '张开手掌', desc: '拖动旋转舞台 · 推近拉远变焦' },
    fist:  { emoji: '✊', name: '握拳', desc: '挤出麻薯蛙 · 向下猛拉=十连爆出' },
    peace: { emoji: '✌️', name: '比耶', desc: '停留半秒切换空间模式' },
    ok:    { emoji: '👌', name: 'OK', desc: '触发多米诺音浪' }
  };
  const DECK_ORDER = ['point', 'pinch', 'open', 'fist', 'peace', 'ok'];
  const MODE_CYCLE = ['tree', 'heart', 'scatter', 'nebula', 'vortex'];
  const MODE_NAMES = {
    tree: '高定松塔 · Tree',
    heart: '璀璨心形 · Heart',
    scatter: '黑曜镜湖 · Mirror Lake',
    nebula: '璀璨星云 · Constellation',
    vortex: '星环轨道 · Orbit'
  };

  // MediaPipe Hands 21-landmark bone connections
  const HAND_BONES = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20],
    [0, 17]
  ];
  const TIPS = [4, 8, 12, 16, 20];

  // -------------------------------------------------------------------------
  // DOM references (original markup)
  // -------------------------------------------------------------------------
  const gestureBtn = document.getElementById('gestureToggle');
  const video = document.getElementById('webcamVideo');
  const hud = document.getElementById('handHud');
  const hudCanvas = document.getElementById('handHudCanvas');
  const hudCtx = hudCanvas.getContext('2d');
  hudCanvas.width = 432;
  hudCanvas.height = 324;
  const container = document.getElementById('canvasContainer');

  // -------------------------------------------------------------------------
  // Injected UI: start pill, gesture deck, virtual cursor, HUD label, toast
  // -------------------------------------------------------------------------
  const startPill = document.createElement('button');
  startPill.type = 'button';
  startPill.id = 'gcStartPill';
  startPill.innerHTML =
    '<span class="gc-pill-emoji">🖐</span>' +
    '<span class="gc-pill-text"><span class="gc-pill-title">开启手势交互</span>' +
    '<small>摄像头隔空控制 · 免键盘</small></span>';
  document.body.appendChild(startPill);

  const deck = document.createElement('aside');
  deck.id = 'gcDeck';
  deck.setAttribute('aria-label', '手势指南');
  deck.innerHTML =
    '<div class="gc-deck-head"><span class="gc-live-dot"></span>手势指南' +
    '<span class="gc-live-state" id="gcLiveState">等待手部</span></div>' +
    DECK_ORDER.map((k) => {
      const g = GESTURES[k];
      return `<div class="gc-row" data-g="${k}"><span class="gc-emoji">${g.emoji}</span>` +
             `<div class="gc-copy"><b>${g.name}</b><i>${g.desc}</i></div></div>`;
    }).join('') +
    '<div class="gc-deck-foot">捏合还能点右上角图标、调亮度条；<br>鼠标 / 键盘快捷键照常可用。</div>';
  document.body.appendChild(deck);
  const liveStateEl = document.getElementById('gcLiveState');
  const deckRows = Array.from(deck.querySelectorAll('.gc-row'));

  const cursorEl = document.createElement('div');
  cursorEl.id = 'gcCursor';
  cursorEl.innerHTML =
    '<div class="gc-ring"></div><div class="gc-dot"></div><div class="gc-tag"></div>';
  document.body.appendChild(cursorEl);
  const cursorTag = cursorEl.querySelector('.gc-tag');

  const hudLabel = document.createElement('div');
  hudLabel.id = 'gcHudLabel';
  hudLabel.className = 'busy';
  hudLabel.textContent = '等待手部…';
  hud.appendChild(hudLabel);

  const toastEl = document.createElement('div');
  toastEl.id = 'gcToast';
  document.body.appendChild(toastEl);

  let toastTimer = 0;
  function toast(text, ms = 1700) {
    toastEl.textContent = text;
    toastEl.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------
  let hands = null;
  let stream = null;
  let running = false;
  let enabling = false; // guards against rapid double-clicks / concurrent getUserMedia
  let rafId = 0;
  let busy = false;
  let lastSendAt = 0;

  const gc = {
    stable: 'none',
    candidate: 'none',
    candCount: 0,
    lastStableChange: 0,
    noHandFrames: 0,
    lastSeenAt: 0,
    handScale: 0.2,
    scaleSmooth: 0.2,
    videoAspect: 4 / 3,

    // smoothed virtual cursor (screen px)
    curX: window.innerWidth * 0.5,
    curY: window.innerHeight * 0.5,
    hasCursor: false,
    lastFrameT: 0,

    // pinch / virtual pointer
    pointerDown: false,
    domSlider: null,
    domHoverEl: null,
    domHoverKey: '',

    // open-palm orbit + zoom
    palmX: 0,
    palmY: 0,
    palmBaseDist: 11,
    palmBaseScale: 0.2,
    palmZooming: false,

    // fist squeeze / yank
    fistStartT: 0,
    fistFired: false,
    lastFistFire: 0,
    lastCascadeAt: 0,
    fistTrail: [], // [{t, y}] recent raw palm-y samples

    // hold actions
    holdStartT: 0,
    holdConsumed: false,
    holdProgress: 0,

    lastWakeAt: 0,
    lastStatusAt: 0
  };

  // -------------------------------------------------------------------------
  // Synthetic pointer events → reuse the app's own 3D raycasting handlers
  // -------------------------------------------------------------------------
  function firePointer(target, type, x, y) {
    const ev = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      pointerId: 7,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1
    });
    target.dispatchEvent(ev);
  }

  function releasePointer() {
    if (gc.pointerDown) {
      gc.pointerDown = false;
      firePointer(window, 'pointerup', gc.curX, gc.curY);
    }
    gc.domSlider = null;
    if (state.isDraggingScene && gc.stable !== 'open') {
      // only clear if the app itself is not mid real-mouse drag
      // (real mouse drags keep pointer capture via the app's own listeners)
    }
  }

  // -------------------------------------------------------------------------
  // DOM targeting under the virtual cursor (buttons, sliders)
  // -------------------------------------------------------------------------
  function probeDom(x, y) {
    const top = document.elementFromPoint(x, y);
    const inScene = !top || top === document.body || top === document.documentElement ||
      !!top.closest('#canvasContainer');
    if (inScene) return { inScene: true, target: null, top: null };
    const target = top.closest('button, input[type="range"], [role="button"]');
    return { inScene: false, target: target && !target.disabled ? target : null, top };
  }

  function tipOf(el) {
    if (!el) return '';
    return (el.getAttribute('data-tip') ||
      el.getAttribute('aria-label') ||
      el.textContent || '').trim().slice(0, 18);
  }

  function setDomHover(el) {
    if (el === gc.domHoverEl) return;
    if (gc.domHoverEl) gc.domHoverEl.classList.remove('gc-dom-hover');
    gc.domHoverEl = el;
    if (el) el.classList.add('gc-dom-hover');
  }

  function applySliderFromCursor(el, x) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width < 1) return;
    const min = parseFloat(el.min || '0');
    const max = parseFloat(el.max || '100');
    const ratio = clamp((x - r.left) / r.width, 0, 1);
    const val = Math.round(min + ratio * (max - min));
    if (String(val) !== el.value) {
      el.value = String(val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  // -------------------------------------------------------------------------
  // Gesture classification from 21 MediaPipe landmarks
  // -------------------------------------------------------------------------
  function distPx(a, b, aspect) {
    return Math.hypot((a.x - b.x) * aspect, (a.y - b.y));
  }

  function classify(lm, aspect) {
    const px = (i) => ({ x: lm[i].x * aspect, y: lm[i].y });
    const p = []
    for (let i = 0; i < 21; i++) p[i] = px(i);
    const D = (a, b) => Math.hypot(p[a].x - p[b].x, p[a].y - p[b].y);
    const S = Math.max(1e-4, D(0, 9)); // wrist → middle MCP = hand size
    const ext = (tip, pip) => D(tip, 0) > D(pip, 0) * 1.06;

    const f = {
      index: ext(8, 6),
      middle: ext(12, 10),
      ring: ext(16, 14),
      pinky: ext(20, 18)
    };
    const count = (f.index ? 1 : 0) + (f.middle ? 1 : 0) + (f.ring ? 1 : 0) + (f.pinky ? 1 : 0);
    const pinchD = D(4, 8) / S;

    let g;
    if (pinchD < 0.56 && f.middle && f.ring && f.pinky) {
      g = 'ok';
    } else if (pinchD < 0.48 && count > 0 &&
               !(f.index && f.middle && !f.ring && !f.pinky)) {
      g = 'pinch';
    } else if (count === 0) {
      g = 'fist';
    } else if (f.index && f.middle && !f.ring && !f.pinky) {
      g = 'peace';
    } else if (count >= 3 && f.index && f.middle) {
      g = 'open';
    } else {
      g = 'point';
    }
    return { gesture: g, scale: S / aspect, fingers: f, pinchD, count };
  }

  // -------------------------------------------------------------------------
  // Gesture deck / HUD label / cursor visuals
  // -------------------------------------------------------------------------
  function refreshGestureUi() {
    const g = GESTURES[gc.stable];
    deckRows.forEach((row) => row.classList.toggle('active', row.dataset.g === gc.stable));
    if (!g) {
      hudLabel.textContent = '等待手部…';
      hudLabel.classList.add('busy');
      return;
    }
    hudLabel.textContent = `${g.emoji} ${g.name}`;
    hudLabel.classList.remove('busy');
  }

  function setStable(next, now) {
    if (next === gc.stable) return;
    const prev = gc.stable;
    gc.stable = next;
    gc.lastStableChange = now;

    // ---- exits ----
    if (prev === 'pinch') {
      releasePointer();
      cursorEl.classList.remove('pinching');
    }
    if (prev === 'open') {
      state.isDraggingScene = false;
      container.classList.remove('dragging');
      gc.palmZooming = false;
    }
    if (prev === 'peace' || prev === 'ok') {
      cursorEl.classList.remove('holding');
      gc.holdProgress = 0;
      cursorEl.style.setProperty('--gc-p', '0');
    }

    // ---- entries ----
    if (next === 'pinch') {
      beginPinch(now);
    } else if (next === 'open') {
      state.isDraggingScene = true;
      container.classList.add('dragging');
      gc.palmX = gc.curX;
      gc.palmY = gc.curY;
      gc.palmBaseDist = CAMERA_LENSES[state.lensIdx].dist;
      gc.palmBaseScale = gc.scaleSmooth;
      gc.palmZooming = false;
    } else if (next === 'fist') {
      gc.fistStartT = now;
      gc.fistFired = false;
      gc.lastFistFire = 0;
      gc.fistTrail.length = 0;
    } else if (next === 'peace' || next === 'ok') {
      gc.holdStartT = now;
      gc.holdConsumed = false;
      gc.holdProgress = 0;
      cursorEl.classList.add('holding');
    }

    if (next !== 'none' && next !== prev) {
      SoundEngine.playFoley('click');
      App.pulseAura();
    }
    refreshGestureUi();
  }

  function beginPinch(now) {
    const hit = probeDom(gc.curX, gc.curY);
    if (!hit.inScene) {
      const el = hit.target;
      if (el) {
        if (el.matches('input[type="range"]')) {
          gc.domSlider = el;
          applySliderFromCursor(el, gc.curX);
          SoundEngine.playFoley('click');
        } else {
          el.click();
          const tip = tipOf(el);
          if (tip) toast(`🤏 点击 · ${tip}`, 1100);
        }
      }
      cursorEl.classList.add('pinching');
      return;
    }
    // 3D scene: forward as a real pointer press so the app's raycasting runs
    firePointer(window, 'pointermove', gc.curX, gc.curY);
    firePointer(container, 'pointerdown', gc.curX, gc.curY);
    gc.pointerDown = true;
    cursorEl.classList.add('pinching');
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------
  function cycleSpatialMode() {
    const idx = MODE_CYCLE.indexOf(state.spatialMode);
    const next = MODE_CYCLE[(idx + 1) % MODE_CYCLE.length];
    App.setSpatialMode(next);
    toast(`✌️ 空间模式 → ${MODE_NAMES[next] || next}`);
  }

  function squeezeOne() {
    App.runAnimatedLeverDispense();
    toast('✊ 挤出一只麻薯蛙', 1200);
  }

  function squeezeCascade() {
    App.triggerSuperMochiBurst();
    toast('✊↓ 十连缤纷爆出！', 1500);
  }

  function triggerOkWave() {
    App.triggerMochiDominoWave();
    toast('👌 多米诺音浪！', 1400);
  }

  // -------------------------------------------------------------------------
  // Per-frame gesture handler (called from MediaPipe onResults)
  // -------------------------------------------------------------------------
  function onHandResults(res) {
    const now = performance.now();
    const lms = res && res.multiHandLandmarks;
    drawHud(lms && lms.length ? lms[0] : null);

    if (!lms || !lms.length) {
      gc.noHandFrames++;
      if (gc.noHandFrames > 7) {
        if (gc.stable !== 'none') setStable('none', now);
        if (gc.hasCursor) {
          gc.hasCursor = false;
          cursorEl.classList.remove('visible', 'pinching', 'holding');
        }
        setDomHover(null);
        const since = now - gc.lastSeenAt;
        if (since > 250 && liveStateEl.textContent !== '等待手部') liveStateEl.textContent = '等待手部';
      }
      return;
    }

    gc.noHandFrames = 0;
    gc.lastSeenAt = now;
    const lm = lms[0];

    const vw = video.videoWidth || 640;
    const vh = video.videoHeight || 480;
    const aspect = vw / Math.max(1, vh);
    gc.videoAspect = aspect;

    const info = classify(lm, aspect);
    gc.handScale = info.scale;
    gc.scaleSmooth = lerp(gc.scaleSmooth, info.scale, 0.22);

    // ---- temporal stabiliser (3 consecutive frames = commit) ----
    if (info.gesture === gc.candidate) {
      gc.candCount++;
    } else {
      gc.candidate = info.gesture;
      gc.candCount = 1;
    }
    if (gc.candidate !== gc.stable && gc.candCount >= 3 &&
        (now - gc.lastStableChange) >= 55) {
      setStable(gc.candidate, now);
    }

    // ---- virtual cursor: index tip (8) for point/pinch/peace/ok; palm (9) for open/fist ----
    const anchorIdx = (gc.stable === 'open' || gc.stable === 'fist') ? 9 : 8;
    const a = lm[anchorIdx];
    const nx = clamp((1 - a.x - 0.5) * 1.22 + 0.5, 0.015, 0.985);
    const ny = clamp((a.y - 0.5) * 1.22 + 0.5, 0.02, 0.98);
    const tx = nx * window.innerWidth;
    const ty = ny * window.innerHeight;
    if (!gc.hasCursor) {
      gc.curX = tx;
      gc.curY = ty;
      gc.hasCursor = true;
      cursorEl.classList.add('visible');
    } else {
      gc.curX = lerp(gc.curX, tx, 0.46);
      gc.curY = lerp(gc.curY, ty, 0.46);
    }
    cursorEl.style.transform = `translate3d(${gc.curX.toFixed(1)}px, ${gc.curY.toFixed(1)}px, 0)`;

    // gaze / eye-tracking follows the hand cursor too
    state.pointerNormX = (gc.curX / window.innerWidth) * 2 - 1;
    state.pointerNormY = -(gc.curY / window.innerHeight) * 2 + 1;

    // wake UI gently (throttled)
    if (now - gc.lastWakeAt > 1400) {
      gc.lastWakeAt = now;
      App.wakeUI();
    }
    if (liveStateEl.textContent !== `识别中 · ${GESTURES[gc.stable] ? GESTURES[gc.stable].name : '…'}`) {
      liveStateEl.textContent = `识别中 · ${GESTURES[gc.stable] ? GESTURES[gc.stable].name : '…'}`;
      document.body.classList.add('gc-tracking');
    }
    if (!document.body.classList.contains('gc-tracking')) document.body.classList.add('gc-tracking');

    const hover = probeDom(gc.curX, gc.curY);

    // ---- per-gesture continuous behaviour ----
    if (gc.stable === 'pinch') {
      if (gc.domSlider) {
        applySliderFromCursor(gc.domSlider, gc.curX);
        if (gc.domSlider.getAttribute('aria-label')) {
          cursorTag.textContent = `🤏 拖动 · ${gc.domSlider.getAttribute('aria-label')}`;
          cursorTag.classList.add('show');
        }
      } else if (gc.pointerDown) {
        firePointer(window, 'pointermove', gc.curX, gc.curY);
        cursorTag.textContent = '🤏 捏住拖动中…';
        cursorTag.classList.add('show');
      } else {
        cursorTag.textContent = hitTargetLabel(hover);
        cursorTag.classList.toggle('show', !!hitTargetLabel(hover));
      }
      setDomHover(null);
    } else if (gc.stable === 'open') {
      // --- orbit ---
      const dx = gc.curX - gc.palmX;
      const dy = gc.curY - gc.palmY;
      if (state.sitPovActive) {
        state.sitLookYaw = clamp(state.sitLookYaw - dx * 0.0045, -1.35, 1.35);
        state.sitLookPitch = clamp(state.sitLookPitch - dy * 0.0038, -0.15, 0.88);
      } else {
        state.yaw += dx * 0.0065;
        state.yawVel = dx * 0.0022;
        state.targetPitchOffset = clamp(state.targetPitchOffset + dy * 0.004, -0.45, 0.65);
      }
      gc.palmX = gc.curX;
      gc.palmY = gc.curY;

      // --- push / pull zoom ---
      const ratio = gc.scaleSmooth / Math.max(1e-4, gc.palmBaseScale);
      if (ratio > 1.08 || ratio < 0.92) {
        const lens = CAMERA_LENSES[state.lensIdx];
        lens.dist = clamp(gc.palmBaseDist / clamp(ratio, 0.66, 1.5), 4.8, 16.5);
        gc.palmZooming = true;
      }
      cursorTag.textContent = gc.palmZooming ? '✋ 旋转舞台 · 推近/拉远' : '✋ 旋转舞台';
      cursorTag.classList.add('show');
      setDomHover(null);
    } else if (gc.stable === 'fist') {
      // --- downward yank = cascade burst ---
      const rawY = lm[9].y;
      gc.fistTrail.push({ t: now, y: rawY });
      while (gc.fistTrail.length && now - gc.fistTrail[0].t > 420) gc.fistTrail.shift();
      const oldest = gc.fistTrail[0];
      const downTravel = rawY - oldest.y;
      if (oldest && now - oldest.t >= 120 && downTravel > 0.13 &&
          now - gc.lastCascadeAt > 2300) {
        gc.lastCascadeAt = now;
        gc.fistFired = true;
        gc.lastFistFire = now;
        gc.fistTrail.length = 0;
        squeezeCascade();
      } else if (!gc.fistFired && now - gc.fistStartT > 420) {
        gc.fistFired = true;
        gc.lastFistFire = now;
        squeezeOne();
      } else if (gc.fistFired && now - gc.lastFistFire > 1150) {
        gc.lastFistFire = now;
        squeezeOne();
      }
      cursorTag.textContent = '✊ 挤出麻薯 · 向下猛拉=十连';
      cursorTag.classList.add('show');
      setDomHover(null);
    } else if (gc.stable === 'peace') {
      const p = clamp((now - gc.holdStartT) / 550, 0, 1);
      gc.holdProgress = gc.holdConsumed ? 1 : p;
      cursorEl.style.setProperty('--gc-p', gc.holdProgress.toFixed(3));
      if (p >= 1 && !gc.holdConsumed) {
        gc.holdConsumed = true;
        cycleSpatialMode();
        cursorEl.classList.remove('holding');
      }
      cursorTag.textContent = gc.holdConsumed ? '✌️ 已切换' : `✌️ 保持… 切换空间模式`;
      cursorTag.classList.add('show');
      setDomHover(null);
    } else if (gc.stable === 'ok') {
      const p = clamp((now - gc.holdStartT) / 220, 0, 1);
      gc.holdProgress = gc.holdConsumed ? 1 : p;
      cursorEl.style.setProperty('--gc-p', gc.holdProgress.toFixed(3));
      if (p >= 1 && !gc.holdConsumed) {
        gc.holdConsumed = true;
        triggerOkWave();
        cursorEl.classList.remove('holding');
      }
      cursorTag.textContent = '👌 音浪';
      cursorTag.classList.add('show');
      setDomHover(null);
    } else {
      // point / fallback: aim + hover + DOM highlight
      setDomHover(hover.inScene ? null : hover.target);
      cursorTag.textContent = hitTargetLabel(hover);
      cursorTag.classList.toggle('show', !!hitTargetLabel(hover));
      if (hover.inScene) {
        firePointer(window, 'pointermove', gc.curX, gc.curY);
      }
    }

    // keep the cursor tag positioned away from screen edges
    const flipX = gc.curX > window.innerWidth - 170;
    const flipY = gc.curY > window.innerHeight - 70;
    cursorTag.style.left = flipX ? 'auto' : '20px';
    cursorTag.style.right = flipX ? '20px' : 'auto';
    cursorTag.style.top = flipY ? 'auto' : '16px';
    cursorTag.style.bottom = flipY ? '16px' : 'auto';
  }

  function hitTargetLabel(hover) {
    if (!hover || hover.inScene || !hover.target) return '';
    const el = hover.target;
    if (el.matches('input[type="range"]')) {
      return `🤏 捏合拖动 · ${el.getAttribute('aria-label') || '滑块'}`;
    }
    return `🤏 捏合点击 · ${tipOf(el)}`;
  }

  // -------------------------------------------------------------------------
  // Hand HUD drawing (mirrored webcam preview + skeleton)
  // -------------------------------------------------------------------------
  function drawHud(lm) {
    const w = hudCanvas.width;
    const h = hudCanvas.height;
    hudCtx.clearRect(0, 0, w, h);

    // 1. mirrored webcam frame, cover-fit
    if (video.readyState >= 2 && video.videoWidth) {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const sc = Math.max(w / vw, h / vh);
      const dw = vw * sc;
      const dh = vh * sc;
      hudCtx.save();
      hudCtx.translate(w, 0);
      hudCtx.scale(-1, 1);
      hudCtx.globalAlpha = 0.62;
      try { hudCtx.drawImage(video, (w - dw) / 2, (h - dh) / 2, dw, dh); } catch (_) {}
      hudCtx.restore();
    }

    // 2. contrast veil
    const grad = hudCtx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(8,10,20,0.22)');
    grad.addColorStop(1, 'rgba(8,10,20,0.56)');
    hudCtx.fillStyle = grad;
    hudCtx.fillRect(0, 0, w, h);

    if (!lm) return;

    const accent = (getComputedStyle(document.documentElement)
      .getPropertyValue('--accent-primary').trim()) || '#ffdf7d';
    const P = (i) => [(1 - lm[i].x) * w, lm[i].y * h];

    // 3. bones with glow
    hudCtx.save();
    hudCtx.lineCap = 'round';
    hudCtx.lineWidth = w * 0.011;
    hudCtx.strokeStyle = accent;
    hudCtx.shadowColor = accent;
    hudCtx.shadowBlur = 10;
    for (const [a, b] of HAND_BONES) {
      const p = P(a);
      const q = P(b);
      hudCtx.beginPath();
      hudCtx.moveTo(p[0], p[1]);
      hudCtx.lineTo(q[0], q[1]);
      hudCtx.stroke();
    }
    hudCtx.restore();

    // 4. joints & tips
    for (let i = 0; i < 21; i++) {
      const p = P(i);
      const isTip = TIPS.includes(i);
      hudCtx.fillStyle = isTip ? '#fffdf7' : accent;
      hudCtx.beginPath();
      hudCtx.arc(p[0], p[1], isTip ? w * 0.014 : w * 0.009, 0, Math.PI * 2);
      hudCtx.fill();
    }

    // 5. highlighted index tip (cursor) + thumb tip (pinch partner)
    const ip = P(8);
    hudCtx.strokeStyle = '#ffffff';
    hudCtx.lineWidth = w * 0.008;
    hudCtx.beginPath();
    hudCtx.arc(ip[0], ip[1], w * 0.032, 0, Math.PI * 2);
    hudCtx.stroke();

    const tp = P(4);
    hudCtx.strokeStyle = accent;
    hudCtx.lineWidth = w * 0.006;
    hudCtx.beginPath();
    hudCtx.arc(tp[0], tp[1], w * 0.022, 0, Math.PI * 2);
    hudCtx.stroke();
  }

  // -------------------------------------------------------------------------
  // MediaPipe + camera lifecycle
  // -------------------------------------------------------------------------
  function friendlyCamError(err) {
    const n = err && err.name;
    const msg = (err && err.message) || '';
    if (location.protocol === 'file:') {
      return '请双击「启动手势版.command」从 localhost 打开（file:// 无法调用摄像头）';
    }
    if (!window.isSecureContext) {
      return '手机摄像头需要 HTTPS — 请扫「手机版」二维码，用 https:// 地址打开';
    }
    if (n === 'NotAllowedError' || n === 'SecurityError') {
      return IS_TOUCH
        ? '摄像头权限被拒绝 — 在地址栏左侧菜单/网站设置里允许摄像头，或到手机设置里给浏览器开摄像头权限，再点重试'
        : '摄像头权限被拒绝 — 点地址栏左侧的摄像头/设置图标 → 允许摄像头 → 刷新页面';
    }
    if (n === 'NotFoundError' || n === 'OverconstrainedError') return '没有找到摄像头设备';
    if (n === 'NotReadableError') return '摄像头正被其他程序占用，关掉占用它的软件后再试';
    if (n === 'AbortError' || /interrupted/i.test(msg)) {
      return '摄像头启动被中断，请再点一次「重试开启手势」';
    }
    return msg || '未知错误';
  }

  async function ensureHands() {
    if (hands) return hands;
    if (typeof window.Hands !== 'function') {
      throw new Error('手势模型未加载（请确认 vendor/mediapipe-hands/hands.js 存在）');
    }
    const base = new URL('vendor/mediapipe-hands/', document.baseURI).href;
    const h = new window.Hands({ locateFile: (file) => base + file });
    await h.setOptions({
      maxNumHands: 1,
      modelComplexity: 0,
      minDetectionConfidence: 0.58,
      minTrackingConfidence: 0.5
    });
    h.onResults(onHandResults);
    hands = h;
    return h;
  }

  function pump() {
    if (!running) return;
    const now = performance.now();
    if (video.readyState >= 2 && !busy && now - lastSendAt > (IS_TOUCH ? 42 : 28)) {
      busy = true;
      lastSendAt = now;
      const p = hands && hands.send ? hands.send({ image: video }) : Promise.resolve();
      Promise.resolve(p)
        .catch((err) => { console.warn('[gesture] hands.send failed:', err); })
        .finally(() => { busy = false; });
    }
    rafId = requestAnimationFrame(pump);
  }

  function resetTracking() {
    gc.stable = 'none';
    gc.candidate = 'none';
    gc.candCount = 0;
    gc.noHandFrames = 0;
    gc.hasCursor = false;
    gc.pointerDown = false;
    gc.domSlider = null;
    gc.fistTrail.length = 0;
    gc.palmZooming = false;
    cursorEl.classList.remove('visible', 'pinching', 'holding');
    cursorEl.style.setProperty('--gc-p', '0');
    cursorTag.classList.remove('show');
    setDomHover(null);
    deckRows.forEach((r) => r.classList.remove('active'));
    hudLabel.textContent = '等待手部…';
    hudLabel.classList.add('busy');
    liveStateEl.textContent = '等待手部';
    document.body.classList.remove('gc-tracking');
    if (state.isDraggingScene) state.isDraggingScene = false;
    container.classList.remove('dragging');
  }

  async function playVideoSafely() {
    try {
      await video.play();
    } catch (err) {
      // "The play() request was interrupted by a new load request" — usually a
      // pending srcObject swap / interrupted load. Let it settle, then retry once.
      if (err && (err.name === 'AbortError' || /interrupted/i.test(err.message || ''))) {
        await new Promise((r) => setTimeout(r, 200));
        await video.play();
      } else {
        throw err;
      }
    }
  }

  async function enableGesture() {
    if (running) return true;
    if (enabling) return false;
    enabling = true;

    SoundEngine.unlockAndEnable();
    App.pulseAura();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      enabling = false;
      startPill.classList.add('gc-error');
      toast('此浏览器不支持摄像头，请换 ego lite / Edge / Chrome 打开', 2600);
      return false;
    }

    if (!window.isSecureContext) {
      enabling = false;
      startPill.classList.add('gc-error');
      startPill.querySelector('.gc-pill-title').textContent = '重试开启手势';
      toast('无法开启手势：手机摄像头需要 HTTPS — 请扫「手机版」二维码用 https:// 地址打开', 5200);
      return false;
    }

    // If the browser remembers an earlier "Block", say exactly how to undo it
    // instead of silently failing on getUserMedia. (Skipped on touch devices:
    // iOS Safari lacks permissions.query and the await would eat the user gesture.)
    if (!IS_TOUCH) {
      let permState = '';
      try {
        permState = (await navigator.permissions.query({ name: 'camera' })).state;
      } catch (_) {}
      if (permState === 'denied') {
        enabling = false;
        startPill.classList.add('gc-error');
        startPill.querySelector('.gc-pill-title').textContent = '重试开启手势';
        toast('无法开启手势：摄像头权限被拒绝 — 点地址栏左侧的摄像头/设置图标 → 允许摄像头 → 刷新页面', 5200);
        return false;
      }
    }

    startPill.disabled = true;
    startPill.querySelector('.gc-pill-title').textContent = '正在开启摄像头…';
    let localStream = null;
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: IS_TOUCH ? 480 : 640 },
          height: { ideal: IS_TOUCH ? 360 : 480 }
        },
        audio: false
      });
      stream = localStream;
      video.srcObject = localStream;
      video.muted = true;
      video.playsInline = true;
      video.hidden = false;
      await playVideoSafely();

      await ensureHands();

      running = true;
      enabling = false;
      startPill.disabled = false;
      document.body.classList.add('gc-on');
      gestureBtn.classList.add('active');
      hud.classList.add('visible');
      startPill.classList.add('gc-hidden');
      startPill.classList.remove('gc-error');
      resetTracking();
      rafId = requestAnimationFrame(pump);
      toast('🖐 手势交互已开启 · 把手放进镜头，比一个 ✋', 2400);
      return true;
    } catch (err) {
      console.warn('[gesture] enable failed:', err);
      const s = localStream || stream;
      if (s) s.getTracks().forEach((t) => t.stop());
      stream = null;
      video.srcObject = null;
      hands = null;
      running = false;
      enabling = false;
      startPill.disabled = false;
      startPill.classList.add('gc-error');
      startPill.querySelector('.gc-pill-title').textContent = '重试开启手势';
      toast('无法开启手势：' + friendlyCamError(err), 4800);
      return false;
    }
  }

  function disableGesture() {
    if (!running) return;
    // release any synthetic press before tearing down
    if (gc.pointerDown) {
      gc.pointerDown = false;
      firePointer(window, 'pointerup', gc.curX, gc.curY);
    }
    running = false;
    cancelAnimationFrame(rafId);
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    video.srcObject = null;
    document.body.classList.remove('gc-on');
    gestureBtn.classList.remove('active');
    hud.classList.remove('visible');
    startPill.classList.remove('gc-hidden');
    startPill.querySelector('.gc-pill-title').textContent = '开启手势交互';
    resetTracking();
  }

  function toggleGesture() {
    if (running) disableGesture();
    else enableGesture();
  }

  // -------------------------------------------------------------------------
  // Wiring
  // -------------------------------------------------------------------------
  if (gestureBtn) {
    gestureBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleGesture();
    });
  }
  startPill.addEventListener('click', (e) => {
    e.stopPropagation();
    enableGesture();
  });

  window.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (e.key === 'g' || e.key === 'G') {
      e.preventDefault();
      toggleGesture();
    }
  });

  // Pause hand inference when the tab is hidden; camera stream stays alive.
  document.addEventListener('visibilitychange', () => {
    if (!running) return;
    if (document.hidden) {
      cancelAnimationFrame(rafId);
    } else {
      rafId = requestAnimationFrame(pump);
    }
  });

  window.addEventListener('beforeunload', () => {
    if (stream) stream.getTracks().forEach((t) => t.stop());
  });

  // Debug / demo hooks (used by automated verification & keyboard-free demos)
  window.MochiGesture = {
    enable: enableGesture,
    disable: disableGesture,
    toggle: toggleGesture,
    isRunning: () => running,
    state: () => ({
      running, stable: gc.stable, candidate: gc.candidate,
      curX: gc.curX, curY: gc.curY, scale: gc.scaleSmooth,
      fingerGesture: gc.stable
    }),
    classify: (lm) => classify(lm, gc.videoAspect),
    // Synthetic landmark injection (used by tools/selftest.html; no camera needed)
    __feed: (lm) => onHandResults({ multiHandLandmarks: [lm] }),
    __noHand: () => onHandResults({ multiHandLandmarks: [] }),
    sim: (key) => {
      if (key === 'fist') squeezeOne();
      else if (key === 'cascade') squeezeCascade();
      else if (key === 'peace') cycleSpatialMode();
      else if (key === 'ok') triggerOkWave();
      else if (key === 'breeze') { App.triggerBreezeSway(); toast('🌬 微风轻拂'); }
      else if (key === 'palette') {
        App.applyHautePalette((state.auroraIdx + 1) % App.HAUTE_PALETTES.length, false);
        toast('🎨 切换配色');
      } else if (key === 'gather') { App.setGatherParty(!state.gatherActive); }
      else return false;
      return true;
    }
  };

  // -------------------------------------------------------------------------
  // PWA: installable + offline (service worker precaches app & MediaPipe model)
  // -------------------------------------------------------------------------
  const PWA_STANDALONE =
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    window.navigator.standalone === true;

  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch((err) => {
        console.warn('[pwa] service worker registration failed:', err);
      });
    });
  }

  // Nudge phone visitors to install the PWA (home-screen app runs standalone
  // and offline, independent of any computer).
  if (IS_TOUCH && !PWA_STANDALONE) {
    setTimeout(() => {
      toast('📲 点浏览器「分享 / 菜单」→ 添加到主屏幕，可全屏独立运行、离线也能用', 5600);
    }, 1800);
  }
})();
