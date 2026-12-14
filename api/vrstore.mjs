let initialization;

export default async function handler(request, response) {
  let app;
  try {
    initialization ??= import('../dist/server.js').then(({ createVercelApp }) => createVercelApp());
    app = await initialization;
  } catch (error) {
    initialization = undefined;
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(error.code)
      ? error.code
      : undefined;
    const configuration = typeof error?.message === 'string'
      ? /^Configuração inválida em ([A-Z0-9_, ]+)$/.exec(error.message)?.[1]
      : undefined;
    console.error(JSON.stringify({ event: 'vrstore_startup_failed', code, configuration }));
    response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    response.end('O serviço está temporariamente indisponível.');
    return;
  }
  app.server.emit('request', request, response);
}
