(function (global) {
  const NOME_BD = 'reporta-bd';
  const VERSAO_BD = 1;

  function abrirBD() {
    return new Promise((resolve, reject) => {
      const pedido = indexedDB.open(NOME_BD, VERSAO_BD);

      pedido.onupgradeneeded = (evento) => {
        const bd = evento.target.result;

        if (!bd.objectStoreNames.contains('ocorrencias')) {
          const lojaOcorrencias = bd.createObjectStore('ocorrencias', { keyPath: 'id' });
          lojaOcorrencias.createIndex('porEstado', 'estado', { unique: false });
        }

        if (!bd.objectStoreNames.contains('pendentes')) {
          const lojaPendentes = bd.createObjectStore('pendentes', {
            keyPath: 'idLocal',
            autoIncrement: true,
          });
          lojaPendentes.createIndex('porCidadao', 'cidadao', { unique: false });
        }

        if (!bd.objectStoreNames.contains('minhas')) {
          const lojaMinhas = bd.createObjectStore('minhas', { keyPath: 'idLocal' });
          lojaMinhas.createIndex('porOcorrencia', 'ocorrenciaId', { unique: false });
        }

        if (!bd.objectStoreNames.contains('meta')) {
          bd.createObjectStore('meta', { keyPath: 'chave' });
        }
      };

      pedido.onsuccess = () => resolve(pedido.result);
      pedido.onerror = () => reject(pedido.error);
    });
  }

  function executarTransacao(nomesLojas, modo, trabalho) {
    return abrirBD().then(
      (bd) =>
        new Promise((resolve, reject) => {
          const tx = bd.transaction(nomesLojas, modo);
          let resultado;

          tx.oncomplete = () => {
            bd.close();
            resolve(resultado);
          };
          tx.onerror = () => {
            bd.close();
            reject(tx.error);
          };
          tx.onabort = () => {
            bd.close();
            reject(tx.error || new Error('Transação abortada.'));
          };

          Promise.resolve(trabalho(tx))
            .then((valor) => {
              resultado = valor;
            })
            .catch((erro) => {
              try {
                tx.abort();
              } catch (_) {
                // ignora se já terminou
              }
              reject(erro);
            });
        }),
    );
  }

  function pedidoParaPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // --- Meta (cidadao, categorias, cursor:<cidadao>) ---

  function lerMeta(chave) {
    return executarTransacao(['meta'], 'readonly', async (tx) => {
      const registo = await pedidoParaPromise(tx.objectStore('meta').get(chave));
      return registo ? registo.valor : undefined;
    });
  }

  function guardarMeta(chave, valor) {
    return executarTransacao(['meta'], 'readwrite', async (tx) => {
      await pedidoParaPromise(tx.objectStore('meta').put({ chave, valor }));
      return valor;
    });
  }

  async function obterCidadao() {
    const existente = await lerMeta('cidadao');
    if (existente) return existente;
    const novo = crypto.randomUUID();
    return executarTransacao(['meta'], 'readwrite', async (tx) => {
      const loja = tx.objectStore('meta');
      const atual = await pedidoParaPromise(loja.get('cidadao'));
      if (atual && atual.valor) return atual.valor;
      await pedidoParaPromise(loja.put({ chave: 'cidadao', valor: novo }));
      return novo;
    });
  }

  async function obterCursor(cidadao) {
    const valor = await lerMeta(`cursor:${cidadao}`);
    return typeof valor === 'number' ? valor : 0;
  }

  // --- Pendentes ---

  function acrescentarPendente(dados, cidadao) {
    return executarTransacao(['pendentes'], 'readwrite', async (tx) => {
      const loja = tx.objectStore('pendentes');
      const registo = {
        ...dados,
        chave: crypto.randomUUID(),
        cidadao,
        criadaEm: new Date().toISOString(),
        tentativas: 0,
        ultimaTentativa: null,
        erro: null,
        codigoErro: null,
      };
      const idLocal = await pedidoParaPromise(loja.add(registo));
      return { ...registo, idLocal };
    });
  }

  function lerPendentesDe(cidadao) {
    return executarTransacao(['pendentes'], 'readonly', async (tx) => {
      const indice = tx.objectStore('pendentes').index('porCidadao');
      const lista = await pedidoParaPromise(indice.getAll(cidadao));
      return lista.sort((a, b) => a.idLocal - b.idLocal);
    });
  }

  function registarTentativa(idLocal) {
    return executarTransacao(['pendentes'], 'readwrite', async (tx) => {
      const loja = tx.objectStore('pendentes');
      const atual = await pedidoParaPromise(loja.get(idLocal));
      if (!atual) return null;
      atual.tentativas = (atual.tentativas || 0) + 1;
      atual.ultimaTentativa = new Date().toISOString();
      await pedidoParaPromise(loja.put(atual));
      return atual;
    });
  }

  function marcarErro(idLocal, mensagem, codigoErro = null) {
    return executarTransacao(['pendentes'], 'readwrite', async (tx) => {
      const loja = tx.objectStore('pendentes');
      const atual = await pedidoParaPromise(loja.get(idLocal));
      if (!atual) return null;
      atual.erro = mensagem;
      atual.codigoErro = codigoErro;
      await pedidoParaPromise(loja.put(atual));
      return atual;
    });
  }

  function removerPendente(idLocal) {
    return executarTransacao(['pendentes'], 'readwrite', async (tx) => {
      await pedidoParaPromise(tx.objectStore('pendentes').delete(idLocal));
    });
  }

  // --- Confirmação e sincronização atómicas ---

  function confirmarPendente(idLocal, resultado, ocorrencia) {
    return executarTransacao(['pendentes', 'minhas', 'ocorrencias'], 'readwrite', async (tx) => {
      await pedidoParaPromise(tx.objectStore('pendentes').delete(idLocal));
      await pedidoParaPromise(
        tx.objectStore('minhas').put({
          idLocal,
          ocorrenciaId: ocorrencia.id,
          resultado,
          enviadaEm: new Date().toISOString(),
        }),
      );
      await pedidoParaPromise(tx.objectStore('ocorrencias').put(ocorrencia));
    });
  }

  function aplicarAlteracoes(cidadao, alteracoes, cursor) {
    return executarTransacao(['ocorrencias', 'meta'], 'readwrite', async (tx) => {
      const lojaOcorrencias = tx.objectStore('ocorrencias');
      for (const ocorrencia of alteracoes) {
        await pedidoParaPromise(lojaOcorrencias.put(ocorrencia));
      }
      await pedidoParaPromise(
        tx.objectStore('meta').put({ chave: `cursor:${cidadao}`, valor: cursor }),
      );
    });
  }

  // --- Leituras para a interface ---

  function lerOcorrencias() {
    return executarTransacao(['ocorrencias'], 'readonly', (tx) =>
      pedidoParaPromise(tx.objectStore('ocorrencias').getAll()),
    );
  }

  function lerMinhas() {
    return executarTransacao(['minhas'], 'readonly', (tx) =>
      pedidoParaPromise(tx.objectStore('minhas').getAll()),
    );
  }

  function guardarOcorrencias(lista) {
    return executarTransacao(['ocorrencias'], 'readwrite', async (tx) => {
      const loja = tx.objectStore('ocorrencias');
      for (const ocorrencia of lista) {
        await pedidoParaPromise(loja.put(ocorrencia));
      }
    });
  }

  global.ReportaBD = {
    abrirBD,
    lerMeta,
    guardarMeta,
    obterCidadao,
    obterCursor,
    acrescentarPendente,
    lerPendentesDe,
    registarTentativa,
    marcarErro,
    removerPendente,
    confirmarPendente,
    aplicarAlteracoes,
    lerOcorrencias,
    lerMinhas,
    guardarOcorrencias,
  };
})(typeof self !== 'undefined' ? self : this);