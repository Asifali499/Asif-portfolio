/* Interactive VRM AI Companion renderer.
 * Keeps the public Avatar API used by app.js and adds:
 *  1. Smooth full-viewport dragging & home-stage docking
 *  2. Cursor/hover eye + head tracking & shy click/touch reaction (with cheek blush)
 *  3. Chatbox focus & typing curiosity reactions
 *  4. Message sent nod, AI thinking pose, and natural talking gestures + smooth lip-sync
 *  5. Organic breathing, blinking, weight-shift idle motion, and relaxed hand poses
 */
(() => {
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const lerp = (a, b, amount) => a + (b - a) * amount;
  const smoothFactor = (dt, speed) => 1 - Math.exp(-dt * speed);

  function distPointToSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-4) return Math.hypot(px - ax, py - ay);
    const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
    return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
  }

  function createBlushTexture(THREE) {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createRadialGradient(64, 64, 4, 64, 64, 60);
    grad.addColorStop(0, 'rgba(255, 105, 135, 0.85)');
    grad.addColorStop(0.45, 'rgba(255, 118, 148, 0.45)');
    grad.addColorStop(1, 'rgba(255, 130, 160, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  class Avatar {
    constructor(container) {
      this.container = container;
      this.container.innerHTML = '';

      // Full-viewport overlay layer so the character can be dragged anywhere on the page
      this.layer = document.createElement('div');
      this.layer.className = 'vrm-stage-layer';
      this.layer.innerHTML = '<div class="vrm-loading">Loading 3D assistant…</div>';
      document.body.appendChild(this.layer);
      this.loading = this.layer.querySelector('.vrm-loading');

      // Public state
      this.talkState = null;
      this.thinking = false;
      this.listening = false;
      this.onState = null;
      this.onPositionChange = null;

      // Interaction & behavior states
      this.chatTargetEl = null;
      this.chatFocused = false;
      this.typingUntil = 0;
      this.nodUntil = 0;
      this.nodStart = 0;
      this.shyUntil = 0;
      this.shyStart = 0;
      this.shySide = 1;
      this.gestureCue = null;
      this.gestureCueUntil = 0;
      this.gestureCueStart = 0;

      // Smooth blended weights
      this.weights = {
        hover: 0,
        shy: 0,
        chatFocus: 0,
        typing: 0,
        thinking: 0,
        talking: 0,
        listening: 0,
        nod: 0,
        drag: 0,
      };
      this.vowelWeights = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

      // Pointer & drag state
      this.pointer = {
        x: window.innerWidth * 0.5,
        y: window.innerHeight * 0.4,
        active: false,
        lastMovedAt: 0,
      };
      this.hovering = false;
      this.dragging = false;
      this.dragMoved = false;
      this.pointerDownOnAvatar = false;
      this.activePointerId = null;
      this.dragStart = { x: 0, y: 0, posX: 0, posY: 0 };
      this.hasCustomPos = false;
      this.screenPos = { x: window.innerWidth * 0.25, y: window.innerHeight * 0.6 };
      this.targetScreenPos = { x: this.screenPos.x, y: this.screenPos.y };
      this.dragVelocity = { x: 0, y: 0 };
      this.look = { x: 0, y: 0 };
      this.headScreen = { x: this.screenPos.x, y: this.screenPos.y - 120, valid: false };
      this.hitCapsules = null;

      // Timing
      this.last = performance.now();
      this.started = this.last;
      this.blinkAt = 1.6;
      this.blinkStart = -1;
      this.doubleBlinkQueued = false;
      this.stopped = false;

      // 3D objects
      this.vrm = null;
      this.characterRoot = null;
      this.bones = {};
      this.blushSprites = [];
      this._boundEvents = false;

      this._frame = this._frame.bind(this);
      this._bindGlobalEvents();
      this._load();
    }

    _emit(state) {
      if (this.onState) this.onState(state);
    }

    _emitPositionState() {
      if (this.onPositionChange) this.onPositionChange(this.hasCustomPos);
    }

    // --------------------------------------------------------- Public API ---
    setChatTargetEl(el) {
      this.chatTargetEl = el || null;
    }

    setChatFocus(focused) {
      this.chatFocused = Boolean(focused);
    }

    notifyTyping() {
      this.typingUntil = performance.now() + 1650;
    }

    notifyMessageSent() {
      const now = performance.now();
      this.nodStart = now;
      this.nodUntil = now + 780;
    }

    triggerShy() {
      const now = performance.now();
      this.shyStart = now;
      this.shyUntil = now + 2500;
      this.shySide = Math.random() < 0.5 ? -1 : 1;
    }

    resetPosition() {
      this.hasCustomPos = false;
      const home = this._getHomeScreenPos();
      this.targetScreenPos.x = home.x;
      this.targetScreenPos.y = home.y;
      this._emitPositionState();
    }

    talk(text, opts = {}) {
      const clean = (text || '').replace(/\s+/g, ' ').trim();
      if (!clean) return;
      const now = performance.now();
      const auto = opts.auto !== false;
      this.talkState = {
        text: clean.toLowerCase(),
        auto,
        cps: opts.cps || (auto ? 18 : 14),
        anchor: 0,
        at: now,
        end: clean.length + 2,
      };
      if (opts.gesture) this.gesture(opts.gesture);
      this.thinking = false;
      this._emit('speaking');
    }

    syncChar(index) {
      if (this.talkState) {
        this.talkState.anchor = index;
        this.talkState.at = performance.now();
      }
    }

    stopTalking() {
      this.talkState = null;
      this._emit(this.thinking ? 'thinking' : this.listening ? 'listening' : 'idle');
    }

    setThinking(on) {
      this.thinking = Boolean(on);
      if (on) {
        this.talkState = null;
        this._emit('thinking');
      } else if (!this.talkState) {
        this._emit(this.listening ? 'listening' : 'idle');
      }
    }

    setListening(on) {
      this.listening = Boolean(on);
      if (!this.talkState && !this.thinking) {
        this._emit(on ? 'listening' : 'idle');
      }
    }

    gesture(name) {
      if (!name) return;
      const now = performance.now();
      this.gestureCue = String(name).toLowerCase();
      this.gestureCueStart = now;
      this.gestureCueUntil = now + (this.gestureCue === 'wave' ? 2300 : 1900);
    }

    // --------------------------------------------------- Pointer & Dragging ---
    _isInteractiveUI(target) {
      if (!target || !(target instanceof Element)) return false;
      return Boolean(target.closest('input, textarea, select, button, a, .stage-actions'));
    }

    _isPointOnAvatar(x, y) {
      if (!this.hitCapsules) return false;
      const c = this.hitCapsules;
      if (Math.hypot(x - c.head.x, y - c.head.y) <= c.head.r) return true;
      if (distPointToSegment(x, y, c.torso.ax, c.torso.ay, c.torso.bx, c.torso.by) <= c.torso.r) return true;
      if (distPointToSegment(x, y, c.leftArm.ax, c.leftArm.ay, c.leftArm.bx, c.leftArm.by) <= c.leftArm.r) return true;
      if (distPointToSegment(x, y, c.rightArm.ax, c.rightArm.ay, c.rightArm.bx, c.rightArm.by) <= c.rightArm.r) return true;
      if (distPointToSegment(x, y, c.legs.ax, c.legs.ay, c.legs.bx, c.legs.by) <= c.legs.r) return true;
      return false;
    }

    _clampScreenPos(x, y) {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const padX = Math.min(90, w * 0.14);
      const minY = Math.min(130, h * 0.22);
      const maxY = h - 24;
      return {
        x: clamp(x, padX, Math.max(padX, w - padX)),
        y: clamp(y, minY, Math.max(minY, maxY)),
      };
    }

    _bindGlobalEvents() {
      if (this._boundEvents) return;
      this._boundEvents = true;

      this._onPointerMove = (e) => {
        this.pointer.x = e.clientX;
        this.pointer.y = e.clientY;
        this.pointer.active = true;
        this.pointer.lastMovedAt = performance.now();

        if (this.pointerDownOnAvatar && e.pointerId === this.activePointerId) {
          const dx = e.clientX - this.dragStart.x;
          const dy = e.clientY - this.dragStart.y;
          if (!this.dragMoved && Math.hypot(dx, dy) > 6) {
            this.dragMoved = true;
            this.dragging = true;
            this.hasCustomPos = true;
            this._emitPositionState();
            document.body.classList.add('vrm-dragging');
            document.body.classList.remove('vrm-hover');
          }
          if (this.dragging) {
            const clamped = this._clampScreenPos(this.dragStart.posX + dx, this.dragStart.posY + dy);
            this.targetScreenPos.x = clamped.x;
            this.targetScreenPos.y = clamped.y;
          }
          return;
        }

        const overUI = this._isInteractiveUI(e.target);
        const onChar = !overUI && this._isPointOnAvatar(e.clientX, e.clientY);
        this.hovering = onChar;
        document.body.classList.toggle('vrm-hover', onChar && !this.dragging);
      };

      this._onPointerDown = (e) => {
        if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
        this.pointer.x = e.clientX;
        this.pointer.y = e.clientY;
        this.pointer.active = true;
        this.pointer.lastMovedAt = performance.now();

        if (this._isInteractiveUI(e.target)) return;
        if (!this._isPointOnAvatar(e.clientX, e.clientY)) return;

        this.pointerDownOnAvatar = true;
        this.activePointerId = e.pointerId;
        this.dragMoved = false;
        this.dragStart = {
          x: e.clientX,
          y: e.clientY,
          posX: this.targetScreenPos.x,
          posY: this.targetScreenPos.y,
        };
        if (e.pointerType === 'touch') {
          this.hovering = true;
        }
      };

      this._onPointerUp = (e) => {
        if (!this.pointerDownOnAvatar || e.pointerId !== this.activePointerId) return;
        const wasDragged = this.dragMoved;
        this.pointerDownOnAvatar = false;
        this.dragging = false;
        this.activePointerId = null;
        document.body.classList.remove('vrm-dragging');

        if (!wasDragged) {
          this.triggerShy();
        }
        const overUI = this._isInteractiveUI(e.target);
        const onChar = !overUI && this._isPointOnAvatar(e.clientX, e.clientY);
        this.hovering = e.pointerType === 'mouse' ? onChar : false;
        document.body.classList.toggle('vrm-hover', this.hovering);
      };

      this._onPointerLeaveWindow = () => {
        if (!this.dragging) {
          this.pointer.active = false;
          this.hovering = false;
          document.body.classList.remove('vrm-hover');
        }
      };

      window.addEventListener('pointermove', this._onPointerMove, { passive: true });
      window.addEventListener('pointerdown', this._onPointerDown, { passive: true });
      window.addEventListener('pointerup', this._onPointerUp, { passive: true });
      window.addEventListener('pointercancel', this._onPointerUp, { passive: true });
      window.addEventListener('blur', this._onPointerLeaveWindow);
      document.addEventListener('mouseleave', this._onPointerLeaveWindow);
    }

    // --------------------------------------------------- Layout & Framing ---
    _getHomeScreenPos() {
      const rect = this.container.getBoundingClientRect();
      if (!rect.width || !rect.height) {
        return { x: window.innerWidth * 0.24, y: window.innerHeight * 0.64 };
      }
      // Anchor at center-mass (~pelvis/waist) so full upper body + skirt sit nicely in stage
      const compact = window.innerWidth <= 820;
      return {
        x: rect.left + rect.width * 0.5,
        y: rect.top + rect.height * (compact ? 0.52 : 0.62),
      };
    }

    _getCharacterScale() {
      const rect = this.container.getBoundingClientRect();
      const stageH = rect.height || window.innerHeight * 0.75;
      const stageW = rect.width || window.innerWidth * 0.44;
      const compact = window.innerWidth <= 820;
      const byH = clamp(stageH / (compact ? 680 : 550), 0.36, 1.32);
      const byW = clamp(stageW / 320, 0.42, 1.28);
      return Math.min(byH, byW);
    }

    _syncWorldPlacement(dt) {
      if (!this.characterRoot || !this.camera) return;

      if (!this.hasCustomPos) {
        const home = this._getHomeScreenPos();
        this.targetScreenPos.x = home.x;
        this.targetScreenPos.y = home.y;
      } else {
        const clamped = this._clampScreenPos(this.targetScreenPos.x, this.targetScreenPos.y);
        this.targetScreenPos.x = clamped.x;
        this.targetScreenPos.y = clamped.y;
      }

      const prevX = this.screenPos.x;
      const prevY = this.screenPos.y;
      const follow = smoothFactor(dt, this.dragging ? 20 : 12);
      this.screenPos.x = lerp(this.screenPos.x, this.targetScreenPos.x, follow);
      this.screenPos.y = lerp(this.screenPos.y, this.targetScreenPos.y, follow);

      const vx = dt > 1e-4 ? (this.screenPos.x - prevX) / dt : 0;
      const vy = dt > 1e-4 ? (this.screenPos.y - prevY) / dt : 0;
      const vSmooth = smoothFactor(dt, 14);
      this.dragVelocity.x = lerp(this.dragVelocity.x, vx, vSmooth);
      this.dragVelocity.y = lerp(this.dragVelocity.y, vy, vSmooth);

      const scale = this._getCharacterScale();
      this.characterRoot.scale.setScalar(scale);

      const w = Math.max(1, window.innerWidth);
      const h = Math.max(1, window.innerHeight);
      const dist = this.camera.position.z;
      const worldH = 2 * dist * Math.tan(this.THREE.MathUtils.degToRad(this.camera.fov * 0.5));
      const worldW = worldH * (w / h);

      const wx = ((this.screenPos.x / w) - 0.5) * worldW;
      const wy = this.camera.position.y + (0.5 - (this.screenPos.y / h)) * worldH;

      // Offset local VRM origin (feet at y=0) down by ~0.92 * scale so screenPos aligns with waist/chest center
      this.characterRoot.position.set(wx, wy - 0.92 * scale, 0);

      // Subtle aerodynamic lean while dragging so movement feels elastic and alive
      const dragLeanZ = clamp(-this.dragVelocity.x * 0.00014, -0.15, 0.15);
      const dragLeanX = clamp(this.dragVelocity.y * 0.00008, -0.08, 0.08);
      // Slight gentle yaw toward center of camera so side-screen perspectives stay flattering
      const perspectiveYaw = clamp(-wx * 0.06, -0.18, 0.18);
      this.characterRoot.rotation.set(dragLeanX, perspectiveYaw, dragLeanZ);
    }

    // -------------------------------------------------------- VRM Loading ---
    async _load() {
      try {
        const THREE = await import('three');
        const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
        const { VRMLoaderPlugin, VRMUtils } = await import('@pixiv/three-vrm');
        if (this.stopped) return;
        this.THREE = THREE;

        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(26, window.innerWidth / Math.max(1, window.innerHeight), 0.1, 30);
        this.camera.position.set(0, 1.05, 4.1);
        this.camera.lookAt(0, 1.05, 0);

        this.renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.layer.prepend(this.renderer.domElement);

        this.scene.add(new THREE.HemisphereLight(0xefe9ff, 0x241c4d, 2.35));
        const key = new THREE.DirectionalLight(0xffffff, 2.15);
        key.position.set(1.2, 2.4, 3.2);
        this.scene.add(key);
        const fill = new THREE.DirectionalLight(0xa392ff, 0.85);
        fill.position.set(-2.2, 1.1, 1.2);
        this.scene.add(fill);
        const rim = new THREE.DirectionalLight(0xffb5d8, 0.55);
        rim.position.set(0.5, 1.8, -2.5);
        this.scene.add(rim);

        this.characterRoot = new THREE.Group();
        this.scene.add(this.characterRoot);

        this.lookTarget = new THREE.Object3D();
        this.scene.add(this.lookTarget);

        this.resize = () => {
          const w = window.innerWidth;
          const h = window.innerHeight;
          if (!w || !h) return;
          this.camera.aspect = w / h;
          this.camera.updateProjectionMatrix();
          this.renderer.setSize(w, h, false);
        };
        window.addEventListener('resize', this.resize);
        this.resize();

        const home = this._getHomeScreenPos();
        this.screenPos = { ...home };
        this.targetScreenPos = { ...home };

        const loader = new GLTFLoader();
        loader.register((parser) => new VRMLoaderPlugin(parser));
        loader.load(
          'models/jarvis-girl.vrm',
          (gltf) => {
            if (this.stopped) return;
            const vrm = gltf.userData.vrm;
            if (!vrm) throw new Error('This file does not contain a VRM model.');
            if (vrm.meta?.metaVersion === '0') VRMUtils.rotateVRM0(vrm);
            VRMUtils.removeUnnecessaryVertices(gltf.scene);
            VRMUtils.combineSkeletons(gltf.scene);
            VRMUtils.combineMorphs(vrm);
            vrm.scene.traverse((obj) => {
              obj.frustumCulled = false;
            });

            vrm.scene.position.set(0, 0, 0);
            this.characterRoot.add(vrm.scene);
            this.vrm = vrm;
            if (vrm.lookAt) vrm.lookAt.target = this.lookTarget;

            const boneNames = [
              'hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
              'leftShoulder', 'leftUpperArm', 'leftLowerArm', 'leftHand',
              'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand',
              'leftUpperLeg', 'leftLowerLeg', 'leftFoot',
              'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
              'leftThumbProximal', 'leftIndexProximal', 'leftMiddleProximal', 'leftRingProximal', 'leftLittleProximal',
              'rightThumbProximal', 'rightIndexProximal', 'rightMiddleProximal', 'rightRingProximal', 'rightLittleProximal',
            ];
            for (const name of boneNames) {
              const node = vrm.humanoid?.getNormalizedBoneNode(name);
              if (node) {
                this.bones[name] = {
                  node,
                  basePos: node.position.clone(),
                };
              }
            }

            // Attach subtle procedural cheek blush sprites onto the head bone
            this._initBlushSprites();

            this._syncWorldPlacement(0.016);
            this.loading.remove();
            requestAnimationFrame(this._frame);
          },
          undefined,
          () => {
            this.loading.textContent = 'Could not load the 3D model.';
          }
        );
      } catch (error) {
        console.error(error);
        this.loading.textContent = '3D rendering is unavailable in this browser.';
      }
    }

    _initBlushSprites() {
      const headBone = this.bones.head?.node;
      if (!headBone) return;
      const tex = createBlushTexture(this.THREE);
      for (const side of [-1, 1]) {
        const mat = new this.THREE.SpriteMaterial({
          map: tex,
          transparent: true,
          opacity: 0,
          depthWrite: false,
          depthTest: true,
        });
        const sprite = new this.THREE.Sprite(mat);
        // Positioned over left/right cheeks in normalized head space (+Z is face forward)
        sprite.position.set(side * 0.048, 0.042, 0.092);
        sprite.scale.set(0.046, 0.028, 1);
        headBone.add(sprite);
        this.blushSprites.push(sprite);
      }
    }

    _setExpression(name, value) {
      if (this.vrm?.expressionManager) {
        this.vrm.expressionManager.setValue(name, clamp(value, 0, 1));
      }
    }

    // --------------------------------------------------- Screen Projections ---
    _projectBone(name, offsetY = 0) {
      const entry = this.bones[name];
      if (!entry) return null;
      const v = new this.THREE.Vector3();
      entry.node.getWorldPosition(v);
      v.y += offsetY;
      v.project(this.camera);
      return {
        x: (v.x * 0.5 + 0.5) * window.innerWidth,
        y: (-v.y * 0.5 + 0.5) * window.innerHeight,
      };
    }

    _updateHitGeometry() {
      const head = this._projectBone('head', 0.08);
      const neck = this._projectBone('neck', 0);
      const hips = this._projectBone('hips', 0);
      const lHand = this._projectBone('leftHand', 0) || this._projectBone('leftLowerArm', 0);
      const rHand = this._projectBone('rightHand', 0) || this._projectBone('rightLowerArm', 0);
      const lShoulder = this._projectBone('leftUpperArm', 0);
      const rShoulder = this._projectBone('rightUpperArm', 0);
      const lFoot = this._projectBone('leftFoot', 0) || hips;
      const rFoot = this._projectBone('rightFoot', 0) || hips;

      if (!head || !hips) return;
      this.headScreen = { x: head.x, y: head.y, valid: true };

      const torsoH = Math.max(80, Math.abs(hips.y - head.y));
      const feetY = Math.max(hips.y + torsoH * 0.5, ((lFoot?.y || hips.y) + (rFoot?.y || hips.y)) * 0.5);

      this.hitCapsules = {
        head: { x: head.x, y: head.y - torsoH * 0.04, r: torsoH * 0.36 },
        torso: {
          ax: neck ? neck.x : head.x,
          ay: neck ? neck.y : head.y + torsoH * 0.25,
          bx: hips.x,
          by: hips.y,
          r: torsoH * 0.34,
        },
        leftArm: {
          ax: lShoulder ? lShoulder.x : head.x,
          ay: lShoulder ? lShoulder.y : head.y + torsoH * 0.3,
          bx: lHand ? lHand.x : head.x + torsoH * 0.3,
          by: lHand ? lHand.y : hips.y,
          r: torsoH * 0.18,
        },
        rightArm: {
          ax: rShoulder ? rShoulder.x : head.x,
          ay: rShoulder ? rShoulder.y : head.y + torsoH * 0.3,
          bx: rHand ? rHand.x : head.x - torsoH * 0.3,
          by: rHand ? rHand.y : hips.y,
          r: torsoH * 0.18,
        },
        legs: {
          ax: hips.x,
          ay: hips.y,
          bx: hips.x,
          by: feetY,
          r: torsoH * 0.32,
        },
      };
    }

    // --------------------------------------------------- Pose Helpers ---
    _setBoneEuler(name, rx, ry, rz) {
      const entry = this.bones[name];
      if (!entry) return;
      entry.node.rotation.set(rx, ry, rz, 'YXZ');
    }

    _updateProceduralPose(now, dt, t) {
      const w = this.weights;
      const typingActive = now < this.typingUntil;
      const shyActive = now < this.shyUntil;
      const nodActive = now < this.nodUntil;
      const cueActive = now < this.gestureCueUntil;

      // Smoothly update behavior blend weights
      w.hover = lerp(w.hover, this.hovering ? 1 : 0, smoothFactor(dt, 8));
      w.shy = lerp(w.shy, shyActive ? 1 : 0, smoothFactor(dt, shyActive ? 14 : 4.5));
      w.chatFocus = lerp(w.chatFocus, this.chatFocused ? 1 : 0, smoothFactor(dt, 7));
      w.typing = lerp(w.typing, typingActive ? 1 : 0, smoothFactor(dt, typingActive ? 9 : 4));
      w.thinking = lerp(w.thinking, this.thinking ? 1 : 0, smoothFactor(dt, 6));
      w.talking = lerp(w.talking, this.talkState ? 1 : 0, smoothFactor(dt, 9));
      w.listening = lerp(w.listening, this.listening ? 1 : 0, smoothFactor(dt, 7));
      w.nod = lerp(w.nod, nodActive ? 1 : 0, smoothFactor(dt, 18));
      w.drag = lerp(w.drag, this.dragging ? 1 : 0, smoothFactor(dt, 12));

      // Shy envelope: quick rise, holds gracefully, eases out
      let shyEnv = 0;
      if (shyActive) {
        const elapsed = (now - this.shyStart) / 1000;
        const total = (this.shyUntil - this.shyStart) / 1000;
        const fadeIn = clamp(elapsed / 0.22, 0, 1);
        const fadeOut = clamp((total - elapsed) / 0.65, 0, 1);
        shyEnv = Math.sin(Math.min(fadeIn, fadeOut) * Math.PI * 0.5);
      }
      const shy = Math.max(w.shy * 0.85, shyEnv) * (shyActive ? 1 : w.shy);

      // Nod envelope (2 gentle dips)
      let nodAngle = 0;
      if (nodActive || w.nod > 0.02) {
        const elapsed = (now - this.nodStart) / 1000;
        const nodWave = Math.sin(clamp(elapsed / 0.75, 0, 1) * Math.PI * 3);
        nodAngle = Math.max(0, nodWave) * 0.22 * w.nod;
      }

      // 1. Idle breathing & subtle weight shift
      const breath = Math.sin(t * 1.75);
      const breathSlow = Math.sin(t * 0.85);
      const weightShift = Math.sin(t * 0.55) * 0.014;
      const idleSway = Math.sin(t * 0.65) * 0.025;

      // Hips: subtle natural weight shift
      if (this.bones.hips) {
        this.bones.hips.node.position.set(
          this.bones.hips.basePos.x + weightShift,
          this.bones.hips.basePos.y + breath * 0.004 - shy * 0.015,
          this.bones.hips.basePos.z
        );
        this._setBoneEuler(
          'hips',
          0.02 * w.typing + 0.02 * w.chatFocus,
          idleSway * 0.8 - shy * this.shySide * 0.08,
          weightShift * 1.4
        );
      }

      // Compute directional lean toward chatbox when focused / typing (idle listening/curious)
      const chatAttentive = Math.max(w.chatFocus * (1 - Math.max(w.talking, w.thinking)), w.typing);
      let chatYaw = 0;
      if (chatAttentive > 0.02 && this.chatTargetEl && this.headScreen.valid) {
        const rect = this.chatTargetEl.getBoundingClientRect();
        const cx = rect.left + rect.width * 0.45;
        chatYaw = clamp((cx - this.headScreen.x) / Math.max(250, window.innerWidth * 0.5), -0.35, 0.35);
      }

      // Spine / Chest / UpperChest: breathing + curious forward lean + shy curl
      const forwardLean = chatAttentive * 0.065 + w.typing * 0.055 + shy * 0.07 - w.thinking * 0.02;
      const chestBreath = breath * 0.022;
      this._setBoneEuler(
        'spine',
        forwardLean * 0.55 + chestBreath * 0.35 + nodAngle * 0.15,
        chatYaw * 0.25 * chatAttentive - idleSway * 0.5,
        -weightShift * 0.9 + w.thinking * 0.03
      );
      this._setBoneEuler(
        'chest',
        forwardLean * 0.45 + chestBreath * 0.65 + nodAngle * 0.18,
        chatYaw * 0.22 * chatAttentive,
        w.typing * 0.03 * Math.sin(t * 1.8) + w.thinking * 0.035
      );
      this._setBoneEuler(
        'upperChest',
        chestBreath * 0.45 + w.hover * -0.02 + shy * 0.05,
        chatYaw * 0.18 * chatAttentive + this.look.x * 0.08,
        0
      );

      // 2. Gaze / Look Target Priority:
      //    (a) Shy -> look bashfully down & slightly away
      //    (b) Chatbox Focus / Typing -> look intently toward chat input box
      //    (c) Pointer / Hover -> follow cursor relative to her head's live screen position
      //    (d) Idle -> gentle organic eye drift
      let desiredLookX = Math.sin(t * 0.42) * 0.12;
      let desiredLookY = Math.cos(t * 0.31) * 0.05;

      const pointerFresh = this.pointer.active && (now - this.pointer.lastMovedAt < 5000 || this.hovering);
      if (pointerFresh && this.headScreen.valid) {
        const dx = (this.pointer.x - this.headScreen.x) / Math.max(240, window.innerWidth * 0.36);
        const dy = -(this.pointer.y - this.headScreen.y) / Math.max(190, window.innerHeight * 0.36);
        desiredLookX = clamp(dx, -1, 1);
        desiredLookY = clamp(dy, -0.85, 0.85);
      }

      // Blend chatbox target when focused / typing
      const chatLookWeight = chatAttentive;
      if (chatLookWeight > 0.02 && this.chatTargetEl && this.headScreen.valid) {
        const rect = this.chatTargetEl.getBoundingClientRect();
        const typingScan = w.typing * Math.sin(t * 2.2) * 35;
        const tx = rect.left + rect.width * 0.38 + typingScan;
        const ty = rect.top + rect.height * 0.5;
        const cdx = clamp((tx - this.headScreen.x) / Math.max(240, window.innerWidth * 0.38), -1, 1);
        const cdy = clamp(-(ty - this.headScreen.y) / Math.max(190, window.innerHeight * 0.38), -0.85, 0.85);
        desiredLookX = lerp(desiredLookX, cdx, chatLookWeight);
        desiredLookY = lerp(desiredLookY, cdy, chatLookWeight);
      }

      // Blend thinking upward/aside glance
      if (w.thinking > 0.02) {
        desiredLookX = lerp(desiredLookX, 0.28 + Math.sin(t * 0.9) * 0.08, w.thinking * 0.8);
        desiredLookY = lerp(desiredLookY, 0.22 + Math.cos(t * 0.7) * 0.05, w.thinking * 0.8);
      }

      // Blend shy bashful downward glance
      if (shy > 0.02) {
        desiredLookX = lerp(desiredLookX, this.shySide * 0.35, shy * 0.92);
        desiredLookY = lerp(desiredLookY, -0.62, shy * 0.95);
      }

      const lookSpeed = this.hovering || shy > 0.1 ? 11 : 7;
      this.look.x = lerp(this.look.x, desiredLookX, smoothFactor(dt, lookSpeed));
      this.look.y = lerp(this.look.y, desiredLookY, smoothFactor(dt, lookSpeed));

      // Place world lookTarget in front of her head so vrm.lookAt tracks naturally anywhere on screen
      if (this.bones.head) {
        const headWorld = new this.THREE.Vector3();
        this.bones.head.node.getWorldPosition(headWorld);
        this.lookTarget.position.set(
          headWorld.x + this.look.x * 1.45,
          headWorld.y + this.look.y * 0.95,
          headWorld.z + 2.0
        );
      }

      // 3. Neck & Head rotations (VRM1.0: +X = pitch down, +Y = turn left, +Z = tilt right)
      const talkHeadBob = w.talking * Math.sin(t * 5.2) * 0.035;
      const talkHeadSway = w.talking * Math.sin(t * 2.1) * 0.045;
      const curiousTilt = w.typing * 0.16 + chatAttentive * 0.06 + w.listening * 0.08;
      const thinkTilt = w.thinking * -0.14;
      const shyPitchDown = shy * 0.34;
      const shyYaw = shy * this.shySide * 0.16;
      const shyTilt = shy * -this.shySide * 0.24;

      const headPitch = clamp(-this.look.y * 0.26, -0.28, 0.28) + shyPitchDown + nodAngle + talkHeadBob - w.thinking * 0.08;
      const headYaw = clamp(this.look.x * 0.36, -0.45, 0.45) + shyYaw + talkHeadSway * 0.6;
      const headRoll = Math.sin(t * 0.72) * 0.022 + this.look.x * 0.04 + curiousTilt + thinkTilt + shyTilt + talkHeadSway * 0.5;

      this._setBoneEuler('neck', headPitch * 0.35, headYaw * 0.35, headRoll * 0.25);
      this._setBoneEuler('head', headPitch * 0.65, headYaw * 0.65, headRoll * 0.75);

      // 4. Arms, Elbows & Hands Procedural Pose Mixer
      // Normalized VRM1.0 axes (Left limb = +X, Right limb = -X, Forward = +Z, Up = +Y):
      //   Left arm:  z < 0 lowers, y < 0 swings forward, lowerArm.y < 0 bends elbow forward
      //   Right arm: z > 0 lowers, y > 0 swings forward, lowerArm.y > 0 bends elbow forward
      let lUpper = { x: 0.05 + breath * 0.015, y: -0.06, z: -1.18 + breath * 0.015 };
      let rUpper = { x: 0.05 + breath * 0.015, y: 0.06, z: 1.18 - breath * 0.015 };
      let lLower = { x: 0, y: -0.24 - breathSlow * 0.03, z: -0.03 };
      let rLower = { x: 0, y: 0.24 + breathSlow * 0.03, z: 0.03 };
      let lHand = { x: 0.04, y: -0.04, z: -0.05 };
      let rHand = { x: 0.04, y: 0.04, z: 0.05 };

      // (a) Chat Focus & Typing Curious Pose (attentive forward lean, soft forward hands)
      const curious = Math.max(chatAttentive * 0.35, w.typing);
      if (curious > 0.01) {
        rUpper.x = lerp(rUpper.x, 0.15, curious);
        rUpper.y = lerp(rUpper.y, 0.34, curious);
        rUpper.z = lerp(rUpper.z, 1.04, curious);
        rLower.y = lerp(rLower.y, 1.08 + Math.sin(t * 2.0) * 0.05, curious);
        rHand.x = lerp(rHand.x, 0.12, curious);
        rHand.y = lerp(rHand.y, 0.08, curious);
        rHand.z = lerp(rHand.z, 0.08, curious);

        lUpper.x = lerp(lUpper.x, 0.08, curious);
        lUpper.y = lerp(lUpper.y, -0.18, curious);
        lUpper.z = lerp(lUpper.z, -1.08, curious);
        lLower.y = lerp(lLower.y, -0.58, curious);
      }

      // (b) Thinking Pose (right hand raised near chin, left arm gently folded across waist)
      if (w.thinking > 0.01) {
        const ponder = Math.sin(t * 1.4) * 0.04;
        rUpper.x = lerp(rUpper.x, -0.82, w.thinking);
        rUpper.y = lerp(rUpper.y, 0.48, w.thinking);
        rUpper.z = lerp(rUpper.z, 0.78, w.thinking);
        rLower.y = lerp(rLower.y, 1.78 + ponder, w.thinking);
        rLower.z = lerp(rLower.z, 0.08, w.thinking);
        rHand.x = lerp(rHand.x, 0.14, w.thinking);
        rHand.y = lerp(rHand.y, -0.05, w.thinking);
        rHand.z = lerp(rHand.z, 0.08, w.thinking);

        lUpper.x = lerp(lUpper.x, 0.08, w.thinking);
        lUpper.y = lerp(lUpper.y, -0.36, w.thinking);
        lUpper.z = lerp(lUpper.z, -1.06, w.thinking);
        lLower.y = lerp(lLower.y, -1.12, w.thinking);
      }

      // (c) Talking Gestures + Explicit Cues (all forward in front of torso, zero clipping)
      if (w.talking > 0.01) {
        const g1 = Math.sin(t * 3.1);
        const g2 = Math.cos(t * 2.3);
        lUpper.x = lerp(lUpper.x, 0.18 + g2 * 0.06, w.talking);
        lUpper.y = lerp(lUpper.y, -0.26 + g1 * 0.08, w.talking);
        lUpper.z = lerp(lUpper.z, -1.02 + g1 * 0.06, w.talking);
        lLower.y = lerp(lLower.y, -0.82 + g2 * 0.18, w.talking);
        lHand.x = lerp(lHand.x, 0.22 + g1 * 0.12, w.talking);
        lHand.y = lerp(lHand.y, -0.1 + g2 * 0.1, w.talking);
        lHand.z = lerp(lHand.z, -0.06, w.talking);

        rUpper.x = lerp(rUpper.x, 0.18 - g1 * 0.06, w.talking);
        rUpper.y = lerp(rUpper.y, 0.28 + g2 * 0.08, w.talking);
        rUpper.z = lerp(rUpper.z, 1.0 - g2 * 0.06, w.talking);
        rLower.y = lerp(rLower.y, 0.85 - g1 * 0.18, w.talking);
        rHand.x = lerp(rHand.x, 0.22 - g2 * 0.12, w.talking);
        rHand.y = lerp(rHand.y, 0.1 + g1 * 0.1, w.talking);
        rHand.z = lerp(rHand.z, 0.06, w.talking);
      }

      // Explicit gesture overlay (e.g., greeting wave or pointing)
      if (cueActive) {
        const el = (now - this.gestureCueStart) / 1000;
        const dur = (this.gestureCueUntil - this.gestureCueStart) / 1000;
        const env = Math.sin(clamp(Math.min(el / 0.25, (dur - el) / 0.4), 0, 1) * Math.PI * 0.5);
        if (this.gestureCue === 'wave') {
          const waveSwing = Math.sin(t * 8.2) * 0.24;
          rUpper.x = lerp(rUpper.x, -1.32, env);
          rUpper.y = lerp(rUpper.y, 0.22, env);
          rUpper.z = lerp(rUpper.z, 0.42, env);
          rLower.y = lerp(rLower.y, 1.38 + waveSwing * 0.45, env);
          rLower.z = lerp(rLower.z, 0.08, env);
          rHand.x = lerp(rHand.x, 0.06, env);
          rHand.z = lerp(rHand.z, waveSwing * 0.5, env);
        } else if (this.gestureCue === 'point') {
          rUpper.x = lerp(rUpper.x, 0.18, env);
          rUpper.y = lerp(rUpper.y, 0.72, env);
          rUpper.z = lerp(rUpper.z, 0.85, env);
          rLower.y = lerp(rLower.y, 0.42, env);
          rHand.x = lerp(rHand.x, 0.12, env);
        }
      }

      // (d) Shy Touch/Click Pose: hiding/clasping hands gently in front of chest/collarbone
      if (shy > 0.01) {
        lUpper.x = lerp(lUpper.x, 0.22, shy);
        lUpper.y = lerp(lUpper.y, -0.44, shy);
        lUpper.z = lerp(lUpper.z, -0.96, shy);
        lLower.y = lerp(lLower.y, -1.38, shy);
        lLower.z = lerp(lLower.z, -0.14, shy);
        lHand.x = lerp(lHand.x, 0.18, shy);
        lHand.y = lerp(lHand.y, 0.12, shy);
        lHand.z = lerp(lHand.z, -0.14, shy);

        rUpper.x = lerp(rUpper.x, 0.22, shy);
        rUpper.y = lerp(rUpper.y, 0.44, shy);
        rUpper.z = lerp(rUpper.z, 0.96, shy);
        rLower.y = lerp(rLower.y, 1.38, shy);
        rLower.z = lerp(rLower.z, 0.14, shy);
        rHand.x = lerp(rHand.x, 0.18, shy);
        rHand.y = lerp(rHand.y, -0.12, shy);
        rHand.z = lerp(rHand.z, 0.14, shy);
      }

      // Apply shoulders & arms
      this._setBoneEuler('leftShoulder', 0, 0, breath * 0.025 + shy * 0.08);
      this._setBoneEuler('rightShoulder', 0, 0, -breath * 0.025 - shy * 0.08);
      this._setBoneEuler('leftUpperArm', lUpper.x, lUpper.y, lUpper.z);
      this._setBoneEuler('rightUpperArm', rUpper.x, rUpper.y, rUpper.z);
      this._setBoneEuler('leftLowerArm', lLower.x, lLower.y, lLower.z);
      this._setBoneEuler('rightLowerArm', rLower.x, rLower.y, rLower.z);
      this._setBoneEuler('leftHand', lHand.x, lHand.y, lHand.z);
      this._setBoneEuler('rightHand', rHand.x, rHand.y, rHand.z);

      // Gentle relaxed finger curls so hands never look stiff
      const fingerCurl = 0.22 + shy * 0.25 + w.thinking * 0.18;
      for (const f of ['Index', 'Middle', 'Ring', 'Little']) {
        this._setBoneEuler(`left${f}Proximal`, 0, 0, -fingerCurl);
        this._setBoneEuler(`right${f}Proximal`, 0, 0, fingerCurl);
      }

      // Update cheek blush sprite opacity
      const blushOpacity = clamp(shy * 0.78, 0, 0.82);
      for (const sprite of this.blushSprites) {
        sprite.material.opacity = blushOpacity;
        sprite.visible = blushOpacity > 0.01;
      }

      // 5. Facial Expressions + Smooth Lip-Sync + Blinking
      this._updateExpressions(now, dt, t, shy);
    }

    _updateExpressions(now, dt, t, shy) {
      const w = this.weights;

      // Smooth lip-sync co-articulation
      let talking = false;
      let targetVowel = null;
      let mouthAmount = 0;
      if (this.talkState) {
        const s = this.talkState;
        const charIndex = s.anchor + ((now - s.at) / 1000) * s.cps;
        if (s.auto && charIndex > s.end) {
          this.stopTalking();
        } else {
          talking = true;
          const ch = s.text[Math.floor(charIndex) % s.text.length] || ' ';
          targetVowel = /[ou]/.test(ch)
            ? 'ou'
            : /[ei]/.test(ch)
              ? 'ee'
              : /[a]/.test(ch)
                ? 'aa'
                : /[y]/.test(ch)
                  ? 'ih'
                  : 'oh';
          mouthAmount = /[mbpfv\s,.!?]/.test(ch) ? 0.08 : 0.68;
        }
      }

      const mouthSpeed = smoothFactor(dt, 22);
      for (const v of ['aa', 'ih', 'ou', 'ee', 'oh']) {
        const target = talking && v === targetVowel ? mouthAmount : 0;
        this.vowelWeights[v] = lerp(this.vowelWeights[v], target, mouthSpeed);
        this._setExpression(v, this.vowelWeights[v]);
      }

      // Natural blinking with occasional double-blink
      if (this.blinkStart < 0 && t > this.blinkAt) {
        this.blinkStart = t;
      }
      let blink = 0;
      if (this.blinkStart >= 0) {
        const p = (t - this.blinkStart) / 0.15;
        if (p >= 1) {
          this.blinkStart = -1;
          if (!this.doubleBlinkQueued && Math.random() < 0.18) {
            this.doubleBlinkQueued = true;
            this.blinkAt = t + 0.14;
          } else {
            this.doubleBlinkQueued = false;
            this.blinkAt = t + 2.4 + Math.random() * 3.2;
          }
        } else {
          blink = Math.sin(Math.PI * p);
        }
      }
      this._setExpression('blink', blink);

      // Subtle emotional expressions
      const happy = clamp(
        w.hover * 0.22 + w.talking * 0.2 + w.nod * 0.3 + w.chatFocus * 0.1 + shy * 0.18,
        0,
        0.55
      );
      const relaxed = clamp(shy * 0.36 + w.thinking * 0.18, 0, 0.55);
      const surprised = clamp(w.typing * 0.12 + (shy > 0.7 ? (shy - 0.7) * 0.45 : 0), 0, 0.3);

      this._setExpression('happy', happy);
      this._setExpression('relaxed', relaxed);
      this._setExpression('surprised', surprised);
    }

    // --------------------------------------------------------- Render Loop ---
    _frame(now) {
      if (this.stopped || !this.renderer) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - this.last) / 1000));
      this.last = now;
      const t = (now - this.started) / 1000;

      if (this.vrm) {
        this._syncWorldPlacement(dt);
        this._updateProceduralPose(now, dt, t);
        this.vrm.update(dt);
        this._updateHitGeometry();
      }

      this.renderer.render(this.scene, this.camera);
      requestAnimationFrame(this._frame);
    }

    destroy() {
      this.stopped = true;
      window.removeEventListener('pointermove', this._onPointerMove);
      window.removeEventListener('pointerdown', this._onPointerDown);
      window.removeEventListener('pointerup', this._onPointerUp);
      window.removeEventListener('pointercancel', this._onPointerUp);
      window.removeEventListener('blur', this._onPointerLeaveWindow);
      document.removeEventListener('mouseleave', this._onPointerLeaveWindow);
      if (this.resize) window.removeEventListener('resize', this.resize);
      document.body.classList.remove('vrm-hover', 'vrm-dragging');
      this.renderer?.dispose();
      this.layer?.remove();
    }
  }

  window.Avatar = Avatar;
})();
