const LIMITE_FOTOGRAFIA_BYTES = 300 * 1024;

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
  let precisaoAtual = 15;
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
      avisoPrecisao.textContent =
        `Aviso: a precisão atual (${Math.round(precisaoAtual)} m) é pior do que o raio da categoria ` +
        `«${cat.descricao}» (${cat.raio} m). Se tiver rede, ajuste o ponto no mapa.`;
      avisoPrecisao.hidden = false;
    } else {
      avisoPrecisao.hidden = true;
    }
  }

  function definirCoordenadas(lat, lng, precisao = null) {
    campoLat.value = Number(lat).toFixed(6);
    campoLng.value = Number(lng).toFixed(6);
    if (precisao !== null) {
      precisaoAtual = Math.round(precisao);
      infoPrecisao.textContent = `Precisão: ±${precisaoAtual} m`;
    }
    if (mapa && marcador) {
      marcador.setLatLng([lat, lng]);
      mapa.setView([lat, lng], Math.max(mapa.getZoom(), 17));
    }
    atualizarAvisoPrecisao();
  }

  function atualizarEstadoMapa() {
    const temRede = navigator.onLine && typeof window.L !== 'undefined';
    if (!temRede) {
      divMapa.hidden = true;
      avisoMapa.hidden = false;
      return;
    }

    divMapa.hidden = false;
    avisoMapa.hidden = true;

    if (!mapa) {
      const latInicial = Number(campoLat.value) || 40.281;
      const lngInicial = Number(campoLng.value) || -7.504;
      mapa = window.L.map('mapa').setView([latInicial, lngInicial], 16);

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

      marcador = window.L.marker([latInicial, lngInicial], { draggable: true }).addTo(mapa);
      marcador.on('dragend', () => {
        const pos = marcador.getLatLng();
        definirCoordenadas(pos.lat, pos.lng, 5);
      });
      mapa.on('click', (ev) => {
        definirCoordenadas(ev.latlng.lat, ev.latlng.lng, 5);
      });
    } else {
      setTimeout(() => mapa.invalidateSize(), 50);
    }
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
        );
      },
      () => {
        infoPrecisao.textContent =
          'Não foi possível obter GPS. Pode indicar ou ajustar as coordenadas.';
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
    await window.ReportaBD.acrescentarPendente(
      {
        tipo: 'reforco',
        ocorrenciaId,
        categoria: dadosBase.categoria,
        descricao: dadosBase.descricao,
        localizacao: dadosBase.localizacao,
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

  campoLat.addEventListener('change', () => {
    const lat = Number(campoLat.value);
    const lng = Number(campoLng.value);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      definirCoordenadas(lat, lng);
    }
  });

  campoLng.addEventListener('change', () => {
    const lat = Number(campoLat.value);
    const lng = Number(campoLng.value);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      definirCoordenadas(lat, lng);
    }
  });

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
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      return mostrarErro('Indique coordenadas válidas (latitude e longitude).');
    }

    const dadosBase = {
      categoria,
      descricao,
      localizacao: { lat, lng, precisao: precisaoAtual },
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
  definirCoordenadas(40.281, -7.504, 15);
  atualizarEstadoMapa();
  obterGps();

  return {
    atualizarCategorias: preencherCategorias,
  };
}