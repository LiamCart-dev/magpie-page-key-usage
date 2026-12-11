import { PLUGIN_ID } from "./lib/config.mjs";
import { startServer } from "./lib/server.mjs";

let started = null;

const plugin = {
  id: PLUGIN_ID,
  server: async (input, options) => {
    if (!started) {
      started = startServer({ port: options?.port, options, input })
        .then((service) => ({ ok: true, port: service.port }))
        .catch((error) => {
          started = null;
          throw error;
        });
    }
    return await started;
  },
};

export default plugin;
