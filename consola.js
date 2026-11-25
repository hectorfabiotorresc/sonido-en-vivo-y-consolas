// AudioWorklet de la consola de mezcla: instancia nucleo.wasm (el mismo núcleo C++) y procesa la consola (consola.hpp)
// en bloques de 128 muestras.
// Recibe: {tipo:"lote", lista:[[objeto, i, clave, valor]…]} · {tipo:"reiniciar_medidas"} · {tipo:"activo", v}
//         {tipo:"practica", k, semilla, variante}: el núcleo prepara la simulación y el estado de la práctica k
//         (k = −1: vuelve al escenario normal, para la consola libre)
// Envía:  {tipo:"listo"} · cada 2048 muestras {tipo:"medidores", m:Float32Array(96), escucha:Float32Array(2048), monitor:Float32Array(2048)}
const VENTANA = 2048;

class ProcesadorConsola extends AudioWorkletProcessor {
  constructor(opciones) {
    super();
    this.listo = false;
    this.activo = false;
    this.cola = [];
    this.esc = new Float32Array(VENTANA);
    this.mon = new Float32Array(VENTANA);
    this.pos = 0;
    const vacio = () => 0;
    WebAssembly.instantiate(opciones.processorOptions.wasm, { wasi_snapshot_preview1: { fd_close: vacio, fd_seek: vacio, fd_write: vacio } }).then(({ instance }) => {
      this.ex = instance.exports;
      this.ex._initialize();
      this.h = this.ex.ad_consola_crear(sampleRate);
      this.listo = true;
      for (const m of this.cola) this.mensaje(m);
      this.cola = [];
      this.port.postMessage({ tipo: "listo" });
    });
    this.port.onmessage = (e) => (this.listo ? this.mensaje(e.data) : this.cola.push(e.data));
  }

  mensaje(m) {
    if (m.tipo === "lote") for (const [o, i, k, v] of m.lista) this.ex.ad_consola_fijar(this.h, o, i, k, v);
    else if (m.tipo === "reiniciar_medidas") this.ex.ad_consola_reiniciar_medidas(this.h);
    else if (m.tipo === "activo") this.activo = m.v;
    else if (m.tipo === "practica") { if (m.k >= 0) this.ex.ad_practica_preparar(this.h, m.k, m.semilla, m.variante ?? 0); else this.ex.ad_consola_escenario_normal(this.h); }
  }

  process(_entradas, salidas) {
    const out = salidas[0];
    const n = out[0].length;
    if (!this.listo || !this.activo) { for (const c of out) c.fill(0); return true; }
    const ex = this.ex;
    ex.ad_consola_procesar(this.h, n);
    const mem = ex.memory.buffer;
    const L = new Float32Array(mem, ex.ad_consola_salida(this.h, 0), n);
    out[0].set(L);
    if (out[1]) out[1].set(new Float32Array(mem, ex.ad_consola_salida(this.h, 1), n));
    const M = new Float32Array(mem, ex.ad_consola_bus(this.h, 2), n);
    this.esc.set(L, this.pos);
    this.mon.set(M, this.pos);
    this.pos += n;
    if (this.pos >= VENTANA) {
      this.pos = 0;
      const m = new Float32Array(new Float32Array(ex.memory.buffer, ex.ad_consola_medidores(this.h), 96));
      const escucha = this.esc, monitor = this.mon;
      this.esc = new Float32Array(VENTANA);
      this.mon = new Float32Array(VENTANA);
      this.port.postMessage({ tipo: "medidores", m, escucha, monitor }, [m.buffer, escucha.buffer, monitor.buffer]);
    }
    return true;
  }
}

registerProcessor("consola", ProcesadorConsola);
