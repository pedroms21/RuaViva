const express = require('express');
const path = require('node:path');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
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

function exigirCidadao(pedido, resposta, seguinte) {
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