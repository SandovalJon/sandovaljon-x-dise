/*
 * drones-desi.js — Módulo de drones de Desi para «Valle Neón 3D»
 * ------------------------------------------------------------------
 * Drones guardianes con tres estados: PATRULLA, ALERTA y PERSECUCIÓN,
 * con captura por proximidad sostenida, partículas de escape y luz de
 * búsqueda. Pensado para integrarse en el núcleo de Dise (Three.js).
 *
 * Uso (script clásico, después de cargar three):
 *   const sistema = DesiDrones.createDroneSystem(THREE, scene, {
 *     getHeight: (x, z) => alturaDelTerreno(x, z),   // opcional
 *     count: 3,
 *     areaRadius: 60,
 *     onCapture: () => { ... },        // el jugador fue capturado
 *     onStateChange: (drone, estado) => { ... }       // opcional
 *   });
 *   // en el loop:
 *   sistema.update(dt, player.position);
 *   // para reiniciar la partida:
 *   sistema.reset();
 *
 * Uso (un solo dron):
 *   const dron = DesiDrones.createDrone(THREE, { getHeight });
 *   scene.add(dron.group);
 *   dron.update(dt, { playerPos, getHeight });
 *
 * Estados:
 *   patrol  — recorre puntos de patrulla alrededor de su centro.
 *   alert   — vio algo: se detiene, gira hacia el jugador y carga la
 *             persecución (0.6 s). Si lo pierde, vuelve a patrulla.
 *   chase   — persigue al jugador; su ojo y su foco se ponen rojos.
 *             Si está a menos de captureRadius durante captureTime
 *             segundos acumulados, dispara onCapture una sola vez
 *             (hasta que el jugador se aleje y se rearme).
 *
 * Todo el movimiento respeta la altura del terreno vía getHeight y
 * mantiene una altura de vuelo (patrolHeight / chaseHeight).
 */
(function (global) {
  'use strict';

  var DEFAULTS = {
    count: 3,
    areaRadius: 60,
    patrolHeight: 7,
    chaseHeight: 4.5,
    patrolSpeed: 6,
    chaseSpeed: 11.5,      // un poco menos que un sprint típico: escapar es posible
    detectRadius: 26,      // a esta distancia ve al jugador
    loseRadius: 40,        // si se aleja más que esto, lo pierde
    alertTime: 0.6,
    captureRadius: 2.6,
    captureTime: 1.1,
    loseTime: 2.5,
    getHeight: null,
    onCapture: null,
    onStateChange: null
  };

  function merge(base, extra) {
    var out = {};
    for (var k in base) out[k] = base[k];
    if (extra) for (var k2 in extra) out[k2] = extra[k2];
    return out;
  }

  function groundY(opts, x, z) {
    return opts.getHeight ? opts.getHeight(x, z) : 0;
  }

  // ---------- Construcción visual del dron ----------
  function buildDroneMesh(THREE) {
    var group = new THREE.Group();

    var bodyMat = new THREE.MeshStandardMaterial({
      color: 0x232038, metalness: 0.85, roughness: 0.35
    });
    var accentMat = new THREE.MeshStandardMaterial({
      color: 0x11101c, metalness: 0.6, roughness: 0.5
    });

    var body = new THREE.Mesh(new THREE.SphereGeometry(0.55, 20, 14), bodyMat);
    body.scale.set(1.25, 0.62, 1.25);
    body.castShadow = true;
    group.add(body);

    var belly = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.38, 0.22, 16), accentMat);
    belly.position.y = -0.3;
    group.add(belly);

    // Ojo frontal (cambia de color según el estado)
    var eyeMat = new THREE.MeshStandardMaterial({
      color: 0x0b0b12, emissive: 0x25d5f5, emissiveIntensity: 2.4,
      metalness: 0.2, roughness: 0.4
    });
    var eye = new THREE.Mesh(new THREE.SphereGeometry(0.16, 14, 10), eyeMat);
    eye.position.set(0, -0.05, 0.62);
    group.add(eye);

    // Brazos y rotores
    var rotors = [];
    var armGeo = new THREE.BoxGeometry(1.5, 0.07, 0.12);
    var arm1 = new THREE.Mesh(armGeo, accentMat); group.add(arm1);
    var arm2 = new THREE.Mesh(armGeo, accentMat); arm2.rotation.y = Math.PI / 2; group.add(arm2);
    var rotorGeo = new THREE.CylinderGeometry(0.34, 0.34, 0.03, 20);
    var rotorMat = new THREE.MeshStandardMaterial({
      color: 0x9fd8e8, transparent: true, opacity: 0.35,
      metalness: 0.1, roughness: 0.2, side: THREE.DoubleSide
    });
    var offs = [[0.75, 0], [-0.75, 0], [0, 0.75], [0, -0.75]];
    for (var i = 0; i < offs.length; i++) {
      var r = new THREE.Mesh(rotorGeo, rotorMat);
      r.position.set(offs[i][0], 0.16, offs[i][1]);
      group.add(r);
      rotors.push(r);
      var tip = new THREE.Mesh(new THREE.SphereGeometry(0.06, 8, 6), accentMat);
      tip.position.set(offs[i][0], 0.1, offs[i][1]);
      group.add(tip);
    }

    // Foco de búsqueda (cono translúcido, visible en alerta/persecución)
    var coneMat = new THREE.MeshBasicMaterial({
      color: 0xffe9a8, transparent: true, opacity: 0.0,
      depthWrite: false, side: THREE.DoubleSide
    });
    var cone = new THREE.Mesh(new THREE.ConeGeometry(2.6, 9, 20, 1, true), coneMat);
    cone.position.y = -4.5;
    group.add(cone);

    // Luz puntual que acompaña al foco
    var spot = new THREE.PointLight(0xffe9a8, 0, 18, 1.6);
    spot.position.y = -1.2;
    group.add(spot);

    return { group: group, eyeMat: eyeMat, rotors: rotors, coneMat: coneMat, spot: spot };
  }

  // ---------- Partículas de escape (estela) ----------
  function buildTrail(THREE, color) {
    var N = 90;
    var positions = new Float32Array(N * 3);
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    var mat = new THREE.PointsMaterial({
      color: color, size: 0.32, transparent: true, opacity: 0.75,
      depthWrite: false, blending: THREE.AdditiveBlending
    });
    var points = new THREE.Points(geo, mat);
    points.frustumCulled = false;
    return {
      points: points, positions: positions, N: N, head: 0,
      emit: function (pos, spread) {
        for (var j = 0; j < 2; j++) {
          var i = this.head;
          this.positions[i * 3] = pos.x + (Math.random() - 0.5) * spread;
          this.positions[i * 3 + 1] = pos.y + (Math.random() - 0.5) * spread;
          this.positions[i * 3 + 2] = pos.z + (Math.random() - 0.5) * spread;
          this.head = (this.head + 1) % this.N;
        }
        this.points.geometry.attributes.position.needsUpdate = true;
      },
      park: function (y) {
        for (var i = 0; i < this.N; i++) this.positions[i * 3 + 1] = y;
        this.points.geometry.attributes.position.needsUpdate = true;
      }
    };
  }

  // ---------- Un dron ----------
  function createDrone(THREE, opts) {
    opts = merge(DEFAULTS, opts || {});
    var mesh = buildDroneMesh(THREE);
    var trail = buildTrail(THREE, 0x25d5f5);
    mesh.group.add(trail.points);

    var angle = Math.random() * Math.PI * 2;
    var home = new THREE.Vector3(
      Math.cos(angle) * opts.areaRadius * 0.45, 0,
      Math.sin(angle) * opts.areaRadius * 0.45
    );
    var pos = home.clone();
    pos.y = groundY(opts, pos.x, pos.z) + opts.patrolHeight;
    mesh.group.position.copy(pos);

    var drone = {
      group: mesh.group,
      state: 'patrol',
      opts: opts,
      _home: home,
      _target: home.clone(),
      _wpTimer: 0,
      _alertT: 0,
      _loseT: 0,
      _captureT: 0,
      _captured: false,
      _bob: Math.random() * Math.PI * 2,
      _vel: new THREE.Vector3(),

      _setState: function (s) {
        if (this.state === s) return;
        this.state = s;
        var colors = { patrol: 0x25d5f5, alert: 0xffbf24, chase: 0xff3355 };
        mesh.eyeMat.emissive.setHex(colors[s]);
        trail.points.material.color.setHex(colors[s]);
        if (this.opts.onStateChange) this.opts.onStateChange(this, s);
      },

      _pickWaypoint: function () {
        var a = Math.random() * Math.PI * 2;
        var r = this.opts.areaRadius * (0.25 + Math.random() * 0.65);
        this._target.set(this._home.x + Math.cos(a) * r, 0, this._home.z + Math.sin(a) * r);
      },

      _flyToward: function (dt, tx, tz, height, speed) {
        var gy = groundY(this.opts, this.group.position.x, this.group.position.z);
        var ty = groundY(this.opts, tx, tz) + height;
        var p = this.group.position;
        var dx = tx - p.x, dz = tz - p.z;
        var dist = Math.hypot(dx, dz);
        var step = Math.min(dist, speed * dt);
        if (dist > 0.001) {
          p.x += (dx / dist) * step;
          p.z += (dz / dist) * step;
        }
        // Altura suave hacia la del objetivo
        p.y += (ty - p.y) * Math.min(1, dt * 2.2);
        // Balanceo e inclinación al avanzar
        this._bob += dt * 3;
        p.y += Math.sin(this._bob) * 0.05;
        this.group.rotation.z = THREE.MathUtils.clamp(-(dx) * 0.012, -0.28, 0.28);
        this.group.rotation.x = THREE.MathUtils.clamp((dz) * 0.012, -0.28, 0.28);
        if (dist > 0.4) {
          var targetYaw = Math.atan2(dx, dz);
          var cur = this.group.rotation.y;
          var diff = ((targetYaw - cur + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
          this.group.rotation.y = cur + diff * Math.min(1, dt * 6);
        }
        return dist;
      },

      _facePlayer: function (dt, playerPos) {
        var p = this.group.position;
        var targetYaw = Math.atan2(playerPos.x - p.x, playerPos.z - p.z);
        var cur = this.group.rotation.y;
        var diff = ((targetYaw - cur + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
        this.group.rotation.y = cur + diff * Math.min(1, dt * 8);
      },

      update: function (dt, ctx) {
        dt = Math.min(dt, 0.05);
        var playerPos = ctx.playerPos;
        var p = this.group.position;
        // Distancia horizontal (XZ): el dron vuela sobre el jugador, así que
        // la detección y la captura se miden en planta, no en 3D.
        var distPlayer = playerPos ? Math.hypot(p.x - playerPos.x, p.z - playerPos.z) : Infinity;
        var o = this.opts;

        // Rotores siempre girando
        for (var i = 0; i < mesh.rotors.length; i++) mesh.rotors[i].rotation.y += dt * 40;

        if (this.state === 'patrol') {
          mesh.coneMat.opacity += (0 - mesh.coneMat.opacity) * Math.min(1, dt * 5);
          mesh.spot.intensity += (0 - mesh.spot.intensity) * Math.min(1, dt * 5);
          this._wpTimer -= dt;
          var d = this._flyToward(dt, this._target.x, this._target.z, o.patrolHeight, o.patrolSpeed);
          if (d < 1.2 || this._wpTimer <= 0) { this._pickWaypoint(); this._wpTimer = 6 + Math.random() * 5; }
          if (distPlayer < o.detectRadius) { this._setState('alert'); this._alertT = 0; }
        } else if (this.state === 'alert') {
          this._facePlayer(dt, playerPos);
          mesh.coneMat.opacity += (0.16 - mesh.coneMat.opacity) * Math.min(1, dt * 5);
          mesh.spot.intensity += (14 - mesh.spot.intensity) * Math.min(1, dt * 5);
          this._alertT += dt;
          if (distPlayer > o.detectRadius * 1.25) { this._setState('patrol'); this._pickWaypoint(); }
          else if (this._alertT >= o.alertTime) { this._setState('chase'); this._loseT = 0; }
        } else if (this.state === 'chase') {
          mesh.coneMat.opacity += (0.22 - mesh.coneMat.opacity) * Math.min(1, dt * 5);
          mesh.spot.intensity += (26 - mesh.spot.intensity) * Math.min(1, dt * 5);
          mesh.coneMat.color.setHex(0xff8899);
          this._flyToward(dt, playerPos.x, playerPos.z, o.chaseHeight, o.chaseSpeed);
          // Captura por proximidad sostenida
          if (distPlayer < o.captureRadius) {
            this._captureT += dt;
            if (this._captureT >= o.captureTime && !this._captured) {
              this._captured = true;
              if (o.onCapture) o.onCapture(this);
            }
          } else {
            this._captureT = Math.max(0, this._captureT - dt * 1.6);
            if (distPlayer > o.captureRadius * 2.2) this._captured = false; // se rearma al alejarse
          }
          // Perder al jugador
          if (distPlayer > o.loseRadius) {
            this._loseT += dt;
            if (this._loseT >= o.loseTime) { this._setState('patrol'); this._pickWaypoint(); mesh.coneMat.color.setHex(0xffe9a8); }
          } else this._loseT = 0;
        }

        // Estela de partículas (más densa en persecución)
        if (this.state === 'chase' || Math.random() < 0.6) {
          trail.emit(new THREE.Vector3(p.x, p.y - 0.25, p.z), 0.3);
        }
      },

      reset: function () {
        this._setState('patrol');
        this._captureT = 0; this._captured = false; this._loseT = 0; this._alertT = 0;
        var p = this.group.position;
        p.copy(this._home);
        p.y = groundY(this.opts, p.x, p.z) + this.opts.patrolHeight;
        this._pickWaypoint();
      }
    };

    drone._pickWaypoint();
    return drone;
  }

  // ---------- Sistema completo ----------
  function createDroneSystem(THREE, scene, opts) {
    opts = merge(DEFAULTS, opts || {});
    var drones = [];
    for (var i = 0; i < (opts.count || 3); i++) {
      var d = createDrone(THREE, opts);
      // Repartir los hogares alrededor del valle
      var a = (i / (opts.count || 3)) * Math.PI * 2 + 0.7;
      d._home.set(Math.cos(a) * opts.areaRadius * 0.5, 0, Math.sin(a) * opts.areaRadius * 0.5);
      d.reset();
      scene.add(d.group);
      drones.push(d);
    }
    return {
      drones: drones,
      update: function (dt, playerPos) {
        for (var i = 0; i < drones.length; i++) drones[i].update(dt, { playerPos: playerPos });
      },
      reset: function () { for (var i = 0; i < drones.length; i++) drones[i].reset(); },
      states: function () { return drones.map(function (d) { return d.state; }); }
    };
  }

  var api = { createDrone: createDrone, createDroneSystem: createDroneSystem, DEFAULTS: DEFAULTS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.DesiDrones = api;
})(typeof window !== 'undefined' ? window : this);
