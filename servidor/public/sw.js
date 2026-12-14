importScripts('/bd.js', '/sincronizacao.js');

// A versão sobe sempre que a interface muda: o activate apaga a cache anterior.
const CACHE_INTERFACE = 'interface-v2';
const FICHEIROS_INTERFACE = [
  '/',
  '/index.html',
  '/estilos.css',
  '/app.js',
  '/formulario.js',
  '/bd.js',
  '/sincronizacao.js',
  '/manifest.webmanifest',
  '/icones/reporta-192.png',
  '/icones/reporta-512.png',
];

self.addEventListener('install', (evento) => {
  evento.waitUntil(
    caches
      .open(CACHE_INTERFACE)
      .then((cache) => cache.addAll(FICHEIROS_INTERFACE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (evento) => {
  evento.waitUntil(
    caches
      .keys()
      .then((nomes) =>
        Promise.all(
          nomes
            .filter((nome) => nome !== CACHE_INTERFACE)
            .map((nome) => caches.delete(nome)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (evento) => {
  const { request } = evento;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Pedidos à API /v1/ nunca passam pela Cache API: o service worker não
  // intervém e o browser trata-os como sem service worker. Isto inclui as
  // navegações da entrada com o GitHub (/v1/auth/...), com os seus
  // redirecionamentos e cookies.
  if (url.pathname.startsWith('/v1/')) return;

  // Mosaicos do mapa e recursos externos usam network-only
  if (url.origin !== self.location.origin) {
    evento.respondWith(fetch(request));
    return;
  }

  // Interface local usa cache-first
  evento.respondWith(
    caches.match(request).then((emCache) => emCache || fetch(request)),
  );
});

let sincronizacaoEmCurso = null;

async function avisarPaginas(mensagem) {
  const paginas = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });
  for (const pagina of paginas) {
    pagina.postMessage(mensagem);
  }
}

function correrSincronizacaoSemDuplicar() {
  if (sincronizacaoEmCurso) return sincronizacaoEmCurso;

  sincronizacaoEmCurso = self
    .executarSincronizacao()
    .then(async (resultado) => {
      await avisarPaginas(resultado);
      return resultado;
    })
    .catch(async (erro) => {
      await avisarPaginas({
        tipo: 'erro-sincronizacao',
        mensagem: erro && erro.message ? erro.message : 'Falha de rede ou servidor.',
      });
      throw erro;
    })
    .finally(() => {
      sincronizacaoEmCurso = null;
    });

  return sincronizacaoEmCurso;
}

self.addEventListener('sync', (evento) => {
  if (evento.tag === 'sincronizar-reporta') {
    evento.waitUntil(correrSincronizacaoSemDuplicar());
  }
});

self.addEventListener('message', (evento) => {
  if (evento.data && evento.data.tipo === 'sincronizar') {
    // waitUntil mantém o service worker vivo até a sincronização terminar.
    evento.waitUntil(
      correrSincronizacaoSemDuplicar().catch(() => {
        // O erro já foi enviado às páginas por postMessage; quem repete é a página (backoff).
      }),
    );
  }
});