// Protección auditiva del propio estudiante (PROPUESTA_DESARROLLOS_CPP.md § 2.8): el último eslabón de la salida de la
// plataforma, después del volumen maestro. Todo lo que suena (consola, ejemplos, laboratorios, narración) pasa por aquí.
//
// Limitador de picos con anticipación. La señal se retrasa A muestras (1,5 ms). Para cada muestra que entra se calcula la
// ganancia que necesitaría (TECHO / |pico| si pasa del techo, si no 1); la ganancia que se aplica es:
//   1. el mínimo de esas ganancias en las últimas A + 1 muestras (las que están en el retardo más la que entra), con
//      una cola de mínimos (cada muestra entra y sale una vez);
//   2. con liberación: baja al instante y vuelve hacia 1 con una exponencial de 150 ms;
//   3. promediada en las últimas A + 1 muestras, para que baje en rampa y no en escalón (sin clic).
// Cuando una muestra sale, todas las ganancias del promedio ya la tenían en cuenta: ninguna muestra pasa de TECHO
// (−3 dBFS). Por debajo del umbral la ganancia es exactamente 1: la salida es la entrada, 1,5 ms después.
// No se usa el DynamicsCompressorNode del navegador porque, por la norma (Web Audio API § 1.19, «makeup gain»), le suma
// una ganancia de compensación que subiría todo lo que suena por debajo del umbral.
// Guion clásico: en el AudioWorklet registra el procesador; en Node (pruebas) expone la clase.
const TECHO = Math.pow(10, -3 / 20);  // −3 dBFS
const LIBERA_S = 0.15;

class LimitadorProteccion {
  constructor(fs, canales) {
    this.canales = canales;
    this.A = Math.max(1, Math.round(0.0015 * fs));  // anticipación (muestras)
    const L = this.A + 1;
    this.L = L;
    this.retardo = [];
    for (let c = 0; c < canales; c++) this.retardo.push(new Float32Array(this.A));
    this.pos = 0;
    // cola de mínimos de la ganancia necesaria en la ventana [t − A, t] (índice y valor; anillo de L + 1)
    this.qi = new Float64Array(L + 1);
    this.qv = new Float64Array(L + 1);
    this.qIni = 0;
    this.qN = 0;
    this.t = 0;
    this.libre = 1;  // ganancia con liberación
    this.libera = Math.exp(-1 / (LIBERA_S * fs));
    // promedio móvil de la ganancia (anillo de L): suma y cuántos valores son menores que 1
    this.caja = new Float64Array(L).fill(1);
    this.cajaPos = 0;
    this.suma = L;
    this.bajos = 0;
    this.reduccion = 1;  // menor ganancia del último bloque
    this.recortes = 0;   // muestras que tuvo que recortar la última línea (deben ser 0)
  }
  /** entradas y salidas: arreglos de Float32Array por canal (n muestras). Pueden ser los mismos arreglos. */
  procesar(entradas, salidas, n) {
    const A = this.A, L = this.L, cap = L + 1;
    let menor = 1;
    for (let i = 0; i < n; i++) {
      let pico = 0;
      for (let c = 0; c < this.canales; c++) { const e = entradas[c]; const v = e ? Math.abs(e[i]) : 0; if (v > pico) pico = v; }
      const necesaria = pico > TECHO ? TECHO / pico : 1;
      // 1. cola de mínimos: saca por detrás los que no son menores que la nueva, la agrega y descarta la que salió de la ventana
      while (this.qN > 0 && this.qv[(this.qIni + this.qN - 1) % cap] >= necesaria) this.qN--;
      const k = (this.qIni + this.qN) % cap;
      this.qi[k] = this.t; this.qv[k] = necesaria; this.qN++;
      if (this.qi[this.qIni] < this.t - A) { this.qIni = (this.qIni + 1) % cap; this.qN--; }
      const minimo = this.qv[this.qIni];
      // 2. liberación
      const sube = 1 - (1 - this.libre) * this.libera;
      this.libre = minimo < sube ? minimo : sube > 0.999999 ? 1 : sube;
      // 3. promedio en rampa
      const viejo = this.caja[this.cajaPos];
      if (viejo < 1) this.bajos--;
      this.caja[this.cajaPos] = this.libre;
      if (this.libre < 1) this.bajos++;
      this.suma += this.libre - viejo;
      if (++this.cajaPos >= L) this.cajaPos = 0;
      let g = 1;
      if (this.bajos === 0) this.suma = L; else g = this.suma / L;
      if (g < menor) menor = g;
      for (let c = 0; c < this.canales; c++) {
        const r = this.retardo[c];
        const e = entradas[c];
        let y = r[this.pos] * g;
        r[this.pos] = e ? e[i] : 0;
        // última línea: solo el redondeo podría pasar del techo (se cuenta si pasa de verdad)
        if (y > TECHO) { if (y > TECHO * 1.000001) this.recortes++; y = TECHO; }
        else if (y < -TECHO) { if (y < -TECHO * 1.000001) this.recortes++; y = -TECHO; }
        const s = salidas[c];
        if (s) s[i] = y;
      }
      if (++this.pos >= A) this.pos = 0;
      this.t++;
    }
    this.reduccion = menor;
  }
}

if (typeof registerProcessor === "function") {
  class ProcesadorProteccion extends AudioWorkletProcessor {
    constructor() {
      super();
      this.lim = new LimitadorProteccion(sampleRate, 2);
    }
    process(entradas, salidas) {
      const ent = entradas[0] || [], sal = salidas[0];
      const n = sal[0].length;
      // una entrada mono sale por los dos lados
      this.lim.procesar(ent.length === 1 ? [ent[0], ent[0]] : ent, sal, n);
      return true;
    }
  }
  registerProcessor("proteccion", ProcesadorProteccion);
}
if (typeof module !== "undefined") module.exports = { LimitadorProteccion, TECHO };
