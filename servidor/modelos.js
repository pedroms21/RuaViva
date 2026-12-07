const mongoose = require('mongoose');

const localizacaoSchema = new mongoose.Schema(
  {
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    precisao: { type: Number, required: true },
  },
  { _id: false },
);

const ocorrenciaSchema = new mongoose.Schema(
  {
    id: { type: Number, required: true, unique: true },
    categoria: { type: String, required: true },
    descricao: { type: String, required: true },
    localizacao: { type: localizacaoSchema, required: true },
    temFotografia: { type: Boolean, required: true, default: false },
    estado: {
      type: String,
      enum: ['aberta', 'em-resolucao', 'resolvida'],
      required: true,
      default: 'aberta',
    },
    comunicacoes: { type: Number, required: true, default: 1 },
    cidadaos: { type: [String], required: true, default: [] },
    criadaEm: { type: String, required: true },
    atualizadaEm: { type: String, required: true },
    versao: { type: Number, required: true },
  },
  {
    versionKey: false,
    toJSON: {
      transform(_doc, ret) {
        return {
          id: ret.id,
          categoria: ret.categoria,
          descricao: ret.descricao,
          localizacao: ret.localizacao,
          temFotografia: ret.temFotografia,
          estado: ret.estado,
          comunicacoes: ret.comunicacoes,
          criadaEm: ret.criadaEm,
          atualizadaEm: ret.atualizadaEm,
          versao: ret.versao,
        };
      },
    },
  },
);

ocorrenciaSchema.index({ categoria: 1, estado: 1 });
ocorrenciaSchema.index({ cidadaos: 1, versao: 1 });

const fotografiaSchema = new mongoose.Schema(
  {
    ocorrenciaId: { type: Number, required: true, unique: true },
    dados: { type: Buffer, required: true },
  },
  { versionKey: false },
);

const chaveIdempotenciaSchema = new mongoose.Schema(
  {
    cidadao: { type: String, required: true },
    chave: { type: String, required: true },
    impressao: { type: String, required: true },
    estado: { type: Number, required: true },
    corpo: { type: mongoose.Schema.Types.Mixed, required: true },
    location: { type: String },
    criadaEm: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

chaveIdempotenciaSchema.index({ cidadao: 1, chave: 1 }, { unique: true });
chaveIdempotenciaSchema.index({ criadaEm: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

const contadorSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    valor: { type: Number, required: true, default: 0 },
  },
  { versionKey: false },
);

const Ocorrencia = mongoose.model('Ocorrencia', ocorrenciaSchema);
const Fotografia = mongoose.model('Fotografia', fotografiaSchema);
const ChaveIdempotencia = mongoose.model('ChaveIdempotencia', chaveIdempotenciaSchema);
const Contador = mongoose.model('Contador', contadorSchema);

module.exports = {
  Ocorrencia,
  Fotografia,
  ChaveIdempotencia,
  Contador,
};