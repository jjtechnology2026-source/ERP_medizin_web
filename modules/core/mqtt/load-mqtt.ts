/**
 * load-mqtt.ts
 *
 * Carga perezosa de la librería `mqtt`.
 *
 * Importarla arriba metía todo el bundle de `mqtt` (~392 KB sin comprimir /
 * ~113 KB gzip) en el chunk inicial de todas las rutas del ERP, porque
 * `advanced-service.ts` se importa estáticamente desde providers y stores que
 * viven en el layout. Con `import()` la librería queda en un chunk aparte que
 * sólo se descarga cuando se abre una conexión real.
 */

type MqttModule = typeof import("mqtt");

let mqttModulePromise: Promise<MqttModule> | null = null;

/**
 * Resuelve el módulo `mqtt` una sola vez por proceso/pestaña.
 *
 * En el navegador el paquete publica un bundle ESM cuyo único export es
 * `default`; en el servidor publica un bundle CJS con named exports. Se acepta
 * cualquiera de las dos formas.
 */
export function loadMqtt(): Promise<MqttModule> {
  if (!mqttModulePromise) {
    mqttModulePromise = import("mqtt")
      .then((mod) => {
        const candidate = mod as MqttModule & { default?: MqttModule };
        return (typeof candidate?.connect === "function" ? candidate : candidate.default) as MqttModule;
      })
      .catch((error) => {
        // Si la descarga falla, no dejamos cacheado el rechazo: la próxima
        // reconexión tiene que poder reintentar.
        mqttModulePromise = null;
        throw error;
      });
  }
  return mqttModulePromise;
}
