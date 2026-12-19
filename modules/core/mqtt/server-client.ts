import type { MqttClient } from "mqtt";
import { loadMqtt } from "./load-mqtt";

const brokerUrl = "wss://mqtt-broker-production-7352.up.railway.app:443/mqtt";
const baseOptions = {
  username: "medizin",
  password: "Medizin12",
  clean: true,
  reconnectPeriod: 5000,
  connectTimeout: 30000,
};

let client: MqttClient | null = null;

export function getMqttClient(): MqttClient | null {
  return client;
}

export async function connectMqtt(pharmacyId: string): Promise<MqttClient> {
  // `mqtt` se importa bajo demanda para no meter la librería (~392 KB) en el
  // chunk inicial de las rutas que nunca abren una conexión.
  const mqtt = await loadMqtt();

  if (client) {
    client.end(true);
  }

  const next = mqtt.connect(brokerUrl, {
    ...baseOptions,
    clientId: `medizin_terminal_${pharmacyId}`,
  });
  client = next;

  next.on("connect", () => {
    console.log("✅ [MQTT] Conectado al broker");
    next.subscribe([
      `pharmacy/${pharmacyId}/insert_inventory`,
      `pharmacy/${pharmacyId}/update_inventory`,
      `pharmacy/${pharmacyId}/decrease_inventory`,
    ], { qos: 1 });
  });

  next.on("error", (err) => {
    console.error("❌ [MQTT] Error:", err);
  });

  return next;
}
