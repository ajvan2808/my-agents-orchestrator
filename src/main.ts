import { createApp } from './app';
import { curateInbox } from './curate';
import { loadConfig } from './config';
import { startJobs } from './jobs';
import { detectPublicIp, isLoopbackHost, publishedUrls } from './network';
import { getSource, syncSource } from './sources';
import { createHash, randomBytes } from 'node:crypto';

const [cmd, ...rest] = process.argv.slice(2);
const cfg = loadConfig();

function usage(): never {
  console.error(
    [
      'commands:',
      '  serve                         run the gateway (MCP, probes, dashboard)',
      '  reindex                       rebuild the card index from knowledge/cards',
      '  ask "<question>" [projects]   run one question through the full pipeline (may call the LLM)',
      '  curate                        process the inbox now',
      '  sync <source-id>              sync one source now',
      '  worker-add <name> [p1,p2]     create a worker token in the DB (prints it once)',
    ].join('\n'),
  );
  process.exit(2);
}

async function main() {
  switch (cmd) {
    case 'reindex': {
      const app = createApp(cfg);
      console.log(`Indexed ${await app.start()} cards from ${cfg.root} -> ${cfg.dbFile}`);
      break;
    }
    case 'ask': {
      if (!rest[0]) usage();
      const app = createApp(cfg);
      await app.start();
      const r = await app.service.ask({ question: rest[0], depth: 1 }, { name: 'cli', projects: (rest[1] ?? '').split(',').filter(Boolean) });
      console.log(JSON.stringify(r, null, 2));
      break;
    }
    case 'curate': {
      const app = createApp(cfg);
      await app.start();
      console.log(JSON.stringify(await curateInbox(app.kb), null, 2));
      break;
    }
    case 'sync': {
      if (!rest[0]) usage();
      const app = createApp(cfg);
      await app.start();
      if (!getSource(app.kb, rest[0])) throw new Error(`unknown source ${rest[0]} (add it in the dashboard first)`);
      console.log(JSON.stringify(await syncSource(app.kb, rest[0]), null, 2));
      break;
    }
    case 'worker-add': {
      if (!rest[0]) usage();
      const app = createApp(cfg);
      await app.start();
      const token = `koa_${randomBytes(24).toString('base64url')}`;
      app.kb.db
        .prepare('INSERT INTO workers (name, token_hash, projects, created) VALUES (?,?,?,?)')
        .run(rest[0], createHash('sha256').update(token).digest('hex'), JSON.stringify((rest[1] ?? '').split(',').filter(Boolean)), new Date().toISOString());
      console.log(`worker ${rest[0]} created. Token (shown once): ${token}`);
      break;
    }
    case 'serve': {
      if (cfg.tokens.size === 0 && !cfg.adminToken) {
        console.error('Set KOA_ADMIN_TOKEN (to manage workers in the dashboard) and/or KOA_TOKENS="alice:<secret>:projX". Example:\n  KOA_ADMIN_TOKEN=change-me npm run dev');
        process.exit(2);
      }
      if (cfg.mode === 'vps' && !cfg.publicUrl) {
        const ip = await detectPublicIp();
        if (ip) cfg.publicUrl = `${cfg.tlsCert && cfg.tlsKey ? 'https' : 'http'}://${ip}:${cfg.port}`;
      }
      const app = createApp(cfg);
      console.log(`Indexed ${await app.start()} cards`);
      const stop = startJobs(app.kb);
      app.server.listen(cfg.port, cfg.host, () => {
        console.log(`koa gateway listening on ${cfg.host}:${cfg.port}`);
        console.log(`            MCP:       http://${cfg.host}:${cfg.port}/mcp`);
        console.log(`            dashboard: http://${cfg.host}:${cfg.port}/dashboard ${cfg.adminToken ? '' : '(disabled: no KOA_ADMIN_TOKEN)'}`);
        console.log(`            embedder: ${app.kb.embedder.name} · claude bin: ${cfg.claudeBin}`);
        const urls = publishedUrls(cfg);
        if (isLoopbackHost(cfg.host)) console.log('            workers:   this machine only (KOA_HOST=127.0.0.1)');
        else {
          console.log(`            workers:   other machines connect with a worker token at${urls.map((u) => `\n              ${u}`).join('') || '\n              (no network address detected)'}${cfg.mode === 'vps' && urls.length === 0 ? '\n              KOA_MODE=vps: no public IP found. Set KOA_PUBLIC_URL=http://<public-ip>:' + cfg.port : ''}`);
          if (!(cfg.tlsCert && cfg.tlsKey)) console.log('            note:      plain HTTP: tokens cross the network unencrypted. Fine on a trusted network; set KOA_TLS_CERT/KOA_TLS_KEY otherwise.');
        }
      });
      const shutdown = () => {
        stop();
        app.server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 2000).unref();
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      break;
    }
    default:
      usage();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
