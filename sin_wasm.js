// Respaldo para navegadores sin WebAssembly. El «Modo de aislamiento» de iOS (Ajustes › Privacidad y seguridad) quita
// WebAssembly a Safari y a Chrome en iPhone y iPad; sin esto el núcleo de audio no carga («Can't find variable:
// WebAssembly»). Si el navegador tiene WebAssembly este guion no hace nada. Si no lo tiene, define un WebAssembly mínimo
// que, en vez de compilar los bytes, usa la copia en JavaScript del mismo núcleo (nucleo_js.js, generado por
// wasm_a_js.mjs) y la reconoce por la huella (tamaño + FNV-1a) de los bytes descargados. Es más lento: solo es respaldo.
// Guion clásico: sirve en la página, en Workers y en AudioWorkletGlobalScope (cargar antes que el procesador).
(function () {
  "use strict";
  var g = typeof globalThis !== "undefined" ? globalThis : self;
  if (typeof g.WebAssembly !== "undefined") return;
  function bytesDe(b) {
    // por etiqueta y no con instanceof: los bytes pueden venir de otro ámbito (página → worklet)
    var tipo = Object.prototype.toString.call(b);
    if (tipo === "[object ArrayBuffer]" || tipo === "[object SharedArrayBuffer]") return new Uint8Array(b);
    if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    throw new TypeError("WebAssembly (respaldo): se esperaban bytes");
  }
  function huella(u) {
    var h = 0x811c9dc5;
    for (var i = 0; i < u.length; i++) { h ^= u[i]; h = Math.imul(h, 0x01000193) >>> 0; }
    return u.length + ":" + h.toString(16);
  }
  function Error_(nombre) { function E(m) { var e = new Error(m); e.name = nombre; return e; } return E; }
  var CompileError = Error_("CompileError"), LinkError = Error_("LinkError"), RuntimeError = Error_("RuntimeError");
  function buscar(u) {
    var lista = g.__nucleosSinWasm || [];
    var h = huella(u);
    for (var i = 0; i < lista.length; i++) if (lista[i].huella === h) return lista[i];
    throw CompileError("Este navegador no tiene WebAssembly (¿Modo de aislamiento de iOS?) y no hay copia en JavaScript para este núcleo (" + h + ")");
  }
  function Module(bytes) {
    if (!(this instanceof Module)) throw new TypeError("WebAssembly.Module requiere new");
    this.__fabrica = buscar(bytesDe(bytes));
  }
  Module.exports = function (m) { return m.__fabrica.exportes.map(function (n) { return { name: n, kind: n === "memory" ? "memory" : "function" }; }); };
  Module.imports = function (m) { return []; };
  Module.customSections = function () { return []; };
  function Instance(modulo, importes) {
    if (!(this instanceof Instance)) throw new TypeError("WebAssembly.Instance requiere new");
    var ex = modulo.__fabrica.crear(importes || {});
    this.exports = Object.freeze(ex);
  }
  function instantiate(fuente, importes) {
    return new Promise(function (ok) {
      if (fuente instanceof Module) return ok(new Instance(fuente, importes));
      var m = new Module(fuente);
      ok({ module: m, instance: new Instance(m, importes) });
    });
  }
  g.WebAssembly = {
    __respaldo: true,
    Module: Module,
    Instance: Instance,
    Memory: function () { throw RuntimeError("WebAssembly.Memory no está disponible en el respaldo"); },
    Table: function () { throw RuntimeError("WebAssembly.Table no está disponible en el respaldo"); },
    Global: function () { throw RuntimeError("WebAssembly.Global no está disponible en el respaldo"); },
    CompileError: CompileError, LinkError: LinkError, RuntimeError: RuntimeError,
    validate: function (b) { try { buscar(bytesDe(b)); return true; } catch (e) { return false; } },
    compile: function (b) { return new Promise(function (ok) { ok(new Module(b)); }); },
    instantiate: instantiate,
    compileStreaming: function (r) { return Promise.resolve(r).then(function (x) { return x.arrayBuffer(); }).then(function (b) { return new Module(b); }); },
    instantiateStreaming: function (r, imp) { return Promise.resolve(r).then(function (x) { return x.arrayBuffer(); }).then(function (b) { return instantiate(b, imp); }); }
  };
})();
