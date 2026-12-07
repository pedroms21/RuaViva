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

// Com a página aberta e visível, pede-se uma sincronização de 30 em 30 s para
// que as alterações feitas noutro lado (reforços de outros cidadãos, mudanças
// de estado) cheguem sem recarregar.
const INTERVALO_PULL_MS = 30 * 1000;

let cidadaoAtual = null;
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

  const [pendentes, minhas, ocorrencias] = await Promise.all([
    window.ReportaBD.lerPendentesDe(cidadaoAtual),
    window.ReportaBD.lerMinhasDe(cidadaoAtual),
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
    catSpan.textContent = nomeCategoria(p.categoria);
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
          cidadaoAtual,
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
      meta.textContent = `${nomeCategoria(oc.categoria)} · Atualizada em ${new Date(oc.atualizadaEm).toLocaleString('pt-PT')}`;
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
      } else if (dados.tipo === 'erro-sincronizacao') {
        await renderizarMinhasComunicacoes();
        agendarNovaTentativaPlanoB();
      }
    });
  }

  cidadaoAtual = await window.ReportaBD.obterCidadao();
  campoIdCidadao.textContent = cidadaoAtual;

  await carregarCategorias();

  const ctrlFormulario = inicializarFormulario({
    obterCategorias: () => categoriasAtuais,
    obterCidadao: () => cidadaoAtual,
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

  window.addEventListener('online', () => {
    atualizarIndicadorRede();
    pedirSync();
  });

  window.addEventListener('offline', () => {
    atualizarIndicadorRede();
    estadoApp.textContent = 'Sem ligação à rede. As comunicações ficam guardadas no dispositivo.';
  });

  document.addEventListener('visibilitychange', pedirSyncSePossivel);
  window.addEventListener('focus', pedirSyncSePossivel);
  setInterval(pedirSyncSePossivel, INTERVALO_PULL_MS);

  estadoApp.textContent = 'Aplicação pronta (funciona com e sem ligação).';

  if (navigator.onLine) {
    await pedirSync();
  }
}

iniciar();