const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { distanciaEmMetros } = require('./geo');

const app = express();
const porta = Number(process.env.PORT || 3000);

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

const FICHEIRO_DADOS = path.join(__dirname, 'dados.json');
const PREFIXO_JPEG = 'data:image/jpeg;base64,';
const LIMITE_FOTOGRAFIA = 300 * 1024; // 300 KB depois de descodificada
const VALIDADE_IDEMPOTENCIA = 24 * 60 * 60 * 1000; // 24 h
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
// Dados em memória, com cópia no ficheiro JSON
// ---------------------------------------------------------------------------

let versao = 0; // contador global; cada mudança de uma ocorrência recebe o valor seguinte
let proximoId = 1; // id numérico das ocorrências, como define o contrato
const ocorrencias = new Map(); // id -> Ocorrencia (esquema do contrato)
const fotografias = new Map(); // id da ocorrência -> data URL JPEG (guardada à parte)
const comunicacoes = new Map(); // UUID -> { id, ocorrenciaId, cidadao, em, comentario? }
const idempotencia = new Map(); // "cidadao chave" -> { impressao, estado, corpo, location, expiraEm }

function carregarDados() {
  if (!fs.existsSync(FICHEIRO_DADOS)) return;
  const dados = JSON.parse(fs.readFileSync(FICHEIRO_DADOS, 'utf8'));
  versao = dados.versao;
  proximoId = dados.proximoId;
  for (const ocorrencia of dados.ocorrencias) ocorrencias.set(ocorrencia.id, ocorrencia);
  for (const [id, fotografia] of dados.fotografias) fotografias.set(id, fotografia);
  for (const comunicacao of dados.comunicacoes) comunicacoes.set(comunicacao.id, comunicacao);
  for (const [chave, registo] of dados.idempotencia) idempotencia.set(chave, registo);
}

function guardarDados() {
  const agora = Date.now();
  for (const [chave, registo] of idempotencia) {
    if (registo.expiraEm <= agora) idempotencia.delete(chave);
  }
  fs.writeFileSync(FICHEIRO_DADOS, JSON.stringify({
    versao,
    proximoId,
    ocorrencias: [...ocorrencias.values()],
    fotografias: [...fotografias],
    comunicacoes: [...comunicacoes.values()],
    idempotencia: [...idempotencia],
  }));
}

// ---------------------------------------------------------------------------
// Simulação de falhas (desligada por omissão)
// ---------------------------------------------------------------------------

let pedidos503PorSimular = Number(process.env.SIMULAR_503) || 0;
let perderProximaResposta = process.env.SIMULAR_PERDA_RESPOSTA === '1';

function simular503(_pedido, resposta, seguinte) {
  if (pedidos503PorSimular <= 0) return seguinte();
  pedidos503PorSimular -= 1;
  resposta.set('Retry-After', '2');
  enviarErro(resposta, 503, 'INDISPONIVEL', 'O serviço está temporariamente indisponível. Tente de novo.');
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

function obterOcorrencia(idTexto) {
  return /^[1-9]\d*$/.test(idTexto) ? ocorrencias.get(Number(idTexto)) : undefined;
}

function jaComunicou(cidadao, ocorrenciaId) {
  for (const comunicacao of comunicacoes.values()) {
    if (comunicacao.cidadao === cidadao && comunicacao.ocorrenciaId === ocorrenciaId) return true;
  }
  return false;
}

function registarComunicacao(ocorrenciaId, cidadao, comentario) {
  const comunicacao = { id: crypto.randomUUID(), ocorrenciaId, cidadao, em: new Date().toISOString() };
  if (comentario !== undefined) comunicacao.comentario = comentario;
  comunicacoes.set(comunicacao.id, comunicacao);
}

function marcarAlteracao(ocorrencia) {
  versao += 1;
  ocorrencia.versao = versao;
  ocorrencia.atualizadaEm = new Date().toISOString();
}

// Função pura: não altera nada, só lê as ocorrências em memória.
// Devolve as semelhantes por ordem crescente de distância.
function procurarSemelhantes(categoria, localizacao, excluir = []) {
  const { raio } = procurarCategoria(categoria);
  const candidatas = [];
  for (const ocorrencia of ocorrencias.values()) {
    if (ocorrencia.categoria !== categoria) continue;
    if (ocorrencia.estado === 'resolvida') continue;
    if (excluir.includes(ocorrencia.id)) continue;
    const distancia = distanciaEmMetros(localizacao, ocorrencia.localizacao);
    if (distancia <= raio) candidatas.push({ ocorrencia, distancia });
  }
  return candidatas.sort((a, b) => a.distancia - b.distancia);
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
  pedido.chaveIdempotencia = `${pedido.cidadao} ${chave.toLowerCase()}`;
  seguinte();
}

// JSON com as chaves ordenadas, para que o mesmo corpo dê sempre o mesmo texto.
function jsonOrdenado(valor) {
  if (Array.isArray(valor)) return `[${valor.map(jsonOrdenado).join(',')}]`;
  if (valor !== null && typeof valor === 'object') {
    const pares = Object.keys(valor).sort().map((k) => `${JSON.stringify(k)}:${jsonOrdenado(valor[k])}`);
    return `{${pares.join(',')}}`;
  }
  return JSON.stringify(valor) ?? 'null';
}

// Resumo do pedido (rota + corpo) guardado com a chave, para comparar repetições.
function impressaoDoPedido(pedido) {
  const texto = `${pedido.method} ${pedido.path} ${jsonOrdenado(pedido.body ?? null)}`;
  return crypto.createHash('sha256').update(texto).digest('hex');
}

// Devolve true se já respondeu (repetição ou conflito).
function responderSeRepetido(pedido, resposta) {
  if (!pedido.chaveIdempotencia) return false;
  const registo = idempotencia.get(pedido.chaveIdempotencia);
  pedido.impressao = impressaoDoPedido(pedido);
  if (!registo || registo.expiraEm <= Date.now()) return false;
  if (registo.impressao !== pedido.impressao) {
    enviarErro(resposta, 409, 'CONFLITO_IDEMPOTENCIA', 'Esta Idempotency-Key já foi usada com um corpo diferente.');
    return true;
  }
  if (registo.location) resposta.set('Location', registo.location);
  resposta.set('Cache-Control', 'no-store').set('Idempotent-Replayed', 'true');
  resposta.status(registo.estado).json(registo.corpo);
  return true;
}

// Conclui um POST bem-sucedido: guarda a resposta para a chave, grava o ficheiro e responde.
function concluirPost(pedido, resposta, estado, corpo, location) {
  if (pedido.chaveIdempotencia) {
    idempotencia.set(pedido.chaveIdempotencia, {
      impressao: pedido.impressao,
      estado,
      corpo: structuredClone(corpo),
      location,
      expiraEm: Date.now() + VALIDADE_IDEMPOTENCIA,
    });
  }
  guardarDados();
  if (perderProximaResposta) {
    perderProximaResposta = false;
    pedido.socket.destroy();
    return;
  }
  if (location) resposta.set('Location', location);
  resposta.set('Cache-Control', 'no-store').status(estado).json(corpo);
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

app.get('/v1/ocorrencias/semelhantes', (pedido, resposta) => {
  const { categoria } = pedido.query;
  const lat = numeroDaQuery(pedido.query.lat);
  const lng = numeroDaQuery(pedido.query.lng);
  if (!procurarCategoria(categoria) || !coordenadasValidas(lat, lng)) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'Indique uma categoria válida e as coordenadas lat e lng.');
  }
  const candidatas = procurarSemelhantes(categoria, { lat, lng }).slice(0, MAXIMO_CANDIDATAS);
  resposta.set('Cache-Control', 'no-store').json({ candidatas });
});

app.get('/v1/ocorrencias/alteracoes', exigirCidadao, (pedido, resposta) => {
  const { desde } = pedido.query;
  if (typeof desde !== 'string' || !/^\d+$/.test(desde)) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'O parâmetro desde tem de ser um inteiro maior ou igual a 0.');
  }
  const minhas = new Set();
  for (const comunicacao of comunicacoes.values()) {
    if (comunicacao.cidadao === pedido.cidadao) minhas.add(comunicacao.ocorrenciaId);
  }
  const alteracoes = [...minhas]
    .map((id) => ocorrencias.get(id))
    .filter((ocorrencia) => ocorrencia.versao > Number(desde))
    .sort((a, b) => a.versao - b.versao);
  resposta.set('Cache-Control', 'no-store').json({ alteracoes, cursor: versao });
});

app.get('/v1/ocorrencias', (pedido, resposta) => {
  const partes = typeof pedido.query.bbox === 'string' ? pedido.query.bbox.split(',').map(numeroDaQuery) : [];
  const [oeste, sul, este, norte] = partes;
  const valida = partes.length === 4
    && coordenadasValidas(sul, oeste) && coordenadasValidas(norte, este)
    && oeste <= este && sul <= norte;
  if (!valida) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'O parâmetro bbox tem de ser oeste,sul,este,norte em graus.');
  }
  const dentro = [...ocorrencias.values()].filter(({ estado, localizacao: { lat, lng } }) =>
    estado !== 'resolvida' && lng >= oeste && lng <= este && lat >= sul && lat <= norte);
  resposta.set('Cache-Control', 'no-store').json(dentro);
});

app.post('/v1/ocorrencias', simular503, exigirCidadao, lerChaveIdempotencia, (pedido, resposta) => {
  const corpo = pedido.body;
  const erro = validarComunicacao(corpo);
  if (erro) return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', erro);
  if (responderSeRepetido(pedido, resposta)) return;

  // Daqui até concluirPost não há nenhum await: a procura e a escrita são atómicas.
  const [semelhante] = procurarSemelhantes(corpo.categoria, corpo.localizacao, corpo.recusadas ?? []);

  if (!semelhante) {
    const agora = new Date().toISOString();
    versao += 1;
    const { lat, lng, precisao } = corpo.localizacao;
    const ocorrencia = {
      id: proximoId++,
      categoria: corpo.categoria,
      descricao: corpo.descricao,
      localizacao: { lat, lng, precisao },
      temFotografia: corpo.fotografia !== undefined,
      estado: 'aberta',
      comunicacoes: 1,
      criadaEm: agora,
      atualizadaEm: agora,
      versao,
    };
    ocorrencias.set(ocorrencia.id, ocorrencia);
    if (corpo.fotografia !== undefined) fotografias.set(ocorrencia.id, corpo.fotografia);
    registarComunicacao(ocorrencia.id, pedido.cidadao);
    return concluirPost(pedido, resposta, 201, { resultado: 'criada', ocorrencia }, `/v1/ocorrencias/${ocorrencia.id}`);
  }

  const { ocorrencia } = semelhante;
  const location = `/v1/ocorrencias/${ocorrencia.id}`;
  if (jaComunicou(pedido.cidadao, ocorrencia.id)) {
    return concluirPost(pedido, resposta, 200, { resultado: 'ja-comunicada', ocorrencia }, location);
  }
  ocorrencia.comunicacoes += 1;
  marcarAlteracao(ocorrencia);
  registarComunicacao(ocorrencia.id, pedido.cidadao);
  concluirPost(pedido, resposta, 200, { resultado: 'reforcada', ocorrencia }, location);
});

app.post('/v1/ocorrencias/:id/reforcos', simular503, exigirCidadao, lerChaveIdempotencia, (pedido, resposta) => {
  const corpo = pedido.body ?? {};
  if (!eObjeto(corpo) || (corpo.comentario !== undefined && typeof corpo.comentario !== 'string')) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'O corpo só pode ter um comentario de texto.');
  }
  if (responderSeRepetido(pedido, resposta)) return;

  const ocorrencia = obterOcorrencia(pedido.params.id);
  if (!ocorrencia) return enviarErro(resposta, 404, 'OCORRENCIA_INEXISTENTE', 'A ocorrência indicada não existe.');
  if (ocorrencia.estado === 'resolvida') {
    return enviarErro(resposta, 410, 'OCORRENCIA_RESOLVIDA', 'A ocorrência foi resolvida e já não aceita reforços.');
  }
  if (jaComunicou(pedido.cidadao, ocorrencia.id)) {
    return concluirPost(pedido, resposta, 200, { resultado: 'ja-comunicada', ocorrencia });
  }
  ocorrencia.comunicacoes += 1;
  marcarAlteracao(ocorrencia);
  registarComunicacao(ocorrencia.id, pedido.cidadao, corpo.comentario);
  concluirPost(pedido, resposta, 201, { resultado: 'reforcada', ocorrencia });
});

app.get('/v1/ocorrencias/:id/fotografia', (pedido, resposta) => {
  const ocorrencia = obterOcorrencia(pedido.params.id);
  const fotografia = ocorrencia && fotografias.get(ocorrencia.id);
  if (!fotografia) {
    return enviarErro(resposta, 404, 'FOTOGRAFIA_INEXISTENTE', 'A ocorrência ou a respetiva fotografia não existe.');
  }
  const bytes = Buffer.from(fotografia.slice(PREFIXO_JPEG.length), 'base64');
  resposta.set('Cache-Control', 'no-store').type('image/jpeg').send(bytes);
});

app.patch('/v1/admin/ocorrencias/:id', exigirAdministrador, (pedido, resposta) => {
  const ocorrencia = obterOcorrencia(pedido.params.id);
  if (!ocorrencia) return enviarErro(resposta, 404, 'OCORRENCIA_INEXISTENTE', 'A ocorrência indicada não existe.');
  const estado = pedido.body?.estado;
  if (!ESTADOS.includes(estado)) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'O estado tem de ser aberta, em-resolucao ou resolvida.');
  }
  if (ocorrencia.estado !== estado) {
    ocorrencia.estado = estado;
    marcarAlteracao(ocorrencia);
    guardarDados();
  }
  resposta.set('Cache-Control', 'no-store').json(ocorrencia);
});

app.use(express.static(path.join(__dirname, 'public')));

app.use((_pedido, resposta) => {
  enviarErro(resposta, 404, 'ROTA_INEXISTENTE', 'A rota pedida não existe.');
});

// Erros do express (JSON mal formado, corpo grande demais, falhas inesperadas) também usam o esquema Erro.
app.use((erro, _pedido, resposta, _seguinte) => {
  if (erro.type && erro.status >= 400 && erro.status < 500) {
    return enviarErro(resposta, 400, 'PEDIDO_INVALIDO', 'O corpo do pedido não é JSON válido ou é demasiado grande.');
  }
  console.error(erro);
  enviarErro(resposta, 500, 'ERRO_INTERNO', 'Ocorreu um erro inesperado no servidor.');
});

carregarDados();

const servidor = app.listen(porta, '127.0.0.1', () => {
  console.log(`Reporta disponível em http://localhost:${servidor.address().port}/`);
});
