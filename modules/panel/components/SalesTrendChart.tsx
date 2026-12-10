"use client";

import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from "recharts";

/**
 * La tendencia de ventas del panel, aislada para que `recharts` no entre en la
 * carga inicial de la ruta.
 *
 * `recharts` pesaba 345 KB sin comprimir / 99 KB gzip y viajaba en el primer
 * chunk de `/panel` aunque el gráfico sólo se dibuja cuando hay más de un mes de
 * datos. Como módulo propio se importa con `next/dynamic`, así que se descarga
 * después de que la pantalla ya es usable.
 */
export default function SalesTrendChart({
  data,
}: {
  data: { month: string; ventas: number; ordenes: number }[];
}) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data}>
        <defs>
          <linearGradient id="colorVentas" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.2} />
            <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
        <XAxis
          dataKey="month"
          tick={{ fontSize: 11, fontWeight: 700, fill: "#94a3b8" }}
          axisLine={false}
          tickLine={false}
        />
        <YAxis
          tick={{ fontSize: 10, fontWeight: 700, fill: "#94a3b8" }}
          axisLine={false}
          tickLine={false}
        />
        <Tooltip
          contentStyle={{
            borderRadius: 16,
            border: "1px solid #e2e8f0",
            fontSize: 12,
            fontWeight: 700,
          }}
        />
        <Area
          type="monotone"
          dataKey="ventas"
          stroke="#3b82f6"
          strokeWidth={2.5}
          fill="url(#colorVentas)"
          name="Ventas ($)"
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}
