import { inicializarFormulario } from './formulario.js';

const CATEGORIAS_OMISSAO = [
  { codigo: 'buraco', descricao: 'Buraco na via', raio: 15 },
  { codigo: 'semaforo', descricao: 'Semáforo avariado', raio: 30 },
  { codigo: 'iluminacao', descricao: 'Iluminação pública', raio: 20 },
  { codigo: 'sinalizacao', descricao: 'Sinalização danificada', raio: 20 },
  { codigo: 'outro', descricao: 'Outro problema', raio: 15 },
];

// Tempo de espera, em milissegundos, depois de `falhas` falhas seguidas (1, 2, 3…)
function tempoDeEspera(falhas) {
  const segundos = [1, 2, 4, 8, 16, 32, 60];
  const base = segundos[Math.min(falhas, segundos.length) - 1];
  const variacao = 0.7 + Math.random() * 0.6; // entre 70 % e 130 % do valor base
  return Math.round(base * variacao * 1000);
}

const estadoApp = document.getElementById('estado-app');
const indicadorRede = document.getElementById('indicador-rede');
const botaoSincronizar = document.getElementById('botao-sincronizar');
const listaMinhas = document.getElementById('lista-minhas');
const resumoFila = document.getElementById('resumo-fila');
const campoIdCidadao = document.getElementById('id-cidadao');
const ligacaoEntrar = document.getElementById('ligacao-entrar');
const nomeSessao = document.getElementById('nome-sessao');
const botaoSair = document.getElementById('botao-sair');
const estadoArmazenamento = document.getElementById('estado-armazenamento');

const MENSAGENS_ENTRADA = {
  recusada: 'A entrada com o GitHub foi cancelada. Pode continuar a comunicar sem conta.',
  falhou: 'Não foi possível entrar com o GitHub. Tente de novo.',
  indisponivel: 'A entrada com conta não está configurada neste servidor.',
};

// Com a página aberta e visível, pede-se uma sincronização de 30 em 30 s para
// que as alterações feitas noutro lado (reforços de outros cidadãos, mudanças
// de estado) cheguem sem recarregar.
const INTERVALO_PULL_MS = 30 * 1000;

let cidadaoAtual = null; // UUID do dispositivo (identidade anónima)
let sessaoAtual = { autenticado: false };
let pedirNovaEntrada = false;
let categoriasAtuais = [...CATEGORIAS_OMISSAO];
let usaPlanoB = false;
let falhasSeguidas = 0;
let temporizadorBackoff = null;

function atualizarIndicadorRede() {
  if (navigator.onLine) {
    indicadorRede.textContent = '● Com rede';
  } else {
    indicadorRede.textContent = '○ Sem rede (modo offline)';
  }
}

// Identidade com que se cria uma pendente nova: a conta, se houver sessão (a
// última conhecida, guardada em meta, também serve sem rede), ou o UUID.
function identidadeAtual() {
  return sessaoAtual.autenticado ? sessaoAtual.conta : cidadaoAtual;
}

function descreverIdentidade(cidadao) {
  return window.ReportaBD.eConta(cidadao) ? 'Conta GitHub' : 'Sem conta';
}

function mostrarSessao() {
  const autenticado = sessaoAtual.autenticado;
  ligacaoEntrar.hidden = autenticado;
  ligacaoEntrar.textContent = pedirNovaEntrada ? 'Entrar de novo' : 'Entrar com GitHub';
  nomeSessao.hidden = !autenticado;
  nomeSessao.textContent = autenticado ? `Conta: ${sessaoAtual.nome}` : '';
  botaoSair.hidden = !autenticado;
}

// Pergunta ao servidor pela sessão e guarda o resultado em meta. Sem rede (ou
// se o pedido falhar), fica a última sessão conhecida.
async function atualizarSessao() {
  if (navigator.onLine) {
    try {
      const resposta = await fetch('/v1/sessao');
      if (resposta.ok) {
        await window.ReportaBD.guardarMeta('sessao', await resposta.json());
      }
    } catch (_) {
      // sem resposta: mantém-se a sessão guardada
    }
  }
  sessaoAtual = await window.ReportaBD.lerSessao();
  if (sessaoAtual.autenticado) pedirNovaEntrada = false;
  mostrarSessao();
}

// Sair apaga o cookie de sessão no servidor. As pendentes e o histórico ficam:
// as pendentes da conta esperam que o cidadão volte a entrar.
async function sair() {
  try {
    const resposta = await fetch('/v1/sessao', { method: 'DELETE' });
    if (resposta.status !== 204) throw new Error(`HTTP ${resposta.status}`);
  } catch (_) {
    estadoApp.textContent = 'Sem ligação ao servidor não é possível sair. Tente de novo com rede.';
    return;
  }
  await window.ReportaBD.guardarMeta('sessao', { autenticado: false });
  sessaoAtual = { autenticado: false };
  mostrarSessao();
  estadoApp.textContent = 'Saiu da conta. As comunicações por enviar e o histórico continuam neste dispositivo.';
  await renderizarMinhasComunicacoes();
}

// Mensagem do regresso do GitHub (?entrada=...), que depois sai do endereço.
function mostrarMotivoEntrada() {
  const motivo = new URLSearchParams(window.location.search).get('entrada');
  if (!motivo) return;
  estadoApp.textContent = MENSAGENS_ENTRADA[motivo] || MENSAGENS_ENTRADA.falhou;
  window.history.replaceState(null, '', '/');
}

// Pede ao browser que não apague o IndexedDB e a cache quando falta espaço.
async function pedirArmazenamentoPersistente() {
  if (!navigator.storage || !navigator.storage.persist) {
    estadoArmazenamento.textContent = 'sem suporte para armazenamento persistente';
    return;
  }
  const persistente = (await navigator.storage.persisted()) || (await navigator.storage.persist());
  console.info(`[Armazenamento] navigator.storage.persist(): ${persistente}`);
  estadoArmazenamento.textContent = persistente
    ? 'persistente (o browser não o apaga sozinho)'
    : 'não persistente (o browser pode apagá-lo se faltar espaço)';
}

function traduzirEstadoOcorrencia(estado) {
  if (estado === 'em-resolucao') return 'Em resolução';
  if (estado === 'resolvida') return 'Resolvida';
  return 'Aberta';
}

function nomeCategoria(codigo) {
  const cat = categoriasAtuais.find((c) => c.codigo === codigo);
  return cat ? cat.descricao : codigo;
}

async function enviarMensagemSw(mensagem) {
  if (!('serviceWorker' in navigator)) return;
  const registo = await navigator.serviceWorker.ready;
  const destino = registo.active || navigator.serviceWorker.controller;
  if (destino) {
    destino.postMessage(mensagem);
  }
}

async function pedirSync() {
  if (!('serviceWorker' in navigator)) return;
  const registo = await navigator.serviceWorker.ready;

  if (!usaPlanoB && 'SyncManager' in window && registo.sync) {
    try {
      await registo.sync.register('sincronizar-reporta');
      return;
    } catch (_) {
      usaPlanoB = true;
    }
  } else {
    usaPlanoB = true;
  }

  await enviarMensagemSw({ tipo: 'sincronizar' });
}

function agendarNovaTentativaPlanoB() {
  if (!usaPlanoB || !navigator.onLine) return;
  if (temporizadorBackoff) clearTimeout(temporizadorBackoff);

  falhasSeguidas += 1;
  const esperaMs = tempoDeEspera(falhasSeguidas);
  console.info(
    `[Plano B] Tentativa falhada (${falhasSeguidas}). Próxima tentativa em ${esperaMs} ms.`,
  );
  estadoApp.textContent = `Falha ao sincronizar. Nova tentativa automática em ${(esperaMs / 1000).toFixed(1)} s…`;

  temporizadorBackoff = setTimeout(() => {
    temporizadorBackoff = null;
    pedirSync();
  }, esperaMs);
}

// Pedido de sincronização que não interfere com o backoff: se já há uma nova
// tentativa agendada, é ela que manda.
function pedirSyncSePossivel() {
  if (document.visibilityState !== 'visible' || !navigator.onLine) return;
  if (temporizadorBackoff) return;
  pedirSync();
}

async function carregarCategorias() {
  const guardadas = await window.ReportaBD.lerMeta('categorias');
  if (Array.isArray(guardadas) && guardadas.length > 0) {
    categoriasAtuais = guardadas;
  }

  if (navigator.onLine) {
    try {
      const resposta = await fetch('/v1/categorias');
      if (resposta.ok) {
        const remotas = await resposta.json();
        if (Array.isArray(remotas) && remotas.length > 0) {
          categoriasAtuais = remotas;
          await window.ReportaBD.guardarMeta('categorias', remotas);
        }
      }
    } catch (_) {
      // Mantém as categorias guardadas em IndexedDB
    }
  }
}

async function renderizarMinhasComunicacoes() {
  if (!cidadaoAtual) return;

  // Tudo o que foi comunicado neste dispositivo, sem conta e com conta: sair
  // não apaga as pendentes nem o histórico.
  const [pendentes, minhas, ocorrencias] = await Promise.all([
    window.ReportaBD.lerPendentes(),
    window.ReportaBD.lerMinhas(),
    window.ReportaBD.lerOcorrencias(),
  ]);

  const mapaOcorrencias = new Map(ocorrencias.map((o) => [o.id, o]));
  const porEnviar = pendentes.filter((p) => !p.erro).length;
  resumoFila.textContent =
    porEnviar > 0 ? `${porEnviar} por enviar` : 'Tudo sincronizado';

  listaMinhas.innerHTML = '';

  if (pendentes.length === 0 && minhas.length === 0) {
    const vazio = document.createElement('li');
    vazio.className = 'item-meta';
    vazio.textContent = 'Ainda não registou nenhuma comunicação neste dispositivo.';
    listaMinhas.appendChild(vazio);
    return;
  }

  // 1. Mostrar primeiro as pendentes (mais recentes primeiro)
  for (const p of [...pendentes].sort((a, b) => b.idLocal - a.idLocal)) {
    const li = document.createElement('li');
    li.className = 'item-comunicacao';

    const topo = document.createElement('div');
    topo.className = 'item-topo';

    const etiqueta = document.createElement('span');
    if (p.erro) {
      etiqueta.className = 'etiqueta-estado etiqueta-erro';
      etiqueta.textContent = `✕ Erro: ${p.erro}`;
    } else {
      etiqueta.className = 'etiqueta-estado etiqueta-pendente';
      const n = p.tentativas || 0;
      etiqueta.textContent = `⏳ Por enviar (${n} ${n === 1 ? 'tentativa' : 'tentativas'})`;
    }
    topo.appendChild(etiqueta);

    const catSpan = document.createElement('span');
    catSpan.className = 'item-meta';
    catSpan.textContent = `${nomeCategoria(p.categoria)} · ${descreverIdentidade(p.cidadao)}`;
    topo.appendChild(catSpan);
    li.appendChild(topo);

    const desc = document.createElement('p');
    desc.className = 'item-descricao';
    desc.textContent =
      p.tipo === 'reforco'
        ? `Reforço da ocorrência n.º ${p.ocorrenciaId}: ${p.descricao || ''}`
        : p.descricao;
    li.appendChild(desc);

    if (p.codigoErro === 410 && p.tipo === 'reforco') {
      const btnNova = document.createElement('button');
      btnNova.type = 'button';
      btnNova.className = 'botao-secundario';
      btnNova.textContent = 'Comunicar como nova ocorrência';
      btnNova.addEventListener('click', async () => {
        btnNova.disabled = true;
        // A ocorrência resolvida já não é candidata no servidor; segue em
        // `recusadas` apenas para deixar explícita a decisão do cidadão.
        await window.ReportaBD.substituirPendente(
          p.idLocal,
          {
            tipo: 'ocorrencia',
            categoria: p.categoria,
            descricao: p.descricao || 'Problema reaberto na via pública.',
            localizacao: p.localizacao,
            fotografia: p.fotografia || null,
            recusadas: [p.ocorrenciaId],
          },
          p.cidadao, // a nova pendente mantém a identidade da original
        );
        await renderizarMinhasComunicacoes();
        await pedirSync();
      });
      li.appendChild(btnNova);
    }

    listaMinhas.appendChild(li);
  }

  // 2. Mostrar as comunicações já confirmadas pelo servidor
  for (const m of [...minhas].sort((a, b) => b.idLocal - a.idLocal)) {
    const oc = mapaOcorrencias.get(m.ocorrenciaId);
    const li = document.createElement('li');
    li.className = 'item-comunicacao';

    const topo = document.createElement('div');
    topo.className = 'item-topo';

    const etiqueta = document.createElement('span');
    etiqueta.className = 'etiqueta-estado etiqueta-confirmada';

    const totalCom = oc ? oc.comunicacoes : 1;
    if (m.resultado === 'criada') {
      etiqueta.textContent = `✓ Criada — n.º ${m.ocorrenciaId}`;
    } else if (m.resultado === 'reforcada') {
      etiqueta.textContent = `✓ Juntada à n.º ${m.ocorrenciaId} (${totalCom} comunicações)`;
    } else {
      etiqueta.textContent = `✓ Já tinha comunicado — n.º ${m.ocorrenciaId} (${totalCom} comunicações)`;
    }
    topo.appendChild(etiqueta);

    if (oc) {
      const estadoOc = document.createElement('span');
      estadoOc.className = 'estado-ocorrencia';
      estadoOc.textContent = traduzirEstadoOcorrencia(oc.estado);
      topo.appendChild(estadoOc);
    }

    li.appendChild(topo);

    if (oc) {
      const desc = document.createElement('p');
      desc.className = 'item-descricao';
      desc.textContent = oc.descricao;
      li.appendChild(desc);

      const meta = document.createElement('div');
      meta.className = 'item-meta';
      meta.textContent = `${nomeCategoria(oc.categoria)} · ${descreverIdentidade(m.cidadao)} · Atualizada em ${new Date(oc.atualizadaEm).toLocaleString('pt-PT')}`;
      li.appendChild(meta);
    }

    listaMinhas.appendChild(li);
  }
}

async function iniciar() {
  atualizarIndicadorRede();

  if ('serviceWorker' in navigator) {
    await navigator.serviceWorker.register('/sw.js');

    navigator.serviceWorker.addEventListener('message', async (evento) => {
      const dados = evento.data;
      if (!dados) return;

      if (dados.tipo === 'sincronizado') {
        falhasSeguidas = 0;
        if (temporizadorBackoff) {
          clearTimeout(temporizadorBackoff);
          temporizadorBackoff = null;
        }
        estadoApp.textContent =
          `Sincronizado: ${dados.criadas} criada(s), ${dados.reforcadas} reforçada(s), ` +
          `${dados.recebidas} atualização(ões) recebida(s).`;
        await renderizarMinhasComunicacoes();
      } else if (dados.tipo === 'sessao-expirada') {
        // Não é uma falha: não há backoff. As pendentes da conta esperam por
        // uma nova entrada; depois dela, o arranque da página pede o sync.
        falhasSeguidas = 0;
        if (temporizadorBackoff) {
          clearTimeout(temporizadorBackoff);
          temporizadorBackoff = null;
        }
        pedirNovaEntrada = true;
        await atualizarSessao();
        estadoApp.textContent =
          'A sessão terminou e há comunicações da conta por enviar. Entre de novo para as enviar; nada foi apagado.';
        await renderizarMinhasComunicacoes();
      } else if (dados.tipo === 'erro-sincronizacao') {
        await renderizarMinhasComunicacoes();
        agendarNovaTentativaPlanoB();
      }
    });
  }

  cidadaoAtual = await window.ReportaBD.obterCidadao();
  campoIdCidadao.textContent = cidadaoAtual;

  await atualizarSessao();
  botaoSair.addEventListener('click', sair);
  await carregarCategorias();

  const ctrlFormulario = inicializarFormulario({
    obterCategorias: () => categoriasAtuais,
    obterCidadao: () => identidadeAtual(),
    aoGravarPendente: async () => {
      estadoApp.textContent = 'Comunicação guardada localmente (Por enviar).';
      await renderizarMinhasComunicacoes();
      await pedirSync();
    },
  });

  ctrlFormulario.atualizarCategorias();
  await renderizarMinhasComunicacoes();

  botaoSincronizar.addEventListener('click', () => {
    estadoApp.textContent = 'A sincronizar…';
    enviarMensagemSw({ tipo: 'sincronizar' });
  });

  window.addEventListener('online', async () => {
    atualizarIndicadorRede();
    await atualizarSessao();
    pedirSync();
  });

  // Entrar exige ir ao GitHub: sem rede, avisa em vez de abrir uma página de erro.
  ligacaoEntrar.addEventListener('click', (evento) => {
    if (navigator.onLine) return;
    evento.preventDefault();
    estadoApp.textContent = 'Para entrar com o GitHub é preciso ligação à rede.';
  });

  window.addEventListener('offline', () => {
    atualizarIndicadorRede();
    estadoApp.textContent = 'Sem ligação à rede. As comunicações ficam guardadas no dispositivo.';
  });

  document.addEventListener('visibilitychange', pedirSyncSePossivel);
  window.addEventListener('focus', pedirSyncSePossivel);
  setInterval(pedirSyncSePossivel, INTERVALO_PULL_MS);

  estadoApp.textContent = 'Aplicação pronta (funciona com e sem ligação).';
  mostrarMotivoEntrada();
  pedirArmazenamentoPersistente();

  // Também é aqui que, depois de uma nova entrada com o GitHub (o retorno
  // recarrega a página), se pede o sync das pendentes que esperavam pela conta.
  if (navigator.onLine) {
    await pedirSync();
  }
}

iniciar();