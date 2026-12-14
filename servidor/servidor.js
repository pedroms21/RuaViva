const express = require('express');
const path = require('node:path');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { distanciaEmMetros } = require('./geo');
const {
  Ocorrencia,
  Fotografia,
  ChaveIdempotencia,
  Contador,
} = require('./modelos');

const app = express();
const porta = Number(process.env.PORT || 3000);

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

const PREFIXO_JPEG = 'data:image/jpeg;base64,';
const LIMITE_FOTOGRAFIA = 300 * 1024; // 300 KB depois de descodificada
const MAXIMO_CANDIDATAS = 5;
const ESTADOS = ['aberta', 'em-resolucao', 'resolvida'];
const FORMATO_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Raios de deteção de duplicados, em metros (justificação em registo.md).
const CATEGORIAS = [
  { codigo: 'buraco', descricao: 'Buraco na via', raio: 15 },
  { codigo: 'semaforo', descricao: 'Semáforo avariado', raio: 30 },
  { codigo: 'iluminacao', descricao: 'Iluminação pública', raio: 20 },
  { codigo: 'sinalizacao', descricao: 'Sinalização danificada', raio: 20 },
  { codigo: 'outro', descricao: 'Outro problema', raio: 15 },
];

// Autenticação OAuth 2.0 com PKCE (etapa 4.6). O servidor faz de intermediário
// (backend for frontend): troca o código pelo token do GitHub, lê a conta e
// cria a sua própria sessão. O token do GitHub nunca sai do servidor.
const FORNECEDOR = 'github';
const URL_AUTORIZACAO = 'https://github.com/login/oauth/authorize';
const URL_TOKEN = 'https://github.com/login/oauth/access_token';
const URL_CONTA = 'https://api.github.com/user';
const COOKIE_OAUTH = 'oauth';
const COOKIE_SESSAO = 'sessao';
const DURACAO_OAUTH_MS = 10 * 60 * 1000;
const DURACAO_SESSAO_S = (Number(process.env.SESSAO_MINUTOS) || 7 * 24 * 60) * 60;
const OPCOES_COOKIE = { httpOnly: true, secure: true, sameSite: 'lax' };

// ---------------------------------------------------------------------------
// Simulação de falhas (desligada por omissão)
// ---------------------------------------------------------------------------

let pedidos503PorSimular = Number(process.env.SIMULAR_503) || 0;
const simularPerdaResposta = process.env.SIMULAR_PERDA_RESPOSTA === '1';
const chavesComPerdaSimulada = new Set();

function simular503(_pedido, resposta, seguinte) {
  if (pedidos503PorSimular <= 0) return seguinte();
  pedidos503PorSimular -= 1;
  resposta.set('Retry-After', '2');
  enviarErro(resposta, 503, 'INDISPONIVEL', 'O serviço está temporariamente indisponível. Tente de novo.');
}

// ---------------------------------------------------------------------------
// Contadores atómicos, versões e serialização por categoria
// ---------------------------------------------------------------------------

async function proximoContador(nome) {
  const registo = await Contador.findOneAndUpdate(
    { _id: nome },
    { $inc: { valor: 1 } },
    { new: true, upsert: true },
  );
  return registo.valor;
}

async function lerVersaoAtual() {
  const registo = await Contador.findById('versao').lean();
  return registo ? registo.valor : 0;
}

// Cada versão é pedida ao Contador com $inc, uma de cada vez e pela ordem dos
// pedidos, e fica "em curso" até terminar a escrita que a usa. O cursor de
// /alteracoes nunca passa de uma versão cuja escrita ainda não terminou: se
// passasse, o dispositivo avançava o cursor e nunca recebia essa alteração.
let filaVersoes = Promise.resolve();
const versoesEmCurso = new Set();
let ultimaVersaoAtribuida = 0;

function reservarVersao() {
  const reserva = filaVersoes
    .then(() => proximoContador('versao'))
    .then((versao) => {
      versoesEmCurso.add(versao);
      if (versao > ultimaVersaoAtribuida) ultimaVersaoAtribuida = versao;
      return versao;
    });
  filaVersoes = reserva.catch(() => {});
  return reserva;
}

async function comVersao(trabalho) {
  const versao = await reservarVersao();
  try {
    return await trabalho(versao);
  } finally {
    versoesEmCurso.delete(versao);
  }
}

// Maior versão abaixo da qual todas as escritas já terminaram.
function versaoEstavel() {
  if (versoesEmCurso.size === 0) return ultimaVersaoAtribuida;
  return Math.min(...versoesEmCurso) - 1;
}

const filasPorCategoria = new Map();

function serializarPorCategoria(categoria, tarefa) {
  const anterior = filasPorCategoria.get(categoria) || Promise.resolve();
  const seguinte = anterior.then(tarefa, tarefa);
  const limpeza = seguinte.then(() => {
    if (filasPorCategoria.get(categoria) === limpeza) {
      filasPorCategoria.delete(categoria);
    }
  }, () => {
    if (filasPorCategoria.get(categoria) === limpeza) {
      filasPorCategoria.delete(categoria);
    }
  });
  filasPorCategoria.set(categoria, limpeza);
  return seguinte;
}

// ---------------------------------------------------------------------------
// Auxiliares
// ---------------------------------------------------------------------------

function enviarErro(resposta, estado, codigo, mensagem) {
  resposta.set('Cache-Control', 'no-store').status(estado).json({ codigo, mensagem });
}

function procurarCategoria(codigo) {
  return CATEGORIAS.find((categoria) => categoria.codigo === codigo);
}

function eNumero(valor) {
  return typeof valor === 'number' && Number.isFinite(valor);
}

function numeroDaQuery(valor) {
  return typeof valor === 'string' && valor.trim() !== '' ? Number(valor) : NaN;
}

function coordenadasValidas(lat, lng) {
  return eNumero(lat) && lat >= -90 && lat <= 90 && eNumero(lng) && lng >= -180 && lng <= 180;
}

function localizacaoValida(localizacao) {
  return localizacao !== null && typeof localizacao === 'object'
    && coordenadasValidas(localizacao.lat, localizacao.lng)
    && eNumero(localizacao.precisao) && localizacao.precisao >= 0;
}

function eObjeto(valor) {
  return valor !== null && typeof valor === 'object' && !Array.isArray(valor);
}

function lerIdNumerico(idTexto) {
  return /^[1-9]\d*$/.test(idTexto) ? Number(idTexto) : null;
}

// Função pura: recebe as candidatas lidas da BD e decide com distanciaEmMetros e o raio.
function procurarSemelhantes(categoria, localizacao, excluir = [], candidatasBd = []) {
  const { raio } = procurarCategoria(categoria);
  const candidatas = [];
  for (const ocorrencia of candidatasBd) {
    if (ocorrencia.categoria !== categoria) continue;
    if (ocorrencia.estado === 'resolvida') continue;
    if (excluir.includes(ocorrencia.id)) continue;
    const distancia = distanciaEmMetros(localizacao, ocorrencia.localizacao);
    if (distancia <= raio) {
      candidatas.push({
        ocorrencia: ocorrencia.toJSON ? ocorrencia.toJSON() : ocorrencia,
        distancia,
      });
    }
  }
  return candidatas.sort((a, b) => a.distancia - b.distancia);
}

// ---------------------------------------------------------------------------
// Escritas de ocorrências
// ---------------------------------------------------------------------------

async function criarOcorrencia(corpo, cidadao) {
  const id = await proximoContador('ocorrenciaId');

  // A fotografia é gravada antes da ocorrência: uma ocorrência visível com
  // temFotografia: true tem sempre a fotografia disponível.
  if (corpo.fotografia !== undefined) {
    const dados = Buffer.from(corpo.fotografia.slice(PREFIXO_JPEG.length), 'base64');
    await Fotografia.create({ ocorrenciaId: id, dados });
  }

  return comVersao((versao) => {
    const agora = new Date().toISOString();
    const { lat, lng, precisao } = corpo.localizacao;
    return Ocorrencia.create({
      id,
      categoria: corpo.categoria,
      descricao: corpo.descricao,
      localizacao: { lat, lng, precisao },
      temFotografia: corpo.fotografia !== undefined,
      estado: 'aberta',
      comunicacoes: 1,
      cidadaos: [cidadao],
      criadaEm: agora,
      atualizadaEm: agora,
      versao,
    });
  });
}

// Reforço numa única operação atómica: só altera se a ocorrência não estiver
// resolvida e o cidadão ainda não constar. $max impede que uma escrita mais
// lenta, com versão menor, faça a versão da ocorrência andar para trás.
function reforcarAtomico(id, cidadao) {
  return comVersao((versao) => Ocorrencia.updateOne(
    { id, estado: { $ne: 'resolvida' }, cidadaos: { $ne: cidadao } },
    {
      $inc: { comunicacoes: 1 },
      $addToSet: { cidadaos: cidadao },
      $set: { atualizadaEm: new Date().toISOString() },
      $max: { versao },
    },
  ));
}

// ---------------------------------------------------------------------------
// Identificação
// ---------------------------------------------------------------------------

// O Express não lê cookies sem o cookie-parser, que não é uma dependência
// admitida: o cabeçalho Cookie é lido aqui ("nome=valor; nome=valor").
function lerCookies(pedido) {
  const cookies = {};
  for (const parte of (pedido.get('Cookie') || '').split(';')) {
    const separador = parte.indexOf('=');
    if (separador <= 0) continue;
    try {
      cookies[parte.slice(0, separador).trim()] = decodeURIComponent(parte.slice(separador + 1).trim());
    } catch {
      // valor mal codificado: o cookie é ignorado
    }
  }
  return cookies;
}

// Estado da sessão: 'ausente' (sem cookie), 'invalida' (assinatura errada ou
// expirada) ou 'valida', com a conta no formato <fornecedor>:<id>.
function lerSessao(pedido) {
  const token = lerCookies(pedido)[COOKIE_SESSAO];
  if (!token) return { estado: 'ausente' };
  try {
    const dados = jwt.verify(token, process.env.SESSAO_SEGREDO, { algorithms: ['HS256'] });
    if (typeof dados.sub !== 'string' || !dados.sub.startsWith(`${FORNECEDOR}:`)) {
      return { estado: 'invalida' };
    }
    return { estado: 'valida', conta: dados.sub, fornecedor: dados.fornecedor, nome: dados.nome };
  } catch {
    return { estado: 'invalida' };
  }
}

// Ordem: sessão válida → conta; sem cookie de sessão → X-Cidadao; sessão
// inválida ou expirada → 401 (o cliente pede ao cidadão para entrar de novo).
function exigirCidadao(pedido, resposta, seguinte) {
  const sessao = lerSessao(pedido);
  if (sessao.estado === 'valida') {
    pedido.cidadao = sessao.conta;
    return seguinte();
  }
  if (sessao.estado === 'invalida') {
    return enviarErro(resposta, 401, 'SESSAO_INVALIDA', 'A sessão expirou ou não é válida. Entre de novo.');
  }

  const cidadao = pedido.get('X-Cidadao');
  if (!cidadao || !FORMATO_UUID.test(cidadao)) {
    return enviarErro(resposta, 401, 'CIDADAO_EM_FALTA', 'O cabeçalho X-Cidadao está ausente ou não é um UUID válido.');
  }
  pedido.cidadao = cidadao.toLowerCase();
  seguinte();
}

function exigirAdministrador(pedido, resposta, seguinte) {
  const token = process.env.ADMIN_TOKEN;
  if (!token || pedido.get('X-Admin-Token') !== token) {
    return enviarErro(resposta, 403, 'TOKEN_ADMIN_INVALIDO', 'O token de administração está ausente ou é inválido.');
  }
  seguinte();
}

// ---------------------------------------------------------------------------
// Entrada com o GitHub: Authorization Code com PKCE, e sessão própria
// ---------------------------------------------------------------------------

function oauthConfigurado() {
  return Boolean(process.env.OAUTH_CLIENT_ID && process.env.OAUTH_CLIENT_SECRET
    && process.env.OAUTH_URL_RETORNO && process.env.SESSAO_SEGREDO);
}

// Volta à aplicação com o motivo numa query (?entrada=...), que a página mostra.
function voltarAAplicacao(resposta, motivo) {
  resposta.set('Cache-Control', 'no-store').redirect(302, `/?entrada=${motivo}`);
}

function textosIguais(a, b) {
  const bytesA = Buffer.from(String(a));
  const bytesB = Buffer.from(String(b));
  return bytesA.length === bytesB.length && crypto.timingSafeEqual(bytesA, bytesB);
}

// Troca o código pelo token (com o code_verifier) e lê o identificador da conta.
// O token só existe dentro desta função: não é guardado nem enviado ao cliente.
async function obterContaDoFornecedor(codigo, codeVerifier) {
  const respostaToken = await fetch(URL_TOKEN, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.OAUTH_CLIENT_ID,
      client_secret: process.env.OAUTH_CLIENT_SECRET,
      code: codigo,
      redirect_uri: process.env.OAUTH_URL_RETORNO,
      code_verifier: codeVerifier,
    }),
    signal: AbortSignal.timeout(10000),
  });
  const token = await respostaToken.json();
  if (!respostaToken.ok || !token.access_token) {
    throw new Error(token.error_description || token.error || `token: HTTP ${respostaToken.status}`);
  }

  const respostaConta = await fetch(URL_CONTA, {
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Reporta',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!respostaConta.ok) throw new Error(`conta: HTTP ${respostaConta.status}`);
  const conta = await respostaConta.json();
  if (!Number.isInteger(conta.id)) throw new Error('a resposta não tem o identificador da conta');
  return { conta: `${FORNECEDOR}:${conta.id}`, nome: conta.name || conta.login };
}

// A sessão é um JWT assinado com SESSAO_SEGREDO: tem a conta (sub), o nome e a
// expiração (exp), e nunca o token do fornecedor.
function criarSessao(resposta, { conta, nome }) {
  const token = jwt.sign(
    { sub: conta, fornecedor: FORNECEDOR, nome },
    process.env.SESSAO_SEGREDO,
    { algorithm: 'HS256', expiresIn: DURACAO_SESSAO_S },
  );
  resposta.cookie(COOKIE_SESSAO, token, { ...OPCOES_COOKIE, path: '/', maxAge: DURACAO_SESSAO_S * 1000 });
}

function apagarSessao(resposta) {
  resposta.clearCookie(COOKIE_SESSAO, { ...OPCOES_COOKIE, path: '/' });
}

// ---------------------------------------------------------------------------
// Idempotência
// ---------------------------------------------------------------------------

function lerChaveIdempotencia(pedido, resposta, seguinte) {
  const chave = pedido.get('Idempotency-Key');
  if (chave === undefined) return seguinte();
  if (!FORMATO_UUID.test(chave)) {
    return enviarErro(resposta, 400, 'CHAVE_IDEMPOTENCIA_INVALIDA', 'O cabeçalho Idempotency-Key tem de ser um UUID.');
  }
  pedido.chaveIdempotencia = chave.toLowerCase();
  seguinte();
}

function jsonOrdenado(valor) {
  if (Array.isArray(valor)) return `[${valor.map(jsonOrdenado).join(',')}]`;
  if (valor !== null && typeof valor === 'object') {
    const pares = Object.keys(valor).sort().map((k) => `${JSON.stringify(k)}:${jsonOrdenado(valor[k])}`);
    return `{${pares.join(',')}}`;
  }
  return JSON.stringify(valor) ?? 'null';
}

function impressaoDoPedido(pedido) {
  const texto = `${pedido.method} ${pedido.path} ${jsonOrdenado(pedido.body ?? null)}`;
  return crypto.createHash('sha256').update(texto).digest('hex');
}

async function responderSeRepetido(pedido, resposta) {
  if (!pedido.chaveIdempotencia) return false;
  pedido.impressao = pedido.impressao || impressaoDoPedido(pedido);
  const registo = await ChaveIdempotencia.findOne({
    cidadao: pedido.cidadao,
    chave: pedido.chaveIdempotencia,
  }).lean();

  if (!registo) return false;
  if (registo.impressao !== pedido.impressao) {
    enviarErro(resposta, 409, 'CONFLITO_IDEMPOTENCIA', 'Esta Idempotency-Key já foi usada com um corpo diferente.');
    return true;
  }
  if (registo.location) resposta.set('Location', registo.location);
  resposta.set('Cache-Control', 'no-store').set('Idempotent-Replayed', 'true');
  resposta.status(registo.estado).json(registo.corpo);
  return true;
}

async function concluirPost(pedido, resposta, estado, corpo, location) {
  const corpoLimpo = JSON.parse(JSON.stringify(corpo));
  if (pedido.chaveIdempotencia) {
    try {
      await ChaveIdempotencia.create({
        cidadao: pedido.cidadao,
        chave: pedido.chaveIdempotencia,
        impressao: pedido.impressao,
        estado,
        corpo: corpoLimpo,
        location,
      });
    } catch (erro) {
      if (erro && erro.code === 11000) {
        const tratado = await responderSeRepetido(pedido, resposta);
        if (tratado) return;
      }
      throw erro;
    }

    const chaveComposta = `${pedido.cidadao}:${pedido.chaveIdempotencia}`;
    if (simularPerdaResposta && !chavesComPerdaSimulada.has(chaveComposta)) {
      chavesComPerdaSimulada.add(chaveComposta);
      pedido.socket.destroy();
      return;
    }
  }

  if (location) resposta.set('Location', location);
  resposta.set('Cache-Control', 'no-store').status(estado).json(corpoLimpo);
}

// ---------------------------------------------------------------------------
// Validação do corpo de POST /v1/ocorrencias
// ---------------------------------------------------------------------------

function validarComunicacao(corpo) {
  if (!eObjeto(corpo)) return 'O corpo do pedido tem de ser um objeto JSON.';
  if (!procurarCategoria(corpo.categoria)) return 'A categoria não é válida.';
  if (typeof corpo.descricao !== 'string' || corpo.descricao.length < 10 || corpo.descricao.length > 500) {
    return 'A descrição tem de ter entre 10 e 500 caracteres.';
  }
  if (!localizacaoValida(corpo.localizacao)) return 'A localização não é válida.';
  if (corpo.fotografia !== undefined) {
    if (typeof corpo.fotografia !== 'string' || !corpo.fotografia.startsWith(PREFIXO_JPEG)) {
      return 'A fotografia tem de ser um data URL JPEG.';
    }
    const base64 = corpo.fotografia.slice(PREFIXO_JPEG.length);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return 'A fotografia não está em base64 válido.';
    if (Buffer.from(base64, 'base64').length > LIMITE_FOTOGRAFIA) {
      return 'A fotografia não pode ter mais de 300 KB.';
    }
  }
  if (corpo.recusadas !== undefined) {
    const valido = Array.isArray(corpo.recusadas) && corpo.recusadas.every((id) => Number.isInteger(id) && id >= 1);
    if (!valido) return 'O campo recusadas tem de ser uma lista de identificadores.';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Rotas /v1
// ---------------------------------------------------------------------------

app.use('/v1', express.json({ limit: '1mb' }));

app.get('/v1/categorias', (_pedido, resposta) => {
  resposta.set('Cache-Control', 'public, max-age=86400').json(CATEGORIAS);
});

app.get('/v1/ocorrencias/semelhantes', async (pedido, resposta) => {
  const { categoria } = pedido.query;
  const lat = numeroDaQuery(pedido.query.lat);
  const lng = numeroDaQuery(pedido.query.lng);
  if (!procurarCategoria(categoria) || !coordenadasValidas(lat, lng)) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'Indique uma categoria válida e as coordenadas lat e lng.');
  }
  const candidatasBd = await Ocorrencia.find({ categoria, estado: { $ne: 'resolvida' } });
  const candidatas = procurarSemelhantes(categoria, { lat, lng }, [], candidatasBd).slice(0, MAXIMO_CANDIDATAS);
  resposta.set('Cache-Control', 'no-store').json({ candidatas });
});

app.get('/v1/ocorrencias/alteracoes', exigirCidadao, async (pedido, resposta) => {
  const { desde } = pedido.query;
  if (typeof desde !== 'string' || !/^\d+$/.test(desde)) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'O parâmetro desde tem de ser um inteiro maior ou igual a 0.');
  }
  // O cursor é fixado antes da leitura: tudo o que tem versão até ele já está
  // escrito, e o que vier depois fica para o pedido seguinte.
  const cursor = versaoEstavel();
  const alteracoes = await Ocorrencia.find({
    cidadaos: pedido.cidadao,
    versao: { $gt: Number(desde), $lte: cursor },
  }).sort({ versao: 1 });
  resposta.set('Cache-Control', 'no-store').json({ alteracoes, cursor });
});

app.get('/v1/ocorrencias', async (pedido, resposta) => {
  const partes = typeof pedido.query.bbox === 'string' ? pedido.query.bbox.split(',').map(numeroDaQuery) : [];
  const [oeste, sul, este, norte] = partes;
  const valida = partes.length === 4
    && coordenadasValidas(sul, oeste) && coordenadasValidas(norte, este)
    && oeste <= este && sul <= norte;
  if (!valida) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'O parâmetro bbox tem de ser oeste,sul,este,norte em graus.');
  }
  const dentro = await Ocorrencia.find({
    estado: { $ne: 'resolvida' },
    'localizacao.lng': { $gte: oeste, $lte: este },
    'localizacao.lat': { $gte: sul, $lte: norte },
  });
  resposta.set('Cache-Control', 'no-store').json(dentro);
});

app.post('/v1/ocorrencias', simular503, exigirCidadao, lerChaveIdempotencia, async (pedido, resposta) => {
  const corpo = pedido.body;
  const erro = validarComunicacao(corpo);
  if (erro) return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', erro);
  if (await responderSeRepetido(pedido, resposta)) return;

  // Secção procurar → decidir → escrever: uma comunicação de cada vez por
  // categoria (justificação em registo.md, «Antes de avançar» da 4.2).
  await serializarPorCategoria(corpo.categoria, async () => {
    if (await responderSeRepetido(pedido, resposta)) return;

    const excluir = [...(corpo.recusadas ?? [])];

    for (;;) {
      const candidatasBd = await Ocorrencia.find({
        categoria: corpo.categoria,
        estado: { $ne: 'resolvida' },
      });
      const [semelhante] = procurarSemelhantes(
        corpo.categoria,
        corpo.localizacao,
        excluir,
        candidatasBd,
      );

      if (!semelhante) {
        const ocorrencia = await criarOcorrencia(corpo, pedido.cidadao);
        return concluirPost(
          pedido,
          resposta,
          201,
          { resultado: 'criada', ocorrencia },
          `/v1/ocorrencias/${ocorrencia.id}`,
        );
      }

      const idAlvo = semelhante.ocorrencia.id;
      const location = `/v1/ocorrencias/${idAlvo}`;
      const resultadoUpdate = await reforcarAtomico(idAlvo, pedido.cidadao);
      const ocorrencia = await Ocorrencia.findOne({ id: idAlvo });

      if (resultadoUpdate.modifiedCount === 1) {
        return concluirPost(pedido, resposta, 200, { resultado: 'reforcada', ocorrencia }, location);
      }

      if (ocorrencia && ocorrencia.estado !== 'resolvida' && ocorrencia.cidadaos.includes(pedido.cidadao)) {
        return concluirPost(pedido, resposta, 200, { resultado: 'ja-comunicada', ocorrencia }, location);
      }

      // A ocorrência foi resolvida entre a procura e o reforço (o PATCH de
      // administração não passa pela fila da categoria). Deixa de contar como
      // semelhante e procura-se de novo.
      excluir.push(idAlvo);
    }
  });
});

app.post('/v1/ocorrencias/:id/reforcos', simular503, exigirCidadao, lerChaveIdempotencia, async (pedido, resposta) => {
  const corpo = pedido.body ?? {};
  if (!eObjeto(corpo) || (corpo.comentario !== undefined && typeof corpo.comentario !== 'string')) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'O corpo só pode ter um comentario de texto.');
  }
  if (await responderSeRepetido(pedido, resposta)) return;

  const ocorrenciaId = lerIdNumerico(pedido.params.id);
  if (!ocorrenciaId) {
    return enviarErro(resposta, 404, 'OCORRENCIA_INEXISTENTE', 'A ocorrência indicada não existe.');
  }

  const resultadoUpdate = await reforcarAtomico(ocorrenciaId, pedido.cidadao);
  const ocorrencia = await Ocorrencia.findOne({ id: ocorrenciaId });
  if (!ocorrencia) {
    return enviarErro(resposta, 404, 'OCORRENCIA_INEXISTENTE', 'A ocorrência indicada não existe.');
  }

  if (resultadoUpdate.modifiedCount === 1) {
    return concluirPost(pedido, resposta, 201, { resultado: 'reforcada', ocorrencia });
  }

  if (ocorrencia.estado === 'resolvida') {
    return enviarErro(resposta, 410, 'OCORRENCIA_RESOLVIDA', 'A ocorrência foi resolvida e já não aceita reforços.');
  }

  return concluirPost(pedido, resposta, 200, { resultado: 'ja-comunicada', ocorrencia });
});

app.get('/v1/ocorrencias/:id/fotografia', async (pedido, resposta) => {
  const ocorrenciaId = lerIdNumerico(pedido.params.id);
  if (!ocorrenciaId) {
    return enviarErro(resposta, 404, 'FOTOGRAFIA_INEXISTENTE', 'A ocorrência ou a respetiva fotografia não existe.');
  }
  const fotografia = await Fotografia.findOne({ ocorrenciaId }).lean();
  if (!fotografia || !fotografia.dados) {
    return enviarErro(resposta, 404, 'FOTOGRAFIA_INEXISTENTE', 'A ocorrência ou a respetiva fotografia não existe.');
  }
  resposta.set('Cache-Control', 'no-store').type('image/jpeg').send(fotografia.dados.buffer || fotografia.dados);
});

app.patch('/v1/admin/ocorrencias/:id', exigirAdministrador, async (pedido, resposta) => {
  const ocorrenciaId = lerIdNumerico(pedido.params.id);
  if (!ocorrenciaId) {
    return enviarErro(resposta, 404, 'OCORRENCIA_INEXISTENTE', 'A ocorrência indicada não existe.');
  }
  const estado = pedido.body?.estado;
  if (!ESTADOS.includes(estado)) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'O estado tem de ser aberta, em-resolucao ou resolvida.');
  }

  let ocorrencia = await Ocorrencia.findOne({ id: ocorrenciaId });
  if (!ocorrencia) {
    return enviarErro(resposta, 404, 'OCORRENCIA_INEXISTENTE', 'A ocorrência indicada não existe.');
  }

  if (ocorrencia.estado !== estado) {
    const atualizada = await comVersao((versao) => Ocorrencia.findOneAndUpdate(
      { id: ocorrenciaId, estado: { $ne: estado } },
      { $set: { estado, atualizadaEm: new Date().toISOString() }, $max: { versao } },
      { new: true },
    ));
    ocorrencia = atualizada || await Ocorrencia.findOne({ id: ocorrenciaId });
  }

  resposta.set('Cache-Control', 'no-store').json(ocorrencia);
});

// ① A página navega para aqui. Geram-se o state e o code_verifier, que ficam num
// cookie HttpOnly de 10 minutos só visível em /v1/auth, e o browser segue para o
// GitHub com o code_challenge = BASE64URL(SHA-256(code_verifier)). Sem scope, o
// GitHub só dá acesso aos dados públicos da conta, que é o mínimo necessário.
app.get(`/v1/auth/${FORNECEDOR}/inicio`, (_pedido, resposta) => {
  if (!oauthConfigurado()) return voltarAAplicacao(resposta, 'indisponivel');

  const state = crypto.randomBytes(16).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  resposta.cookie(COOKIE_OAUTH, `${state}.${codeVerifier}`, {
    ...OPCOES_COOKIE,
    path: '/v1/auth',
    maxAge: DURACAO_OAUTH_MS,
  });

  const destino = new URL(URL_AUTORIZACAO);
  destino.search = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.OAUTH_CLIENT_ID,
    redirect_uri: process.env.OAUTH_URL_RETORNO,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  }).toString();
  resposta.set('Cache-Control', 'no-store').redirect(302, destino.href);
});

// ② O GitHub devolve o browser para aqui com ?code&state (ou ?error=...).
app.get(`/v1/auth/${FORNECEDOR}/retorno`, async (pedido, resposta) => {
  // O cookie temporário é apagado em qualquer caso: só serve para uma tentativa.
  const [stateGuardado, codeVerifier] = (lerCookies(pedido)[COOKIE_OAUTH] || '').split('.');
  resposta.clearCookie(COOKIE_OAUTH, { ...OPCOES_COOKIE, path: '/v1/auth' });

  const { state, code, error } = pedido.query;
  if (!stateGuardado || !codeVerifier || typeof state !== 'string' || !textosIguais(state, stateGuardado)) {
    return enviarErro(resposta, 400, 'STATE_INVALIDO', 'O pedido de entrada não é válido ou expirou. Volte a entrar a partir da aplicação.');
  }
  if (error) return voltarAAplicacao(resposta, error === 'access_denied' ? 'recusada' : 'falhou');
  if (typeof code !== 'string' || code === '') return voltarAAplicacao(resposta, 'falhou');

  try {
    criarSessao(resposta, await obterContaDoFornecedor(code, codeVerifier));
  } catch (erro) {
    console.error(`Entrada com ${FORNECEDOR} falhou: ${erro.message}`);
    return voltarAAplicacao(resposta, 'falhou');
  }
  resposta.set('Cache-Control', 'no-store').redirect(302, '/');
});

app.get('/v1/sessao', (pedido, resposta) => {
  const sessao = lerSessao(pedido);
  resposta.set('Cache-Control', 'no-store');
  if (sessao.estado !== 'valida') {
    if (sessao.estado === 'invalida') apagarSessao(resposta);
    return resposta.json({ autenticado: false });
  }
  resposta.json({ autenticado: true, fornecedor: sessao.fornecedor, nome: sessao.nome, conta: sessao.conta });
});

// Sair só apaga o cookie: as pendentes e o histórico ficam no dispositivo.
app.delete('/v1/sessao', (_pedido, resposta) => {
  apagarSessao(resposta);
  resposta.set('Cache-Control', 'no-store').status(204).end();
});

app.use(express.static(path.join(__dirname, 'public')));

app.use((_pedido, resposta) => {
  enviarErro(resposta, 404, 'ROTA_INEXISTENTE', 'A rota pedida não existe.');
});

app.use((erro, _pedido, resposta, _seguinte) => {
  if (erro.type && erro.status >= 400 && erro.status < 500) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'O corpo do pedido não é JSON válido ou é demasiado grande.');
  }
  console.error(erro);
  enviarErro(resposta, 500, 'ERRO_INTERNO', 'Ocorreu um erro inesperado no servidor.');
});

// ---------------------------------------------------------------------------
// Arranque com ligação obrigatória ao MongoDB
// ---------------------------------------------------------------------------

async function iniciar() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('Erro: a variável de ambiente MONGODB_URI não está definida.');
    process.exit(1);
  }

  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    ultimaVersaoAtribuida = await lerVersaoAtual();
    console.log('Ligação ao MongoDB estabelecida.');
  } catch (erro) {
    console.error(`Erro ao ligar ao MongoDB (${uri}): ${erro.message}`);
    process.exit(1);
  }

  const servidor = app.listen(porta, '127.0.0.1', () => {
    console.log(`Reporta disponível em http://localhost:${servidor.address().port}/`);
  });
}

iniciar();