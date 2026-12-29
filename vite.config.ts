import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { fileURLToPath } from "url";
import { execSync } from "child_process";
import { readFileSync } from "fs";
import runtimeErrorOverlay from "@replit/vite-plugin-runtime-error-modal";
import { metaImagesPlugin } from "./vite-plugin-meta-images";

// import.meta.dirname only exists since Node 20.11.
const rootDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * App version shown in the footer: major.minor from package.json, patch = number of commits, so it
 * goes up with every commit (e.g. 1.0.168), plus the short commit hash. APP_VERSION / APP_COMMIT
 * override it where git is not available.
 */
const git = (args: string) => {
  try {
    return execSync(`git ${args}`, { cwd: rootDir, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
};
const [major = "1", minor = "0"] = JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf-8")).version.split(".");
const commitCount = git("rev-list --count HEAD");
const appVersion = process.env.APP_VERSION || (commitCount ? `${major}.${minor}.${commitCount}` : "dev");
const appCommit = process.env.APP_COMMIT || git("rev-parse --short HEAD");

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __APP_COMMIT__: JSON.stringify(appCommit),
  },
  plugins: [
    react(),
    runtimeErrorOverlay(),
    tailwindcss(),
    metaImagesPlugin(),
    ...(process.env.NODE_ENV !== "production" &&
    process.env.REPL_ID !== undefined
      ? [
          await import("@replit/vite-plugin-cartographer").then((m) =>
            m.cartographer(),
          ),
          await import("@replit/vite-plugin-dev-banner").then((m) =>
            m.devBanner(),
          ),
        ]
      : []),
  ],
  resolve: {
    alias: {
      "@": path.resolve(rootDir, "client", "src"),
      "@shared": path.resolve(rootDir, "shared"),
      "@assets": path.resolve(rootDir, "attached_assets"),
    },
  },
  css: {
    postcss: {
      plugins: [],
    },
  },
  root: path.resolve(rootDir, "client"),
  build: {
    outDir: path.resolve(rootDir, "dist/public"),
    emptyOutDir: true,
  },
  server: {
    host: "0.0.0.0",
    allowedHosts: true,
    fs: {
      strict: true,
      deny: ["**/.*"],
    },
  },
});
