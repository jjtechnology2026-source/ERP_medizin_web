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
 * Gráfico de tendencia de ventas del panel.
 *
 * Vive en su propio módulo para que `recharts` (~101 KB gzip) no viaje en la
 * carga inicial del panel: la pantalla se usa para leer los números, y el
 * gráfico queda debajo. `modules/panel/index.tsx` lo monta con `next/dynamic`
 * y `ssr:false` sólo cuando hay datos que dibujar.
 *
 * Mover esto de vuelta al panel principal devuelve la librería al arranque:
 * medido, era el 19% del peso de /panel.
 */
export default function SalesTrendChart({
  data,
}: {
  data: Array<{ month: string; ventas: number }>;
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
