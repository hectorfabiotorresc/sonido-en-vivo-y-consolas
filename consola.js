// AudioWorklet de la consola de mezcla: instancia nucleo.wasm (el mismo núcleo C++) y procesa la consola (consola.hpp)
// en bloques de 128 muestras.
// Recibe: {tipo:"lote", lista:[[objeto, i, clave, valor]…]} · {tipo:"reiniciar_medidas"} · {tipo:"activo", v}
//         {tipo:"practica", k, semilla, variante}: el núcleo prepara la simulación y el estado de la práctica k
//         (k = −1: vuelve al escenario normal, para la consola libre). En las prácticas suena la banda sintetizada:
//         las pistas cargadas se apagan y vuelven en la consola libre.
//         {tipo:"pista", f, datos:Int16Array, escala}: la fuente f (0…6, 8) o la línea f+1 (10–16) pasa a ser esa pista, en bucle (pistas.hpp)
//         {tipo:"escala_pista", f, escala} · {tipo:"quitar_pista", f} · {tipo:"pistas_al_inicio"} · {tipo:"reiniciar_sonoridad"}
//         {tipo:"supresor", a, v}: enciende (v = true) o apaga el supresor de acople del auxiliar a (supresor.hpp)
//         {tipo:"reiniciar_transmision"}: tema 5.1, vuelve a empezar la sonoridad y el pico verdadero de la transmisión
//         y el pico y el eficaz de las matrices, sin cortar el audio
//         {tipo:"nivel", v}: nivel de calidad del dispositivo (0 básica, 1 media, 2 alta; PROPUESTA § 2.3). También
//         llega al crear el procesador, en processorOptions.nivel. · {tipo:"eco", id}: responde {tipo:"eco", id} (los
//         mensajes se atienden en orden: cuando vuelve, todo lo anterior ya se aplicó; lo usa la medición de calidad)
//         {tipo:"canal-analisis", puerto}: un MessagePort conectado directo al Worker de análisis (src/nucleo/trabajador_analisis.ts,
//         PROPUESTA_DESARROLLOS_CPP.md § 2.2). Desde entonces el supresor analiza fuera de este hilo: cada 1024 muestras
//         el marco de 4096 va al Worker por ese puerto y la decisión vuelve por el mismo; los búferes van y vuelven
//         (transferidos), así que este hilo no reserva memoria. Sin Worker, el análisis se hace aquí con la decisión un
//         salto después (modo DIFERIDO): el resultado es el mismo que con el Worker a tiempo.
//         {tipo:"grabar", v, mensajes} (tema 9.2): v = true rehace la consola (ad_consola_rehacer), le aplica «mensajes»
//         (el estado de la página) y empieza a anotar el registro (registro.hpp): cada mensaje que cambia la consola, con
//         el número del bloque antes del cual se aplica; v = false lo termina y lo envía.
// Envía:  {tipo:"listo"} · cada 2048 muestras {tipo:"medidores", m:Float32Array(112), escucha:Float32Array(2048), monitor:Float32Array(2048),
//         son:Float32Array(7)} (sonoridad del máster: momentánea, corto plazo, integrada, LRA, pico verdadero, máx. M, máx. S)
//         {tipo:"registro", acciones:Float64Array (5 por acción: bloque, objeto, índice, clave, valor), bloques, fs,
//         salida, master} (tema 9.2; salida y master: SHA-256 de lo que sonó, si el núcleo trae ad_vivo_*)
const VENTANA = 2048;
// tema 9.2: los códigos de registro.hpp. ORDEN y ARG son «objetos» que no son de la consola: la orden va en el índice.
const REG_ORDEN = 100, REG_ARG = 101, REG_TROZO = 4096;
const O_NIVEL = 0, O_FX_MEDIBLE = 1, O_REINICIAR_MEDIDAS = 2, O_REINICIAR_SONORIDAD = 3, O_PRACTICA = 4, O_SUPRESOR_MODO = 5,
  O_SUPRESOR_ACTIVO = 6, O_TRUEQ = 7, O_TIPO_Q = 8, O_DIN = 9, O_DECISION = 10, O_PISTA = 11, O_ESCALA_PISTA = 12,
  O_QUITAR_PISTA = 13, O_PISTAS_AL_INICIO = 14, O_REINICIAR_TRANSMISION = 15;
// tema 5.1: con un núcleo que tiene matrices, «medidores» trae además mtx:Float32Array(28): los 10 campos de la
// transmisión (transmision::CampoTransmision), el pico y el eficaz de cada matriz en la ventana (dBFS; −400 sin señal)
// y su retardo aplicado en ms (disposición en src/ui/superficie/tema51.ts, LEC_MTX)
const N_MARCO = 4096;  // marco del supresor (AnalisisSupresor::N)

class ProcesadorConsola extends AudioWorkletProcessor {
  constructor(opciones) {
    super();
    this.listo = false;
    this.activo = false;
    this.cola = [];
    this.esc = new Float32Array(VENTANA);
    this.mon = new Float32Array(VENTANA);
    this.pos = 0;
    this.analisis = null;   // puerto al Worker de análisis
    this.marcos = [];       // búferes de los marcos del supresor (van al Worker y vuelven)
    this.perdidos = 0;      // marcos que no salieron porque no había búfer libre
    this.reg = null;        // tema 9.2: el registro mientras se graba ({trozos, n})
    this.bloque = 0;        // tema 9.2: bloques procesados desde que empezó a grabar
    this.pistasReg = new Map();  // tema 9.2: pistas cargadas (f → [largo, escala]), para anotarlas al empezar a grabar
    // tema 5.1: pico y energía de cada matriz en la ventana (las lecturas del núcleo se acumulan desde su último reinicio)
    this.mtxE2 = new Float64Array(6);
    this.mtxPico = new Float64Array(6);
    this.mtxVistas = null;  // vistas de las salidas de las matrices en la memoria del wasm (se rehacen si cambia)
    const vacio = () => 0;
    WebAssembly.instantiate(opciones.processorOptions.wasm, { wasi_snapshot_preview1: { fd_close: vacio, fd_seek: vacio, fd_write: vacio } }).then(({ instance }) => {
      this.ex = instance.exports;
      this.ex._initialize();
      this.h = this.ex.ad_consola_crear(sampleRate);
      if (this.ex.ad_consola_supresor_modo) this.ex.ad_consola_supresor_modo(this.h, 1);  // DIFERIDO hasta que llegue el Worker
      const nivel = opciones.processorOptions.nivel;
      if (nivel !== undefined && this.ex.ad_consola_nivel) this.ex.ad_consola_nivel(this.h, nivel);
      this.listo = true;
      for (const m of this.cola) this.mensaje(m);
      this.cola = [];
      this.port.postMessage({ tipo: "listo" });
    });
    this.port.onmessage = (e) => (this.listo ? this.mensaje(e.data) : this.cola.push(e.data));
  }

  // tema 9.2: cada mensaje pasa por aquí. Mientras se graba, lo que cambia la consola queda anotado en el registro con el
  // número del bloque que viene (los mensajes se atienden entre bloques); la repetición (repeticion.hpp, aplicar) hace lo
  // mismo con cada acción antes de ese bloque.
  mensaje(m) {
    if (m.tipo === "grabar") { this.grabar(m); return; }
    if (m.tipo === "pista") this.pistasReg.set(m.f, [m.datos.length, m.escala]);
    else if (m.tipo === "escala_pista" && this.pistasReg.has(m.f)) this.pistasReg.get(m.f)[1] = m.escala;
    else if (m.tipo === "quitar_pista") this.pistasReg.delete(m.f);
    if (this.reg) this.anotarMensaje(m);
    this.aplicar(m);
  }

  aplicar(m) {
    if (m.tipo === "lote") for (const [o, i, k, v] of m.lista) this.ex.ad_consola_fijar(this.h, o, i, k, v);
    else if (m.tipo === "reiniciar_medidas") this.ex.ad_consola_reiniciar_medidas(this.h);
    else if (m.tipo === "activo") this.activo = m.v;
    else if (m.tipo === "practica") {
      if (m.k >= 0) this.ex.ad_practica_preparar(this.h, m.k, m.semilla, m.variante ?? 0); else this.ex.ad_consola_escenario_normal(this.h);
      if (m.k < 0 && this.ex.ad_consola_extras_de_fabrica) this.ex.ad_consola_extras_de_fabrica(this.h);  // tema 4.2 (preparar ya lo hace)
      // en una práctica, la banda grabada solo si la página la pide (banco.ts); la corrección mide siempre la sintetizada
      this.ex.ad_consola_pistas_activas(this.h, m.k >= 0 ? (m.pistas ? 1 : 0) : 1);
    }
    else if (m.tipo === "pista") {
      // la reserva se hace aquí, al cargar (no al sonar); después se lee la memoria, que pudo crecer
      const p = this.ex.ad_consola_pista_reservar(this.h, m.f, m.datos.length);
      if (p) { new Int16Array(this.ex.memory.buffer, p, m.datos.length).set(m.datos); this.ex.ad_consola_pista_escala(this.h, m.f, m.escala); }
    }
    else if (m.tipo === "escala_pista") this.ex.ad_consola_pista_escala(this.h, m.f, m.escala);
    else if (m.tipo === "pistas_activas") this.ex.ad_consola_pistas_activas(this.h, m.v ? 1 : 0);  // banco.ts: grabada ↔ sintetizada
    else if (m.tipo === "quitar_pista") this.ex.ad_consola_pista_quitar(this.h, m.f);
    else if (m.tipo === "pistas_al_inicio") this.ex.ad_consola_pistas_al_inicio(this.h);
    else if (m.tipo === "reiniciar_sonoridad") this.ex.ad_consola_sonoridad_reiniciar(this.h);
    else if (m.tipo === "reiniciar_transmision") {  // tema 5.1: solo las medidas, sin cortar el audio
      if (this.ex.ad_consola_matrices_reiniciar_medidas) this.ex.ad_consola_matrices_reiniciar_medidas(this.h);
      this.mtxE2.fill(0); this.mtxPico.fill(0);
    }
    else if (m.tipo === "nivel") { if (this.ex.ad_consola_nivel) this.ex.ad_consola_nivel(this.h, m.v); }
    else if (m.tipo === "fx_medible") { if (this.ex.ad_consola_fx_medible) this.ex.ad_consola_fx_medible(this.h, m.v ? 1 : 0); }  // tema 4.4: la reverb medible (FDN)
    else if (m.tipo === "eco") this.port.postMessage({ tipo: "eco", id: m.id });
    else if (m.tipo === "extra" && this.ex.ad_consola_canal_din) {  // tema 4.2: Q de las bandas medias, banda dinámica y TruEQ
      const x = m.m;
      if (x.tipo === "trueq") this.ex.ad_consola_aux_trueq(this.h, x.a, x.v ? 1 : 0);
      else if (x.tipo === "tipo_q") this.ex.ad_consola_canal_tipo_q(this.h, x.i, x.v ? 1 : 0);
      else if (x.tipo === "din") { const d = x.d; this.ex.ad_consola_canal_din(this.h, x.i, d.on ? 1 : 0, d.f0, d.q, d.umbral, d.relacion, d.rango, d.ataque, d.liberacion); }
    }
    else if (m.tipo === "supresor") { if (this.ex.ad_consola_supresor_activo) this.ex.ad_consola_supresor_activo(this.h, m.a, m.v ? 1 : 0); }
    else if (m.tipo === "canal-analisis" && this.ex.ad_consola_supresor_modo) {
      this.analisis = m.puerto;
      this.marcos = [new Float64Array(N_MARCO), new Float64Array(N_MARCO), new Float64Array(N_MARCO), new Float64Array(N_MARCO)];
      this.analisis.onmessage = (e) => this.desdeAnalisis(e.data);
      this.ex.ad_consola_supresor_modo(this.h, 2);
    }
  }

  // tema 9.2: grabar el registro. Al empezar, la consola vuelve a crearse (la repetición parte de una consola nueva) con
  // el modo del supresor, el nivel y las pistas de ahora, y recibe en el mismo mensaje el estado de la página (antes del
  // primer bloque: motor_consola.ts, grabar). Al terminar, el registro va a la página con los resúmenes de lo que sonó.
  grabar(m) {
    const ex = this.ex;
    if (m.v) {
      const nivel = ex.ad_consola_nivel_leer ? ex.ad_consola_nivel_leer(this.h) : -1;
      if (ex.ad_consola_rehacer) ex.ad_consola_rehacer(this.h);
      else { this.h = ex.ad_consola_crear(sampleRate); this.pistasReg.clear(); }
      this.reg = { trozos: [new Float64Array(5 * REG_TROZO)], n: 0 };
      this.bloque = 0;
      const modo = this.analisis ? 2 : 1;
      if (ex.ad_consola_supresor_modo) ex.ad_consola_supresor_modo(this.h, modo);
      this.orden(O_SUPRESOR_MODO, modo, 0);
      if (nivel >= 0 && ex.ad_consola_nivel) { ex.ad_consola_nivel(this.h, nivel); this.orden(O_NIVEL, nivel, 0); }
      for (const [f, [largo, escala]] of this.pistasReg) this.orden(O_PISTA, f, 0, [largo, escala]);
      if (ex.ad_vivo_empezar) ex.ad_vivo_empezar();
      for (const x of m.mensajes || []) this.mensaje(x);
      return;
    }
    if (!this.reg) return;
    const r = this.reg, n = (r.trozos.length - 1) * REG_TROZO + r.n;
    this.reg = null;
    const acciones = new Float64Array(5 * n);
    r.trozos.forEach((t, j) => acciones.set(j < r.trozos.length - 1 ? t : t.subarray(0, 5 * r.n), 5 * REG_TROZO * j));
    const resumen = (c) => (ex.ad_vivo_terminar ? new Uint8Array(new Uint8Array(ex.memory.buffer, ex.ad_vivo_terminar(c), 32)) : null);
    const salida = resumen(0), master = resumen(1);
    this.port.postMessage({ tipo: "registro", acciones, bloques: this.bloque, fs: sampleRate, salida, master }, [acciones.buffer]);
  }

  // tema 9.2: lo que hace cada mensaje, como acciones del registro (registro.hpp; repeticion.hpp, aplicar, hace lo mismo)
  anotarMensaje(m) {
    if (m.tipo === "lote") for (const [o, i, k, v] of m.lista) this.anotar(o, i, k, v);
    else if (m.tipo === "reiniciar_medidas") this.orden(O_REINICIAR_MEDIDAS, 0, 0);
    else if (m.tipo === "practica") this.orden(O_PRACTICA, m.k, m.semilla, [m.variante ?? 0, m.pistas ? 1 : 0]);
    else if (m.tipo === "pista") this.orden(O_PISTA, m.f, 0, [m.datos.length, m.escala]);
    else if (m.tipo === "escala_pista") this.orden(O_ESCALA_PISTA, m.f, m.escala);
    else if (m.tipo === "quitar_pista") this.orden(O_QUITAR_PISTA, m.f, 0);
    else if (m.tipo === "pistas_al_inicio") this.orden(O_PISTAS_AL_INICIO, 0, 0);
    else if (m.tipo === "reiniciar_sonoridad") this.orden(O_REINICIAR_SONORIDAD, 0, 0);
    else if (m.tipo === "reiniciar_transmision") this.orden(O_REINICIAR_TRANSMISION, 0, 0);  // tema 5.1: solo medidas
    else if (m.tipo === "nivel") this.orden(O_NIVEL, m.v, 0);
    else if (m.tipo === "fx_medible") this.orden(O_FX_MEDIBLE, m.v ? 1 : 0, 0);
    else if (m.tipo === "supresor") this.orden(O_SUPRESOR_ACTIVO, m.a, m.v ? 1 : 0);
    else if (m.tipo === "canal-analisis") this.orden(O_SUPRESOR_MODO, 2, 0);
    else if (m.tipo === "extra") {
      const x = m.m;
      if (x.tipo === "trueq") this.orden(O_TRUEQ, x.a, x.v ? 1 : 0);
      else if (x.tipo === "tipo_q") this.orden(O_TIPO_Q, x.i, x.v ? 1 : 0);
      else if (x.tipo === "din") { const d = x.d; this.orden(O_DIN, x.i, d.on ? 1 : 0, [d.f0, d.q, d.umbral, d.relacion, d.rango, d.ataque, d.liberacion]); }
    }
  }
  // tema 9.2: una acción (bloque, objeto, índice, clave, valor) en trozos de 4096: casi nunca reserva memoria
  anotar(o, i, k, v) {
    const r = this.reg;
    if (r.n === REG_TROZO) { r.trozos.push(new Float64Array(5 * REG_TROZO)); r.n = 0; }
    const t = r.trozos[r.trozos.length - 1], j = 5 * r.n++;
    t[j] = this.bloque; t[j + 1] = o; t[j + 2] = i; t[j + 3] = k; t[j + 4] = v;
  }
  orden(o, k, v, args) {
    if (args) for (let j = 0; j < args.length; j++) this.anotar(REG_ARG, j, 0, args[j]);
    this.anotar(REG_ORDEN, o, k, v);
  }
  // tema 9.2: después de cada bloque, mientras se graba: cuenta el bloque y suma al SHA-256 lo que sale (izquierda y
  // derecha) y, aparte, el bus máster (ad_vivo_*; repeticion.hpp hace la misma cuenta al repetir)
  grabado(n) {
    const ex = this.ex;
    this.bloque++;
    if (ex.ad_vivo_agregar) ex.ad_vivo_agregar(ex.ad_consola_salida(this.h, 0), ex.ad_consola_salida(this.h, 1), ex.ad_consola_bus(this.h, 0), ex.ad_consola_bus(this.h, 1), n);
  }

  // respuesta del Worker de análisis: el búfer vuelve y la decisión se entrega (se aplica al empezar el salto siguiente)
  desdeAnalisis(d) {
    if (d.marco) this.marcos.push(d.marco);
    if (d.tipo === "decision" && d.d[0] !== 0) {
      if (this.reg) this.orden(O_DECISION, d.a, 0, [d.gen, d.salto, d.d[0], d.d[1], d.d[2], d.d[3]]);  // tema 9.2
      this.ex.ad_consola_supresor_entregar(this.h, d.a, d.gen, d.salto, d.d[0], d.d[1], d.d[2], d.d[3]);
    }
  }

  // tema 5.1: pico y energía de las seis matrices en este bloque (sus salidas están en la memoria del wasm)
  medirMatrices(ex, mem, n) {
    let v = this.mtxVistas;
    const p0 = ex.ad_consola_matriz_salida(this.h, 0);
    if (!v || v.mem !== mem || v.n !== n || v.p0 !== p0) {
      v = this.mtxVistas = { mem, n, p0, sal: [] };
      for (let k = 0; k < 6; k++) { const p = ex.ad_consola_matriz_salida(this.h, k); v.sal.push(p ? new Float32Array(mem, p, n) : null); }
    }
    for (let k = 0; k < 6; k++) {
      const s = v.sal[k];
      if (!s) continue;
      let e2 = 0, pico = this.mtxPico[k];
      for (let j = 0; j < n; j++) { const x = s[j]; e2 += x * x; const a = x < 0 ? -x : x; if (a > pico) pico = a; }
      this.mtxE2[k] += e2; this.mtxPico[k] = pico;
    }
  }

  // tema 5.1: las 28 lecturas «mtx» de la ventana (src/ui/superficie/tema51.ts, LEC_MTX); la ventana siguiente empieza de cero
  lecturasMtx(ex) {
    const x = new Float32Array(28);
    for (let c = 0; c < 10; c++) x[c] = ex.ad_consola_matrices_lectura(this.h, c);
    for (let k = 0; k < 6; k++) {
      x[10 + k] = this.mtxPico[k] > 0 ? 20 * Math.log10(this.mtxPico[k]) : -400;
      x[16 + k] = this.mtxE2[k] > 0 ? 10 * Math.log10(this.mtxE2[k] / VENTANA) : -400;
      x[22 + k] = ex.ad_consola_matrices_lectura(this.h, 40 + k);
    }
    this.mtxE2.fill(0); this.mtxPico.fill(0);
    return x;
  }

  process(_entradas, salidas) {
    const out = salidas[0];
    const n = out[0].length;
    if (!this.listo || !this.activo) { for (const c of out) c.fill(0); return true; }
    const ex = this.ex;
    ex.ad_consola_procesar(this.h, n);
    if (this.reg) this.grabado(n);  // tema 9.2: un bloque más del registro y del resumen de lo que sonó
    if (this.analisis) {
      // a lo sumo un marco por auxiliar en un bloque de 128 (uno cada 1024 muestras)
      for (let a = ex.ad_consola_supresor_marco(this.h); a >= 0; a = ex.ad_consola_supresor_marco(this.h)) {
        const b = this.marcos.pop();
        if (b) {
          b.set(new Float64Array(ex.memory.buffer, ex.ad_consola_supresor_marco_datos(this.h, a), N_MARCO));
          this.analisis.postMessage({ tipo: "supresor", a, gen: ex.ad_consola_supresor_generacion(this.h, a), salto: ex.ad_consola_supresor_marco_salto(this.h, a), marco: b }, [b.buffer]);
        } else this.perdidos++;
        ex.ad_consola_supresor_marco_tomado(this.h, a);
      }
    }
    const mem = ex.memory.buffer;
    const L = new Float32Array(mem, ex.ad_consola_salida(this.h, 0), n);
    out[0].set(L);
    if (out[1]) out[1].set(new Float32Array(mem, ex.ad_consola_salida(this.h, 1), n));
    const M = new Float32Array(mem, ex.ad_consola_bus(this.h, 2), n);
    this.esc.set(L, this.pos);
    this.mon.set(M, this.pos);
    if (ex.ad_consola_matriz_salida) this.medirMatrices(ex, mem, n);  // tema 5.1
    this.pos += n;
    if (this.pos >= VENTANA) {
      this.pos = 0;
      // § 5.7: 202 medidores con la consola de 16 canales y los 4 efectos (claves.ts, MED); 198 sin los efectos; 112 con un núcleo de antes
      const m = new Float32Array(new Float32Array(ex.memory.buffer, ex.ad_consola_medidores(this.h), ex.ad_consola_n_medidores ? ex.ad_consola_n_medidores() : 112));
      const son = new Float32Array(7);
      for (let c = 0; c < 7; c++) son[c] = ex.ad_consola_sonoridad(this.h, c);
      const mtx = ex.ad_consola_matrices_lectura ? this.lecturasMtx(ex) : null;  // tema 5.1
      const escucha = this.esc, monitor = this.mon;
      this.esc = new Float32Array(VENTANA);
      this.mon = new Float32Array(VENTANA);
      if (mtx) this.port.postMessage({ tipo: "medidores", m, escucha, monitor, son, mtx }, [m.buffer, escucha.buffer, monitor.buffer, son.buffer, mtx.buffer]);
      else this.port.postMessage({ tipo: "medidores", m, escucha, monitor, son }, [m.buffer, escucha.buffer, monitor.buffer, son.buffer]);
    }
    return true;
  }
}

registerProcessor("consola", ProcesadorConsola);
