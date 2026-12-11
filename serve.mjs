import { startServer } from "./lib/server.mjs";

const port = Number(process.env.MAGPIE_KEY_USAGE_PORT) || undefined;
const service = await startServer({ port, options: {} });
console.log(`[magpie-page-key-usage] listening on http://127.0.0.1:${service.port}`);

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await service.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
