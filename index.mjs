import { PLUGIN_ID } from "./lib/config.mjs";
import { startUiServer } from "./lib/ui-server.mjs";

let started = null;

const plugin = {
  id: PLUGIN_ID,
  server: async (input, options) => {
    if (!started) {
      started = startUiServer({ port: options?.port, options, input })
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
