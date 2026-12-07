const LIMITE_FOTOGRAFIA_BYTES = 300 * 1024;

// Centro inicial do mapa, só para o enquadrar: não é usado como localização.
const CENTRO_MAPA = [40.281, -7.504];

// Coordenadas escritas à mão não têm medição de precisão: assume-se um valor
// conservador, pior do que todos os raios, para que a interface avise.
const PRECISAO_MANUAL = 50;

// Num toque no mapa, o erro é de alguns píxeis; converte-se para metros com a
// escala do zoom atual (metros por píxel nos mosaicos do OpenStreetMap).
const TOLERANCIA_TOQUE_PX = 10;

const URL_LEAFLET_JS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
const URL_LEAFLET_CSS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
let carregamentoLeaflet = null;

// Se a página abriu sem rede, o Leaflet não carregou; quando a rede voltar,
// tenta-se de novo sem recarregar a página.
function garantirLeaflet() {
  if (typeof window.L !== 'undefined') return Promise.resolve(true);
  if (carregamentoLeaflet) return carregamentoLeaflet;

  carregamentoLeaflet = new Promise((resolve) => {
    if (!document.querySelector(`link[href="${URL_LEAFLET_CSS}"]`)) {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = URL_LEAFLET_CSS;
      document.head.appendChild(css);
    }
    const script = document.createElement('script');
    script.src = URL_LEAFLET_JS;
    script.onload = () => resolve(true);
    script.onerror = () => {
      script.remove();
      carregamentoLeaflet = null;
      resolve(false);
    };
    document.head.appendChild(script);
  });
  return carregamentoLeaflet;
}

function precisaoDoMapa(mapa, lat) {
  const metrosPorPixel = (156543.03 * Math.cos((lat * Math.PI) / 180)) / 2 ** mapa.getZoom();
  return Math.max(3, Math.round(metrosPorPixel * TOLERANCIA_TOQUE_PX));
}

function carregarImagem(ficheiro) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(ficheiro);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Não foi possível ler a imagem selecionada.'));
    };
    img.src = url;
  });
}

function canvasParaBlobJpeg(canvas, qualidade) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Falha ao comprimir a fotografia.'));
      },
      'image/jpeg',
      qualidade,
    );
  });
}

async function reduzirFotografiaAte300KB(ficheiro) {
  const img = await carregarImagem(ficheiro);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');

  let escala = Math.min(1, 1280 / Math.max(img.width, img.height));
  const qualidades = [0.82, 0.7, 0.55, 0.4, 0.3];

  while (escala >= 0.15) {
    canvas.width = Math.max(1, Math.round(img.width * escala));
    canvas.height = Math.max(1, Math.round(img.height * escala));
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    for (const q of qualidades) {
      const blob = await canvasParaBlobJpeg(canvas, q);
      if (blob.size <= LIMITE_FOTOGRAFIA_BYTES) {
        return blob;
      }
    }
    escala *= 0.75;
  }

  throw new Error('A fotografia continua acima de 300 KB mesmo após compressão.');
}

async function consultarSemelhantesComTimeout(categoria, lat, lng, timeoutMs = 3000) {
  const controlador = new AbortController();
  const temporizador = setTimeout(() => controlador.abort(), timeoutMs);

  try {
    const params = new URLSearchParams({
      categoria,
      lat: String(lat),
      lng: String(lng),
    });
    const resposta = await fetch(`/v1/ocorrencias/semelhantes?${params}`, {
      signal: controlador.signal,
    });
    if (!resposta.ok) return null;
    const dados = await resposta.json();
    return Array.isArray(dados.candidatas) ? dados.candidatas : [];
  } catch (_) {
    return null;
  } finally {
    clearTimeout(temporizador);
  }
}

export function inicializarFormulario({
  obterCategorias,
  obterCidadao,
  aoGravarPendente,
}) {
  const form = document.getElementById('form-ocorrencia');
  const selectCategoria = document.getElementById('campo-categoria');
  const campoDescricao = document.getElementById('campo-descricao');
  const contadorDescricao = document.getElementById('contador-descricao');
  const campoFotografia = document.getElementById('campo-fotografia');
  const boxPreview = document.getElementById('previsualizacao-foto');
  const imgPreview = document.getElementById('img-previsualizacao');
  const infoTamanhoFoto = document.getElementById('info-tamanho-foto');
  const botaoRemoverFoto = document.getElementById('botao-remover-foto');
  const botaoGps = document.getElementById('botao-gps');
  const infoPrecisao = document.getElementById('info-precisao');
  const avisoPrecisao = document.getElementById('aviso-precisao');
  const campoLat = document.getElementById('campo-lat');
  const campoLng = document.getElementById('campo-lng');
  const divMapa = document.getElementById('mapa');
  const avisoMapa = document.getElementById('aviso-mapa');
  const erroFormulario = document.getElementById('erro-formulario');
  const botaoSubmeter = document.getElementById('botao-submeter');
  const secaoCandidatas = document.getElementById('secao-candidatas');
  const listaCandidatas = document.getElementById('lista-candidatas');

  let fotoBlobAtual = null;
  let urlPreviewAtual = null;
  let precisaoAtual = null;
  let mapa = null;
  let marcador = null;

  function mostrarErro(mensagem) {
    if (!mensagem) {
      erroFormulario.hidden = true;
      erroFormulario.textContent = '';
      return;
    }
    erroFormulario.textContent = mensagem;
    erroFormulario.hidden = false;
  }

  function categoriaSelecionada() {
    const lista = obterCategorias();
    return lista.find((c) => c.codigo === selectCategoria.value) || lista[0];
  }

  function atualizarAvisoPrecisao() {
    const cat = categoriaSelecionada();
    if (!cat || !Number.isFinite(precisaoAtual)) {
      avisoPrecisao.hidden = true;
      return;
    }
    if (precisaoAtual > cat.raio) {
      const conselho = navigator.onLine && mapa && !divMapa.hidden
        ? 'Toque no mapa ou arraste o marcador para o local exato do problema.'
        : 'Sem mapa, a comunicação segue com esta precisão e o servidor decide se é a mesma ocorrência.';
      avisoPrecisao.textContent =
        `Aviso: a precisão atual (±${Math.round(precisaoAtual)} m) é pior do que o raio da categoria ` +
        `«${cat.descricao}» (${cat.raio} m). ${conselho}`;
      avisoPrecisao.hidden = false;
    } else {
      avisoPrecisao.hidden = true;
    }
  }

  function colocarMarcador(lat, lng) {
    if (!mapa) return;
    if (!marcador) {
      marcador = window.L.marker([lat, lng], { draggable: true }).addTo(mapa);
      marcador.on('dragend', () => {
        const pos = marcador.getLatLng();
        definirCoordenadas(pos.lat, pos.lng, precisaoDoMapa(mapa, pos.lat), 'mapa');
      });
    } else {
      marcador.setLatLng([lat, lng]);
    }
  }

  // origem: 'gps' (precisão medida), 'mapa' (estimada pelo zoom) ou 'manual'.
  function definirCoordenadas(lat, lng, precisao, origem) {
    campoLat.value = Number(lat).toFixed(6);
    campoLng.value = Number(lng).toFixed(6);
    precisaoAtual = Math.round(precisao);
    if (origem === 'gps') {
      infoPrecisao.textContent = `Precisão do GPS: ±${precisaoAtual} m`;
    } else if (origem === 'mapa') {
      infoPrecisao.textContent = `Ponto indicado no mapa: ±${precisaoAtual} m`;
    } else {
      infoPrecisao.textContent = `Coordenadas escritas à mão: precisão estimada ±${precisaoAtual} m`;
    }
    if (mapa) {
      colocarMarcador(lat, lng);
      if (origem !== 'mapa') mapa.setView([lat, lng], Math.max(mapa.getZoom(), 17));
    }
    atualizarAvisoPrecisao();
  }

  async function atualizarEstadoMapa() {
    const temLeaflet = navigator.onLine && (await garantirLeaflet());
    if (!temLeaflet || !navigator.onLine) {
      divMapa.hidden = true;
      avisoMapa.hidden = false;
      atualizarAvisoPrecisao();
      return;
    }

    divMapa.hidden = false;
    avisoMapa.hidden = true;

    if (!mapa) {
      const lat = Number(campoLat.value);
      const lng = Number(campoLng.value);
      const temPonto = campoLat.value !== '' && campoLng.value !== '';
      mapa = window.L.map('mapa').setView(temPonto ? [lat, lng] : CENTRO_MAPA, temPonto ? 17 : 14);

      const camada = window.L.tileLayer(
        'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        {
          maxZoom: 19,
          attribution: '&copy; OpenStreetMap',
        },
      );
      camada.on('tileerror', () => {
        if (!navigator.onLine) {
          divMapa.hidden = true;
          avisoMapa.hidden = false;
        }
      });
      camada.addTo(mapa);

      if (temPonto) colocarMarcador(lat, lng);
      mapa.on('click', (ev) => {
        definirCoordenadas(ev.latlng.lat, ev.latlng.lng, precisaoDoMapa(mapa, ev.latlng.lat), 'mapa');
      });
    } else {
      setTimeout(() => mapa.invalidateSize(), 50);
    }
    atualizarAvisoPrecisao();
  }

  function obterGps() {
    if (!('geolocation' in navigator)) {
      infoPrecisao.textContent = 'Geolocalização não suportada neste browser.';
      return;
    }
    infoPrecisao.textContent = 'A obter coordenadas GPS…';
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        definirCoordenadas(
          pos.coords.latitude,
          pos.coords.longitude,
          pos.coords.accuracy,
          'gps',
        );
      },
      () => {
        if (precisaoAtual === null) {
          infoPrecisao.textContent = navigator.onLine
            ? 'Não foi possível obter o GPS. Indique o local no mapa ou escreva as coordenadas.'
            : 'Não foi possível obter o GPS. Escreva as coordenadas do local.';
        }
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 },
    );
  }

  function preencherCategorias() {
    const categorias = obterCategorias();
    const valorAnterior = selectCategoria.value;
    selectCategoria.innerHTML = '';
    for (const cat of categorias) {
      const opcao = document.createElement('option');
      opcao.value = cat.codigo;
      opcao.textContent = `${cat.descricao} (raio ${cat.raio} m)`;
      selectCategoria.appendChild(opcao);
    }
    if (valorAnterior && categorias.some((c) => c.codigo === valorAnterior)) {
      selectCategoria.value = valorAnterior;
    }
    atualizarAvisoPrecisao();
  }

  function limparFormulario() {
    campoDescricao.value = '';
    contadorDescricao.textContent = '0 / 500';
    campoFotografia.value = '';
    fotoBlobAtual = null;
    if (urlPreviewAtual) {
      URL.revokeObjectURL(urlPreviewAtual);
      urlPreviewAtual = null;
    }
    boxPreview.hidden = true;
    secaoCandidatas.hidden = true;
    listaCandidatas.innerHTML = '';
    mostrarErro('');
  }

  async function gravarNovaOcorrencia(dadosBase, recusadas = []) {
    const cidadao = await obterCidadao();
    await window.ReportaBD.acrescentarPendente(
      {
        tipo: 'ocorrencia',
        categoria: dadosBase.categoria,
        descricao: dadosBase.descricao,
        localizacao: dadosBase.localizacao,
        fotografia: dadosBase.fotografia || null,
        recusadas,
      },
      cidadao,
    );
    limparFormulario();
    await aoGravarPendente();
  }

  async function gravarReforco(ocorrenciaId, dadosBase) {
    const cidadao = await obterCidadao();
    // A categoria, a localização e a fotografia não seguem no pedido de
    // reforço, mas ficam na pendente: se o servidor responder 410, o cidadão
    // pode comunicá-la como nova sem voltar a preencher o formulário.
    await window.ReportaBD.acrescentarPendente(
      {
        tipo: 'reforco',
        ocorrenciaId,
        categoria: dadosBase.categoria,
        descricao: dadosBase.descricao,
        localizacao: dadosBase.localizacao,
        fotografia: dadosBase.fotografia || null,
        comentario: dadosBase.descricao,
      },
      cidadao,
    );
    limparFormulario();
    await aoGravarPendente();
  }

  function mostrarCandidatas(candidatas, dadosBase) {
    const recusadas = new Set();
    listaCandidatas.innerHTML = '';
    secaoCandidatas.hidden = false;

    for (const item of candidatas) {
      const { ocorrencia, distancia } = item;
      const cartao = document.createElement('article');
      cartao.className = 'cartao-candidata';

      const topo = document.createElement('div');
      topo.className = 'candidata-topo';
      topo.innerHTML = `
        <strong>Ocorrência n.º ${ocorrencia.id} · ${ocorrencia.categoria}</strong>
        <span>A ${distancia} m · ${ocorrencia.comunicacoes} comunicação(ões)</span>
      `;
      cartao.appendChild(topo);

      const desc = document.createElement('p');
      desc.className = 'item-descricao';
      desc.textContent = ocorrencia.descricao;
      cartao.appendChild(desc);

      if (ocorrencia.temFotografia) {
        const img = document.createElement('img');
        img.className = 'candidata-foto';
        img.src = `/v1/ocorrencias/${ocorrencia.id}/fotografia`;
        img.alt = `Fotografia da ocorrência ${ocorrencia.id}`;
        img.onerror = () => {
          img.hidden = true;
        };
        cartao.appendChild(img);
      }

      const acoes = document.createElement('div');
      acoes.className = 'candidata-acoes';

      const btnSim = document.createElement('button');
      btnSim.type = 'button';
      btnSim.className = 'botao-principal';
      btnSim.textContent = 'É esta';
      btnSim.addEventListener('click', () => {
        gravarReforco(ocorrencia.id, dadosBase);
      });

      const btnNao = document.createElement('button');
      btnNao.type = 'button';
      btnNao.className = 'botao-secundario';
      btnNao.textContent = 'É outra';
      btnNao.addEventListener('click', () => {
        recusadas.add(ocorrencia.id);
        cartao.remove();
        if (listaCandidatas.children.length === 0) {
          gravarNovaOcorrencia(dadosBase, [...recusadas]);
        }
      });

      acoes.appendChild(btnSim);
      acoes.appendChild(btnNao);
      cartao.appendChild(acoes);
      listaCandidatas.appendChild(cartao);
    }

    secaoCandidatas.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  campoDescricao.addEventListener('input', () => {
    contadorDescricao.textContent = `${campoDescricao.value.length} / 500`;
  });

  selectCategoria.addEventListener('change', atualizarAvisoPrecisao);

  campoFotografia.addEventListener('change', async () => {
    mostrarErro('');
    const ficheiro = campoFotografia.files && campoFotografia.files[0];
    if (!ficheiro) return;

    try {
      const blobReduzido = await reduzirFotografiaAte300KB(ficheiro);
      fotoBlobAtual = blobReduzido;
      if (urlPreviewAtual) URL.revokeObjectURL(urlPreviewAtual);
      urlPreviewAtual = URL.createObjectURL(blobReduzido);
      imgPreview.src = urlPreviewAtual;
      infoTamanhoFoto.textContent = `JPEG reduzido: ${Math.round(blobReduzido.size / 1024)} KB`;
      boxPreview.hidden = false;
    } catch (erro) {
      campoFotografia.value = '';
      fotoBlobAtual = null;
      mostrarErro(erro.message);
    }
  });

  botaoRemoverFoto.addEventListener('click', () => {
    campoFotografia.value = '';
    fotoBlobAtual = null;
    if (urlPreviewAtual) {
      URL.revokeObjectURL(urlPreviewAtual);
      urlPreviewAtual = null;
    }
    boxPreview.hidden = true;
  });

  botaoGps.addEventListener('click', obterGps);

  function coordenadasEscritas() {
    if (campoLat.value === '' || campoLng.value === '') return;
    const lat = Number(campoLat.value);
    const lng = Number(campoLng.value);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      definirCoordenadas(lat, lng, PRECISAO_MANUAL, 'manual');
    }
  }

  campoLat.addEventListener('change', coordenadasEscritas);
  campoLng.addEventListener('change', coordenadasEscritas);

  form.addEventListener('submit', async (evento) => {
    evento.preventDefault();
    mostrarErro('');
    secaoCandidatas.hidden = true;

    const categoria = selectCategoria.value;
    const descricao = campoDescricao.value.trim();
    const lat = Number(campoLat.value);
    const lng = Number(campoLng.value);

    if (!categoria) {
      return mostrarErro('Escolha uma categoria.');
    }
    if (descricao.length < 10 || descricao.length > 500) {
      return mostrarErro('A descrição tem de ter entre 10 e 500 caracteres.');
    }
    if (
      campoLat.value === '' || campoLng.value === ''
      || !Number.isFinite(lat) || lat < -90 || lat > 90
      || !Number.isFinite(lng) || lng < -180 || lng > 180
    ) {
      return mostrarErro('Indique a localização: GPS, ponto no mapa ou latitude e longitude.');
    }

    const dadosBase = {
      categoria,
      descricao,
      localizacao: { lat, lng, precisao: precisaoAtual ?? PRECISAO_MANUAL },
      fotografia: fotoBlobAtual,
    };

    botaoSubmeter.disabled = true;
    botaoSubmeter.textContent = 'A verificar…';

    try {
      if (navigator.onLine) {
        const candidatas = await consultarSemelhantesComTimeout(categoria, lat, lng, 3000);
        if (candidatas && candidatas.length > 0) {
          mostrarCandidatas(candidatas, dadosBase);
          return;
        }
      }
      await gravarNovaOcorrencia(dadosBase, []);
    } finally {
      botaoSubmeter.disabled = false;
      botaoSubmeter.textContent = 'Comunicar ocorrência';
    }
  });

  window.addEventListener('online', atualizarEstadoMapa);
  window.addEventListener('offline', atualizarEstadoMapa);

  preencherCategorias();
  atualizarEstadoMapa();
  obterGps();

  return {
    atualizarCategorias: preencherCategorias,
  };
}