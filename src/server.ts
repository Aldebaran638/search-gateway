import { configHome } from './config.ts';
import { createGatewayHttpServer } from './http.ts';
import { providerTransport } from './provider-transport.ts';
import { GatewayService } from './service.ts';

process.umask(0o077);

const host = process.env.SEARCH_GATEWAY_HOST ?? '127.0.0.1';
const portRaw = process.env.SEARCH_GATEWAY_PORT ?? '4785';
const port = Number(portRaw);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`无效端口：${portRaw}`);
  process.exit(1);
}
const home = configHome();
const autoSync = process.env.SEARCH_GATEWAY_NO_SYNC !== '1';
const transport = providerTransport();
const service = new GatewayService({ home, autoSync, fetchImpl: transport.fetchImpl });
if (autoSync) service.startSyncLoop();
const server = createGatewayHttpServer(service);

let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  server.close(() => {
    service.stop();
    void transport.close().finally(() => process.exit(0));
  });
  setTimeout(() => {
    service.stop();
    process.exit(0);
  }, 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.on('error', (error) => {
  console.error('监听失败：', error.message);
  service.stop();
  process.exit(1);
});

server.listen(port, host, () => {
  console.log(`Search Gateway 正在监听 http://${host}:${port}`);
});
