import { fileURLToPath, URL } from "node:url";
import { readFileSync } from "node:fs";
import vue from "@vitejs/plugin-vue";
import { defineConfig, type Plugin } from "vite";

const local = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const release: { version: string } = JSON.parse(readFileSync(local("../../package.json"), "utf8"));

// Static HTML has a stable, server-versioned URL. All links between modules
// must point to the same URL, including imports back into the entry module.
function entryFacade(): Plugin {
  return {
    name: "birdbox-entry",
    generateBundle(_options, output) {
      const entry = Object.values(output).find(item => item.type === "chunk" && item.isEntry && item.name === "console");
      if (!entry) this.error("缺少控制台入口");
      this.emitFile({
        type: "asset", fileName: "app-root.js",
        source: "import " + JSON.stringify("./" + entry.fileName) + ";\n",
      });
    },
  };
}

export default defineConfig({
  publicDir: false,
  base: "/migrated/",
  plugins: [vue(), entryFacade()],
  define: { __BIRDBOX_VERSION__: JSON.stringify(release.version) },
  resolve: { alias: { "@birdbox/contracts": local("../../packages/contracts/src") } },
  build: {
    outDir: local("../../public/migrated"),
    emptyOutDir: true,
    cssCodeSplit: false,
    rollupOptions: {
      input: {
        console: local("./src/app/main.ts"),
        "theme-init": local("./src/theme-init.ts"),
      },
      output: {
        entryFileNames: chunk => chunk.name === "theme-init" ? "theme-init.js" : "chunks/[name]-[hash:12].js",
        chunkFileNames: "chunks/[name]-[hash:12].js",
        assetFileNames: asset => asset.names.some(name => name.endsWith(".css")) ? "console.css" : "[name]-[hash][extname]",
        manualChunks: id => id.includes("/node_modules/pinyin-pro/") ? "pinyin" : undefined,
      },
    },
  },
});
