import { cloudflare } from "@cloudflare/vite-plugin";

import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  server: {
    // Hostヘッダで対象のサブドメインを指定して確認できるように、開発サーバーで受け付ける
    allowedHosts: [".hiroxto.net"],
  },
});
