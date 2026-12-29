import { loadConfig } from './config.js';
import { configureLogging, getLogger } from './log.js';
import { createIngest } from './server.js';

// Folders 755, files 644: the reader (nginx) runs as another user.
process.umask(0o022);

const log = getLogger('darkroom-ingest');

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (error) {
  configureLogging({});
  log.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
configureLogging({ level: config.logLevel });

const ingest = createIngest({ config, log });
const port = await ingest.start();
log.info(
  `listening on :${port}, writing under ${config.root} (max ${Math.round(config.maxUploadBytes / 1048576)} MiB per file, ` +
    `${Math.round(config.maxTotalBytes / 1073741824)} GiB total, ${Math.round(config.minFreeBytes / 1073741824)} GiB kept free)`,
);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log.info(`${signal}: shutting down`);
    void ingest.stop().then(() => process.exit(0));
  });
}
