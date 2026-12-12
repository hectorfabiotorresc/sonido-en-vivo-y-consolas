// Modo diferido de la consola (PROPUESTA_DESARROLLOS_CPP.md § 2.3): cuando el equipo no alcanza a calcular la consola
// en tiempo real, un Worker (src/nucleo/trabajador_diferido.ts) la calcula por adelantado en trozos de TROZO muestras
// (0,512 s a 48 kHz) y este procesador solo los reproduce. Así el hilo de audio no hace casi nada y no se entrecorta;
// a cambio, lo que el estudiante mueve suena en el trozo siguiente.
// Recibe del motor: {tipo:"canal", puerto}: el MessagePort conectado directo al Worker.
// Por ese puerto: pide {tipo:"pedir"} (siempre hay a lo sumo PEDIDOS_MAX pedidos en camino), recibe
// {tipo:"trozo", l, r} y devuelve los mismos búferes vacíos {tipo:"devuelvo", l, r} para el trozo siguiente (transferidos:
// este hilo no reserva memoria para el audio).
// Envía al motor cada segundo {tipo:"estado", colchon, vacios}: segundos guardados y bloques que sonaron en silencio
// porque el trozo no llegó a tiempo.
const TROZO = 24576;          // 192 bloques de 128
const COLCHON = 2 * TROZO;    // lo que se intenta tener guardado o pedido
const PEDIDOS_MAX = 3;

class ProcesadorReproductor extends AudioWorkletProcessor {
  constructor() {
    super();
    const cap = 4 * TROZO;
    this.l = new Float32Array(cap);
    this.r = new Float32Array(cap);
    this.cap = cap;
    this.lee = 0;
    this.escribe = 0;
    this.hay = 0;
    this.pedidos = 0;
    this.cebado = false;  // empieza (y vuelve a empezar tras quedarse sin audio) con un trozo entero guardado
    this.vacios = 0;
    this.cuenta = 0;
    this.fuente = null;
    this.port.onmessage = (e) => {
      if (e.data.tipo !== "canal") return;
      this.fuente = e.data.puerto;
      this.fuente.onmessage = (m) => this.recibir(m.data);
      this.pedir();
    };
  }
  recibir(d) {
    if (d.tipo !== "trozo") return;
    this.pedidos--;
    const n = d.l.length;
    if (this.hay + n <= this.cap) {
      for (let i = 0; i < n; i++) { this.l[this.escribe] = d.l[i]; this.r[this.escribe] = d.r[i]; if (++this.escribe >= this.cap) this.escribe = 0; }
      this.hay += n;
    }
    this.fuente.postMessage({ tipo: "devuelvo", l: d.l, r: d.r }, [d.l.buffer, d.r.buffer]);
    this.pedir();
  }
  pedir() {
    while (this.fuente && this.pedidos < PEDIDOS_MAX && this.hay + this.pedidos * TROZO < COLCHON) {
      this.pedidos++;
      this.fuente.postMessage({ tipo: "pedir" });
    }
  }
  process(_entradas, salidas) {
    const out = salidas[0];
    const n = out[0].length;
    if (!this.cebado && this.hay >= TROZO) this.cebado = true;
    if (this.cebado && this.hay >= n) {
      const L = out[0], R = out[1] || out[0];
      for (let i = 0; i < n; i++) { L[i] = this.l[this.lee]; R[i] = this.r[this.lee]; if (++this.lee >= this.cap) this.lee = 0; }
      this.hay -= n;
    } else {
      for (const c of out) c.fill(0);
      if (this.cebado) { this.cebado = false; this.vacios++; }
    }
    this.pedir();
    if ((this.cuenta += n) >= sampleRate) {
      this.cuenta = 0;
      this.port.postMessage({ tipo: "estado", colchon: this.hay / sampleRate, vacios: this.vacios });
    }
    return true;
  }
}

registerProcessor("reproductor", ProcesadorReproductor);
