import type { NextConfig } from "next";
import { readFileSync } from "fs";
import path from "node:path";

function getAppVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync("./package.json", "utf8"));
    return pkg.version;
  } catch {
    return "1.0.0";
  }
}

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "i.pinimg.com",
        port: "",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "images.unsplash.com",
        port: "",
        pathname: "/**",
      },
    ],
  },
  output: "standalone",
  // El sidecar de escritorio copia `.next/standalone` tal cual: fijar la raiz de
  // trazado en este repo evita que Next anide la salida bajo la ruta del monorepo.
  outputFileTracingRoot: path.join(__dirname),
  // El shell de escritorio no viaja dentro del sidecar: si Next lo traza, el
  // sidecar se copia a si mismo y las rutas superan el limite de 260
  // caracteres de Windows (la instalacion fallaba).
  outputFileTracingExcludes: { "*": ["src-tauri/**"] },
  // El cliente MQTT solo existe en el sidecar de escritorio: no se empaqueta en
  // el bundle web ni se intenta resolver en el build de Vercel.
  serverExternalPackages: ["mqtt"],
  env: {
    NEXT_PUBLIC_APP_VERSION: getAppVersion(),
  },
};

export default nextConfig;
